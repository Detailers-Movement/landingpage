# Landing page + GoHighLevel template

Landing page tĩnh trên GitHub Pages. Form báo giá gửi lead thẳng vào GoHighLevel (GHL): tạo contact, gắn tag, ghi note, tạo opportunity. Không dùng iframe, không dùng Inbound Webhook.

```mermaid
flowchart LR
  A["Landing page<br/>(GitHub Pages)"] -- "form" --> B["Worker<br/>(Cloudflare, giữ token)"]
  B -- "GHL API" --> C["GoHighLevel<br/>Contact · Tag · Note · Opportunity"]
```

![Trang mẫu có sẵn form](docs/img/starter-page.png)

---

## Trước khi chạy (làm tay, một lần)

| Việc | Cách làm |
|---|---|
| Cài Node.js 22+ (bản LTS) | https://nodejs.org. Cloudflare CLI (wrangler) không chạy trên bản cũ hơn; setup báo nếu thiếu |
| Cài GitHub CLI và đăng nhập | https://cli.github.com, rồi chạy `gh auth login` |
| Lấy **Location ID** | Mở sub-account GHL, nhìn thanh địa chỉ: `app.gohighlevel.com/v2/location/`**`<LOCATION_ID>`**`/...` |
| Tạo **token GHL** | GHL › Settings › Private Integrations › Create new integration. Tick: **View/Edit Contacts**, **View/Edit Opportunities**, **View/Edit Custom Fields**, **View Locations**. Copy token `pit-...` (chỉ hiện một lần) |
| Cho một khách có nhiều opportunity | GHL › Settings › Objects › Opportunities › bật **Allow Multiple Opportunities per Contact** |
| Tài khoản Cloudflare | Miễn phí. Chưa có thì setup chỉ cách đăng ký. Đăng ký xong phải bấm link xác minh trong email |

Token GHL giữ kín như mật khẩu: không gửi qua chat, không dán vào file nào trong `sites/`.

---

## Một lệnh để cài đặt

```bash
npx degit Detailers-Movement/landingpage landingpage && cd landingpage && npm run setup
```

Không cần tự đặt tên. Setup hỏi Location ID và token, lấy **tên brand từ sub-account trên GHL**, rồi đề xuất tên đó làm tên repo GitHub (Enter để dùng, hoặc gõ tên khác). Thư mục `landingpage` tự đổi thành đúng tên repo đã nhập, Worker cùng tên repo, trang hiện tên brand. Ví dụ sub-account `Renowned Detailing`: repo, thư mục và Worker đều là `renowned-detailing`. Token thiếu scope View Locations thì setup hỏi tên brand.

```
[1/6] Cài thư viện
[2/6] GoHighLevel         kiểm tra token, lấy tên brand, chọn pipeline cho lead mới
[3/6] GitHub              tạo repo ở tài khoản hay org (mặc định org), tên repo = tên brand
[4/6] Cấu hình Worker     domain được phép gửi form
[5/6] Cloudflare Worker   đăng nhập (mở trình duyệt), deploy, lưu token
[6/6] Landing page        tạo trang đầu tiên, mã tracking (tuỳ chọn), tạo repo, bật GitHub Pages
```

Xong, landing page ở `https://<org-hoặc-user>.github.io/<repo>/<trang>/`, ví dụ `https://detailers-movement.github.io/renowned-detailing/ceramic-coating/`. Lần đầu mất 1-2 phút để lên.

Chạy lại `npm run setup` bất cứ lúc nào (đổi pipeline, thêm domain): nó giữ giá trị cũ làm mặc định.

**Setup dừng vì lỗi?** Không xóa thư mục, không tải lại. Sửa theo dòng lỗi setup in ra, rồi chạy `npm run setup` trong thư mục đó. Setup chạy tiếp từ bước bị lỗi, không hỏi lại các bước đã xong. Lỡ dán lại lệnh cài đặt khi terminal đang ở trong thư mục cũ cũng được: setup nhận ra bản cũ và chạy tiếp bản đó. Muốn trả lời lại từ đầu: `npm run setup -- --restart`.

