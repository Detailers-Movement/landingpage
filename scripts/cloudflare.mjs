// Cloudflare part of setup: log in (or sign up), pick the account, deploy the Worker, store the token, check it.
// Every wrangler failure is matched against known causes so setup can say what to do in plain words.
// Short network or server errors are retried; an expired login is renewed once.
import { readFileSync, writeFileSync } from 'node:fs';
import { PATHS, ask, bold, choose, confirm, dim, fail, ok, p, readToml, sleep, tomlGet, warn, wrangler } from './lib.mjs';

const CONFIG = ['--config', PATHS.toml];
const SIGN_UP = 'https://dash.cloudflare.com/sign-up';
const dash = (acc) => `https://dash.cloudflare.com/${acc?.id || ''}`;

// Known causes, checked in order; the first match wins.
// retry: worth trying again by itself. relogin: log out, log in again, try again.
// local: the problem is on this machine or its network, so opening a login page would not help.
const CAUSES = [
  {
    id: 'missing',
    local: true,
    test: (out, code) => code === 127 || /is not recognized as an internal|command not found|Cannot find module/i.test(out),
    hint: () => 'Không chạy được wrangler. Chạy: npm install, rồi chạy lại setup.',
  },
  {
    id: 'node',
    local: true,
    test: /requires (at least )?Node|Node\.js v?\d+[\d.]* is not supported|Unsupported engine/i,
    hint: () => 'Node.js trên máy quá cũ cho wrangler. Cài bản LTS mới ở https://nodejs.org, mở terminal mới, rồi chạy lại.',
  },
  {
    id: 'cert',
    local: true,
    test: /self[- ]signed|unable to get local issuer|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|ERR_TLS_CERT/i,
    hint: () =>
      'Mạng hoặc phần mềm diệt virus đang chặn kết nối HTTPS tới Cloudflare (mạng công ty, Kaspersky/Avast/ESET quét HTTPS). ' +
      'Đổi sang mạng khác (vd. 4G điện thoại) hoặc tắt tính năng quét HTTPS, rồi chạy lại.',
  },
  {
    id: 'network',
    local: true,
    retry: true,
    test: /fetch failed|ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|Connect Timeout|UND_ERR_/i,
    hint: () => 'Không kết nối được tới Cloudflare. Kiểm tra Internet, tắt VPN/proxy, rồi chạy lại.',
  },
  {
    id: 'busy',
    local: true,
    retry: true,
    test: /Too Many Requests|rate.?limit|Internal Server Error|Service Unavailable|Bad Gateway|Gateway Time-?out/i,
    hint: () => 'Cloudflare đang quá tải hoặc lỗi tạm thời. Đợi vài phút rồi chạy lại. Tình trạng: https://www.cloudflarestatus.com',
  },
  {
    id: 'email',
    test: /verify your account's email|email_verification_required/i,
    hint: () =>
      'Email tài khoản Cloudflare chưa được xác minh. Mở hộp thư, bấm link xác minh của Cloudflare ' +
      '(không thấy thì vào dash.cloudflare.com để gửi lại), rồi chạy lại.',
  },
  {
    id: 'subdomain',
    test: /workers\.dev subdomain|workers\/onboarding/i,
    hint: (acc) => `Tài khoản chưa có subdomain workers.dev. Mở ${dash(acc)}/workers/onboarding, chọn một tên, rồi chạy lại.`,
  },
  {
    id: 'accounts',
    test: /More than one account/i,
    hint: () => 'Email này có nhiều tài khoản Cloudflare. Xoá dòng account_id trong worker/wrangler.toml rồi chạy lại để chọn.',
  },
  {
    id: 'auth',
    relogin: true,
    test: /Authentication error|\[code: 10000\]|not authenticated|not logged in|token.{0,40}expired|Invalid (access|API) token|set a CLOUDFLARE_API_TOKEN/i,
    hint: () => 'Phiên đăng nhập Cloudflare hết hạn hoặc không hợp lệ. Chạy: npx wrangler logout, rồi chạy lại setup để đăng nhập lại.',
  },
  {
    id: 'permission',
    test: /\[code: 10001\]|not authori[sz]ed|Unauthorized|permission denied|Forbidden/i,
    hint: (acc) =>
      `Tài khoản đang đăng nhập không được tạo Worker trong "${acc?.name || 'tài khoản đã chọn'}". ` +
      'Nhờ chủ tài khoản cấp quyền (Manage Account › Members, vai trò Administrator hoặc Workers Admin), ' +
      'hoặc chạy npx wrangler logout và đăng nhập tài khoản khác.',
  },
  {
    id: 'limit',
    test: /\[code: 10037\]|exceeded.{0,40}(limit|number of)|maximum number of (scripts|workers)/i,
    hint: (acc) => `Tài khoản đã đủ số Worker tối đa (gói Free: 100). Xoá Worker không dùng ở ${dash(acc)}/workers-and-pages, rồi chạy lại.`,
  },
  {
    id: 'name',
    test: /\[code: 10016\]|invalid.{0,30}(script|worker) name/i,
    hint: () => 'Tên Worker không hợp lệ. Sửa dòng name trong worker/wrangler.toml: chỉ chữ thường, số và dấu -, tối đa 63 ký tự.',
  },
];

