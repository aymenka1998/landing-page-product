const crypto = require('crypto');
const { promisify } = require('util');

const scryptAsync = promisify(crypto.scrypt);
const COOKIE = 'dashboard_session';
const SESSION_SECONDS = 8 * 60 * 60;
const DEFAULT_TIMEOUT_MS = 15000;

function config() {
  const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const serviceKey = String(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !serviceKey) {
    const err = new Error('إعدادات Supabase غير مكتملة (تحقق من NEXT_PUBLIC_SUPABASE_URL و SUPABASE_SECRET_KEY).');
    err.code = 'SUPABASE_ENV_INCOMPLETE';
    err.status = 503;
    throw err;
  }
  return { url: url.replace(/\/+$/, ''), serviceKey };
}

function serviceHeaders(extra = {}) {
  const c = config();
  const isJwt = c.serviceKey.split('.').length === 3;
  return {
    apikey: c.serviceKey,
    ...(isJwt ? { Authorization: `Bearer ${c.serviceKey}` } : {}),
    ...extra,
  };
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = await scryptAsync(String(password), salt, 64);
  return { salt, passwordHash: Buffer.from(derived).toString('hex') };
}

function signSession(secret, expiresAt = Date.now() + SESSION_SECONDS * 1000) {
  const body = Buffer.from(JSON.stringify({ v: 1, exp: expiresAt })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function readRawCookie(req) {
  const raw = (req.headers.cookie || '').split(';').map((x) => x.trim()).find((x) => x.startsWith(`${COOKIE}=`));
  return raw ? decodeURIComponent(raw.slice(COOKIE.length + 1)) : '';
}

function verifySession(req, sessionSecret) {
  if (!sessionSecret) return false;
  const token = readRawCookie(req);
  const [body, signature] = token.split('.');
  if (!body || !signature) return false;
  const expected = crypto.createHmac('sha256', sessionSecret).update(body).digest('base64url');
  if (!safeEqual(signature, expected)) return false;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return Number(payload?.exp) > Date.now();
  } catch {
    return false;
  }
}

function setSession(res, sessionSecret) {
  const token = signSession(sessionSecret);
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}`);
}

function clearSession(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function parseSupabaseError(response, body, fallbackMessage = 'تعذر الاتصال بخدمات Supabase.') {
  const status = Number(response?.status || 502);
  const code = String(body?.code || '');
  if (status === 401 || status === 403 || code === 'PGRST301' || code === '42501') {
    const err = new Error('رفض Supabase الطلب (تحقق من صحة SUPABASE_SECRET_KEY وصلاحياته).');
    err.code = 'SUPABASE_AUTH_ERROR';
    err.status = 502;
    return err;
  }
  if (status === 404 || code === '42P01' || code === 'PGRST205') {
    const err = new Error('جدول مطلوب غير موجود في Supabase. شغّل أحدث ملف supabase/schema.sql في Supabase SQL Editor.');
    err.code = 'SUPABASE_MISSING_TABLE';
    err.status = 503;
    return err;
  }
  if (status === 409 || code === '23505') {
    const err = new Error('يوجد تعارض في البيانات (قيمة مكررة في Supabase).');
    err.code = 'SUPABASE_CONFLICT';
    err.status = 409;
    return err;
  }
  const err = new Error(fallbackMessage);
  err.code = code || `SUPABASE_HTTP_${status}`;
  err.status = status >= 500 ? 502 : status;
  return err;
}

async function rest(path, options = {}) {
  const c = config();
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...fetchOpts } = options;
  const signal = fetchOpts.signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined);
  return fetch(`${c.url}/rest/v1/${path}`, {
    ...fetchOpts,
    headers: serviceHeaders({
      'Content-Type': 'application/json',
      ...fetchOpts.headers,
    }),
    cache: 'no-store',
    ...(signal ? { signal } : {}),
  });
}

async function storageFetch(storageSubPath, options = {}) {
  const c = config();
  const { timeoutMs = 25000, ...fetchOpts } = options;
  const signal = fetchOpts.signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined);
  const cleanSubPath = String(storageSubPath || '').replace(/^\/+/, '');
  return fetch(`${c.url}/storage/v1/${cleanSubPath}`, {
    ...fetchOpts,
    headers: serviceHeaders(fetchOpts.headers || {}),
    cache: 'no-store',
    ...(signal ? { signal } : {}),
  });
}

function buildMigratedProductRecord(legacyData, defaultSlug = 'main-product') {
  const base = legacyData && typeof legacyData === 'object' && !Array.isArray(legacyData) ? legacyData : {};
  const allowedTemplates = new Set(['storedz', 'classic', 'luxury', 'modern', 'medical', 'cosmetics']);
  const templateId = typeof base.template_id === 'string' && allowedTemplates.has(base.template_id.trim())
    ? base.template_id.trim()
    : 'storedz';
  const themeColor = typeof base.theme_color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(base.theme_color.trim())
    ? base.theme_color.trim()
    : '#0f766e';
  const sheetTab = typeof base.sheet_tab === 'string' && base.sheet_tab.trim() && base.sheet_tab.trim().length <= 100
    ? base.sheet_tab.trim()
    : 'Orders';
  const data = {
    ...base,
    slug: defaultSlug,
    template_id: templateId,
    theme_color: themeColor,
    sheet_tab: sheetTab,
  };
  return {
    slug: defaultSlug,
    template_id: templateId,
    theme_color: themeColor,
    sheet_tab: sheetTab,
    data,
  };
}

async function readAuthRecord() {
  const response = await rest('dashboard_auth?id=eq.1&select=salt,password_hash,session_secret&limit=1');
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const code = String(body?.code || '');
    if (response.status === 404 || code === '42P01' || code === 'PGRST205') {
      const error = new Error('جدول dashboard_auth غير موجود بعد. شغّل أحدث ملف supabase/schema.sql في Supabase SQL Editor.');
      error.code = 'MISSING_AUTH_TABLE';
      throw error;
    }
    throw parseSupabaseError(response, body, 'تعذر قراءة إعدادات الدخول من Supabase.');
  }
  return Array.isArray(body) && body[0] ? body[0] : null;
}

async function createAuthRecord(password) {
  const { salt, passwordHash } = await hashPassword(password);
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const response = await rest('dashboard_auth', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      id: 1,
      salt,
      password_hash: passwordHash,
      session_secret: sessionSecret,
      updated_at: new Date().toISOString(),
    }),
  });
  if (response.status === 409) {
    const error = new Error('تم إعداد كلمة المرور مسبقاً.');
    error.status = 409;
    throw error;
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw parseSupabaseError(response, body, 'تعذر حفظ كلمة المرور في Supabase.');
  }
  return { salt, password_hash: passwordHash, session_secret: sessionSecret };
}

async function updateAuthRecord(password) {
  const { salt, passwordHash } = await hashPassword(password);
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const response = await rest('dashboard_auth?id=eq.1', {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      salt,
      password_hash: passwordHash,
      session_secret: sessionSecret,
      updated_at: new Date().toISOString(),
    }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw parseSupabaseError(response, body, 'تعذر تحديث كلمة المرور في Supabase.');
  }
  return { salt, password_hash: passwordHash, session_secret: sessionSecret };
}

async function getAdmin(req) {
  const auth = await readAuthRecord();
  if (!auth?.session_secret) return null;
  if (!verifySession(req, auth.session_secret)) return null;
  return { authenticated: true };
}

const HEALTH_TABLES = [
  'products',
  'product_settings',
  'dashboard_auth',
  'shipping_settings',
  'shipping_credentials',
  'security_config',
  'security_public_config',
  'security_blacklist',
  'blocked_orders',
  'order_signals',
];

async function checkSupabaseHealth({ restFn = rest, storageFetchFn = storageFetch } = {}) {
  let cfg;
  try {
    cfg = config();
  } catch (err) {
    return {
      configured: false,
      ok: false,
      error: err.message,
      tables: {},
      storageBucket: { ok: false, error: 'غير مهيأ' },
    };
  }

  let hostLabel = '';
  try { hostLabel = new URL(cfg.url).host; } catch {}

  const tableEntries = await Promise.all(
    HEALTH_TABLES.map(async (table) => {
      try {
        const res = await restFn(`${table}?select=*&limit=1`, { timeoutMs: 8000 });
        if (res.ok) return [table, { ok: true, status: res.status }];
        const body = await res.json().catch(() => null);
        const code = String(body?.code || '');
        const missing = res.status === 404 || code === '42P01' || code === 'PGRST205';
        const authErr = res.status === 401 || res.status === 403;
        return [table, {
          ok: false,
          status: res.status,
          code,
          error: authErr ? 'مفتاح Supabase مرفوض' : (missing ? 'الجدول غير موجود (شغّل schema.sql)' : `خطأ HTTP ${res.status}`),
        }];
      } catch (err) {
        return [table, { ok: false, status: 0, error: err?.name === 'TimeoutError' ? 'انتهت مهلة الاتصال' : 'فشل الاتصال الشبكي' }];
      }
    }),
  );

  const tables = Object.fromEntries(tableEntries);

  let storageBucket = { ok: false, public: false, error: '' };
  try {
    const bucketRes = await storageFetchFn('bucket/product-images', { method: 'GET', timeoutMs: 8000 });
    const bucketBody = await bucketRes.json().catch(() => null);
    if (bucketRes.ok && bucketBody) {
      storageBucket = {
        ok: true,
        public: Boolean(bucketBody.public),
        error: bucketBody.public ? '' : 'حاوية product-images ليست عامة (public=false)',
      };
    } else {
      storageBucket = {
        ok: false,
        public: false,
        status: bucketRes.status,
        error: bucketRes.status === 404 || bucketRes.status === 400
          ? 'حاوية الصور product-images غير موجودة (شغّل schema.sql)'
          : `تعذر فحص حاوية الصور (HTTP ${bucketRes.status})`,
      };
    }
  } catch (err) {
    storageBucket = {
      ok: false,
      public: false,
      error: err?.name === 'TimeoutError' ? 'انتهت مهلة فحص Storage' : 'تعذر الاتصال بـ Supabase Storage',
    };
  }

  const missingTables = Object.entries(tables).filter(([, v]) => !v.ok).map(([k]) => k);
  const ok = missingTables.length === 0 && storageBucket.ok && storageBucket.public;

  return {
    configured: true,
    ok,
    host: hostLabel,
    tables,
    missingTables,
    storageBucket,
  };
}

module.exports = {
  COOKIE,
  DEFAULT_TIMEOUT_MS,
  HEALTH_TABLES,
  SESSION_SECONDS,
  buildMigratedProductRecord,
  checkSupabaseHealth,
  clearSession,
  config,
  createAuthRecord,
  getAdmin,
  hashPassword,
  parseSupabaseError,
  readAuthRecord,
  rest,
  safeEqual,
  sameOrigin,
  serviceHeaders,
  setSession,
  storageFetch,
  updateAuthRecord,
  verifySession,
};
