const {
  checkSupabaseHealth,
  clearSession,
  config,
  createAuthRecord,
  getAdmin,
  hashPassword,
  readAuthRecord,
  safeEqual,
  sameOrigin,
  setSession,
  updateAuthRecord,
  verifySession,
} = require('../lib/supabase');
const { getSchema } = require('../lib/schema-loader');
const { createRateLimiter } = require('../lib/rate-limiter');

// Per-instance rate limiters (serverless note: cross-instance limiting requires external storage).
const loginLimiter = createRateLimiter(getSchema().rateLimit);
const setupLimiter = createRateLimiter(getSchema().rateLimit);

function clientKey(req) {
  const fwd = typeof req.headers?.['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'].split(',')[0].trim() : '';
  return fwd || req.socket?.remoteAddress || 'unknown';
}

function resolveAction(req) {
  if (typeof req.query?.action === 'string' && req.query.action.trim()) {
    return req.query.action.trim().toLowerCase();
  }
  const pathname = String(req.url || '').split('?')[0];
  const match = pathname.match(/\/api\/auth\/([a-z0-9-]+)\/?$/i);
  return match ? match[1].toLowerCase() : '';
}

async function handleStatus(req, res) {
  if (req.method !== 'GET') return res.status(405).end();
  try {
    config();
    const auth = await readAuthRecord();
    if (auth) {
      return res.json({
        configured: true,
        authenticated: verifySession(req, auth.session_secret),
        mode: 'cloud',
      });
    }
    const initialPassword = typeof process.env.DASHBOARD_PASSWORD === 'string' ? process.env.DASHBOARD_PASSWORD : '';
    if (initialPassword.length >= 8) {
      return res.json({ configured: true, authenticated: false, mode: 'cloud' });
    }
    const setupCode = typeof process.env.DASHBOARD_SETUP_CODE === 'string' ? process.env.DASHBOARD_SETUP_CODE.trim() : '';
    if (setupCode.length >= 6) {
      return res.json({ configured: false, authenticated: false, mode: 'cloud' });
    }
    return res.status(503).json({
      configured: false,
      authenticated: false,
      error: 'أضف DASHBOARD_PASSWORD (8 أحرف على الأقل) في إعدادات Vercel لتفعيل الدخول الأول.',
    });
  } catch (error) {
    return res.status(503).json({
      configured: false,
      authenticated: false,
      error: error?.code === 'MISSING_AUTH_TABLE'
        ? error.message
        : 'إعداد Supabase غير مكتمل في Vercel.',
    });
  }
}

async function handleLogin(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  if (!sameOrigin(req)) return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });

  const ip = clientKey(req);
  if (loginLimiter.check(ip).blocked) {
    return res.status(429).json({ error: 'محاولات كثيرة. انتظر 15 دقيقة ثم حاول مجدداً.' });
  }

  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password) return res.status(400).json({ error: 'أدخل كلمة المرور.' });

  try {
    let auth = await readAuthRecord();
    if (auth) {
      const { passwordHash } = await hashPassword(password, auth.salt);
      if (!safeEqual(passwordHash, auth.password_hash)) {
        loginLimiter.recordFailure(ip);
        return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
      }
      loginLimiter.reset(ip);
      setSession(res, auth.session_secret);
      return res.json({ success: true });
    }

    const initialPassword = typeof process.env.DASHBOARD_PASSWORD === 'string' ? process.env.DASHBOARD_PASSWORD : '';
    if (initialPassword.length < 8) {
      return res.status(409).json({ error: 'أنشئ كلمة مرور اللوحة أولاً أو أضف DASHBOARD_PASSWORD في Vercel.' });
    }
    if (!safeEqual(password, initialPassword)) {
      loginLimiter.recordFailure(ip);
      return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
    }

    auth = await createAuthRecord(password);
    loginLimiter.reset(ip);
    setSession(res, auth.session_secret);
    return res.json({ success: true });
  } catch (error) {
    return res.status(503).json({
      error: error?.code === 'MISSING_AUTH_TABLE'
        ? error.message
        : 'تعذر الاتصال بـ Supabase. تحقق من إعدادات Vercel.',
    });
  }
}

