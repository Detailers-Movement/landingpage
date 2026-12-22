/**
 * Cloudflare Worker: nhận form từ nhiều website → tạo/cập nhật contact trong GoHighLevel qua API v2.
 *
 * Routes:
 *   POST /submit   → nhận dữ liệu form, gửi sang GHL
 *   GET  /health   → kiểm tra Worker đang chạy
 *   GET  (còn lại) → các trang trong sites/. Domain riêng (PAGE_DOMAINS) mở thẳng trang của nó
 *
 * Secrets / vars (xem wrangler.toml và README):
 *   GHL_TOKEN        (secret)  Private Integration token, scope: contacts.write
 *   GHL_LOCATION_ID  (var)     ID sub-account GHL
 *   ALLOWED_ORIGINS  (var)     danh sách domain được phép, ngăn cách bằng dấu phẩy
 *   LEAD_TAG         (var)     tag gắn cho mọi lead, dùng làm trigger workflow
 *   GHL_PIPELINE     (var, tuỳ chọn)  TÊN pipeline; mỗi dịch vụ thành 1 Opportunity. Trống = không tạo
 *   GHL_STAGE        (var, tuỳ chọn)  TÊN stage cho lead mới. Trống = stage đầu tiên của pipeline
 *   SERVICE_PRICES   (var, tuỳ chọn)  JSON giá từng dịch vụ
 *   PAGE_DOMAINS     (var, tuỳ chọn)  JSON domain → thư mục trong sites/, npm run domain ghi
 *   ASSETS           (binding)  các file trong sites/, xem [assets] trong wrangler.toml
 *   GHL_API_BASE     (var, chỉ để test)  đổi địa chỉ API sang server giả
 */

const GHL_API = 'https://services.leadconnectorhq.com';
const GHL_VERSION = '2021-07-28';

// Custom field trên contact. Worker tự tìm (hoặc tự tạo) theo key, người dùng không phải tạo tay.
const CONTACT_FIELDS = [
  { key: 'year_make_model', name: 'Year Make Model', dataType: 'TEXT' },
  { key: 'zip_code', name: 'Zip Code', dataType: 'TEXT' },
  { key: 'preferred_date', name: 'Preferred Date', dataType: 'DATE' },
];

// Kết quả tra cứu được giữ trong bộ nhớ của Worker, nên chỉ gọi API tra cứu ở request đầu tiên.
let fieldIdsCache = null;
let stageCache = null;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const isAllowed = allowed.includes(origin);

    const cors = {
      'Access-Control-Allow-Origin': isAllowed ? origin : 'null',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      Vary: 'Origin',
    };

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: isAllowed ? 204 : 403, headers: cors });
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      return json({ ok: true }, 200);
    }

    if (req.method === 'POST' && url.pathname === '/submit') {
      if (!isAllowed) return json({ ok: false, error: 'Origin not allowed' }, 403, cors);
      return handleSubmit(req, env, origin, cors);
    }

    if (env.ASSETS && (req.method === 'GET' || req.method === 'HEAD')) return servePage(req, env, url);

    return json({ ok: false, error: 'Not found' }, 404, cors);
  },
};

/**
 * Serve a landing page. On a page's own domain (PAGE_DOMAINS, e.g. {"ceramic.com":"ceramic-coating"})
 * the domain's root is that page's folder: ceramic.com/ shows sites/ceramic-coating/. Files in
 * sites/shared/ stay where they are, since pages link them as ../shared/. Any other host (workers.dev)
 * shows sites/ as it is: /<folder>/ for each page.
 */
async function servePage(req, env, url) {
  let domains = {};
  try {
    domains = JSON.parse(env.PAGE_DOMAINS || '{}');
  } catch {}
  const folder = domains[url.hostname.toLowerCase()];
  if (!folder) return env.ASSETS.fetch(req);

  const inner = new URL(url);
  if (!url.pathname.startsWith('/shared/')) inner.pathname = `/${folder}${url.pathname}`;
  const res = await env.ASSETS.fetch(new Request(inner, req));

  // Keep the folder name out of redirects (e.g. /css to /css/), or the next request would add it twice.
  const location = res.headers.get('Location');
  if (!location) return res;
  const to = new URL(location, inner);
  if (to.pathname !== `/${folder}` && !to.pathname.startsWith(`/${folder}/`)) return res;
  const headers = new Headers(res.headers);
  headers.set('Location', (to.pathname.slice(folder.length + 1) || '/') + to.search);
  return new Response(res.body, { status: res.status, headers });
}

