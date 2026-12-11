export const ORIGIN_WORKING_DAYS = {
  BAB: 5,
  BBTDC: 6,
  CMB: 5,
  HY: 5,
  KKB: 5,
  KKRDC: 5,
  LLKDC: 6,
  LPRDC: 5,
  MSB: 5,
  PTB: 5,
  SBC: 5,
  SRB: 5,
  WN1: 6,
  WNDC: 6
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const validDateKeyCache = new Map();
const weekdayCache = new Map();
const weekStartCache = new Map();
const isoWeekCache = new Map();
const timeKeyCache = new Map();
const peakMonthCache = new Map();

export function getOriginWorkingDays(origin) {
  return (
    ORIGIN_WORKING_DAYS[
      String(origin || '')
        .trim()
        .toUpperCase()
    ] ?? 5.525
  );
}

export function isTrendWorkingDay(weekday, workingDays) {
  return weekday !== 'Sun' && !(workingDays === 5 && weekday === 'Sat');
}

export function parseTrendDateKey(dateKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey || '');
  if (!match) return null;

  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(year, month - 1, day);

  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
}

function isValidTrendDateKey(dateKey) {
  if (!dateKey) return false;
  let valid = validDateKeyCache.get(dateKey);
  if (valid === undefined) {
    valid = parseTrendDateKey(dateKey) !== null;
    validDateKeyCache.set(dateKey, valid);
  }
  return valid;
}

export function getTrendTimeframe(startKey, endKey) {
  const start = parseTrendDateKey(startKey);
  const end = parseTrendDateKey(endKey);
  if (!start || !end || startKey > endKey) return 'day';

  const startUtc = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const endUtc = Date.UTC(end.getFullYear(), end.getMonth(), end.getDate());
  const rangeDays = (endUtc - startUtc) / 86400000;

  if (rangeDays <= 31) return 'day';
  if (rangeDays <= 180) return 'week';
  if (rangeDays <= 730) return 'month';
  return 'year';
}

export function formatTrendDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getWeekStartDateStr(dateKey) {
  let cached = weekStartCache.get(dateKey);
  if (cached === undefined) {
    const date = parseTrendDateKey(dateKey);
    if (!date) {
      cached = dateKey;
    } else {
      const daysSinceMonday = (date.getDay() + 6) % 7;
      date.setDate(date.getDate() - daysSinceMonday);
      cached = formatTrendDateKey(date);
    }
    weekStartCache.set(dateKey, cached);
  }
  return cached;
}

export function getTrendIsoWeekNumber(dateKey) {
  if (isoWeekCache.has(dateKey)) return isoWeekCache.get(dateKey);

  const date = parseTrendDateKey(dateKey);
  let weekNum = null;
  if (date) {
    const isoDate = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const dayOfWeek = isoDate.getUTCDay() || 7;
    isoDate.setUTCDate(isoDate.getUTCDate() + 4 - dayOfWeek);
    const yearStart = new Date(Date.UTC(isoDate.getUTCFullYear(), 0, 1));
    weekNum = Math.ceil(((isoDate - yearStart) / 86400000 + 1) / 7);
  }
  isoWeekCache.set(dateKey, weekNum);
  return weekNum;
}

export function isTrendOnPeakWeek(dateKey) {
  const weekNumber = getTrendIsoWeekNumber(dateKey);
  return weekNumber !== null && ((weekNumber >= 10 && weekNumber <= 16) || (weekNumber >= 47 && weekNumber <= 52));
}

export function isTrendOnPeakMonth(dateOrMonthKey) {
  const key = String(dateOrMonthKey || '');
  let cached = peakMonthCache.get(key);
  if (cached === undefined) {
    const match = /^\d{4}-(\d{2})/.exec(key);
    if (!match) {
      cached = false;
    } else {
      const month = Number(match[1]);
      cached = month === 3 || month === 4 || month === 11 || month === 12;
    }
    peakMonthCache.set(key, cached);
  }
  return cached;
}

