// 运动类型归一化：网页端中文名 / 华为原始枚举 -> 统一编码
// 目的：把「操场跑步 / 户外跑步 / 室内跑步 / 户外骑行 / 室内骑行 / 力量训练 / 登山 /
//        泳池游泳 / 开放水域游泳」等区分开，避免混成一类。

const SPORT_TYPES = [
  { code: 'outdoor_run',     name: '户外跑步',     aliases: ['户外跑步', '室外跑步', '路跑', '公园跑步', 'outdoor running', 'outdoorrun', 'running'] },
  { code: 'track_run',       name: '操场跑步',     aliases: ['操场跑步', '田径场跑步', '场地跑步', 'track running', 'trackrun'] },
  { code: 'indoor_run',      name: '室内跑步',     aliases: ['室内跑步', '跑步机', '室内跑', 'treadmill', 'indoor running', 'indoorrun'] },
  { code: 'outdoor_ride',    name: '户外骑行',     aliases: ['户外骑行', '骑行', '公路骑行', '山地骑行', '室外骑行', 'outdoor cycling', 'cycling', 'biking'] },
  { code: 'indoor_ride',     name: '室内骑行',     aliases: ['室内骑行', '动感单车', '骑行台', '室内单车', 'indoor cycling', 'spin'] },
  { code: 'strength',        name: '力量训练',     aliases: ['力量训练', '器械训练', '自由训练', 'strength', 'strength training', 'weight training'] },
  { code: 'hiking',          name: '登山',         aliases: ['登山', '爬山', '徒步', '远足', 'hiking', 'mountaineering', 'trekking'] },
  { code: 'pool_swim',       name: '泳池游泳',     aliases: ['泳池游泳', '室内游泳', '泳池', 'pool swimming', 'poolswim'] },
  { code: 'open_water_swim', name: '开放水域游泳', aliases: ['开放水域游泳', '公开水域游泳', '开放水域', '户外游泳', 'open water swimming', 'openwaterswim'] },
  { code: 'walk',            name: '步行',         aliases: ['步行', '走路', '健走', 'walking'] },
  { code: 'other',           name: '其他运动',     aliases: [] },
];

const ALIAS_INDEX = (() => {
  const map = new Map();
  for (const t of SPORT_TYPES) {
    map.set(t.name, t);
    for (const a of t.aliases) map.set(a.toLowerCase().replace(/\s+/g, ''), t);
  }
  return map;
})();

// 华为 HealthKit 活动类型常量（官方文档已确认的取值）
// 56=running 户外跑步, 57=running.machine 跑步机/室内跑步, 130=越野跑, 161=马拉松,
// 13=cycling 骑行, 30=hiking 徒步/登山, 45=步行, 127=室内步行, 128=室内跑步
const HUAWEI_CODE = {
  0: 'other',
  1: 'other',
  3: 'other',
  5: 'other',
  7: 'other',
  8: 'other',
  9: 'other',
  11: 'other',
  13: 'outdoor_ride',
  30: 'hiking',
  45: 'walk',
  56: 'outdoor_run',
  57: 'indoor_run',
  58: 'other',
  111: 'other',
  127: 'walk',
  128: 'indoor_run',
  130: 'outdoor_run',
  161: 'outdoor_run',
};

function typeByCode(code) {
  return SPORT_TYPES.find((t) => t.code === code) || SPORT_TYPES[SPORT_TYPES.length - 1];
}

function normalizeSport(raw, ctx = {}) {
  // 数字 = 华为活动类型码
  if (typeof raw === 'number' || /^\d+$/.test(String(raw).trim())) {
    const code = Number(raw);
    const mapped = HUAWEI_CODE[code];
    if (mapped) return { code: mapped, name: typeByCode(mapped).name, raw: String(code) };
    // 未知编码：按数据特征兜底
    const { distanceKm = 0, durationSec = 0, speedAvg = 0, hasPosture = false } = ctx;
    if (speedAvg && speedAvg > 18) return { code: 'outdoor_ride', name: '户外骑行', raw: String(code) };
    if (durationSec > 5400 && distanceKm > 8) return { code: 'hiking', name: '登山', raw: String(code) };
    if (hasPosture || (distanceKm > 0 && durationSec > 0)) return { code: 'outdoor_run', name: '户外跑步', raw: String(code) };
    return { code: 'other', name: `其他运动(${code})`, raw: String(code) };
  }

  const s = String(raw || '').trim();
  if (!s) return { code: 'other', name: '其他运动', raw: s };
  const direct = ALIAS_INDEX.get(s) || ALIAS_INDEX.get(s.toLowerCase().replace(/\s+/g, ''));
  if (direct) return { code: direct.code, name: direct.name, raw: s };

  // 模糊兜底：按关键词判断，顺序重要（先判断"室内/操场/开放水域"等限定词）
  const has = (k) => s.includes(k);
  if (has('开放水域') || has('公开水域')) return { code: 'open_water_swim', name: '开放水域游泳', raw: s };
  if (has('泳池') || (has('游泳') && has('室内'))) return { code: 'pool_swim', name: '泳池游泳', raw: s };
  if (has('游泳')) return { code: 'open_water_swim', name: '开放水域游泳', raw: s };
  if (has('操场') || has('田径场')) return { code: 'track_run', name: '操场跑步', raw: s };
  if (has('室内') && has('跑')) return { code: 'indoor_run', name: '室内跑步', raw: s };
  if (has('跑步机')) return { code: 'indoor_run', name: '室内跑步', raw: s };
  if (has('室内') && (has('骑') || has('单车'))) return { code: 'indoor_ride', name: '室内骑行', raw: s };
  if (has('骑') || has('单车')) return { code: 'outdoor_ride', name: '户外骑行', raw: s };
  if (has('力量') || has('器械')) return { code: 'strength', name: '力量训练', raw: s };
  if (has('登山') || has('爬山') || has('徒步')) return { code: 'hiking', name: '登山', raw: s };
  if (has('跑')) return { code: 'outdoor_run', name: '户外跑步', raw: s };
  if (has('走')) return { code: 'walk', name: '步行', raw: s };
  return { code: 'other', name: '其他运动', raw: s };
}

module.exports = { SPORT_TYPES, HUAWEI_CODE, normalizeSport };