async function handleSubmit(req, env, origin, cors) {
  // 1. Đọc dữ liệu (JSON hoặc form-urlencoded đều được)
  let d;
  try {
    const type = req.headers.get('Content-Type') || '';
    if (type.includes('application/json')) {
      d = await req.json();
    } else {
      const fd = await req.formData();
      d = Object.fromEntries(fd);
      d.services = fd.getAll('service');
    }
  } catch {
    return json({ ok: false, error: 'Invalid body' }, 400, cors);
  }

  // 2. Chống spam đơn giản: ô "website" ẩn (honeypot) phải để trống
  if (d.website) return json({ ok: true }, 200, cors);

  // 3. Kiểm tra dữ liệu bắt buộc
  const name = clean(d.name);
  const email = clean(d.email).toLowerCase();
  const phone = clean(d.phone);
  if (!name || (!email && !phone)) {
    return json({ ok: false, error: 'Cần có tên và ít nhất email hoặc số điện thoại' }, 400, cors);
  }

  const [firstName, ...rest] = name.split(/\s+/);
  const host = new URL(origin).hostname; // site nào gửi tới
  // Landing page gửi tới (vd. "ceramic-coating"). Nhiều landing page cùng domain vẫn tách được.
  const page = slug(clean(d.landing_page));
  const source = page ? `${host}/${page}` : host;

  // Dịch vụ: 1 hoặc nhiều (checkbox name="service" hoặc mảng services)
  const services = toList(d.services ?? d.service);
  if (!services.length) {
    return json({ ok: false, error: 'Vui lòng chọn ít nhất một dịch vụ' }, 400, cors);
  }

  const booking = {
    vehicle: clean(d.year_make_model),
    zip: clean(d.zip_code),
    date: clean(d.preferred_date),
    notes: clean(d.notes),
  };

  try {
    // 4. KHÁCH HÀNG: upsert theo email/SĐT → mỗi người chỉ có 1 contact, không bị trùng
    const up = await ghl(env, 'POST', '/contacts/upsert', {
      locationId: env.GHL_LOCATION_ID,
      firstName,
      lastName: rest.join(' ') || undefined,
      name,
      email: email || undefined,
      phone: phone || undefined,
      source,
      tags: [
        env.LEAD_TAG || 'web-lead',
        `site:${host}`,
        ...(page ? [`lp:${page}`] : []),
        ...services.map((s) => `service:${slug(s)}`),
      ],
      // Trên contact chỉ giữ thông tin của LẦN ĐẶT GẦN NHẤT
      customFields: await customFieldValues(env, {
        year_make_model: booking.vehicle,
        zip_code: booking.zip,
        preferred_date: booking.date,
      }),
    });
    const contactId = up.contact?.id;
    if (!contactId) throw new Error('No contactId in upsert response');

    // 5. LỊCH SỬ: mỗi lần đặt thêm 1 ghi chú → lần đặt cũ không bị mất
    const noteBody = [
      `🧾 Booking từ ${source}`,
      `Dịch vụ: ${services.join(', ')}`,
      booking.vehicle && `Xe: ${booking.vehicle}`,
      booking.date && `Ngày mong muốn: ${booking.date}`,
      booking.zip && `Zip: ${booking.zip}`,
      booking.notes && `Ghi chú: ${booking.notes}`,
    ].filter(Boolean).join('\n');
    await ghl(env, 'POST', `/contacts/${contactId}/notes`, { body: noteBody });

    // 6. DỊCH VỤ: mỗi dịch vụ = 1 Opportunity riêng trong pipeline (nếu đã cấu hình)
    // Lỗi ở bước này (thiếu scope opportunities.write, GHL không cho trùng opportunity...)
    // không làm hỏng request: contact + ghi chú đã lưu, chỉ ghi log để sửa.
    const opportunityIds = [];
    const stage = await findStage(env).catch((err) => {
      console.error('Pipeline error', err.status || '', err.detail || err.message);
      return null;
    });
    if (stage) {
      const prices = parseJson(env.SERVICE_PRICES);
      for (const s of services) {
        try {
          const opp = await ghl(env, 'POST', '/opportunities/', {
            locationId: env.GHL_LOCATION_ID,
            pipelineId: stage.pipelineId,
            pipelineStageId: stage.stageId,
            contactId,
            name: `${s} – ${name}${booking.date ? ` – ${booking.date}` : ''}`,
            status: 'open',
            monetaryValue: prices[s] ?? undefined,
            source,
          });
          if (opp.opportunity?.id) opportunityIds.push(opp.opportunity.id);
        } catch (err) {
          console.error('Opportunity error', s, err.status || '', err.detail || err.message);
        }
      }
    }

    console.log('Booking saved', { contactId, isNew: up.new, source, services, opportunityIds });

    // 7. Chỗ cho xử lý riêng của bạn (lưu DB, Telegram, email...)

    return json({ ok: true, contactId, opportunityIds }, 200, cors);
  } catch (err) {
    console.error('GHL error', err.status || '', err.message, err.detail || '');
    return json({ ok: false, error: 'Không gửi được sang CRM, vui lòng thử lại' }, 502, cors);
  }
}

