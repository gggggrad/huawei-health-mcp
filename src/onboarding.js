#!/usr/bin/env node
/**
 * 首次接入引导（Onboarding）
 *
 * 用途：AI 客户端第一次接触这位跑者时，分 4 批、15 个问题把
 *   ① 设备可比的技术事实（年龄、性别、设备、佩戴口径）
 *   ② 能力基线（最大心率来源、静息/HRV 采集口径、PB、伤病）
 *   ③ 目标与约束（目标赛事、每周天数、推进节奏）
 *   ④ 交互偏好（训练体系、语气、恢复门禁、产出形式）
 * 问清楚。答案先落在 data/onboarding.pending.json（可跨轮次、跨客户端重启续答），
 * 全部必答项齐了再 finalize 成 data/athlete-profile.json，之后的分析都以它为底。
 *
 * 三条硬约束：
 *   1. 能从华为缓存里读到的（体重、静息心率、HRV、VO2max、跑力、近月跑量）不再问人，
 *      只在 finalize 时写进 profile 的 fromDevice / derived 段。
 *   2. 问不到的一律记 null 并进 unknown，绝不替跑者编数字。
 *   3. 必答项未齐时 finalize 拒绝落盘，只告诉 AI 还差哪几个、该问哪一批。
 */
const fs = require('fs');
const path = require('path');
const { DATA_DIR, CACHE_FILE } = require('./config');

const PENDING_FILE = path.join(DATA_DIR, 'onboarding.pending.json');
const PROFILE_FILE = path.join(DATA_DIR, 'athlete-profile.json');

const STATE_SCHEMA = 'pari-onboarding-state/1';
const PROFILE_SCHEMA = 'pari-athlete-profile/1';

// 「没测」「不知道」这类回答统一当 null 处理，并计入 unknown，避免被当成有效数值
const UNKNOWN_TOKENS = [
  '未知', '不清楚', '不知道', '不确定', '没测', '未测', '没有', '无', '暂无',
  '空', '-', '--', '?', '？', 'null', 'unknown', 'n/a',
];

