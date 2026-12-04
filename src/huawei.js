const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');
const { PROFILE_DIR, EDGE_PROFILE_DIR, CACHE_FILE, AUTH_FILE, URLS, findBrowser, profileDirFor, log } = require('./config');
const { normalizeSport } = require('./sport-map');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 浏览器（复用同一个窗口，不反复开关） ---------------- */

function endpointFor(userDataDir) {
  const f = path.join(userDataDir, 'DevToolsActivePort');
  if (!fs.existsSync(f)) return null;
  try {
    const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
    const port = (lines[0] || '').trim();
    const wsPath = (lines[1] || '').trim();
    if (!port || !wsPath) return null;
    return `ws://127.0.0.1:${port}${wsPath}`;
  } catch (_) {
    return null;
  }
}

async function connectExisting(userDataDir) {
  const endpoint = endpointFor(userDataDir);
  if (!endpoint) return null;
  try {
    const browser = await puppeteer.connect({ browserWSEndpoint: endpoint, defaultViewport: null });
    const pages = await browser.pages();
    let page = pages.find((p) => p.url().includes('health.cloud.huawei.com')) || pages[0];
    if (!page) page = await browser.newPage();
    log('复用已打开的浏览器窗口（不新开、不关闭）');
    return { browser, page, reused: true, executablePath: findBrowser(), userDataDir };
  } catch (_) {
    return null;
  }
}

async function launch({ forceNew = false } = {}) {
  const executablePath = findBrowser();
  const userDataDir = profileDirFor(executablePath);
  fs.mkdirSync(userDataDir, { recursive: true });

  if (!forceNew) {
    const existed = await connectExisting(userDataDir);
    if (existed) return existed;
  }

  // 用独立进程启动浏览器：浏览器不挂在 node 下面，
  // 这样本程序跑完就能退出，窗口继续留着，下次直接复用。
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  try {
    fs.unlinkSync(portFile);
  } catch (_) {
    /* ignore */
  }

  log('启动浏览器：' + executablePath);
  const child = require('child_process').spawn(
    executablePath,
    [
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--lang=zh-CN',
      'about:blank',
    ],
    { detached: true, stdio: 'ignore' }
  );
  child.unref();

  let browser = null;
  for (let i = 0; i < 40 && !browser; i++) {
    await sleep(500);
    const ep = endpointFor(userDataDir);
    if (!ep) continue;
    try {
      browser = await puppeteer.connect({ browserWSEndpoint: ep, defaultViewport: null });
    } catch (_) {
      /* 还没准备好 */
    }
  }
  if (!browser) throw new Error('浏览器启动失败，请确认 Edge 已安装，或手动打开一次「start.bat」');

  const pages = await browser.pages();
  const page = pages[0] || (await browser.newPage());
  return { browser, page, reused: false, executablePath, userDataDir };
}

/** 只断开连接，不关闭窗口（复用模式下必须用这个） */
async function detach(browser, reused) {
  try {
    if (reused) browser.disconnect();
    else await browser.close();
  } catch (_) {
    /* ignore */
  }
}

/* ---------------- 登录态持久化 ---------------- */

function readAuthFile() {
  try {
    return JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
  } catch (_) {
    return null;
  }
}

async function restoreAuth(page) {
  const auth = readAuthFile();
  if (!auth) return false;
  if (Array.isArray(auth.cookies) && auth.cookies.length) {
    try {
      await page.setCookie(
        ...auth.cookies.map((c) => {
          const base = {
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path || '/',
            secure: !!c.secure,
            httpOnly: !!c.httpOnly,
          };
          if (typeof c.sameSite === 'string' && c.sameSite) base.sameSite = c.sameSite;
          if (c.expires && c.expires > 0) base.expires = c.expires;
          return base;
        })
      );
    } catch (e) {
      log('恢复登录 Cookie 失败：' + e.message);
    }
  }
  if (auth.storage && Object.keys(auth.storage).length) {
    await page.evaluateOnNewDocument((obj) => {
      try {
        for (const k of Object.keys(obj)) localStorage.setItem(k, obj[k]);
      } catch (_) {
        /* ignore */
      }
    }, auth.storage);
  }
  log(`已载入本地登录凭据（保存于 ${auth.savedAt || '未知时间'}）`);
  return true;
}

