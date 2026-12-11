import { describe, it, expect } from 'vitest';
import { parseNum, cleanAllSpaces, escapeHtml } from '../src/utils/helpers.js'; // 💡 เปลี่ยน Path มาที่นี่
import {
  aggregateTrendPlanByPeriod,
  aggregateTrendByDistinctRoute,
  calculateTrendPlanBaseline,
  calculateDistinctRoutePlanTotals,
  generateTrendTimeKeysInRange,
  getFlatTrendBaseline,
  getOriginWorkingDays,
  getTrendRouteShare,
  getTrendSeasonalAverageSeries,
  getTrendBucketCoverage,
  getTrendIsoWeekNumber,
  getTrendTimeframe,
  getTrendTimeKey,
  getTrendWeekday,
  isTrendOnPeakWeek,
  isTrendWorkingDay,
  ORIGIN_WORKING_DAYS,
  parseTrendDateKey,
  summarizeActualPeriods
} from '../src/utils/trend.js';

describe('Utility Functions', () => {
  describe('parseNum', () => {
    it('ควรแปลงข้อความที่มีจุลภาค (comma) ให้เป็นตัวเลขได้ถูกต้อง', () => {
      expect(parseNum('1,234.56')).toBe(1234.56);
    });

    it('ควรลบเครื่องหมายเปอร์เซ็นต์ (%) และคืนค่าตัวเลขที่ถูกต้อง', () => {
      expect(parseNum('50%')).toBe(50);
    });

    it('ควรคืนค่า default (0) หากใส่ค่าที่ไม่ใช่ตัวเลข (invalid)', () => {
      expect(parseNum('invalid data')).toBe(0);
    });

    it('ควรคืนค่า default ที่กำหนดเองได้เมื่อเจอค่า null/undefined', () => {
      expect(parseNum(null, 10)).toBe(10);
    });
  });

  describe('cleanAllSpaces', () => {
    it('ควรลบช่องว่างทั้งหมดและแปลงตัวอักษรเป็นพิมพ์เล็ก', () => {
      expect(cleanAllSpaces('  BANGKOK  Metro  ')).toBe('bangkokmetro');
    });

    it('ควรคืนค่าสตริงว่างหากข้อมูลเป็น null', () => {
      expect(cleanAllSpaces(null)).toBe('');
    });
  });

  describe('escapeHtml', () => {
    it('ควรแปลงอักขระพิเศษ HTML เพื่อป้องกัน XSS Attack', () => {
      expect(escapeHtml('<script>alert("XSS")</script>')).toBe('&lt;script&gt;alert("XSS")&lt;/script&gt;');
    });
  });
});

