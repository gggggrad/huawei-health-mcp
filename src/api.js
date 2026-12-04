/**
 * 华为训练营数据接口层（比解析网页稳）：
 * 复用已登录窗口里的请求头（Bearer token），直接调 hihealthbase 的接口取数。
 */
const { URLS, log } = require('./config');
const { normalizeSport, SPORT_TYPES } = require('./sport-map');

const API_BASE = 'https://hihealthbase-drcn.things.dbankcloud.cn/healthrunninggroup/v1/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 认证头 ---------------- */

async function captureHeaders(page, timeoutMs = 30000) {
  let headers = null;
  const onReq = (req) => {
    if (!headers && req.method() === 'POST' && req.url().includes('dbankcloud.cn/healthrunninggroup')) {
      headers = { ...req.headers() };
    }
  };
  page.on('request', onReq);
  try {
    for (let i = 0; i < 3 && !headers; i++) {
      await page.goto(URLS.dashboard, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await sleep(1500);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      const deadline = Date.now() + timeoutMs / 3;
      while (Date.now() < deadline && !headers) await sleep(500);
    }
  } finally {
    page.off('request', onReq);
  }
  if (!headers) throw new Error('没能拿到接口授权头，请确认已登录后重试');
  const clean = { ...headers };
  for (const k of ['host', 'content-length', 'accept-encoding', 'connection']) delete clean[k];
  return clean;
}

async function post(page, apiPath, body) {
  const res = await page.evaluate(
    async (url, b) => {
      const r = await window.__hwFetch(url, { method: 'POST', body: JSON.stringify(b) });
      const t = await r.text();
      let j = null;
      try {
        j = JSON.parse(t);
      } catch (_) {
        /* ignore */
      }
      return { status: r.status, text: t.slice(0, 400), json: j };
    },
    API_BASE + apiPath,
    body
  );
  if (res.status !== 200) {
    throw new Error(`接口 ${apiPath} 返回 ${res.status}: ${String(res.text).slice(0, 120)}`);
  }
  return res.json;
}

/** 把授权头注入页面，后续调用走 window.__hwFetch */
async function installFetch(page, headers) {
  await page.evaluate((h) => {
    window.__hwHeaders = h;
    if (!window.__hwFetch) {
      window.__hwFetch = (url, opt = {}) =>
        fetch(url, {
          ...opt,
          headers: { ...window.__hwHeaders, ...(opt.headers || {}) },
        });
    }
  }, headers);
}

/* ---------------- 运动记录 ---------------- */

const dayStr = (ts) => {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

const fieldVal = (summary, dataType, field) => {
  const item = (summary || []).find((d) => d.dataTypeName === dataType);
  if (!item || !item.value) return null;
  const v = item.value.find((x) => x.fieldName === field) || item.value[0] || {};
  return v.floatValue ?? v.integerValue ?? v.doubleValue ?? v.longValue ?? null;
};

function parseActivity(rec) {
  const s = rec.activitySummary || {};
  const ds = s.dataSummary || [];
  const durationSec = Math.round((rec.endTime - rec.startTime) / 1000);
  const distM = fieldVal(ds, 'com.huawei.continuous.distance.total', 'distance');
  const distanceKm = distM != null ? Math.round((distM / 1000) * 100) / 100 : null;
  const avgHR =
    fieldVal(ds, 'com.huawei.exercise_heart_rate.statistics', 'avg') ??
    fieldVal(ds, 'com.huawei.continuous.exercise_heart_rate.statistics', 'avg') ??
    fieldVal(ds, 'com.huawei.continuous.heart_rate.statistics', 'avg');
  const cadence = fieldVal(ds, 'com.huawei.continuous.steps.rate.statistics', 'avg');
  const stride = fieldVal(ds, 'com.huawei.steps.stride.statistics', 'avg');
  const ascent = fieldVal(ds, 'com.huawei.continuous.altitude.statistics', 'totalRise') ?? null;
  const speedAvg = fieldVal(ds, 'com.huawei.continuous.speed.statistics', 'avg');
  const calories = fieldVal(ds, 'com.huawei.continuous.calories.burnt.total', 'totalCalories');

  const paceAvg = s.paceSummary && s.paceSummary.avgPace ? Math.round(s.paceSummary.avgPace) : null;
  const paceSec = paceAvg || (distanceKm && durationSec ? Math.round(durationSec / distanceKm) : null);
  const load =
    (s.performanceSummary && s.performanceSummary.loadPeak != null ? s.performanceSummary.loadPeak : null) ??
    (rec.loadPeak != null ? rec.loadPeak : null);

  const sport = normalizeSport(rec.activityType, { distanceKm, durationSec, speedAvg, ascent, hasPosture: !!fieldVal(ds, 'com.huawei.continuous.run.posture.statistics', 'avg_ground_contact_time') });

  return {
    id: rec.id,
    date: dayStr(rec.startTime),
    startTime: rec.startTime,
    sportCode: sport.code,
    sportName: sport.name,
    rawType: String(rec.activityType),
    rawName: sport.raw,
    distanceKm,
    durationSec,
    paceSec,
    avgHR,
    cadence,
    stride,
    ascentM: ascent,
    speedKmh: speedAvg != null ? Math.round(speedAvg * 10) / 10 : null,
    calories,
    load,
  };
}

async function fetchActivities(page, { days = 730 } = {}) {
  const now = Date.now();
  const all = [];
  // 按 180 天切片，避免单次区间过大
  const step = 180 * 86400000;
  for (let end = now; end > now - days * 86400000; end -= step) {
    const start = Math.max(end - step + 1000, now - days * 86400000);
    const list = await post(page, 'activityRecord:query', {
      startTime: String(start),
      endTime: String(end),
      filterList: [],
    });
    if (Array.isArray(list)) all.push(...list);
    await sleep(300);
  }
  const map = new Map();
  for (const r of all) map.set(r.id, r);
  return Array.from(map.values())
    .map(parseActivity)
    .sort((a, b) => b.startTime - a.startTime);
}

/* ---------------- 按月汇总（由明细聚合，口径统一） ---------------- */

function buildMonths(activities) {
  const byMonth = new Map();
  for (const a of activities) {
    const m = a.date.slice(0, 7);
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m).push(a);
  }
  return Array.from(byMonth.entries())
    .map(([month, list]) => {
      const dist = list.reduce((s, a) => s + (a.distanceKm || 0), 0);
      const sec = list.reduce((s, a) => s + (a.durationSec || 0), 0);
      const load = list.reduce((s, a) => s + (a.load || 0), 0);
      const hrList = list.filter((a) => a.avgHR);
      const cadList = list.filter((a) => a.cadence);
      const strideList = list.filter((a) => a.stride);
      const avg = (arr) => (arr.length ? Math.round(arr.reduce((s, x) => s + x, 0) / arr.length) : null);
      // 配速只统计跑步类，避免骑行/登山把配速拉低（这些项目用的是速度）
      const runs = list.filter((a) => ['outdoor_run', 'indoor_run', 'track_run'].includes(a.sportCode) && a.distanceKm > 0);
      const runKm = runs.reduce((s, a) => s + a.distanceKm, 0);
      // 用华为自己的单次平均配速按距离加权，避免把暂停时间算进配速
      const paceWeighted = runs.filter((a) => a.paceSec).reduce((s, a) => s + a.paceSec * a.distanceKm, 0);
      const paceKm = runs.filter((a) => a.paceSec).reduce((s, a) => s + a.distanceKm, 0);
      const paceSec = paceKm > 0 ? Math.round(paceWeighted / paceKm) : runKm > 0 ? Math.round(runs.reduce((s, a) => s + a.durationSec, 0) / runKm) : null;
      return {
        month,
        stats: {
          count: list.length,
          distanceKm: Math.round(dist * 100) / 100,
          durationSec: sec,
          load,
          avgHR: avg(hrList.map((a) => a.avgHR)),
          cadence: avg(cadList.map((a) => a.cadence)),
          stride: avg(strideList.map((a) => a.stride)),
          paceSec,
          runKm: Math.round(runKm * 100) / 100,
          ascentM: Math.round(list.reduce((s, a) => s + (a.ascentM || 0), 0)),
        },
      };
    })
    .sort((a, b) => (a.month < b.month ? 1 : -1));
}

/* ---------------- 睡眠（夜间 / 零星小睡分开） ---------------- */

const NIGHT_MIN_SEC = 3 * 3600; // 3 小时以上视为夜间睡眠，更短的记录为白天小睡

async function fetchSleep(page, { days = 365 } = {}) {
  const end = new Date();
  const entries = [];
  const CHUNK = 60; // 每次拉 60 天，接口对长区间会返回空
  for (let offset = 0; offset < days; offset += CHUNK) {
    const endD = new Date(end.getTime() - offset * 86400000);
    const startD = new Date(end.getTime() - (offset + CHUNK - 1) * 86400000);
    const fmt = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const j = await post(page, 'healthRecords/periodStatistics:calculate', {
      groupReqs: [
        {
          dataType: 'com.huawei.health.record.sleep',
          fieldNames: ['duration', 'sleepScore', 'deepDuration', 'dreamDuration', 'sleepEfficiency', 'avgHrv'],
          startDay: fmt(startD),
          endDay: fmt(endD),
          strategy: ['AVG', 'MAX', 'MIN', 'SUM'],
          groupOption: 'day',
          timeZone: '+0800',
        },
      ],
    }).catch(() => null);
    if (!j) continue;
    for (const g of j.groupResults || []) {
      for (const s of g.groupStatistics || []) {
        if (s.fieldName) entries.push(s);
      }
    }
    await sleep(200);
  }

  // 按天归并：同一段睡眠会返回多个字段，按 startDay 聚合成一条记录
  const byDay = new Map();
  for (const e of entries) {
    const day = String(e.startDay);
    const key = `${day}`;
    if (!byDay.has(key)) byDay.set(key, { day, durations: [], score: null, deep: null, dream: null, hrv: null });
    const cur = byDay.get(key);
    const val = e.statistics ? (e.statistics.avg ?? e.statistics.sum ?? null) : null;
    if (e.fieldName === 'duration') cur.durations.push(val);
    if (e.fieldName === 'sleepScore') cur.score = val;
    if (e.fieldName === 'deepDuration') cur.deep = val;
    if (e.fieldName === 'dreamDuration') cur.dream = val;
    if (e.fieldName === 'avgHrv') cur.hrv = val;
  }

  const out = [];
  for (const cur of byDay.values()) {
    const ds = cur.durations.filter((d) => d && d > 0).sort((a, b) => b - a);
    if (!ds.length) continue;
    // 接口每日只返回一条睡眠时长（夜间睡眠）。真正的零星小睡是独立记录，
    // 该接口不返回，因此这里只标记为「未提供」，绝不把夜间时长当小睡，也不做相加。
    const nightSec = ds.reduce((s, d) => s + d, 0);
    const y = cur.day.slice(0, 4);
    const m = cur.day.slice(4, 6);
    const d = cur.day.slice(6, 8);
    out.push({
      date: `${y}-${m}-${d}`,
      nightMin: Math.round(nightSec / 60),
      napMin: null,
      napSource: 'not-provided-by-api',
      totalMin: Math.round(nightSec / 60),
      score: cur.score,
      deepMin: cur.deep ? Math.round(cur.deep / 60) : null,
      remMin: cur.dream ? Math.round(cur.dream / 60) : null,
      hrv: cur.hrv,
      note: 'nightMin 为夜间睡眠；napMin 为空表示该接口未提供零星小睡记录，不是 0，也未与夜间睡眠合并',
    });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : -1));
}