const BATCHES = [
  {
    id: 1,
    title: '身份与设备口径',
    intro: '先把人和设备对上。同样一条心率曲线，二十岁和四十岁、手表和手环，读出来是两回事。',
    questions: [
      {
        key: 'age',
        keys: ['age'],
        q: '你今年多大？',
        why: '最大心率估算、恢复速度、可承受的周负荷增量都跟年龄挂钩，后面所有阈值都要用它。',
        type: 'number',
        hint: '只要整数，例如 20',
        required: true,
      },
      {
        key: 'sex',
        keys: ['sex'],
        q: '性别是？',
        why: '同一配速和心率下，男女的生理区间不同，配速处方和强度带要分开算。',
        type: 'choice',
        options: [
          { id: 'male', label: '男' },
          { id: 'female', label: '女' },
        ],
        required: true,
      },
      {
        key: 'device',
        keys: ['device'],
        q: '平时主要用哪块表或手环记录训练？型号说具体一点。',
        why: '不同设备的光电心率、睡眠分期和 HRV 算法差别很大，混着解读会得出错误结论。',
        type: 'text',
        hint: '例：华为 Watch GT Runner、GT 4、Band 9',
      },
      {
        key: 'wearAtNight',
        keys: ['wearAtNight'],
        q: '睡觉时戴吗？',
        why: '夜间佩戴才谈得上逐夜睡眠、HRV 和静息心率；不戴的话这部分只能靠手动录入。',
        type: 'choice',
        options: [
          { id: 'always', label: '基本每晚都戴' },
          { id: 'sometimes', label: '有时戴' },
          { id: 'never', label: '睡觉不戴' },
        ],
      },
    ],
  },
  {
    id: 2,
    title: '能力基线与身体现状',
    intro: '这一批决定配速处方能不能算得准。答不上来就直说，我会标成未知，不用凑一个数字。',
    questions: [
      {
        key: 'hrMax',
        keys: ['hrMax', 'hrMaxSource'],
        anyOf: ['hrMax', 'hrMaxSource'],
        q: '最大心率是测出来的，还是公式推的？测过的话大概多少？',
        why: '用年龄公式推出来的值当真实阈值，会让整个心率区间偏掉，质量课容易练过头。',
        type: 'mixed',
        options: [
          { id: 'measured', label: '实测过（比赛或测试跑到力竭）' },
          { id: 'lab_test', label: '做过实验室测试' },
          { id: 'estimated', label: '只有公式估算' },
          { id: 'unknown', label: '不知道' },
        ],
        hint: '实测请同时给出 bpm 数字，例如「实测 192」',
        required: true,
      },
      {
        key: 'rhrBasis',
        keys: ['rhrBasis'],
        q: '晨脉和 HRV 你平时看的是手表夜间数据，还是早上醒来自己量的？',
        why: '手动晨起值和手表夜间均值不能画在同一条曲线上比，混了会把「恢复不足」判断错。',
        type: 'choice',
        options: [
          { id: 'watch_night', label: '以手表夜间数据为准' },
          { id: 'manual_morning', label: '以早上手动测量为准' },
          { id: 'both', label: '两种都有，分开看' },
          { id: 'unknown', label: '没特别注意' },
        ],
        required: true,
      },
      {
        key: 'pb',
        keys: ['pb', 'pbRaw'],
        anyOf: ['pb', 'pbRaw'],
        q: '最近的个人最好成绩，挑你知道的说：5K、10K、半马、全马。',
        why: 'PB 是配速处方的锚，没有它，间歇课的目标配速只能靠猜。',
        type: 'mixed',
        hint: 'AI 能换算成秒数就填 pb（fiveK_s / tenK_s / half_s / full_s）；原始说法填 pbRaw，例如「5K 19:30，半马 1:32」',
      },
      {
        key: 'injury',
        keys: ['injury'],
        q: '现在有没有伤痛，或者明确的体态问题？',
        why: '有局部压痛、扁平足、膝内扣这类情况，课表得先改动作和负荷结构，不然加量就是在赌。',
        type: 'multi',
        options: [
          { id: 'none', label: '目前没有' },
          { id: 'knee', label: '膝' },
          { id: 'shin', label: '小腿/胫骨' },
          { id: 'achilles', label: '跟腱/足底' },
          { id: 'foot_posture', label: '扁平足/足弓塌陷' },
          { id: 'lower_back', label: '腰/下背' },
        ],
        hint: '可多选，也可以直接文字描述',
      },
    ],
  },
  {
    id: 3,
    title: '目标与可投入的资源',
    intro: '目标决定周期结构，能投入的时间决定课表密度。两个都含糊，计划一定是空的。',
    questions: [
      {
        key: 'goalPrimary',
        keys: ['goalPrimary', 'raceDate', 'timeTarget'],
        anyOf: ['goalPrimary'],
        q: '接下来最主要的目标赛事是什么？有具体日期和目标成绩吗？',
        why: '距离决定周期长度，日期决定倒排到哪一周，目标成绩决定配速区间。',
        type: 'mixed',
        options: [
          { id: '5k', label: '5K' },
          { id: '10k', label: '10K' },
          { id: 'half_marathon', label: '半马' },
          { id: 'marathon', label: '全马' },
          { id: 'other', label: '其他/暂时没有比赛' },
        ],
        hint: '同时给出日期（YYYY-MM-DD 或「某月」）与目标成绩（如 2:59:00），没有就留空',
        required: true,
      },
      {
        key: 'daysPerWeek',
        keys: ['daysPerWeek', 'maxSessionMin'],
        anyOf: ['daysPerWeek'],
        q: '一周能稳定跑几天？单次最多能给出多长时间？',
        why: '天数决定质量课能放几节，单次时长上限决定长距离能拉到多远。',
        type: 'mixed',
        hint: '例如「一周 5 天，单次最多 90 分钟」',
        required: true,
      },
      {
        key: 'aggression',
        keys: ['aggression'],
        q: '你更想要哪种推进节奏：稳着来不出伤，还是压着极限冲 PB？',
        why: '同样的周跑量，激进与保守的增量曲线差一倍，选错了不是练不动就是练伤。',
        type: 'choice',
        options: [
          { id: 'conservative', label: '保守温和，无伤完赛优先' },
          { id: 'balanced', label: '均衡稳健' },
          { id: 'aggressive', label: '激进突破，目标 PB 优先' },
        ],
      },
    ],
  },
  {
    id: 4,
    title: '训练偏好与交付方式',
    intro: '最后一批是「你希望我怎么陪」。这些不改生理规律，但决定我说话的方式和交付的形态。',
    questions: [
      {
        key: 'methodology',
        keys: ['methodology'],
        q: '训练体系上有偏好吗？没有的话我按自适应来。',
        why: '不同体系对强度分布、周结构、长距离占比的处理差别很大，先对齐再排课。',
        type: 'choice',
        options: [
          { id: 'ai_adaptive', label: 'AI 自适应（按你的数据动态选）' },
          { id: 'polarized_80_20', label: '80/20 两极化' },
          { id: 'daniels_vdot', label: 'Daniels VDOT 配速体系' },
          { id: 'norwegian_singles', label: '挪威亚阈值单练' },
          { id: 'beginner_base', label: '先安全建立有氧底座' },
        ],
      },
      {
        key: 'tone',
        keys: ['tone'],
        q: '沟通上你想被怎么对待？',
        why: '有人要数据，有人要人陪着说话；语气不对，再准的建议也听不进去。',
        type: 'choice',
        options: [
          { id: 'encouraging_data', label: '鼓励型数据派（像跑伴，一起看数据）' },
          { id: 'concise_direct', label: '简短直接，别废话' },
          { id: 'analytical_mentor', label: '分析型导师，讲清原理' },
          { id: 'strict_coach', label: '严格教练，该说就说' },
        ],
      },
      {
        key: 'restGate',
        keys: ['restGate'],
        q: '状态不好的时候，你希望我直接让你休息，还是先安排一次极慢的排酸跑？',
        why: '这是安全门禁的取向。选「先排酸」我会给 30 分钟以上的低心率活动，而不是让你躺平。',
        type: 'choice',
        options: [
          { id: 'active_recovery_first', label: '先安排极慢排酸跑' },
          { id: 'conservative_rest', label: '直接休息，别硬撑' },
        ],
      },
      {
        key: 'outputForm',
        keys: ['outputForm'],
        q: '你更想要哪种产出？',
        why: '有人只要一份能存下来的报告，有人想每天在对话里问；形态决定我抓完数据先做什么。',
        type: 'multi',
        options: [
          { id: 'txt_report', label: '一份完整的 TXT 数据报告' },
          { id: 'chat_qna', label: '在对话里随时问随时答' },
          { id: 'weekly_report', label: '每周一份复盘' },
          { id: 'plan_table', label: '成型的课表/计划表' },
        ],
        hint: '可多选',
      },
    ],
  },
];

