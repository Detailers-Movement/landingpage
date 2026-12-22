#!/usr/bin/env node
/*
 * Head tracking code (Google tag, GTM, Meta Pixel, GHL tracking...), like GHL's
 * Settings › Tracking & scripts › Head tracking code. Each landing page has its own tracking.
 *
 *   npm run tracking                  opens a window (Playwright: Edge/Chrome app mode) with input boxes: pick a landing
 *                                     page, paste its code, Save writes it into that page's <head>
 *   npm run tracking -- window-tint   the same, with that page already picked
 *   npm run tracking -- --sync        only writes templates/head-code.html into every page again
 *
 * Code for one page:    between <!-- tracking:page --> and <!-- tracking:end --> in that page
 * Code for every page:  templates/head-code.html (optional, empty by default)
 * Then put it online like any change: npm run deploy -- "Update tracking"
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  bold, closeReader, cyan, dim, findOuterCopy, listPages, ok, readHeadCode, readPageHeadCode, runInOuterCopy,
  syncHeadCode, warn, writeHeadCode, writePageHeadCode, writeSiteIndex,
} from './lib.mjs';

const PORT = 8100;

/**
 * Open the editor in its own app window (Edge or Chrome app mode: no address bar, no tabs).
 * Resolves when the person presses "Xong", closes the window, or presses Ctrl+C.
 */
export function editTracking({ page } = {}) {
  closeReader();
  const key = randomBytes(16).toString('hex'); // only the page we open can save
  const query = `?key=${key}${page ? `&page=${encodeURIComponent(page)}` : ''}`;

  return new Promise((done) => {
    let app = null; // the Playwright window
    let finished = false;
    let open = 0; // editor windows connected to /events
    let closeTimer;
    const resolve = () => {
      if (finished) return;
      finished = true;
      clearTimeout(closeTimer);
      if (server.listening) server.close();
      server.closeAllConnections?.();
      // "Xong" also closes the window. Wait for it (at most 3 s), so it is gone before the terminal goes on.
      const closing = app ? app.close().catch(() => {}) : null;
      Promise.race([closing, new Promise((r) => setTimeout(r, 3000))]).then(() => done());
    };
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const send = (status, type, body) => {
        res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        res.end(body);
      };
      if (u.searchParams.get('key') !== key) return send(403, 'text/plain; charset=utf-8', 'Mở đúng link mà lệnh in ra.');

      if (req.method === 'GET' && u.pathname === '/') return send(200, 'text/html; charset=utf-8', PAGE);
      // The window keeps this open. When the last window closes, the editor ends (a reload reconnects in time).
      if (req.method === 'GET' && u.pathname === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        res.write(': open\n\n');
        open++;
        clearTimeout(closeTimer);
        req.on('close', () => {
          if (--open === 0) closeTimer = setTimeout(resolve, 4000);
        });
        return;
      }
      if (req.method === 'GET' && u.pathname === '/api') {
        const pages = Object.fromEntries(listPages().map((name) => [name, readPageHeadCode(name)]));
        return send(200, 'application/json', JSON.stringify({ all: readHeadCode(), pages }));
      }
      if (req.method === 'POST' && (u.pathname === '/api' || u.pathname === '/api/done')) {
        let body = '';
        for await (const chunk of req) body += chunk;
        if (u.pathname === '/api/done') {
          send(200, 'application/json', '{"ok":true}');
          return setTimeout(resolve, 300); // let the window show "Đã đóng" first
        }
        try {
          const data = JSON.parse(body);
          writeHeadCode(data.all || '');
          const known = new Set(listPages());
          for (const name of known) {
            const page = data.pages && name in data.pages ? data.pages[name] : undefined;
            writePageHeadCode(name, { all: data.all || '', page });
          }
          writeSiteIndex();
          ok(`Đã lưu mã tracking vào ${known.size} trang`);
          return send(200, 'application/json', '{"ok":true}');
        } catch (err) {
          return send(400, 'application/json', JSON.stringify({ ok: false, error: String(err.message) }));
        }
      }
      send(404, 'text/plain', 'Not found');
    });

    // Port 8100, or any free port when another editor still holds it.
    let retried = false;
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && !retried) {
        retried = true;
        return server.listen(0, '127.0.0.1');
      }
      warn(err.message);
      resolve();
    });
    server.listen(PORT, '127.0.0.1');
    server.on('listening', async () => {
      const url = `http://localhost:${server.address().port}/${query}`;
      console.log(`\n  Ô nhập mã tracking: ${cyan(url)}`);
      console.log(dim('  Dán code, bấm Lưu, rồi bấm Xong hoặc đóng cửa sổ để quay lại terminal.\n'));
      if (process.env.TRACKING_NO_BROWSER) return;
      app = await openAppWindow(url);
      if (!app) return openBrowser(url);
      app.on('close', resolve); // the window was closed
    });
    process.once('SIGINT', resolve);
  });
}

