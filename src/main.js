import { applySmartTranslation, t } from './config/constants.js';
import { signInWithMicrosoft, signOutUser, initializeAuthSession, setLoginButtonState } from './services/auth.js';
import {
  fetchNewRouteSheet,
  fetchOriginLocations,
  fetchProvinceLocations,
  fetchRouteDailyTransactions
} from './services/api.js';
import {
  dashMap,
  simMap,
  execMap,
  initMaps,
  updateMapTiles,
  renderExecRouteHeatmap,
  highlightRegionOnExecMap,
  resetExecMapHighlight,
  updateMapDisplay,
  drawAllSheetRoutesOnSimMap,
  highlightMapRoute
} from './features/map/map.js';
import {
  getOriginWorkingDays,
  aggregateTrendPlanByPeriod,
  formatTrendDateKey,
  getFlatTrendBaseline,
  getTrendSeasonalAverageSeries,
  getTrendIsoWeekNumber,
  getTrendWeekday,
  getTrendTimeKey,
  getTrendRouteShare,
  isTrendOnPeakMonth,
  isTrendOnPeakWeek,
  parseTrendDateKey,
  summarizeActualPeriods,
  getTrendBucketCoverage
} from './utils/trend.js';
import { parseNum, formatNum, cleanAllSpaces, escapeHtml, escapeAttr } from './utils/helpers.js';
import { injectSpeedInsights } from '@vercel/speed-insights';

injectSpeedInsights();

// ==============================================================================
// 1. GLOBAL STATE & CONSTANTS
// ==============================================================================
const PAGE_SIZE = 50;
const PRECOMPUTE_CHUNK_SIZE = 2000;
const TREND_PRECOMPUTE_CHUNK_SIZE = 5000;
let dashboardFilterData = [];
let dashboardFiltersReady = false;
let execProvinceFilterData = [];
let execProvinceFilterPopulated = false;
let populatedDashboardFilters = new Set();
let routeTrendChartLoadPromise = null;

window.state = {
  isDark: false,
  lang: 'en',
  activeMenuId: 'exec',
  isSidebarOpen: true,
  isTableExpanded: true,
  simState: 'input',
  activeFilters: { heatMetric: 'all', heatTheme: 'thermal', heatRadius: 35, displayMode: 'routes' }
};

window.currentFilteredData = [];
window.globalRouteSheetData = [];
window.execCarrierListCache = [];
window.execAllRoutesCache = [];
window.currentGroupKeys = [];
window.currentGroupMap = {};
window.provinceLocationMap = {};
window.originLocationMap = {};
window.currentTableUnitLabel = 'Trip/Week';
window.currentTableUnit = 'trips/wk';
window.currentTableValueHeader = 'Avg Trip/Week';
let currentPage = 1;

let searchDebounceTimer = null;
let numericDebounceTimer = null;
let mapRenderDebounceTimer = null;

// ==============================================================================
// 2. EXPORT FUNCTIONS TO WINDOW (FOR HTML ONCLICK HANDLERS)
// ==============================================================================
window.forceRefreshRouteData = forceRefreshRouteData;
window.applyDynamicFilters = applyDynamicFilters;
window.toggleCustomDropdown = toggleCustomDropdown;
window.resetMapFilters = resetMapFilters;
window.exportFilteredDataToCSV = exportFilteredDataToCSV;
window.analyzeNewOrderMapping = analyzeNewOrderMapping;
window.backToSimInput = backToSimInput;
window.filterCarrierCardList = filterCarrierCardList;
window.closeExecZoneDetailTable = closeExecZoneDetailTable;
window.selectExecZoneCard = selectExecZoneCard;
window.focusTableRowByMapKey = focusTableRowByMapKey;
window.filterTableByOrigin = filterTableByOrigin;
window.switchMenu = switchMenu;
window.filterDropdownList = filterDropdownList;
window.handleCheckboxChange = handleCheckboxChange;
window.changePage = changePage;
window.onTableRowClick = onTableRowClick;
window.toggleRouteDetail = toggleRouteDetail;
window.highlightSubconRoute = highlightSubconRoute;
window.routeTrendChart = null;
const ON_PEAK_WEEKS = new Set([10, 11, 12, 13, 14, 15, 16]);

function isConfiguredOnPeakWeek(dateOrKeyStr) {
  const weekNum = getTrendIsoWeekNumber(dateOrKeyStr);
  return ON_PEAK_WEEKS.has(Number(weekNum));
}

window.isTrendOnPeakWeek = isConfiguredOnPeakWeek;

function getFullDatasetCalendarDays() {
  const yearKey = String(window.selectedDashYear || new Date().getFullYear()).toLowerCase();
  const bounds = (window.trendDateBoundsByYear && window.trendDateBoundsByYear[yearKey]) || {};
  const minStr = bounds.min || (yearKey === '2025' ? '2025-01-01' : '2026-01-01');
  const maxStr = bounds.max || (yearKey === '2025' ? '2025-12-31' : '2026-09-30');
  const start = parseTrendDateKey(minStr);
  const end = parseTrendDateKey(maxStr);
  if (!start || !end || start > end) return 273;
  return Math.round((end - start) / 86400000) + 1;
}

function getDerivedPeriodBase(routes = [], fullCalendarDays = 273) {
  let sumTotalTrips = 0;
  let sumAvgTripDay = 0;
  let sumAvgTripWeek = 0;

  routes.forEach((r) => {
    const p = r._parsed;
    if (!p) return;
    sumTotalTrips += Number(p.totalTrips) || 0;
    sumAvgTripDay += Number(p.tripsDay) || 0;
    sumAvgTripWeek += Number(p.trips) || 0;
  });

  const baseWeeks =
    sumTotalTrips > 0 && sumAvgTripWeek > 0 ? sumTotalTrips / sumAvgTripWeek : Math.max(fullCalendarDays / 7, 1);

  const baseWorkingDays =
    sumTotalTrips > 0 && sumAvgTripDay > 0
      ? sumTotalTrips / sumAvgTripDay
      : sumAvgTripWeek > 0 && sumAvgTripDay > 0
        ? baseWeeks * (sumAvgTripDay / sumAvgTripWeek)
        : 221;

  return { baseWorkingDays, baseWeeks };
}

function getActiveTrendSyncContext() {
  const container = document.getElementById('trend-chart-container');
  if (!container || container.classList.contains('hidden') || !window.globalTrendIndex) return null;

  const startStr = document.getElementById('trend-start-date')?.value;
  const endStr = document.getElementById('trend-end-date')?.value;
  if (!startStr || !endStr || startStr > endStr) return null;

  let selectedTimeframe = document.getElementById('trend-grouping')?.value || 'week';
  if (!['weekday', 'day', 'week', 'month', 'year'].includes(selectedTimeframe)) selectedTimeframe = 'week';

  const rawWeekdays = Array.from(document.querySelectorAll('.trend-day-filter:checked'), (input) => input.value);
  const activeWeekdays = rawWeekdays.length > 0 ? rawWeekdays : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const showOnPeak = document.getElementById('trend-on-peak')?.checked ?? true;
  const showOffPeak = document.getElementById('trend-off-peak')?.checked ?? true;
  const routeTxIndex = window.globalTrendIndex;
  const fallbackTxIndex = window.globalFallbackTrendIndex || {};
  const dateInfoCache = new Map();
  const periodSets = { all: new Set(), peak: new Set(), offPeak: new Set(), weeks: new Set() };
  const dayCounts = { all: 0, peak: 0, offPeak: 0 };

  const getDateInfo = (dateStr) => {
    if (!dateInfoCache.has(dateStr)) {
      const isPeak =
        selectedTimeframe === 'month'
          ? isTrendOnPeakMonth(dateStr)
          : typeof window.isTrendOnPeakWeek === 'function'
            ? window.isTrendOnPeakWeek(dateStr)
            : isTrendOnPeakWeek(dateStr);
      dateInfoCache.set(dateStr, {
        weekday: getTrendWeekday(dateStr),
        isPeak,
        periodKey: getTrendTimeKey(dateStr, selectedTimeframe === 'weekday' ? 'week' : selectedTimeframe)
      });
    }
    return dateInfoCache.get(dateStr);
  };

  let cursor = parseTrendDateKey(startStr);
  const endDate = parseTrendDateKey(endStr);
  while (cursor && endDate && cursor <= endDate) {
    const dateStr = formatTrendDateKey(cursor);
    const { weekday, isPeak, periodKey } = getDateInfo(dateStr);
    if (activeWeekdays.includes(weekday) && ((isPeak && showOnPeak) || (!isPeak && showOffPeak))) {
      periodSets.all.add(periodKey);
      periodSets[isPeak ? 'peak' : 'offPeak'].add(periodKey);
      periodSets.weeks.add(getTrendTimeKey(dateStr, 'week'));
      dayCounts.all += 1;
      dayCounts[isPeak ? 'peak' : 'offPeak'] += 1;
    }
    cursor.setDate(cursor.getDate() + 1);
  }

  const getPeriodCount = (periodSet) => {
    if (selectedTimeframe === 'year') return periodSet.size > 0 ? 1 : 0;
    return periodSet.size;
  };
  const periodCounts = {
    all: getPeriodCount(periodSets.all),
    peak: getPeriodCount(periodSets.peak),
    offPeak: getPeriodCount(periodSets.offPeak)
  };

  const fallbackShareCounts = {};
  const { activeRoutes } = getTrendActiveRoutesAndFilterState(selectedTimeframe);
  const exactRowShares = {};
  for (const row of activeRoutes) {
    const p = row?._parsed;
    if (!p) continue;
    const rowShare = (exactRowShares[p.rowMatchKey] ||= { count: 0, totalWeight: 0 });
    rowShare.count += 1;
    rowShare.totalWeight += Number(p.trips) || 0;
    if (!p.fallbackMatchKey) continue;
    const exactInRange = (routeTxIndex[p.rowMatchKey] || []).some((tx) => tx.d >= startStr && tx.d <= endStr);
    if (!exactInRange) {
      fallbackShareCounts[p.fallbackMatchKey] = (fallbackShareCounts[p.fallbackMatchKey] || 0) + 1;
    }
  }

  const fullCalendarDays = getFullDatasetCalendarDays();
  const { baseWorkingDays, baseWeeks } = getDerivedPeriodBase(activeRoutes, fullCalendarDays);

  const getEffectiveDivisor = (bucketKey) => {
    const rawCount = periodCounts[bucketKey];
    const bucketDays = dayCounts[bucketKey];
    if (!rawCount || rawCount <= 0 || bucketDays <= 0) return 0;
    const bucketRatio = fullCalendarDays > 0 ? bucketDays / fullCalendarDays : 1;
    if (selectedTimeframe === 'day') {
      return baseWorkingDays * bucketRatio;
    }
    if (selectedTimeframe === 'week' || selectedTimeframe === 'weekday') {
      return baseWeeks * bucketRatio;
    }
    return rawCount;
  };

  const activeWeekDataSet = new Set();
  const activeMonthDataSet = new Set();
  for (const row of activeRoutes) {
    const p = row?._parsed;
    if (!p) continue;
    const txs = routeTxIndex[p.rowMatchKey] || [];
    for (const tx of txs) {
      if (tx.d < startStr || tx.d > endStr) continue;
      const { weekday, isPeak } = getDateInfo(tx.d);
      if (!activeWeekdays.includes(weekday) || (isPeak && !showOnPeak) || (!isPeak && !showOffPeak)) continue;
      if (tx.v > 0) {
        activeWeekDataSet.add(getTrendTimeKey(tx.d, 'week'));
        activeMonthDataSet.add(getTrendTimeKey(tx.d, 'month'));
      }
    }
  }
  const syncedWeekDivisor = activeWeekDataSet.size > 0 ? activeWeekDataSet.size : periodSets.weeks.size || 1;
  const syncedMonthDivisor = activeMonthDataSet.size > 0 ? activeMonthDataSet.size : periodCounts.all || 1;

  const getSyncedDivisor = (bucketKey) => {
    if (selectedTimeframe === 'week') {
      return syncedWeekDivisor;
    }
    if (selectedTimeframe === 'month') {
      return syncedMonthDivisor;
    }
    return getEffectiveDivisor(bucketKey);
  };

  const allDivisor = getSyncedDivisor('all');
  const peakDivisor = getSyncedDivisor('peak');
  const offPeakDivisor = getSyncedDivisor('offPeak');

  const metricsCache = new Map();
  const getMetrics = (rowMatchKey, fallbackMatchKey = '', tripWeight = 0) => {
    const cacheKey = `${rowMatchKey}||${fallbackMatchKey}||${tripWeight}`;
    if (metricsCache.has(cacheKey)) return metricsCache.get(cacheKey);

    let transactions = (routeTxIndex[rowMatchKey] || []).filter((tx) => tx.d >= startStr && tx.d <= endStr);
    let shareFactor = 1;
    const exactRowShare = exactRowShares[rowMatchKey];
    if (transactions.length > 0 && exactRowShare?.count > 1) {
      shareFactor = getTrendRouteShare(tripWeight, exactRowShare.totalWeight, exactRowShare.count);
    }
    if (transactions.length === 0 && fallbackMatchKey && fallbackTxIndex[fallbackMatchKey]) {
      transactions = fallbackTxIndex[fallbackMatchKey].filter((tx) => {
        if (tx.d < startStr || tx.d > endStr) return false;
        return !(routeTxIndex[tx.primaryKey] || []).some(
          (primaryTx) => primaryTx.d >= startStr && primaryTx.d <= endStr
        );
      });
      shareFactor = 1 / (fallbackShareCounts[fallbackMatchKey] || 1);
    }

    let totalActual = 0;
    let peakActual = 0;
    let offPeakActual = 0;
    for (const tx of transactions) {
      const { weekday, isPeak } = getDateInfo(tx.d);
      if (!activeWeekdays.includes(weekday) || (isPeak && !showOnPeak) || (!isPeak && !showOffPeak)) continue;
      totalActual += tx.v;
      if (isPeak) peakActual += tx.v;
      else offPeakActual += tx.v;
    }

    const result = {
      trips: allDivisor > 0 ? (totalActual * shareFactor) / allDivisor : 0,
      peak: peakDivisor > 0 ? (peakActual * shareFactor) / peakDivisor : 0,
      offPeak: offPeakDivisor > 0 ? (offPeakActual * shareFactor) / offPeakDivisor : 0
    };
    metricsCache.set(cacheKey, result);
    return result;
  };

  const unitByTimeframe = {
    day: { unit: 'trips/day', label: 'Trip/Day', header: 'Avg Trip/Day' },
    week: { unit: 'trips/wk', label: 'Trip/Week', header: 'Avg Trip/Week' },
    month: { unit: 'trips/month', label: 'Trip/Month', header: 'Avg Trip/Month' },
    year: { unit: 'trips', label: 'Trips (total)', header: 'Total Trips' },
    weekday: { unit: 'trips/wk', label: 'Trip/Week', header: 'Avg Trip/Weekday' }
  };

  return {
    startStr,
    endStr,
    selectedTimeframe,
    periodCounts,
    calendarWeekCount: periodSets.weeks.size,
    ...unitByTimeframe[selectedTimeframe],
    getMetrics
  };
}

function syncTrendDateWithMapYear(forceReset = true) {
  const yearKey = String(window.selectedDashYear || new Date().getFullYear()).toLowerCase();
  const bounds = (window.trendDateBoundsByYear && window.trendDateBoundsByYear[yearKey]) || {};

  let targetStart = '';
  let targetEnd = '';

  if (yearKey === '2025') {
    targetStart = bounds.min || '2025-01-01';
    targetEnd = bounds.max || '2025-12-31';
  } else if (yearKey === '2026') {
    targetStart = bounds.min || '2026-01-01';
    targetEnd = bounds.max || '2026-09-30';
  } else {
    const allBounds = (window.trendDateBoundsByYear && window.trendDateBoundsByYear.all) || {};
    targetStart = allBounds.min || '2025-01-01';
    targetEnd = allBounds.max || '2026-09-30';
  }

  const startInput = document.getElementById('trend-start-date');
  const endInput = document.getElementById('trend-end-date');
  const subEl = document.getElementById('trend-subtitle-range');

  if (startInput && (forceReset || !startInput.value)) startInput.value = targetStart;
  if (endInput && (forceReset || !endInput.value)) endInput.value = targetEnd;
  if (subEl) {
    subEl.innerText = `From ${startInput?.value || targetStart} to ${endInput?.value || targetEnd}`;
  }
}

window.toggleTrendChart = function () {
  const container = document.getElementById('trend-chart-container');
  if (!container) return;

  const parentBar = container.parentElement;
  const isHidden = container.classList.contains('hidden') || container.classList.contains('opacity-0');

  if (isHidden) {
    if (parentBar) parentBar.style.zIndex = '1100';
    container.classList.remove('hidden');
    setTimeout(() => {
      container.classList.remove('opacity-0', 'translate-y-10', 'pointer-events-none');
      container.classList.add('opacity-100', 'translate-y-0', 'pointer-events-auto');
      if (typeof syncTrendDateWithMapYear === 'function') syncTrendDateWithMapYear(true);
      window.renderTrendChart(true);
    }, 10);
  } else {
    container.classList.remove('opacity-100', 'translate-y-0', 'pointer-events-auto');
    container.classList.add('opacity-0', 'translate-y-10', 'pointer-events-none');
    setTimeout(() => {
      container.classList.add('hidden');
      if (parentBar) parentBar.style.zIndex = '';
      renderTable(window.currentFilteredData);
    }, 300);
  }
};

async function precomputeTrendData(trendRows) {
  const routeTxIndex = {};
  const fallbackTxIndex = {};
  const boundsByYear = {
    all: { min: '', max: '' },
    2025: { min: '', max: '' },
    2026: { min: '', max: '' }
  };
  const cleanKeyPart = (value) => fastClean(value);

  if (!Array.isArray(trendRows) || trendRows.length === 0) {
    window.trendDateBoundsByYear = boundsByYear;
    window.globalFallbackTrendIndex = fallbackTxIndex;
    return { routeTxIndex, fallbackTxIndex, globalMaxDate: '' };
  }

  for (let i = 0; i < trendRows.length; i++) {
    if (i > 0 && i % TREND_PRECOMPUTE_CHUNK_SIZE === 0) await yieldToMain();
    const row = trendRows[i];
    const actualTrips = parseFloat(row.actual_trips);
    if (!actualTrips || actualTrips <= 0) continue;

    const dateStr = String(row.transaction_date || '')
      .trim()
      .slice(0, 10);
    if (!dateStr) continue;

    const yr = dateStr.slice(0, 4);
    if (!boundsByYear.all.min || dateStr < boundsByYear.all.min) boundsByYear.all.min = dateStr;
    if (!boundsByYear.all.max || dateStr > boundsByYear.all.max) boundsByYear.all.max = dateStr;

    if (boundsByYear[yr]) {
      if (!boundsByYear[yr].min || dateStr < boundsByYear[yr].min) boundsByYear[yr].min = dateStr;
      if (!boundsByYear[yr].max || dateStr > boundsByYear[yr].max) boundsByYear[yr].max = dateStr;
    }

    let rowMatchKey = '';
    if (row.row_match_key) {
      rowMatchKey = String(row.row_match_key).split('__').map(cleanKeyPart).join('__');
    } else {
      const destProv = row.province || '-';
      const shipTo = row.ship_to_desc && row.ship_to_desc !== '-' ? row.ship_to_desc : destProv;
      rowMatchKey = [
        cleanKeyPart(row.origin),
        cleanKeyPart(row.customer_name),
        cleanKeyPart(row.product_category),
        cleanKeyPart(destProv),
        cleanKeyPart(row.zone),
        cleanKeyPart(row.truck_type),
        cleanKeyPart(shipTo),
        cleanKeyPart(row.fwd_agent_desc)
      ].join('__');
    }

    const parts = rowMatchKey.split('__');
    const fallbackKey =
      parts.length >= 8 ? [parts[0], parts[1], parts[2], parts[3], parts[5], parts[7]].join('__') : rowMatchKey;

    if (!routeTxIndex[rowMatchKey]) routeTxIndex[rowMatchKey] = [];
    routeTxIndex[rowMatchKey].push({ d: dateStr, v: actualTrips });

    if (!fallbackTxIndex[fallbackKey]) fallbackTxIndex[fallbackKey] = [];
    fallbackTxIndex[fallbackKey].push({ d: dateStr, v: actualTrips, primaryKey: rowMatchKey });
  }

  window.trendDateBoundsByYear = boundsByYear;
  window.globalFallbackTrendIndex = fallbackTxIndex;
  return { routeTxIndex, fallbackTxIndex, globalMaxDate: boundsByYear.all.max };
}