// 必答项：缺一项就不能落盘建档
const REQUIRED = [
  { key: 'age', label: '年龄' },
  { key: 'sex', label: '性别' },
  { key: 'hrMaxSource', label: '最大心率来源' },
  { key: 'goalPrimary', label: '目标赛事' },
  { key: 'daysPerWeek', label: '每周训练天数' },
];

// 允许写入的字段名（防止 AI 传错键名污染档案）
const KEY_WHITELIST = new Set([
  'age', 'sex', 'device', 'wearAtNight',
  'hrMax', 'hrMaxSource', 'rhrBasis', 'pb', 'pbRaw', 'injury',
  'goalPrimary', 'raceDate', 'timeTarget',
  'daysPerWeek', 'maxSessionMin', 'aggression',
  'methodology', 'tone', 'restGate', 'outputForm',
]);

// ---------------------------------------------------------------- 基础工具

function iso() {
  return new Date().toISOString();
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}

function isUnknownToken(v) {
  return UNKNOWN_TOKENS.includes(String(v).trim().toLowerCase());
}

/** undefined = 没回答；null = 回答了但内容未知；其余为有效值 */
function normalizeValue(v) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v;
  if (Array.isArray(v)) {
    return v
      .map((x) => (typeof x === 'string' ? x.trim() : x))
      .filter((x) => x !== '' && x !== undefined && x !== null && !isUnknownToken(x));
  }
  if (typeof v === 'object') {
    const out = {};
    let any = false;
    for (const [k, val] of Object.entries(v)) {
      const nv = normalizeValue(val);
      out[k] = nv === undefined ? null : nv;
      if (nv !== null && nv !== undefined) any = true;
    }
    return any ? out : null;
  }
  const t = String(v).trim();
  if (!t || isUnknownToken(t)) return null;
  return t;
}

function hasAnswer(state, key) {
  return Object.prototype.hasOwnProperty.call(state.answers || {}, key);
}

const NUMERIC = {
  age: { min: 10, max: 100 },
  daysPerWeek: { min: 1, max: 7 },
  maxSessionMin: { min: 15, max: 360 },
  hrMax: { min: 120, max: 230 },
  timeTarget: { min: 600, max: 30000 },
};

