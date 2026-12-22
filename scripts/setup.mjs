#!/usr/bin/env node
/*
 * One-command setup: GoHighLevel -> Cloudflare Worker -> GitHub Pages.
 *
 *   npm run setup                 everything
 *   npm run setup -- --no-github  skip GitHub (push and turn on Pages yourself)
 *   npm run setup -- --no-deploy  only write config, publish nothing (to try it with `npm run dev`)
 *   npm run setup -- --restart    ask every question again, even after a run that stopped on an error
 *
 * Safe to run again. After an error it continues from the step that failed: the steps before it are
 * not asked again (answers are kept in .setup-state.json). After a full run it asks everything again,
 * with the current values as default answers.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  NPM, PATHS, ROOT, ask, askSecret, bold, choose, closeReader, confirm, createPage, cyan, dim, fail, ghl,
  listPages, ok, p, quiet, readDevVars, readState, readToml, run, setFailHint, setWorkerUrl, slug, step,
  tomlGet, tomlSet, warn, writeDevVar, writeSiteIndex, writeState, yellow,
} from './lib.mjs';
import { checkNodeForWrangler, checkWorker, cloudflareAccount, deployWorker, putSecret } from './cloudflare.mjs';

const args = process.argv.slice(2);
const flags = new Set(args);
const DEPLOY = !flags.has('--no-deploy');
const GITHUB = DEPLOY && !flags.has('--no-github');
const TOTAL = 6;

const SCOPES = 'View/Edit Contacts, View/Edit Opportunities, View/Edit Custom Fields, View Locations';

console.log(`\n${bold('Landing pages + GoHighLevel: setup')}`);
console.log(dim('Cần có: Location ID và token GHL (Private Integration). Xem README, mục "Trước khi chạy".'));

// ---------------------------------------------------------------- Pasted the install command again?
// After an error the terminal is still inside the copy, so pasting the install command again puts a
// fresh copy inside the old one. Continue the old copy (it has the answers and progress) and drop the
// fresh one, which has nothing in it yet.
let outer = '';
for (let dir = path.dirname(ROOT); dir !== path.dirname(dir); dir = path.dirname(dir)) {
  let name = '';
  try {
    name = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).name;
  } catch {}
  if (name === 'landingpage' && existsSync(path.join(dir, 'scripts', 'setup.mjs'))) {
    outer = dir;
    break;
  }
}
if (outer) {
  const fresh = ['.git', '.setup-state.json', path.join('worker', '.dev.vars')].every((f) => !existsSync(p(f)));
  if (!fresh) {
    fail(
      `Có hai bản landingpage lồng nhau, bản nào cũng đã chạy setup:\n    ${outer}\n    ${ROOT}\n` +
        '  Chọn một bản, mở terminal trong thư mục đó và chạy: npm run setup',
    );
  }
  console.log(`\n  ${yellow('!')} Đã có bản cài trước ở ${bold(outer)}`);
  console.log('    Chạy tiếp setup của bản đó. Bản vừa tải về chưa có gì nên được xóa.');
  process.chdir(outer);
  try {
    rmSync(ROOT, { recursive: true, force: true });
  } catch {}
  const r = spawnSync(process.execPath, [path.join(outer, 'scripts', 'setup.mjs'), ...args], { cwd: outer, stdio: 'inherit' });
  if (existsSync(ROOT)) console.log(dim(`  Thư mục ${ROOT} còn sót lại (Windows không xóa được thư mục terminal đang mở): xóa sau cũng được.\n`));
  if (existsSync(outer)) console.log(`  Terminal đang ở thư mục vừa xóa. Chạy: ${bold(`cd "${outer}"`)}\n`);
  process.exit(r.status ?? 1);
}

// ---------------------------------------------------------------- Progress from an earlier run
// saved.done = last step that finished; saved.finished = the whole run finished.
const saved = flags.has('--restart') ? {} : readState();
let resumeFrom = saved.done && !saved.finished ? saved.done + 1 : 0;
const skip = (n) => resumeFrom > n;
const redoFrom = (n) => {
  if (resumeFrom > n) resumeFrom = n;
};
const state = { ...saved, finished: false };
const save = (n, values = {}) => {
  Object.assign(state, values, { done: n });
  writeState(state);
};

if (resumeFrom) {
  console.log(`\n  ${yellow('!')} Lần trước setup dừng ở bước ${resumeFrom}/${TOTAL}. Các bước trước dùng lại câu trả lời cũ.`);
  console.log(dim('    Muốn trả lời lại từ đầu: npm run setup -- --restart'));
}
setFailHint(
  `  Sửa lỗi ở trên rồi chạy lại: ${bold('npm run setup')}\n` +
    `  ${dim(`(trong thư mục ${ROOT})`)}\n` +
    '  Setup chạy tiếp từ bước bị lỗi. Không cần xóa thư mục, không cần tải lại.',
);

// ---------------------------------------------------------------- 1. Dependencies
step(1, TOTAL, 'Cài thư viện');
if (Number(process.versions.node.split('.')[0]) < 18) fail('Cần Node.js 18 trở lên: https://nodejs.org');
if (!existsSync(p('node_modules', 'wrangler'))) {
  const r = await run(NPM, ['install', '--no-fund', '--no-audit']);
  if (r.code) fail('npm install không thành công. Xem lỗi ở trên.');
}
checkNodeForWrangler();
ok('Đã có wrangler (Cloudflare CLI)');

// ---------------------------------------------------------------- 2. GoHighLevel
step(2, TOTAL, 'GoHighLevel');
let toml = readToml();
let location = '';
let token = readDevVars().GHL_TOKEN || '';
let brand = '';
let pipeline = '';

if (skip(2) && !(token && saved.location && saved.brand)) redoFrom(2); // token file or answers gone
if (skip(2)) {
  ({ location, brand, pipeline = '' } = saved);
  ok(`Đã xong lần trước: ${bold(brand)}, Location ID ${location}${pipeline ? `, pipeline "${pipeline}"` : ''}`);
} else {
  location = await ask('Location ID', { def: saved.location || tomlGet(toml, 'GHL_LOCATION_ID'), env: 'SETUP_LOCATION' });
  if (!/^[A-Za-z0-9]{10,}$/.test(location)) {
    fail('Location ID không hợp lệ. Lấy trong thanh địa chỉ GHL: app.gohighlevel.com/v2/location/<ID>/...');
  }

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
  brand = ghlBrand || process.env.SETUP_BRAND || '';
  if (ghlBrand) ok(`Brand trên GHL: ${bold(brand)}`);
  else {
    brand = await ask('Tên brand, đúng như tên sub-account trên GHL', {
      def: saved.brand || tomlGet(toml, 'BRAND_NAME'),
      env: 'SETUP_BRAND',
    });
    warn('Token thiếu scope View Locations nên không tự lấy được tên brand. Thêm scope để setup tự lấy.');
  }
  if (!slug(brand)) fail('Cần tên brand.');

  const pipelines = pipelinesRes.data.pipelines || [];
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

  save(2, { location, brand, pipeline });
}
const brandSlug = slug(brand);

// ---------------------------------------------------------------- 3. GitHub
step(3, TOTAL, 'GitHub');
let gh = null; // { owner, repo, hasRemote }
const remoteRepo = async () => {
  const remote = (await quiet('git', ['remote', 'get-url', 'origin'])).out.trim();
  const m = remote.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
  return m ? { owner: m[1], repo: m[2], hasRemote: true } : null;
};

// GitHub was skipped last time (no gh login) but is wanted now: ask again, and redo the domains in step 4.
if (skip(3) && GITHUB && !saved.gh) redoFrom(3);
if (skip(3)) {
  gh = GITHUB && saved.gh ? (await remoteRepo()) || { owner: saved.gh.owner, repo: saved.gh.repo, hasRemote: false } : null;
  ok(gh ? `Đã xong lần trước: repo ${gh.owner}/${gh.repo}` : 'Đã xong lần trước: bỏ qua GitHub');
} else {
  if (!GITHUB) {
    warn(`Bỏ qua (${flags.has('--no-deploy') ? '--no-deploy' : '--no-github'}).`);
  } else if ((await quiet('gh', ['auth', 'status'])).code !== 0) {
    warn('Chưa có GitHub CLI hoặc chưa đăng nhập. Cài: https://cli.github.com, chạy "gh auth login", rồi chạy lại setup.');
    warn('Lần này bỏ qua GitHub: Worker vẫn được deploy.');
  } else if ((await ensureWorkflowScope()) && (gh = await remoteRepo())) {
    ok(`Dùng repo có sẵn: ${gh.owner}/${gh.repo}`);
  } else {
    // Owner: your account or one of your organizations (an organization is the default).
    const login = (await quiet('gh', ['api', 'user', '--jq', '.login'])).out.trim();
    const orgs = (await quiet('gh', ['api', 'user/orgs', '--jq', '.[].login'])).out.split('\n').map((s) => s.trim()).filter(Boolean);
    const owners = [login, ...orgs];
    const savedOwner = owners.indexOf(saved.gh?.owner);
    const owner = owners[await choose('Tạo repo ở đâu?', owners, { def: savedOwner >= 0 ? savedOwner : orgs.length ? 1 : 0, env: 'SETUP_OWNER' })];
    const repo = slug(await ask('Tên repo GitHub mới (public)', { def: saved.gh?.repo || brandSlug, env: 'SETUP_REPO' }));
    if (!repo) fail('Tên repo không hợp lệ.');
    gh = { owner, repo, hasRemote: false };
  }
  save(3, { gh: gh && { owner: gh.owner, repo: gh.repo } });
}
if (gh) ok(`Landing page sẽ ở ${cyan(`https://${gh.owner.toLowerCase()}.github.io/${gh.repo}/`)}`);

// ---------------------------------------------------------------- 4. Worker config
step(4, TOTAL, 'Cấu hình Worker');
const origins = new Set(
  ['http://localhost:8000', ...tomlGet(toml, 'ALLOWED_ORIGINS').split(',')].map((s) => s.trim()).filter(Boolean),
);
let workerName = tomlGet(toml, 'name');
if (skip(4)) {
  ok(`Đã xong lần trước: Worker "${workerName}", domain: ${[...origins].join(', ')}`);
} else {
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

  workerName = slug(gh?.repo || brandSlug).slice(0, 63);
  const pipelineChanged = pipeline !== tomlGet(toml, 'GHL_PIPELINE');
  toml = tomlSet(toml, 'name', workerName);
  toml = tomlSet(toml, 'BRAND_NAME', brand);
  toml = tomlSet(toml, 'GHL_LOCATION_ID', location);
  toml = tomlSet(toml, 'ALLOWED_ORIGINS', [...origins].join(','));
  toml = tomlSet(toml, 'GHL_PIPELINE', pipeline);
  if (pipelineChanged) toml = tomlSet(toml, 'GHL_STAGE', '');
  writeFileSync(PATHS.toml, toml);
  ok(`Đã ghi worker/wrangler.toml (Worker "${workerName}", domain: ${[...origins].join(', ')})`);
  save(4);
}

// ---------------------------------------------------------------- 5. Cloudflare
step(5, TOTAL, 'Cloudflare Worker');
let workerUrl = '';
if (skip(5) && DEPLOY && !saved.workerUrl) redoFrom(5); // last run was --no-deploy
if (!DEPLOY) {
  warn('Bỏ qua (--no-deploy). Chạy thử trên máy: npm run dev');
} else if (skip(5)) {
  workerUrl = saved.workerUrl;
  ok(`Đã xong lần trước: ${workerUrl}`);
} else {
  const { acc } = await cloudflareAccount();
  workerUrl = await deployWorker(acc);
  ok(`Worker đã chạy: ${workerUrl}`);
  await putSecret(token, acc);
  ok('Đã lưu token lên Cloudflare (secret, không ai đọc lại được)');
  await checkWorker(workerUrl, [...origins]);

  setWorkerUrl(workerUrl);
  ok('Đã gắn link Worker vào form (sites/shared/js/quote-form.js)');
}
if (!skip(5)) save(5, { workerUrl });

/** Add the "workflow" scope to gh's login when it is missing (opens the browser). Returns true. */
async function ensureWorkflowScope() {
  const scopes = (await quiet('gh', ['auth', 'status', '-h', 'github.com'])).out.match(/Token scopes:\s*(.*)/)?.[1];
  if (scopes === undefined || /workflow/.test(scopes)) return true;
  warn('Login GitHub thiếu quyền "workflow" (cần để đưa file bật GitHub Pages lên). Mở trình duyệt để cấp thêm...');
  const r = await run('gh', ['auth', 'refresh', '-h', 'github.com', '-s', 'workflow']);
  if (r.code !== 0) fail('Chưa cấp được quyền workflow. Chạy: gh auth refresh -h github.com -s workflow');
  return true;
}