function getTrendActiveRoutesAndFilterState(selectedTimeframe) {
  const allRoutes = window.globalRouteSheetData || [];
  if (selectedTimeframe !== 'year') {
    const filtered = Array.isArray(window.currentFilteredData) ? window.currentFilteredData : allRoutes;
    const yearBaseRoutes = getDashYearFilteredData(allRoutes);
    const isUnfiltered = filtered.length === yearBaseRoutes.length;
    return { activeRoutes: filtered, hasAttributeFilters: !isUnfiltered };
  }

  const searchKeyword = (document.querySelector('#filters-content input[type="text"]')?.value || '')
    .trim()
    .toLowerCase();
  const selCarriers = getMultiSelectValues('filter-carrier');
  const selTruckTypes = getMultiSelectValues('filter-truck-type');
  const selOriginDCs = getMultiSelectValues('filter-origin-dc');
  const selOriginZones = getMultiSelectValues('filter-origin-zone');
  const selDestRegions = getMultiSelectValues('filter-dest-region');
  const selDestProvinces = getMultiSelectValues('filter-dest-province');
  const selCustomerTypes = getMultiSelectValues('filter-customer-type');
  const selCustomerNames = getMultiSelectValues('filter-customer-name');
  const selShipToDescs = getMultiSelectValues('filter-shipto-desc');
  const selProducts = getMultiSelectValues('filter-product-cat');

  const minBackhaul = parseFloat(document.getElementById('filter-backhaul-min')?.value) || 0;
  const maxBackhaul = parseFloat(document.getElementById('filter-backhaul-max')?.value) || 100;
  const minAvailTrips = parseFloat(document.getElementById('filter-min-avail-trips')?.value) || 0;
  const heatMetric = document.getElementById('filter-heat-metric')?.value || 'all';

  const isAll = (arr) => arr.includes('all') || arr.length === 0;
  const hasAttributeFilters =
    Boolean(searchKeyword) ||
    minBackhaul > 0 ||
    maxBackhaul < 100 ||
    minAvailTrips > 0 ||
    heatMetric === 'quota' ||
    !isAll(selCarriers) ||
    !isAll(selTruckTypes) ||
    !isAll(selOriginDCs) ||
    !isAll(selOriginZones) ||
    !isAll(selDestRegions) ||
    !isAll(selDestProvinces) ||
    !isAll(selCustomerTypes) ||
    !isAll(selCustomerNames) ||
    !isAll(selShipToDescs) ||
    !isAll(selProducts);

  if (!hasAttributeFilters) {
    return { activeRoutes: allRoutes, hasAttributeFilters: false };
  }

  const matchCriteria = (selectedList, cleanVal) => {
    if (isAll(selectedList)) return true;
    return selectedList.some((val) => val !== 'all' && (cleanVal.includes(val) || val.includes(cleanVal)));
  };
  const hasOriginZoneFilter = !isAll(selOriginZones);

  let filteredAllYears = allRoutes.filter((row) => {
    const p = row._parsed;
    if (!p) return false;
    if (p.availPct < minBackhaul || p.availPct > maxBackhaul) return false;
    if (heatMetric === 'quota' && p.availPct <= 0) return false;

    if (!matchCriteria(selCarriers, p.cleanCarrier)) return false;
    if (!matchCriteria(selTruckTypes, p.cleanTruck)) return false;
    if (!matchCriteria(selOriginDCs, p.cleanOrigin)) return false;
    if (!matchCriteria(selDestRegions, p.cleanZone)) return false;
    if (!matchCriteria(selDestProvinces, p.cleanProv)) return false;
    if (!matchCriteria(selCustomerTypes, p.cleanCustomerType)) return false;
    if (!matchCriteria(selCustomerNames, p.cleanCustomer)) return false;
    if (!matchCriteria(selShipToDescs, p.cleanShipTo)) return false;
    if (!matchCriteria(selProducts, p.cleanProduct)) return false;

    if (hasOriginZoneFilter) {
      const originInfo = window.originLocationMap ? window.originLocationMap[p.cleanOrigin] : null;
      if (!matchCriteria(selOriginZones, cleanAllSpaces(originInfo?.zone))) return false;
    }

    if (searchKeyword && !p.searchIndex.includes(searchKeyword)) return false;
    return true;
  });

  if (minAvailTrips > 0) {
    filteredAllYears = filterByMinOriginProvinceOpTripsDay(filteredAllYears, minAvailTrips);
  }

  return { activeRoutes: filteredAllYears, hasAttributeFilters: true };
}

window.renderTrendChart = async function (syncTable = true) {
  const chartEl = document.querySelector('#chart-route-trend');
  if (!chartEl) return;

  if (!window.globalTrendIndex) {
    chartEl.innerHTML = `<div class="flex items-center justify-center h-full text-xs text-slate-400 font-sans animate-pulse">Loading actual trip history...</div>`;
    try {
      await ensureTrendDataLoaded();
    } catch (error) {
      console.error('[TREND ERROR] Failed to prepare trend data:', error);
      chartEl.innerHTML = `<div class="flex items-center justify-center h-full text-xs text-rose-500 font-sans">Unable to load trend data.</div>`;
      window.showToast('Unable to prepare trend data. Please try again.');
      return;
    }
    chartEl.innerHTML = '';
    if (window.routeTrendChart) {
      window.routeTrendChart.destroy();
      window.routeTrendChart = null;
    }
  }

  let selectedTimeframe = document.getElementById('trend-grouping')?.value || 'week';
  if (!['weekday', 'day', 'week', 'month', 'year'].includes(selectedTimeframe)) {
    selectedTimeframe = 'week';
  }

  const startInput = document.getElementById('trend-start-date');
  const endInput = document.getElementById('trend-end-date');
  let endStr = endInput?.value;
  let startStr = startInput?.value;

  const prevTimeframe = window._lastTrendTimeframe;
  window._lastTrendTimeframe = selectedTimeframe;

  if (selectedTimeframe === 'year' && prevTimeframe !== 'year') {
    const allBounds = (window.trendDateBoundsByYear && window.trendDateBoundsByYear.all) || {};
    if (allBounds.min && allBounds.max) {
      startStr = allBounds.min;
      endStr = allBounds.max;
      if (startInput) startInput.value = startStr;
      if (endInput) endInput.value = endStr;
    }
  } else if (
    selectedTimeframe !== 'year' &&
    prevTimeframe === 'year' &&
    typeof syncTrendDateWithMapYear === 'function'
  ) {
    syncTrendDateWithMapYear(true);
    startStr = startInput?.value;
    endStr = endInput?.value;
  }

  if ((!startStr || !endStr) && typeof syncTrendDateWithMapYear === 'function') {
    syncTrendDateWithMapYear(true);
    startStr = startInput?.value;
    endStr = endInput?.value;
  }

  if (!endStr && window.globalMaxTrendDate) {
    endStr = window.globalMaxTrendDate;
    const endDate = parseTrendDateKey(endStr);
    if (endDate) {
      endDate.setDate(endDate.getDate() - 364);
      startStr = formatTrendDateKey(endDate);
      if (startInput) startInput.value = startStr;
      if (endInput) endInput.value = endStr;
    }
  }

  if (!startStr || !endStr || startStr > endStr) return;
  const trendTableSync = getActiveTrendSyncContext();

  const rawWeekdays = Array.from(document.querySelectorAll('.trend-day-filter:checked'), (input) => input.value);
  const activeWeekdays = rawWeekdays.length > 0 ? rawWeekdays : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  const showOnPeak = document.getElementById('trend-on-peak')?.checked ?? true;
  const showOffPeak = document.getElementById('trend-off-peak')?.checked ?? true;

  const routeTxIndex = window.globalTrendIndex || {};
  const { activeRoutes, hasAttributeFilters } = getTrendActiveRoutesAndFilterState(selectedTimeframe);

  const exactRowMap = {};
  const fallbackRowMap = {};
  const routePlans = [];

  activeRoutes.forEach((r) => {
    const p = r._parsed;
    if (!p) return;

    const weight = Number(p.trips) || 0;

    if (!exactRowMap[p.rowMatchKey]) {
      exactRowMap[p.rowMatchKey] = { sumAvailPct: 0, count: 0, sumWeightedAvailPct: 0, sumWeight: 0 };
    }
    const stat = exactRowMap[p.rowMatchKey];
    stat.sumAvailPct += p.availPct;
    stat.count += 1;
    stat.sumWeightedAvailPct += p.availPct * weight;
    stat.sumWeight += weight;

    if (p.fallbackMatchKey) {
      if (!fallbackRowMap[p.fallbackMatchKey]) {
        fallbackRowMap[p.fallbackMatchKey] = { sumAvailPct: 0, count: 0, sumWeightedAvailPct: 0, sumWeight: 0 };
      }
      const fbStat = fallbackRowMap[p.fallbackMatchKey];
      fbStat.sumAvailPct += p.availPct;
      fbStat.count += 1;
      fbStat.sumWeightedAvailPct += p.availPct * weight;
      fbStat.sumWeight += weight;
    }

    routePlans.push({
      trips: p.trips,
      onPeak: p.peakTrips,
      offPeak: p.offPeakTrips
    });
  });

  const getAvailRatioFromStat = (stat) => {
    if (!stat) return 0;
    if (stat.sumWeight > 0) return stat.sumWeightedAvailPct / stat.sumWeight / 100;
    if (stat.count > 0) return stat.sumAvailPct / stat.count / 100;
    return 0;
  };

  const unitMap = { weekday: 'day', day: 'day', week: 'wk', month: 'month', year: 'yr' };
  const unitStr = unitMap[selectedTimeframe] || 'wk';
  const chartUnit = `trips/${unitStr}`;

  const checkIsPeak = (dateOrKeyStr) => {
    if (selectedTimeframe === 'month') {
      return isTrendOnPeakMonth(dateOrKeyStr);
    }
    if (typeof window.isTrendOnPeakWeek === 'function') {
      return window.isTrendOnPeakWeek(dateOrKeyStr);
    }
    return isTrendOnPeakWeek(dateOrKeyStr);
  };
  const dateLookup = new Map();
  const getDateInfo = (dateStr) => {
    if (!dateLookup.has(dateStr)) {
      dateLookup.set(dateStr, {
        weekday: getTrendWeekday(dateStr),
        isPeak: checkIsPeak(dateStr),
        weekKey: getTrendTimeKey(dateStr, 'week'),
        timeKey: getTrendTimeKey(dateStr, selectedTimeframe)
      });
    }
    return dateLookup.get(dateStr);
  };

  const weekdayCounts = { Sun: 0, Mon: 0, Tue: 0, Wed: 0, Thu: 0, Fri: 0, Sat: 0 };
  {
    let curD = parseTrendDateKey(startStr);
    const endD = parseTrendDateKey(endStr);
    while (curD && endD && curD <= endD) {
      const dStr = formatTrendDateKey(curD);
      const { isPeak, weekday } = getDateInfo(dStr);
      if ((isPeak && showOnPeak) || (!isPeak && showOffPeak)) {
        weekdayCounts[weekday]++;
      }
      curD.setDate(curD.getDate() + 1);
    }
  }

  const totalIncludedDays = activeWeekdays.reduce((sum, dKey) => sum + (weekdayCounts[dKey] || 0), 0);
  const fullCalendarDays = getFullDatasetCalendarDays();
  const { baseWorkingDays, baseWeeks } = getDerivedPeriodBase(activeRoutes, fullCalendarDays);
  const rangeRatio = fullCalendarDays > 0 ? totalIncludedDays / fullCalendarDays : 1;
  const effectiveWorkingDays = baseWorkingDays * rangeRatio;
  const effectiveWeeks = baseWeeks * rangeRatio;

  const timeGroupMap = {};
  const activeWeekSet = new Set();

  Object.keys(routeTxIndex).forEach((key) => {
    const txList = routeTxIndex[key];
    if (!txList) return;

    const parts = key.split('__');
    const fbKey = parts.length >= 8 ? [parts[0], parts[1], parts[2], parts[3], parts[5], parts[7]].join('__') : key;

    const exactStat = exactRowMap[key];
    const fbStat = !exactStat ? fallbackRowMap[fbKey] : null;

    if (hasAttributeFilters && !exactStat && !fbStat) return;

    const availRatio = exactStat ? getAvailRatioFromStat(exactStat) : fbStat ? getAvailRatioFromStat(fbStat) : 0;

    txList.forEach((tx) => {
      if (tx.d < startStr || tx.d > endStr) return;

      const { isPeak, weekday: dayName, weekKey: wkKey, timeKey } = getDateInfo(tx.d);
      if (isPeak && !showOnPeak) return;
      if (!isPeak && !showOffPeak) return;

      if (!activeWeekdays.includes(dayName)) return;

      if (wkKey) activeWeekSet.add(wkKey);
      if (!timeKey) return;

      if (!timeGroupMap[timeKey]) timeGroupMap[timeKey] = { actual: 0, backhaul: 0 };
      timeGroupMap[timeKey].actual += tx.v;
      timeGroupMap[timeKey].backhaul += tx.v * availRatio;
    });
  });

  const calendarWeeksCount =
    trendTableSync?.calendarWeekCount ||
    (activeWeekSet.size > 0 ? activeWeekSet.size : Math.max(totalIncludedDays / 7, 1));

  const planByPeriod = aggregateTrendPlanByPeriod(routePlans, {
    startKey: startStr,
    endKey: endStr,
    timeframe: selectedTimeframe,
    weekdays: activeWeekdays,
    showOnPeak,
    showOffPeak
  });

  let displayKeys = [];
  const dStart = parseTrendDateKey(startStr);
  const dEnd = parseTrendDateKey(endStr);
  if (!dStart || !dEnd) return;

  if (selectedTimeframe === 'weekday') {
    displayKeys = activeWeekdays;
  } else if (selectedTimeframe === 'day') {
    let cur = new Date(dStart);
    while (cur <= dEnd) {
      const dateKey = formatTrendDateKey(cur);
      if (activeWeekdays.includes(getDateInfo(dateKey).weekday)) displayKeys.push(dateKey);
      cur.setDate(cur.getDate() + 1);
    }
  } else if (selectedTimeframe === 'week') {
    let cur = parseTrendDateKey(getTrendTimeKey(startStr, 'week'));
    const endW = parseTrendDateKey(getTrendTimeKey(endStr, 'week'));
    while (cur <= endW) {
      displayKeys.push(formatTrendDateKey(cur));
      cur.setDate(cur.getDate() + 7);
    }
  } else if (selectedTimeframe === 'month') {
    let cur = new Date(dStart.getFullYear(), dStart.getMonth(), 1);
    const endM = new Date(dEnd.getFullYear(), dEnd.getMonth(), 1);
    while (cur <= endM) {
      displayKeys.push(`${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}`);
      cur.setMonth(cur.getMonth() + 1);
    }
  } else if (selectedTimeframe === 'year') {
    for (let y = dStart.getFullYear(); y <= dEnd.getFullYear(); y++) displayKeys.push(y.toString());
  }

  const categories = [];
  const dataTotal = [];
  const dataBackhaul = [];
  let dataBaseline = [];
  const dataOnPeak = [];
  const dataOffPeak = [];
  let seasonalActualSeries = getTrendSeasonalAverageSeries(
    displayKeys.map((key) => ({
      actual: timeGroupMap[key]?.actual || 0,
      category: planByPeriod[key] ? (checkIsPeak(key) ? 'onPeak' : 'offPeak') : null
    }))
  );

  if (selectedTimeframe === 'week') {
    const onPeakActiveKeys = displayKeys.filter((key) => checkIsPeak(key) && (timeGroupMap[key]?.actual || 0) > 0);
    const onPeakSumActual = onPeakActiveKeys.reduce((sum, key) => sum + (timeGroupMap[key]?.actual || 0), 0);
    const avgOnPeakWeek =
      onPeakActiveKeys.length > 0 ? Number((onPeakSumActual / onPeakActiveKeys.length).toFixed(2)) : null;

    seasonalActualSeries = {
      ...seasonalActualSeries,
      onPeak: displayKeys.map((key) => (checkIsPeak(key) ? avgOnPeakWeek : null))
    };
  }

  let sumActualPeriod = 0;
  let sumBackhaulPeriod = 0;

  const supportsPeakSeries = ['day', 'week'].includes(selectedTimeframe);
  const weekdayDivisor = effectiveWeeks > 0 ? effectiveWeeks : activeWeekSet.size || calendarWeeksCount || 1;

  displayKeys.forEach((key, index) => {
    const stat = timeGroupMap[key] || { actual: 0, backhaul: 0 };
    const plan = planByPeriod[key] || { baseline: 0 };

    let actualVal = stat.actual;
    let backhaulVal = stat.backhaul;
    let baselineVal = plan.baseline;

    if (selectedTimeframe === 'weekday') {
      actualVal = actualVal / weekdayDivisor;
      backhaulVal = backhaulVal / weekdayDivisor;
      baselineVal = baselineVal / (weekdayCounts[key] || 1);
    }

    sumActualPeriod += actualVal;
    sumBackhaulPeriod += backhaulVal;

    dataTotal.push(Number(actualVal.toFixed(2)));
    dataBackhaul.push(Number(backhaulVal.toFixed(2)));

    dataBaseline.push(planByPeriod[key] ? Number(baselineVal.toFixed(2)) : null);
    if (supportsPeakSeries) {
      dataOnPeak.push(seasonalActualSeries.onPeak[index] ?? null);
      dataOffPeak.push(seasonalActualSeries.offPeak[index] ?? null);
    }

    let label = key;
    if (selectedTimeframe === 'day') {
      const d = parseTrendDateKey(key);
      if (d) {
        label = d.toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: '2-digit' });
      }
    } else if (selectedTimeframe === 'week') {
      const weekNum = getTrendIsoWeekNumber(key);
      label = weekNum ? `WK${weekNum}` : key;
    } else if (selectedTimeframe === 'month') {
      const d = parseTrendDateKey(`${key}-01`);
      if (d) label = d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
    }
    categories.push(label);
  });

  const bucketCoverages = displayKeys.map((key) =>
    selectedTimeframe === 'weekday' ? 1 : getTrendBucketCoverage(key, selectedTimeframe, startStr, endStr)
  );
  const actualPeriodSummary = summarizeActualPeriods(dataTotal, bucketCoverages);

  const subEl = document.getElementById('trend-subtitle-range');
  if (subEl) {
    subEl.innerText = `From ${startStr} to ${endStr}`;
  }

  const avgCapacityPct = sumActualPeriod > 0 ? (sumBackhaulPeriod / sumActualPeriod) * 100 : 0;

  const fmtOpts = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  const setBadgeHtml = (id, html) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
  };

  const activeMonthKeys =
    selectedTimeframe === 'month'
      ? displayKeys.filter((mKey) => {
          const isPeakMonth = checkIsPeak(`${mKey}-01`);
          return (isPeakMonth && showOnPeak) || (!isPeakMonth && showOffPeak);
        })
      : displayKeys;

  let volumeAchievement = sumActualPeriod;
  let backhaulOpportunity = sumBackhaulPeriod;

  if (selectedTimeframe === 'week') {
    const activeDataWeeksCount = displayKeys.filter((k) => (timeGroupMap[k]?.actual || 0) > 0).length;
    const weekDivisor =
      activeDataWeeksCount > 0
        ? activeDataWeeksCount
        : activeWeekSet.size > 0
          ? activeWeekSet.size
          : calendarWeeksCount || 1;
    volumeAchievement = sumActualPeriod / weekDivisor;
    backhaulOpportunity = sumBackhaulPeriod / weekDivisor;
  } else if (selectedTimeframe === 'day') {
    const dayDivisor = effectiveWorkingDays > 0 ? effectiveWorkingDays : totalIncludedDays || 1;
    volumeAchievement = sumActualPeriod / dayDivisor;
    backhaulOpportunity = sumBackhaulPeriod / dayDivisor;
  } else if (selectedTimeframe === 'month') {
    const activeDataMonthsCount = displayKeys.filter(
      (k) => (timeGroupMap[k]?.actual || 0) > 0 || (timeGroupMap[k]?.backhaul || 0) > 0
    ).length;
    const monthDivisor =
      activeDataMonthsCount > 0
        ? activeDataMonthsCount
        : trendTableSync?.periodCounts.all || activeMonthKeys.length || 1;
    volumeAchievement = sumActualPeriod / monthDivisor;
    backhaulOpportunity = sumBackhaulPeriod / monthDivisor;
  }

  const yearCount = displayKeys.length || 1;
  const rawBaselineVal =
    selectedTimeframe === 'weekday'
      ? volumeAchievement / (activeWeekdays.length || 1)
      : selectedTimeframe === 'year'
        ? sumActualPeriod / yearCount
        : volumeAchievement;

  const baselineSeriesVal = activeRoutes.length > 0 || sumActualPeriod > 0 ? Number(rawBaselineVal.toFixed(2)) : null;
  dataBaseline = displayKeys.map(() => baselineSeriesVal);

  const volumeUnitMap = {
    day: 'trips/day',
    week: 'trips/wk',
    month: 'trips/month',
    year: 'trips',
    weekday: 'trips/wk'
  };
  const volumeUnit = volumeUnitMap[selectedTimeframe] || 'trips';
  const actualDescription = document.getElementById('trend-stat-actual-description');
  if (actualDescription) {
    const descriptionMap = {
      day: 'Average daily actual volume in selected range',
      week: 'Average weekly actual volume in selected range',
      month: 'Average monthly actual volume in selected range',
      year: 'Total actual volume across all years in selected range',
      weekday: 'Average weekly actual volume by weekday'
    };
    actualDescription.textContent = descriptionMap[selectedTimeframe] || 'Total actual volume in selected range';
  }
  setBadgeHtml('trend-stat-actual', volumeAchievement.toLocaleString('en-US', fmtOpts));
  setBadgeHtml('trend-stat-backhaul', backhaulOpportunity.toLocaleString('en-US', fmtOpts));
  setBadgeHtml(
    'trend-stat-capacity',
    `<span class="text-emerald-600 dark:text-emerald-400">Avg Capacity: ${avgCapacityPct.toLocaleString('en-US', fmtOpts)}%</span>`
  );

  const rangeValueOptions = { maximumFractionDigits: 0 };
  setBadgeHtml('trend-stat-max', actualPeriodSummary.peakActualPerPeriod.toLocaleString('en-US', rangeValueOptions));

  setBadgeHtml('trend-stat-unit1', volumeUnit);
  setBadgeHtml('trend-stat-unit2', volumeUnit);
  setBadgeHtml('trend-stat-unit3', `trips/${unitStr}`);

  const trendSeries = [
    { name: 'Actual Volume', data: dataTotal, color: '#156082', width: 3, dash: 0, marker: 4, curve: 'monotoneCubic' },
    { name: 'Backhaul', data: dataBackhaul, color: '#9bc53d', width: 3, dash: 0, marker: 4, curve: 'monotoneCubic' },
    { name: 'Baseline', data: dataBaseline, color: '#f97316', width: 2, dash: 5, marker: 0, curve: 'straight' },
    ...(supportsPeakSeries && showOnPeak
      ? [
          {
            name: 'On Peak Actual Average',
            data: dataOnPeak,
            color: '#dc2626',
            width: 2,
            dash: 0,
            marker: 0,
            curve: 'straight'
          }
        ]
      : []),
    ...(supportsPeakSeries && showOffPeak
      ? [
          {
            name: 'Off Peak Actual Average',
            data: dataOffPeak,
            color: '#2563eb',
            width: 2,
            dash: 0,
            marker: 0,
            curve: 'straight'
          }
        ]
      : [])
  ];

  const options = {
    series: trendSeries.map(({ name, data }) => ({ name, data, type: 'line' })),
    chart: {
      height: '100%',
      toolbar: { show: false },
      fontFamily: 'Sarabun, sans-serif',
      background: 'transparent',
      animations: { enabled: true, speed: 400 }
    },
    colors: trendSeries.map((s) => s.color),
    dataLabels: { enabled: false },
    stroke: {
      curve: trendSeries.map((s) => s.curve || 'monotoneCubic'),
      width: trendSeries.map((s) => s.width),
      dashArray: trendSeries.map((s) => s.dash)
    },
    markers: {
      size: trendSeries.map((s) => s.marker),
      hover: { size: 6 }
    },
    xaxis: {
      categories: categories,
      labels: { style: { colors: '#64748b', fontSize: '10px', fontWeight: 500 } },
      axisBorder: { show: false },
      axisTicks: { show: false }
    },
    yaxis: {
      min: 0,
      labels: {
        style: { colors: '#94a3b8', fontSize: '10px', fontWeight: 600 },
        formatter: (value) => Number(value).toLocaleString('en-US', fmtOpts)
      }
    },
    tooltip: {
      shared: true,
      intersect: false,
      y: {
        formatter: function (val) {
          if (val === undefined || val === null) return '-';
          return `${Number(val).toLocaleString('en-US', fmtOpts)} ${chartUnit}`;
        }
      }
    },
    grid: {
      borderColor: window.state.isDark ? '#334155' : '#e2e8f0',
      strokeDashArray: 4,
      yaxis: { lines: { show: true } }
    },
    theme: { mode: window.state.isDark ? 'dark' : 'light' },
    legend: { show: true, position: 'top', horizontalAlign: 'left', fontSize: '11px', fontWeight: 700 }
  };

  try {
    await ensureApexChartsLoaded();
  } catch (error) {
    console.error('[CHART ERROR] Failed to load ApexCharts:', error);
    window.showToast('Unable to load the trend chart. Please check your connection and try again.');
    return;
  }

  if (window.routeTrendChart) {
    window.routeTrendChart.updateOptions(options, false, true);
  } else {
    window.routeTrendChart = new window.ApexCharts(chartEl, options);
    window.routeTrendChart.render();
  }

  if (syncTable) {
    renderTable(window.currentFilteredData);
  }
  setTableVolumeSummary(volumeAchievement, backhaulOpportunity, volumeUnit);
};

