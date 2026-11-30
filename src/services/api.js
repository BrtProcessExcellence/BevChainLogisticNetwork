import { supabase } from '../lib/supabase.js';

const API_CONFIG = {
  BATCH_SIZE: 50000,
  TABLES: {
    ROUTES_VIEW: 'get_view_routes_with_coords_secure',
    EXEC_SUMMARY_VIEW: 'view_exec_province_summary',
    ORIGIN_LOCATIONS: 'brf_locations',
    PROVINCE_LOCATIONS: 'province_locations',
    DAILY_TRANSACTIONS: 'route_daily_transactions'
  },
  RPC: {
    EXEC_KPI: 'get_executive_summary_kpi'
  }
};

let inFlightRouteFetchPromise = null;

function handleApiError(error, contextMessage) {
  console.error(`[API ERROR] ${contextMessage}:`, error);
  let userMsg = 'An error occurred while fetching data. Please try again.';

  if (error?.message === 'Failed to fetch') {
    userMsg = 'Unable to connect to the server. Check your internet connection.';
  } else if (error?.code === 'PGRST301' || error?.code === '401') {
    userMsg = 'Your session has expired or you do not have permission. Please sign in again.';
  } else if (error?.code === '42P01') {
    userMsg = 'A data structure error occurred (table/view not found).';
  }

  if (typeof window.showToast === 'function') {
    window.showToast(`⚠️ ${userMsg}`);
  }
  return null;
}

export function parseCoordinate(latVal, lngVal) {
  const lat = parseFloat(latVal);
  const lng = parseFloat(lngVal);
  if (Number.isNaN(lat) || Number.isNaN(lng)) return null;
  return { lat, lng };
}

export async function fetchNewRouteSheet(limit = null) {
  if (inFlightRouteFetchPromise) {
    return inFlightRouteFetchPromise;
  }

  inFlightRouteFetchPromise = (async () => {
    try {
      if (window.globalRouteSheetData && window.globalRouteSheetData.length > 0) {
        return window.globalRouteSheetData;
      }

      if (limit && typeof limit === 'number') {
        const { data, error } = await supabase.rpc(API_CONFIG.TABLES.ROUTES_VIEW, { p_limit: limit, p_offset: 0 });
        if (error) throw error;
        window.globalRouteSheetData = data || [];
        return window.globalRouteSheetData;
      }

      const step = 15000;
      const firstRes = await supabase.rpc(API_CONFIG.TABLES.ROUTES_VIEW, { p_limit: step, p_offset: 0 });
      if (firstRes.error) throw firstRes.error;

      const firstChunk = firstRes.data || [];
      const combinedData = [...firstChunk];
      const pageSize = firstChunk.length;

      if (pageSize > 0 && pageSize >= 1000) {
        let from = pageSize;
        let hasMore = true;
        const concurrency = 4;

        while (hasMore) {
          const offsets = Array.from({ length: concurrency }, (_, idx) => from + idx * pageSize);
          const responses = await Promise.all(
            offsets.map((offset) =>
              supabase.rpc(API_CONFIG.TABLES.ROUTES_VIEW, { p_limit: pageSize, p_offset: offset })
            )
          );

          for (const res of responses) {
            if (res.error) throw res.error;
            const rows = res.data || [];
            if (rows.length > 0) {
              combinedData.push(...rows);
            }
            if (rows.length < pageSize) {
              hasMore = false;
            }
          }
          from += concurrency * pageSize;
        }
      }

      window.globalRouteSheetData = combinedData;
      return combinedData;
    } catch (err) {
      handleApiError(err, 'fetchNewRouteSheet');
      return window.globalRouteSheetData || [];
    } finally {
      inFlightRouteFetchPromise = null;
    }
  })();

  return inFlightRouteFetchPromise;
}

export async function fetchExecProvinceSummary() {
  const CACHE_KEY = 'cache_exec_summary';
  const stored = sessionStorage.getItem(CACHE_KEY);

  if (stored) {
    try {
      const parsed = JSON.parse(stored);
      window.execRouteSummaryData = parsed;
      return parsed;
    } catch (e) {
      sessionStorage.removeItem(CACHE_KEY);
    }
  }

  try {
    const { data, error } = await supabase.from(API_CONFIG.TABLES.EXEC_SUMMARY_VIEW).select('*');
    if (error) throw error;
    window.execRouteSummaryData = data || [];

    try {
      sessionStorage.setItem(CACHE_KEY, JSON.stringify(data));
    } catch (e) {
      /* ignore storage error */
    }

    return window.execRouteSummaryData;
  } catch (err) {
    handleApiError(err, 'fetchExecProvinceSummary');
    return [];
  }
}

export async function fetchOriginLocations() {
  try {
    const { data, error } = await supabase.from(API_CONFIG.TABLES.ORIGIN_LOCATIONS).select('*');
    if (error) throw error;

    const locationMap = {};
    (data || []).forEach((row) => {
      const originName = String(row.origin || row.origin_name || '').trim();
      const coords = parseCoordinate(row.lat, row.lng || row.long);

      if (originName && coords) {
        locationMap[originName] = {
          id: row.id,
          origin: originName,
          lat: coords.lat,
          lng: coords.lng,
          zone: String(row.Zone || row.zone || '').trim(),
          province: String(row.Province || row.province || '').trim()
        };
        locationMap[originName.toLowerCase()] = locationMap[originName];
      }
    });

    window.originLocationMap = locationMap;
    return locationMap;
  } catch (err) {
    handleApiError(err, 'fetchOriginLocations');
    return {};
  }
}