/** 数字字段：允许传「一周 5 天」「90 分钟」这类说法，取其中的数字 */
function coerceNumber(key, value) {
  const rule = NUMERIC[key];
  if (!rule) return { ok: true, value };
  if (value == null) return { ok: true, value: null };
  let n = null;
  if (typeof value === 'number') n = value;
  else {
    const m = String(value).replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
    if (m) n = Number(m[1]);
  }
  if (n == null || !Number.isFinite(n)) {
    return { ok: false, reason: `「${value}」读不出数字` };
  }
  if (key === 'timeTarget') {
    // 目标成绩允许「2:59:00」这种写法：冒号分隔，按 h:mm:ss 换算成秒
    const t = String(value).trim();
    if (/^\d+(:\d{1,2}){1,2}$/.test(t)) {
      const seg = t.split(':').map(Number);
      n = seg.reduce((acc, x) => acc * 60 + x, 0);
    }
  }
  if (n < rule.min || n > rule.max) {
    return { ok: false, reason: `${n} 超出合理范围（${rule.min}–${rule.max}）` };
  }
  return { ok: true, value: key === 'age' || key === 'daysPerWeek' ? Math.round(n) : n };
}

// 选择型字段的合法取值，以及把口语说法映射到 id（AI 传中文也能收）
const ALLOWED = {
  sex: ['male', 'female'],
  wearAtNight: ['always', 'sometimes', 'never'],
  hrMaxSource: ['measured', 'lab_test', 'estimated', 'unknown'],
  rhrBasis: ['watch_night', 'manual_morning', 'both', 'unknown'],
  goalPrimary: ['5k', '10k', 'half_marathon', 'marathon', 'other'],
  aggression: ['conservative', 'balanced', 'aggressive'],
  methodology: [
    'ai_adaptive', 'polarized_80_20', 'daniels_vdot', 'norwegian_singles',
    'pfitzinger', 'hansons', 'canova', 'lydiard', 'beginner_base',
  ],
  tone: ['encouraging_data', 'concise_direct', 'analytical_mentor', 'strict_coach'],
  restGate: ['active_recovery_first', 'conservative_rest'],
  outputForm: ['txt_report', 'chat_qna', 'weekly_report', 'plan_table'],
};

const ALIASES = {
  sex: { 男: 'male', 男性: 'male', male: 'male', 女: 'female', 女性: 'female', female: 'female' },
  wearAtNight: {
    每晚: 'always', 都戴: 'always', 一直戴: 'always', 戴: 'always', always: 'always',
    有时: 'sometimes', 偶尔: 'sometimes', sometimes: 'sometimes',
    不戴: 'never', 睡觉不戴: 'never', 不: 'never', never: 'never',
  },
  hrMaxSource: {
    实测: 'measured', 测过: 'measured', 测试: 'measured', measured: 'measured',
    实验室: 'lab_test', 运动医学: 'lab_test', lab: 'lab_test',
    估算: 'estimated', 公式: 'estimated', 推测: 'estimated', estimated: 'estimated',
    不知道: 'unknown', 未测: 'unknown', unknown: 'unknown',
  },
  rhrBasis: {
    手表: 'watch_night', 夜间: 'watch_night', 夜里: 'watch_night', watch_night: 'watch_night',
    手动: 'manual_morning', 晨起: 'manual_morning', 自己量: 'manual_morning', manual_morning: 'manual_morning',
    两种: 'both', 都有: 'both', both: 'both',
  },
  goalPrimary: {
    '5k': '5k', 五公里: '5k', '5公里': '5k',
    '10k': '10k', 十公里: '10k', '10公里': '10k',
    半马: 'half_marathon', 半程: 'half_marathon', 半程马拉松: 'half_marathon', half_marathon: 'half_marathon',
    全马: 'marathon', 马拉松: 'marathon', marathon: 'marathon',
    其他: 'other', 没有比赛: 'other', 暂不比赛: 'other', other: 'other',
  },
  aggression: {
    保守: 'conservative', 稳妥: 'conservative', conservative: 'conservative',
    均衡: 'balanced', 稳健: 'balanced', balanced: 'balanced',
    激进: 'aggressive', 突破: 'aggressive', aggressive: 'aggressive',
  },
  methodology: {
    自适应: 'ai_adaptive', 自动: 'ai_adaptive', ai_adaptive: 'ai_adaptive',
    '80/20': 'polarized_80_20', 两极化: 'polarized_80_20', polarized_80_20: 'polarized_80_20',
    丹尼尔斯: 'daniels_vdot', vdot: 'daniels_vdot', daniels_vdot: 'daniels_vdot',
    挪威: 'norwegian_singles', 亚阈值: 'norwegian_singles', norwegian_singles: 'norwegian_singles',
    新手: 'beginner_base', 底座: 'beginner_base', beginner_base: 'beginner_base',
  },
  tone: {
    鼓励: 'encouraging_data', 跑伴: 'encouraging_data', encouraging_data: 'encouraging_data',
    简短: 'concise_direct', 直接: 'concise_direct', concise_direct: 'concise_direct',
    导师: 'analytical_mentor', 分析: 'analytical_mentor', analytical_mentor: 'analytical_mentor',
    严格: 'strict_coach', strict_coach: 'strict_coach',
  },
  restGate: {
    排酸: 'active_recovery_first', 慢跑: 'active_recovery_first', active_recovery_first: 'active_recovery_first',
    休息: 'conservative_rest', 躺平: 'conservative_rest', conservative_rest: 'conservative_rest',
  },
  outputForm: {
    报告: 'txt_report', txt: 'txt_report', txt_report: 'txt_report',
    对话: 'chat_qna', 问答: 'chat_qna', chat_qna: 'chat_qna',
    周报: 'weekly_report', 复盘: 'weekly_report', weekly_report: 'weekly_report',
    课表: 'plan_table', 计划: 'plan_table', 计划表: 'plan_table', plan_table: 'plan_table',
  },
};

