#!/usr/bin/env node
/*
 * Put every change online in one command:
 *
 *   npm run deploy                        commit all changes, push to GitHub (GitHub Pages updates itself),
 *   npm run deploy -- "Add detailing"     and deploy the Worker when pages have their own domains
 *                                         (those pages are served by the Worker, see npm run domain)
 *   npm run deploy -- --worker            deploy the Worker even without domains
 */
import { existsSync } from 'node:fs';
import {
  bold, cyan, excludeInnerCopies, fail, findOuterCopy, ok, p, quiet, readToml, run, runInOuterCopy, tomlGet,
  warn, writeSiteIndex,
} from './lib.mjs';
import { cloudflareAccount, deployWorker } from './cloudflare.mjs';

const outer = findOuterCopy();
if (outer) runInOuterCopy(outer, 'deploy.mjs');

const args = process.argv.slice(2);
const message = args.filter((a) => !a.startsWith('--')).join(' ') || 'Update pages';
writeSiteIndex();

// ---------------------------------------------------------------- GitHub (GitHub Pages)
if (!existsSync(p('.git'))) {
  warn('Thư mục chưa có git nên bỏ qua GitHub. Chạy npm run setup để tạo repo.');
} else {
  const git = (a, opts) => run('git', a, opts);
  for (const inner of excludeInnerCopies()) warn(`Bỏ qua ${inner}/: bản landingpage thừa, không đưa lên GitHub. Xóa thư mục đó được.`);
  await git(['add', '-A']);
  const staged = (await quiet('git', ['diff', '--cached', '--name-only'])).out;
  if (/(^|\/)\.dev\.vars$/m.test(staged)) fail('worker/.dev.vars sắp bị commit. Kiểm tra .gitignore. Đã dừng, chưa push gì.');
  if (staged.trim()) {
    const commit = await git(['commit', '-q', '-m', message], { capture: true });
    if (commit.code !== 0) {
      fail('git commit lỗi. Nếu báo thiếu tên/email: git config --global user.name "Tên" rồi git config --global user.email "email"');
    }
    ok(`Đã commit: ${message}`);
  } else ok('Không có thay đổi mới để commit');

  if ((await quiet('git', ['remote', 'get-url', 'origin'])).code !== 0) {
    warn('Chưa có repo GitHub (git remote origin). Chạy npm run setup để tạo.');
  } else {
    const push = () => git(['push', '-u', 'origin', 'HEAD'], { capture: true });
    let pushed = await push();
    // Someone else pushed first (another machine): take their changes, then push again.
    if (pushed.code !== 0 && /fetch first|non-fast-forward|rejected/i.test(pushed.out)) {
      warn('Trên GitHub có thay đổi mới hơn từ máy khác: lấy về rồi push lại...');
      const pulled = await git(['pull', '--no-rebase', '--no-edit', 'origin', 'HEAD']);
      if (pulled.code !== 0) {
        fail('Không gộp được thay đổi từ GitHub (hai máy sửa cùng một chỗ). Mở file bị báo conflict, sửa, rồi chạy lại npm run deploy.');
      }
      pushed = await push();
    }
    if (pushed.code !== 0) fail('git push không thành công. Xem lỗi ở trên.');
    ok('Đã push lên GitHub. GitHub Pages cập nhật sau khoảng 1 phút');
  }
}

// ---------------------------------------------------------------- Cloudflare (pages on their own domains)
let domains = {};
try {
  domains = JSON.parse(tomlGet(readToml(), 'PAGE_DOMAINS') || '{}');
} catch {}
const hosts = Object.keys(domains);
if (hosts.length || args.includes('--worker')) {
  const { acc } = await cloudflareAccount();
  await deployWorker(acc);
  ok('Đã deploy Worker');
  for (const h of hosts) console.log(`    ${cyan(`https://${h}/`)}  sites/${domains[h]}/`);
}
console.log(`\n${bold('Xong.')}\n`);