function explain(res) {
  const out = res.out || '';
  return CAUSES.find((c) => (typeof c.test === 'function' ? c.test(out, res.code) : c.test.test(out))) || null;
}

/** Stop setup with the cause, the fix and (when wrangler's output was hidden) its last lines. */
function cfFail(title, res, acc, { shown = false, secret } = {}) {
  const cause = res.cause ?? explain(res);
  const lines = [title];
  lines.push(
    cause
      ? `  Cách sửa: ${cause.hint(acc)}`
      : '  Chưa rõ nguyên nhân. Chạy lại setup. Vẫn lỗi thì gửi file log mới nhất trong thư mục .wrangler\\logs ' +
          '(Windows: C:\\Users\\<tên>\\.wrangler\\logs, Mac: ~/.wrangler/logs) cho người hỗ trợ.',
  );
  if (!shown && res.out) {
    let out = res.out;
    if (secret) out = out.split(secret).join('***');
    const tail = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-8);
    if (tail.length) lines.push(dim('  Wrangler báo:'), ...tail.map((l) => dim(`    ${l}`)));
  }
  fail(lines.join('\n'));
}

/** Run a wrangler step; retry short network/server errors, renew an expired login once. */
async function attempt(label, fn) {
  let relogged = false;
  for (let i = 1; ; i++) {
    const res = await fn();
    if (res.code === 0) return res;
    const cause = explain(res);
    if (cause?.retry && i <= 3) {
      warn(`${label}: lỗi mạng/máy chủ tạm thời, thử lại lần ${i}/3...`);
      await sleep(3000 * i);
      continue;
    }
    if (cause?.relogin && !relogged) {
      relogged = true;
      warn('Phiên đăng nhập Cloudflare hết hạn, đăng nhập lại...');
      await wrangler(['logout'], { capture: true, echo: false });
      await login();
      continue;
    }
    return { ...res, cause };
  }
}

/** The wrangler that npm installed needs a newer Node than setup itself. Check before using it. */
export function checkNodeForWrangler() {
  let range = '';
  try {
    range = JSON.parse(readFileSync(p('node_modules', 'wrangler', 'package.json'), 'utf8')).engines?.node || '';
  } catch {
    return;
  }
  const need = range.match(/(\d+)(?:\.(\d+))?/);
  if (!need) return;
  const [major, minor] = process.versions.node.split('.').map(Number);
  const nMajor = Number(need[1]);
  const nMinor = Number(need[2] || 0);
  if (major > nMajor || (major === nMajor && minor >= nMinor)) return;
  fail(
    `Wrangler (Cloudflare CLI) cần Node.js ${nMajor}.${nMinor} trở lên, máy đang có ${process.versions.node}.\n` +
      '  Cài bản LTS mới ở https://nodejs.org, mở terminal mới, rồi chạy lại npm run setup.',
  );
}

