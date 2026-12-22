// Shared helpers for setup, new-page and dev.
// Node built-ins only, so `npm run setup` works before `npm install`.
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const p = (...parts) => path.join(ROOT, ...parts);
export const PATHS = {
  toml: p('worker', 'wrangler.toml'),
  devVars: p('worker', '.dev.vars'),
  quoteForm: p('sites', 'shared', 'js', 'quote-form.js'),
  sites: p('sites'),
  siteIndex: p('sites', 'index.html'),
  pageTemplate: p('templates', 'page'),
  headCode: p('templates', 'head-code.html'),
  state: p('.setup-state.json'),
};

const WIN = process.platform === 'win32';
export const NPM = WIN ? 'npm.cmd' : 'npm';
export const NPX = WIN ? 'npx.cmd' : 'npx';
// Wrangler 4.17x prints a yellow "WARNING: USE `cf`" banner on every command. It is advice, not an
// error, but people read it as setup failing. Wrangler still does everything here, so hide it.
process.env.WRANGLER_HIDE_BANNER ??= 'true';

// ---------- Terminal output ----------

const color = (code) => (s) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const bold = color('1');
export const dim = color('2');
export const green = color('32');
export const yellow = color('33');
export const red = color('31');
export const cyan = color('36');

export const step = (n, total, title) => console.log(`\n${bold(cyan(`[${n}/${total}]`))} ${bold(title)}`);
export const ok = (msg) => console.log(`  ${green('✓')} ${msg}`);
export const warn = (msg) => console.log(`  ${yellow('!')} ${msg}`);
let failHint = '';
/** Text printed after every failure, e.g. how to continue. */
export const setFailHint = (text) => {
  failHint = text;
};
export function fail(msg) {
  console.error(`\n${red('✗')} ${msg}\n`);
  if (failHint) console.error(`${failHint}\n`);
  process.exit(1);
}
// A crash (network down, a bug) gets the same hint instead of a bare stack trace.
process.on('uncaughtException', (err) => fail(`Lỗi không lường trước: ${err?.stack || err}`));

// ---------- Questions ----------
// Each question can be answered ahead of time with an env var (for scripted runs).

// terminal: false keeps the terminal in its normal line mode: the terminal itself handles typing,
// Backspace and Vietnamese input (Unikey/Telex sends Backspace + the new letter). In readline's own
// raw mode those keystrokes were sometimes lost on Windows.
let rl;
const reader = () => (rl ??= createInterface({ input: process.stdin, output: process.stdout, terminal: false }));
export function closeReader() {
  rl?.close();
  rl = undefined;
  // An open reader keeps reading the keyboard. Release it, so a command run next (wrangler, gh,
  // npm) gets every keystroke instead of sharing them with this process.
  if (process.stdin.isTTY && process.stdin.isRaw) process.stdin.setRawMode(false);
  process.stdin.pause();
}

export async function ask(question, { def = '', env } = {}) {
  if (env && process.env[env] !== undefined) return process.env[env].trim();
  const hint = def ? dim(` [${def}]`) : '';
  const answer = (await reader().question(`  ${question}${hint}: `)).trim();
  return answer || def;
}

export async function confirm(question, { def = true, env } = {}) {
  const answer = (await ask(`${question} ${dim(def ? '(Y/n)' : '(y/N)')}`, { env })).toLowerCase();
  return answer ? answer.startsWith('y') || answer.startsWith('c') : def;
}

/** Numbered choice. Returns the index of the chosen item. */
export async function choose(question, items, { def = 0, env } = {}) {
  if (!(env && process.env[env] !== undefined)) {
    console.log(`  ${question}`);
    items.forEach((item, i) => console.log(`    ${bold(i)}  ${item}`));
  }
  for (;;) {
    const answer = await ask('Chọn số', { def: String(def), env });
    const byNumber = Number(answer);
    if (Number.isInteger(byNumber) && byNumber >= 0 && byNumber < items.length) return byNumber;
    const byName = items.findIndex((item) => item.toLowerCase() === answer.toLowerCase());
    if (byName >= 0) return byName;
    if (env && process.env[env] !== undefined) fail(`${env}="${answer}" không khớp lựa chọn nào.`);
    warn('Nhập một số trong danh sách.');
  }
}

