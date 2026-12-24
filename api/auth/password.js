const { getAdmin, hashPassword, readAuthRecord, safeEqual, sameOrigin, setSession, updateAuthRecord } = require('../../lib/supabase');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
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
};