export function isTrendOnPeakForTimeframe(dateKey, timeframe) {
  if (timeframe === 'month') return isTrendOnPeakMonth(dateKey);
  return isTrendOnPeakWeek(dateKey);
}

export function calculateTrendPlanBaseline({
  bucketKey,
  timeframe,
  startKey,
  endKey,
  weekdays,
  onPeakWeekly,
  offPeakWeekly,
  showOnPeak,
  showOffPeak
}) {
  const rangeStart = parseTrendDateKey(startKey);
  const rangeEnd = parseTrendDateKey(endKey);
  if (!rangeStart || !rangeEnd || startKey > endKey) return null;

  const selectedWeekdays = weekdays || WEEKDAYS;
  if (timeframe === 'weekday') {
    if (!selectedWeekdays.includes(bucketKey)) return null;

    let includedDays = 0;
    let totalDailyBaseline = 0;
    const current = new Date(rangeStart);
    while (current <= rangeEnd) {
      const dateKey = formatTrendDateKey(current);
      if (getTrendWeekday(dateKey) === bucketKey) {
        const isOnPeak = isTrendOnPeakWeek(dateKey);
        if ((isOnPeak && showOnPeak) || (!isOnPeak && showOffPeak)) {
          totalDailyBaseline += (isOnPeak ? onPeakWeekly : offPeakWeekly) / 7;
          includedDays += 1;
        }
      }
      current.setDate(current.getDate() + 1);
    }
    return includedDays ? totalDailyBaseline / includedDays : null;
  }

  let bucketStart;
  let bucketEnd;

  if (timeframe === 'day') {
    bucketStart = parseTrendDateKey(bucketKey);
    bucketEnd = bucketStart;
  } else if (timeframe === 'week') {
    bucketStart = parseTrendDateKey(bucketKey);
    bucketEnd = bucketStart && new Date(bucketStart);
    if (bucketEnd) bucketEnd.setDate(bucketEnd.getDate() + 6);
  } else if (timeframe === 'month') {
    bucketStart = parseTrendDateKey(`${bucketKey}-01`);
    if (bucketStart) bucketEnd = new Date(bucketStart.getFullYear(), bucketStart.getMonth() + 1, 0);
  } else if (timeframe === 'year') {
    bucketStart = parseTrendDateKey(`${bucketKey}-01-01`);
    if (bucketStart) bucketEnd = parseTrendDateKey(`${bucketKey}-12-31`);
  }

  if (!bucketStart || !bucketEnd) return null;

  const overlapStart = new Date(Math.max(bucketStart.getTime(), rangeStart.getTime()));
  const overlapEnd = new Date(Math.min(bucketEnd.getTime(), rangeEnd.getTime()));
  if (overlapStart > overlapEnd) return null;

  let onPeakDays = 0;
  let offPeakDays = 0;
  const current = new Date(overlapStart);
  while (current <= overlapEnd) {
    const dateKey = formatTrendDateKey(current);
    if (selectedWeekdays.includes(getTrendWeekday(dateKey))) {
      const isOnPeak = isTrendOnPeakForTimeframe(dateKey, timeframe);
      if (isOnPeak && showOnPeak) onPeakDays += 1;
      if (!isOnPeak && showOffPeak) offPeakDays += 1;
    }
    current.setDate(current.getDate() + 1);
  }

  if (!onPeakDays && !offPeakDays) return null;

  return (onPeakWeekly * onPeakDays + offPeakWeekly * offPeakDays) / 7;
}

export function getTrendTimeKey(dateKey, timeframe) {
  const cacheKey = `${dateKey}::${timeframe}`;
  if (timeKeyCache.has(cacheKey)) return timeKeyCache.get(cacheKey);

  let timeKey = null;
  if (isValidTrendDateKey(dateKey)) {
    if (timeframe === 'day') timeKey = dateKey;
    else if (timeframe === 'weekday') timeKey = getTrendWeekday(dateKey);
    else if (timeframe === 'week') timeKey = getWeekStartDateStr(dateKey);
    else if (timeframe === 'month') timeKey = dateKey.slice(0, 7);
    else if (timeframe === 'year') timeKey = dateKey.slice(0, 4);
  }
  timeKeyCache.set(cacheKey, timeKey);
  return timeKey;
}