---

## Thêm landing page

```bash
npm run new-page
```

Trả lời tên dịch vụ (vd. `Paint Correction`) và số điện thoại. Lệnh tạo `sites/paint-correction/` có sẵn form, rồi hỏi có thêm mã tracking cho trang này không (xem mục "Mã tracking"). Đưa lên mạng:

```bash
npm run deploy -- "Add paint correction"
```

Mỗi thư mục trong `sites/` là một link riêng, tự hiện trong trang danh sách. Tất cả dùng chung một Worker.

## Domain riêng cho từng trang

Mỗi trang chạy được ở một domain riêng, ví dụ `ceramicpro.com` mở thẳng `sites/ceramic-coating/`. Worker trên Cloudflare phục vụ trang ở domain đó (miễn phí, không giới hạn số domain). Link GitHub Pages vẫn chạy song song.

Thử trước khi mua domain: `npm run domain <trang> <worker>.<subdomain>.workers.dev` (địa chỉ Worker setup in ra). Địa chỉ đó mở thẳng trang, như domain thật. Mỗi Worker chỉ có một địa chỉ workers.dev, nên chỉ thử được một trang.

1. Mua domain ở đâu cũng được.
2. Thêm domain vào **cùng tài khoản Cloudflare** với Worker: dash.cloudflare.com › **Add a domain** › gói Free. Ở nơi mua domain, đổi nameserver sang 2 nameserver Cloudflare đưa. Chờ Cloudflare báo **Active**.
3. Gắn domain cho trang:

```bash
npm run domain ceramic-coating ceramicpro.com
```

Lệnh gắn cả `ceramicpro.com` và `www.ceramicpro.com`, cho phép form gửi từ domain đó, rồi deploy Worker. Cloudflare tự tạo DNS và HTTPS (lần đầu vài phút). Gỡ: `npm run domain -- --remove ceramicpro.com`.

Sau đó sửa trang xong chỉ cần `npm run deploy`: lệnh push GitHub và deploy luôn Worker để domain riêng cập nhật.

### Dùng HTML của bạn

Thay toàn bộ `sites/<trang>/index.html` bằng thiết kế của bạn, chỉ cần giữ:

```html
<!-- trong <head> -->
<link rel="stylesheet" href="../shared/css/quote-form.css">
<script src="../shared/js/quote-form.js" defer></script>
<script src="../shared/js/lazy-embed.js" defer></script>
<!-- tracking:all (every page, edit with npm run tracking) -->
<!-- tracking:page (this page only) -->
<!-- tracking:end -->

<!-- chỗ muốn đặt form -->
<div data-quote-form data-service="Paint Correction" data-phone="(913) 555-0100"></div>
```

| Thuộc tính | Ý nghĩa |
|---|---|
| `data-service` | Tên dịch vụ. Thành tag `service:<tên>` và tên opportunity trong GHL |
| `data-phone` | Số hiện dưới form và trong thông báo lỗi (tuỳ chọn) |
| `data-intro`, `data-button`, `data-thanks` | Chữ phía trên form, chữ trên nút, chữ sau khi gửi (tuỳ chọn) |

Ba dòng `tracking:` là chỗ chứa mã tracking của trang. Quên thì `npm run tracking` tự thêm lại trước `</head>`, nhưng mã tracking cũ của trang đó phải dán lại: chép nó ra trước khi thay file.

Đổi màu form trong CSS của trang:

```css
.ldp-qf { --qf-accent: #e11d48; --qf-bg: #111; --qf-fg: #fff; --qf-field: #1b1b1b; --qf-line: #333; }
```

Widget nặng (vd. Elfsight reviews): dùng `<div class="elfsight-app-..." data-lazy-script="https://elfsightcdn.com/platform.js"></div>` để script chỉ tải khi khách cuộn tới, trang không bị giật.

---

## Mã tracking trong `<head>` (Google, Facebook Pixel, GHL...)