/** Hidden input (nothing is echoed), for the API token. */
export function askSecret(question, { env } = {}) {
  if (env && process.env[env]) return Promise.resolve(process.env[env].trim());
  closeReader(); // raw mode needs stdin to itself
  const { stdin, stdout } = process;
  if (!stdin.isTTY) fail(`Hãy chạy trong terminal để nhập ${question}${env ? `, hoặc đặt biến môi trường ${env}` : ''}.`);
  stdout.write(`  ${question}: `);
  return new Promise((resolve) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    const onData = (chunk) => {
      for (const ch of chunk.replace(/\x1b\[20[01]~/g, '')) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stdout.write(`${dim('•'.repeat(Math.min(value.length, 12)))}\n`);
          resolve(value.trim());
          return;
        }
        if (ch === '\u0003') {
          stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

// ---------- Processes ----------

/**
 * Run a command. capture: collect stdout+stderr (and still echo unless echo:false).
 * input: text written to the command's stdin (e.g. a secret), then stdin is closed.
 */
export function run(cmd, args, { capture = false, echo = true, input, cwd = ROOT } = {}) {
  // On Windows the command goes through cmd.exe (needed for npm.cmd/npx.cmd), which splits
  // unquoted arguments on spaces: a path like C:\Users\THU HIEN\... would break in two.
  if (WIN) args = args.map(winQuote);
  closeReader();
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: WIN,
      stdio: [input === undefined ? 'inherit' : 'pipe', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'],
    });
    let out = '';
    if (capture) {
      child.stdout.on('data', (d) => {
        out += d;
        if (echo) process.stdout.write(d);
      });
      child.stderr.on('data', (d) => {
        out += d;
        if (echo) process.stderr.write(d);
      });
    }
    if (input !== undefined) child.stdin.end(input);
    child.on('error', (err) => resolve({ code: 127, out: String(err.message) }));
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

// Quote one argument for cmd.exe when it has spaces or shell characters.
function winQuote(arg) {
  const s = String(arg);
  if (s && !/[\s"&|<>^()%!]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export const quiet = (cmd, args) => run(cmd, args, { capture: true, echo: false });
export const wrangler = (args, opts) => run(NPX, ['wrangler', ...args], opts);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Copies inside copies ----------
// Pasting the install command while the terminal is inside a copy puts a new copy inside the old one.
// GitHub Pages only publishes the outer copy's sites/, so work done in an inner copy never shows up.

const isCopy = (dir) => {
  try {
    return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).name === 'landingpage' &&
      existsSync(path.join(dir, 'scripts', 'setup.mjs'));
  } catch {
    return false;
  }
};

/** The outermost copy this one sits inside, or '' when this is the outer copy. */
export function findOuterCopy() {
  let outer = '';
  for (let dir = path.dirname(ROOT); dir !== path.dirname(dir); dir = path.dirname(dir)) if (isCopy(dir)) outer = dir;
  return outer;
}

/** Copies inside this one, as paths relative to it with / separators (e.g. "landingpage/landingpage"). */
export function findInnerCopies(dir = ROOT, rel = '', depth = 0) {
  const found = [];
  if (depth > 4) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || ['node_modules', '.git', '.wrangler'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const sub = rel ? `${rel}/${entry.name}` : entry.name;
    if (isCopy(full)) found.push(sub); // its own inner copies go with it
    else found.push(...findInnerCopies(full, sub, depth + 1));
  }
  return found;
}

/**
 * Keep inner copies out of git (listed in .git/info/exclude, untracked if committed before), so
 * `git add -A` never publishes them. Files on disk are not touched. Returns the inner copies.
 */
export function excludeInnerCopies(root = ROOT) {
  if (!existsSync(path.join(root, '.git'))) return [];
  const inner = findInnerCopies(root);
  const exclude = path.join(root, '.git', 'info', 'exclude');
  for (const rel of inner) {
    const line = `/${rel}/`;
    const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
    if (!current.split(/\r?\n/).includes(line)) {
      mkdirSync(path.dirname(exclude), { recursive: true });
      writeFileSync(exclude, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`);
    }
    spawnSync('git', ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', rel], { cwd: root, stdio: 'ignore' });
  }
  return inner;
}

/** Run this script in the outer copy instead (same arguments), then exit. */
export function runInOuterCopy(outer, script) {
  console.log(`\n  ${yellow('!')} Thư mục này là bản thừa nằm trong ${bold(outer)} (do dán lại lệnh cài đặt).`);
  console.log('    Trang chỉ lên mạng từ bản ngoài, nên lệnh chạy trong bản đó.');
  excludeInnerCopies(outer);
  const r = spawnSync(process.execPath, [path.join(outer, 'scripts', script), ...process.argv.slice(2)], {
    cwd: outer,
    stdio: 'inherit',
  });
  console.log(`\n  Từ giờ mở terminal ở ${bold(outer)} để làm việc.\n`);
  process.exit(r.status ?? 1);
}

// ---------- Setup progress ----------
// Answers and the last finished step, so a setup that stopped on an error continues from there.
// Holds no secret (the token stays in worker/.dev.vars) and is never committed.

export function readState() {
  try {
    return JSON.parse(readFileSync(PATHS.state, 'utf8'));
  } catch {
    return {};
  }
}
export const writeState = (state) => writeFileSync(PATHS.state, `${JSON.stringify(state, null, 2)}\n`);

// ---------- Config files ----------

export const readToml = () => readFileSync(PATHS.toml, 'utf8');

export function tomlGet(text, key) {
  const m = text.match(new RegExp(`^${key}\\s*=\\s*(.*)$`, 'm'));
  if (!m) return '';
  const raw = m[1].trim();
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw.match(/^"(?:[^"\\]|\\.)*"/)[0]);
    } catch {
      return '';
    }
  }
  if (raw.startsWith("'")) return raw.slice(1, raw.indexOf("'", 1));
  return raw.replace(/\s+#.*$/, '');
}

export function tomlSet(text, key, value) {
  const line = `${key} = ${JSON.stringify(value)}`;
  const re = new RegExp(`^${key}\\s*=.*$`, 'm');
  if (re.test(text)) return text.replace(re, () => line);
  return text.replace(/^\[vars\]\s*$/m, (m) => `${m}\n${line}`);
}

const PLACEHOLDER_TOKEN = /x{6,}/i;

export function readDevVars() {
  if (!existsSync(PATHS.devVars)) return {};
  const vars = {};
  for (const line of readFileSync(PATHS.devVars, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
    if (m) vars[m[1]] = m[2].trim().replace(/^"(.*)"$/, '$1');
  }
  if (PLACEHOLDER_TOKEN.test(vars.GHL_TOKEN || '')) delete vars.GHL_TOKEN;
  return vars;
}

export function writeDevVar(key, value) {
  let text = existsSync(PATHS.devVars)
    ? readFileSync(PATHS.devVars, 'utf8')
    : '# Local secrets for `npm run dev`. Never commit this file.\n';
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  text = re.test(text) ? text.replace(re, () => line) : `${text.replace(/\n?$/, '\n')}${line}\n`;
  writeFileSync(PATHS.devVars, text, { mode: 0o600 });
}

export function setWorkerUrl(url) {
  const js = readFileSync(PATHS.quoteForm, 'utf8');
  const next = js.replace(/var WORKER_URL = '[^']*';/, () => `var WORKER_URL = '${url}';`);
  if (next === js && !js.includes(`'${url}'`)) fail('Không tìm thấy dòng WORKER_URL trong sites/shared/js/quote-form.js');
  writeFileSync(PATHS.quoteForm, next);
}

// ---------- GoHighLevel ----------

export async function ghl(token, method, apiPath, body) {
  const base = process.env.GHL_API_BASE || 'https://services.leadconnectorhq.com';
  try {
    const res = await fetch(base + apiPath, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Version: '2021-07-28',
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
  } catch (err) {
    return { ok: false, status: 0, data: { message: err.message } };
  }
}

// ---------- Pages ----------

export function slug(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

const escHtml = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** Landing page folders in sites/ (every folder with an index.html, except shared/). */
export function listPages() {
  if (!existsSync(PATHS.sites)) return [];
  return readdirSync(PATHS.sites)
    .filter((name) => name !== 'shared' && !name.startsWith('.') && !name.startsWith('_'))
    .filter((name) => existsSync(path.join(PATHS.sites, name, 'index.html')))
    .sort();
}

/** Copy templates/page to sites/<name>/ and fill in the service and phone. */
export function createPage(name, service, phone, brand) {
  const dir = path.join(PATHS.sites, name);
  if (existsSync(dir)) fail(`sites/${name}/ đã có. Chọn tên khác.`);
  cpSync(PATHS.pageTemplate, dir, { recursive: true });

  const tel = phone.replace(/[^\d+]/g, '');
  const fill = (text) => {
    if (!phone) text = text.replace(/ · <a href="tel:\{\{PHONE_TEL\}\}">\{\{PHONE\}\}<\/a>/g, '');
    return text
      .replaceAll('{{BRAND}}', escHtml(brand || tomlGet(readToml(), 'BRAND_NAME') || 'Your Business'))
      .replaceAll('{{SERVICE}}', escHtml(service))
      .replaceAll('{{PHONE_TEL}}', escHtml(tel))
      .replaceAll('{{PHONE}}', escHtml(phone));
  };
  const walk = (folder) => {
    for (const entry of readdirSync(folder)) {
      const file = path.join(folder, entry);
      if (statSync(file).isDirectory()) walk(file);
      else if (/\.(html|css|js)$/.test(entry)) writeFileSync(file, fill(readFileSync(file, 'utf8')));
    }
  };
  walk(dir);
  writePageHeadCode(name, { all: readHeadCode() });
  writeSiteIndex();
  return dir;
}

// ---------- Head tracking code ----------
// Like GHL's "Head tracking code": code for every page lives in templates/head-code.html, code for one
// page lives in that page. Both are written between these markers, just before </head>.
// Edit them with `npm run tracking` (a page with input boxes), or by hand between the markers.

const HEAD_ALL = '<!-- tracking:all (every page, edit with npm run tracking) -->';
const HEAD_PAGE = '<!-- tracking:page (this page only) -->';
const HEAD_END = '<!-- tracking:end -->';
const HEAD_BLOCK = /[ \t]*<!-- tracking:all[^>]*-->([\s\S]*?)<!-- tracking:page[^>]*-->([\s\S]*?)<!-- tracking:end -->(?:\r?\n)?/;

const trimCode = (code) => String(code ?? '').replace(/\r\n/g, '\n').trim();

export function readHeadCode() {
  return existsSync(PATHS.headCode) ? trimCode(readFileSync(PATHS.headCode, 'utf8')) : '';
}

export function writeHeadCode(code) {
  writeFileSync(PATHS.headCode, `${trimCode(code)}\n`);
}

/** The code in a page's own tracking:page block ('' when it has none). */
export function readPageHeadCode(name) {
  const html = readFileSync(path.join(PATHS.sites, name, 'index.html'), 'utf8');
  return trimCode(html.match(HEAD_BLOCK)?.[2]);
}

/**
 * Rewrite a page's tracking block. all: code for every page; page: this page's own code
 * (left as it is when undefined). Adds the block before </head> when the page has none.
 */
export function writePageHeadCode(name, { all, page } = {}) {
  const file = path.join(PATHS.sites, name, 'index.html');
  const html = readFileSync(file, 'utf8');
  const current = html.match(HEAD_BLOCK);
  const allCode = trimCode(all ?? current?.[1]);
  const pageCode = trimCode(page ?? current?.[2]);
  const eol = html.includes('\r\n') ? '\r\n' : '\n'; // keep the file's own line endings (Windows: CRLF)
  const block = [HEAD_ALL, allCode, HEAD_PAGE, pageCode, HEAD_END]
    .filter((s, i) => s || i % 2 === 0)
    .join('\n')
    .replace(/\n/g, eol) + eol;
  let next;
  if (current) next = html.replace(HEAD_BLOCK, () => block);
  else if (/<\/head>/i.test(html)) next = html.replace(/<\/head>/i, (m) => `${block}${m}`);
  else return false;
  if (next !== html) writeFileSync(file, next);
  return true;
}

/** Write the shared code into every page; pages keep their own code. Returns pages without </head>. */
export function syncHeadCode() {
  const all = readHeadCode();
  return listPages().filter((name) => !writePageHeadCode(name, { all }));
}


/** Rebuild sites/index.html: an internal, noindex list of every landing page. */
export function writeSiteIndex() {
  const items = listPages()
    .map((name) => {
      const html = readFileSync(path.join(PATHS.sites, name, 'index.html'), 'utf8');
      const title = (html.match(/<title>([^<]*)<\/title>/i)?.[1] || name).trim();
      return `      <li><a href="${name}/">${title}</a> <code>/${name}/</code></li>`;
    })
    .join('\n');
  writeFileSync(
    PATHS.siteIndex,
    `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Landing pages</title>
<style>
  body { margin: 0 auto; max-width: 720px; padding: 48px 20px; font: 16px/1.6 system-ui, sans-serif; color: #141820; }
  li { margin: 6px 0; }
  code { color: #5b6472; font-size: 0.875em; }
</style>
</head>
<body>
  <h1>Landing pages</h1>
  <!-- Rebuilt on every deploy from the folders in sites/. Do not edit by hand. -->
  <ul>
${items || '      <li>No pages yet. Run <code>npm run new-page</code>.</li>'}
  </ul>
</body>
</html>
`,
  );
}
