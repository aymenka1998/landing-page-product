const { getAdmin, rest, sameOrigin } = require('../lib/supabase');
const { callSheet } = require('../lib/orders');
const { createShippingStore } = require('../lib/shipping-store');
const { buildCredentialsStatus, validateShippingSettings } = require('../lib/shipping');
const { CARRIER_PRESETS, dispatchOrderToCarrier, syncCarrierFees } = require('../lib/carriers');

async function resolveSheetTab(slug) {
  if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return undefined;
  try {
    const response = await rest(`products?slug=eq.${encodeURIComponent(slug)}&select=sheet_tab&limit=1`);
    const rows = await response.json().catch(() => null);
    if (response.ok && typeof rows?.[0]?.sheet_tab === 'string' && rows[0].sheet_tab.trim()) {
      return rows[0].sheet_tab.trim();
    }
  } catch {}
  return undefined;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'PUT', 'POST'].includes(req.method)) return res.status(405).end();
  if (req.method !== 'GET' && !sameOrigin(req)) {
    return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });
  }
  const admin = await getAdmin(req, res).catch(() => null);
  if (!admin) return res.status(401).json({ error: 'سجّل الدخول لمتابعة استخدام لوحة التحكم.' });

  const store = createShippingStore({ useSupabase: true });
  const action = typeof req.query?.action === 'string' ? req.query.action : '';

  try {
    if (req.method === 'GET') {
      const settings = await store.loadSettings();
      const { credentials, source } = await store.loadCredentials();
      return res.json({
        settings,
        credentialsStatus: buildCredentialsStatus(credentials, source),
        presets: CARRIER_PRESETS,
      });
    }

    if (req.method === 'PUT') {
      const body = req.body || {};
      const payload = body.settings && typeof body.settings === 'object' ? body.settings : body;
      const check = validateShippingSettings(payload);
      if (!check.valid) return res.status(400).json({ error: check.error });

      const saved = await store.saveSettings(check.normalized);
      let credentialsStatus;
      if (body.credentials && typeof body.credentials === 'object') {
        const hasUpdate = Boolean(
          body.credentials.clear ||
          (typeof body.credentials.apiId === 'string' && body.credentials.apiId.trim() !== '') ||
          (typeof body.credentials.apiToken === 'string' && body.credentials.apiToken.trim() !== ''),
        );
        if (hasUpdate) {
          credentialsStatus = await store.saveCredentials({
            apiId: body.credentials.apiId,
            apiToken: body.credentials.apiToken,
            clear: Boolean(body.credentials.clear),
          });
        }
      }
      if (!credentialsStatus) {
        const { credentials, source } = await store.loadCredentials();
        credentialsStatus = buildCredentialsStatus(credentials, source);
      }
      return res.json({
        success: true,
        message: 'تم حفظ إعدادات وأسعار التوصيل للـ 69 ولاية بنجاح.',
        settings: saved,
        credentialsStatus,
      });
    }

    if (req.method === 'POST' && action === 'sync') {
      const body = req.body || {};
      const currentSettings = await store.loadSettings();
      const carrier = typeof body.carrier === 'string' ? body.carrier : currentSettings.carrier;
      const originWilayaCode = Number(body.originWilayaCode || currentSettings.originWilayaCode || 24);
      const ecotrackBaseUrl = typeof body.ecotrackBaseUrl === 'string'
        ? body.ecotrackBaseUrl
        : currentSettings.ecotrackBaseUrl;

      let { credentials } = await store.loadCredentials();
      const overrideApiId = typeof body.apiId === 'string' && body.apiId.trim() ? body.apiId.trim() : '';
      const overrideApiToken = typeof body.apiToken === 'string' && body.apiToken.trim() ? body.apiToken.trim() : '';
      if (overrideApiId || overrideApiToken) {
        await store.saveCredentials({ apiId: overrideApiId, apiToken: overrideApiToken });
        credentials = (await store.loadCredentials()).credentials;
      }

      const synced = await syncCarrierFees({
        carrier,
        originWilayaCode,
        ecotrackBaseUrl,
        credentials,
        currentWilayas: currentSettings.wilayas,
      });

      const updatedSettings = await store.saveSettings({
        ...currentSettings,
        carrier,
        carrierLabel: CARRIER_PRESETS[carrier]?.name || currentSettings.carrierLabel,
        originWilayaCode,
        ecotrackBaseUrl,
        lastSyncedAt: synced.syncedAt,
        wilayas: synced.wilayas,
      });
      const { credentials: finalCreds, source } = await store.loadCredentials();

      return res.json({
        success: true,
        message: `تمت مزامنة أسعار ${synced.directMatches} ولاية مباشرة${synced.inheritedMatches ? ` وورثت ${synced.inheritedMatches} ولاية جديدة تسعيرة ولايتها الأم تلقائياً` : ''}.`,
        settings: updatedSettings,
        credentialsStatus: buildCredentialsStatus(finalCreds, source),
        directMatches: synced.directMatches,
        inheritedMatches: synced.inheritedMatches,
      });
    }

    if (req.method === 'POST' && action === 'dispatch') {
      const body = req.body || {};
      const order = body.order && typeof body.order === 'object' ? body.order : null;
      if (!order) return res.status(400).json({ error: 'بيانات الطلب غير صالحة.' });

      const settings = await store.loadSettings();
      const { credentials } = await store.loadCredentials();
      const carrier = typeof body.carrier === 'string' && body.carrier ? body.carrier : settings.carrier;

      const dispatched = await dispatchOrderToCarrier({
        carrier,
        settings,
        credentials,
        order,
      });

      let sheetUpdated = false;
      try {
        const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
        const sheetTab = await resolveSheetTab(slug);
        await callSheet('update', {
          ...(Number.isInteger(Number(order.rowNumber)) && Number(order.rowNumber) >= 2 ? { rowNumber: Number(order.rowNumber) } : {}),
          ...(order.orderId ? { orderId: String(order.orderId).trim() } : {}),
          status: 'قيد التوصيل',
          carrier: dispatched.carrier,
          trackingCode: dispatched.tracking,
          ...(sheetTab ? { sheetTab } : {}),
        });
        sheetUpdated = true;
      } catch {}

      return res.json({
        success: true,
        message: `تم إرسال الطلب إلى ${CARRIER_PRESETS[dispatched.carrier]?.name || dispatched.carrier} بنجاح — رقم التتبع: ${dispatched.tracking}`,
        ...dispatched,
        sheetUpdated,
      });
    }

    return res.status(404).json({ error: 'عملية غير معروفة.' });
  } catch (error) {
    return res.status(error.status || 503).json({ error: error.message || 'تعذرت معالجة طلب التوصيل.' });
  }
};
