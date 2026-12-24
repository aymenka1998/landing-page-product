const { config, readAuthRecord, verifySession } = require('../../lib/supabase');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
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
};