async function saveAuth(page) {
  try {
    const cookies = await page.cookies();
    const storage = await page.evaluate(() => {
      const out = {};
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          const v = localStorage.getItem(k);
          if (typeof v === 'string' && v.length < 20000) out[k] = v;
        }
      } catch (_) {
        /* ignore */
      }
      return out;
    });
    fs.writeFileSync(
      AUTH_FILE,
      JSON.stringify({ savedAt: new Date().toISOString(), cookies, storage }, null, 2),
      'utf8'
    );
    log(`登录凭据已保存（cookie ${cookies.length} 条），下次运行无需重新登录`);
    return true;
  } catch (e) {
    log('保存登录凭据失败：' + e.message);
    return false;
  }
}

/* ---------------- 登录状态判定 ---------------- */

async function loginState(page) {
  try {
    return await page.evaluate(() => {
      const url = location.href;
      const txt = document.body ? document.body.innerText : '';
      if (url.includes('id1.cloud.huawei.com')) return 'login-page';
      if (/华为账号登录|账号密码登录|验证码登录/.test(txt)) return 'login-page';
      const nav = /仪表盘|运动记录/.test(txt);
      const data = /静息心率|训练负荷|总睡眠|跑力|最大摄氧量/.test(txt);
      if (nav && data) return 'in';
      if (nav) return 'shell';
      return 'out';
    });
  } catch (_) {
    // 页面跳转过程中 evaluate 会失败，按未登录处理，继续等待
    return 'out';
  }
}

async function waitLoggedInContent(page, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await loginState(page)) === 'in') return true;
    await sleep(1000);
  }
  return false;
}

async function isLoggedIn(page) {
  return (await loginState(page)) === 'in';
}

async function ensureLoggedIn(page, { timeoutMs = 30 * 60 * 1000 } = {}) {
  await restoreAuth(page);
  await page.goto(URLS.dashboard, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(2500);
  if (await waitLoggedInContent(page, 15000)) {
    log('已处于登录状态');
    await saveAuth(page);
    return true;
  }
  log('需要登录：请在弹出的浏览器窗口中用手机扫码或输入账号密码完成华为账号登录…');
  // 首页只有一个「登录」按钮：自动点一下，浏览器记住过账号时会直接进入，省掉一步操作
  try {
    const clicked = await page.evaluate(() => {
      const el = Array.from(document.querySelectorAll('button,a,div,span')).find(
        (e) => e.children.length === 0 && e.textContent.trim().replace(/\s+/g, '') === '登录' && e.offsetParent !== null
      );
      if (!el) return false;
      el.click();
      return true;
    });
    if (clicked) log('  已自动点击页面上的「登录」按钮');
  } catch (_) {
    /* ignore */
  }
  try {
    await page.bringToFront();
  } catch (_) {
    /* ignore */
  }
  log('等待登录中（最长 30 分钟）…请在弹出的窗口点击「登录」，用账号密码或短信验证码登录');
  let tick = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(2000);
    tick += 1;
    try {
      const st = await loginState(page);
      if (tick % 15 === 0) {
        const snap = await page
          .evaluate(() => ({ url: location.href.slice(0, 90), head: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 60) }))
          .catch(() => ({ url: page.url().slice(0, 90), head: '' }));
        log(`  登录状态：${st} | ${snap.url} | ${snap.head}`);
      }
      if (st === 'in') {
        log('登录成功');
        await saveAuth(page);
        return true;
      }
      if (st === 'shell' || st === 'out') {
        // 登录后可能停在首页，主动去仪表盘确认内容渲染
        const onSite = page.url().includes('health.cloud.huawei.com');
        if (onSite && !page.url().includes('#/dashboard')) {
          await page.goto(URLS.dashboard, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        }
        if (await waitLoggedInContent(page, 12000)) {
          log('登录成功');
          await saveAuth(page);
          return true;
        }
      }
    } catch (e) {
      if (/Target closed|Session closed|detached/i.test(e.message)) {
        throw new Error('浏览器窗口已被关闭，请重新运行 start.bat');
      }
      log('等待登录时出现异常（已忽略继续等待）：' + e.message);
    }
  }
  throw new Error('等待登录超时（10 分钟），请重新运行 start.bat');
}