function coerceChoice(key, value) {
  const allowed = ALLOWED[key];
  if (!allowed) return { ok: true, value };
  const alias = ALIASES[key] || {};
  const mapOne = (v) => {
    if (v == null) return { ok: true, value: null };
    const s = String(v).trim().toLowerCase();
    if (allowed.includes(s)) return { ok: true, value: s };
    if (alias[s]) return { ok: true, value: alias[s] };
    const hit = Object.keys(alias).find((k) => s.includes(k.toLowerCase()));
    if (hit) return { ok: true, value: alias[hit] };
    return { ok: false, reason: `「${v}」不在可选值里` };
  };

  if (Array.isArray(value)) {
    const out = [];
    for (const v of value) {
      const r = mapOne(v);
      if (!r.ok) return r;
      if (r.value != null && !out.includes(r.value)) out.push(r.value);
    }
    return { ok: true, value: out };
  }
  return mapOne(value);
}

// ---------------------------------------------------------------- 设备侧可推得的数据

function readCacheLite() {
  const c = readJson(CACHE_FILE, null);
  return c && typeof c === 'object' ? c : null;
}

function buildSnapshot(cache) {
  if (!cache) return null;
  const d = cache.dashboard || {};
  const a = cache.analysis || {};
  const months = cache.months || [];
  const acts = cache.activities || [];

  const bySport = new Map();
  for (const act of acts) {
    const cur = bySport.get(act.sportCode) || { code: act.sportCode, name: act.sportName, count: 0, distanceKm: 0 };
    cur.count += 1;
    cur.distanceKm = +(cur.distanceKm + (act.distanceKm || 0)).toFixed(2);
    bySport.set(act.sportCode, cur);
  }

  return {
    syncedAt: cache.syncedAt || null,
    activityCount: acts.length,
    monthsCovered: months.length,
    metrics: {
      restingHR: d.restingHR ?? null,
      restingHRRange: d.restingHRRange ?? null,
      sleepHRV: d.sleepHRV ?? null,
      weightKg: d.weightKg ?? null,
      vo2maxRange: a.vo2maxRange ?? null,
      runningAbility: a.runningAbility ?? null,
      runningGrade: a.runningGrade ?? null,
      lactateThreshold: a.lactateThreshold ?? null,
      trainingLoad4w: a.trainingLoad4w ?? null,
    },
    sleep4w: a.sleep4w ?? null,
    recentMonths: months
      .slice()
      .sort((x, y) => (x.month < y.month ? 1 : -1))
      .slice(0, 3)
      .map((m) => ({
        month: m.month,
        count: (m.stats && m.stats.count) ?? null,
        distanceKm: (m.stats && m.stats.distanceKm) ?? null,
        durationSec: (m.stats && m.stats.durationSec) ?? null,
        paceSec: (m.stats && m.stats.paceSec) ?? null,
      })),
    sports: Array.from(bySport.values()).sort((x, y) => y.distanceKm - x.distanceKm).slice(0, 6),
  };
}

