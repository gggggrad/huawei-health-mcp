const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./config');
const { SPORT_TYPES } = require('./sport-map');

function fmtDur(sec) {
  if (sec == null) return '--';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.round(sec % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function fmtPace(sec) {
  if (!sec) return '--';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}'${String(s).padStart(2, '0')}"`;
}

function buildReport(cache) {
  const L = [];
  const push = (s = '') => L.push(s);

  push('======================================================================');
  push('华为运动健康 数据导出（MCP 自动生成）');
  push('======================================================================');
  push('');
  push(`生成时间：${new Date().toLocaleString('zh-CN')}`);
  push(`最近同步：${cache.syncedAt || '未同步'}`);
  push('数据来源：https://health.cloud.huawei.com/TrainingCamp（登录用户本人账号）');
  push('说明：夜间睡眠与零星小睡分列，不合并；运动类型按编码归一化。');
  push('');

  const d = cache.dashboard || {};
  const a = cache.analysis || {};

  push('----------------------------------------------------------------------');
  push('一、身体与能力指标（最新一次同步）');
  push('----------------------------------------------------------------------');
  if (d.restingHR != null) push(`静息心率：${d.restingHR} 次/分钟${d.restingHRRange ? `（个人范围 ${d.restingHRRange}）` : ''}`);
  if (d.sleepHRV != null) push(`睡眠 HRV：${d.sleepHRV} 毫秒`);
  if (d.weightKg != null) push(`体重：${d.weightKg} 公斤`);
  if (a.vo2maxRange) push(`最大摄氧量：${a.vo2maxRange} 毫升/公斤/分钟`);
  if (a.runningAbility != null) push(`跑力指数：${a.runningAbility}${a.runningGrade ? `（${a.runningGrade}）` : ''}`);
  if (a.lactateThreshold) push(`乳酸阈：${a.lactateThreshold.hr ?? '--'} 次/分钟，配速 ${a.lactateThreshold.pace ?? '--'}`);
  if (a.trainingLoad4w != null) push(`训练负荷（近 4 周）：${a.trainingLoad4w}`);
  if (a.loadTrend7d != null) push(`负荷趋势（近 7 天）：${a.loadTrend7d}${a.loadRecommend ? `（建议 ${a.loadRecommend}）` : ''}`);
  if (a.trainingIndex) push(`训练指数：今日 ${a.trainingIndex.today ?? '--'}，体能 ${a.trainingIndex.fitness ?? '--'}，疲劳 ${a.trainingIndex.fatigue ?? '--'}`);
  if (a.sleep4w) push(`近 4 周睡眠：日均得分 ${a.sleep4w.avgScore ?? '--'}，平均夜间睡眠 ${a.sleep4w.avgNightMin != null ? fmtDur(a.sleep4w.avgNightMin * 60) : '--'}（不含零星小睡）`);
  push('');

  if (d.sleep) {
    push('最近一次睡眠（夜间与零星小睡分开记录）');
    push(`  夜间睡眠：${d.sleep.nightMin != null ? `${Math.floor(d.sleep.nightMin / 60)} 小时 ${d.sleep.nightMin % 60} 分钟` : '--'}`);
    push(`  零星小睡：${d.sleep.napMin != null ? `${d.sleep.napMin} 分钟` : '接口未提供（不按 0 处理）'}`);
    push(`  睡眠得分：${d.sleep.score ?? '--'}${d.sleep.bedTime ? `；入睡 ${d.sleep.bedTime}，醒来 ${d.sleep.wakeTime || '--'}` : ''}`);
    push('');
  }

  push('----------------------------------------------------------------------');
  push('二、按月汇总');
  push('----------------------------------------------------------------------');
  push('年月      次数  总距离(km)  总时间      平均配速  平均心率  平均步频  平均步幅  总负荷');
  for (const m of cache.months || []) {
    const s = m.stats || {};
    push(
      `${m.month}  ${String(s.count ?? '-').padStart(3)}  ${String(s.distanceKm ?? '-').padStart(9)}  ${String(s.durationSec ?? '--').padStart(10)}  ${String(fmtPace(s.paceSec)).padStart(8)}  ${String(s.avgHR ?? '--').padStart(8)}  ${String(s.cadence ?? '--').padStart(8)}  ${String(s.stride ?? '--').padStart(8)}  ${String(s.load ?? '--').padStart(6)}`
    );
  }
  push('');

  push('----------------------------------------------------------------------');
  push('三、睡眠记录（夜间睡眠与零星小睡分列，不合并）');
  push('----------------------------------------------------------------------');
  push('日期        夜间睡眠   零星小睡   睡眠得分   深睡      REM');
  const sleepRows = (cache.sleep || []).slice(0, 60);
  if (!sleepRows.length) push('（无睡眠数据）');
  const hm = (min) => (min == null ? '--' : `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}m`);
  const napTxt = (s) => (s.napMin == null ? '接口未提供' : `${s.napMin} 分钟`);
  for (const s of sleepRows) {
    push(
      `${s.date}  ${hm(s.nightMin).padStart(8)}  ${napTxt(s).padStart(9)}  ${String(s.score ?? '--').padStart(9)}  ${hm(s.deepMin).padStart(6)}  ${hm(s.remMin).padStart(6)}`
    );
  }
  push('');
  push('注：夜间睡眠与零星小睡是两条独立记录。华为训练营接口只返回夜间睡眠时长，');
  push('    零星小睡未返回时记为「接口未提供」，不做 0 处理，也不会与夜间睡眠相加。');
  push('');

  push('----------------------------------------------------------------------');
  push('四、按运动类型统计');
  push('----------------------------------------------------------------------');
  const bySport = new Map();
  for (const act of cache.activities || []) {
    const k = act.sportCode;
    const cur = bySport.get(k) || { name: act.sportName, code: k, count: 0, km: 0, sec: 0 };
    cur.count += 1;
    cur.km += act.distanceKm || 0;
    cur.sec += act.durationSec || 0;
    bySport.set(k, cur);
  }
  const ordered = SPORT_TYPES.map((t) => bySport.get(t.code)).filter(Boolean);
  if (ordered.length === 0) push('（无记录）');
  for (const s of ordered) {
    push(`${s.name.padEnd(8, '　')} ${String(s.count).padStart(3)} 次   ${s.km.toFixed(2)} 公里   ${fmtDur(s.sec)}`);
  }
  push('');

  push('----------------------------------------------------------------------');
  push('五、运动记录明细');
  push('----------------------------------------------------------------------');
  push('格式：日期 | 类型 | 距离 | 时长 | 平均配速 | 训练负荷');
  const byMonth = new Map();
  for (const act of cache.activities || []) {
    const mk = act.date.slice(0, 7);
    if (!byMonth.has(mk)) byMonth.set(mk, []);
    byMonth.get(mk).push(act);
  }
  for (const mk of Array.from(byMonth.keys()).sort().reverse()) {
    const list = byMonth.get(mk).sort((x, y) => (x.date < y.date ? 1 : -1));
    push('');
    push(`【${mk}】共 ${list.length} 次`);
    for (const act of list) {
      push(
        `${act.date} | ${act.sportName} | ${String(act.distanceKm ?? '--').padStart(6)} 公里 | ${fmtDur(act.durationSec)} | ${fmtPace(act.paceSec)} | ${act.load ?? '--'}`
      );
    }
  }
  push('');
  push('======================================================================');
  push(`合计：${(cache.activities || []).length} 条记录，覆盖 ${(cache.months || []).length} 个月`);
  push('======================================================================');

  return L.join('\r\n');
}

function exportReport(cache, outPath) {
  const target = outPath || path.join(DATA_DIR, `华为运动健康数据_${new Date().toISOString().slice(0, 10)}.txt`);
  fs.writeFileSync(target, buildReport(cache), 'utf8');
  return target;
}

module.exports = { buildReport, exportReport };