Object.defineProperty(window, 'dashMap', { get: () => dashMap });
Object.defineProperty(window, 'execMap', { get: () => execMap });
Object.defineProperty(window, 'simMap', { get: () => simMap });

// ==============================================================================
// 3. UI HELPERS & FORMATTING
// ==============================================================================
window.showToast = function (msg) {
  const toast = document.getElementById('toast');
  const msgEl = document.getElementById('toast-msg');
  if (msgEl) msgEl.innerText = msg;
  if (toast) {
    toast.classList.remove('hidden');
    setTimeout(() => toast.classList.add('hidden'), 3000);
  }
};

function showGlobalLoader(message = 'Loading data...') {
  const loader = document.getElementById('app-global-loader');
  const textEl = document.getElementById('app-loader-text');
  if (textEl) textEl.textContent = message;
  if (loader) loader.classList.remove('loader-hidden');
}

function hideGlobalLoader() {
  const loader = document.getElementById('app-global-loader');
  if (loader) loader.classList.add('loader-hidden');
}

const yieldToMain = () => new Promise((resolve) => setTimeout(resolve, 15));

async function precomputeRouteDataAsync(routes) {
  if (!Array.isArray(routes) || routes.length === 0) return [];

  const processed = [];
  for (let start = 0; start < routes.length; start += PRECOMPUTE_CHUNK_SIZE) {
    processed.push(...precomputeRouteData(routes.slice(start, start + PRECOMPUTE_CHUNK_SIZE)));
    if (start + PRECOMPUTE_CHUNK_SIZE < routes.length) await yieldToMain();
  }
  return processed;
}

function ensureApexChartsLoaded() {
  if (window.ApexCharts) return Promise.resolve();
  if (routeTrendChartLoadPromise) return routeTrendChartLoadPromise;

  routeTrendChartLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/apexcharts';
    script.async = true;
    script.onload = () => (window.ApexCharts ? resolve() : reject(new Error('ApexCharts did not initialize')));
    script.onerror = () => reject(new Error('Failed to load ApexCharts'));
    document.head.appendChild(script);
  }).catch((error) => {
    routeTrendChartLoadPromise = null;
    throw error;
  });

  return routeTrendChartLoadPromise;
}

function getDistinctKey(row) {
  if (!row) return '';
  if (row._parsed?.distinctKey) return row._parsed.distinctKey;
  const prov = cleanAllSpaces(row['จังหวัด'] || row.province);
  const shipTo = cleanAllSpaces(row['Description(Ship-To (Outbound))'] || row.ship_to_desc) || prov;
  return [
    cleanAllSpaces(row['ต้นทาง'] || row.origin),
    cleanAllSpaces(row['ลูกค้า'] || row.customer_name),
    cleanAllSpaces(row['ประเภทลูกค้า'] || row.customer_type),
    cleanAllSpaces(row['ประเภทสินค้า'] || row.product_category),
    prov,
    cleanAllSpaces(row['Zone'] || row.zone),
    cleanAllSpaces(row['ประเภทรถ'] || row.truck_type),
    shipTo
  ]
    .filter(Boolean)
    .join('__');
}

function getAvailColorScale(availPct) {
  const val = parseFloat(availPct) || 0;
  if (val === 0) return { text: 'text-slate-500 dark:text-slate-400 font-bold', hex: '#334155' };
  if (val <= 30) return { text: 'text-rose-600 dark:text-rose-400 font-bold', hex: '#ef4444' };
  if (val <= 70) return { text: 'text-amber-600 dark:text-amber-400 font-bold', hex: '#f59e0b' };
  return { text: 'text-emerald-600 dark:text-emerald-400 font-black', hex: '#10b981' };
}

function precomputeRouteData(routes) {
  if (!Array.isArray(routes) || routes.length === 0) return [];
  return routes.map((row) => {
    const origin = String(row.origin || row['ต้นทาง'] || '-').trim();
    const destProv = String(row.province || row['จังหวัด'] || '-').trim();
    const district = String(row.district || row['อำเภอ'] || '-').trim();
    const shipToParty = String(row.ship_to_party || row['Ship-To Party'] || '-').trim();
    let shipTo = String(row.ship_to_desc || row['Description(Ship-To (Outbound))'] || '').trim();
    if (!shipTo || shipTo === '-') shipTo = destProv;

    let dataYear =
      row.data_year !== undefined && row.data_year !== null && row.data_year !== '' ? Number(row.data_year) : null;

    if (!dataYear || Number.isNaN(dataYear)) {
      const has2026Fields =
        (row.district && row.district !== '-') ||
        (row.ship_to_party && row.ship_to_party !== '-') ||
        (row.total_trips !== undefined && row.total_trips !== null);
      dataYear = has2026Fields ? 2026 : 2025;
    }

    const workingDays = getOriginWorkingDays(origin);
    const trips = parseNum(row.avg_trip_week ?? row['AVG Trip/Week'], 0);
    const totalTrips = parseNum(row.total_trips ?? row['totaltrips'] ?? row['Total Trips'], 0);

    const rawTripsDay = row.avg_trip_day ?? row['AVG Trip/Day'];
    const tripsDay =
      rawTripsDay !== undefined && rawTripsDay !== null && rawTripsDay !== ''
        ? parseNum(rawTripsDay, 0)
        : trips / workingDays;

    const rawPeak = row.avg_peak ?? row['Avg Peak'];
    const rawOffPeak = row.avg_off_peak ?? row['Avg Off Peak'];
    let peakTrips = rawPeak !== undefined && rawPeak !== null && rawPeak !== '' ? parseNum(rawPeak, 0) : trips;
    let offPeakTrips =
      rawOffPeak !== undefined && rawOffPeak !== null && rawOffPeak !== '' ? parseNum(rawOffPeak, 0) : trips;

    if (dataYear === 2026) {
      if (trips <= 0) {
        peakTrips = 0;
        offPeakTrips = 0;
      } else if (peakTrips > trips * 2 || offPeakTrips > trips * 2) {
        const sumRaw = peakTrips + offPeakTrips;
        const impliedWeeks = sumRaw > 0 ? sumRaw / trips : 39;
        const peakWeeks2026 = 7;
        const offPeakWeeks2026 = Math.max(impliedWeeks - peakWeeks2026, 1);
        peakTrips = peakTrips / peakWeeks2026;
        offPeakTrips = offPeakTrips / offPeakWeeks2026;
      }
    }

    const totalPct = parseNum(row.pct_total ?? row['รวม% รับงานต่อทั้งหมด(ห้ามเกิน100%)'], 0);
    const availPct = Math.max(0, 100 - totalPct);
    const availTrips = trips * (availPct / 100);
    const availTripsDay = tripsDay * (availPct / 100);

    const palletsReturn = parseNum(row.pallets_return ?? row['pallets_ return'] ?? row['Pallets Return'], 0);
    const pctOp = parseNum(row.pct_op ?? row['pct_OP'] ?? row['% OP'], 0);

    const cleanOrigin = cleanAllSpaces(origin) || '-';
    const cleanCustomer = cleanAllSpaces(row.customer_name || row['ลูกค้า'] || '-') || '-';
    const cleanCustomerType = cleanAllSpaces(row.customer_type || row['ประเภทลูกค้า'] || '-') || '-';
    const cleanProduct = cleanAllSpaces(row.product_category || row['ประเภทสินค้า'] || '-') || '-';
    const cleanProv = cleanAllSpaces(destProv) || '-';
    const cleanDistrict = cleanAllSpaces(district) || '-';
    const cleanZone = cleanAllSpaces(row.zone || row['Zone'] || '-') || '-';
    const cleanTruck = cleanAllSpaces(row.truck_type || row['ประเภทรถ'] || '-') || '-';
    const cleanShipToParty = cleanAllSpaces(shipToParty) || '-';
    const cleanShipTo = cleanAllSpaces(shipTo) || '-';
    const cleanCarrier = cleanAllSpaces(row.fwd_agent_desc || row['Description(FwdAgent)'] || '-') || '-';

    const distinctKey = [cleanOrigin, cleanCustomer, cleanProduct, cleanProv, cleanZone, cleanTruck, cleanShipTo].join(
      '__'
    );

    const rowMatchKey = `${distinctKey}__${cleanCarrier}`;
    const fallbackMatchKey = [cleanOrigin, cleanCustomer, cleanProduct, cleanProv, cleanTruck, cleanCarrier].join('__');
    const mapRouteKey = `${cleanOrigin}__${cleanProv}__${cleanZone}__${cleanShipTo}`;

    const searchIndex = [
      row.id || '',
      origin,
      destProv,
      district !== '-' ? district : '',
      shipToParty !== '-' ? shipToParty : '',
      shipTo,
      row.customer_name || '',
      row.fwd_agent_desc || ''
    ]
      .join(' ')
      .toLowerCase();

    return {
      ...row,
      _parsed: {
        workingDays,
        tripsDay,
        availTripsDay,
        trips,
        totalTrips,
        peakTrips,
        offPeakTrips,
        totalPct,
        availPct,
        availTrips,
        palletsReturn,
        pctOp,
        dataYear,
        cleanOrigin,
        cleanCustomer,
        cleanCustomerType,
        cleanProduct,
        cleanProv,
        cleanDistrict,
        cleanZone,
        cleanTruck,
        cleanShipToParty,
        cleanShipTo,
        cleanCarrier,
        distinctKey,
        rowMatchKey,
        fallbackMatchKey,
        mapRouteKey,
        searchIndex
      }
    };
  });
}

const cleanStrCache = new Map();
function fastClean(val) {
  if (val === null || val === undefined) return '-';
  const str = String(val);
  let cached = cleanStrCache.get(str);
  if (cached !== undefined) return cached;
  cached = str.replace(/\s+/g, '').trim().toLowerCase() || '-';
  if (cleanStrCache.size > 20000) cleanStrCache.clear();
  cleanStrCache.set(str, cached);
  return cached;
}

let trendPreloadPromise = null;
function ensureTrendDataLoaded() {
  if (window.globalTrendIndex) return Promise.resolve();
  if (trendPreloadPromise) return trendPreloadPromise;

  trendPreloadPromise = (async () => {
    try {
      const rawTrend = await fetchRouteDailyTransactions();
      await yieldToMain();
      const { routeTxIndex, globalMaxDate } = await precomputeTrendData(rawTrend);
      window.globalTrendIndex = routeTxIndex;
      window.globalMaxTrendDate = globalMaxDate;
      window.globalProcessedTrendData = true;
    } finally {
      trendPreloadPromise = null;
    }
  })();

  return trendPreloadPromise;
}

window.initAppAfterLogin = async function () {
  console.log('[APP] 🚀 Starting Application Initialization...');
  showGlobalLoader('Loading application...');

  const app = document.getElementById('main-app');
  if (app) app.classList.remove('hidden', 'opacity-0', 'pointer-events-none');

  try {
    renderSidebarMenu();
    initMaps();
  } catch (e) {
    console.error('UI Render Error:', e);
  }

  await yieldToMain();

  try {
    const [provData, originData, routeData] = await Promise.all([
      fetchProvinceLocations().catch(() => ({})),
      fetchOriginLocations().catch(() => ({})),
      fetchNewRouteSheet().catch(() => [])
    ]);

    window.provinceLocationMap = provData || {};
    window.originLocationMap = originData || {};

    showGlobalLoader('Loading route data...');
    await yieldToMain();

    window.globalRouteSheetData = await precomputeRouteDataAsync(Array.isArray(routeData) ? routeData : []);

    await yieldToMain();
    updateView();
    renderDashYearButtons(window.globalRouteSheetData);
    await updateExecutiveDashboard(window.globalRouteSheetData);

    setTimeout(() => {
      if (typeof execMap !== 'undefined' && execMap) execMap.invalidateSize();
      if (typeof dashMap !== 'undefined' && dashMap) dashMap.invalidateSize();
      hideGlobalLoader();
      setTimeout(() => {
        ensureTrendDataLoaded();
      }, 800);
    }, 300);
  } catch (err) {
    console.error('[APP] ❌ Data Fetch Error:', err);
    hideGlobalLoader();
  }
};