/** 从缓存推出、不必问人的量 */
function deriveBaseline(snapshot) {
  if (!snapshot) {
    return {
      weeklyKmRecent: null,
      monthsUsed: [],
      restingHR: null,
      sleepHRV: null,
      weightKg: null,
      note: '尚未同步过数据，跑量与恢复基线暂时推算不出来',
    };
  }
  const km = snapshot.recentMonths.map((m) => m.distanceKm).filter((x) => typeof x === 'number');
  const totalKm = km.reduce((s, x) => s + x, 0);
  const weeksSpan = snapshot.recentMonths.length * 4.33;
  return {
    weeklyKmRecent: km.length && weeksSpan ? +(totalKm / weeksSpan).toFixed(1) : null,
    monthsUsed: snapshot.recentMonths.map((m) => m.month),
    restingHR: snapshot.metrics.restingHR,
    sleepHRV: snapshot.metrics.sleepHRV,
    weightKg: snapshot.metrics.weightKg,
    note: '周跑量按最近 3 个自然月总距离除以周数估算，只作量级参考，不能当精确 ACWR 分母',
  };
}

// ---------------------------------------------------------------- 状态读写与视图

function freshState() {
  return {
    schema: STATE_SCHEMA,
    createdAt: iso(),
    updatedAt: iso(),
    status: 'in_progress',
    answers: {},
    unknown: [],
    notes: '',
  };
}

function loadState() {
  const s = readJson(PENDING_FILE, null);
  if (!s || s.schema !== STATE_SCHEMA) return freshState();
  if (!s.answers || typeof s.answers !== 'object') s.answers = {};
  if (!Array.isArray(s.unknown)) s.unknown = [];
  return s;
}

function saveState(state) {
  state.updatedAt = iso();
  writeJson(PENDING_FILE, state);
}

function questionAnswered(state, q) {
  const keys = q.anyOf || q.keys || [q.key];
  return q.anyOf ? keys.some((k) => hasAnswer(state, k)) : keys.every((k) => hasAnswer(state, k));
}

function batchProgress(state) {
  return BATCHES.map((b) => {
    const qs = b.questions.map((q) => ({
      key: q.key,
      q: q.q,
      answered: questionAnswered(state, q),
    }));
    return {
      id: b.id,
      title: b.title,
      intro: b.intro,
      totalQuestions: qs.length,
      answeredQuestions: qs.filter((x) => x.answered).length,
      done: qs.every((x) => x.answered),
      unansweredQuestionKeys: qs.filter((x) => !x.answered).map((x) => x.key),
    };
  });
}

function missingRequired(state) {
  const miss = REQUIRED.filter((r) => !hasAnswer(state, r.key));
  return miss.map((r) => {
    const b = BATCHES.find((bb) => bb.questions.some((q) => (q.keys || [q.key]).includes(r.key)));
    const q = b && b.questions.find((qq) => (qq.keys || [qq.key]).includes(r.key));
    return { key: r.key, label: r.label, batch: b ? b.id : null, question: q ? q.q : null };
  });
}

function buildView(state) {
  const snapshot = buildSnapshot(readCacheLite());
  const progress = batchProgress(state);
  const next = progress.find((b) => !b.done) || null;
  const missing = missingRequired(state);
  const warnings = [];

  if (!snapshot) {
    warnings.push('本地还没有华为缓存：设备侧指标（体重、静息心率、HRV、跑力）暂时为空，建档后需要先跑一次同步。');
  }
  if (state.answers.rhrBasis === 'both') {
    warnings.push('跑者两种静息口径都在用：后续曲线必须分开画，不得混比。');
  }
  if (state.answers.hrMaxSource === 'estimated' || state.answers.hrMaxSource === 'unknown') {
    warnings.push('最大心率非实测：所有心率区间只能标为「估算」，质量课强度需保守一档。');
  }
  if (state.answers.hrMaxSource === 'measured' && typeof state.answers.hrMax !== 'number') {
    warnings.push('标为实测却没给 bpm：心率区间仍算不出来，需补一个具体数值。');
  }
  if (snapshot && snapshot.syncedAt) {
    const ageMs = Date.now() - Date.parse(snapshot.syncedAt);
    if (Number.isFinite(ageMs) && ageMs > 7 * 86400000) {
      warnings.push(`缓存最后一次同步在 ${Math.floor(ageMs / 86400000)} 天前，建档用到的是旧数据。`);
    }
  }

  return {
    status: state.status,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    answeredCount: Object.keys(state.answers).filter((k) => hasAnswer(state, k)).length,
    unknown: state.unknown,
    notes: state.notes,
    batchProgress: progress,
    allBatchesDone: progress.every((b) => b.done),
    missingRequired: missing,
    readyToFinalize: missing.length === 0,
    nextBatchId: next ? next.id : null,
    warnings,
    deviceSnapshot: snapshot,
    derived: deriveBaseline(snapshot),
    files: { pending: PENDING_FILE, profile: PROFILE_FILE, exists: fs.existsSync(PROFILE_FILE) },
  };
}

