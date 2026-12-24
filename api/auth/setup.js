const { createAuthRecord, readAuthRecord, safeEqual, sameOrigin, setSession } = require('../../lib/supabase');
const { getSchema } = require('../../lib/schema-loader');
const { createRateLimiter } = require('../../lib/rate-limiter');

// Per-instance rate limiter for setup code attempts.
const limiter = createRateLimiter(getSchema().rateLimit);

function clientKey(req) {
  const fwd = typeof req.headers?.['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'].split(',')[0].trim() : '';
  return fwd || req.socket?.remoteAddress || 'unknown';
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).end();
  if (!sameOrigin(req)) return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });

  const ip = clientKey(req);
  if (limiter.check(ip).blocked) {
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
    limiter.recordFailure(ip);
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
    limiter.reset(ip);
    setSession(res, created.session_secret);
    return res.json({ success: true });
  } catch (error) {
    return res.status(error?.status || 503).json({ error: error?.message || 'تعذر إنشاء كلمة المرور.' });
  }
};