async function forceRefreshRouteData() {
  window.showToast('Fetching the latest data from the database...');
  showGlobalLoader('Refreshing data...');
  try {
    sessionStorage.removeItem('cache_routes_data');
    window.globalTrendData = null;
    window.globalTrendIndex = null;
    window.globalProcessedTrendData = null;
    const routeData = await fetchNewRouteSheet();
    window.globalRouteSheetData = await precomputeRouteDataAsync(Array.isArray(routeData) ? routeData : []);
    renderDashYearButtons(window.globalRouteSheetData);
    dashboardFiltersReady = false;
    if (window.state.activeMenuId === 'exec') {
      await updateExecutiveDashboard(window.globalRouteSheetData);
    } else {
      populateDashboardFilters(getDashYearFilteredData(window.globalRouteSheetData));
      await applyDynamicFilters();
    }

    setTimeout(() => {
      if (typeof execMap !== 'undefined' && execMap) execMap.invalidateSize();
      if (typeof dashMap !== 'undefined' && dashMap) dashMap.invalidateSize();
      hideGlobalLoader();

      setTimeout(() => {
        ensureTrendDataLoaded();
      }, 800);
    }, 300);

    window.showToast(`Refresh successful! ${window.globalRouteSheetData.length.toLocaleString()} records loaded.`);
  } catch (err) {
    hideGlobalLoader();
    window.showToast('An error occurred while loading data.');
  }
}

// ==============================================================================
// 5. VIEW & SIDEBAR CONTROLLERS
// ==============================================================================
function updateView() {
  const execView = document.getElementById('view-exec');
  const dashView = document.getElementById('view-dashboard');

  if (execView) execView.style.display = window.state.activeMenuId === 'exec' ? 'flex' : 'none';
  if (dashView) dashView.style.display = window.state.activeMenuId === 'dashboard' ? 'flex' : 'none';

  const menuHeaders = {
    exec: { title: 'Executive Dashboard', subtitle: "Summarize route data for management's view" },
    dashboard: { title: 'Route Dashboard', subtitle: 'Existing routes and available backhaul data' }
  };

  const hTitle = document.getElementById('header-title');
  const hSubtitle = document.getElementById('header-subtitle');
  if (menuHeaders[window.state.activeMenuId]) {
    if (hTitle) hTitle.innerText = menuHeaders[window.state.activeMenuId].title;
    if (hSubtitle) hSubtitle.innerText = menuHeaders[window.state.activeMenuId].subtitle;
  }

  renderSidebarMenu();

  setTimeout(() => {
    if (window.state.activeMenuId === 'exec' && typeof execMap !== 'undefined' && execMap) execMap.invalidateSize();
    if (window.state.activeMenuId === 'dashboard' && typeof dashMap !== 'undefined' && dashMap)
      dashMap.invalidateSize();
  }, 300);
}

function switchMenu(id) {
  window.state.activeMenuId = id;
  updateView();

  if (id === 'dashboard') {
    if (!dashboardFiltersReady) {
      populateDashboardFilters(getDashYearFilteredData(window.globalRouteSheetData || []));
    }
    setTimeout(() => {
      if (typeof window.applyDynamicFilters === 'function') {
        window.applyDynamicFilters();
      }
    }, 350);
  }
}

function renderSidebarMenu() {
  const menus = [
    { id: 'exec', icon: 'pie-chart', nameKey: 'Executive Dashboard' },
    { id: 'dashboard', icon: 'map', nameKey: 'Route Dashboard' }
  ];
  const container = document.getElementById('menu-container');
  if (!container) return;
  container.innerHTML = menus
    .map(
      (m) => `
    <button onclick="window.switchMenu('${m.id}')" class="w-full flex items-center ${window.state.isSidebarOpen ? 'px-3' : 'justify-center px-0'} h-11 gap-3 rounded-xl text-xs font-semibold transition-all duration-200 
      ${window.state.activeMenuId === m.id ? 'bg-orange-500/10 text-orange-500 shadow-inner' : 'text-slate-400 hover:bg-slate-200 hover:text-slate-800 dark:hover:bg-zinc-800/50 dark:hover:text-slate-200'}">
      <i data-lucide="${m.icon}" class="w-4.5 h-4.5 shrink-0 ${window.state.activeMenuId === m.id ? 'text-orange-500' : 'text-slate-400'}"></i>
      ${window.state.isSidebarOpen ? `<span class="whitespace-nowrap">${m.nameKey}</span>` : ''}
    </button>
  `
    )
    .join('');
  if (typeof window.lucide !== 'undefined') window.lucide.createIcons({ root: container });
}

window.selectedExecYear = String(new Date().getFullYear());

function getExecYearFilteredData(routes = window.globalRouteSheetData || []) {
  const targetYear = String(window.selectedExecYear || new Date().getFullYear());
  if (targetYear === 'all') return routes;

  return routes.filter((row) => {
    const y =
      row._parsed?.dataYear ?? (row.data_year !== undefined && row.data_year !== null ? Number(row.data_year) : null);
    return y !== null && String(y) === targetYear;
  });
}

function renderExecYearButtons(routes = []) {
  const container = document.getElementById('exec-year-filter-group');
  const badgeEl = document.getElementById('exec-year-active-badge');
  if (!container) return;

  const currentYear = new Date().getFullYear();
  const dbYears = new Set();

  routes.forEach((row) => {
    const y =
      row._parsed?.dataYear ?? (row.data_year !== undefined && row.data_year !== null ? Number(row.data_year) : null);
    if (y && !Number.isNaN(y)) dbYears.add(Number(y));
  });

  if (dbYears.size > 0 && window.selectedExecYear !== 'all' && !dbYears.has(Number(window.selectedExecYear))) {
    window.selectedExecYear = String(Math.max(...dbYears));
  }

  const yearSet = new Set([currentYear, ...dbYears]);
  const sortedYears = Array.from(yearSet).sort((a, b) => a - b);
  const activeVal = String(window.selectedExecYear || currentYear);

  if (badgeEl) {
    badgeEl.innerText = activeVal === 'all' ? 'All Years' : `Year ${activeVal}`;
  }

  const getBtnClass = (isActive) =>
    isActive
      ? 'exec-year-btn px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer bg-[#f97316] text-white shadow-sm'
      : 'exec-year-btn px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer text-slate-600 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-zinc-800';

  const allBtnHtml = `<button type="button" data-year="all" onclick="window.selectExecYear('all')" class="${getBtnClass(activeVal === 'all')}">All</button>`;
  const yearBtnsHtml = sortedYears
    .map(
      (yr) =>
        `<button type="button" data-year="${yr}" onclick="window.selectExecYear('${yr}')" class="${getBtnClass(activeVal === String(yr))}">${yr}</button>`
    )
    .join('');

  container.innerHTML = allBtnHtml + yearBtnsHtml;
}

window.selectExecYear = async function (yearVal) {
  window.selectedExecYear = String(yearVal);
  window.currentSelectedZone = null;

  if (typeof closeExecZoneDetailTable === 'function') {
    closeExecZoneDetailTable();
  }

  await updateExecutiveDashboard(window.globalRouteSheetData || []);
};

// ==============================================================================
// 6. EXECUTIVE DASHBOARD LOGIC
// ==============================================================================
async function updateExecutiveDashboard(routes = []) {
  renderExecYearButtons(routes);
  const yearFilteredRoutes = getExecYearFilteredData(routes);

  execProvinceFilterData = yearFilteredRoutes;
  execProvinceFilterPopulated = false;
  const execProvinceDropdown = document.getElementById('dropdown-exec-province');
  if (execProvinceDropdown) execProvinceDropdown.innerHTML = '';
  const execProvinceLabel = document.getElementById('label-exec-province');
  if (execProvinceLabel) execProvinceLabel.textContent = 'All Provinces';
  if (execProvinceDropdown && !execProvinceDropdown.classList.contains('hidden')) {
    populateExecProvinceMultiSelect(yearFilteredRoutes);
    execProvinceFilterPopulated = true;
  }
  updateExecNewOrderMappingSection(yearFilteredRoutes);
  updateExecAdvancedAnalytics(yearFilteredRoutes);
  if (typeof renderExecRouteHeatmap === 'function') {
    renderExecRouteHeatmap(yearFilteredRoutes);
  }
}

function calculateExecAnalytics(routeData) {
  const result = {
    carrierTotalCount: routeData.length,
    carrierUnavailableCount: 0,
    carrierAvailableCount: 0,
    totalTripsSum: 0,
    totalTripsDaySum: 0,
    unavailTripsSum: 0,
    unavailTripsDaySum: 0,
    availTripsSum: 0,
    availTripsDaySum: 0,
    distinctRouteMap: {},
    zoneSummaryMap: {},
    truckAvailMap: {},
    carrierAvailMap: {},
    allRoutesList: []
  };

  routeData.forEach((row) => {
    const p = row._parsed;
    const origin = String(row.origin || row['ต้นทาง'] || '-').trim();
    const province = String(row.province || row['จังหวัด'] || '-').trim();
    let shipTo = String(row.ship_to_desc || row['Description(Ship-To (Outbound))'] || '').trim();
    if (!shipTo || shipTo === '-') shipTo = province;
    const zone = String(row.zone || row['Zone'] || '-').trim();
    const truck = String(row.truck_type || row['ประเภทรถ'] || '-').trim();
    const rawFwdAgent = String(row.fwd_agent_desc || row['Description(FwdAgent)'] || row['ผู้รับเหมา'] || '').trim();

    const trips = p ? p.trips : parseNum(row.avg_trip_week ?? row['AVG Trip/Week'], 0);
    const rawTripsDay = row.avg_trip_day ?? row['AVG Trip/Day'];
    const tripsDay = p
      ? p.tripsDay
      : rawTripsDay !== undefined && rawTripsDay !== null && rawTripsDay !== ''
        ? parseNum(rawTripsDay, 0)
        : trips / getOriginWorkingDays(origin);

    const totalPct = p ? p.totalPct : parseNum(row.pct_total ?? row['รวม% รับงานต่อทั้งหมด(ห้ามเกิน100%)'], 0);
    const availPct = p ? p.availPct : Math.max(0, 100 - totalPct);
    const rowActualAvailTrips = p ? p.availTrips : trips * (availPct / 100);
    const rowActualAvailTripsDay = p ? p.availTripsDay : tripsDay * (availPct / 100);

    result.totalTripsSum += trips;
    result.totalTripsDaySum += tripsDay;

    const rowUsedTrips = trips - rowActualAvailTrips;
    const rowUsedTripsDay = tripsDay - rowActualAvailTripsDay;

    result.unavailTripsSum += rowUsedTrips;
    result.unavailTripsDaySum += rowUsedTripsDay;

    if (availPct === 0) {
      result.carrierUnavailableCount++;
    } else {
      result.carrierAvailableCount++;
      result.availTripsSum += rowActualAvailTrips;
      result.availTripsDaySum += rowActualAvailTripsDay;
    }
    const distinctKey = p ? p.distinctKey : getDistinctKey(row);
    if (!result.distinctRouteMap[distinctKey]) {
      result.distinctRouteMap[distinctKey] = {
        sumPct: 0,
        count: 0,
        totalTrips: 0,
        totalTripsDay: 0,
        availTrips: 0,
        availTripsDay: 0
      };
    }
    result.distinctRouteMap[distinctKey].sumPct += totalPct;
    result.distinctRouteMap[distinctKey].count += 1;
    result.distinctRouteMap[distinctKey].totalTrips += trips;
    result.distinctRouteMap[distinctKey].totalTripsDay += tripsDay;
    result.distinctRouteMap[distinctKey].availTrips += rowActualAvailTrips;
    result.distinctRouteMap[distinctKey].availTripsDay += rowActualAvailTripsDay;

    if (zone && zone !== '-') {
      if (!result.zoneSummaryMap[zone])
        result.zoneSummaryMap[zone] = {
          totalRoutes: 0,
          availRoutes: 0,
          totalTrips: 0,
          totalTripsDay: 0,
          availTrips: 0,
          availTripsDay: 0
        };
      result.zoneSummaryMap[zone].totalRoutes++;
      result.zoneSummaryMap[zone].totalTrips += trips;
      result.zoneSummaryMap[zone].totalTripsDay += tripsDay;
      if (availPct > 0) {
        result.zoneSummaryMap[zone].availRoutes++;
        result.zoneSummaryMap[zone].availTrips += rowActualAvailTrips;
        result.zoneSummaryMap[zone].availTripsDay += rowActualAvailTripsDay;
      }
    }

    if (truck && truck !== '-') {
      if (!result.truckAvailMap[truck])
        result.truckAvailMap[truck] = {
          totalRoutes: 0,
          availRoutes: 0,
          sumAvailPct: 0,
          totalTrips: 0,
          totalTripsDay: 0,
          availTrips: 0,
          availTripsDay: 0
        };
      result.truckAvailMap[truck].totalRoutes++;
      result.truckAvailMap[truck].totalTrips += trips;
      result.truckAvailMap[truck].totalTripsDay += tripsDay;
      result.truckAvailMap[truck].sumAvailPct += availPct;
      if (availPct > 0) {
        result.truckAvailMap[truck].availRoutes++;
        result.truckAvailMap[truck].availTrips += rowActualAvailTrips;
        result.truckAvailMap[truck].availTripsDay += rowActualAvailTripsDay;
      }
    }

    if (rawFwdAgent && rawFwdAgent !== '-' && rawFwdAgent !== 'ไม่ระบุ') {
      rawFwdAgent.split(/[,/|\n]+/).forEach((agent) => {
        const clean = agent.trim();
        if (clean && clean !== '-' && clean !== 'ไม่ระบุ') {
          if (!result.carrierAvailMap[clean])
            result.carrierAvailMap[clean] = {
              sumAvail: 0,
              count: 0,
              trips: 0,
              tripsDay: 0,
              availTrips: 0,
              availTripsDay: 0
            };
          result.carrierAvailMap[clean].sumAvail += availPct;
          result.carrierAvailMap[clean].count += 1;
          result.carrierAvailMap[clean].trips += trips;
          result.carrierAvailMap[clean].tripsDay += tripsDay;
          result.carrierAvailMap[clean].availTrips += rowActualAvailTrips;
          result.carrierAvailMap[clean].availTripsDay += rowActualAvailTripsDay;
        }
      });
    }

    result.allRoutesList.push({
      routeStr: `${origin} &rarr; ${shipTo}`,
      zone,
      carrier: rawFwdAgent || '-',
      trips,
      availPct,
      availTrips: rowActualAvailTrips
    });
  });

  return result;
}

function updateExecAdvancedAnalytics(routeData) {
  if (!routeData || routeData.length === 0) return;
  const data = calculateExecAnalytics(routeData);
  renderExecTopKPIs(data);
  renderExecTruckAvailList(data.truckAvailMap);
  renderExecCarrierCapacity(data.carrierAvailMap, data.allRoutesList);
}

function renderExecTopKPIs(data) {
  const fmt2 = (val) =>
    (Number(val) || 0).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  const fmtInt = (val) => Math.round(Number(val) || 0).toLocaleString('en-US');

  const isDistinctRouteAvailable = (r) => {
    const avgAvailPct = r.count > 0 ? Math.max(0, Math.round(100 - r.sumPct / r.count)) : 0;
    return avgAvailPct > 0;
  };

  const distinctTotalCount = Object.keys(data.distinctRouteMap).length;
  const distinctAvailableCount = Object.values(data.distinctRouteMap).filter(isDistinctRouteAvailable).length;
  const distinctAvailPct = distinctTotalCount > 0 ? fmt2((distinctAvailableCount / distinctTotalCount) * 100) : '0.00';

  const distinctTotalTripsWk = Object.values(data.distinctRouteMap).reduce((sum, r) => sum + r.totalTrips, 0);
  const distinctTotalTripsDay = Object.values(data.distinctRouteMap).reduce((sum, r) => sum + r.totalTripsDay, 0);

  const distinctAvailTripsWk = Object.values(data.distinctRouteMap).reduce((sum, r) => sum + r.availTrips, 0);
  const distinctAvailTripsDay = Object.values(data.distinctRouteMap).reduce((sum, r) => sum + r.availTripsDay, 0);

  const carrierUnavailPct =
    data.carrierTotalCount > 0 ? fmt2((data.carrierUnavailableCount / data.carrierTotalCount) * 100) : '0.00';
  const carrierAvailPct =
    data.carrierTotalCount > 0 ? fmt2((data.carrierAvailableCount / data.carrierTotalCount) * 100) : '0.00';

  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.innerText = text;
  };
  const setHtml = (id, html) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
  };

  setText('kpi-distinct-total', distinctTotalCount.toLocaleString());
  setText('kpi-distinct-avail-count', distinctAvailableCount.toLocaleString());
  setText('kpi-distinct-avail-pct', `(${distinctAvailPct}%)`);
  setHtml(
    'kpi-distinct-total-trips',
    `<div><strong class="text-slate-700 dark:text-slate-200">${fmt2(distinctTotalTripsWk)}</strong> trips/wk</div><div class="text-[9px] text-slate-400 font-normal">(~${fmtInt(distinctTotalTripsDay)} trips/day)</div>`
  );
  setHtml(
    'kpi-distinct-avail-trips',
    `<div><strong class="text-emerald-700 dark:text-emerald-300">${fmt2(distinctAvailTripsWk)}</strong> trips/wk</div><div class="text-[9px] text-emerald-500 font-normal">(~${fmtInt(distinctAvailTripsDay)} trips/day)</div>`
  );

  setText('kpi-carrier-total', data.carrierTotalCount.toLocaleString());
  setText('kpi-carrier-unavail', data.carrierUnavailableCount.toLocaleString());
  setText('kpi-carrier-unavail-pct', `(${carrierUnavailPct}%)`);
  setText('kpi-carrier-avail', data.carrierAvailableCount.toLocaleString());
  setText('kpi-carrier-avail-pct', `(${carrierAvailPct}%)`);
  setHtml(
    'kpi-carrier-total-trips',
    `<div><strong class="text-slate-700 dark:text-slate-200">${fmt2(data.totalTripsSum)}</strong> trips/wk</div><div class="text-[9px] text-slate-400 font-normal">(~${fmtInt(data.totalTripsDaySum)} trips/day)</div>`
  );
  setHtml(
    'kpi-carrier-unavail-trips',
    `<div><strong class="text-rose-700 dark:text-rose-300">${fmt2(data.unavailTripsSum)}</strong> trips/wk</div><div class="text-[9px] text-rose-500 font-normal">(~${fmtInt(data.unavailTripsDaySum)} trips/day)</div>`
  );
  setHtml(
    'kpi-carrier-avail-trips',
    `<div><strong class="text-emerald-700 dark:text-emerald-300">${fmt2(data.availTripsSum)}</strong> trips/wk</div><div class="text-[9px] text-emerald-500 font-normal">(~${fmtInt(data.availTripsDaySum)} trips/day)</div>`
  );
}

