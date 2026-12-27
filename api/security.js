const { getAdmin, sameOrigin } = require('../lib/supabase');
const { callSheet: defaultCallSheet } = require('../lib/orders');
const { createSecurityStore } = require('../lib/security-store');
const { createSecurityHandlers } = require('../lib/security-handlers');
const { createKeyedLock } = require('../lib/concurrency-lock');

function createSecurityApiHandler({
  getAdminFn = getAdmin,
  sameOriginFn = sameOrigin,
  store = null,
  callSheet = defaultCallSheet,
} = {}) {
  const lock = createKeyedLock();

  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (!['GET', 'PUT', 'POST', 'DELETE'].includes(req.method)) return res.status(405).end();

    const admin = await getAdminFn(req, res).catch(() => null);
    if (!admin) return res.status(401).json({ error: 'سجّل الدخول لمتابعة استخدام لوحة التحكم.' });

    if (req.method !== 'GET' && !sameOriginFn(req)) {
      return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });
    }

    const activeStore = store || createSecurityStore({ useSupabase: true });
    const handlers = createSecurityHandlers({
      store: activeStore,
      callSheet,
      withLock: (key, fn) => lock.withLock(key, fn),
    });

    const action = typeof req.query?.action === 'string' ? req.query.action.trim().toLowerCase() : '';

    try {
      if (req.method === 'GET' && !action) {
        return res.json(await handlers.getOverview());
      }
      if (req.method === 'PUT' && !action) {
        return res.json(await handlers.updateSettings(req.body || {}));
      }
      if (req.method === 'POST' && action === 'blacklist') {
        return res.json(await handlers.addBlacklist(req.body || {}));
      }
      if (req.method === 'DELETE' && action === 'blacklist') {
        const target = req.body?.phone || req.body?.id || req.query?.phone || req.query?.id || '';
        return res.json(await handlers.removeBlacklist(target));
      }
      if (req.method === 'POST' && action === 'restore') {
        return res.json(await handlers.restoreBlockedOrder(req.body?.id || ''));
      }
      if (req.method === 'DELETE' && action === 'blocked') {
        const target = req.body?.id || req.query?.id || '';
        return res.json(await handlers.deleteBlockedOrder(target));
      }
      return res.status(404).json({ error: 'عملية الأمان غير معروفة.' });
    } catch (error) {
      return res.status(error.status || 503).json({ error: error.message || 'تعذرت معالجة طلب الحماية.' });
    }
  };
}

const defaultHandler = createSecurityApiHandler();
module.exports = defaultHandler;
module.exports.createSecurityApiHandler = createSecurityApiHandler;