export async function fetchProvinceLocations() {
  try {
    const { data, error } = await supabase.from(API_CONFIG.TABLES.PROVINCE_LOCATIONS).select('*');
    if (error) throw error;

    const locationMap = {};
    (data || []).forEach((row) => {
      const provTH = String(row.province_th || row.province || '').trim();
      const provEN = String(row.province_en || '').trim();
      const coords = parseCoordinate(row.lat, row.long || row.lng);

      if (coords) {
        if (provTH) locationMap[provTH] = coords;
        if (provEN) locationMap[provEN.toLowerCase()] = coords;
      }
    });

    window.provinceLocationMap = locationMap;
    return locationMap;
  } catch (err) {
    handleApiError(err, 'fetchProvinceLocations');
    return {};
  }
}

export async function fetchExecutiveSummaryKPI() {
  try {
    const { data, error } = await supabase.rpc(API_CONFIG.RPC.EXEC_KPI);
    if (error) throw error;
    return data;
  } catch (err) {
    handleApiError(err, 'fetchExecutiveSummaryKPI');
    return null;
  }
}

export async function initExecutiveDashboardFast() {
  try {
    const [origins, provinces, provSummary, kpi] = await Promise.all([
      fetchOriginLocations(),
      fetchProvinceLocations(),
      fetchExecProvinceSummary(),
      fetchExecutiveSummaryKPI()
    ]);

    if (typeof window.renderExecRouteHeatmap === 'function' && provSummary) {
      window.renderExecRouteHeatmap(provSummary);
    }
    if (typeof window.updateExecutiveKPICards === 'function' && kpi) {
      window.updateExecutiveKPICards(kpi);
    }

    setTimeout(() => {
      loadDetailedRoutesInBackground();
    }, 150);

    return { origins, provinces, provSummary, kpi };
  } catch (err) {
    console.error('Failed fast executive dashboard initialization:', err);
    return null;
  }
}

export async function loadDetailedRoutesInBackground() {
  if (window.globalRouteSheetData && window.globalRouteSheetData.length > 0) return;
  await fetchNewRouteSheet();

  if (typeof window.populateDashboardFilters === 'function') {
    window.populateDashboardFilters(window.globalRouteSheetData);
  }
}

let inFlightTrendFetchPromise = null;

export async function fetchRouteDailyTransactions() {
  if (window.globalTrendData && window.globalTrendData.length > 0) {
    return window.globalTrendData;
  }

  if (inFlightTrendFetchPromise) {
    return inFlightTrendFetchPromise;
  }

  inFlightTrendFetchPromise = (async () => {
    try {
      const step = 10000;
      const combinedData = [];
      let useCompactView = true;

      const fetchPage = async (fromOffset, batchLimit, compact) => {
        const targetRelation = compact ? 'mv_route_daily_compact' : API_CONFIG.TABLES.DAILY_TRANSACTIONS;
        const targetColumns = compact
          ? 'row_match_key,transaction_date,actual_trips'
          : 'origin,customer_name,customer_type,product_category,province,zone,truck_type,fwd_agent_desc,ship_to_desc,transaction_date,actual_trips';

        return supabase
          .from(targetRelation)
          .select(targetColumns)
          .order('id', { ascending: true })
          .range(fromOffset, fromOffset + batchLimit - 1);
      };

      // ดึงหน้าแรกเพื่อตรวจสอบขนาดชุดข้อมูลสูงสุดต่อ Request ของ Server
      let firstRes = await fetchPage(0, step, true);
      if (firstRes.error) {
        console.warn('[API] ⚠️ mv_route_daily_compact fallback:', firstRes.error.message);
        useCompactView = false;
        firstRes = await fetchPage(0, step, false);
      }
      if (firstRes.error) throw firstRes.error;

      const firstRows = firstRes.data || [];
      if (firstRows.length > 0) {
        combinedData.push(...firstRows);
        const pageSize = firstRows.length;

        if (pageSize >= 1000) {
          let from = pageSize;
          let hasMore = true;
          const concurrency = 4;

          while (hasMore) {
            const offsets = Array.from({ length: concurrency }, (_, idx) => from + idx * pageSize);
            const responses = await Promise.all(offsets.map((offset) => fetchPage(offset, pageSize, useCompactView)));

            for (const res of responses) {
              if (res.error) throw res.error;
              const rows = res.data || [];
              if (rows.length > 0) {
                combinedData.push(...rows);
              }
              if (rows.length < pageSize) {
                hasMore = false;
              }
            }
            from += concurrency * pageSize;
          }
        }
      }

      window.globalTrendData = combinedData;
      return combinedData;
    } catch (err) {
      handleApiError(err, 'fetchRouteDailyTransactions');
      return [];
    } finally {
      inFlightTrendFetchPromise = null;
    }
  })();

  return inFlightTrendFetchPromise;
}
