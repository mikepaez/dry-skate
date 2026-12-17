'use strict';
/*
 * Headless Chrome check of index.html over file:// via the DevTools protocol.
 * Node stdlib only (Node ≥ 22 for the global WebSocket).
 *
 * Usage:  node tests/browser-check.js [screenshotDir]
 * Exports runBrowserCheck({ screenshotDir }) for tests/smoke.test.js.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const INDEX = path.resolve(__dirname, '..', 'index.html');
const CANDIDATES = [
  process.env.CHROME_BIN, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].filter(Boolean);

function findChrome() {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const c of CANDIDATES) {
    if (path.isAbsolute(c)) { if (fs.existsSync(c)) return c; continue; }
    for (const d of dirs) { const p = path.join(d, c); if (fs.existsSync(p)) return p; }
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForFile(file, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fs.existsSync(file)) {
      const txt = fs.readFileSync(file, 'utf8');
      if (txt.includes('\n')) return txt;
    }
    await sleep(100);
  }
  throw new Error('Chrome did not expose a DevTools port');
}

function cdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const listeners = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
    } else if (msg.method) {
      listeners.forEach((fn) => fn(msg));
    }
  });
  return {
    ready: new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); }),
    send(method, params = {}) {
      const msgId = ++id;
      ws.send(JSON.stringify({ id: msgId, method, params }));
      return new Promise((resolve, reject) => pending.set(msgId, { resolve, reject }));
    },
    on(fn) { listeners.push(fn); },
    close() { ws.close(); }
  };
}

async function runBrowserCheck({ screenshotDir } = {}) {
  const chrome = findChrome();
  if (!chrome) return { skipped: 'Chrome/Chromium not found' };
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dryskate-chrome-'));
  const proc = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=390,844', 'about:blank'
  ], { stdio: 'ignore' });

  const errors = [];
  const consoleLines = [];
  let client;
  try {
    const portFile = await waitForFile(path.join(profile, 'DevToolsActivePort'), 15000);
    const port = portFile.split('\n')[0].trim();
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((t) => t.type === 'page');
    client = cdpClient(page.webSocketDebuggerUrl);
    await client.ready;
    client.on((m) => {
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        errors.push('exception: ' + ((d.exception && d.exception.description) || d.text));
      } else if (m.method === 'Runtime.consoleAPICalled') {
        const text = m.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
        consoleLines.push(m.params.type + ': ' + text);
        if (m.params.type === 'error' || m.params.type === 'assert') errors.push('console.' + m.params.type + ': ' + text);
      } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
        errors.push('log: ' + m.params.entry.text + (m.params.entry.url ? ' (' + m.params.entry.url + ')' : ''));
      }
    });
    await client.send('Runtime.enable');
    await client.send('Log.enable');
    await client.send('Page.enable');
    await client.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await client.send('Page.navigate', { url: pathToFileURL(INDEX).href });

    const evaluate = async (expr) => (await client.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result.value;

    // Wait until the app has rendered either window cards, the empty state or an error banner.
    const end = Date.now() + 30000;
    let rendered = false;
    while (Date.now() < end) {
      rendered = await evaluate(`!!document.querySelector('#timeline .tl-row:not(.tl-head)') || !!document.querySelector('.banner-error:not([hidden])')`);
      if (rendered) break;
      await sleep(250);
    }

    const info = await evaluate(`(() => ({
      title: document.title,
      spot: document.getElementById('spotSelect').selectedOptions[0]?.textContent,
      nowPill: document.getElementById('nowPill').textContent,
      nowText: document.getElementById('nowText').textContent,
      banner: document.getElementById('banner').hidden ? null : document.getElementById('banner').textContent,
      windowCards: document.querySelectorAll('.wcard').length,
      emptyState: !!document.querySelector('.empty'),
      firstWindow: document.querySelector('.wcard') ? document.querySelector('.wcard').innerText.replace(/\\s+/g, ' ').trim() : null,
      dayRows: document.querySelectorAll('#timeline .tl-row:not(.tl-head)').length,
      hourPills: document.querySelectorAll('#timeline button.hp').length,
      horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth
    }))()`);

    // Interactions: open an hour detail, toggle filters, build an .ics in-page.
    const interaction = await evaluate(`(() => {
      const pill = document.querySelector('#timeline button.hp');
      if (pill) pill.click();
      const sheetOpen = !document.getElementById('hourSheet').hidden;
      const detail = document.getElementById('hourBody').innerText.replace(/\\s+/g, ' ').slice(0, 160);
      document.getElementById('hourClose').click();
      document.querySelector('[data-avail="all"]').click();
      const allDayCards = document.querySelectorAll('.wcard').length;
      document.querySelector('[data-surface="road"]').click();
      document.querySelector('[data-duration="1.5"]').click();
      const meta = document.getElementById('windowsMeta').textContent;
      const st = window.DrySkateApp.state;
      let ics = null;
      if (st.windows[0]) {
        ics = DrySkateModel.buildIcsEvent({ window: st.windows[0], spot: st.spots[0], dtstamp: new Date() });
      }
      // exercise sort toggle + reality-check anchor
      document.querySelector('[data-sort="score"]').click();
      const scoreTitle = document.getElementById('windowsTitle').textContent;
      document.querySelector('[data-sort="soonest"]').click();
      const soonestTitle = document.getElementById('windowsTitle').textContent;
      const anchorBtn = document.getElementById('anchorBtn');
      const anchorBefore = anchorBtn.hidden ? null : anchorBtn.textContent;
      if (!anchorBtn.hidden) anchorBtn.click();
      const anchorActive = anchorBtn.hidden ? null : anchorBtn.textContent;
      if (!anchorBtn.hidden) anchorBtn.click(); // clear back to model
      // restore defaults so the screenshots show the standard view
      document.querySelector('[data-avail="afterwork"]').click();
      document.querySelector('[data-surface="track"]').click();
      document.querySelector('[data-duration="2"]').click();
      return {
        sheetOpen, detail, allDayCards, meta, scoreTitle, soonestTitle, anchorBefore, anchorActive,
        icsOk: ics ? ics.startsWith('BEGIN:VCALENDAR\\r\\n') && ics.endsWith('END:VCALENDAR\\r\\n') : null
      };
    })()`);

    const shots = [];
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      const shoot = async (name, w, h, mobile) => {
        await client.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile });
        await sleep(300);
        const { data } = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const file = path.join(screenshotDir, name);
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        shots.push(file);
      };
      await shoot('mobile.png', 390, 844, true);
      await evaluate(`document.querySelector('#timeline').scrollIntoView(); document.querySelector('#timeline button.hp:not(.hp-past)')?.click(); true`);
      await shoot('mobile-timeline.png', 390, 844, true);
      await evaluate(`document.getElementById('hourClose').click(); window.scrollTo(0, 0); true`);
      await shoot('desktop.png', 1280, 900, false);
    }

    await sleep(300); // let late console messages arrive
    return { rendered, info, interaction, errors, console: consoleLines, screenshots: shots };
  } finally {
    if (client) client.close();
    proc.kill('SIGKILL');
    await sleep(200);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

module.exports = { runBrowserCheck, findChrome };

if (require.main === module) {
  runBrowserCheck({ screenshotDir: process.argv[2] }).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.errors && r.errors.length ? 1 : 0);
  }, (e) => { console.error(e); process.exit(1); });
}