function renderExecTruckAvailList(truckAvailMap) {
  const truckListEl = document.getElementById('exec-truck-avail-list');
  if (!truckListEl) return;

  const fmt2 = (val) =>
    (Number(val) || 0).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  const fmtInt = (val) => Math.round(Number(val) || 0).toLocaleString('en-US');

  const sortedTrucks = Object.entries(truckAvailMap)
    .map(([type, stat]) => ({
      type,
      totalRoutes: stat.totalRoutes,
      availRoutes: stat.availRoutes,
      totalTrips: stat.totalTrips,
      availTrips: stat.availTrips,
      availTripsDay: stat.availTripsDay,
      availRatio: stat.totalRoutes > 0 ? (stat.availRoutes / stat.totalRoutes) * 100 : 0
    }))
    .sort((a, b) => b.availRoutes - a.availRoutes);

  if (sortedTrucks.length === 0) {
    truckListEl.innerHTML = `<div class="col-span-full py-8 text-center text-xs text-slate-400 font-sans border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl bg-slate-50/50 dark:bg-zinc-900/50">No truck type data found for the selected province.</div>`;
    return;
  }

  truckListEl.innerHTML = sortedTrucks
    .map((item) => {
      const color = getAvailColorScale(item.availRatio);
      const radius = 18,
        circumference = 2 * Math.PI * radius;
      const offset = circumference - (Math.min(item.availRatio, 100) / 100) * circumference;

      return `
      <div class="p-3.5 rounded-2xl bg-slate-50/70 dark:bg-zinc-950/70 border border-slate-200/80 dark:border-slate-800 hover:border-orange-500/60 hover:shadow-md transition-all flex flex-col justify-between space-y-3 font-sans">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <div class="w-8 h-8 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-slate-800 flex items-center justify-center text-orange-500 shadow-sm shrink-0"><i data-lucide="truck" class="w-4 h-4"></i></div>
            <div class="truncate">
              <h5 class="text-xs font-black text-slate-800 dark:text-white truncate" title="${escapeAttr(item.type)}">${escapeHtml(item.type)}</h5>
              <span class="text-[10px] font-semibold text-slate-400">${item.totalRoutes.toLocaleString()} Routes</span>
            </div>
          </div>
          <div class="relative w-11 h-11 shrink-0 flex items-center justify-center">
            <svg class="w-full h-full -rotate-90" viewBox="0 0 44 44">
              <circle cx="22" cy="22" r="${radius}" class="stroke-slate-200 dark:stroke-zinc-800" stroke-width="3.5" fill="none" />
              <circle cx="22" cy="22" r="${radius}" stroke="${color.hex}" stroke-width="3.5" stroke-linecap="round" fill="none" style="stroke-dasharray: ${circumference}; stroke-dashoffset: ${offset}; transition: stroke-dashoffset 0.6s ease;" />
            </svg>
            <span class="absolute text-[9px] font-black text-slate-800 dark:text-white">${Math.round(item.availRatio)}%</span>
          </div>
        </div>
        <div class="grid grid-cols-2 gap-2 pt-2 border-t border-slate-200/60 dark:border-slate-800/80 text-[10px]">
          <div class="bg-white/80 dark:bg-zinc-900/80 p-2 rounded-xl border border-slate-100 dark:border-slate-800">
            <span class="text-slate-400 block text-[9px] font-medium">Available Routes</span><strong class="${color.text} text-xs font-black">${item.availRoutes.toLocaleString()}</strong>
          </div>
          <div class="bg-white/80 dark:bg-zinc-900/80 p-2 rounded-xl border border-slate-100 dark:border-slate-800 text-right">
            <span class="text-slate-400 block text-[9px] font-medium">Available Volume</span>
            <strong class="text-slate-800 dark:text-slate-200 text-xs font-black">${fmt2(item.availTrips)} <span class="text-[9px] text-slate-400 font-normal">trips/wk</span></strong>
            <div class="text-[9px] text-emerald-600 dark:text-emerald-400 font-semibold">(~${fmtInt(item.availTripsDay)} trips/day)</div>
          </div>
        </div>
      </div>
    `;
    })
    .join('');
  if (typeof window.lucide !== 'undefined') window.lucide.createIcons({ root: truckListEl });
}

function renderExecCarrierCapacity(carrierAvailMap, allRoutesList) {
  const availCapCountEl = document.getElementById('exec-avail-cap-count');
  const fmt2 = (val) =>
    (Number(val) || 0).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  const fmtInt = (val) => Math.round(Number(val) || 0).toLocaleString('en-US');

  window.drawCarrierCardElements = function (carriers) {
    const listEl = document.getElementById('exec-avail-cap-list');
    if (!listEl) return;
    if (!carriers || carriers.length === 0) {
      listEl.innerHTML = `<div class="col-span-full py-8 text-center text-xs text-slate-400 font-sans">No carrier matching your criteria</div>`;
      return;
    }

    listEl.innerHTML = carriers
      .map((item) => {
        const color = getAvailColorScale(item.avgAvail);
        return `
        <div class="carrier-item-card p-3 rounded-2xl bg-slate-50/80 dark:bg-zinc-950/70 border border-slate-200/80 dark:border-slate-800 hover:border-emerald-500 hover:shadow-md transition-all flex flex-col justify-between space-y-2.5 font-sans">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0"><span class="font-extrabold text-xs text-slate-800 dark:text-slate-100 block truncate" title="${escapeAttr(item.name)}">${escapeHtml(item.name)}</span><span class="text-[10px] text-slate-400 font-medium">${item.count.toLocaleString()} routes registered</span></div>
            <div class="text-right shrink-0"><span class="text-xs font-black ${color.text} block">${fmt2(item.avgAvail)}%</span><span class="text-[9px] text-slate-400 uppercase tracking-wider">Available</span></div>
          </div>
          <div class="w-full bg-slate-200 dark:bg-zinc-800 h-1.5 rounded-full overflow-hidden"><div class="h-full rounded-full transition-all duration-500" style="width: ${Math.min(item.avgAvail, 100)}%; background-color: ${color.hex};"></div></div>
          <div class="flex items-center justify-between text-[10px] pt-1 border-t border-slate-200/50 dark:border-slate-800/80 text-slate-400">
            <span class="font-medium">Available Volume</span><strong class="text-slate-700 dark:text-slate-300 font-bold">${fmt2(item.availTrips)} trips/wk <span class="text-[9px] text-emerald-600 dark:text-emerald-400 font-semibold">(~${fmtInt(item.availTripsDay)} trips/day)</span></strong>
          </div>
        </div>
      `;
      })
      .join('');
    if (typeof window.lucide !== 'undefined') window.lucide.createIcons({ root: listEl });
  };

  const sortedCarrierAvail = Object.entries(carrierAvailMap)
    .map(([name, stat]) => ({
      name,
      count: stat.count,
      trips: stat.trips,
      availTrips: stat.availTrips,
      availTripsDay: stat.availTripsDay,
      avgAvail: stat.count > 0 ? Number((stat.sumAvail / stat.count).toFixed(2)) : 0
    }))
    .sort((a, b) => (b.avgAvail !== a.avgAvail ? b.avgAvail - a.avgAvail : b.count - a.count));

  window.execCarrierListCache = sortedCarrierAvail;
  if (availCapCountEl) availCapCountEl.innerText = `${sortedCarrierAvail.length.toLocaleString()} Carriers`;

  const searchInput = document.getElementById('input-search-carrier');
  if (searchInput && searchInput.value.trim() !== '') filterCarrierCardList(searchInput.value);
  else window.drawCarrierCardElements(sortedCarrierAvail);

  window.execAllRoutesCache = allRoutesList;
}

function updateExecNewOrderMappingSection(sourceData) {
  const container = document.getElementById('exec-region-summary-list');
  if (!container || !sourceData || sourceData.length === 0) {
    if (container)
      container.innerHTML = `<div class="p-6 text-center text-xs text-slate-400 font-sans col-span-full">No active routes found</div>`;
    return;
  }

  const fmt2 = (val) =>
    (Number(val) || 0).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  const fmtInt = (val) => Math.round(Number(val) || 0).toLocaleString('en-US');

  const zoneStats = {};
  sourceData.forEach((row) => {
    const p = row._parsed;
    const origin = String(row.origin || row['ต้นทาง'] || '-').trim();
    const zoneName = String(row.zone || row['Zone'] || '').trim();
    if (zoneName && zoneName !== 'undefined' && zoneName !== '-' && zoneName !== 'null') {
      const workingDays = p ? p.workingDays : getOriginWorkingDays(origin);
      const trips = p ? p.trips : parseNum(row.avg_trip_week ?? row['AVG Trip/Week'], 0);
      const rawTripsDay = row.avg_trip_day ?? row['AVG Trip/Day'];
      const tripsDay = p
        ? p.tripsDay
        : rawTripsDay !== undefined && rawTripsDay !== null && rawTripsDay !== ''
          ? parseNum(rawTripsDay, 0)
          : trips / workingDays;

      const availPct = p ? p.availPct : Math.max(0, 100 - parseNum(row.pct_total, 0));
      const availTrips = p ? p.availTrips : trips * (availPct / 100);
      const availTripsDay = p ? p.availTripsDay : tripsDay * (availPct / 100);

      if (!zoneStats[zoneName])
        zoneStats[zoneName] = {
          totalRoutes: 0,
          availRoutes: 0,
          totalTrips: 0,
          totalTripsDay: 0,
          availTrips: 0,
          availTripsDay: 0
        };

      zoneStats[zoneName].totalRoutes += 1;
      zoneStats[zoneName].totalTrips += trips;
      zoneStats[zoneName].totalTripsDay += tripsDay;

      if (availPct > 0) {
        zoneStats[zoneName].availRoutes += 1;
        zoneStats[zoneName].availTrips += availTrips;
        zoneStats[zoneName].availTripsDay += availTripsDay;
      }
    }
  });

  const sortedZones = Object.entries(zoneStats)
    .map(([zoneName, stat]) => ({
      zoneName,
      totalRoutes: stat.totalRoutes,
      availRoutes: stat.availRoutes,
      totalTrips: stat.totalTrips,
      totalTripsDay: stat.totalTripsDay,
      availTrips: stat.availTrips,
      availTripsDay: stat.availTripsDay,
      zoneAvailPct: stat.totalRoutes > 0 ? (stat.availRoutes / stat.totalRoutes) * 100 : 0
    }))
    .sort((a, b) =>
      b.zoneAvailPct !== a.zoneAvailPct ? b.zoneAvailPct - a.zoneAvailPct : b.availRoutes - a.availRoutes
    );

  if (sortedZones.length === 0) {
    container.innerHTML = `<div class="p-6 text-center text-xs text-slate-400 font-sans col-span-full">No active routes for selected filter</div>`;
    return;
  }

  container.innerHTML = sortedZones
    .map(
      (item) => `
    <div onclick="window.selectExecZoneCard('${escapeAttr(item.zoneName)}', this)" class="p-4 rounded-2xl bg-white dark:bg-zinc-950 border border-slate-200/90 dark:border-slate-800 hover:border-orange-500 cursor-pointer transition-all flex items-center justify-between font-sans shadow-sm hover:shadow-md">
      <div>
        <h5 class="text-sm font-extrabold text-slate-800 dark:text-white mb-1">${escapeHtml(item.zoneName)}</h5>
        <p class="text-[11px] text-slate-400 font-medium">
          ${item.totalRoutes.toLocaleString()} routes (${fmt2(item.totalTrips)} trips/wk • ~${fmtInt(item.totalTripsDay)} trips/day)
        </p>
      </div>
      <div class="text-right">
        <div class="text-sm font-black text-emerald-600 dark:text-emerald-400 mb-1">
          ${item.availRoutes.toLocaleString()} routes <span class="text-xs">(${fmt2(item.zoneAvailPct)}%)</span>
        </div>
        <p class="text-[11px] text-slate-400 font-medium">
          ${fmt2(item.availTrips)} trips/wk (~${fmtInt(item.availTripsDay)} trips/day)
        </p>
      </div>
    </div>
  `
    )
    .join('');
}

function selectExecZoneCard(zoneName, cardEl) {
  const isAlreadyActive = cardEl && cardEl.classList.contains('ring-orange-500');
  if (isAlreadyActive) {
    closeExecZoneDetailTable();
    return;
  }

  window.currentSelectedZone = cleanAllSpaces(zoneName);

  document.querySelectorAll('#exec-region-summary-list > div').forEach((card) => {
    card.classList.remove('ring-2', 'ring-orange-500', 'border-orange-500', 'shadow-md');
    card.classList.add('border-slate-200/90', 'dark:border-slate-800');
  });

  if (cardEl) {
    cardEl.classList.remove('border-slate-200/90', 'dark:border-slate-800');
    cardEl.classList.add('ring-2', 'ring-orange-500', 'border-orange-500', 'shadow-md');
  }

  highlightRegionOnExecMap(zoneName);
  showExecZoneDetailsTable(zoneName);

  const filteredRoutes = getExecFilteredRoutes();
  updateExecAdvancedAnalytics(filteredRoutes);
}

function closeExecZoneDetailTable() {
  window.currentSelectedZone = null;
  const panel = document.getElementById('exec-zone-detail-panel');
  if (panel) {
    panel.classList.add('hidden');
    panel.style.display = 'none';
  }
  document.querySelectorAll('#exec-region-summary-list > div').forEach((card) => {
    card.classList.remove('ring-2', 'ring-orange-500', 'border-orange-500', 'shadow-md');
    card.classList.add('border-slate-200/90', 'dark:border-slate-800');
  });
  resetExecMapHighlight();
  const filteredRoutes = getExecFilteredRoutes();
  updateExecAdvancedAnalytics(filteredRoutes);
}

function getExecFilteredRoutes() {
  const allRoutes = getExecYearFilteredData(window.globalRouteSheetData || []);
  const selectedProvinces = getMultiSelectValues('exec-province');
  const isAllProv = selectedProvinces.includes('all') || selectedProvinces.length === 0;

  return allRoutes.filter((row) => {
    const p = row._parsed ? row._parsed.cleanProv : cleanAllSpaces(row.province);
    const matchProv = isAllProv || selectedProvinces.some((sel) => p === sel || p.includes(sel) || sel.includes(p));
    let matchZone = true;
    if (window.currentSelectedZone) {
      const z = row._parsed ? row._parsed.cleanZone : cleanAllSpaces(row.zone);
      matchZone =
        z === window.currentSelectedZone ||
        z.includes(window.currentSelectedZone) ||
        window.currentSelectedZone.includes(z);
    }
    return matchProv && matchZone;
  });
}

function showExecZoneDetailsTable(zoneName) {
  const panel = document.getElementById('exec-zone-detail-panel');
  const tbody = document.getElementById('exec-zone-table-body');
  if (!panel || !tbody) return;

  const matchedRoutes = getExecFilteredRoutes();

  matchedRoutes.sort((a, b) => {
    const availA = a._parsed?.availPct ?? Math.max(0, 100 - parseNum(a.pct_total));
    const availB = b._parsed?.availPct ?? Math.max(0, 100 - parseNum(b.pct_total));
    if (availB !== availA) return availB - availA;
    const tripsA = a._parsed?.trips ?? parseNum(a.avg_trip_week);
    const tripsB = b._parsed?.trips ?? parseNum(b.avg_trip_week);
    return tripsB - tripsA;
  });

  const titleEl = document.getElementById('exec-selected-zone-name');
  const badgeEl = document.getElementById('exec-selected-zone-badge');
  if (titleEl) titleEl.innerText = zoneName;
  if (badgeEl) badgeEl.innerText = `${matchedRoutes.length.toLocaleString()} Routes`;

  if (matchedRoutes.length === 0) {
    tbody.innerHTML = `<tr><td colspan="9" class="p-6 text-center text-slate-400 font-sans">No route data found in zone ${escapeHtml(zoneName)}.</td></tr>`;
  } else {
    tbody.innerHTML = matchedRoutes
      .map((row) => {
        const p = row._parsed;
        const origin = row.origin || '-';
        const customer = row.customer_name || '-';
        const shipToDesc = row.ship_to_desc || row.province || '-';
        const avgTrip = p ? p.trips : parseNum(row.avg_trip_week ?? row['AVG Trip/Week']);
        const rawTripsDay = row.avg_trip_day ?? row['AVG Trip/Day'];
        const avgTripDay = p
          ? p.tripsDay
          : rawTripsDay !== undefined && rawTripsDay !== null && rawTripsDay !== ''
            ? parseNum(rawTripsDay, 0)
            : avgTrip / getOriginWorkingDays(origin);
        const availPct = p ? p.availPct : Math.max(0, 100 - parseNum(row.pct_total));
        const color = getAvailColorScale(availPct);

        return `
        <tr class="hover:bg-slate-100/60 dark:hover:bg-zinc-900/60 transition-colors font-sans border-b border-slate-100 dark:border-slate-800/60 text-xs">
          <td class="p-2.5 font-bold text-slate-800 dark:text-slate-200">${escapeHtml(origin)}</td>
          <td class="p-2.5 max-w-[220px]"><strong class="block truncate">${escapeHtml(customer)}</strong><span class="text-[10px] text-slate-400 block truncate">${escapeHtml(shipToDesc)}</span></td>
          <td class="p-2.5 font-medium">${escapeHtml(row.province || '-')}</td>
          <td class="p-2.5 text-slate-500">${escapeHtml(row.product_category || '-')}</td>
          <td class="p-2.5 text-slate-500">${escapeHtml(row.truck_type || '-')}</td>
          <td class="p-2.5 font-semibold text-orange-600 dark:text-orange-400">${escapeHtml(row.fwd_agent_desc || 'ไม่ระบุ')}</td>
          <td class="p-2.5 text-center font-Sarabun font-bold">${formatNum(avgTrip)}</td>
          <td class="p-2.5 text-center font-Sarabun font-bold text-slate-600 dark:text-slate-300">${formatNum(avgTripDay)}</td>
          <td class="p-2.5 text-right font-Sarabun font-bold ${color.text}">${Math.round(availPct)}%</td>
        </tr>
      `;
      })
      .join('');
  }

  panel.classList.remove('hidden');
  panel.style.display = 'block';
  if (typeof window.lucide !== 'undefined') window.lucide.createIcons({ root: panel });
}

function filterCarrierCardList(keyword) {
  const key = (keyword || '').trim().toLowerCase();
  const allList = window.execCarrierListCache || [];
  if (typeof window.drawCarrierCardElements === 'function') {
    window.drawCarrierCardElements(!key ? allList : allList.filter((item) => item.name.toLowerCase().includes(key)));
  }
}

// ==============================================================================
// 7. ROUTE DASHBOARD & FILTERING LOGIC
// ==============================================================================
function getMultiSelectValues(filterId) {
  const checkboxes = document.querySelectorAll(`.checkbox-${filterId}`);
  if (!checkboxes || checkboxes.length === 0) return ['all'];
  const selected = Array.from(checkboxes)
    .filter((cb) => cb.checked)
    .map((cb) => cleanAllSpaces(cb.value));
  return selected.length === 0 || selected.includes('all') ? ['all'] : selected;
}