async function whoami() {
  const res = await wrangler(['whoami', '--json'], { capture: true, echo: false });
  try {
    const me = JSON.parse(res.out.slice(res.out.indexOf('{')));
    if (me.loggedIn) return { me, res };
  } catch {}
  return { me: null, res };
}

async function login() {
  console.log('  Mở trình duyệt để đăng nhập Cloudflare, rồi bấm Allow.');
  console.log(dim('  Trình duyệt không tự mở: copy link wrangler in ra bên dưới, dán vào trình duyệt.'));
  await wrangler(['login']);
  const { me, res } = await whoami();
  if (me) return me;
  if (explain(res)?.local) cfFail('Đăng nhập Cloudflare không thành công.', res);
  fail(
    'Đăng nhập Cloudflare không thành công. Thường do một trong các lý do:\n' +
      '    - Chưa bấm Allow trên trang Cloudflare, hoặc bấm Deny\n' +
      '    - Sau khi bấm Allow, trang báo "This site can\'t be reached": tường lửa/VPN/diệt virus chặn localhost:8976. Tắt rồi thử lại\n' +
      '    - Đóng trình duyệt hoặc chờ quá lâu trước khi bấm Allow\n' +
      '  Chạy lại npm run setup.',
  );
}

/** First run on this machine: help someone without a Cloudflare account make one before logging in. */
async function signUpIfNeeded() {
  if (await confirm('Đã có tài khoản Cloudflare chưa?', { env: 'SETUP_CF_HAS_ACCOUNT' })) return;
  console.log(
    `  Tạo tài khoản miễn phí (không cần thẻ):\n` +
      `    1. Mở ${bold(SIGN_UP)}, đăng ký bằng email\n` +
      '    2. Mở hộp thư, bấm link xác minh của Cloudflare (bắt buộc, chưa xác minh thì không deploy được)\n' +
      '    3. Quay lại đây',
  );
  await ask('Xong thì bấm Enter để đăng nhập', { env: 'SETUP_CF_SIGNED_UP' });
}

/** Log in if needed and return { me, acc }: the user and the Cloudflare account to deploy into. */
export async function cloudflareAccount() {
  let { me, res } = await whoami();
  if (!me) {
    // No network is not "logged out": a login page would not help.
    if (explain(res)?.local) cfFail('Không kiểm tra được đăng nhập Cloudflare.', res);
    await signUpIfNeeded();
    me = await login();
  }

  const accounts = me.accounts || [];
  if (!accounts.length) {
    fail(
      `Đã đăng nhập Cloudflare (${me.email || 'không rõ email'}) nhưng chưa có tài khoản nào dùng được.\n` +
        '  Tài khoản vừa tạo: xác minh email, mở https://dash.cloudflare.com một lần, rồi chạy lại.\n' +
        '  Được mời vào tài khoản của người khác: bấm chấp nhận lời mời trong email trước.',
    );
  }

  const saved = tomlGet(readToml(), 'account_id');
  let acc = accounts.find((a) => a.id === saved);
  if (!acc) {
    if (saved) warn(`account_id trong worker/wrangler.toml (${saved}) không thuộc email đang đăng nhập, chọn lại.`);
    if (accounts.length === 1) acc = accounts[0];
    else {
      const i = await choose(
        `Email ${me.email || ''} có ${accounts.length} tài khoản Cloudflare. Deploy Worker vào tài khoản nào?`,
        accounts.map((a) => `${a.name} ${dim(a.id)}`),
        { env: 'SETUP_CF_ACCOUNT' },
      );
      acc = accounts[i];
    }
    // Wrangler cannot ask which account while setup reads its output, so write the choice down.
    // It also keeps `npm run deploy:worker` and `npm run logs` on the same account later.
    if (saved || accounts.length > 1) writeAccountId(acc.id);
  }
  ok(`Đã đăng nhập Cloudflare: ${me.email || '?'} › ${acc.name}`);
  console.log(dim('    Sai tài khoản? Chạy npx wrangler logout rồi chạy lại setup.'));
  return { me, acc };
}

