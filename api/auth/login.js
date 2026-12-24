const { createAuthRecord, hashPassword, readAuthRecord, safeEqual, sameOrigin, setSession } = require('../../lib/supabase');
const { getSchema } = require('../../lib/schema-loader');
const { createRateLimiter } = require('../../lib/rate-limiter');

// Per-instance rate limiter (serverless note: cross-instance limiting requires external storage).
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

  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password) return res.status(400).json({ error: 'أدخل كلمة المرور.' });

  try {
    let auth = await readAuthRecord();
    if (auth) {
      const { passwordHash } = await hashPassword(password, auth.salt);
      if (!safeEqual(passwordHash, auth.password_hash)) {
        limiter.recordFailure(ip);
        return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
      }
      limiter.reset(ip);
      setSession(res, auth.session_secret);
      return res.json({ success: true });
    }

    const initialPassword = typeof process.env.DASHBOARD_PASSWORD === 'string' ? process.env.DASHBOARD_PASSWORD : '';
    if (initialPassword.length < 8) {
      return res.status(409).json({ error: 'أنشئ كلمة مرور اللوحة أولاً أو أضف DASHBOARD_PASSWORD في Vercel.' });
    }
    if (!safeEqual(password, initialPassword)) {
      limiter.recordFailure(ip);
      return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
    }

    auth = await createAuthRecord(password);
    limiter.reset(ip);
    setSession(res, auth.session_secret);
    return res.json({ success: true });
  } catch (error) {
    return res.status(503).json({
      error: error?.code === 'MISSING_AUTH_TABLE'
        ? error.message
        : 'تعذر الاتصال بـ Supabase. تحقق من إعدادات Vercel.',
    });
  }
};
