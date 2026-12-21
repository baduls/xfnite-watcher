// Cloud Watcher — runs on GitHub every 5 minutes, even when your PC is off.
// Logs in to xfnite (email + password + ticks the "I agree" box), reads the
// watched pages, and sends a phone alert through ntfy when something new appears:
//   • Active projects: any new project
//   • Attendance: any new meeting whose "Created by …" line contains MANILYN
//
// Privacy: this repository is public, so nothing personal is printed to the logs
// (only counts). Saved state (seen rows + login session) is encrypted.

const { chromium } = require('playwright-core');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CORE_SRC = fs.readFileSync(path.join(__dirname, 'scan-core.js'), 'utf8');
const env = (k, d = '') => (process.env[k] || d).trim();
const EMAIL = env('XFNITE_EMAIL');
const PASSWORD = process.env.XFNITE_PASSWORD || '';
const TOPIC = env('NTFY_TOPIC');
const NTFY = env('NTFY_SERVER', 'https://ntfy.sh').replace(/\/+$/, '');
const STATE_FILE = path.join(__dirname, 'state', 'state.enc');
const MAX_SEEN = 2000;
const PAGE_WAIT = 90000; // attendance takes ~25s to load; allow up to 90s

// Same built-in pages as the Chrome extension (made from the real xfnite pages).
let WATCHES = [
  {
    id: 'projects', name: 'Active projects', alertTitle: 'New project on xfnite',
    url: 'https://app.xfnite.cloud/project?tab=active', enabled: true,
    selector: { container: 'table > tbody', containerShort: 'tbody', item: 'tr', headers: 'project id name status started date', keyMode: 'first' },
    match: null
  },
  {
    id: 'attendance', name: 'Attendance — meetings by MANILYN', alertTitle: 'New meeting by Manilyn',
    url: 'https://app.xfnite.cloud/attendance', enabled: true,
    selector: { container: 'table > tbody', containerShort: 'tbody', item: 'tr', headers: 'date & time meeting title', keyMode: 'lines4' },
    match: { keyword: 'MANILYN', line: '^created by' }
  }
];
// Optional override: the "Cloud robot code" copied from the extension's Settings
if (env('WATCHES')) {
  try {
    const w = JSON.parse(env('WATCHES'));
    if (Array.isArray(w) && w.length) WATCHES = w;
  } catch (e) { console.log('WATCHES secret is not valid — using the built-in pages.'); }
}

// ---------- encrypted state ----------
const stateKey = () => crypto.scryptSync(`${EMAIL}|${PASSWORD}|${TOPIC}`, 'cloud-watcher-v2', 32);
function loadState() {
  try {
    const buf = fs.readFileSync(STATE_FILE);
    const d = crypto.createDecipheriv('aes-256-gcm', stateKey(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
  } catch (e) { return {}; }
}
function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', stateKey(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(state), 'utf8'), c.final()]);
  fs.writeFileSync(STATE_FILE, Buffer.concat([iv, c.getAuthTag(), data]));
}

// ---------- phone alert ----------
async function ntfy(title, message, click) {
  try {
    const res = await fetch(NTFY + '/', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: TOPIC, title, message, click, tags: ['bell'], priority: 4 })
    });
    if (!res.ok) console.log('Phone alert failed, ntfy answered ' + res.status);
  } catch (e) { console.log('Phone alert failed: ' + e.message); }
}

// ---------- page helpers (run scan-core.js inside the page) ----------
const inPage = (page, expr) => page.evaluate(`(${CORE_SRC.replace(/^[\s\S]*?(function pwCore)/, '$1')})().${expr}`);
const scanPage = (page, w) => inPage(page, `scan(${JSON.stringify(w)})`);
const isLoading = (page) => inPage(page, 'isLoading()').catch(() => true);
const isLoginPage = (page) => inPage(page, 'isLoginPage()').catch(() => false);

async function firstVisible(locator) {
  const n = await locator.count();
  for (let i = 0; i < n; i++) { const el = locator.nth(i); if (await el.isVisible().catch(() => false)) return el; }
  return null;
}