// ---------------------------------------------------------------- 对外动作

/** 返回当前必答批次的问题清单（AI 照着一批一批问，别一次全抛） */
function getState(opts) {
  if (opts && opts.reset) {
    const s = freshState();
    saveState(s);
    return { reset: true, view: buildView(s) };
  }
  const s = loadState();
  return { view: buildView(s) };
}

/** 暂存一批回答；只写入本次给出的字段，未给的不动 */
function saveAnswers(patch) {
  const body = patch && typeof patch === 'object' ? patch : {};
  const state = loadState();
  const staged = JSON.parse(JSON.stringify(state.answers || {}));
  const errors = [];
  const written = [];

  for (const [k, v] of Object.entries(body)) {
    if (k === 'notes') continue;
    if (v === undefined) continue;
    if (!KEY_WHITELIST.has(k)) {
      errors.push({ field: k, reason: '未知字段名，不在问卷字段表里' });
      continue;
    }

    let value = normalizeValue(v);
    if (value !== null && NUMERIC[k]) {
      const r = coerceNumber(k, value);
      if (!r.ok) {
        errors.push({ field: k, reason: r.reason });
        continue;
      }
      value = r.value;
    }
    if (value !== null && ALLOWED[k]) {
      const r = coerceChoice(k, value);
      if (!r.ok) {
        errors.push({ field: k, reason: `${r.reason}；可选：${ALLOWED[k].join(' / ')}` });
        continue;
      }
      value = r.value;
    }

    staged[k] = value;
    written.push(k);
  }

  // 一处填错整批不落盘，避免半截状态让 AI 反复问同一题
  if (errors.length) {
    return { ok: false, written: [], errors, message: '有字段无法识别，整批未写入，请修正后重传', view: buildView(state) };
  }

  state.answers = staged;
  state.unknown = Object.keys(staged).filter((k) => staged[k] === null);
  const notes = normalizeValue(body.notes);
  if (notes !== undefined) state.notes = notes === null ? '' : String(notes);

  saveState(state);
  return { ok: true, written, unknownAnswerKeys: state.unknown, view: buildView(state) };
}

