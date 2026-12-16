// Static server for the single-file CRM app, plus the server-side proxy to Postgres.
//
// Postgres (NUrul_DB) is the app's only store — the browser reads and writes through the
// /api/pg/* routes below. It used to read from Firestore and mirror here; that was removed so the
// data lives solely in the company's own database.
//
// The Postgres proxy token grants full SQL access to the production database (NUrul_DB — the
// same DB the main CRM runs on, ~90 tables). It must never reach the browser: this process holds
// it in memory and is the only thing that ever calls pg-proxy. The HTML files call THIS server's
// /api/pg/* routes instead.
//
// Also used as a module (not just a CLI script): electron/main.cjs requires this file and calls
// startServer() directly, so the desktop app runs the exact same server code as local dev.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;

function parseEnvContent(content) {
  const out = {};
  for (const line of content.split(/\r?\n/)) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return null;
  return parseEnvContent(fs.readFileSync(file, 'utf8'));
}

// Set by electron/main.cjs on startup, pointing at Electron's per-user data folder. Config there
// (a copy of .env.local, seeded on first run) always wins over the copy bundled with the app, so
// rotating the Postgres token means editing one text file — never rebuilding or reinstalling.
// Read fresh on every request (not cached) so a saved edit applies immediately, no restart needed.
// Stays null outside Electron (plain `node serve.cjs` for local dev), which then just reads the
// bundled .env.local exactly as before.
let userDataDir = null;
function setUserDataDir(dir) { userDataDir = dir; }

function currentPgConfig() {
  const bundled = loadEnvFile(path.join(ROOT, '.env.local')) || {};
  const override = userDataDir ? loadEnvFile(path.join(userDataDir, '.env.local')) : null;
  // Cloud hosts inject config as real environment variables and never have a .env.local (it is
  // gitignored, so it is never deployed). process.env is therefore the base layer; a file, where
  // one exists, still wins, leaving desktop token rotation via the userData copy exactly as before.
  const fromEnv = {};
  for (const key of ['PG_PROXY_URL', 'PG_PROXY_DB', 'PG_PROXY_TOKEN']) {
    if (process.env[key]) fromEnv[key] = process.env[key];
  }
  const merged = { ...fromEnv, ...bundled, ...(override || {}) };
  return {
    url: merged.PG_PROXY_URL,
    db: merged.PG_PROXY_DB,
    token: merged.PG_PROXY_TOKEN,
    configured: !!(merged.PG_PROXY_URL && merged.PG_PROXY_DB && merged.PG_PROXY_TOKEN),
  };
}

// Separate read-only connection. Case Hub storage continues to use its existing database.
function prodMainConfig() {
  const privateFile = path.join(require('os').homedir(), '.codex', 'case-hub-prod-main.env');
  const local = loadEnvFile(privateFile) || {};
  const token = process.env.PROD_MAIN_TOKEN || local.PROD_MAIN_TOKEN;
  return { url: 'https://pg-proxy-production.up.railway.app/api/sql', db: 'prod_main', token };
}