/**
 * Pipeline + stage cho opportunity, tìm theo TÊN trong GHL_PIPELINE / GHL_STAGE.
 * Trả về null nếu chưa cấu hình pipeline. Cần scope View Opportunities.
 */
async function findStage(env) {
  const pipelineName = clean(env.GHL_PIPELINE);
  if (!pipelineName) return null;
  const stageName = clean(env.GHL_STAGE);
  const cacheKey = `${pipelineName}\n${stageName}`;
  if (stageCache?.key === cacheKey) return stageCache.value;

  const data = await ghl(env, 'GET', `/opportunities/pipelines?locationId=${encodeURIComponent(env.GHL_LOCATION_ID)}`);
  const pipeline = (data.pipelines || []).find((p) => sameName(p.name, pipelineName));
  if (!pipeline) throw new Error(`Pipeline "${pipelineName}" not found`);

  const stages = [...(pipeline.stages || [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const stage = stageName ? stages.find((s) => sameName(s.name, stageName)) : stages[0];
  if (!stage) throw new Error(`Stage "${stageName || '(first)'}" not found in pipeline "${pipelineName}"`);

  const value = { pipelineId: pipeline.id, stageId: stage.id };
  stageCache = { key: cacheKey, value };
  return value;
}

/**
 * Giá trị custom field cho upsert. Ghi theo ID nếu tìm/tạo được field, ngược lại ghi theo key.
 * Bỏ qua ô trống.
 */
async function customFieldValues(env, values) {
  const ids = await contactFieldIds(env);
  return CONTACT_FIELDS.filter((f) => values[f.key]).map((f) =>
    ids[f.key] ? { id: ids[f.key], field_value: values[f.key] } : { key: f.key, field_value: values[f.key] },
  );
}

/**
 * ID của các custom field trong CONTACT_FIELDS; field nào chưa có thì tạo.
 * Cần scope View/Edit Custom Fields. Thiếu scope thì trả {} và upsert ghi theo key như cũ.
 */
async function contactFieldIds(env) {
  if (fieldIdsCache) return fieldIdsCache;
  const base = `/locations/${encodeURIComponent(env.GHL_LOCATION_ID)}/customFields`;
  let existing;
  try {
    existing = (await ghl(env, 'GET', `${base}?model=contact`)).customFields || [];
  } catch (err) {
    console.warn('Custom fields: cannot list, writing by key', err.status || '', err.detail || err.message);
    // Thiếu scope: không thử lại ở mỗi request (deploy lại sau khi thêm scope).
    if (err.status === 401 || err.status === 403) fieldIdsCache = {};
    return {};
  }

  const ids = {};
  let complete = true;
  for (const f of CONTACT_FIELDS) {
    const found = existing.find((c) => c.fieldKey === `contact.${f.key}`);
    if (found) {
      ids[f.key] = found.id;
      continue;
    }
    try {
      const created = await ghl(env, 'POST', base, { name: f.name, dataType: f.dataType, model: 'contact' });
      ids[f.key] = created.customField?.id;
      console.log('Custom field created', f.key, created.customField?.fieldKey);
    } catch (err) {
      complete = false;
      console.warn('Custom field: cannot create', f.key, err.status || '', err.detail || err.message);
    }
  }
  if (complete) fieldIdsCache = ids;
  return ids;
}

function sameName(a, b) {
  return clean(a).toLowerCase() === clean(b).toLowerCase();
}

async function ghl(env, method, path, body) {
  const res = await fetch(`${env.GHL_API_BASE || GHL_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.GHL_TOKEN}`,
      Version: GHL_VERSION,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`${method} ${path} failed`);
    err.status = res.status;
    err.detail = JSON.stringify(data);
    throw err;
  }
  return data;
}

function toList(v) {
  if (Array.isArray(v)) return v.map(clean).filter(Boolean);
  return clean(v) ? clean(v).split(',').map((s) => s.trim()).filter(Boolean) : [];
}

function slug(s) {
  return s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function parseJson(s) {
  try { return s ? JSON.parse(s) : {}; } catch { return {}; }
}

function clean(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}