function updateFilterLabel(filterId, defaultLabel = 'All') {
  const checkboxes = document.querySelectorAll(`.checkbox-${filterId}`);
  const labelEl = document.getElementById(`label-${filterId}`);
  if (!labelEl) return;

  const selected = Array.from(checkboxes)
    .filter((cb) => cb.checked && cb.value !== 'ALL')
    .map((cb) => cb.value);
  if (selected.length === 0) {
    labelEl.innerText = t(defaultLabel);
    labelEl.className = 'truncate text-slate-500 dark:text-slate-400 font-normal';
  } else if (selected.length === 1) {
    labelEl.innerText = selected[0];
    labelEl.className = 'truncate text-slate-800 dark:text-slate-200 font-bold';
  } else {
    labelEl.innerText = `${selected.length} Selected`;
    labelEl.className =
      'truncate text-orange-600 dark:text-orange-400 font-bold bg-orange-100 dark:bg-orange-500/20 px-2 py-0.5 rounded-md';
  }
}

function toggleCustomDropdown(dropdownId) {
  const targetDropdown = document.getElementById(dropdownId);
  const isCurrentlyHidden = targetDropdown?.classList.contains('hidden');

  document.querySelectorAll('.custom-select-dropdown').forEach((el) => {
    el.classList.add('hidden');
  });
  document
    .querySelectorAll('.custom-select-container button svg, .custom-select-container button i')
    .forEach((icon) => {
      icon.classList.remove('rotate-180');
    });

  if (isCurrentlyHidden && targetDropdown) {
    if (dropdownId === 'dropdown-exec-province' && !execProvinceFilterPopulated) {
      populateExecProvinceMultiSelect(execProvinceFilterData);
      execProvinceFilterPopulated = true;
    } else if (dropdownId.startsWith('dropdown-filter-')) {
      populateDashboardFilter(dropdownId.slice('dropdown-'.length));
    }
    targetDropdown.classList.remove('hidden');
    const icon = targetDropdown.closest('.custom-select-container')?.querySelector('button svg, button i');
    if (icon) icon.classList.add('rotate-180', 'transition-transform', 'duration-200');
  }
}

function filterDropdownList(filterId, keyword) {
  const container = document.getElementById(`list-${filterId}`);
  if (!container) return;
  const items = container.querySelectorAll('.dropdown-item');
  const searchKey = keyword.trim().toLowerCase();
  items.forEach((item) => {
    const isAllOption = item.querySelector('input')?.value === 'ALL';
    const text = item.innerText.toLowerCase();
    item.style.display = isAllOption || text.includes(searchKey) ? 'flex' : 'none';
  });
}

function handleCheckboxChange(filterId, value) {
  const checkboxes = document.querySelectorAll(`.checkbox-${filterId}`);
  const allCheckbox = Array.from(checkboxes).find((cb) => cb.value === 'ALL');

  if (value === 'ALL') {
    if (allCheckbox?.checked) {
      checkboxes.forEach((cb) => {
        if (cb.value !== 'ALL') cb.checked = false;
      });
    } else if (allCheckbox) {
      allCheckbox.checked = true;
    }
  } else {
    const anyChecked = Array.from(checkboxes).some((cb) => cb.value !== 'ALL' && cb.checked);
    if (allCheckbox) allCheckbox.checked = !anyChecked;
  }

  updateFilterLabel(filterId, filterId === 'exec-province' ? 'All Provinces' : 'All');
  if (filterId === 'exec-province') {
    const filteredRoutes = getExecFilteredRoutes();
    updateExecNewOrderMappingSection(filteredRoutes);
    updateExecAdvancedAnalytics(filteredRoutes);
    renderExecRouteHeatmap(filteredRoutes);
  } else {
    applyDynamicFilters();
  }
}

function populateExecProvinceMultiSelect(routeData) {
  const container = document.getElementById('dropdown-exec-province');
  if (!container) return;
  if (!routeData || routeData.length === 0) {
    container.innerHTML = `<div class="p-3 text-center text-xs text-slate-400">No provinces available</div>`;
    return;
  }
  const provinces = [...new Set(routeData.map((r) => String(r.province || '').trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, 'th')
  );
  let html = `
    <div class="p-1 mb-1 border-b sticky top-0 bg-white dark:bg-zinc-900 z-10 font-sans">
      <div class="relative"><i data-lucide="search" class="w-3 h-3 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400"></i><input type="text" placeholder="Search All Provinces..." oninput="filterDropdownList('exec-province', this.value)" onclick="event.stopPropagation()" class="w-full pl-7 pr-2 py-1 rounded-lg text-[11px] border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-zinc-950 text-slate-800 dark:text-slate-200 outline-none focus:border-orange-500"></div>
    </div>
    <div id="list-exec-province" class="max-h-44 overflow-y-auto custom-scrollbar flex flex-col gap-0.5 pr-0.5 font-sans">
      <label class="dropdown-item flex items-center gap-2.5 px-2.5 py-1.5 hover:bg-orange-50 dark:hover:bg-orange-500/10 rounded-lg cursor-pointer transition-colors group">
        <input type="checkbox" value="ALL" class="checkbox-exec-province w-3.5 h-3.5 rounded border-slate-300 accent-[#f97316] focus:ring-[#f97316] transition-all cursor-pointer" checked onchange="window.handleCheckboxChange('exec-province', 'ALL')">
        <span class="text-xs font-bold">All Provinces</span>
      </label>
  `;
  html += provinces
    .map(
      (prov) =>
        `<label class="dropdown-item flex items-center gap-2.5 px-2.5 py-1.5 hover:bg-slate-50 dark:hover:bg-zinc-800/50 rounded-lg cursor-pointer transition-colors group"><input type="checkbox" value="${escapeAttr(prov)}" class="checkbox-exec-province w-3.5 h-3.5 rounded border-slate-300 accent-[#f97316] focus:ring-[#f97316]" onchange="window.handleCheckboxChange('exec-province', '${escapeAttr(prov)}')"><span class="text-xs truncate">${escapeHtml(prov)}</span></label>`
    )
    .join('');
  html += `</div>`;
  container.innerHTML = html;
  updateFilterLabel('exec-province', 'All Provinces');
  if (typeof window.lucide !== 'undefined') window.lucide.createIcons({ root: container });
}

window.selectedDashYear = String(new Date().getFullYear());

function getDashYearFilteredData(routes = window.globalRouteSheetData || []) {
  const targetYear = String(window.selectedDashYear || new Date().getFullYear());
  if (targetYear === 'all') return routes;

  return routes.filter((row) => {
    const y =
      row._parsed?.dataYear ?? (row.data_year !== undefined && row.data_year !== null ? Number(row.data_year) : null);
    return y !== null && String(y) === targetYear;
  });
}

function renderDashYearButtons(routes = []) {
  const container = document.getElementById('dash-year-filter-group');
  const badgeEl = document.getElementById('dash-year-active-badge');
  if (!container) return;

  const currentYear = new Date().getFullYear();
  const dbYears = new Set();

  routes.forEach((row) => {
    const y =
      row._parsed?.dataYear ?? (row.data_year !== undefined && row.data_year !== null ? Number(row.data_year) : null);
    if (y && !Number.isNaN(y)) dbYears.add(Number(y));
  });

  if (dbYears.size > 0 && window.selectedDashYear !== 'all' && !dbYears.has(Number(window.selectedDashYear))) {
    window.selectedDashYear = String(Math.max(...dbYears));
  }

  const yearSet = new Set([currentYear, ...dbYears]);
  const sortedYears = Array.from(yearSet).sort((a, b) => a - b);
  const activeVal = String(window.selectedDashYear || currentYear);

  if (badgeEl) {
    badgeEl.innerText = activeVal === 'all' ? 'All Years' : `Year ${activeVal}`;
  }

  const getBtnClass = (isActive) =>
    isActive
      ? 'dash-year-btn flex-1 py-1.5 px-2.5 rounded-lg text-xs font-bold transition-all cursor-pointer bg-[#f97316] text-white shadow-sm'
      : 'dash-year-btn flex-1 py-1.5 px-2.5 rounded-lg text-xs font-bold transition-all cursor-pointer text-slate-600 dark:text-slate-300 hover:bg-white/50 dark:hover:bg-zinc-700/50';

  const allBtnHtml = `<button type="button" data-year="all" onclick="window.selectDashYear('all')" class="${getBtnClass(activeVal === 'all')}">All</button>`;
  const yearBtnsHtml = sortedYears
    .map(
      (yr) =>
        `<button type="button" data-year="${yr}" onclick="window.selectDashYear('${yr}')" class="${getBtnClass(activeVal === String(yr))}">${yr}</button>`
    )
    .join('');

  container.innerHTML = allBtnHtml + yearBtnsHtml;
}

window.selectDashYear = async function (yearVal) {
  window.selectedDashYear = String(yearVal);
  renderDashYearButtons(window.globalRouteSheetData || []);
  syncTrendDateWithMapYear(true);

  const yearData = getDashYearFilteredData(window.globalRouteSheetData || []);
  populateDashboardFilters(yearData);
  await applyDynamicFilters();
};

const DASHBOARD_FILTER_LABELS = {
  'filter-origin-zone': 'All Origin Zones',
  'filter-origin-dc': 'All Origin DCs',
  'filter-carrier': 'All Carriers',
  'filter-truck-type': 'All Truck Types',
  'filter-dest-region': 'All Zones',
  'filter-dest-province': 'All Provinces',
  'filter-customer-type': 'All Types',
  'filter-customer-name': 'All Customers',
  'filter-shipto-desc': 'All Locations',
  'filter-product-cat': 'All Categories'
};

function populateDashboardFilters(data) {
  dashboardFilterData = Array.isArray(data) ? data : [];
  dashboardFiltersReady = true;
  for (const filterId of populatedDashboardFilters) {
    const container = document.getElementById(`dropdown-${filterId}`);
    if (container) container.innerHTML = '';
    updateFilterLabel(filterId, DASHBOARD_FILTER_LABELS[filterId]);
  }
  populatedDashboardFilters.clear();
}

function populateDashboardFilter(filterId) {
  const defaultLabel = DASHBOARD_FILTER_LABELS[filterId];
  if (!defaultLabel || populatedDashboardFilters.has(filterId)) return;
  const translatedDefaultLabel = t(defaultLabel);

  const getUniqueValues = (keyEN) => {
    const set = new Set();
    dashboardFilterData.forEach((row) => {
      const val = String(row[keyEN] || '').trim();
      if (val && val !== 'undefined' && val !== '-') set.add(val);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'th'));
  };

  const container = document.getElementById(`dropdown-${filterId}`);
  if (!container) return;
  let html = `
      <div class="p-1 mb-1 border-b sticky top-0 bg-white dark:bg-zinc-900 z-10"><div class="relative"><i data-lucide="search" class="w-3 h-3 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400"></i><input type="text" placeholder="Search ${translatedDefaultLabel}..." oninput="window.filterDropdownList('${filterId}', this.value)" onclick="event.stopPropagation()" class="w-full pl-7 pr-2 py-1 rounded-lg text-[11px] border outline-none focus:border-orange-500 bg-slate-50 dark:bg-zinc-950 dark:border-slate-700"></div></div>
      <div id="list-${filterId}" class="max-h-44 overflow-y-auto custom-scrollbar flex flex-col gap-0.5"><label class="dropdown-item flex items-center gap-2.5 px-2.5 py-1.5 hover:bg-orange-50 dark:hover:bg-orange-500/10 rounded-lg cursor-pointer"><input type="checkbox" value="ALL" class="checkbox-${filterId} w-3.5 h-3.5 rounded border-slate-300 accent-[#f97316]" checked onchange="window.handleCheckboxChange('${filterId}', 'ALL')"><span class="text-xs font-bold">${translatedDefaultLabel}</span></label>
    `;
  const options =
    filterId === 'filter-origin-zone'
      ? [
          ...new Set(
            Object.values(window.originLocationMap || {})
              .map((location) => location.zone)
              .filter(Boolean)
          )
        ].sort((a, b) => a.localeCompare(b, 'th'))
      : getUniqueValues(
          {
            'filter-origin-dc': 'origin',
            'filter-carrier': 'fwd_agent_desc',
            'filter-truck-type': 'truck_type',
            'filter-dest-region': 'zone',
            'filter-dest-province': 'province',
            'filter-customer-type': 'customer_type',
            'filter-customer-name': 'customer_name',
            'filter-shipto-desc': 'ship_to_desc',
            'filter-product-cat': 'product_category'
          }[filterId]
        );
  html += options
    .map(
      (opt) =>
        `<label class="dropdown-item flex items-center gap-2.5 px-2.5 py-1.5 hover:bg-slate-50 dark:hover:bg-zinc-800/50 rounded-lg cursor-pointer"><input type="checkbox" value="${escapeAttr(opt)}" class="checkbox-${filterId} w-3.5 h-3.5 rounded border-slate-300 accent-[#f97316]" onchange="window.handleCheckboxChange('${filterId}', '${escapeAttr(opt)}')"><span class="text-xs truncate">${escapeHtml(opt)}</span></label>`
    )
    .join('');
  html += `</div>`;
  container.innerHTML = html;
  populatedDashboardFilters.add(filterId);
  updateFilterLabel(filterId, defaultLabel);
  if (typeof window.lucide !== 'undefined') window.lucide.createIcons({ root: container });
}

function filterByMinOriginProvinceOpTripsDay(rows, minTrips) {
  if (!minTrips || minTrips <= 0) return rows;

  const groupOpTripsDay = {};
  rows.forEach((row) => {
    const p = row._parsed;
    if (!p) return;
    const key = `${p.cleanOrigin}__${p.cleanProv}`;
    const opTripsDay = (Number(p.tripsDay) || 0) * ((Number(p.pctOp) || 0) / 100);
    groupOpTripsDay[key] = (groupOpTripsDay[key] || 0) + opTripsDay;
  });

  return rows.filter((row) => {
    const p = row._parsed;
    if (!p) return false;
    const key = `${p.cleanOrigin}__${p.cleanProv}`;
    return (groupOpTripsDay[key] || 0) >= minTrips;
  });
}

async function applyDynamicFilters() {
  if (!window.globalRouteSheetData || window.globalRouteSheetData.length === 0) return;

  const searchKeyword = (document.querySelector('#filters-content input[type="text"]')?.value || '')
    .trim()
    .toLowerCase();
  const selCarriers = getMultiSelectValues('filter-carrier');
  const selTruckTypes = getMultiSelectValues('filter-truck-type');
  const selOriginDCs = getMultiSelectValues('filter-origin-dc');
  const selOriginZones = getMultiSelectValues('filter-origin-zone');
  const selDestRegions = getMultiSelectValues('filter-dest-region');
  const selDestProvinces = getMultiSelectValues('filter-dest-province');
  const selCustomerTypes = getMultiSelectValues('filter-customer-type');
  const selCustomerNames = getMultiSelectValues('filter-customer-name');
  const selShipToDescs = getMultiSelectValues('filter-shipto-desc');
  const selProducts = getMultiSelectValues('filter-product-cat');

  const minBackhaul = parseFloat(document.getElementById('filter-backhaul-min')?.value) || 0;
  const maxBackhaul = parseFloat(document.getElementById('filter-backhaul-max')?.value) || 100;
  const minAvailTrips = parseFloat(document.getElementById('filter-min-avail-trips')?.value) || 0;
  const heatMetric = document.getElementById('filter-heat-metric')?.value || 'all';

  const isAll = (arr) => arr.includes('all') || arr.length === 0;
  const matchCriteria = (selectedList, cleanVal) => {
    if (isAll(selectedList)) return true;
    return selectedList.some((val) => val !== 'all' && (cleanVal.includes(val) || val.includes(cleanVal)));
  };

  const hasOriginZoneFilter = !isAll(selOriginZones);

  const baseYearData = getDashYearFilteredData(window.globalRouteSheetData);
  let filteredData = baseYearData.filter((row) => {
    const p = row._parsed;
    if (!p) return false;
    if (p.availPct < minBackhaul || p.availPct > maxBackhaul) return false;
    if (heatMetric === 'quota' && p.availPct <= 0) return false;

    if (!matchCriteria(selCarriers, p.cleanCarrier)) return false;
    if (!matchCriteria(selTruckTypes, p.cleanTruck)) return false;
    if (!matchCriteria(selOriginDCs, p.cleanOrigin)) return false;
    if (!matchCriteria(selDestRegions, p.cleanZone)) return false;
    if (!matchCriteria(selDestProvinces, p.cleanProv)) return false;
    if (!matchCriteria(selCustomerTypes, p.cleanCustomerType)) return false;
    if (!matchCriteria(selCustomerNames, p.cleanCustomer)) return false;
    if (!matchCriteria(selShipToDescs, p.cleanShipTo)) return false;
    if (!matchCriteria(selProducts, p.cleanProduct)) return false;

    if (hasOriginZoneFilter) {
      const originInfo = window.originLocationMap ? window.originLocationMap[p.cleanOrigin] : null;
      if (hasOriginZoneFilter && !matchCriteria(selOriginZones, cleanAllSpaces(originInfo?.zone))) return false;
    }

    if (searchKeyword && !p.searchIndex.includes(searchKeyword)) return false;
    return true;
  });

  if (minAvailTrips > 0) {
    filteredData = filterByMinOriginProvinceOpTripsDay(filteredData, minAvailTrips);
  }

  window.currentFilteredData = filteredData;
  currentPage = 1;
  renderTable(filteredData);

  clearTimeout(mapRenderDebounceTimer);
  mapRenderDebounceTimer = setTimeout(() => {
    if (window.state.activeMenuId === 'dashboard') updateMapDisplay(filteredData);

    const trendContainer = document.getElementById('trend-chart-container');
    if (trendContainer && !trendContainer.classList.contains('hidden')) {
      window.renderTrendChart(false);
    }
  }, 250);
}

function resetMapFilters() {
  window.selectedDashYear = String(new Date().getFullYear());
  renderDashYearButtons(window.globalRouteSheetData || []);

  const searchInput = document.querySelector('#filters-content input[type="text"]');
  if (searchInput) searchInput.value = '';

  const currentYearData = getDashYearFilteredData(window.globalRouteSheetData || []);
  populateDashboardFilters(currentYearData);

  const filterIds = [
    'filter-carrier',
    'filter-truck-type',
    'filter-origin-zone',
    'filter-origin-dc',
    'filter-dest-region',
    'filter-dest-province',
    'filter-customer-type',
    'filter-customer-name',
    'filter-shipto-desc',
    'filter-product-cat'
  ];
  filterIds.forEach((id) => {
    const checkboxes = document.querySelectorAll(`.checkbox-${id}`);
    checkboxes.forEach((cb) => {
      cb.checked = cb.value === 'ALL';
    });
    const defaultLabel = document.getElementById(`label-${id}`)?.dataset.default || 'All';
    updateFilterLabel(id, defaultLabel);
  });

  const minInput = document.getElementById('filter-backhaul-min');
  const maxInput = document.getElementById('filter-backhaul-max');
  const minTripsInput = document.getElementById('filter-min-avail-trips');
  if (minInput) minInput.value = '';
  if (maxInput) maxInput.value = '';
  if (minTripsInput) minTripsInput.value = '';

  const metricEl = document.getElementById('filter-heat-metric');
  if (metricEl) metricEl.value = 'all';

  window.state.activeFilters.heatMetric = 'all';
  window.state.activeFilters.displayMode = 'routes';

  document.querySelectorAll('#display-mode-segmented .mode-btn').forEach((btn) => {
    const mode = btn.getAttribute('data-mode');
    btn.className =
      mode === 'routes'
        ? 'mode-btn flex-1 py-1.5 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 bg-[#f97316] text-white shadow-sm'
        : 'mode-btn flex-1 py-1.5 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 text-slate-600 dark:text-slate-300 hover:bg-white/50 dark:hover:bg-zinc-700/50';
  });

  window.showToast('Filters cleared');
  applyDynamicFilters();
}

function groupRouteData(filteredData = [], trendSync = null) {
  const groupedRoutes = {};

  filteredData.forEach((row) => {
    const p = row._parsed;
    if (!p) return;
    const routeKey = p.distinctKey;

    const synced = trendSync ? trendSync.getMetrics(p.rowMatchKey, p.fallbackMatchKey, p.trips) : null;
    const rowTrips = synced ? synced.trips : p.trips;
    const rowAvailTrips = synced ? rowTrips * (p.availPct / 100) : p.availTrips;
    const rowOffPeak = synced ? synced.offPeak : p.offPeakTrips;
    const rowPeak = synced ? synced.peak : p.peakTrips;

    if (!groupedRoutes[routeKey]) {
      groupedRoutes[routeKey] = {
        id: 'grp-' + Math.random().toString(36).substring(2, 11),
        origin: row.origin || '-',
        zone: row.zone || '-',
        province: row.province || '-',
        customerName: row.customer_name || '-',
        customerType: row.customer_type || '-',
        shipToDesc: row.ship_to_desc || row.province || '-',
        productCat: row.product_category || '-',
        truckType: row.truck_type || '-',
        mapRouteKey: p.mapRouteKey,
        uniqueSubcons: new Set(),
        totalTrips: 0,
        totalAvailTrips: 0,
        totalOffPeak: 0,
        totalPeak: 0,
        sumPct: 0,
        availablePct: 0,
        vendors: []
      };
    }

    if (p.cleanCarrier && p.cleanCarrier !== '-') {
      groupedRoutes[routeKey].uniqueSubcons.add(row.fwd_agent_desc);
    }

    groupedRoutes[routeKey].totalTrips += rowTrips;
    groupedRoutes[routeKey].totalAvailTrips += rowAvailTrips;
    groupedRoutes[routeKey].totalOffPeak += rowOffPeak;
    groupedRoutes[routeKey].totalPeak += rowPeak;
    groupedRoutes[routeKey].sumPct += p.totalPct;
    groupedRoutes[routeKey].vendors.push({
      ...row,
      _tableMetrics: {
        trips: rowTrips,
        availTrips: rowAvailTrips,
        offPeak: rowOffPeak,
        peak: rowPeak
      }
    });
  });

  Object.values(groupedRoutes).forEach((grp) => {
    const count = grp.vendors.length;
    grp.availablePct = Math.max(0, Math.round(100 - (count > 0 ? grp.sumPct / count : 0)));
    grp.vendors.sort((a, b) => b._tableMetrics.availTrips - a._tableMetrics.availTrips);
  });

  return groupedRoutes;
}

function setTableVolumeSummary(total, available, unit) {
  const fmt2 = (value) =>
    (Number(value) || 0).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  const values = {
    'ops-total-volume': fmt2(total),
    'ops-avail-volume': fmt2(available),
    'ops-total-volume-unit': unit,
    'ops-avail-volume-unit': unit
  };

  Object.entries(values).forEach(([id, value]) => {
    const element = document.getElementById(id);
    if (element) element.innerText = value;
  });
}

function renderTable(filteredData = []) {
  const tbody = document.getElementById('table-body');
  if (!tbody) return;

  const trendSync = getActiveTrendSyncContext();
  const unitLabel = trendSync?.label || 'Trip/Week';
  window.currentTableUnitLabel = unitLabel;
  window.currentTableUnit = trendSync?.unit || 'trips/wk';
  window.currentTableValueHeader = trendSync?.header || 'Avg Trip/Week';

  let tableData = filteredData;
  if (trendSync?.selectedTimeframe === 'year') {
    tableData = getTrendActiveRoutesAndFilterState('year').activeRoutes;
  }
  const groupedRoutes = groupRouteData(tableData, trendSync);
  const routeKeys = Object.keys(groupedRoutes);

  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.innerText = text;
  };
  if (routeKeys.length === 0) {
    window.currentGroupKeys = [];
    window.currentGroupMap = {};
    tbody.innerHTML = `<tr><td colspan="7" class="p-6 text-center text-slate-500 font-sans">No routes found for the selected filters.</td></tr>`;
    setText('ops-count', '0');
    setText('ops-avail-groups', '0');
    setText('ops-unavail-groups', '0');
    setText('ops-avail-pct', '0.0%');
    setTableVolumeSummary(0, 0, trendSync?.unit || 'trips/wk');
    document.getElementById('table-pagination').innerHTML = '';
    return;
  }

  let totalTripsSum = 0,
    totalAvailTripsSum = 0,
    availRouteGroupsCount = 0,
    unavailRouteGroupsCount = 0;
  routeKeys.forEach((key) => {
    const grp = groupedRoutes[key];
    totalTripsSum += grp.totalTrips;
    totalAvailTripsSum += grp.totalAvailTrips;
    if (grp.availablePct > 0) availRouteGroupsCount++;
    else unavailRouteGroupsCount++;
  });

  const availPct = ((availRouteGroupsCount / routeKeys.length) * 100).toFixed(1);

  routeKeys.sort((a, b) => {
    const routeA = groupedRoutes[a];
    const routeB = groupedRoutes[b];
    if (routeB.totalTrips !== routeA.totalTrips) return routeB.totalTrips - routeA.totalTrips;
    return String(a).localeCompare(String(b), 'th');
  });

  window.currentGroupKeys = routeKeys;
  window.currentGroupMap = groupedRoutes;

  setText('ops-count', routeKeys.length.toLocaleString());
  setText('ops-avail-groups', availRouteGroupsCount.toLocaleString());
  setText('ops-unavail-groups', unavailRouteGroupsCount.toLocaleString());
  setText('ops-avail-pct', `${availPct}%`);
  setTableVolumeSummary(totalTripsSum, totalAvailTripsSum, trendSync?.unit || 'trips/wk');

  const tripHeaderHtml = trendSync
    ? `${escapeHtml(trendSync.header)} <span class="block text-[9px] font-semibold text-orange-500 normal-case">(${escapeHtml(trendSync.startStr)} ~ ${escapeHtml(trendSync.endStr)})</span>`
    : 'Sum Trip/Week';

  const columns = ['', 'Route', 'Customer & Item', 'Truck (Type)', 'Carriers', tripHeaderHtml, 'Available Backhaul'];
  const thClasses = [
    'p-3 font-bold w-10 text-center',
    'p-3 font-bold',
    'p-3 font-bold',
    'p-3 font-bold whitespace-nowrap',
    'p-3 font-bold text-center whitespace-nowrap',
    'p-3 font-bold whitespace-nowrap',
    'p-3 font-bold min-w-[225px]'
  ];
  document.getElementById('table-head').innerHTML =
    `<tr class="text-[10px] uppercase tracking-wider border-b text-slate-500 border-slate-200 dark:text-slate-400 dark:border-slate-700 bg-slate-50/60 dark:bg-zinc-900/60 font-sans">${columns.map((col, i) => `<th class="${thClasses[i] || 'p-3 font-bold'}">${col}</th>`).join('')}</tr>`;

  renderTablePage();
}