// Runs one parameterized statement through pg-proxy. Every caller in this file supplies both
// bucket and id as bind params ($1/$2/...) — never string-concatenated — so request bodies can
// never be used to inject SQL.
const RETRY_DELAYS_MS = [300, 900, 2000];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function runSqlOnce(cfg, sql, params) {
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${cfg.token}` },
    body: JSON.stringify({ db_name: cfg.db, sql, params }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || body.message || `pg-proxy HTTP ${res.status}`);
  return body;
}

// A failure here is only reported after every retry is spent, so callers can treat a thrown
// error as genuinely down rather than as a blip.
async function runSql(cfg, sql, params) {
  let lastErr;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try { return await runSqlOnce(cfg, sql, params); }
    catch (e) {
      lastErr = e;
      if (attempt === RETRY_DELAYS_MS.length) break;
      console.warn(`pg-proxy attempt ${attempt + 1} failed (${e.message}) — retrying`);
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastErr;
}

const BUCKETS = new Set(['cases', 'agentDirectory', 'itemDirectory', 'adminDirectory', 'shipmentBatches', 'docLogs', 'deliveryOrders']);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 5_000_000) { reject(new Error('Body too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

// SEDA registrations identify cases. Linked customer records supply profile details.
const PROD_CASE_FROM = ' from seda_registration s' +
  ' left join customer c on c.customer_id = s.linked_customer' +
  ' left join customer_profile p on p.bubble_id = s.linked_customer ';
// Registrations usually reference the user's login ID. Older records can
// reference the agent's own ID instead. Prefer the linked invoice's agent.
const PROD_CASE_DETAIL_JOINS = `
  left join lateral (
    select i.invoice_number, i.invoice_date, i.linked_agent
    from invoice i where i.linked_seda_registration = s.bubble_id
    order by i.is_latest desc nulls last, i.id desc limit 1
  ) i on true
  left join lateral (
    select a.name, a.agent_code from agent a
    where a.linked_user_login = s.agent or a.bubble_id = s.agent
       or a.linked_user_login = i.linked_agent or a.bubble_id = i.linked_agent
    order by (a.linked_user_login = s.agent) desc nulls last,
      (a.bubble_id = s.agent) desc nulls last, a.id desc limit 1
  ) a on true `;

// Keep structured SEDA locality fields on the imported address when the free-text
// installation address contains only the street and taman lines.
function prodAddressSql(baseParts) {
  const base = `coalesce(${baseParts}, '')`;
  const postcodeInBase = `position(trim(s.postcode) in ${base}) > 0`;
  const cityInBase = `position(lower(trim(s.city)) in lower(${base})) > 0`;
  return `concat_ws(E'\\n',
    nullif(trim(${base}),''),
    case
      when (nullif(trim(s.postcode),'') is null or ${postcodeInBase})
       and (nullif(trim(s.city),'') is null or ${cityInBase}) then null
      when nullif(trim(s.postcode),'') is not null and not ${postcodeInBase}
       and nullif(trim(s.city),'') is not null and not ${cityInBase}
        then concat_ws(' ', trim(s.postcode), trim(s.city))
      when nullif(trim(s.postcode),'') is not null and not ${postcodeInBase} then trim(s.postcode)
      else trim(s.city)
    end,
    case
      when nullif(trim(s.state),'') is not null
       and position(lower(trim(s.state)) in lower(${base})) = 0 then trim(s.state)
      else null
    end
  )`;
}

const PROD_CASE_FIELDS = [
  's.id::text as registration_id',
  "to_char(s.created_date at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD') as created_date",
  "to_char(i.invoice_date at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD') as issue_date",
  "coalesce(nullif(s.applicant_name,''), nullif(c.name,''), p.name, '') as customer_name",
  "coalesce(nullif(s.applicant_ic,''), c.ic_number, '') as ic",
  "coalesce(nullif(s.applicant_email,''), c.email, '') as email",
  "coalesce(nullif(s.applicant_phone,''), c.phone, nullif(p.contact,''), p.whatsapp, '') as phone",
  "coalesce(nullif(s.applicant_tin,''), c.tin, '') as tin",
  prodAddressSql("nullif(trim(s.installation_address),''), nullif(trim(s.installation_address_1),''), nullif(trim(s.installation_address_2),''), nullif(trim(c.address),''), nullif(trim(p.address),'')") + " as address",
  "coalesce(a.name,'') as agent_name, coalesce(a.agent_code,'') as agent_code",
  "coalesce(s.phase_type,'') as phase_type, coalesce(s.state,'') as state",
  "coalesce(i.invoice_number,'') as invoice_number"
].join(', ');

async function handleProdMainCases(req, res) {
  const cfg = prodMainConfig();
  if (!cfg.token) return sendJson(res, 503, { error: 'prod_main is not configured.' });
  let payload;
  try { payload = await readJsonBody(req); } catch { return sendJson(res, 400, { error: 'Invalid JSON body' }); }
  const id = String(payload.id || '');
  const search = String(payload.search || '').trim();
  if (id && !/^\d{1,12}$/.test(id)) return sendJson(res, 400, { error: 'Invalid registration ID' });
  if (!id && (search.length < 2 || search.length > 100)) return sendJson(res, 400, { error: 'Enter at least two search characters.' });
  try {
    const sql = id
      ? 'select ' + PROD_CASE_FIELDS + PROD_CASE_FROM + PROD_CASE_DETAIL_JOINS + ' where s.id::text = $1 limit 1'
      : "select distinct s.id::text as registration_id, " +
        "coalesce(nullif(s.applicant_name,''), nullif(c.name,''), p.name, '') as customer_name, " +
        "to_char(s.created_date at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD') as created_date " +
        PROD_CASE_FROM +
        " where strpos(lower(concat_ws(' ', s.applicant_name, c.name, p.name, s.id::text, c.customer_id)), lower($1)) > 0" +
        ' order by created_date desc nulls last limit 30';
    const out = await runSqlOnce(cfg, sql, [id || search]);
    sendJson(res, 200, { rows: out.rows || [] });
  } catch (e) {
    console.error('prod_main read failed:', e.message);
    sendJson(res, 502, { error: 'Could not read prod_main. Please try again.' });
  }
}

// Customer records can be duplicated. Only recover a missing email when
// both the normalized name and phone match, and the email is unambiguous.
function normalizedCustomerName(expr) {
  return "regexp_replace(regexp_replace(regexp_replace(lower(coalesce(" + expr +
    ",'')), '[(][^)]*[)]', '', 'g'), '^(mr|mrs|ms|mdm|dr)[[:space:]]+', '', 'i'), '[^a-z0-9]', '', 'g')";
}

// Look up the invoice number entered in the Case ID field. Case Hub displays
// a CASE- prefix, while production invoice numbers use INV-.
async function handleProdMainCaseId(req, res) {
  const cfg = prodMainConfig();
  if (!cfg.token) return sendJson(res, 503, { error: 'prod_main is not configured.' });
  let payload;
  try { payload = await readJsonBody(req); } catch { return sendJson(res, 400, { error: 'Invalid JSON body' }); }
  const number = String(payload.caseId || '').trim().toUpperCase().replace(/^(CASE-|INV-)/, '');
  if (!/^[A-Z0-9]{4,30}$/.test(number)) return sendJson(res, 400, { error: 'Invalid case ID' });
  try {
    const out = await runSqlOnce(cfg, `
      select i.invoice_number,
        to_char(i.invoice_date at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD') as issue_date,
        i.status as invoice_status, i.case_status, i.package_type, i.total_amount,
        i.paid_amount, i.balance_due, i.paid,
        coalesce(a.name, '') as agent_name, coalesce(a.agent_code, '') as agent_code,
        coalesce(nullif(s.applicant_name,''), nullif(c.name,''), i.customer_name_snapshot, '') as customer_name,
        coalesce(nullif(s.applicant_email,''), nullif(c.email,''), nullif(i.customer_email_snapshot,''), matched.email, '') as email,
        (nullif(s.applicant_email,'') is null and nullif(c.email,'') is null
          and nullif(i.customer_email_snapshot,'') is null and matched.email is not null) as email_matched,
        coalesce(nullif(s.applicant_phone,''), nullif(c.phone,''), i.customer_phone_snapshot, '') as phone,
        ${prodAddressSql("nullif(trim(s.installation_address),''), nullif(trim(s.installation_address_1),''), nullif(trim(s.installation_address_2),''), nullif(trim(c.address),''), nullif(trim(i.customer_address_snapshot),'')")} as address,
        coalesce(nullif(s.applicant_ic,''), c.ic_number, '') as ic,
        coalesce(nullif(s.applicant_tin,''), c.tin, '') as tin,
        s.bubble_id as registration_id,
        p.package_name, p.type as property_type, p.panel_qty,
        coalesce(nullif(p.invoice_desc,''), (
          select ii.description from invoice_item ii where ii.linked_invoice = i.bubble_id
            and ii.is_a_package = true order by ii.sort nulls last, ii.id limit 1
        )) as package_description,
        pp.name as panel_model, pp.description as panel_description, pp.solar_output_rating as panel_watt,
        ip.name as inverter_model, ip.description as inverter_description,
        s.phase_type, nullif(trim(s.tnb_meter),'') is not null as has_meter_image,
        s.nem_type, s.state, s.city,
        coalesce(extra.inverters, '[]'::jsonb) as extra_inverters,
        coalesce(discounts.entries, '[]'::jsonb) as discounts,
        battery.model as battery_model, battery.description as battery_description, battery.qty as battery_qty,
        coalesce(payments.entries, '[]'::jsonb) as payment_records
      from invoice i
      left join seda_registration s on s.bubble_id = i.linked_seda_registration
      left join customer c on c.customer_id = i.linked_customer
      left join package p on p.bubble_id = coalesce(nullif(i.linked_package,''), (
        select ii.linked_package from invoice_item ii
        where ii.linked_invoice = i.bubble_id and ii.is_a_package = true
        order by ii.sort nulls last, ii.id limit 1
      ))
      left join product pp on pp.bubble_id = p.panel
      left join product ip on ip.bubble_id = p.inverter_1
      left join lateral (
        select jsonb_agg(jsonb_build_object('model', pr.name, 'description', pr.description, 'qty', '1') order by v.ord) as inverters
        from (values (2, p.inverter_2), (3, p.inverter_3), (4, p.inverter_4)) v(ord, product_id)
        join product pr on pr.bubble_id = v.product_id
      ) extra on true
      left join lateral (
        select jsonb_agg(jsonb_build_object('description', coalesce(ii.description,'Discount'), 'amount', abs(ii.amount)) order by ii.sort nulls last, ii.id) as entries
        from invoice_item ii where ii.linked_invoice = i.bubble_id
          and (lower(ii.inv_item_type) = 'discount' or ii.amount < 0)
          and ii.amount is not null
      ) discounts on true
      left join lateral (
        select pr.name as model, pr.description, pi.qty
        from unnest(p.linked_package_item) ref(id)
        join package_item pi on pi.bubble_id = ref.id
        join product pr on pr.bubble_id = pi.product
        join category cat on cat.bubble_id = pr.linked_category
        where cat.category_name ilike '%battery%'
        order by pi.sort nulls last, pi.id limit 1
      ) battery on true
      left join lateral (
        select jsonb_agg(jsonb_build_object(
          'source_id', coalesce(nullif(pay.bubble_id,''), pay.id::text),
          'date', to_char(pay.payment_date at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
          'amount', pay.amount, 'bank', pay.issuer_bank,
          'mode', coalesce(nullif(pay.payment_method_v2,''), pay.payment_method),
          'note', pay.remark, 'verified_by', pay.verified_by
        ) order by pay.payment_date nulls last, pay.payment_index nulls last, pay.id) as entries
        from payment pay
        where pay.linked_invoice = i.bubble_id or pay.bubble_id = any(i.linked_payment)
      ) payments on true
      left join lateral (
        select case when count(distinct lower(trim(other.email))) = 1 then min(trim(other.email)) end as email
        from customer other
        where nullif(s.applicant_email,'') is null and nullif(c.email,'') is null
          and nullif(i.customer_email_snapshot,'') is null
          and nullif(trim(other.email),'') is not null
          and regexp_replace(coalesce(c.phone,''), '[^0-9]', '', 'g') <> ''
          and regexp_replace(coalesce(other.phone,''), '[^0-9]', '', 'g') =
              regexp_replace(coalesce(c.phone,''), '[^0-9]', '', 'g')
          and ${normalizedCustomerName('c.name')} <> ''
          and ${normalizedCustomerName('other.name')} = ${normalizedCustomerName('c.name')}
      ) matched on true
      left join lateral (
        select a.name, a.agent_code from agent a
        where a.linked_user_login = i.linked_agent or a.bubble_id = i.linked_agent
           or a.linked_user_login = s.agent or a.bubble_id = s.agent
        order by (a.linked_user_login = i.linked_agent) desc nulls last,
          (a.bubble_id = i.linked_agent) desc nulls last, a.id desc limit 1
      ) a on true
      where upper(i.invoice_number) = $1 and coalesce(i.is_deleted, false) = false
      order by i.is_latest desc nulls last, i.id desc limit 1
    `, ['INV-' + number]);
    const record = (out.rows || [])[0] || null;
    let installation = null, installationUnavailable = false;
    if (record) {
      const local = currentPgConfig();
      if (!local.configured) installationUnavailable = true;
      else {
        try {
          const jobs = await runSqlOnce(local, `
            select invoice_number,
              to_char(installation_date, 'YYYY-MM-DD') as installation_date,
              to_char(preferred_installation_date, 'YYYY-MM-DD') as preferred_date,
              to_char(second_preferred_installation_date, 'YYYY-MM-DD') as second_preferred_date,
              to_char(delivery_date, 'YYYY-MM-DD') as delivery_date,
              to_char(arrival_date, 'YYYY-MM-DD') as arrival_date,
              preferred_installation_time, arrival_time, schedule_status, installation_approval_status,
              delivery_status, customer_availability_status, availability_remarks,
              panel_details, inverter_battery, wiring_details, battery_details, stock_details,
              installation_remarks, remarks
            from installation_jobs where upper(trim(invoice_number)) = upper($1)
            order by updated_at desc nulls last, id desc limit 1
          `, [record.invoice_number]);
          installation = (jobs.rows || [])[0] || null;
        } catch (e) {
          console.error('installation lookup failed:', e.message);
          installationUnavailable = true;
        }
      }
    }
    sendJson(res, 200, { record, installation, installationUnavailable });
  } catch (e) {
    console.error('prod_main case ID lookup failed:', e.message);
    sendJson(res, 502, { error: 'Could not read prod_main. Please try again.' });
  }
}

// Proxy the SEDA TNB meter attachment through the staff-authenticated local API so the
// browser OCR worker can read it without exposing the stored attachment URL or depending
// on cross-origin image access.
async function handleProdMainMeterImage(req, res) {
  const cfg = prodMainConfig();
  if (!cfg.token) return sendJson(res, 503, { error: 'prod_main is not configured.' });
  let payload;
  try { payload = await readJsonBody(req); } catch { return sendJson(res, 400, { error: 'Invalid JSON body' }); }
  const number = String(payload.caseId || '').trim().toUpperCase().replace(/^(CASE-|INV-)/, '');
  if (!/^[A-Z0-9]{4,30}$/.test(number)) return sendJson(res, 400, { error: 'Invalid case ID' });
  try {
    const out = await runSqlOnce(cfg, `
      select s.tnb_meter as meter_image_url
      from invoice i
      left join seda_registration s on s.bubble_id = i.linked_seda_registration
      where upper(i.invoice_number) = $1 and coalesce(i.is_deleted, false) = false
      order by i.is_latest desc nulls last, i.id desc limit 1
    `, ['INV-' + number]);
    const rawUrl = (out.rows || [])[0]?.meter_image_url;
    if (!rawUrl) return sendJson(res, 404, { error: 'No TNB meter image is attached to this SEDA record.' });
    let imageUrl;
    try { imageUrl = new URL(String(rawUrl)); } catch { return sendJson(res, 502, { error: 'The TNB meter image link is invalid.' }); }
    if (imageUrl.protocol !== 'https:' ||
        !(imageUrl.hostname.endsWith('.r2.dev') || imageUrl.hostname.endsWith('.r2.cloudflarestorage.com'))) {
      return sendJson(res, 502, { error: 'The TNB meter image host is not supported.' });
    }
    const image = await fetch(imageUrl, { redirect: 'error' });
    if (!image.ok) return sendJson(res, 502, { error: 'Could not retrieve the TNB meter image.' });
    const mime = (image.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const declaredSize = Number(image.headers.get('content-length') || 0);
    if (!mime.startsWith('image/') || (declaredSize && declaredSize > 15_000_000)) {
      return sendJson(res, 415, { error: 'The TNB meter attachment is not a supported image.' });
    }
    const bytes = Buffer.from(await image.arrayBuffer());
    if (bytes.length > 15_000_000) return sendJson(res, 413, { error: 'The TNB meter image is too large to read.' });
    res.writeHead(200, { 'Content-Type': mime, 'Content-Length': bytes.length, 'Cache-Control': 'no-store' });
    res.end(bytes);
  } catch (e) {
    console.error('prod_main TNB meter image lookup failed:', e.message);
    sendJson(res, 502, { error: 'Could not read the TNB meter image.' });
  }
}

async function handlePgRead(req, res) {
  const cfg = currentPgConfig();
  if (!cfg.configured) return sendJson(res, 503, { error: 'PG proxy not configured on server' });
  let payload = {};
  try { payload = await readJsonBody(req); } catch (e) { /* no body means "every bucket" */ }
  const wanted = payload && payload.bucket ? [payload.bucket] : [...BUCKETS];
  if (wanted.some(b => !BUCKETS.has(b))) return sendJson(res, 400, { error: 'Unknown bucket' });
  try {
    const out = await runSql(cfg,
      `select bucket, data from case_hub_records where bucket = any($1::text[]) order by updated_at`,
      [wanted]
    );
    const grouped = {};
    wanted.forEach(b => { grouped[b] = []; });
    (out.rows || []).forEach(row => {
      // pg returns jsonb as an object already; tolerate a string in case the driver differs.
      const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
      if (grouped[row.bucket]) grouped[row.bucket].push(data);
    });
    sendJson(res, 200, { buckets: grouped });
  } catch (e) {
    console.error('pg read failed', e.message);
    sendJson(res, 502, { error: e.message });
  }
}

async function handlePgWrite(req, res) {
  const cfg = currentPgConfig();
  if (!cfg.configured) return sendJson(res, 503, { error: 'PG proxy not configured on server' });
  let payload;
  try { payload = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { error: 'Invalid JSON body' }); }
  const { bucket, record } = payload || {};
  if (!BUCKETS.has(bucket)) return sendJson(res, 400, { error: `Unknown bucket "${bucket}"` });
  if (!record || typeof record.id !== 'string' || !record.id) return sendJson(res, 400, { error: 'record.id is required' });
  try {
    await runSql(cfg,
      `insert into case_hub_records (bucket, id, data, updated_at)
       values ($1, $2, $3::jsonb, now())
       on conflict (bucket, id) do update set data = excluded.data, updated_at = now()`,
      [bucket, record.id, JSON.stringify(record)]
    );
    sendJson(res, 200, { ok: true });
  } catch (e) {
    console.error('pg write failed', bucket, record.id, e.message);
    sendJson(res, 502, { error: e.message });
  }
}

async function handlePgDelete(req, res) {
  const cfg = currentPgConfig();
  if (!cfg.configured) return sendJson(res, 503, { error: 'PG proxy not configured on server' });
  let payload;
  try { payload = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { error: 'Invalid JSON body' }); }
  const { bucket, id } = payload || {};
  if (!BUCKETS.has(bucket)) return sendJson(res, 400, { error: `Unknown bucket "${bucket}"` });
  if (typeof id !== 'string' || !id) return sendJson(res, 400, { error: 'id is required' });
  try {
    await runSql(cfg, `delete from case_hub_records where bucket = $1 and id = $2`, [bucket, id]);
    sendJson(res, 200, { ok: true });
  } catch (e) {
    console.error('pg delete failed', bucket, id, e.message);
    sendJson(res, 502, { error: e.message });
  }
}

// The desktop app gets its version from Electron itself. A browser or cloud host has no such
// channel, so the dashboard asks the server which build it is serving. Read once — the file cannot
// change under a running process without a redeploy.
let cachedVersion;
function appVersion() {
  if (cachedVersion === undefined) {
    try { cachedVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || null; }
    catch (e) { cachedVersion = null; }
  }
  return cachedVersion;
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

function serveStatic(entry, req, res) {
  const url = decodeURIComponent(req.url.split('?')[0]);
  const rel = url === '/' ? entry : url.replace(/^\/+/, '');
  const file = path.resolve(ROOT, rel);
  if (!file.startsWith(ROOT + path.sep) || rel.split(/[\\/]/).some(part => part.startsWith('.')) ||
      !['.html', '.js', '.css', '.svg', '.png', '.jpg', '.ico'].includes(path.extname(file).toLowerCase())) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
}

// ---------- Staff sign-in ----------
// The data routes below used to answer anyone who could reach the server. Staff now sign in here:
// the password is checked against the adminDirectory rows on the server, and the browser gets an
// HttpOnly session cookie. Passwords never leave the server; the browser only sees names and the
// operator fields the CRM already needs.
const crypto = require('crypto');
const SESSION_COOKIE = 'crm_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const sessions = new Map(); // token -> { account, expires }
const failedLogins = new Map(); // lower-cased name -> { count, since }
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function currentSession(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const sess = sessions.get(token);
  if (!sess) return null;
  if (sess.expires < Date.now()) { sessions.delete(token); return null; }
  return sess;
}
function cookieSecureSuffix(req) {
  return req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
}
function setSessionCookie(req, res, token) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${cookieSecureSuffix(req)}`);
}
function clearSessionCookie(req, res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${cookieSecureSuffix(req)}`);
}
// Reads the staff list straight from the database, so the browser can't skip the check.
async function loadStaffAccounts() {
  const cfg = currentPgConfig();
  if (!cfg.configured) throw new Error('PG proxy not configured on server');
  const out = await runSql(cfg, 'select data from case_hub_records where bucket = $1', ['adminDirectory']);
  return (out.rows || [])
    .map(row => (typeof row.data === 'string' ? JSON.parse(row.data) : row.data))
    .filter(a => a && a.name);
}
function samePassword(given, stored) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(stored || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function operatorFields(a) {
  return { id: a.id, name: a.name, canManageSettings: !!a.canManageSettings };
}

async function handleStaffNames(req, res) {
  try {
    const accounts = await loadStaffAccounts();
    sendJson(res, 200, { accounts: accounts.map(operatorFields) });
  } catch (e) {
    console.error('staff list failed', e.message);
    sendJson(res, 502, { error: e.message });
  }
}

async function handleLogin(req, res) {
  let payload;
  try { payload = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { error: 'Invalid JSON body' }); }
  const name = String((payload && payload.name) || '');
  const password = String((payload && payload.password) || '');
  const key = name.toLowerCase();
  const failed = failedLogins.get(key);
  if (failed && Date.now() - failed.since < LOGIN_WINDOW_MS && failed.count >= LOGIN_MAX_FAILURES) {
    return sendJson(res, 429, { error: 'Too many failed attempts. Try again in a few minutes.' });
  }
  try {
    const accounts = await loadStaffAccounts();
    const match = accounts.find(a => a.name === name && samePassword(password, a.password));
    if (!match) {
      const now = Date.now();
      const cur = failedLogins.get(key);
      failedLogins.set(key, cur && now - cur.since < LOGIN_WINDOW_MS ? { count: cur.count + 1, since: cur.since } : { count: 1, since: now });
      return sendJson(res, 401, { error: 'Name or password incorrect.' });
    }
    failedLogins.delete(key);
    const token = crypto.randomBytes(32).toString('hex');
    const account = operatorFields(match);
    sessions.set(token, { account, expires: Date.now() + SESSION_TTL_MS });
    setSessionCookie(req, res, token);
    sendJson(res, 200, { account });
  } catch (e) {
    console.error('login failed', e.message);
    sendJson(res, 502, { error: e.message });
  }
}

function handleMe(req, res) {
  const sess = currentSession(req);
  if (!sess) return sendJson(res, 401, { error: 'Not signed in' });
  sendJson(res, 200, { account: sess.account });
}

function handleLogout(req, res) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token) sessions.delete(token);
  clearSessionCookie(req, res);
  sendJson(res, 200, { ok: true });
}

// ---------- Referral bank-details form (no staff login) ----------
// Referrers open their link on their own phone with no staff account, so they can't use the
// /api/pg/* routes. These two routes are the only door they get: each one touches exactly one
// referral entry on one case, and the server — not the browser — enforces the lock and the
// submission limit. The case id + entry id in the link are random, so the link itself is the key
// — there is no lookup by case code, since short codes are easy to guess.
const REFERRAL_MAX_SUBMITS = 5;
const REFERRAL_FIELDS = ['name', 'ic', 'tin', 'email', 'date', 'bankName', 'bankAccountNo', 'bankAccountHolder'];
const REFERRAL_REQUIRED = ['name', 'ic', 'email', 'date', 'bankName', 'bankAccountNo', 'bankAccountHolder'];

function referralEntries(c) {
  const r = c && c.referral;
  if (!r || !r.hasReferral) return [];
  if (Array.isArray(r.entries)) return r.entries;
  // A case saved before referrals had entries kept one flat set of fields.
  const hadOldData = r.name || r.ic || r.bankName || r.bankAccountNo || r.bankSubmittedAt || r.tin || r.email;
  return hadOldData ? [{ ...r, id: '' }] : [];
}

async function loadCaseRow(cfg, sql, params) {
  const out = await runSql(cfg, sql, params);
  const row = (out.rows || [])[0];
  return row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null;
}

// ref is { caseId, entryId } from the link.
async function resolveReferral(cfg, ref) {
  if (!ref || typeof ref.caseId !== 'string' || !ref.caseId) return null;
  const c = await loadCaseRow(cfg, `select data from case_hub_records where bucket = 'cases' and id = $1`, [ref.caseId]);
  if (!c || c.deletedAt) return null;
  const entries = referralEntries(c);
  if (!entries.length) return null;
  // An old link with no entry id falls back to the first entry.
  const entry = (ref.entryId && entries.find(e => e.id === ref.entryId)) || entries[0];
  return { c, entry };
}

// What the form shows: which job this is for (case, customer, agent), plus this one entry's own
// details. Nothing else on the case leaves the server.
function referralView({ c, entry }) {
  const out = {};
  REFERRAL_FIELDS.forEach(f => { out[f] = entry[f] || ''; });
  return {
    caseNumber: c.caseNumber || String(c.id).slice(0, 6).toUpperCase(),
    customerName: c.customerName || '',
    agentName: c.agentName || '',
    submitCount: Number(entry.submitCount) || 0,
    maxSubmits: REFERRAL_MAX_SUBMITS,
    locked: !!entry.locked,
    bankSubmittedAt: entry.bankSubmittedAt || '',
    entry: out,
  };
}

async function handleReferralGet(req, res) {
  const cfg = currentPgConfig();
  if (!cfg.configured) return sendJson(res, 503, { error: 'PG proxy not configured on server' });
  let payload;
  try { payload = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { error: 'Invalid JSON body' }); }
  try {
    const found = await resolveReferral(cfg, payload);
    if (!found) return sendJson(res, 404, { error: 'Not found' });
    sendJson(res, 200, referralView(found));
  } catch (e) {
    console.error('referral get failed', e.message);
    sendJson(res, 502, { error: 'Could not load. Please try again.' });
  }
}

async function handleReferralSubmit(req, res) {
  const cfg = currentPgConfig();
  if (!cfg.configured) return sendJson(res, 503, { error: 'PG proxy not configured on server' });
  let payload;
  try { payload = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { error: 'Invalid JSON body' }); }
  const fields = (payload && payload.fields) || {};
  const clean = {};
  for (const f of REFERRAL_FIELDS) {
    const v = fields[f] == null ? '' : String(fields[f]).trim();
    if (v.length > 200) return sendJson(res, 400, { error: `${f} is too long` });
    clean[f] = v;
  }
  const missing = REFERRAL_REQUIRED.filter(f => !clean[f]);
  if (missing.length) return sendJson(res, 400, { error: `Missing: ${missing.join(', ')}` });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean.date)) return sendJson(res, 400, { error: 'Invalid date' });
  try {
    const found = await resolveReferral(cfg, payload && payload.ref);
    if (!found) return sendJson(res, 404, { error: 'Not found' });
    const { c, entry } = found;
    if (entry.locked) return sendJson(res, 409, { error: 'These details have been locked by Eternalgy.' });
    const used = Number(entry.submitCount) || 0;
    if (used >= REFERRAL_MAX_SUBMITS) return sendJson(res, 409, { error: 'No submissions left.' });
    const updatedEntry = { ...entry, ...clean, bankSubmittedAt: new Date().toISOString().slice(0, 10), submitCount: used + 1 };
    let referral;
    if (Array.isArray(c.referral.entries)) {
      referral = { ...c.referral, entries: c.referral.entries.map(e => (e === entry ? updatedEntry : e)) };
    } else {
      // Move an old flat referral into the entries list, the same shape the CRM migrates it to.
      const { hasReferral, note } = c.referral;
      updatedEntry.id = crypto.randomBytes(6).toString('base64url').toLowerCase().slice(0, 8);
      referral = { hasReferral: !!hasReferral, note: note || '', entries: [updatedEntry] };
    }
    const record = { ...c, referral };
    await runSql(cfg,
      `update case_hub_records set data = $2::jsonb, updated_at = now() where bucket = 'cases' and id = $1`,
      [c.id, JSON.stringify(record)]
    );
    sendJson(res, 200, referralView({ c: record, entry: updatedEntry }));
  } catch (e) {
    console.error('referral submit failed', e.message);
    sendJson(res, 502, { error: 'Could not save. Please try again.' });
  }
}

// Every /api/pg/* route needs a staff session. Anything else is refused before it reaches SQL.
function requireStaff(req, res, handler) {
  if (!currentSession(req)) return sendJson(res, 401, { error: 'Sign in required' });
  return handler(req, res);
}

function createServer({ entry }) {
  return http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (req.method === 'POST' && url === '/api/auth/staff-names') return handleStaffNames(req, res);
    if (req.method === 'POST' && url === '/api/auth/login') return handleLogin(req, res);
    if (req.method === 'POST' && url === '/api/auth/logout') return handleLogout(req, res);
    if (req.method === 'GET' && url === '/api/auth/me') return handleMe(req, res);
    if (req.method === 'POST' && url === '/api/pg/read') return requireStaff(req, res, handlePgRead);
    if (req.method === 'POST' && url === '/api/pg/write') return requireStaff(req, res, handlePgWrite);
    if (req.method === 'POST' && url === '/api/pg/delete') return requireStaff(req, res, handlePgDelete);
    if (req.method === 'POST' && url === '/api/prod-main/cases') return requireStaff(req, res, handleProdMainCases);
    if (req.method === 'POST' && url === '/api/prod-main/case-id') return requireStaff(req, res, handleProdMainCaseId);
    if (req.method === 'POST' && url === '/api/prod-main/meter-image') return requireStaff(req, res, handleProdMainMeterImage);
    if (req.method === 'POST' && url === '/api/referral/get') return handleReferralGet(req, res);
    if (req.method === 'POST' && url === '/api/referral/submit') return handleReferralSubmit(req, res);
    if (req.method === 'GET' && url === '/api/version') return sendJson(res, 200, { version: appVersion() });
    serveStatic(entry, req, res);
  });
}

function startServer({ entry, port, host = '127.0.0.1' }) {
  return new Promise((resolve, reject) => {
    const server = createServer({ entry });
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

module.exports = { startServer, createServer, setUserDataDir, currentPgConfig };

if (require.main === module) {
  // CLI usage for local dev / the browser preview tool: node serve.cjs <entry> <port>
  const ENTRY = process.argv[2] || process.env.ENTRY || 'index.html.html';
  // A cloud host assigns PORT and routes traffic in from outside, so its PORT wins over the one in
  // the start script and the server listens on every interface. Anywhere else it stays on loopback:
  // this server holds full SQL access to the database and must not be reachable from the LAN.
  const PORT = Number(process.env.PORT || process.argv[3]) || 8935;
  const HOST = process.env.HOST || '0.0.0.0';
  startServer({ entry: ENTRY, port: PORT, host: HOST }).then(() => {
    const cfg = currentPgConfig();
    console.log(`CRM running at http://${HOST}:${PORT}/ (entry: ${ENTRY}, pg proxy: ${cfg.configured ? 'configured' : 'NOT configured'})`);
  });
}