/**
 * The editor as its own app window, opened with Playwright: Edge or Chrome already on this computer
 * (playwright-core, no browser download), in app mode (no address bar, no tabs) with its own profile
 * folder. Returns the Playwright browser context, or null when it cannot (then: the default browser).
 */
async function openAppWindow(url) {
  let chromium;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    warn('Chưa có playwright-core (chạy npm install): mở bằng trình duyệt mặc định.');
    return null;
  }
  for (const channel of ['msedge', 'chrome']) {
    try {
      const app = await chromium.launchPersistentContext(path.join(os.tmpdir(), 'landingpage-tracking-window'), {
        channel,
        headless: false,
        viewport: null, // the page follows the window size
        args: [`--app=${url}`, '--window-size=960,920'],
        ignoreDefaultArgs: ['--enable-automation'], // no "controlled by automated software" bar
      });
      // Playwright also opens a blank window: keep only the editor.
      for (const p of app.pages()) if (!p.url().startsWith(url.split('?')[0])) await p.close().catch(() => {});
      return app;
    } catch {
      // This browser is not installed: try the next one.
    }
  }
  return null;
}

/** Fallback: a tab in the default browser. */
function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).unref();
  } catch {
    // No browser: the link is printed above.
  }
}

const PAGE = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tracking & scripts</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 system-ui, sans-serif; color: #141820; background: #f4f5f7; }
  main { max-width: 860px; margin: 0 auto; padding: 32px 20px 64px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .sub { color: #5b6472; margin: 0 0 24px; }
  section { background: #fff; border: 1px solid #dde1e6; border-radius: 10px; padding: 20px; margin-bottom: 16px; }
  h2 { font-size: 16px; margin: 0 0 4px; }
  .hint { color: #5b6472; font-size: 13px; margin: 0 0 12px; }
  textarea { width: 100%; min-height: 180px; padding: 12px; border: 1px solid #c8ced6; border-radius: 8px;
    font: 13px/1.5 ui-monospace, Consolas, monospace; resize: vertical; }
  textarea:focus, select:focus { outline: 2px solid #2563eb; outline-offset: 1px; }
  select { padding: 8px 10px; border: 1px solid #c8ced6; border-radius: 8px; font: inherit; margin-bottom: 12px; min-width: 260px; }
  .bar { display: flex; gap: 12px; align-items: center; position: sticky; bottom: 0; padding: 16px 0; background: #f4f5f7; }
  button { padding: 10px 20px; border-radius: 8px; border: 1px solid #2563eb; background: #2563eb; color: #fff; font: 600 15px system-ui; cursor: pointer; }
  button.ghost { background: #fff; color: #2563eb; }
  #status { color: #5b6472; }
  #status.ok { color: #15803d; } #status.err { color: #b91c1c; }
  code { background: #eef0f3; padding: 1px 5px; border-radius: 4px; font-size: 12px; }
</style>
</head>
<body>
<main>
  <h1>Tracking & scripts</h1>
  <p class="sub">Add third-party tracking and analytics scripts to your landing pages. Code is placed inside <code>&lt;head&gt;</code>.</p>

  <section>
    <h2>Head tracking code của trang</h2>
    <p class="hint">Mỗi landing page có tracking riêng. Chọn trang, dán code của trang đó: Google tag (G-...), Google Tag Manager, Meta Pixel, GHL tracking...</p>
    <select id="page"></select>
    <textarea id="one" spellcheck="false" placeholder="<!-- Google tag (gtag.js) -->&#10;<script async src=&quot;https://www.googletagmanager.com/gtag/js?id=G-...&quot;></script>&#10;..."></textarea>
  </section>

  <section>
    <h2>Dùng chung cho tất cả trang <small style="font-weight:400;color:#5b6472">(tuỳ chọn)</small></h2>
    <p class="hint">Chỉ dùng khi một mã phải có trên mọi trang, kể cả trang tạo sau này. Thường để trống.</p>
    <textarea id="all" spellcheck="false" style="min-height:100px"></textarea>
  </section>

  <div class="bar">
    <button id="save">Lưu</button>
    <button id="done" class="ghost">Xong</button>
    <span id="status"></span>
  </div>
  <p class="hint">Lưu xong, đưa lên mạng: <code>npm run deploy -- "Update tracking"</code></p>
</main>
<script>
(function () {
  var key = new URLSearchParams(location.search).get('key');
  var api = function (p) { return p + '?key=' + key; };
  var data = { all: '', pages: {} };
  var $ = function (id) { return document.getElementById(id); };
  var setStatus = function (text, cls) { $('status').textContent = text; $('status').className = cls || ''; };
  new EventSource(api('/events')); // tells the terminal this window is open
  var dirty = false;
  document.addEventListener('input', function () { dirty = true; });
  window.addEventListener('beforeunload', function (e) { if (dirty) { e.preventDefault(); e.returnValue = ''; } });

  fetch(api('/api')).then(function (r) { return r.json(); }).then(function (d) {
    data = d;
    $('all').value = d.all;
    var names = Object.keys(d.pages);
    $('page').innerHTML = names.length
      ? names.map(function (n) { return '<option value="' + n + '">/' + n + '/</option>'; }).join('')
      : '<option value="">(chưa có trang nào)</option>';
    $('one').disabled = !names.length;
    var wanted = new URLSearchParams(location.search).get('page');
    if (wanted && names.indexOf(wanted) >= 0) $('page').value = wanted;
    $('one').value = names.length ? d.pages[$('page').value] : '';
    $('one').focus();
  });

  $('page').addEventListener('change', function () { $('one').value = data.pages[this.value] || ''; });
  $('one').addEventListener('input', function () { if ($('page').value) data.pages[$('page').value] = this.value; });
  $('all').addEventListener('input', function () { data.all = this.value; setStatus(''); });

  $('save').addEventListener('click', function () {
    setStatus('Đang lưu…');
    fetch(api('/api'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.ok) { dirty = false; setStatus('Đã lưu vào các trang.', 'ok'); } else setStatus('Lỗi: ' + d.error, 'err');
      })
      .catch(function () { setStatus('Không lưu được: cửa sổ terminal đã tắt?', 'err'); });
  });
  $('done').addEventListener('click', function () {
    if (dirty && !confirm('Có thay đổi chưa lưu. Đóng mà không lưu?')) return;
    dirty = false;
    fetch(api('/api/done'), { method: 'POST' }).finally(function () {
      document.body.innerHTML = '<main><h1>Đã đóng</h1><p class="sub">Quay lại terminal. Có thể đóng cửa sổ này.</p></main>';
      window.close();
    });
  });
})();
</script>
</body>
</html>`;

// Run directly: npm run tracking [-- --sync]
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outer = findOuterCopy();
  if (outer) runInOuterCopy(outer, 'tracking.mjs');
  if (process.argv.includes('--sync')) {
    const missing = syncHeadCode();
    ok(`Đã ghi templates/head-code.html vào ${listPages().length - missing.length} trang`);
    for (const name of missing) warn(`sites/${name}/index.html không có </head>: chưa gắn được`);
  } else {
    syncHeadCode(); // every page gets its tracking block, so the editor shows them all
    const page = process.argv.slice(2).find((a) => !a.startsWith('-'));
    if (page && !listPages().includes(page)) warn(`Không có trang sites/${page}/: chọn trang trong danh sách.`);
    await editTracking({ page });
    console.log(`\n  Đưa lên mạng: ${bold('npm run deploy -- "Update tracking"')}\n`);
    process.exit(0);
  }
}
