#!/usr/bin/env node
/*
 * Give a landing page its own domain. The Cloudflare Worker serves the page there.
 *
 *   npm run domain                                  asks for the page and the domain
 *   npm run domain ceramic-coating ceramicpro.com
 *   npm run domain -- --remove ceramicpro.com       take a domain off again
 *   npm run domain ceramic-coating <worker>.<sub>.workers.dev   try it before buying a domain
 *
 * The domain has to be in the same Cloudflare account first (dash.cloudflare.com › Add a domain,
 * then change the nameservers where the domain was bought). Cloudflare then creates the DNS record
 * and the HTTPS certificate on deploy.
 */
import { writeFileSync } from 'node:fs';
import {
  PATHS, bold, choose, closeReader, confirm, cyan, ask, dim, fail, findOuterCopy, listPages, ok, readToml,
  runInOuterCopy, setFailHint, tomlGet, tomlSet, warn,
} from './lib.mjs';
import { cloudflareAccount, deployWorker } from './cloudflare.mjs';

const outer = findOuterCopy();
if (outer) runInOuterCopy(outer, 'domain.mjs');

const args = process.argv.slice(2);
const removing = args.includes('--remove');
const [pageArg, domainArg] = args.filter((a) => !a.startsWith('--'));

/** "https://www.Brand.com/x" -> "www.brand.com" */
function hostOf(input) {
  const host = input.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '');
  return /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(host) ? host : '';
}

/** brand.com and brand.com.vn are apex domains; shop.brand.com is not. */
const isApex = (host) => host.split('.').length === 2 || /^[^.]+\.(com|net|org|edu|gov|co)\.[a-z]{2}$/.test(host);

let toml = readToml();
let domains = {};
try {
  domains = JSON.parse(tomlGet(toml, 'PAGE_DOMAINS') || '{}');
} catch {
  fail('PAGE_DOMAINS trong worker/wrangler.toml không phải JSON hợp lệ. Sửa lại thành {} rồi chạy lại.');
}
let origins = tomlGet(toml, 'ALLOWED_ORIGINS').split(',').map((s) => s.trim()).filter(Boolean);

if (removing) {
  const host = hostOf(pageArg || (await ask('Domain cần gỡ')));
  const hosts = Object.keys(domains).filter((h) => h === host || h === `www.${host}` || `www.${h}` === host);
  if (!hosts.length) fail(`${host || 'Domain'} chưa gắn trang nào. Đang có: ${Object.keys(domains).join(', ') || 'không có'}`);
  for (const h of hosts) delete domains[h];
  origins = origins.filter((o) => !hosts.some((h) => o === `https://${h}`));
  ok(`Gỡ ${hosts.join(', ')}`);
} else {
  const pages = listPages();
  if (!pages.length) fail('Chưa có trang nào. Tạo trước: npm run new-page');
  let page = pageArg;
  if (!page) page = pages[await choose('Gắn domain cho trang nào?', pages, { def: 0 })];
  if (!pages.includes(page)) fail(`Không có sites/${page}/. Các trang: ${pages.join(', ')}`);

  const host = hostOf(domainArg || (await ask('Domain (vd. ceramicpro.com)')));
  if (!host) fail('Domain không hợp lệ. Nhập dạng ceramicpro.com hoặc www.ceramicpro.com');

  // Visitors type both brand.com and www.brand.com: serve the page on both.
  const hosts = [host];
  const other = host.endsWith('.workers.dev') ? '' : host.startsWith('www.') ? host.slice(4) : isApex(host) ? `www.${host}` : '';
  if (other && (domainArg || (await confirm(`Gắn cả ${other}?`)))) hosts.push(other);

  for (const h of hosts) {
    if (domains[h] && domains[h] !== page) warn(`${h} đang gắn trang ${domains[h]}, chuyển sang ${page}.`);
    domains[h] = page;
    if (!origins.includes(`https://${h}`)) origins.push(`https://${h}`);
  }
  ok(`${hosts.join(', ')}  ->  sites/${page}/`);
}
closeReader();

// Write PAGE_DOMAINS, the form's allowed origins, and the routes that make each domain a Custom Domain.
toml = tomlSet(toml, 'PAGE_DOMAINS', JSON.stringify(domains));
toml = tomlSet(toml, 'ALLOWED_ORIGINS', origins.join(','));
toml = toml.replace(/^routes\s*=.*\n/m, '');
const hosts = Object.keys(domains);
// The Worker's own workers.dev address needs no route: it is mapped to a page without buying a domain.
const custom = hosts.filter((h) => !h.endsWith('.workers.dev'));
if (custom.length) {
  const routes = `routes = [${custom.map((h) => `{ pattern = "${h}", custom_domain = true }`).join(', ')}]\n`;
  toml = toml.replace(/^(compatibility_date\s*=.*\n)/m, (m) => m + routes);
}
writeFileSync(PATHS.toml, toml);
ok('Đã ghi worker/wrangler.toml');

if (process.env.DOMAIN_NO_DEPLOY) process.exit(0); // for tests
setFailHint(
  `  Domain phải nằm trong cùng tài khoản Cloudflare với Worker:\n` +
    `    1. dash.cloudflare.com › Add a domain › nhập domain › gói Free\n` +
    `    2. Ở nơi mua domain, đổi nameserver sang 2 nameserver Cloudflare đưa\n` +
    `    3. Chờ Cloudflare báo Active (vài phút tới vài giờ), rồi chạy: ${bold('npm run deploy')}\n` +
    `  Cấu hình đã ghi, không cần chạy lại npm run domain.`,
);
const { acc } = await cloudflareAccount();
await deployWorker(acc);
ok('Đã deploy Worker');

console.log('');
if (hosts.length) {
  for (const h of hosts) console.log(`  ${cyan(`https://${h}/`)}  ${dim(`sites/${domains[h]}/`)}`);
  console.log(dim('\n  Lần đầu mất vài phút để Cloudflare cấp HTTPS cho domain mới.'));
} else console.log('  Không còn trang nào chạy ở domain riêng.');
if (removing) console.log(dim('  Domain vẫn mở trang? Xóa ở Cloudflare › Workers & Pages › Worker › Settings › Domains & Routes.'));
console.log(`\n  Lưu cấu hình lên GitHub: ${bold('npm run deploy')}\n`);
