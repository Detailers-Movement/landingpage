#!/usr/bin/env node
/*
 * Create a landing page: sites/<folder>/ with the quote form already wired to a service.
 *
 *   npm run new-page                                   asks for everything
 *   npm run new-page paint-correction "Paint Correction" "(913) 555-0100"
 *
 * The folder name is the page's URL path and its lp:<folder> tag in GoHighLevel.
 */
import { ask, bold, closeReader, confirm, createPage, cyan, fail, findOuterCopy, ok, runInOuterCopy, slug } from './lib.mjs';
import { editTracking } from './tracking.mjs';

const outer = findOuterCopy();
if (outer) runInOuterCopy(outer, 'new-page.mjs');

const [folderArg, serviceArg, phoneArg] = process.argv.slice(2);

const service = (serviceArg ?? (await ask('Tên dịch vụ trên form (vd. Paint Correction)'))).trim();
if (!service) fail('Cần tên dịch vụ: nó thành tag service:<tên> trong GHL.');

const folder = slug(folderArg ?? (await ask('Tên thư mục, cũng là đường dẫn trang', { def: slug(service) })));
if (!folder || folder === 'shared') fail('Tên thư mục không hợp lệ.');

const phone = (phoneArg ?? (await ask('Số điện thoại hiện dưới form (bỏ trống nếu không có)'))).trim();

createPage(folder, service, phone);
ok(`Đã tạo sites/${folder}/  (dịch vụ "${service}")`);

// Each landing page has its own tracking (Google tag, Pixel, GHL...).
if (await confirm('Thêm mã tracking riêng cho trang này (Google, Facebook Pixel, GHL...)?', { def: false, env: 'NEW_PAGE_TRACKING' })) {
  await editTracking({ page: folder });
}
closeReader();
console.log(`
  Sửa nội dung:  sites/${folder}/index.html và sites/${folder}/css/page.css
                 Giữ lại dòng <div data-quote-form ...></div> ở chỗ đặt form.
  Xem thử:       ${bold('npm run dev')}  rồi mở ${cyan(`http://localhost:8000/${folder}/`)}
  Đưa lên mạng:  ${bold(`npm run deploy -- "Add ${folder}"`)}
  Domain riêng:  ${bold(`npm run domain ${folder} <domain>`)}
  Tracking:      ${bold(`npm run tracking -- ${folder}`)}
`);