async function login(page) {
  console.log('Logging in…');
  await page.waitForSelector('input[type=password]', { timeout: 30000 }).catch(() => {});
  const email = await firstVisible(page.locator('input[type=email], input[name*=email i], input[autocomplete=username]'))
    || await firstVisible(page.locator('input[type=text]'));
  const pass = await firstVisible(page.locator('input[type=password]'));
  if (!email || !pass) throw new Error('login-failed');
  await email.fill(EMAIL);
  await pass.fill(PASSWORD);
  // xfnite requires ticking "I agree to the Terms and Conditions and Privacy Policy"
  const agree = page.getByRole('checkbox', { name: /agree|terms/i });
  if (await agree.count()) {
    const box = agree.first();
    if (!(await box.isChecked().catch(() => false))) {
      await box.check({ timeout: 5000 }).catch(async () => { await box.check({ force: true, timeout: 5000 }).catch(() => {}); });
    }
  } else {
    for (const box of await page.locator('form input[type=checkbox]').all()) {
      if (!(await box.isChecked().catch(() => true))) await box.check({ force: true }).catch(() => {});
    }
  }
  const submit = await firstVisible(page.locator('button[type=submit], input[type=submit]'))
    || await firstVisible(page.getByRole('button', { name: /^\s*(log ?in|sign ?in)\s*$/i }));
  if (submit) await submit.click(); else await pass.press('Enter');
  await page.waitForFunction(() => !/\/login\b/i.test(location.pathname), null, { timeout: 30000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  if (await isLoginPage(page)) throw new Error('login-failed');
}

// open a watched page, log in if needed, wait for the list to finish loading, read it
async function readWatch(page, w) {
  await page.goto(w.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2000);
  if (await isLoginPage(page)) {
    await login(page);
    await page.goto(w.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2000);
    if (await isLoginPage(page)) throw new Error('login-failed');
  }
  const end = Date.now() + PAGE_WAIT;
  let r = { found: false, items: [], total: 0 };
  while (Date.now() < end) {
    if (await isLoginPage(page)) throw new Error('login-failed');
    if (!(await isLoading(page))) {
      r = await scanPage(page, w).catch(() => r);
      if (r.found) break;
    }
    await page.waitForTimeout(1000);
  }
  if (r.found) { await page.waitForTimeout(1500); r = await scanPage(page, w).catch(() => r); }
  return r;
}

async function launch() {
  const opts = { headless: true, args: ['--no-sandbox'] };
  try { return await chromium.launch({ ...opts, channel: 'chrome' }); }
  catch (e) { return await chromium.launch(opts); }
}

// ---------- main ----------
(async () => {
  const missing = ['XFNITE_EMAIL', 'XFNITE_PASSWORD', 'NTFY_TOPIC'].filter(k => !process.env[k]);
  if (missing.length) { console.log('Missing GitHub secrets: ' + missing.join(', ')); process.exit(1); }

  const state = loadState();
  state.watches = state.watches || {};
  const browser = await launch();
  const context = await browser.newContext({
    storageState: state.session || undefined,
    viewport: { width: 1366, height: 900 },
    locale: 'en-US',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  });
  const page = await context.newPage();
  let loginFailed = false, anyOk = false;

  for (const w of WATCHES.filter(x => x.enabled !== false)) {
    const ws = state.watches[w.id] = state.watches[w.id] || {};
    let r;
    try { r = await readWatch(page, w); }
    catch (e) {
      if (e.message === 'login-failed') { loginFailed = true; break; }
      console.log(`[${w.id}] error this run`); continue;
    }
    if (!r.found) {
      ws.missCount = (ws.missCount || 0) + 1;
      console.log(`[${w.id}] list not found (${ws.missCount} in a row)`);
      if (ws.missCount >= 3 && !ws.missAlerted) {
        await ntfy('Cloud watcher needs you', `I'm logged in but can't find the list on "${w.name}" anymore. xfnite may have changed the page — tell Claude, or re-pick the list in the Chrome extension and paste its Cloud robot code into the WATCHES secret.`, w.url);
        ws.missAlerted = true;
      }
      continue;
    }
    anyOk = true;
    ws.missCount = 0; ws.missAlerted = false;
    const keys = r.items.map(i => i.key);
    if (!ws.baselined) {
      ws.seen = keys.slice(0, MAX_SEEN);
      ws.baselined = true;
      console.log(`[${w.id}] first run: ${r.items.length} matching rows of ${r.total}`);
      await ntfy('Cloud watcher is running ✅', `Now watching "${w.name}" (${r.items.length} rows right now). You'll get an alert here when a new one appears — even with your PC off.`, w.url);
      continue;
    }
    const seenArr = ws.seen || [];
    const seen = new Set(seenArr);
    const fresh = r.items.filter(i => !seen.has(i.key));
    ws.seen = [...new Set([...keys, ...seenArr])].slice(0, MAX_SEEN);
    console.log(`[${w.id}] OK: ${r.items.length} matching rows of ${r.total}, ${fresh.length} new`);
    if (fresh.length) {
      const title = fresh.length === 1 ? w.alertTitle : `${w.alertTitle} (${fresh.length})`;
      const lines = fresh.slice(0, 5).map(i => '• ' + i.text);
      if (fresh.length > 5) lines.push(`…and ${fresh.length - 5} more`);
      await ntfy(title, lines.join('\n'), w.url);
    }
  }

  if (loginFailed) {
    console.log('Problem this run: login failed');
    state.session = null;
    state.loginFails = (state.loginFails || 0) + 1;
    if (state.loginFails >= 2 && !state.loginAlerted) {
      await ntfy('Cloud watcher needs you', "I couldn't log in to xfnite. Check the XFNITE_EMAIL and XFNITE_PASSWORD secrets on GitHub (did you change your password?).", WATCHES[0].url);
      state.loginAlerted = true;
    }
  } else if (anyOk) {
    state.loginFails = 0; state.loginAlerted = false;
    state.session = await context.storageState();
  }

  saveState(state);
  await browser.close();
})().catch(e => { console.log('Unexpected error: ' + (e && e.message)); process.exit(1); });