Giống **Tracking & scripts › Head tracking code** của funnel GHL. **Mỗi landing page có tracking riêng.**

```bash
npm run tracking                  # chọn trang trong danh sách
npm run tracking -- detailing     # mở sẵn trang detailing
```

Lệnh mở một cửa sổ riêng như một ứng dụng bằng Playwright (dùng Edge/Chrome có sẵn trên máy, không tải thêm trình duyệt; không có thanh địa chỉ): chọn landing page, dán code của trang đó (Google tag `G-...`, Google Tag Manager, Meta Pixel, GHL tracking), bấm **Lưu**, rồi **Xong** (hoặc đóng cửa sổ). Đóng khi chưa lưu thì cửa sổ hỏi lại. Code nằm trong `<head>` của đúng trang đó, giữa `<!-- tracking:page -->` và `<!-- tracking:end -->` (sửa tay ở đó cũng được). Đưa lên mạng: `npm run deploy -- "Update tracking"`.

`npm run setup` hỏi bước này ở cuối, `npm run new-page` hỏi cho trang vừa tạo. Ô **Dùng chung cho tất cả trang** (tuỳ chọn, thường để trống, lưu ở `templates/head-code.html`) chỉ dùng khi một mã phải có trên mọi trang.

Khi khách gửi form thành công, form tự gửi sự kiện cho tracking của trang: `generate_lead` (Google tag), `Lead` (Meta Pixel), `quote_form_submit` (GTM dataLayer).

Kiểm tra sau khi deploy: mở trang, chuột phải › **View page source**, tìm mã `G-...`/`GTM-...` giữa `tracking:page` và `tracking:end`. Trong Google Analytics › **Realtime** sẽ thấy lượt xem của chính bạn sau ít phút.

---

## Lead hiện trong GHL thế nào

| Chỗ | Nội dung |
|---|---|
| Contact | Một người một contact (gộp theo email/SĐT) |
| Tags | `web-lead`, `lp:<trang>`, `service:<dịch-vụ>`, `site:<domain>` |
| Custom field | Year Make Model, Zip Code, Preferred Date (Worker tự tạo field nếu chưa có) |
| Note | Mỗi lần gửi một note: dịch vụ, xe, ngày, ZIP |
| Opportunity | `<Dịch vụ> – <Tên> – <Ngày>` ở stage đầu của pipeline đã chọn |

Workflow riêng cho từng dịch vụ: trigger **Contact Tag › Tag added** = `service:<dịch-vụ>`.

---

## Xem thử trên máy

```bash
npm run dev
```

Mở `http://localhost:8000`. Form gửi lead **thật** vào GHL qua Worker chạy trên máy. Đặt tên test bắt đầu bằng `test` để dễ xoá.

Chưa muốn deploy gì: `npm run setup -- --no-deploy` rồi `npm run dev`.

---

## Nhiều brand

Mỗi brand (mỗi sub-account GHL) là một bản riêng: chạy lại lệnh cài đặt với tên khác. Mỗi brand có repo, link, Worker và token riêng, không ảnh hưởng nhau.

Tên miền riêng: xem mục "Domain riêng cho từng trang".

---

## Lệnh

| Lệnh | Làm gì |
|---|---|
| `npm run setup` | Cài đặt hoặc cập nhật cấu hình |
| `npm run new-page` | Thêm landing page |
| `npm run tracking` | Thêm/sửa mã tracking riêng từng trang (Google, Pixel, GHL...) |
| `npm run dev` | Xem thử trên máy |
| `npm run deploy` | Đưa mọi thay đổi lên mạng: commit, push GitHub, deploy Worker nếu có domain riêng |
| `npm run domain` | Gắn domain riêng cho một trang (`-- --remove <domain>` để gỡ) |
| `npm run deploy:worker` | Deploy lại Worker sau khi sửa `worker/` |
| `npm run logs` | Xem log Worker trực tiếp (lead đến, lỗi GHL) |

## Lỗi thường gặp

