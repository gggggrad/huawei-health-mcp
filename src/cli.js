#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { exportReport } = require('./report');
const { normalizeSport } = require('./sport-map');
const { CACHE_FILE, DATA_DIR } = require('./config');

// 惰性加载：config/report/sport-map 不依赖 node_modules，
// 这样 npm install 之前也能跑 onboard 建档
function hw() {
  return require('./huawei');
}

const LOCK_FILE = path.join(DATA_DIR, 'run.lock');

// 防止同时开两份程序抢同一个浏览器窗口
function acquireLock() {
  try {
    const pid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8'), 10);
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        console.error(`[跳过] 已经有一个抓取程序在运行（PID ${pid}）。请等它跑完；若确认已卡住，删除 data\\run.lock 再试。`);
        process.exit(2);
      } catch (_) {
        /* 进程已不存在，继续 */
      }
    }
  } catch (_) {
    /* 没有锁文件 */
  }
  fs.writeFileSync(LOCK_FILE, String(process.pid), 'utf8');
  const release = () => {
    try {
      if (String(fs.readFileSync(LOCK_FILE, 'utf8')).trim() === String(process.pid)) fs.unlinkSync(LOCK_FILE);
    } catch (_) {
      /* ignore */
    }
  };
  process.on('exit', release);
  process.on('SIGINT', () => process.exit(130));
  process.on('SIGTERM', () => process.exit(143));
}

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function fmtDur(sec) {
  if (sec == null) return '--';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.round(sec % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// ---------------------------------------------------------------- 交互式建档（onboard）

/** 「19:30」→ 秒；mode=mmss 按分:秒，mode=hms 按时:分(:秒) */
function toSeconds(text, mode) {
  const t = String(text).replace(/：/g, ':').trim();
  if (!t) return null;
  const seg = t.split(':').map((x) => Number(x.trim()));
  if (seg.some((x) => !Number.isFinite(x))) return null;
  if (mode === 'mmss') return seg.length === 1 ? seg[0] * 60 : seg[0] * 60 + seg[1];
  if (seg.length === 1) return seg[0] * 3600;
  if (seg.length === 2) return seg[0] * 3600 + seg[1] * 60;
  return seg[0] * 3600 + seg[1] * 60 + seg[2];
}

function pickOption(input, options) {
  const n = Number(input);
  const list = options || [];
  if (input && Number.isInteger(n) && n >= 1 && n <= list.length) return list[n - 1].id;
  return input;
}

function pickMulti(input, options) {
  return String(input)
    .split(/[,，、;；\s]+/)
    .filter(Boolean)
    .map((p) => pickOption(p, options));
}

function printOnboardHeader(view) {
  console.log('='.repeat(62));
  console.log(' 华为运动健康 · 首次接入建档');
  console.log('='.repeat(62));
  const done = view.batchProgress.reduce((s, b) => s + b.answeredQuestions, 0);
  const total = view.batchProgress.reduce((s, b) => s + b.totalQuestions, 0);
  console.log(`进度：${done}/${total} 题${view.status === 'complete' ? '（已建档）' : ''}`);
  const snap = view.deviceSnapshot;
  if (snap) {
    const m = snap.metrics || {};
    const bits = [];
    if (m.weightKg != null) bits.push(`体重 ${m.weightKg}kg`);
    if (m.restingHR != null) bits.push(`静息心率 ${m.restingHR}`);
    if (m.sleepHRV != null) bits.push(`HRV ${m.sleepHRV}ms`);
    if (m.vo2maxRange) bits.push(`摄氧量 ${m.vo2maxRange}`);
    if (m.runningAbility != null) bits.push(`跑力 ${m.runningAbility}`);
    console.log(`设备侧（同步于 ${snap.syncedAt || '未同步'}，${snap.activityCount} 条记录）`);
    if (bits.length) console.log('  ' + bits.join(' · ') + ' —— 这些不再问，只做核对');
  } else {
    console.log('设备侧：本地还没有缓存，建档后再跑一次 sync 补数据');
  }
  if (view.derived && view.derived.weeklyKmRecent != null) {
    console.log(`近三月周跑量约 ${view.derived.weeklyKmRecent} km（估算）`);
  }
  if (view.warnings.length) {
    console.log('注意：');
    view.warnings.forEach((w) => console.log('  · ' + w));
  }
  console.log('');
}

function printProfile(profile) {
  const id = profile.identity || {};
  const b = profile.baseline || {};
  const c = profile.constraints || {};
  const g = profile.goal || {};
  const p = profile.preferences || {};
  const lines = [
    `身份：${id.age ?? '--'} 岁 · ${id.sex ?? '--'} · ${id.device || '设备未填'} · 夜间佩戴 ${id.wearAtNight ?? '--'}`,
    `最大心率：${b.hrMax ?? '未给'}（${b.hrMaxSource ?? '--'}） · 恢复口径 ${b.rhrBasis ?? '--'}`,
    `伤病：${Array.isArray(c.injury) && c.injury.length && !c.injury.includes('none') ? c.injury.join('/') : '无记录'} · 每周 ${c.daysPerWeek ?? '--'} 天 · 单次上限 ${c.maxSessionMin ?? '--'} 分钟`,
    `目标：${g.race ?? '--'}${g.date ? ' @ ' + g.date : ''}${g.targetTimeText ? ' → ' + g.targetTimeText : ''}`,
    `偏好：${p.methodology ?? '--'} · 语气 ${p.tone ?? '--'} · 恢复门禁 ${p.restGate ?? '--'} · 节奏 ${p.aggression ?? '--'}`,
    `产出：${Array.isArray(p.outputForm) && p.outputForm.length ? p.outputForm.join('/') : '--'}`,
  ];
  lines.forEach((l) => console.log('  ' + l));
  if (profile.unknown && profile.unknown.length) console.log('  未知项：' + profile.unknown.join('、'));
}

async function askQuestion(q, ask) {
  const options = q.options || [];
  const showOptions = () => {
    console.log(`  ${q.q}`);
    if (q.hint) console.log(`  （${q.hint}）`);
    options.forEach((o, i) => console.log(`    ${i + 1}) ${o.label}`));
  };

  switch (q.key) {
    case 'age': {
      const a = await ask('  年龄：');
      return a ? { age: a } : null;
    }
    case 'sex': {
      showOptions();
      const a = await ask('  选 1-2（或直接说「男/女」）：');
      return a ? { sex: pickOption(a, options) } : null;
    }
    case 'device': {
      const a = await ask('  设备型号：');
      return a ? { device: a } : null;
    }
    case 'wearAtNight': {
      showOptions();
      const a = await ask('  选 1-3：');
      return a ? { wearAtNight: pickOption(a, options) } : null;
    }
    case 'hrMax': {
      showOptions();
      const a = await ask('  选 1-4：');
      if (!a) return null;
      const src = pickOption(a, options);
      if (src === 'measured' || src === 'lab_test') {
        const bpm = await ask('  具体 bpm（想不起就回车，之后补）：');
        return { hrMaxSource: src, hrMax: bpm || null };
      }
      return { hrMaxSource: src };
    }
    case 'rhrBasis': {
      showOptions();
      const a = await ask('  选 1-4：');
      return a ? { rhrBasis: pickOption(a, options) } : null;
    }
    case 'pb': {
      console.log('  ' + q.q);
      console.log('  （没跑过的直接回车跳过）');
      const rows = [
        ['5K', 'fiveK_s', 'mmss', 'mm:ss'],
        ['10K', 'tenK_s', 'mmss', 'mm:ss'],
        ['半马', 'half_s', 'hms', 'h:mm:ss'],
        ['全马', 'full_s', 'hms', 'h:mm:ss'],
      ];
      const pb = {};
      const raw = [];
      for (const [label, key, mode, fmt] of rows) {
        const t = await ask(`  ${label} 最好成绩（${fmt}）：`);
        if (t === null) return null;
        if (!t) continue;
        const s = toSeconds(t, mode);
        if (s == null) {
          console.log('  格式没读懂，这项跳过');
          continue;
        }
        pb[key] = s;
        raw.push(`${label} ${t}`);
      }
      return { pb: Object.keys(pb).length ? pb : null, pbRaw: raw.length ? raw.join('，') : null };
    }
    case 'injury': {
      showOptions();
      const a = await ask('  选编号（多个用逗号隔开），或直接描述：');
      if (!a) return null;
      return { injury: pickMulti(a, options) };
    }
    case 'goalPrimary': {
      showOptions();
      const a = await ask('  选 1-5：');
      if (!a) return null;
      const race = pickOption(a, options);
      const date = await ask('  目标日期（YYYY-MM-DD，未定回车）：');
      const tt = await ask('  目标成绩（如 2:59:00，未定回车）：');
      return { goalPrimary: race, raceDate: date || null, timeTarget: tt ? toSeconds(tt, 'hms') : null };
    }
    case 'daysPerWeek': {
      const d = await ask('  一周能稳定跑几天（1-7）：');
      const m = await ask('  单次最长能给多少分钟（回车跳过）：');
      if (!d && !m) return null;
      return { daysPerWeek: d || null, maxSessionMin: m || null };
    }
    case 'aggression': {
      showOptions();
      const a = await ask('  选 1-3：');
      return a ? { aggression: pickOption(a, options) } : null;
    }
    case 'methodology': {
      showOptions();
      const a = await ask('  选 1-5（回车默认 AI 自适应）：');
      if (a === null) return null;
      return { methodology: a ? pickOption(a, options) : 'ai_adaptive' };
    }
    case 'tone': {
      showOptions();
      const a = await ask('  选 1-4：');
      return a ? { tone: pickOption(a, options) } : null;
    }
    case 'restGate': {
      showOptions();
      const a = await ask('  选 1-2：');
      return a ? { restGate: pickOption(a, options) } : null;
    }
    case 'outputForm': {
      showOptions();
      const a = await ask('  选编号（可多选，逗号隔开）：');
      return a ? { outputForm: pickMulti(a, options) } : null;
    }
    default: {
      const a = await ask(`  ${q.q}：`);
      return a ? { [q.key]: a } : null;
    }
  }
}

async function runOnboard(opts) {
  const ob = require('./onboarding');
  const readline = require('node:readline');

  // 自己维护行队列：交互输入逐行到达，管道/重定向输入会在启动时一次性涌入，
  // 两种都得接得住，所以不依赖 rl.question 的即时监听
  const rl = readline.createInterface({ input: process.stdin });
  const queue = [];
  let closed = false;
  let pending = null;
  let eofHit = false;
  rl.on('line', (line) => {
    const v = line.trim();
    if (pending) {
      const resolve = pending;
      pending = null;
      resolve(v);
    } else {
      queue.push(v);
    }
  });
  rl.on('close', () => {
    closed = true;
    if (pending) {
      const resolve = pending;
      pending = null;
      resolve(null);
    }
  });

  const ask = async (prompt) => {
    process.stdout.write(prompt);
    if (queue.length) return queue.shift();
    if (closed) {
      if (!eofHit) {
        eofHit = true;
        console.log('\n（输入已结束，进度已保存；下次运行 node src\\cli.js onboard 接着问）');
      }
      return null;
    }
    return new Promise((resolve) => {
      pending = resolve;
    });
  };

  try {
    let view = ob.getState({ reset: opts.reset }).view;
    printOnboardHeader(view);

    if (opts.statusOnly) return;

    const existing = ob.getProfile();
    if (existing && !opts.reset && view.status === 'complete' && !opts.finish) {
      console.log('已建过档：');
      printProfile(existing);
      console.log('\n要补充或更正，加 --reset 重问一遍；只想看进度用 --status。');
      return;
    }

    if (!opts.finish) {
      for (const batch of ob.BATCHES) {
        if (eofHit) break;
        const prog = view.batchProgress.find((b) => b.id === batch.id);
        if (!prog || prog.done) continue;

        console.log(`【第 ${batch.id} 批 · ${batch.title}】`);
        console.log(batch.intro);
        console.log('（直接回车＝这题先跳过，已有进度随时保留）\n');

        for (const q of batch.questions) {
          if (eofHit) break;
          const cur = view.batchProgress.find((b) => b.id === batch.id);
          if (!cur.unansweredQuestionKeys.includes(q.key)) continue;

          let saved = false;
          while (!saved) {
            if (eofHit) break;
            const patch = await askQuestion(q, ask);
            if (!patch) {
              console.log('  — 跳过，之后再问\n');
              break;
            }
            const r = ob.saveAnswers(patch);
            if (r.ok) {
              view = r.view;
              console.log(`  ✓ 已存（${r.written.join('、')}）\n`);
              saved = true;
            } else {
              console.log(`  ✗ ${r.message}`);
              for (const e of r.errors) console.log(`    · ${e.field}：${e.reason}`);
              console.log('');
            }
          }
        }
      }
    }

    if (eofHit) {
      const left = view.batchProgress
        .filter((b) => !b.done)
        .map((b) => `第 ${b.id} 批还有 ${b.totalQuestions - b.answeredQuestions} 题`);
      console.log('\n本次未问完，已答内容都已保留。');
      if (left.length) console.log('剩余：' + left.join('；'));
      console.log('下次运行 node src\\cli.js onboard 从断点接着问。');
      return;
    }

    const fin = ob.finalize();
    if (!fin.ok) {
      console.log(`\n✗ 还差 ${fin.missing.length} 个必答项：${fin.missing.map((m) => m.label).join('、')}`);
      fin.missing.forEach((m) => console.log(`    · ${m.label}（第 ${m.batch} 批）`));
      console.log('\n进度已保存，再跑一次 node src\\cli.js onboard 接着问。');
      return;
    }

    console.log('\n✓ 建档完成');
    console.log('档案：' + fin.profileFile + '\n');
    printProfile(fin.profile);
    console.log('\n教练侧录入命令（把 <填你的称呼> 换掉再执行）：');
    console.log('  ' + fin.coachCommand);
    console.log('\n接下来：');
    fin.nextSteps.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
    if (fin.warnings.length) {
      console.log('\n注意：');
      fin.warnings.forEach((w) => console.log('  · ' + w));
    }
  } finally {
    rl.close();
  }
}

async function main() {
  const cmd = process.argv[2] || 'sync';

  if (cmd === 'open') {
    acquireLock();
    // 只打开窗口并保持登录，不抓数据；窗口保持打开，供后续复用
    const { launch, ensureLoggedIn } = require('./huawei');
    const { browser, page } = await launch();
    await ensureLoggedIn(page);
    console.log('✔ 浏览器窗口已就绪并保持登录，请直接关掉这个黑窗口，浏览器不要关。');
    console.log('  之后双击「start.bat」会直接复用这个窗口更新数据。');
    try {
      browser.disconnect();
    } catch (_) {
      /* ignore */
    }
    return;
  }

  if (cmd === 'sync' || cmd === 'login') {
    acquireLock();
    const months = Number(arg('months', 24)) || 24;
    console.log('==============================================');
    console.log(' 华为运动健康数据抓取');
    console.log(' 1) 会自动打开浏览器，请在窗口里登录华为账号');
    console.log(' 2) 登录后自动抓取运动记录 / 睡眠 / 身体指标');
    console.log(` 本次计划抓取最近 ${months} 个月`);
    console.log('==============================================');
    const summary = await hw().runSync({ maxMonths: months });
    console.log('\n✔ 同步完成');
    console.log(JSON.stringify(summary, null, 2));
    const txt = exportReport(hw().loadCache());
    console.log('✔ 已生成文本报告：' + txt);
    return;
  }

  if (cmd === 'status') {
    const c = hw().loadCache();
    console.log(JSON.stringify({
      syncedAt: c.syncedAt,
      activities: (c.activities || []).length,
      months: (c.months || []).length,
      sleepDays: (c.sleep || []).length,
      cacheFile: CACHE_FILE,
      latest: (c.activities || [])[0] || null,
    }, null, 2));
    return;
  }

  if (cmd === 'list') {
    const from = arg('from', '');
    const to = arg('to', '9999-99-99');
    const type = arg('type', '');
    const c = hw().loadCache();
    let list = (c.activities || []).filter((a) => a.date >= from && a.date <= to);
    if (type) {
      const want = normalizeSport(type);
      list = list.filter((a) => a.sportCode === want.code);
    }
    console.log(`共 ${list.length} 条`);
    for (const a of list) {
      console.log(`${a.date}  ${a.sportName}\t${String(a.distanceKm).padStart(6)} km\t${fmtDur(a.durationSec)}\t负荷 ${a.load ?? '--'}`);
    }
    return;
  }

  if (cmd === 'sleep') {
    const c = hw().loadCache();
    console.log('睡眠记录（夜间 / 小睡分开）：');
    for (const s of c.sleep || []) {
      console.log(`${s.date}  夜间 ${s.nightMin ?? '--'} 分钟 | 小睡 ${s.napMin ?? '--'} 分钟 | 总 ${s.totalMin ?? '--'} 分钟 | 得分 ${s.score ?? '--'} | ${s.bedTime || '--'} → ${s.wakeTime || '--'}`);
    }
    if (c.analysis && c.analysis.sleep4w) console.log('近 4 周：' + JSON.stringify(c.analysis.sleep4w));
    return;
  }

  if (cmd === 'export') {
    const out = arg('out', true);
    console.log(exportReport(hw().loadCache(), out === true ? undefined : out));
    return;
  }

  if (cmd === 'onboard') {
    await runOnboard({
      reset: arg('reset', false) === true,
      statusOnly: arg('status', false) === true,
      finish: arg('finish', false) === true,
    });
    return;
  }

  console.log('用法：node src/cli.js [sync|login|status|list|sleep|export] [--months 24] [--from 2026-01-01] [--type 户外跑步] [--out 路径]');
  console.log('      node src/cli.js onboard [--status|--reset|--finish]   首次接入问答建档');
}

main()
  .then(() => {
    // 明确退出，避免残留的连接把手让黑窗口一直挂着
    setTimeout(() => process.exit(0), 150);
  })
  .catch((e) => {
    console.error('失败：' + e.message);
    setTimeout(() => process.exit(1), 50);
  });