/* ---------------- 解析工具 ---------------- */

function toSec(dur) {
  const m = String(dur || '').match(/(\d{1,2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  return +m[1] * 3600 + +m[2] * 60 + +m[3];
}

function paceToSec(pace) {
  const m = String(pace || '').match(/(\d{1,2})'(\d{2})/);
  if (!m) return null;
  return +m[1] * 60 + +m[2];
}

function near(txt, label, pattern, { before = 90, after = 60 } = {}) {
  const i = txt.indexOf(label);
  if (i < 0) return null;
  const win = txt.slice(Math.max(0, i - before), i + label.length + after);
  const m = win.match(pattern);
  return m ? (m.length > 2 ? m.slice(1) : m[1]) : null;
}

function parseMonthStats(text) {
  const t = String(text || '').replace(/\s+/g, ' ');
  const num = (label, re) => {
    const m = t.match(new RegExp(label + re));
    return m ? m[1] : null;
  };
  return {
    distanceKm: num('总距离\\s*', '([\\d.]+)\\s*公里'),
    durationSec: (() => {
      const hms = num('总时间\\s*', '(\\d{2}:\\d{2}:\\d{2})');
      return hms || null;
    })(),
    load: num('总负荷\\s*', '(\\d+)'),
    ascentM: num('累计上升\\s*', '([\\d.]+)\\s*米'),
    count: num('总次数\\s*', '(\\d+)\\s*次'),
    paceRaw: num('平均配速\\s*', "([\\d]{1,2}'[\\d]{2}[^ ]{0,1})"),
    avgHR: num('平均心率\\s*', '(\\d+)\\s*次'),
    cadence: num('平均步频\\s*', '(\\d+)\\s*步'),
    stride: num('平均步幅\\s*', '(\\d+)\\s*(?:厘米)?'),
  };
}

/* ---------------- 抓取：运动记录 ---------------- */

async function readCurrentMonth(page) {
  return await page.evaluate(() => {
    const body = document.querySelector('table.el-table__body');
    const rows = body
      ? Array.from(body.querySelectorAll('tr')).map((tr) =>
          Array.from(tr.querySelectorAll('td'))
            .map((td) => td.innerText.trim())
            .filter((x) => x)
        )
      : [];
    const dates = Array.from(document.querySelectorAll('input'))
      .map((i) => i.value)
      .filter((v) => /^\d{4}\/\d{2}\/\d{2}$/.test(v));
    const txt = document.body.innerText || '';
    const i = txt.indexOf('数据统计');
    return {
      range: dates.slice(0, 2),
      rows,
      statsText: i >= 0 ? txt.slice(i, i + 300) : '',
      isEmpty: /暂无数据/.test(txt.slice(Math.max(0, i - 50), i + 400)),
    };
  });
}

async function clickPrevMonth(page) {
  const rect = await page.evaluate(() => {
    const inp = Array.from(document.querySelectorAll('input')).find((i) => /^\d{4}\/\d{2}\/\d{2}$/.test(i.value));
    if (!inp) return null;
    let box = inp;
    for (let k = 0; k < 5 && box; k++) {
      const imgs = Array.from(box.querySelectorAll('img'));
      for (const im of imgs) {
        const r = im.getBoundingClientRect();
        if (r.width > 8 && r.width < 40 && r.height > 8 && r.height < 40 && r.top > 0 && r.top < innerHeight) {
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
      }
      box = box.parentElement;
    }
    return null;
  });
  if (!rect) throw new Error('定位不到「上一月」按钮');
  await page.mouse.click(rect.x, rect.y);
}

async function scrapeActivities(page, { maxMonths = 24 } = {}) {
  await page.goto(URLS.activities, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(3000);
  // 切到「月」视图（等待渲染，最多 20 秒）
  let tabClicked = false;
  for (let t = 0; t < 20; t++) {
    tabClicked = await page.evaluate(() => {
      const el = Array.from(document.querySelectorAll('div,span')).find(
        (e) => e.children.length === 0 && e.textContent.trim() === '月'
      );
      if (!el) return false;
      el.click();
      return true;
    });
    if (tabClicked) break;
    await sleep(1000);
  }
  if (!tabClicked) {
    const head = await page.evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 200));
    log('  未找到「月」视图切换按钮，页面内容：' + head);
  }
  await sleep(2000);

  const months = [];
  let emptyStreak = 0;

  for (let k = 0; k < maxMonths; k++) {
    let data = await readCurrentMonth(page);
    for (let t = 0; t < 3 && !data.range[0]; t++) {
      await sleep(800);
      data = await readCurrentMonth(page);
    }
    if (!data.range[0]) break;

    const monthKey = data.range[0].slice(0, 7).replace('/', '-');
    const stats = parseMonthStats(data.statsText);

    const activities = data.rows
      .map((cells) => {
        if (cells.length < 6) return null;
        const date = cells[1];
        if (!/^\d{4}\/\d{2}\/\d{2}$/.test(date)) return null;
        const [rawType, , dist, dur, pace, load] = cells;
        const distanceKm = parseFloat(String(dist).replace(/[^\d.]/g, '')) || null;
        const durationSec = toSec(dur);
        const paceSec = paceToSec(pace) || (distanceKm && durationSec ? Math.round(durationSec / distanceKm) : null);
        const sport = normalizeSport(rawType);
        return {
          date: date.replace(/\//g, '-'),
          sportCode: sport.code,
          sportName: sport.name,
          rawType: sport.raw,
          distanceKm,
          durationSec,
          paceRaw: pace,
          paceSec,
          load: load && load !== '--' ? Number(load) : null,
        };
      })
      .filter(Boolean);

    months.push({ month: monthKey, range: data.range, stats, activities });
    log(`  已抓取 ${monthKey}：${activities.length} 条记录，${stats.distanceKm ?? '-'} 公里`);

    if (activities.length === 0 && Number(stats.count || 0) === 0) emptyStreak += 1;
    else emptyStreak = 0;
    if (emptyStreak >= 6) {
      log('  连续 6 个月无数据，停止向前翻页');
      break;
    }

    const prevStart = data.range[0];
    await clickPrevMonth(page);
    let changed = false;
    for (let t = 0; t < 20; t++) {
      await sleep(250);
      const now = await page.evaluate(() =>
        Array.from(document.querySelectorAll('input'))
          .map((i) => i.value)
          .filter((v) => /^\d{4}\/\d{2}\/\d{2}$/.test(v))[0]
      );
      if (now && now !== prevStart) { changed = true; break; }
    }
    if (!changed) {
      log('  日期未切换，停止翻页');
      break;
    }
    await sleep(400);
  }

  return months;
}

/* ---------------- 抓取：仪表盘（睡眠 / 静息心率 / 身体指标） ---------------- */

function parseDashboard(text) {
  const txt = String(text || '');
  const out = {
    restingHR: null,
    restingHRRange: null,
    sleepHRV: null,
    sleep: null,
    weightKg: null,
    sleepRaw: null,
  };

  const hr = near(txt, '静息心率', /(\d{2,3})\s*次\/分钟/, { before: 30, after: 40 });
  if (hr) out.restingHR = Number(hr);
  const hrRange = near(txt, '静息心率范围', /(\d{2,3})\s*-\s*(\d{2,3})\s*次\/分钟/, { before: 60, after: 10 });
  if (Array.isArray(hrRange)) out.restingHRRange = hrRange.join('-');

  const hrv = near(txt, '睡眠平均 HRV 是', /(\d{2,3})\s*毫秒/, { before: 20, after: 20 });
  if (hrv) out.sleepHRV = Number(hrv);
  else {
    const hrv2 = near(txt, '睡眠 HRV', /(\d{2,3})\s*毫秒/, { before: 40, after: 120 });
    if (hrv2) out.sleepHRV = Number(hrv2);
  }

  const iSleep = txt.indexOf('总睡眠');
  if (iSleep >= 0) {
    const block = txt.slice(iSleep, iSleep + 400);
    out.sleepRaw = block.replace(/\s+/g, ' ').slice(0, 200);
    const durations = Array.from(block.matchAll(/(\d+)\s*小时\s*(\d+)\s*分钟/g)).map((m) => +m[1] * 60 + +m[2]);
    const totalMin = durations[0] ?? null;
    const nightMin = durations[1] ?? null;
    let napMin = null;
    const nap1 = block.match(/(\d+)\s*零星小睡/);
    const nap2 = block.match(/零星小睡[\s\S]{0,16}?(\d+)\s*分/);
    if (nap1) napMin = Number(nap1[1]);
    else if (nap2) napMin = Number(nap2[1]);
    const scoreM = block.match(/(\d{1,3})\s*(?:分)?\s*睡眠得分/);
    const bed = block.match(/入睡\s*(\d{1,2}:\d{2})/);
    const wake = block.match(/醒来\s*(\d{1,2}:\d{2})/);
    out.sleep = {
      totalMin,
      nightMin,
      napMin,
      score: scoreM ? Number(scoreM[1]) : null,
      bedTime: bed ? bed[1] : null,
      wakeTime: wake ? wake[1] : null,
      // 夜间睡眠与零星小睡是两条独立数据，不合并
      note: 'nightMin 只含夜间睡眠，napMin 为白天零星小睡，二者不叠加',
    };
  }

  const w = near(txt, '体重', /([\d.]+)\s*公斤/, { before: 12, after: 40 });
  if (w) out.weightKg = Number(w);
  return out;
}

async function scrapeDashboard(page) {
  await page.goto(URLS.dashboard, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(3500);
  const text = await page.evaluate(() => document.body.innerText || '');
  const parsed = parseDashboard(text);
  return { ...parsed, rawText: text.slice(0, 6000) };
}

/* ---------------- 抓取：数据分析页（跑力 / 摄氧量 / 负荷 / 区间） ---------------- */

function parseAnalysis(text) {
  const txt = String(text || '');
  const out = {};
  const vo2 = near(txt, '最大摄氧量范围', /(\d{2})\s*-\s*(\d{2})/, { before: 60, after: 10 });
  if (Array.isArray(vo2)) out.vo2maxRange = `${vo2[0]}-${vo2[1]}`;

  const rq = near(txt, '平均跑力指数', /(\d{2}\.\d)/, { before: 80, after: 10 });
  if (rq) out.runningAbility = Number(rq);
  const grade = near(txt, '平均跑力指数', /([SABCD]\+{0,2}级)/, { before: 100, after: 10 });
  if (grade) out.runningGrade = grade;

  const iLt = txt.indexOf('跑步乳酸阈');
  if (iLt >= 0) {
    const block = txt.slice(iLt, iLt + 300);
    const hr = block.match(/(\d{3})\s*次\/分钟/);
    const pace = block.match(/(\d{2}'\d{2}'')/);
    out.lactateThreshold = { hr: hr ? Number(hr[1]) : null, pace: pace ? pace[1] : null };
  }

  const iLoad = txt.indexOf('训练负荷');
  if (iLoad >= 0) {
    const block = txt.slice(iLoad, iLoad + 200);
    const load = block.match(/(\d{2,4})\s*最近 4 周/);
    if (load) out.trainingLoad4w = Number(load[1]);
  }
  const iTrend = txt.indexOf('负荷趋势');
  if (iTrend >= 0) {
    const block = txt.slice(iTrend, iTrend + 200);
    const v = block.match(/(\d{3})\s*近 7 天/);
    if (v) {
      out.loadTrend7d = Number(v[1]);
      const rec = block.match(/建议\s*(\d+)\s*-\s*(\d+)/);
      if (rec) out.loadRecommend = `${rec[1]}-${rec[2]}`;
    }
  }
  const iIdx = txt.indexOf('训练指数');
  if (iIdx >= 0) {
    const block = txt.slice(Math.max(0, iIdx - 40), iIdx + 260);
    const ti = block.match(/(-?\d+\.\d)\s*训练指数/);
    const fit = block.match(/(\d+\.\d)\s*体能指数/);
    const fat = block.match(/(\d+\.\d)\s*疲劳指数/);
    out.trainingIndex = { today: ti ? Number(ti[1]) : null, fitness: fit ? Number(fit[1]) : null, fatigue: fat ? Number(fat[1]) : null };
  }
  const iSleep = txt.indexOf('日均睡眠得分');
  if (iSleep >= 0) {
    const block = txt.slice(Math.max(0, iSleep - 60), iSleep + 200);
    const score = block.match(/(\d{2,3})\s*分[\s\S]{0,12}?日均睡眠得分/);
    const night = block.match(/(\d+)\s*小时[\s\S]{0,6}?(\d+)\s*分钟[\s\S]{0,20}?夜间睡眠时长/);
    out.sleep4w = {
      avgScore: score ? Number(score[1]) : null,
      avgNightMin: night ? +night[1] * 60 + +night[2] : null,
      note: '夜间睡眠时长均值，不含零星小睡',
    };
  }
  return out;
}

async function scrapeAnalysis(page) {
  await page.goto(URLS.analysis, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(4000);
  const text = await page.evaluate(() => document.body.innerText || '');
  return { ...parseAnalysis(text), rawText: text.slice(0, 8000) };
}

/* ---------------- 汇总与缓存 ---------------- */

function loadCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch (_) {
    return { syncedAt: null, activities: [], months: [], sleep: [], dashboard: null, analysis: null };
  }
}

function saveCache(data) {
  fs.writeFileSync(CACHE_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function mergeSync(prev, fresh, meta = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const keyOf = (a) => `${a.date}|${a.rawType}|${a.distanceKm}|${a.durationSec}`;

  const monthMap = new Map((prev.months || []).map((m) => [m.month, m]));
  for (const m of fresh.months || []) monthMap.set(m.month, m);

  const actMap = new Map();
  for (const a of prev.activities || []) actMap.set(keyOf(a), a);
  for (const m of fresh.months || []) for (const a of m.activities || []) actMap.set(keyOf(a), a);

  const activities = Array.from(actMap.values()).sort((a, b) => (a.date < b.date ? 1 : -1));
  const months = Array.from(monthMap.values()).sort((a, b) => (a.month < b.month ? 1 : -1));

  const sleepMap = new Map((prev.sleep || []).map((s) => [s.date, s]));
  if (fresh.dashboard && fresh.dashboard.sleep) {
    sleepMap.set(today, { date: today, ...fresh.dashboard.sleep });
  }

  return {
    syncedAt: new Date().toISOString(),
    account: meta.account || prev.account || null,
    months,
    activities,
    sleep: Array.from(sleepMap.values()).sort((a, b) => (a.date < b.date ? 1 : -1)),
    dashboard: fresh.dashboard || prev.dashboard,
    analysis: fresh.analysis || prev.analysis,
  };
}

async function runSync({ maxMonths = 24, days = 730, sleepDays = 365, onProgress, closeBrowser = false } = {}) {
  const { browser, page, reused } = await launch();
  try {
    await ensureLoggedIn(page);

    onProgress && onProgress('获取接口授权');
    const api = require('./api');
    const headers = await api.captureHeaders(page);
    await api.installFetch(page, headers);

    onProgress && onProgress('抓取运动记录');
    const activities = await api.fetchActivities(page, { days });
    log(`  运动记录 ${activities.length} 条`);
    const months = api.buildMonths(activities);

    onProgress && onProgress('抓取睡眠记录（夜间与零星小睡分开）');
    const sleepRows = await api.fetchSleep(page, { days: sleepDays });
    log(`  睡眠记录 ${sleepRows.length} 天`);

    onProgress && onProgress('抓取身体与能力指标');
    const metrics = await api.fetchMetrics(page, { days: 28 });

    const latestSleep = sleepRows[0] || null;
    const dashboard = {
      restingHR: metrics.restingHR,
      restingHRRange: metrics.restingHRRange,
      sleepHRV: latestSleep ? latestSleep.hrv : null,
      weightKg: metrics.weightKg,
      sleep: latestSleep,
    };
    const analysis = {
      vo2max: metrics.vo2max,
      runningAbility: metrics.runningAbility,
      lactateThreshold: {
        hr: metrics.lactateThreshold.hr,
        pace: metrics.lactateThreshold.paceSec ? fmtPaceStr(metrics.lactateThreshold.paceSec) : null,
      },
      trainingLoad4w: metrics.trainingLoad4w,
      loadRecommend: metrics.loadFloor && metrics.loadCeiling ? `${metrics.loadFloor}-${metrics.loadCeiling}` : null,
      trainingIndex: metrics.trainingIndex,
      sleep4w: metrics.sleep4w,
    };

    const cache = {
      syncedAt: new Date().toISOString(),
      account: null,
      months,
      activities,
      sleep: sleepRows,
      metrics,
      dashboard,
      analysis,
    };
    saveCache(cache);
    log(`  按月汇总 ${months.length} 个月；最新月 ${months[0] ? months[0].month : '-'}`);

    const summary = {
      syncedAt: cache.syncedAt,
      months: months.length,
      activities: activities.length,
      latestMonth: months[0] ? months[0].month : null,
      sleepDays: sleepRows.length,
      latestSleep: latestSleep
        ? { date: latestSleep.date, nightMin: latestSleep.nightMin, napMin: latestSleep.napMin, score: latestSleep.score }
        : null,
      cacheFile: CACHE_FILE,
    };
    log('同步完成：' + JSON.stringify(summary));
    return summary;
  } finally {
    if (closeBrowser) {
      await detach(browser, reused);
    } else {
      log('抓取结束，浏览器窗口保留（下次运行直接复用，不会重新弹窗）');
      // 只断开控制连接，浏览器进程独立存在，窗口不会关
      try {
        browser.disconnect();
      } catch (_) {
        /* ignore */
      }
    }
  }
}

function fmtPaceStr(sec) {
  if (!sec) return null;
  return `${Math.floor(sec / 60)}'${String(Math.round(sec % 60)).padStart(2, '0')}"`;
}

module.exports = {
  launch,
  detach,
  connectExisting,
  ensureLoggedIn,
  isLoggedIn,
  scrapeActivities,
  scrapeDashboard,
  scrapeAnalysis,
  runSync,
  loadCache,
  saveCache,
  mergeSync,
  parseMonthStats,
  parseDashboard,
  parseAnalysis,
  toSec,
  paceToSec,
};