export function getTrendRouteShare(weight, totalWeight, routeCount) {
  if (routeCount <= 1) return 1;
  return totalWeight > 0 ? Math.max(0, Number(weight) || 0) / totalWeight : 1 / routeCount;
}

export function getTrendWeekday(dateKey) {
  let cached = weekdayCache.get(dateKey);
  if (cached === undefined) {
    const date = parseTrendDateKey(dateKey);
    cached = date ? WEEKDAYS[date.getDay()] : null;
    weekdayCache.set(dateKey, cached);
  }
  return cached;
}

export function aggregateTrendPlanByPeriod(
  routePlans,
  { startKey, endKey, timeframe, weekdays, showOnPeak = true, showOffPeak = true }
) {
  const rangeStart = parseTrendDateKey(startKey);
  const rangeEnd = parseTrendDateKey(endKey);
  if (!rangeStart || !rangeEnd || startKey > endKey) return {};

  // คำนวณผลรวมแผนรายสัปดาห์ครั้งเดียวก่อนเข้าลูปรายวัน
  let sumTrips = 0;
  let sumOnPeak = 0;
  let sumOffPeak = 0;
  for (let i = 0; i < routePlans.length; i++) {
    const plan = routePlans[i];
    const trips = plan.trips ?? 0;
    sumTrips += trips;
    sumOnPeak += plan.onPeak ?? trips;
    sumOffPeak += plan.offPeak ?? trips;
  }

  const selectedWeekdays = weekdays || WEEKDAYS;
  const periods = {};
  const current = new Date(rangeStart);

  while (current <= rangeEnd) {
    const dateKey = formatTrendDateKey(current);
    const weekday = getTrendWeekday(dateKey);
    const isOnPeak = isTrendOnPeakForTimeframe(dateKey, timeframe);

    if (selectedWeekdays.includes(weekday) && ((isOnPeak && showOnPeak) || (!isOnPeak && showOffPeak))) {
      const timeKey = getTrendTimeKey(dateKey, timeframe);
      if (timeKey) {
        const period = (periods[timeKey] ||= { baseline: 0 });
        const weeklyRate = timeframe === 'month' ? sumTrips : isOnPeak ? sumOnPeak : sumOffPeak;
        period.baseline += weeklyRate / 7;
      }
    }

    current.setDate(current.getDate() + 1);
  }

  return periods;
}

export function getTrendSeasonalAverageSeries(periods) {
  const onPeakPeriods = periods.filter((period) => period.category === 'onPeak');
  const offPeakPeriods = periods.filter((period) => period.category === 'offPeak');
  const average = (items) =>
    items.length ? items.reduce((sum, period) => sum + period.actual, 0) / items.length : null;
  const averageOnPeak = average(onPeakPeriods);
  const averageOffPeak = average(offPeakPeriods);

  return {
    onPeak: periods.map((period) => (period.category === 'onPeak' ? averageOnPeak : null)),
    offPeak: periods.map((period) => (period.category === 'offPeak' ? averageOffPeak : null))
  };
}

export function getFlatTrendBaseline(values) {
  const includedValues = values.filter((value) => value !== null);
  const average =
    includedValues.length > 0 ? includedValues.reduce((sum, value) => sum + value, 0) / includedValues.length : null;

  return values.map((value) => (value === null ? null : average));
}

export function summarizeActualPeriods(values, coverages = null) {
  const totalActualTrips = values.reduce((sum, value) => sum + value, 0);
  const periodsWithData = values.filter((value) => value > 0);

  let effectivePeriods = periodsWithData.length;
  if (Array.isArray(coverages) && coverages.length === values.length) {
    const weightedSum = values.reduce((sum, value, idx) => {
      if (value <= 0) return sum;
      const weight = Number(coverages[idx]);
      return sum + (weight > 0 ? weight : 1);
    }, 0);
    if (weightedSum > 0) effectivePeriods = weightedSum;
  }

  return {
    totalActualTrips,
    averageActualPerPeriod: effectivePeriods > 0 ? totalActualTrips / effectivePeriods : 0,
    peakActualPerPeriod: values.length ? Math.max(...values) : 0,
    minimumActualPerPeriod: periodsWithData.length ? Math.min(...periodsWithData) : 0,
    periodsWithData: periodsWithData.length,
    effectivePeriods
  };
}