describe('Trend time helpers', () => {
  it('splits a shared trend route by planned trip weight without duplicating actuals', () => {
    expect(getTrendRouteShare(30, 50, 2)).toBe(0.6);
    expect(getTrendRouteShare(0, 0, 4)).toBe(0.25);
    expect(getTrendRouteShare(25, 50, 1)).toBe(1);
  });

  it('uses the configured working-day count for every origin site', () => {
    expect(ORIGIN_WORKING_DAYS).toEqual({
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
    });
    expect(getOriginWorkingDays(' bbtdc ')).toBe(6);
    expect(getOriginWorkingDays('BAB')).toBe(5);
  });

  it('counts Monday through Friday for five-day sites and Monday through Saturday for six-day sites', () => {
    for (const weekday of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']) {
      expect(isTrendWorkingDay(weekday, 5)).toBe(true);
      expect(isTrendWorkingDay(weekday, 6)).toBe(true);
    }
    expect(isTrendWorkingDay('Sat', 5)).toBe(false);
    expect(isTrendWorkingDay('Sat', 6)).toBe(true);
    expect(isTrendWorkingDay('Sun', 5)).toBe(false);
    expect(isTrendWorkingDay('Sun', 6)).toBe(false);
  });

  it('chooses chart granularity from the selected date range', () => {
    expect(getTrendTimeframe('2026-01-01', '2026-01-31')).toBe('day');
    expect(getTrendTimeframe('2026-01-01', '2026-03-15')).toBe('week');
    expect(getTrendTimeframe('2026-01-01', '2026-10-01')).toBe('month');
    expect(getTrendTimeframe('2023-01-01', '2026-10-01')).toBe('year');
  });

  it('summarizes actual periods and excludes zero-data periods from the average', () => {
    expect(summarizeActualPeriods([100, 0, 300])).toEqual({
      totalActualTrips: 400,
      averageActualPerPeriod: 200,
      peakActualPerPeriod: 300,
      minimumActualPerPeriod: 100,
      periodsWithData: 2
    });
    expect(summarizeActualPeriods([])).toEqual({
      totalActualTrips: 0,
      averageActualPerPeriod: 0,
      peakActualPerPeriod: 0,
      minimumActualPerPeriod: 0,
      periodsWithData: 0
    });
  });

  it('creates continuous monthly keys for a partial date range', () => {
    expect(generateTrendTimeKeysInRange('2026-01-15', '2026-04-10', 'month')).toEqual([
      '2026-01',
      '2026-02',
      '2026-03',
      '2026-04'
    ]);
  });

  it('creates continuous yearly keys across year boundaries', () => {
    expect(generateTrendTimeKeysInRange('2025-12-20', '2026-02-10', 'year')).toEqual(['2025', '2026']);
  });

  it('groups weeks from Monday, including dates that start on Sunday', () => {
    expect(getTrendTimeKey('2026-01-04', 'week')).toBe('2025-12-29');
    expect(generateTrendTimeKeysInRange('2026-01-04', '2026-01-04', 'week')).toEqual(['2025-12-29']);
  });

  it('groups dates by weekday and limits annual weekly charts to 52 weeks', () => {
    expect(getTrendWeekday('2026-01-04')).toBe('Sun');
    expect(generateTrendTimeKeysInRange('2026-01-04', '2026-01-06', 'day')).toEqual([
      '2026-01-04',
      '2026-01-05',
      '2026-01-06'
    ]);
    expect(generateTrendTimeKeysInRange('2025-10-03', '2026-10-02', 'weekday')).toEqual([
      'Sun',
      'Mon',
      'Tue',
      'Wed',
      'Thu',
      'Fri',
      'Sat'
    ]);
    expect(generateTrendTimeKeysInRange('2025-10-03', '2026-10-02', 'week')).toHaveLength(52);
  });

  it('classifies exactly 13 ISO weeks as on-peak', () => {
    const peakWeeks = Array.from({ length: 52 }, (_, index) => index + 1).filter((weekNumber) => {
      const monday = new Date(Date.UTC(2025, 0, 6 + (weekNumber - 1) * 7));
      const dateKey = `${monday.getUTCFullYear()}-${String(monday.getUTCMonth() + 1).padStart(2, '0')}-${String(monday.getUTCDate()).padStart(2, '0')}`;
      return isTrendOnPeakWeek(dateKey);
    });

    expect(peakWeeks).toHaveLength(13);
    expect(getTrendIsoWeekNumber('2026-03-02')).toBe(10);
    expect(isTrendOnPeakWeek('2026-03-02')).toBe(true);
    expect(getTrendIsoWeekNumber('2026-04-13')).toBe(16);
    expect(isTrendOnPeakWeek('2026-04-13')).toBe(true);
    expect(isTrendOnPeakWeek('2026-04-20')).toBe(false);
    expect(getTrendIsoWeekNumber('2026-11-09')).toBe(46);
    expect(isTrendOnPeakWeek('2026-11-09')).toBe(false);
    expect(isTrendOnPeakWeek('2026-11-16')).toBe(true);
    expect(getTrendIsoWeekNumber('2026-12-21')).toBe(52);
    expect(isTrendOnPeakWeek('2026-12-21')).toBe(true);
    expect(isTrendOnPeakWeek('2026-12-28')).toBe(false);
  });

  it('uses the selected peak plan for each weekly baseline and removes excluded periods', () => {
    const baseOptions = {
      timeframe: 'week',
      startKey: '2026-03-02',
      endKey: '2026-03-08',
      weekdays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
      onPeakWeekly: 140,
      offPeakWeekly: 70,
      showOnPeak: true,
      showOffPeak: true
    };

    expect(calculateTrendPlanBaseline({ ...baseOptions, bucketKey: '2026-03-02' })).toBe(140);
    expect(
      calculateTrendPlanBaseline({
        ...baseOptions,
        bucketKey: '2026-03-02',
        weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']
      })
    ).toBe(100);
    expect(calculateTrendPlanBaseline({ ...baseOptions, bucketKey: '2026-03-02', showOnPeak: false })).toBeNull();
  });

  it('uses the matching peak plan for daily and weekday baselines', () => {
    const baselineOptions = {
      startKey: '2026-03-02',
      endKey: '2026-03-08',
      weekdays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
      onPeakWeekly: 140,
      offPeakWeekly: 70,
      showOnPeak: true,
      showOffPeak: false
    };

    expect(calculateTrendPlanBaseline({ ...baselineOptions, timeframe: 'day', bucketKey: '2026-03-02' })).toBe(20);
    expect(calculateTrendPlanBaseline({ ...baselineOptions, timeframe: 'weekday', bucketKey: 'Mon' })).toBe(20);
    expect(
      calculateTrendPlanBaseline({
        ...baselineOptions,
        startKey: '2026-04-20',
        endKey: '2026-04-26',
        timeframe: 'weekday',
        bucketKey: 'Sun'
      })
    ).toBeNull();
  });

  it('sums monthly and yearly baselines by calendar day without week multipliers', () => {
    const options = {
      startKey: '2026-02-01',
      endKey: '2026-12-31',
      weekdays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
      onPeakWeekly: 70,
      offPeakWeekly: 70,
      showOnPeak: true,
      showOffPeak: true
    };

    expect(
      calculateTrendPlanBaseline({
        ...options,
        timeframe: 'month',
        bucketKey: '2026-02'
      })
    ).toBe(280);
    expect(
      calculateTrendPlanBaseline({
        ...options,
        startKey: '2026-01-01',
        timeframe: 'year',
        bucketKey: '2026'
      })
    ).toBe(3650);
  });

  it('rejects invalid calendar dates and reversed ranges', () => {
    expect(parseTrendDateKey('2026-02-30')).toBeNull();
    expect(generateTrendTimeKeysInRange('2026-04-10', '2026-01-15', 'month')).toEqual([]);
  });

  it('prorates partial weekly and monthly buckets by selected calendar days', () => {
    expect(getTrendBucketCoverage('2026-01-05', 'week', '2026-01-06', '2026-01-08')).toBeCloseTo(3 / 7);
    expect(getTrendBucketCoverage('2026-01', 'month', '2026-01-15', '2026-02-10')).toBeCloseTo(17 / 31);
    expect(getTrendBucketCoverage('2026-02', 'month', '2026-01-15', '2026-02-10')).toBeCloseTo(10 / 28);
    expect(getTrendBucketCoverage('2026-02', 'month', '2026-03-01', '2026-03-31')).toBe(0);
  });

  it('distributes weekly plans evenly across calendar days without working-day adjustment', () => {
    const routePlans = [{ trips: 100 }, { trips: 120 }];

    const fullPeakWeek = aggregateTrendPlanByPeriod(routePlans, {
      startKey: '2026-03-02',
      endKey: '2026-03-08',
      timeframe: 'week'
    });
    expect(fullPeakWeek['2026-03-02']).toEqual({ baseline: expect.closeTo(220) });

    const partialPeakWeek = aggregateTrendPlanByPeriod(routePlans, {
      startKey: '2026-03-03',
      endKey: '2026-03-05',
      timeframe: 'week'
    });
    expect(partialPeakWeek['2026-03-02'].baseline).toBeCloseTo((220 * 3) / 7);
  });

  it('includes Saturday and Sunday without applying working-day adjustments', () => {
    const routePlans = [{ trips: 100 }, { trips: 120 }];
    const result = aggregateTrendPlanByPeriod(routePlans, {
      startKey: '2026-03-07',
      endKey: '2026-03-08',
      timeframe: 'day'
    });

    expect(result['2026-03-07'].baseline).toBeCloseTo(220 / 7);
    expect(result['2026-03-08']).toEqual(result['2026-03-07']);
  });

  it('sums even daily baselines across exact calendar months and years', () => {
    const routePlans = [{ trips: 100 }, { trips: 120 }];

    const february = aggregateTrendPlanByPeriod(routePlans, {
      startKey: '2026-02-01',
      endKey: '2026-02-28',
      timeframe: 'month'
    });
    expect(february['2026-02'].baseline).toBeCloseTo(880);

    const year = aggregateTrendPlanByPeriod(routePlans, {
      startKey: '2026-01-01',
      endKey: '2026-12-31',
      timeframe: 'year'
    });
    expect(year['2026'].baseline).toBeCloseTo((220 * 365) / 7);
  });

  it('applies selected weekdays and peak/off-peak filters to the plan', () => {
    const result = aggregateTrendPlanByPeriod([{ trips: 100 }], {
      startKey: '2026-04-20',
      endKey: '2026-04-26',
      timeframe: 'week',
      weekdays: ['Tue', 'Thu', 'Sun'],
      showOnPeak: false,
      showOffPeak: true
    });

    expect(result['2026-04-20'].baseline).toBeCloseTo((100 * 3) / 7);
  });

  it('shows seasonal average actuals in the same units as chart periods', () => {
    const series = getTrendSeasonalAverageSeries([
      { actual: 5000, category: 'onPeak' },
      { actual: 6000, category: 'onPeak' },
      { actual: 4000, category: 'offPeak' },
      { actual: 5000, category: 'offPeak' },
      { actual: 9999, category: null }
    ]);

    expect(series.onPeak).toEqual([5500, 5500, null, null, null]);
    expect(series.offPeak).toEqual([null, null, 4500, 4500, null]);
  });

  it('flattens the baseline across visible periods while leaving excluded periods empty', () => {
    expect(getFlatTrendBaseline([10, 30, null])).toEqual([20, 20, null]);
  });
});

