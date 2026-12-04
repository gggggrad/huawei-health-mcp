const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const PROFILE_DIR = path.join(DATA_DIR, 'browser-profile');
const EDGE_PROFILE_DIR = path.join(DATA_DIR, 'edge-profile');
const CACHE_FILE = path.join(DATA_DIR, 'health-cache.json');
const LOG_FILE = path.join(DATA_DIR, 'sync.log');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

const BASE = 'https://health.cloud.huawei.com/TrainingCamp';
const URLS = {
  dashboard: BASE + '#/dashboard',
  activities: BASE + '#/activities',
  analysis: BASE + '#/dataAnalysis',
  home: BASE,
};

function findBrowser() {
  const candidates = [
    process.env.BROWSER_PATH,
    process.env.CHROME_PATH,
    // 默认优先 Edge（用户指定），其次 Chrome
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (_) { /* ignore */ }
  }
  throw new Error('未找到 Edge 或 Chrome，请设置环境变量 BROWSER_PATH 指向浏览器 exe');
}

function profileDirFor(executablePath) {
  return /msedge/i.test(executablePath || '') ? EDGE_PROFILE_DIR : PROFILE_DIR;
}

function log(...args) {
  const line = `[${new Date().toISOString()}] ` + args.join(' ');
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch (_) { /* ignore */ }
  console.error(line);
}

module.exports = { ROOT, DATA_DIR, PROFILE_DIR, EDGE_PROFILE_DIR, CACHE_FILE, LOG_FILE, AUTH_FILE, URLS, findBrowser, profileDirFor, log };