function writeAccountId(id) {
  let toml = readToml();
  const line = `account_id = "${id}"`;
  const re = /^account_id\s*=.*$/m;
  if (re.test(toml)) toml = toml.replace(re, line);
  else {
    const note = '# Tài khoản Cloudflare chứa Worker (setup ghi khi email có nhiều tài khoản)';
    if (/^compatibility_date.*$/m.test(toml)) toml = toml.replace(/^compatibility_date.*$/m, (m) => `${m}\n${note}\n${line}`);
    else toml = toml.replace(/^\[vars\]/m, (m) => `${note}\n${line}\n\n${m}`);
  }
  writeFileSync(PATHS.toml, toml);
}

/** Deploy the Worker and return its workers.dev URL. */
export async function deployWorker(acc) {
  const name = tomlGet(readToml(), 'name');
  const deploy = () => wrangler(['deploy', ...CONFIG], { capture: true });
  let res = await attempt('Deploy Worker', deploy);

  // A new account has no workers.dev subdomain. Wrangler offers to create one, but only when it
  // owns the terminal: run it once more in the open, then deploy again to read the URL.
  if (res.cause?.id === 'subdomain' && process.stdin.isTTY) {
    warn('Tài khoản chưa có subdomain workers.dev. Wrangler sẽ hỏi tạo: gõ y, rồi nhập một tên (vd. tên brand).');
    await wrangler(['deploy', ...CONFIG]);
    res = await attempt('Deploy Worker', deploy);
  }
  if (res.code !== 0) cfFail('Deploy Worker không thành công (log ở trên).', res, acc, { shown: true });

  const urls = res.out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/gi) || [];
  const url = urls.find((u) => u.toLowerCase().startsWith(`https://${name.toLowerCase()}.`)) || urls[0];
  if (!url) {
    fail(
      'Worker đã deploy nhưng Cloudflare không trả link workers.dev.\n' +
        `  Mở ${dash(acc)}/workers/services/view/${name}/production/settings › Domains & Routes › bật workers.dev, rồi chạy lại.`,
    );
  }
  return url;
}

/** Store the GHL token as a Worker secret. */
export async function putSecret(token, acc) {
  const put = () =>
    wrangler(['secret', 'put', 'GHL_TOKEN', ...CONFIG], { input: `${token}\n`, capture: true, echo: false });
  let res = await attempt('Lưu token', put);
  // Right after a first deploy Cloudflare can still answer "Worker not found" for a few seconds.
  for (let i = 0; res.code !== 0 && /10007|not found|does not exist/i.test(res.out) && i < 3; i++) {
    await sleep(4000);
    res = await attempt('Lưu token', put);
  }
  if (res.code !== 0) cfFail('Lưu token lên Cloudflare không thành công.', res, acc, { secret: token });
}

/** Call the live Worker: /health, then the CORS check a landing page triggers before it sends a form. */
export async function checkWorker(url, origins) {
  let healthy = false;
  for (let i = 0; i < 10 && !healthy; i++) {
    healthy = await fetch(`${url}/health`).then((r) => r.ok, () => false);
    if (!healthy) await sleep(3000);
  }
  if (!healthy) {
    warn(
      `Chưa gọi được ${url}/health. Link workers.dev mới có thể mất vài phút.\n` +
        '    Mở link đó trong trình duyệt sau 5 phút. Vẫn không được: mạng có thể chặn workers.dev, thử mạng khác (4G).',
    );
    return;
  }
  ok('Kiểm tra /health: OK');

  const origin = origins.find((o) => !/localhost|127\.0\.0\.1/.test(o));
  if (!origin) return;
  const status = await fetch(`${url}/submit`, {
    method: 'OPTIONS',
    headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' },
  }).then((r) => r.status, () => 0);
  if (status === 204) ok(`Worker nhận form từ ${origin}`);
  else warn(`Worker chưa nhận form từ ${origin} (mã ${status || 'không phản hồi'}). Chạy lại npm run setup để deploy lại.`);
}