// ---------------------------------------------------------------- 6. First page + GitHub Pages
// Every part here is safe to repeat: the page, commit, repo and push are skipped when already done.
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
    if (created.code !== 0) {
      save(2); // next run asks the GitHub questions again, to pick another name
      fail(`Tạo repo ${gh.owner}/${gh.repo} không thành công (tên đã có?). Chạy lại setup và nhập tên khác.`);
    }
    ok(`Đã tạo repo https://github.com/${gh.owner}/${gh.repo}`);
  }
  await git(['branch', '-M', 'main']);
  // Pushing .github/workflows/pages.yml needs the "workflow" scope, which a plain `gh auth login`
  // or an older saved git login may not have. Grant it, let git use gh's login, and push again.
  const push = () => git(['push', '-u', 'origin', 'main'], { capture: true });
  let pushed = await push();
  if (pushed.code !== 0 && /workflow|scope|403|denied|authentication failed/i.test(pushed.out)) {
    await ensureWorkflowScope();
    await quiet('gh', ['auth', 'setup-git']);
    pushed = await push();
  }
  if (pushed.code !== 0) {
    fail(
      /workflow/i.test(pushed.out)
        ? 'GitHub từ chối file .github/workflows/pages.yml: login GitHub thiếu quyền "workflow".\n' +
            '  Chạy lần lượt: gh auth refresh -h github.com -s workflow   rồi   gh auth setup-git'
        : 'git push không thành công. Xem lỗi ở trên.',
    );
  }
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
state.finished = true;
save(6);

// Rename the project folder after the brand, so every name matches GHL.
let folderNote = '';
const folderName = gh?.repo || brandSlug;
const target = path.join(path.dirname(ROOT), folderName);
if (path.basename(ROOT) !== folderName && !existsSync(target)) {
  try {
    renameSync(ROOT, target);
    folderNote =
      `  ${yellow('!')} Thư mục đã đổi tên thành ${bold(folderName)} (cùng tên repo). Terminal vẫn hiện tên cũ.\n` +
      `    Chạy: ${bold(`cd "${target}"`)}   VS Code: File › Open Folder › ${folderName}`;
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