export function getTrendBucketCoverage(bucketKey, timeframe, rangeStartKey, rangeEndKey) {
  const rangeStart = parseTrendDateKey(rangeStartKey);
  const rangeEnd = parseTrendDateKey(rangeEndKey);
  if (!rangeStart || !rangeEnd || rangeStartKey > rangeEndKey) return 0;

  let bucketStart;
  let bucketEnd;

  if (timeframe === 'day') {
    bucketStart = parseTrendDateKey(bucketKey);
    bucketEnd = bucketStart;
  } else if (timeframe === 'week') {
    bucketStart = parseTrendDateKey(bucketKey);
    if (bucketStart) {
      bucketEnd = new Date(bucketStart);
      bucketEnd.setDate(bucketEnd.getDate() + 6);
    }
  } else if (timeframe === 'month') {
    bucketStart = parseTrendDateKey(`${bucketKey}-01`);
    if (bucketStart) bucketEnd = new Date(bucketStart.getFullYear(), bucketStart.getMonth() + 1, 0);
  } else if (timeframe === 'year') {
    bucketStart = parseTrendDateKey(`${bucketKey}-01-01`);
    if (bucketStart) bucketEnd = parseTrendDateKey(`${bucketKey}-12-31`);
  }

  if (!bucketStart || !bucketEnd) return 0;

  const toUtcDay = (date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const bucketStartDay = toUtcDay(bucketStart);
  const bucketEndDay = toUtcDay(bucketEnd);
  const overlapStartDay = Math.max(bucketStartDay, toUtcDay(rangeStart));
  const overlapEndDay = Math.min(bucketEndDay, toUtcDay(rangeEnd));
  if (overlapStartDay > overlapEndDay) return 0;

  const bucketDayCount = (bucketEndDay - bucketStartDay) / 86400000 + 1;
  const overlapDayCount = (overlapEndDay - overlapStartDay) / 86400000 + 1;
  return overlapDayCount / bucketDayCount;
}

export function aggregateTrendByDistinctRoute(
  activeRoutes,
  routeTxIndex,
  { startKey, endKey, timeframe, weekdays = null }
) {
  const distinctRoutes = {};
  const carrierStats = {};

  for (const row of activeRoutes) {
    const parsed = row?._parsed;
    if (!parsed?.distinctKey || !parsed.rowMatchKey) continue;

    if (!distinctRoutes[parsed.distinctKey]) {
      distinctRoutes[parsed.distinctKey] = {
        hasAvailable: false,
        totalTrips: 0,
        totalTripsDay: 0,
        availableTrips: 0,
        availableTripsDay: 0,
        periods: {}
      };
    }

    const distinctRoute = distinctRoutes[parsed.distinctKey];
    distinctRoute.totalTrips += parsed.trips;
    distinctRoute.totalTripsDay += parsed.tripsDay;
    distinctRoute.availableTrips += parsed.availTrips;
    distinctRoute.availableTripsDay += parsed.availTripsDay;
    if (parsed.availPct > 0) distinctRoute.hasAvailable = true;

    if (!carrierStats[parsed.rowMatchKey]) {
      carrierStats[parsed.rowMatchKey] = {
        distinctKey: parsed.distinctKey,
        sumAvailPct: 0,
        count: 0,
        sumWeightedAvailPct: 0,
        sumWeight: 0
      };
    }
    const carrierStat = carrierStats[parsed.rowMatchKey];
    const weight = Number(parsed.trips) || 0;
    carrierStat.sumAvailPct += parsed.availPct;
    carrierStat.count += 1;
    carrierStat.sumWeightedAvailPct += parsed.availPct * weight;
    carrierStat.sumWeight += weight;
  }

  for (const [rowMatchKey, carrierStat] of Object.entries(carrierStats)) {
    const txList = routeTxIndex[rowMatchKey] || [];
    const distinctRoute = distinctRoutes[carrierStat.distinctKey];
    const availRatio =
      carrierStat.sumWeight > 0
        ? carrierStat.sumWeightedAvailPct / carrierStat.sumWeight / 100
        : carrierStat.count
          ? carrierStat.sumAvailPct / carrierStat.count / 100
          : 0;

    for (const tx of txList) {
      if (tx.d < startKey || tx.d > endKey) continue;
      const weekday = getTrendWeekday(tx.d);
      if (weekdays && !weekdays.includes(weekday)) continue;

      const timeKey = getTrendTimeKey(tx.d, timeframe);
      if (!timeKey) continue;

      if (!distinctRoute.periods[timeKey]) {
        distinctRoute.periods[timeKey] = { totalActual: 0, estimatedAvailable: 0 };
      }
      distinctRoute.periods[timeKey].totalActual += tx.v;
      distinctRoute.periods[timeKey].estimatedAvailable += tx.v * availRatio;
    }
  }

  return distinctRoutes;
}

export function calculateDistinctRoutePlanTotals(distinctRoutes, timeframe) {
  const totalWeeklyTrips = distinctRoutes.reduce((sum, route) => sum + route.totalTrips, 0);
  const totalDailyTrips = distinctRoutes.reduce((sum, route) => sum + route.totalTripsDay, 0);
  const totalAvailableWeeklyTrips = distinctRoutes.reduce((sum, route) => sum + route.availableTrips, 0);
  const totalAvailableDailyTrips = distinctRoutes.reduce((sum, route) => sum + route.availableTripsDay, 0);

  const baselineValue =
    timeframe === 'day'
      ? totalDailyTrips
      : timeframe === 'week'
        ? totalWeeklyTrips
        : timeframe === 'month'
          ? totalWeeklyTrips * 4.33
          : totalWeeklyTrips * 52.14;
  const baselineAvailableValue =
    timeframe === 'day'
      ? totalAvailableDailyTrips
      : timeframe === 'week'
        ? totalAvailableWeeklyTrips
        : timeframe === 'month'
          ? totalAvailableWeeklyTrips * 4.33
          : totalAvailableWeeklyTrips * 52.14;

  return {
    baselineValue: Number(baselineValue.toFixed(1)),
    baselineAvailableValue: Number(baselineAvailableValue.toFixed(1))
  };
}

export function generateTrendTimeKeysInRange(startKey, endKey, timeframe) {
  const start = parseTrendDateKey(startKey);
  const end = parseTrendDateKey(endKey);
  if (!start || !end || startKey > endKey) return [];

  if (timeframe === 'day') {
    const keys = [];
    const current = new Date(start);
    while (current <= end) {
      keys.push(formatTrendDateKey(current));
      current.setDate(current.getDate() + 1);
    }
    return keys;
  }

  if (timeframe === 'week') {
    const current = parseTrendDateKey(getWeekStartDateStr(startKey));
    const endWeek = parseTrendDateKey(getWeekStartDateStr(endKey));
    const keys = [];
    while (current <= endWeek) {
      keys.push(formatTrendDateKey(current));
      current.setDate(current.getDate() + 7);
    }
    return keys.slice(-52);
  }

  if (timeframe === 'weekday') {
    return WEEKDAYS;
  }

  if (timeframe === 'month') {
    const keys = [];
    let year = start.getFullYear();
    let month = start.getMonth();
    const endYear = end.getFullYear();
    const endMonth = end.getMonth();

    while (year < endYear || (year === endYear && month <= endMonth)) {
      keys.push(`${year}-${String(month + 1).padStart(2, '0')}`);
      month += 1;
      if (month === 12) {
        year += 1;
        month = 0;
      }
    }
    return keys;
  }

  if (timeframe === 'year') {
    return Array.from({ length: end.getFullYear() - start.getFullYear() + 1 }, (_, index) =>
      String(start.getFullYear() + index)
    );
  }

  return [];
}
