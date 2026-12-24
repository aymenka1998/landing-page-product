const crypto = require('crypto');
const { promisify } = require('util');

const scryptAsync = promisify(crypto.scrypt);
const COOKIE = 'dashboard_session';
const SESSION_SECONDS = 8 * 60 * 60;

function config() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) throw new Error('Supabase environment is incomplete.');
  return { url: url.replace(/\/$/, ''), serviceKey };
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

async function rest(path, options = {}) {
  const c = config();
  return fetch(`${c.url}/rest/v1/${path}`, {
    ...options,
    headers: serviceHeaders({
      'Content-Type': 'application/json',
      ...options.headers,
    }),
    cache: 'no-store',
  });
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
    throw new Error('تعذر قراءة إعدادات الدخول من Supabase.');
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
  if (!response.ok) throw new Error('تعذر حفظ كلمة المرور في Supabase.');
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
  if (!response.ok) throw new Error('تعذر تحديث كلمة المرور في Supabase.');
  return { salt, password_hash: passwordHash, session_secret: sessionSecret };
}

async function getAdmin(req) {
  const auth = await readAuthRecord();
  if (!auth?.session_secret) return null;
  if (!verifySession(req, auth.session_secret)) return null;
  return { authenticated: true };
}

module.exports = {
  config,
  COOKIE,
  SESSION_SECONDS,
  clearSession,
  createAuthRecord,
  getAdmin,
  hashPassword,
  readAuthRecord,
  rest,
  safeEqual,
  sameOrigin,
  serviceHeaders,
  setSession,
  updateAuthRecord,
  verifySession,
};