describe('Distinct Route trend aggregation', () => {
  it('groups carriers into one route while applying each carrier availability', () => {
    const activeRoutes = [
      {
        _parsed: {
          distinctKey: 'route-a',
          rowMatchKey: 'route-a__carrier-full',
          trips: 10,
          tripsDay: 2,
          availTrips: 0,
          availTripsDay: 0,
          availPct: 0
        }
      },
      {
        _parsed: {
          distinctKey: 'route-a',
          rowMatchKey: 'route-a__carrier-available',
          trips: 5,
          tripsDay: 1,
          availTrips: 2.5,
          availTripsDay: 0.5,
          availPct: 50
        }
      }
    ];
    const routeTxIndex = {
      'route-a__carrier-full': [{ d: '2026-01-05', v: 100 }],
      'route-a__carrier-available': [{ d: '2026-01-05', v: 20 }]
    };

    const result = aggregateTrendByDistinctRoute(activeRoutes, routeTxIndex, {
      startKey: '2026-01-01',
      endKey: '2026-01-31',
      timeframe: 'month'
    });

    expect(Object.keys(result)).toEqual(['route-a']);
    expect(result['route-a']).toMatchObject({
      hasAvailable: true,
      totalTrips: 15,
      availableTrips: 2.5,
      periods: {
        '2026-01': { totalActual: 120, estimatedAvailable: 10 }
      }
    });
  });

  it('weights carrier availability by planned trips', () => {
    const activeRoutes = [
      {
        _parsed: {
          distinctKey: 'route-a',
          rowMatchKey: 'route-a__carrier-a',
          trips: 10,
          tripsDay: 2,
          availTrips: 10,
          availTripsDay: 2,
          availPct: 100
        }
      },
      {
        _parsed: {
          distinctKey: 'route-a',
          rowMatchKey: 'route-a__carrier-a',
          trips: 90,
          tripsDay: 18,
          availTrips: 0,
          availTripsDay: 0,
          availPct: 0
        }
      }
    ];
    const routeTxIndex = {
      'route-a__carrier-a': [{ d: '2026-01-05', v: 100 }]
    };

    const result = aggregateTrendByDistinctRoute(activeRoutes, routeTxIndex, {
      startKey: '2026-01-01',
      endKey: '2026-01-31',
      timeframe: 'month'
    });

    expect(result['route-a'].periods['2026-01']).toEqual({ totalActual: 100, estimatedAvailable: 10 });
  });

  it('filters transaction totals by selected weekdays, including an empty selection', () => {
    const activeRoutes = [
      {
        _parsed: {
          distinctKey: 'route-a',
          rowMatchKey: 'route-a__carrier-a',
          trips: 7,
          tripsDay: 1,
          availTrips: 7,
          availTripsDay: 1,
          availPct: 100
        }
      }
    ];
    const routeTxIndex = {
      'route-a__carrier-a': [
        { d: '2026-01-04', v: 10 },
        { d: '2026-01-05', v: 20 }
      ]
    };
    const options = { startKey: '2026-01-04', endKey: '2026-01-05', timeframe: 'weekday' };

    const sundayOnly = aggregateTrendByDistinctRoute(activeRoutes, routeTxIndex, {
      ...options,
      weekdays: ['Sun']
    });
    const noDays = aggregateTrendByDistinctRoute(activeRoutes, routeTxIndex, { ...options, weekdays: [] });

    expect(sundayOnly['route-a'].periods.Sun.totalActual).toBe(10);
    expect(noDays['route-a'].periods).toEqual({});
  });

  it('uses total planned trips across Distinct Routes', () => {
    const distinctRoutes = [
      { totalTrips: 12, totalTripsDay: 2, availableTrips: 6, availableTripsDay: 1 },
      { totalTrips: 4, totalTripsDay: 1, availableTrips: 0, availableTripsDay: 0 }
    ];

    expect(calculateDistinctRoutePlanTotals(distinctRoutes, 'week')).toEqual({
      baselineValue: 16,
      baselineAvailableValue: 6
    });
    expect(calculateDistinctRoutePlanTotals(distinctRoutes, 'day')).toEqual({
      baselineValue: 3,
      baselineAvailableValue: 1
    });
    expect(calculateDistinctRoutePlanTotals([], 'week')).toEqual({ baselineValue: 0, baselineAvailableValue: 0 });
  });
});