async function handleLogout(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  if (!sameOrigin(req)) return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });
  clearSession(res);
  return res.json({ success: true });
}

async function handleSetup(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  if (!sameOrigin(req)) return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });

  const ip = clientKey(req);
  if (setupLimiter.check(ip).blocked) {
    return res.status(429).json({ error: 'محاولات كثيرة. انتظر 15 دقيقة ثم حاول مجدداً.' });
  }

  const expectedCode = typeof process.env.DASHBOARD_SETUP_CODE === 'string'
    ? process.env.DASHBOARD_SETUP_CODE.trim().toUpperCase()
    : '';
  if (expectedCode.length < 6) {
    return res.status(403).json({ error: 'الإعداد المباشر غير مفعّل. أضف DASHBOARD_PASSWORD أو DASHBOARD_SETUP_CODE في Vercel.' });
  }

  const submittedCode = String(req.body?.setupCode || '').trim().toUpperCase();
  if (!safeEqual(submittedCode, expectedCode)) {
    setupLimiter.recordFailure(ip);
    return res.status(403).json({ error: 'رمز الإعداد غير صحيح.' });
  }

  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (password.length < 8 || password.length > 256) {
    return res.status(400).json({ error: 'كلمة المرور يجب أن تتكون من 8 أحرف على الأقل.' });
  }

  try {
    const existing = await readAuthRecord();
    if (existing) return res.status(409).json({ error: 'تم إعداد كلمة المرور مسبقاً.' });
    const created = await createAuthRecord(password);
    setupLimiter.reset(ip);
    setSession(res, created.session_secret);
    return res.json({ success: true });
  } catch (error) {
    return res.status(error?.status || 503).json({ error: error?.message || 'تعذر إنشاء كلمة المرور.' });
  }
}

async function handlePassword(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  if (!sameOrigin(req)) return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });

  const admin = await getAdmin(req, res).catch(() => null);
  if (!admin) return res.status(401).json({ error: 'سجّل الدخول لمتابعة استخدام لوحة التحكم.' });

  const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

  if (!currentPassword) {
    return res.status(400).json({ error: 'أدخل كلمة المرور الحالية.' });
  }
  if (newPassword.length < 8 || newPassword.length > 256) {
    return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تتكون من 8 أحرف على الأقل.' });
  }
  if (newPassword === currentPassword) {
    return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تختلف عن كلمة المرور الحالية.' });
  }

  try {
    const auth = await readAuthRecord();
    if (!auth) return res.status(409).json({ error: 'لم يتم إعداد كلمة المرور بعد.' });

    const { passwordHash } = await hashPassword(currentPassword, auth.salt);
    if (!safeEqual(passwordHash, auth.password_hash)) {
      return res.status(401).json({ error: 'كلمة المرور الحالية غير صحيحة.' });
    }

    const updated = await updateAuthRecord(newPassword);
    setSession(res, updated.session_secret);
    return res.json({ success: true, message: 'تم تغيير كلمة المرور بنجاح.' });
  } catch (error) {
    return res.status(503).json({ error: error?.message || 'تعذر تحديث كلمة المرور في Supabase.' });
  }
}

async function handleHealth(req, res) {
  if (req.method !== 'GET') return res.status(405).end();
  const admin = await getAdmin(req, res).catch(() => null);
  if (!admin) return res.status(401).json({ error: 'سجّل الدخول لمتابعة استخدام لوحة التحكم.' });
  const supabase = await checkSupabaseHealth();
  return res.json({
    mode: 'cloud',
    supabase,
    googleSheetsConfigured: Boolean(process.env.GOOGLE_SHEET_WEBHOOK && process.env.GOOGLE_SHEET_ACCESS_TOKEN),
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
  });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const action = resolveAction(req);
  if (action === 'status') return handleStatus(req, res);
  if (action === 'health') return handleHealth(req, res);
  if (action === 'login') return handleLogin(req, res);
  if (action === 'logout') return handleLogout(req, res);
  if (action === 'setup') return handleSetup(req, res);
  if (action === 'password') return handlePassword(req, res);
  return res.status(404).json({ error: 'مسار المصادقة غير موجود.' });
};