| Hiện tượng | Cách sửa |
|---|---|
| Dán lại lệnh cài đặt, báo `destination directory is not empty` | Đã có thư mục `landingpage` từ lần trước. Chạy `cd landingpage && npm run setup`: setup chạy tiếp từ bước bị lỗi |
| Wrangler hiện `WARNING USE cf, THE CLOUDFLARE CLI` | Chỉ là quảng cáo CLI mới `cf` của Cloudflare, không phải lỗi. Setup đã ẩn nó; template vẫn dùng Wrangler |
| Setup dừng ở bước Cloudflare | Đọc dòng **Cách sửa** setup in ra (mạng, email chưa xác minh, chưa có subdomain workers.dev, thiếu quyền...), sửa rồi chạy lại `npm run setup` |
| Email có nhiều tài khoản Cloudflare | Setup hỏi chọn tài khoản và ghi `account_id` vào `worker/wrangler.toml`. Muốn đổi: xoá dòng đó, chạy lại setup |
| Đăng nhập nhầm tài khoản Cloudflare | `npx wrangler logout`, rồi chạy lại `npm run setup` |
| Setup báo token bị từ chối | Token đã bị xóa/tạo lại trong GHL, sai sub-account, hoặc thiếu scope ở bảng "Trước khi chạy". Setup hỏi lại: dán token mới (GHL › Settings › Private Integrations) |
| Trang mới không lên mạng, không có link | Trang được tạo trong bản thừa `landingpage/landingpage/...` (do dán lại lệnh cài đặt khi terminal đang ở trong bản cũ). Bản mới của `new-page`, `dev`, `setup` tự chạy ở bản ngoài và không đưa bản thừa lên GitHub. Luôn mở terminal ở thư mục ngoài cùng |
| Repo GitHub cũ đã bị xóa | Setup tự bỏ liên kết cũ và tạo repo mới khi chạy lại `npm run setup` |
| Form báo "couldn't send" | Chạy `npm run logs` rồi gửi lại để xem lỗi |
| `Origin not allowed` trong log | Trang chạy ở domain chưa khai báo: chạy lại `npm run setup`, nhập domain |
| Có contact, không có opportunity | Chưa bật Allow Multiple Opportunities, hoặc tên pipeline trong `worker/wrangler.toml` sai |
| Custom field trống | Token thiếu scope Custom Fields: thêm scope, chạy lại `npm run setup` |
| `npm run tracking` không hiện cửa sổ | Mở link lệnh in ra (`http://localhost:.../?key=...`) bằng trình duyệt. Báo thiếu `playwright-core`: chạy `npm install`. Máy không có Edge/Chrome thì lệnh tự mở trình duyệt mặc định |
| Bấm Lưu báo "Không lưu được" | Terminal chạy `npm run tracking` đã bị tắt: chạy lại lệnh, dán lại code |
| Đã lưu tracking nhưng trang trên mạng chưa có | Chưa đưa lên mạng: `npm run deploy -- "Update tracking"`, chờ 1-2 phút |

## Cấu trúc

```
sites/                 mọi thứ được đưa lên GitHub Pages
  <trang>/             một landing page = một link (mã tracking của trang nằm trong <head>)
  shared/              form và script dùng chung (không cần sửa)
templates/page/        trang mẫu cho npm run new-page
templates/head-code.html  mã tracking dùng chung cho mọi trang (tuỳ chọn, thường trống)
worker/                Cloudflare Worker gọi API GHL, phục vụ trang ở domain riêng
scripts/               setup, new-page, tracking, deploy, domain, dev
```

## Bảo mật

- Token chỉ nằm ở `worker/.dev.vars` (máy mình, đã nằm trong `.gitignore`) và Cloudflare secret.
- Setup tự dừng nếu `.dev.vars` sắp bị commit.
- Lộ token: GHL › Private Integrations, tạo lại token, rồi chạy `npm run setup` và nhập token mới.
- Cửa sổ `npm run tracking` chỉ chạy trên máy mình (localhost) và chỉ lưu được khi có khóa ngẫu nhiên trong link, nên trang web khác không ghi được code vào trang của bạn.