/* ---------------- 指标 ---------------- */

async function sampleStats(page, reqs, groupReqs) {
  const body = {};
  if (reqs) body.reqs = reqs;
  if (groupReqs) body.groupReqs = groupReqs;
  const j = await post(page, 'sampleSet/periodStatistics:calculate', body).catch(() => null);
  const map = {};
  for (const r of (j && j.results) || []) map[r.fieldName] = r.statistics || {};
  for (const g of (j && j.groupResults) || []) {
    for (const s of g.groupStatistics || []) {
      if (!map[s.fieldName]) map[s.fieldName] = s.statistics || {};
      map[s.fieldName].__day = s.startDay;
    }
  }
  return map;
}

async function fetchMetrics(page, { days = 28 } = {}) {
  const now = new Date();
  const fmt = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const startDay = fmt(new Date(now.getTime() - days * 86400000));
  const endDay = fmt(now);
  const today = fmt(now);

  const run = await sampleStats(page, [
    { fieldNames: ['runningAbility'], dataType: 'com.huawei.runningAbilityIndex', startDay, endDay, strategy: ['AVG', 'MAX', 'MIN', 'LAST'] },
  ]);
  const lastVal = (o) => (o ? (o.last ?? o.avg ?? null) : null);
  const lt = await sampleStats(page, null, [
    { dataType: 'com.huawei.lactate_threshold', fieldNames: ['lthrPace', 'lthrHr'], startDay, endDay, strategy: ['AVG'], groupOption: 'day', timeZone: '+0800' },
  ]);
  const load = await sampleStats(page, null, [
    { dataType: 'com.huawei.trainingLoad', fieldNames: ['trainingLoads', 'bestTrainingLoadsCeiling', 'bestTrainingLoadsFloor'], startDay, endDay, strategy: ['MAX', 'MIN', 'AVG', 'SUM', 'LAST'], groupOption: 'day', timeZone: '+0800' },
  ]);
  const idx = await sampleStats(page, [
    { dataType: 'com.huawei.trainingIndex', fieldNames: ['trainingIndex'], startDay: today, endDay: today, strategy: ['AVG'] },
    { dataType: 'com.huawei.fintnessIndex', fieldNames: ['fitnessIndex'], startDay: today, endDay: today, strategy: ['AVG'] },
    { dataType: 'com.huawei.fatigueIndex', fieldNames: ['fatigueIndex'], startDay: today, endDay: today, strategy: ['AVG'] },
  ]);
  const weight = await sampleStats(page, null, [
    { dataType: 'com.huawei.instantaneous.body_weight', fieldNames: ['bodyWeight'], startDay: '20260601', endDay, strategy: ['AVG', 'LAST'], groupOption: 'day', timeZone: '+0800' },
  ]);
  let weightKg = weight.bodyWeight ? lastVal(weight.bodyWeight) : null;
  if (weightKg == null) {
    // 近 6 个月没称重时，再往前找一次
    const weight2 = await sampleStats(page, null, [
      { dataType: 'com.huawei.instantaneous.body_weight', fieldNames: ['bodyWeight'], startDay: '20240101', endDay, strategy: ['AVG', 'LAST'], groupOption: 'day', timeZone: '+0800' },
    ]);
    weightKg = weight2.bodyWeight ? lastVal(weight2.bodyWeight) : null;
  }
  const rhr = await sampleStats(page, [
    { dataType: 'com.huawei.instantaneous.resting_heart_rate', startDay, endDay, fieldNames: ['restBpm'], strategy: ['MAX', 'MIN', 'AVG', 'COUNT', 'SUM'] },
  ]);
  const vo2 = await post(page, 'activityRecords/periodStatistics:calculate', {
    reqs: [{ activityTypes: [], fieldNames: ['vo2max'], startDay, endDay, strategy: ['MAX', 'MIN', 'AVG', 'LAST'] }],
  }).catch(() => null);
  const vo2stat = ((vo2 && vo2.results) || []).find((r) => r.fieldName === 'vo2max');
  const sleepAvg = await post(page, 'healthRecords/periodStatistics:calculate', {
    reqs: [{ dataType: 'com.huawei.health.record.sleep', fieldNames: ['sleepScore', 'duration'], startDay, endDay, strategy: ['AVG'] }],
  }).catch(() => null);
  const sleepAvgMap = {};
  for (const r of (sleepAvg && sleepAvg.results) || []) sleepAvgMap[r.fieldName] = r.statistics || {};

  return {
    restingHR: rhr.restBpm ? Math.round(rhr.restBpm.avg) : null,
    restingHRRange: rhr.restBpm && rhr.restBpm.min != null ? `${Math.round(rhr.restBpm.min)}-${Math.round(rhr.restBpm.max)}` : null,
    weightKg: weightKg,
    runningAbility: run.runningAbility ? Math.round(run.runningAbility.last ?? run.runningAbility.avg) : null,
    vo2max: vo2stat ? vo2stat.statistics.last ?? vo2stat.statistics.avg : null,
    lactateThreshold: {
      hr: lt.lthrHr ? Math.round(lt.lthrHr.avg) : null,
      paceSec: lt.lthrPace ? Math.round(lt.lthrPace.avg) : null,
    },
    trainingLoad4w: load.trainingLoads ? Math.round(load.trainingLoads.last ?? load.trainingLoads.sum ?? 0) : null,
    loadCeiling: load.bestTrainingLoadsCeiling ? Math.round(load.bestTrainingLoadsCeiling.last ?? load.bestTrainingLoadsCeiling.max) : null,
    loadFloor: load.bestTrainingLoadsFloor ? Math.round(load.bestTrainingLoadsFloor.last ?? load.bestTrainingLoadsFloor.min) : null,
    trainingIndex: {
      today: idx.trainingIndex ? Math.round(idx.trainingIndex.avg * 10) / 10 : null,
      fitness: idx.fitnessIndex ? Math.round(idx.fitnessIndex.avg * 10) / 10 : null,
      fatigue: idx.fatigueIndex ? Math.round(idx.fatigueIndex.avg * 10) / 10 : null,
    },
    sleep4w: {
      avgScore: sleepAvgMap.sleepScore ? Math.round(sleepAvgMap.sleepScore.avg) : null,
      avgNightMin: sleepAvgMap.duration ? Math.round(sleepAvgMap.duration.avg / 60) : null,
      note: '夜间睡眠均值，不含零星小睡',
    },
  };
}

module.exports = {
  API_BASE,
  captureHeaders,
  installFetch,
  post,
  fetchActivities,
  buildMonths,
  fetchSleep,
  fetchMetrics,
  parseActivity,
  NIGHT_MIN_SEC,
};