function renderTablePage() {
  const tbody = document.getElementById('table-body');
  if (!tbody) return;
  const groupedRoutes = window.currentGroupMap;
  const routeKeys = window.currentGroupKeys;
  const totalPages = Math.ceil(routeKeys.length / PAGE_SIZE);
  if (currentPage > totalPages) currentPage = 1;
  const startIndex = (currentPage - 1) * PAGE_SIZE;
  const paginatedKeys = routeKeys.slice(startIndex, startIndex + PAGE_SIZE);
  const rowUnitLabel = escapeHtml(window.currentTableUnitLabel || 'Trip/WK');
  const rowAvailUnit = escapeHtml(window.currentTableUnit || 'trips/wk');

  let html = '';
  paginatedKeys.forEach((key) => {
    const grp = groupedRoutes[key];
    const color = getAvailColorScale(grp.availablePct);
    const vendorCount = grp.vendors.length;

    const avgBoonrawd =
      vendorCount > 0
        ? Math.round(
            grp.vendors.reduce((sum, v) => sum + parseNum(v.pct_boonrawd || v['%รับงานต่อสำหรับงานบุญรอด'], 0), 0) /
              vendorCount
          )
        : 0;
    const avgOwn =
      vendorCount > 0
        ? Math.round(
            grp.vendors.reduce((sum, v) => sum + parseNum(v.pct_own || v['%รับงานต่องานของผู้รับเหมาเอง'], 0), 0) /
              vendorCount
          )
        : 0;
    const avgOutside =
      vendorCount > 0
        ? Math.round(
            grp.vendors.reduce(
              (sum, v) => sum + parseNum(v.pct_brf_outside || v['%รับงานต่อ สำหรับงานนอกของ BRF'], 0),
              0
            ) / vendorCount
          )
        : 0;
    const avgPalletsReturn =
      vendorCount > 0
        ? Math.round(
            grp.vendors.reduce(
              (sum, v) =>
                sum + (v._parsed ? v._parsed.palletsReturn : parseNum(v.pallets_return ?? v['Pallets Return'], 0)),
              0
            ) / vendorCount
          )
        : 0;

    html += `
      <tr id="row-${grp.id}" data-map-key="${escapeAttr(grp.mapRouteKey)}" class="text-xs border-b border-slate-100 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-zinc-800/50 transition-colors cursor-pointer font-sans" onclick="window.onTableRowClick('${escapeAttr(grp.mapRouteKey)}', '${grp.id}')">
        <td class="p-3 text-center"><i data-lucide="chevron-right" id="icon-${grp.id}" class="w-4 h-4 text-slate-400 transition-transform duration-200 inline-block"></i></td>
        <td class="p-3 whitespace-nowrap">
          <div class="font-bold text-slate-800 dark:text-white">${escapeHtml(grp.origin)} &rarr; ${escapeHtml(grp.shipToDesc)}</div>
          <div class="text-[10px] text-slate-400">Zone: ${escapeHtml(grp.zone)}</div>
        </td>
        <td class="p-3 max-w-[200px]">
          <div class="font-bold text-slate-800 dark:text-slate-200 truncate"><span>${escapeHtml(grp.customerName)}</span> <span class="text-xs font-normal text-slate-500">(${escapeHtml(grp.productCat)})</span></div>
        </td>
        <td class="p-3 whitespace-nowrap"><div class="font-semibold text-blue-600 dark:text-blue-400">${escapeHtml(grp.truckType)}</div></td>
        <td class="p-3 text-center"><span class="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-slate-300 font-extrabold text-[10px] inline-block">${vendorCount}</span></td>
        <td class="p-3 whitespace-nowrap">
          <div class="font-Sarabun font-bold text-slate-800 dark:text-slate-200">${formatNum(grp.totalTrips)} ${rowUnitLabel}</div>
          <div class="text-[10px] font-Sarabun text-slate-500 dark:text-slate-400 mt-0.5">
            Off: <span class="font-bold text-slate-700 dark:text-slate-300">${formatNum(grp.totalOffPeak)}</span> | On: <span class="font-bold text-slate-700 dark:text-slate-300">${formatNum(grp.totalPeak)}</span>
          </div>
        </td>
        <td class="p-3 min-w-[225px]">
          <div class="flex items-center justify-between text-[10px] font-Sarabun font-bold mb-1">
            <span class="text-slate-500">Available:</span>
            <span class="${color.text}">${grp.availablePct}% <span class="text-slate-400 font-normal">(~${formatNum(grp.totalAvailTrips, 1)} ${rowAvailUnit})</span></span>
          </div>
          <div class="w-full bg-slate-200 dark:bg-zinc-800 h-1.5 rounded-full overflow-hidden flex shadow-inner mb-1">
            <div class="bg-blue-500 h-full transition-all" style="width: ${avgBoonrawd}%" title="BRT ${avgBoonrawd}%"></div>
            <div class="bg-emerald-500 h-full transition-all" style="width: ${avgOwn}%" title="Own ${avgOwn}%"></div>
            <div class="bg-amber-500 h-full transition-all" style="width: ${avgOutside}%" title="Ext ${avgOutside}%"></div>
            <div class="bg-purple-500 h-full transition-all" style="width: ${avgPalletsReturn}%" title="Pallets Return ${avgPalletsReturn}%"></div>
          </div>
          <div class="flex justify-between gap-1.5 text-[9px] font-Sarabun leading-tight whitespace-nowrap">
            <span class="text-blue-500 font-semibold">BRT ${avgBoonrawd}%</span>
            <span class="text-emerald-500 font-semibold">Own ${avgOwn}%</span>
            <span class="text-amber-500 font-semibold">Ext ${avgOutside}%</span>
            <span class="text-purple-500 font-semibold" title="Pallets Return">Plt ${avgPalletsReturn}%</span>
          </div>
        </td>
      </tr>
      <tr id="detail-${grp.id}" class="border-b border-slate-200 dark:border-slate-800 font-sans">
        <td colspan="7" class="p-0">
          <div class="accordion-detail" id="content-${grp.id}" data-loaded="false"></div>
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = html;
  renderPaginationControls(totalPages, routeKeys.length);
  if (typeof window.lucide !== 'undefined') window.lucide.createIcons({ root: tbody });
}

function buildCarrierDetailsHtml(group) {
  const unitLabel = escapeHtml(window.currentTableUnitLabel || 'Trip/Wk');
  const valueHeader = escapeHtml(window.currentTableValueHeader || 'Avg Trip/Week');
  const vendorRows = group.vendors
    .map((vendor) => {
      const parsed = vendor._parsed;
      const metrics = vendor._tableMetrics;
      const carrierName = vendor.fwd_agent_desc || '-';
      const outsideRoute = String(vendor.brf_outside_route || '').trim();
      const availablePct = parsed ? parsed.availPct : Math.max(0, 100 - parseNum(vendor.pct_total, 0));
      const isFull = availablePct === 0;
      const boonrawdPct = parseNum(vendor.pct_boonrawd || vendor['%รับงานต่อสำหรับงานบุญรอด'], 0);
      const ownPct = parseNum(vendor.pct_own || vendor['%รับงานต่องานของผู้รับเหมาเอง'], 0);
      const outsidePct = parseNum(vendor.pct_brf_outside || vendor['%รับงานต่อ สำหรับงานนอกของ BRF'], 0);
      const palletsPct = parsed ? parsed.palletsReturn : parseNum(vendor.pallets_return ?? vendor['Pallets Return'], 0);
      const badgeColor = isFull
        ? 'bg-rose-50 text-rose-600 border border-rose-200'
        : 'bg-emerald-50 text-emerald-600 border border-emerald-200';

      return `
        <tr class="hover:bg-slate-100/60 dark:hover:bg-zinc-900/60 transition-colors">
          <td class="py-3 px-3 font-bold text-slate-800 dark:text-slate-200">
            ${escapeHtml(carrierName)}${outsideRoute && outsideRoute !== '-' ? `<span class="block text-[10px] text-slate-400 font-normal mt-0.5">เส้นทางนอก BRF: ${escapeHtml(outsideRoute)}</span>` : ''}
          </td>
          <td class="py-3 px-2 text-center font-Sarabun font-bold">${formatNum(metrics.trips)}</td>
          <td class="py-3 px-2 text-center font-Sarabun text-slate-500">${formatNum(metrics.offPeak)}</td>
          <td class="py-3 px-2 text-center font-Sarabun text-slate-500">${formatNum(metrics.peak)}</td>
          <td class="py-3 px-3 text-center">
            <span class="px-2.5 py-1 rounded-lg text-xs font-bold inline-flex items-center whitespace-nowrap ${badgeColor}">
              <span class="w-1.5 h-1.5 rounded-full shrink-0 mr-1.5 ${isFull ? 'bg-rose-500 animate-pulse' : 'bg-emerald-500'}"></span>
              ${Math.round(availablePct)}%
            </span>
          </td>
          <td class="py-3 px-3 text-center font-Sarabun font-bold text-slate-700 dark:text-slate-300">${formatNum(metrics.availTrips, 1)}</td>
          <td class="py-3 px-4">
            <div class="max-w-xs mx-auto space-y-1">
              <div class="w-full bg-slate-200 dark:bg-zinc-800 h-2 rounded-full overflow-hidden flex shadow-inner">
                <div class="bg-blue-500 h-full transition-all" style="width: ${boonrawdPct}%" title="BRT ${boonrawdPct}%"></div>
                <div class="bg-emerald-500 h-full transition-all" style="width: ${ownPct}%" title="Own ${ownPct}%"></div>
                <div class="bg-amber-500 h-full transition-all" style="width: ${outsidePct}%" title="Ext ${outsidePct}%"></div>
                <div class="bg-purple-500 h-full transition-all" style="width: ${palletsPct}%" title="Pallets Return ${palletsPct}%"></div>
              </div>
              <div class="flex justify-between gap-1.5 text-[10px] font-Sarabun text-slate-500 dark:text-slate-400 px-0.5 whitespace-nowrap">
                <span class="text-blue-500 font-semibold">BRT ${boonrawdPct}%</span>
                <span class="text-emerald-500 font-semibold">Own ${ownPct}%</span>
                <span class="text-amber-500 font-semibold">Ext ${outsidePct}%</span>
                <span class="text-purple-500 font-semibold" title="Pallets Return">Plt ${palletsPct}%</span>
              </div>
            </div>
          </td>
        </tr>`;
    })
    .join('');

  return `
    <div class="p-4 pl-12 border-l-4 border-orange-500 m-3 rounded-2xl bg-slate-50/80 dark:bg-zinc-950/80 shadow-inner">
      <h4 class="text-xs font-bold mb-2 text-slate-700 dark:text-slate-300">Carriers Details (${group.vendors.length})</h4>
      <table class="w-full text-xs text-left border-collapse">
        <thead class="text-slate-400 dark:text-slate-500 uppercase text-[10px] tracking-wider border-b border-slate-200 dark:border-slate-800">
          <tr>
            <th class="py-2 px-3 font-bold w-1/4">Carrier Name</th>
            <th class="py-2 px-2 font-bold text-center w-20">${valueHeader}</th>
            <th class="py-2 px-2 font-bold text-center w-20">Off Peak (${unitLabel})</th>
            <th class="py-2 px-2 font-bold text-center w-20">On Peak (${unitLabel})</th>
            <th class="py-2 px-3 font-bold text-center w-28">Available Capacity</th>
            <th class="py-2 px-3 font-bold text-center w-28">Available ${unitLabel}</th>
            <th class="py-2 px-3 font-bold text-center">Available Proportion</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-200/60 dark:divide-slate-800/60 text-slate-700 dark:text-slate-300">
          ${vendorRows}
        </tbody>
      </table>
    </div>`;
}

function renderPaginationControls(totalPages, totalItems) {
  const paginationEl = document.getElementById('table-pagination');
  if (!paginationEl) return;
  const startItem = (currentPage - 1) * PAGE_SIZE + 1;
  const endItem = Math.min(currentPage * PAGE_SIZE, totalItems);
  paginationEl.innerHTML = `
    <div class="flex items-center justify-between p-3 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500 font-sans">
      <div>แสดง <strong class="text-slate-800 dark:text-slate-200">${startItem} - ${endItem}</strong> จาก <strong class="text-slate-800 dark:text-slate-200">${totalItems.toLocaleString()}</strong> รายการ</div>
      <div class="flex items-center gap-2">
        <button onclick="window.changePage(-1)" ${currentPage === 1 ? 'disabled' : ''} class="px-3 py-1 rounded-lg border border-slate-200 bg-slate-50 font-bold hover:bg-orange-500 hover:text-white disabled:opacity-30 transition-all cursor-pointer">&lt; ก่อนหน้า</button>
        <span class="font-Sarabun font-bold px-2">หน้า ${currentPage} / ${totalPages}</span>
        <button onclick="window.changePage(1)" ${currentPage === totalPages ? 'disabled' : ''} class="px-3 py-1 rounded-lg border border-slate-200 bg-slate-50 font-bold hover:bg-orange-500 hover:text-white disabled:opacity-30 transition-all cursor-pointer">ถัดไป &gt;</button>
      </div>
    </div>
  `;
}

function changePage(step) {
  currentPage += step;
  renderTablePage();
}

function toggleRouteDetail(routeId) {
  const contentDiv = document.getElementById(`content-${routeId}`);
  const icon = document.getElementById(`icon-${routeId}`);
  if (contentDiv && icon) {
    const shouldExpand = !contentDiv.classList.contains('expanded');
    if (shouldExpand && contentDiv.dataset.loaded !== 'true') {
      const group = Object.values(window.currentGroupMap).find((route) => route.id === routeId);
      if (!group) {
        console.error(`[TABLE] Unable to find route group for detail row ${routeId}`);
        return;
      }
      contentDiv.innerHTML = buildCarrierDetailsHtml(group);
      contentDiv.dataset.loaded = 'true';
    }

    contentDiv.classList.toggle('expanded', shouldExpand);
    if (shouldExpand) {
      contentDiv.style.maxHeight = contentDiv.scrollHeight + 'px';
      icon.style.transform = 'rotate(90deg)';
    } else {
      contentDiv.style.maxHeight = '0px';
      icon.style.transform = 'rotate(0deg)';
    }
  }
}

function onTableRowClick(mapRouteKey, grpId) {
  highlightMapRoute(mapRouteKey);
  toggleRouteDetail(grpId);
}

function focusTableRowByMapKey(mapKey) {
  if (!mapKey) return;
  const tc = document.getElementById('table-container');
  const chevron = document.getElementById('table-chevron');
  if (tc && tc.classList.contains('table-hidden')) {
    window.state.isTableExpanded = true;
    tc.classList.remove('table-hidden');
    tc.classList.add('table-expanded');

    if (chevron && typeof window.lucide !== 'undefined') {
      chevron.setAttribute('data-lucide', 'chevron-down');
      window.lucide.createIcons({ root: chevron.parentElement });
    }
  }

  const cleanTargetKey = cleanAllSpaces(mapKey);
  const yearData = getDashYearFilteredData(window.globalRouteSheetData);
  const matchedRows = yearData.filter((row) => row._parsed?.mapRouteKey === cleanTargetKey);

  if (matchedRows.length === 0) {
    window.showToast('⚠️ No table data found for this route.');
    return;
  }

  currentPage = 1;
  window.currentFilteredData = matchedRows;
  renderTable(matchedRows);

  const firstRow = document.querySelector(`#table-body tr[data-map-key="${CSS.escape(cleanTargetKey)}"]`);
  if (firstRow) {
    firstRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
    firstRow.classList.add('bg-orange-50', 'dark:bg-orange-500/10');
  }

  if (!document.getElementById('trend-chart-container')?.classList.contains('hidden')) {
    window.renderTrendChart(false);
  }
}

function filterTableByOrigin(originName) {
  if (!originName) {
    applyDynamicFilters();
    return;
  }
  const cleanTargetOrigin = cleanAllSpaces(originName);
  const yearData = getDashYearFilteredData(window.globalRouteSheetData);
  const matchedRows = yearData.filter((row) => row._parsed?.cleanOrigin.includes(cleanTargetOrigin));

  if (matchedRows.length === 0) {
    window.showToast(`⚠️ No route data found for origin: ${originName}`);
    return;
  }
  currentPage = 1;
  window.currentFilteredData = matchedRows;
  renderTable(matchedRows);

  if (!document.getElementById('trend-chart-container')?.classList.contains('hidden')) {
    window.renderTrendChart(false);
  }
}

function exportFilteredDataToCSV() {
  const dataToExport =
    window.currentFilteredData && window.currentFilteredData.length > 0
      ? window.currentFilteredData
      : window.globalRouteSheetData;

  if (!dataToExport || dataToExport.length === 0) {
    if (window.showToast) window.showToast('No data available to export.');
    return;
  }

  const headers = [
    'Route ID',
    'Origin DC',
    'Destination Province',
    'Zone',
    'Customer Name',
    'Customer Type',
    'Ship-To Description',
    'Product Category',
    'Truck Type',
    'Carrier Name',
    'AVG Trips/Week',
    'Avg Off Peak',
    'Avg Peak',
    '% Boonrawd Task',
    '% Own Task',
    '% BRF-External Task',
    'BRF-External Route',
    'Total Allocated Workload (%)',
    'Available Capacity (%)',
    'Available Trips/Week'
  ];

  let csvContent = '\uFEFF' + headers.join(',') + '\n';

  dataToExport.forEach((row) => {
    const p = row._parsed || {};

    const getRaw = (keys) => {
      for (let key of keys) {
        if (row[key] !== undefined && row[key] !== null) return row[key];
      }
      return '';
    };

    const values = [
      row.id || '',
      getRaw(['origin', 'ต้นทาง']),
      getRaw(['province', 'จังหวัด']),
      getRaw(['zone', 'Zone']),
      getRaw(['customer_name', 'ลูกค้า']),
      getRaw(['customer_type', 'ประเภทลูกค้า']),
      getRaw(['ship_to_desc', 'Description(Ship-To (Outbound))']),
      getRaw(['product_category', 'ประเภทสินค้า']),
      getRaw(['truck_type', 'ประเภทรถ']),
      getRaw(['fwd_agent_desc', 'Description(FwdAgent)', 'ผู้รับเหมา']),
      p.trips !== undefined ? p.trips : parseNum(getRaw(['avg_trip_week', 'AVG Trip/Week']), 0),
      parseNum(getRaw(['avg_off_peak', 'Avg Off Peak']), 0),
      parseNum(getRaw(['avg_peak', 'Avg Peak']), 0),
      parseNum(getRaw(['pct_boonrawd', '%รับงานต่อสำหรับงานบุญรอด']), 0),
      parseNum(getRaw(['pct_own', '%รับงานต่องานของผู้รับเหมาเอง']), 0),
      parseNum(getRaw(['pct_brf_outside', '%รับงานต่อ สำหรับงานนอกของ BRF']), 0),
      getRaw(['brf_outside_route', 'ระบุเส้นทางรับงานต่อ สำหรับงานนอกของ BRF (Origin-Destination)']),
      p.totalPct !== undefined ? p.totalPct : parseNum(getRaw(['pct_total', 'รวม% รับงานต่อทั้งหมด(ห้ามเกิน100%)']), 0),
      p.availPct !== undefined ? p.availPct : 0,
      p.availTrips !== undefined ? p.availTrips : 0
    ].map((val) => `"${String(val ?? '').replace(/"/g, '""')}"`);

    csvContent += values.join(',') + '\n';
  });

  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csvContent], { type: 'text/csv;charset=utf-8;' }));
  link.download = `Export_Route_Data_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

// ==============================================================================
// 8. SIMULATION ENGINE
// ==============================================================================
function analyzeNewOrderMapping() {
  const selectedOrigin = document.getElementById('select-origin')?.value.trim() || 'ทั้งหมด';
  const selectedProvince = document.getElementById('select-dest-province')?.value.trim() || 'ทั้งหมด';
  const customerNameInput = document.getElementById('input-customer-name')?.value.trim() || 'ลูกค้าใหม่';

  const cleanSelectedOrigin = cleanAllSpaces(selectedOrigin);
  const cleanSelectedProvince = cleanAllSpaces(selectedProvince);

  let latInput = parseFloat(document.getElementById('input-lat')?.value);
  let lngInput = parseFloat(document.getElementById('input-lng')?.value);

  if ((isNaN(latInput) || isNaN(lngInput)) && window.provinceLocationMap) {
    const provInfo = window.provinceLocationMap[selectedProvince] || window.provinceLocationMap[cleanSelectedProvince];
    if (provInfo) {
      latInput = provInfo.lat;
      lngInput = provInfo.lng;
    }
  }

  document.getElementById('sim-input-state')?.classList.add('hidden');
  document.getElementById('sim-results-state')?.classList.remove('hidden');

  const summaryRouteEl = document.getElementById('summary-route-label');
  if (summaryRouteEl) {
    summaryRouteEl.innerHTML = `${escapeHtml(selectedOrigin)} <i data-lucide="arrow-right" class="w-3 h-3 text-orange-500 inline"></i> ${escapeHtml(selectedProvince)}`;
    if (typeof window.lucide !== 'undefined') {
      window.lucide.createIcons({ root: summaryRouteEl });
    }
  }

  const allRoutes = window.globalRouteSheetData || [];
  const activeDataset =
    window.state?.activeMenuId === 'exec' ? getExecYearFilteredData(allRoutes) : getDashYearFilteredData(allRoutes);

  const isAllOrigin = selectedOrigin === 'ทั้งหมด' || selectedOrigin.toLowerCase() === 'all';
  const isAllProvince = selectedProvince === 'ทั้งหมด' || selectedProvince.toLowerCase() === 'all';

  const matchedSubcons = activeDataset
    .filter((row) => {
      const p = row._parsed;
      if (!p) return false;
      if (!isAllOrigin && !p.cleanOrigin.includes(cleanSelectedOrigin)) return false;
      if (!isAllProvince && !p.cleanProv.includes(cleanSelectedProvince)) return false;
      if (p.availPct <= 0) return false;

      const carrier = String(row.fwd_agent_desc || '').trim();
      if (!carrier || carrier === '-' || carrier === 'ไม่ระบุ') return false;

      return true;
    })
    .sort((a, b) => {
      if (b._parsed.availPct !== a._parsed.availPct) {
        return b._parsed.availPct - a._parsed.availPct;
      }
      return (b._parsed.availTrips || 0) - (a._parsed.availTrips || 0);
    });

  renderSubconRankings(matchedSubcons);

  if (typeof drawAllSheetRoutesOnSimMap === 'function') {
    const customerInfo = { name: customerNameInput, lat: latInput, lng: lngInput };
    const originInfo = window.originLocationMap
      ? window.originLocationMap[cleanSelectedOrigin] || window.originLocationMap[selectedOrigin] || null
      : null;
    drawAllSheetRoutesOnSimMap(matchedSubcons, selectedOrigin, selectedProvince, customerInfo, originInfo);
  }
}

function renderSubconRankings(recommendations) {
  const rankListEl = document.getElementById('subcon-rank-list');
  if (!rankListEl) return;
  if (!recommendations || recommendations.length === 0) {
    rankListEl.innerHTML = `<div class="p-6 text-center text-xs text-slate-400 border border-dashed rounded-2xl border-slate-200">ไม่พบผู้รับเหมาที่มีโควตาว่างในเส้นทางนี้</div>`;
    return;
  }

  rankListEl.innerHTML = recommendations
    .slice(0, 20)
    .map((item) => {
      return `
      <div onclick="window.highlightSubconRoute('${escapeAttr(item.id)}', this)" class="p-4 rounded-2xl bg-white border border-slate-200 shadow-sm cursor-pointer transition-all hover:scale-[1.01] font-sans">
        <div class="flex items-center justify-between gap-2 mb-2">
          <h4 class="text-xs font-extrabold text-slate-800">${escapeHtml(item.fwd_agent_desc)}</h4>
          <span class="text-xs font-Sarabun font-bold text-emerald-600">ว่างอีก ${Math.round(item._parsed.availPct)}%</span>
        </div>
        <div class="w-full bg-slate-100 h-2.5 rounded-full overflow-hidden flex mb-2"><div class="bg-orange-500 h-full" style="width: ${item._parsed.totalPct}%"></div><div class="bg-emerald-500 h-full" style="width: ${item._parsed.availPct}%"></div></div>
      </div>
    `;
    })
    .join('');
}

function highlightSubconRoute(subconId, cardEl) {
  document.querySelectorAll('#subcon-rank-list > div').forEach((card) => {
    card.classList.remove('ring-2', 'ring-orange-500', 'shadow-lg');
  });
  if (cardEl) cardEl.classList.add('ring-2', 'ring-orange-500', 'shadow-lg');
}

function backToSimInput() {
  document.getElementById('sim-input-state')?.classList.remove('hidden');
  document.getElementById('sim-results-state')?.classList.add('hidden');
}

// ==============================================================================
// 9. EVENT LISTENERS SETUP
// ==============================================================================
function setupEventListeners() {
  document.getElementById('toggle-sidebar')?.addEventListener('click', () => {
    window.state.isSidebarOpen = !window.state.isSidebarOpen;
    const sb = document.getElementById('sidebar');
    if (sb)
      sb.className = `${window.state.isSidebarOpen ? 'w-64' : 'w-20'} relative z-50 border-r flex flex-col shrink-0 transition-[width] duration-300 ease-in-out bg-white dark:bg-zinc-900 border-slate-200 dark:border-slate-800`;
    document.getElementById('sidebar-brand').style.display = window.state.isSidebarOpen ? 'flex' : 'none';
    document.querySelector('.user-info-wrapper').style.display = window.state.isSidebarOpen ? 'flex' : 'none';
    const toggleBtn = document.getElementById('toggle-sidebar');
    if (toggleBtn && typeof window.lucide !== 'undefined') {
      toggleBtn.innerHTML = `<i data-lucide="${window.state.isSidebarOpen ? 'chevron-left' : 'menu'}" class="w-4 h-4"></i>`;
      window.lucide.createIcons({ root: toggleBtn });
    }
    renderSidebarMenu();
    setTimeout(() => {
      if (execMap) execMap.invalidateSize();
      if (dashMap) dashMap.invalidateSize();
      if (simMap) simMap.invalidateSize();
    }, 310);
  });

  document.getElementById('toggle-table')?.addEventListener('click', () => {
    window.state.isTableExpanded = !window.state.isTableExpanded;
    const tc = document.getElementById('table-container');
    const chevron = document.getElementById('table-chevron');
    if (tc) {
      tc.classList.toggle('table-hidden', !window.state.isTableExpanded);
      tc.classList.toggle('table-expanded', window.state.isTableExpanded);
    }
    if (chevron && typeof window.lucide !== 'undefined') {
      chevron.setAttribute('data-lucide', window.state.isTableExpanded ? 'chevron-down' : 'chevron-up');
      window.lucide.createIcons({ root: chevron.parentElement });
    }
    if (dashMap) setTimeout(() => dashMap.invalidateSize(), 300);
  });

  document.getElementById('toggle-filters-main')?.addEventListener('click', () => {
    const content = document.getElementById('filters-content');
    const chevron = document.getElementById('filters-main-chevron');
    if (content) {
      content.classList.toggle('hidden');
      if (chevron && typeof window.lucide !== 'undefined') {
        chevron.setAttribute('data-lucide', content.classList.contains('hidden') ? 'chevron-down' : 'chevron-up');
        window.lucide.createIcons({ root: chevron.parentElement });
      }
    }
  });

  document.querySelectorAll('.filter-accordion-toggle').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetEl = document.getElementById(btn.getAttribute('data-target'));
      const chevron = btn.querySelector('.accordion-chevron');
      if (targetEl) {
        targetEl.classList.toggle('hidden');
        if (chevron && typeof window.lucide !== 'undefined') {
          chevron.setAttribute('data-lucide', targetEl.classList.contains('hidden') ? 'chevron-down' : 'chevron-up');
          window.lucide.createIcons({ root: btn });
        }
      }
    });
  });

  document.addEventListener('click', (event) => {
    if (!event.target.closest('.custom-select-container')) {
      document.querySelectorAll('.custom-select-dropdown').forEach((el) => el.classList.add('hidden'));
      document
        .querySelectorAll('.custom-select-container button svg, .custom-select-container button i')
        .forEach((icon) => {
          icon.classList.remove('rotate-180');
        });
    }
  });

  const searchInput = document.querySelector('#filters-content input[type="text"]');
  if (searchInput)
    searchInput.addEventListener('input', () => {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => applyDynamicFilters(), 300);
    });

  ['filter-backhaul-min', 'filter-backhaul-max', 'filter-min-avail-trips'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', () => {
      clearTimeout(numericDebounceTimer);
      numericDebounceTimer = setTimeout(() => applyDynamicFilters(), 250);
    });
  });

  document.querySelectorAll('#display-mode-segmented .mode-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const selectedBtn = e.currentTarget;
      window.state.activeFilters.displayMode = selectedBtn.getAttribute('data-mode');
      document
        .querySelectorAll('#display-mode-segmented .mode-btn')
        .forEach(
          (b) =>
            (b.className =
              'mode-btn flex-1 py-1.5 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 text-slate-600 hover:bg-white/50')
        );
      selectedBtn.className =
        'mode-btn flex-1 py-1.5 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 bg-[#f97316] text-white shadow-sm';
      applyDynamicFilters();
    });
  });

  document.getElementById('toggle-lang')?.addEventListener('click', (e) => {
    e.preventDefault();
    const currentLang = localStorage.getItem('app_lang') || window.state.lang || 'en';
    const nextLang = currentLang === 'en' ? 'th' : 'en';
    localStorage.setItem('app_lang', nextLang);
    window.state.lang = nextLang;
    if (typeof applySmartTranslation === 'function') {
      applySmartTranslation(nextLang);
    }
    e.currentTarget.innerText = nextLang.toUpperCase();
  });
}

document.addEventListener('DOMContentLoaded', () => {
  if (typeof window.lucide !== 'undefined') window.lucide.createIcons();

  const initialLang = localStorage.getItem('app_lang') || 'en';
  localStorage.setItem('app_lang', initialLang);
  window.state.lang = initialLang;
  const langBtn = document.getElementById('toggle-lang');
  if (langBtn) langBtn.innerText = initialLang.toUpperCase();
  if (typeof applySmartTranslation === 'function') {
    applySmartTranslation(initialLang);
  }

  setLoginButtonState('idle');
  setupEventListeners();

  document.getElementById('btn-login-ms')?.addEventListener('click', (e) => {
    e.preventDefault();
    signInWithMicrosoft();
  });
  document.getElementById('btn-logout')?.addEventListener('click', (e) => {
    e.preventDefault();
    signOutUser();
  });
  initializeAuthSession();

  document.getElementById('btn-theme-toggle')?.addEventListener('click', () => {
    window.state.isDark = !window.state.isDark;
    document.documentElement.classList.toggle('dark', window.state.isDark);
    updateMapTiles();

    if (window.routeTrendChart) window.renderTrendChart();
  });
});
