#!/usr/bin/env node
/*
 * One-command setup: GoHighLevel -> Cloudflare Worker -> GitHub Pages.
 *
 *   npm run setup                 everything
 *   npm run setup -- --no-github  skip GitHub (push and turn on Pages yourself)
 *   npm run setup -- --no-deploy  only write config, publish nothing (to try it with `npm run dev`)
 *
 * Safe to run again: it keeps what is already set and shows it as the default answer.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  NPM, PATHS, ROOT, ask, askSecret, bold, choose, closeReader, confirm, createPage, cyan, dim, fail, ghl,
  listPages, ok, p, quiet, readDevVars, readToml, run, setWorkerUrl, sleep, slug, step, tomlGet, tomlSet,
  warn, wrangler, writeDevVar, writeSiteIndex, yellow,
} from './lib.mjs';

const flags = new Set(process.argv.slice(2));
const DEPLOY = !flags.has('--no-deploy');
const GITHUB = DEPLOY && !flags.has('--no-github');
const TOTAL = 6;

const SCOPES = 'View/Edit Contacts, View/Edit Opportunities, View/Edit Custom Fields, View Locations';

console.log(`\n${bold('Landing pages + GoHighLevel: setup')}`);
console.log(dim('Cần có: Location ID và token GHL (Private Integration). Xem README, mục "Trước khi chạy".'));

// Running the install command again from inside a copy puts a new copy inside the old one. Stop that early.
for (let dir = path.dirname(ROOT); dir !== path.dirname(dir); dir = path.dirname(dir)) {
  let name = '';
  try {
    name = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).name;
  } catch {}
  if (name === 'landingpage' && existsSync(path.join(dir, 'scripts', 'setup.mjs'))) {
    fail(
      `Thư mục này nằm trong một bản landingpage khác:\n    ${dir}\n` +
        '  Lệnh cài đặt đã bị chạy lại từ bên trong bản cũ. Cách sửa:\n' +
        `    1. Xóa bản cũ: ${dir}\n` +
        '    2. Mở terminal ở thư mục bên ngoài (vd. Documents), chạy lại lệnh cài đặt một lần.',
    );
  }
}

// ---------------------------------------------------------------- 1. Dependencies
step(1, TOTAL, 'Cài thư viện');
if (Number(process.versions.node.split('.')[0]) < 18) fail('Cần Node.js 18 trở lên: https://nodejs.org');
if (!existsSync(p('node_modules', 'wrangler'))) {
  const r = await run(NPM, ['install', '--no-fund', '--no-audit']);
  if (r.code) fail('npm install không thành công. Xem lỗi ở trên.');
}
ok('Đã có wrangler (Cloudflare CLI)');

// ---------------------------------------------------------------- 2. GoHighLevel
step(2, TOTAL, 'GoHighLevel');
let toml = readToml();

const location = await ask('Location ID', { def: tomlGet(toml, 'GHL_LOCATION_ID'), env: 'SETUP_LOCATION' });
if (!/^[A-Za-z0-9]{10,}$/.test(location)) {
  fail('Location ID không hợp lệ. Lấy trong thanh địa chỉ GHL: app.gohighlevel.com/v2/location/<ID>/...');
}

let token = readDevVars().GHL_TOKEN || '';
if (token && !(await confirm('Dùng token đã lưu trong worker/.dev.vars?', { env: 'SETUP_REUSE_TOKEN' }))) token = '';
if (!token) token = await askSecret('Token GHL (pit-..., không hiện khi gõ)', { env: 'GHL_TOKEN' });
if (!token) fail('Chưa nhập token.');

const pipelinesRes = await ghl(token, 'GET', `/opportunities/pipelines?locationId=${encodeURIComponent(location)}`);
if (pipelinesRes.status === 401 || pipelinesRes.status === 403) {
  fail(
    `GHL từ chối token (${pipelinesRes.status}: ${pipelinesRes.data.message || 'unauthorized'}).\n` +
      `  Kiểm tra: token đúng sub-account có Location ID ${location}, và có scope: ${SCOPES}.`,
  );
}
if (!pipelinesRes.ok) fail(`GHL trả lỗi ${pipelinesRes.status}: ${JSON.stringify(pipelinesRes.data)}`);
ok('Token và Location ID hợp lệ');

writeDevVar('GHL_TOKEN', token);
ok('Đã lưu token vào worker/.dev.vars (file này không bao giờ được commit)');

// Brand name = the sub-account's name in GHL. It names the repo, the Worker, the folder and the pages.
const locationRes = await ghl(token, 'GET', `/locations/${encodeURIComponent(location)}`);
const ghlBrand = (locationRes.ok && locationRes.data.location?.name) || '';
let brand = ghlBrand || process.env.SETUP_BRAND || '';
if (ghlBrand) ok(`Brand trên GHL: ${bold(brand)}`);
else {
  brand = await ask('Tên brand, đúng như tên sub-account trên GHL', { def: tomlGet(toml, 'BRAND_NAME'), env: 'SETUP_BRAND' });
  warn('Token thiếu scope View Locations nên không tự lấy được tên brand. Thêm scope để setup tự lấy.');
}
if (!slug(brand)) fail('Cần tên brand.');
const brandSlug = slug(brand);

const pipelines = pipelinesRes.data.pipelines || [];
let pipeline = '';
if (!pipelines.length) {
  warn('Sub-account chưa có pipeline: lead chỉ thành contact + note. Tạo pipeline trong GHL rồi chạy lại setup.');
} else {
  const names = pipelines.map((x) => x.name);
  const current = names.findIndex((n) => n === tomlGet(toml, 'GHL_PIPELINE'));
  const i = await choose('Lead mới vào pipeline nào?', ['Không tạo opportunity', ...names], {
    def: current >= 0 ? current + 1 : 1,
    env: 'SETUP_PIPELINE',
  });
  if (i > 0) {
    pipeline = names[i - 1];
    const stages = [...(pipelines[i - 1].stages || [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    ok(`Pipeline "${pipeline}", stage đầu tiên "${stages[0]?.name ?? '?'}"`);
  }
}

const fieldsRes = await ghl(token, 'GET', `/locations/${encodeURIComponent(location)}/customFields?model=contact`);
if (fieldsRes.ok) ok('Custom field Year Make Model / Zip Code / Preferred Date: Worker tự tạo nếu chưa có');
else warn('Token thiếu scope Custom Fields: xe, ZIP, ngày chỉ nằm trong note. Thêm scope rồi chạy lại setup.');

// ---------------------------------------------------------------- 3. GitHub
step(3, TOTAL, 'GitHub');
let gh = null; // { owner, repo, hasRemote }
if (!GITHUB) {
  warn(`Bỏ qua (${flags.has('--no-deploy') ? '--no-deploy' : '--no-github'}).`);
} else if ((await quiet('gh', ['auth', 'status'])).code !== 0) {
  warn('Chưa có GitHub CLI hoặc chưa đăng nhập. Cài: https://cli.github.com, chạy "gh auth login", rồi chạy lại setup.');
  warn('Lần này bỏ qua GitHub: Worker vẫn được deploy.');
} else {
  const remote = (await quiet('git', ['remote', 'get-url', 'origin'])).out.trim();
  const m = remote.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (m) {
    gh = { owner: m[1], repo: m[2], hasRemote: true };
    ok(`Dùng repo có sẵn: ${gh.owner}/${gh.repo}`);
  } else {
    // Owner: your account or one of your organizations (an organization is the default).
    const login = (await quiet('gh', ['api', 'user', '--jq', '.login'])).out.trim();
    const orgs = (await quiet('gh', ['api', 'user/orgs', '--jq', '.[].login'])).out.split('\n').map((s) => s.trim()).filter(Boolean);
    const owners = [login, ...orgs];
    const owner = owners[await choose('Tạo repo ở đâu?', owners, { def: orgs.length ? 1 : 0, env: 'SETUP_OWNER' })];
    const repo = slug(await ask('Tên repo GitHub mới (public)', { def: brandSlug, env: 'SETUP_REPO' }));
    if (!repo) fail('Tên repo không hợp lệ.');
    gh = { owner, repo, hasRemote: false };
  }
  ok(`Landing page sẽ ở ${cyan(`https://${gh.owner.toLowerCase()}.github.io/${gh.repo}/`)}`);
}

// ---------------------------------------------------------------- 4. Worker config
step(4, TOTAL, 'Cấu hình Worker');
const origins = new Set(
  ['http://localhost:8000', ...tomlGet(toml, 'ALLOWED_ORIGINS').split(',')].map((s) => s.trim()).filter(Boolean),
);
if (gh) origins.add(`https://${gh.owner.toLowerCase()}.github.io`);
const domain = await ask('Tên miền riêng của landing page, nếu có (vd. https://www.mybrand.com, bỏ trống nếu không)', {
  env: 'SETUP_DOMAIN',
});
if (domain) {
  try {
    origins.add(new URL(/^https?:\/\//.test(domain) ? domain : `https://${domain}`).origin);
  } catch {
    warn(`Bỏ qua tên miền không hợp lệ: ${domain}`);
  }
}

const workerName = `${slug(gh?.repo || brandSlug)}-quotes`.slice(0, 63);
const pipelineChanged = pipeline !== tomlGet(toml, 'GHL_PIPELINE');
toml = tomlSet(toml, 'name', workerName);
toml = tomlSet(toml, 'BRAND_NAME', brand);
toml = tomlSet(toml, 'GHL_LOCATION_ID', location);
toml = tomlSet(toml, 'ALLOWED_ORIGINS', [...origins].join(','));
toml = tomlSet(toml, 'GHL_PIPELINE', pipeline);
if (pipelineChanged) toml = tomlSet(toml, 'GHL_STAGE', '');
writeFileSync(PATHS.toml, toml);
ok(`Đã ghi worker/wrangler.toml (Worker "${workerName}", domain: ${[...origins].join(', ')})`);

// ---------------------------------------------------------------- 5. Cloudflare
step(5, TOTAL, 'Cloudflare Worker');
let workerUrl = '';
if (!DEPLOY) {
  warn('Bỏ qua (--no-deploy). Chạy thử trên máy: npm run dev');
} else {
  const who = await wrangler(['whoami'], { capture: true, echo: false });
  if (who.code !== 0 || /not authenticated|not logged in/i.test(who.out)) {
    console.log('  Mở trình duyệt để đăng nhập Cloudflare (tạo tài khoản miễn phí nếu chưa có)...');
    if ((await wrangler(['login'])).code !== 0) fail('Đăng nhập Cloudflare không thành công.');
  }
  ok('Đã đăng nhập Cloudflare');

  const deploy = await wrangler(['deploy', '--config', PATHS.toml], { capture: true });
  workerUrl = deploy.out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0] || '';
  if (deploy.code !== 0 || !workerUrl) {
    fail(
      'Deploy Worker không thành công (xem log ở trên).\n' +
        '  Tài khoản Cloudflare mới: vào dash.cloudflare.com › Workers & Pages một lần để tạo subdomain workers.dev, rồi chạy lại.',
    );
  }
  ok(`Worker đã chạy: ${workerUrl}`);

  const secret = await wrangler(['secret', 'put', 'GHL_TOKEN', '--config', PATHS.toml], {
    input: `${token}\n`,
    capture: true,
    echo: false,
  });
  if (secret.code !== 0) fail(`Lưu token lên Cloudflare không thành công:\n${secret.out}`);
  ok('Đã lưu token lên Cloudflare (secret, không ai đọc lại được)');

  let healthy = false;
  for (let i = 0; i < 10 && !healthy; i++) {
    healthy = await fetch(`${workerUrl}/health`).then((r) => r.ok, () => false);
    if (!healthy) await sleep(2000);
  }
  if (healthy) ok('Kiểm tra /health: OK');
  else warn(`Chưa gọi được ${workerUrl}/health. Link workers.dev mới có thể mất vài phút để chạy.`);

  setWorkerUrl(workerUrl);
  ok('Đã gắn link Worker vào form (sites/shared/js/quote-form.js)');
}

// ---------------------------------------------------------------- 6. First page + GitHub Pages
step(6, TOTAL, 'Landing page');
if (!listPages().length) {
  const service = await ask('Tên dịch vụ cho trang đầu tiên (vd. Ceramic Coating, bỏ trống để làm sau)', {
    env: 'SETUP_SERVICE',
  });
  if (service) {
    const phone = await ask('Số điện thoại hiện dưới form (bỏ trống nếu không có)', { env: 'SETUP_PHONE' });
    createPage(slug(service), service, phone, brand);
    ok(`Đã tạo sites/${slug(service)}/`);
  }
}
writeSiteIndex();
closeReader();

let pagesUrl = '';
if (gh) {
  const git = (args, opts) => run('git', args, opts);
  if (!existsSync(p('.git'))) await git(['init', '-q', '-b', 'main']);
  await git(['add', '-A']);
  const staged = (await quiet('git', ['diff', '--cached', '--name-only'])).out;
  if (/(^|\/)\.dev\.vars$/m.test(staged)) fail('worker/.dev.vars sắp bị commit. Kiểm tra .gitignore. Đã dừng, chưa push gì.');
  if (staged.trim()) {
    const commit = await git(['commit', '-q', '-m', 'Set up landing pages and quote Worker'], { capture: true });
    if (commit.code !== 0) {
      fail('git commit lỗi. Nếu báo thiếu tên/email: git config --global user.name "Tên" && git config --global user.email "email"');
    }
  }

  if (!gh.hasRemote) {
    const created = await run('gh', ['repo', 'create', `${gh.owner}/${gh.repo}`, '--public', '--source', '.', '--remote', 'origin']);
    if (created.code !== 0) fail(`Tạo repo ${gh.owner}/${gh.repo} không thành công (tên đã có?). Chạy lại với tên khác.`);
    ok(`Đã tạo repo https://github.com/${gh.owner}/${gh.repo}`);
  }
  await git(['branch', '-M', 'main']);
  if ((await git(['push', '-u', 'origin', 'main'])).code !== 0) fail('git push không thành công. Xem lỗi ở trên.');
  ok('Đã push lên GitHub');

  const pages = await quiet('gh', ['api', '-X', 'POST', `repos/${gh.owner}/${gh.repo}/pages`, '-f', 'build_type=workflow']);
  if (pages.code === 0 || /already|409/i.test(pages.out)) {
    ok('Đã bật GitHub Pages');
    await quiet('gh', ['workflow', 'run', 'pages.yml', '--ref', 'main', '-R', `${gh.owner}/${gh.repo}`]);
    pagesUrl = `https://${gh.owner.toLowerCase()}.github.io/${gh.repo}/`;
  } else {
    warn(`Chưa bật được Pages tự động. Vào https://github.com/${gh.owner}/${gh.repo}/settings/pages › Source: GitHub Actions.`);
  }
}

// Rename the project folder after the brand, so every name matches GHL.
let folderNote = '';
const folderName = gh?.repo || brandSlug;
const target = path.join(path.dirname(ROOT), folderName);
if (path.basename(ROOT) !== folderName && !existsSync(target)) {
  try {
    renameSync(ROOT, target);
    folderNote =
      `  ${yellow('!')} Thư mục đã đổi tên thành ${bold(folderName)} (cùng tên repo). Terminal vẫn hiện tên cũ.\n` +
      `    Chạy: ${bold(`cd ../${folderName}`)}   VS Code: File › Open Folder › ${folderName}`;
  } catch {
    // Windows cannot rename the folder a terminal is open in. Names elsewhere already match.
  }
}

// ---------------------------------------------------------------- Summary
console.log(`\n${bold('Xong.')} ${dim(`Brand: ${brand}`)}`);
if (pagesUrl) console.log(`  Landing pages:  ${cyan(pagesUrl)} ${dim('(lần đầu mất 1-2 phút)')}`);
if (workerUrl) console.log(`  Worker:         ${workerUrl}`);
console.log(`
  Việc tiếp theo:
    ${bold('npm run new-page')}   thêm landing page (mỗi trang một link)
    ${bold('npm run dev')}        xem thử trên máy: http://localhost:8000
    ${bold('git add -A && git commit -m "..." && git push')}   đưa trang mới lên mạng
  Trong GHL: bật Settings › Objects › Opportunities › Allow Multiple Opportunities per Contact.
`);
if (folderNote) console.log(`${folderNote}\n`);