function minutesToLabel(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.round(sec % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function buildCoachCommand(profile, derived) {
  const parts = ['python -W ignore _coach/tools/coach_tools.py setup-profile', '--athlete "<填你的称呼>"'];
  const id = profile.identity || {};
  if (id.sex) parts.push(`--sex ${id.sex}`);
  if (id.age != null) parts.push(`--age ${id.age}`);
  if (derived.weightKg != null) parts.push(`--weight ${derived.weightKg}`);
  const base = profile.baseline || {};
  if (base.hrMax != null) parts.push(`--hr-max ${base.hrMax}`);
  if (derived.restingHR != null) parts.push(`--hr-rest ${derived.restingHR}`);
  if (derived.weeklyKmRecent != null) parts.push(`--weekly-km ${derived.weeklyKmRecent}`);

  const pb = base.pb || {};
  if (pb.fiveK_s != null) parts.push(`--pb-5k-s ${pb.fiveK_s}`);
  if (pb.tenK_s != null) parts.push(`--pb-10k-s ${pb.tenK_s}`);
  if (pb.half_s != null) parts.push(`--pb-hm-s ${pb.half_s}`);
  if (pb.full_s != null) parts.push(`--pb-marathon-s ${pb.full_s}`);

  const g = profile.goal || {};
  if (g.race && ['5k', '10k', 'half_marathon', 'marathon'].includes(g.race)) {
    parts.push(`--goal-race ${g.race}`);
  }
  if (g.date) parts.push(`--goal-date ${g.date}`);
  if (g.targetTime_s != null) parts.push(`--goal-time-s ${g.targetTime_s}`);

  const p = profile.preferences || {};
  parts.push('--data-source huawei_xiaomi_app');
  if (p.methodology) parts.push(`--methodology ${p.methodology}`);
  if (p.aggression) parts.push(`--aggression ${p.aggression}`);
  if (p.tone) parts.push(`--tone ${p.tone}`);

  return parts.join(' ');
}

/**
 * 必答项齐了才落盘：写 data/athlete-profile.json，并把 pending 置为 complete。
 * 返回 profile 本体、待办清单与接下来该做的动作。
 */
function finalize() {
  const state = loadState();
  const missing = missingRequired(state);

  if (missing.length) {
    return {
      ok: false,
      reason: 'required_unanswered',
      missing,
      nextBatchId: (batchProgress(state).find((b) => !b.done) || {}).id || null,
      message: `还差 ${missing.length} 个必答项（${missing.map((m) => m.label).join('、')}），先问完再建档。`,
      view: buildView(state),
    };
  }

  const snapshot = buildSnapshot(readCacheLite());
  const derived = deriveBaseline(snapshot);
  const a = state.answers;

  const profile = {
    schema: PROFILE_SCHEMA,
    createdAt: iso(),
    generatedBy: 'huawei-health-mcp/onboarding',
    identity: {
      age: typeof a.age === 'number' ? a.age : null,
      sex: a.sex ?? null,
      device: a.device ?? null,
      wearAtNight: a.wearAtNight ?? null,
    },
    baseline: {
      hrMax: typeof a.hrMax === 'number' ? a.hrMax : null,
      hrMaxSource: a.hrMaxSource ?? null,
      rhrBasis: a.rhrBasis ?? null,
      pb: a.pb ?? null,
      pbRaw: a.pbRaw ?? null,
      fromDevice: snapshot
        ? {
            restingHR: snapshot.metrics.restingHR,
            restingHRRange: snapshot.metrics.restingHRRange,
            sleepHRV: snapshot.metrics.sleepHRV,
            weightKg: snapshot.metrics.weightKg,
            vo2maxRange: snapshot.metrics.vo2maxRange,
            runningAbility: snapshot.metrics.runningAbility,
            lactateThreshold: snapshot.metrics.lactateThreshold,
            trainingLoad4w: snapshot.metrics.trainingLoad4w,
            sleep4w: snapshot.sleep4w,
          }
        : null,
    },
    constraints: {
      injury: a.injury ?? null,
      daysPerWeek: typeof a.daysPerWeek === 'number' ? a.daysPerWeek : null,
      maxSessionMin: typeof a.maxSessionMin === 'number' ? a.maxSessionMin : null,
    },
    goal: {
      race: a.goalPrimary ?? null,
      date: a.raceDate ?? null,
      targetTime_s: typeof a.timeTarget === 'number' ? a.timeTarget : null,
      targetTimeText: typeof a.timeTarget === 'number' ? minutesToLabel(a.timeTarget) : null,
    },
    preferences: {
      methodology: a.methodology ?? null,
      tone: a.tone ?? null,
      restGate: a.restGate ?? null,
      aggression: a.aggression ?? null,
      outputForm: a.outputForm ?? null,
    },
    derived: {
      weeklyKmRecent: derived.weeklyKmRecent,
      monthsUsed: derived.monthsUsed,
      note: derived.note,
    },
    unknown: state.unknown.slice(),
    notes: state.notes || '',
    source: {
      cacheSyncedAt: snapshot ? snapshot.syncedAt : null,
      activityCount: snapshot ? snapshot.activityCount : 0,
      monthsCovered: snapshot ? snapshot.monthsCovered : 0,
    },
  };

  writeJson(PROFILE_FILE, profile);
  state.status = 'complete';
  saveState(state);

  const nextSteps = [
    snapshot
      ? '缓存已有数据，直接进基线评估：先看 hw_metrics，再按最近 3 个月把周跑量、平均配速区间摊开。'
      : '缓存为空，先调 hw_sync 抓一次（会让跑者登录一次），再回来做基线评估。',
    '用 hw_monthly_summary 核对近 3 个月跑量走势，与刚才自述的每周天数、伤病情况对照，找出第一处矛盾点。',
    '把「周跑量上限、质量课上限、恢复门禁阈值」三条写进第一周草案，明确哪些数字是实测、哪些是估算。',
    '需要接入 PARI 教练侧时，用返回的 coachCommand 录入 baseline，并注意数据源为 huawei_xiaomi_app。',
    '提醒跑者：本适配器只给汇总，没有逐秒采样与 GPS 轨迹，要进 ingest 管线仍需从华为 App 导出 FIT/TCX。',
  ];

  return {
    ok: true,
    profileFile: PROFILE_FILE,
    profile,
    coachCommand: buildCoachCommand(profile, derived),
    nextSteps,
    warnings: buildView(state).warnings,
  };
}

function getProfile() {
  return readJson(PROFILE_FILE, null);
}

module.exports = {
  BATCHES,
  REQUIRED,
  PENDING_FILE,
  PROFILE_FILE,
  buildView,
  buildSnapshot,
  deriveBaseline,
  finalize,
  getProfile,
  getState,
  loadState,
  saveAnswers,
};
