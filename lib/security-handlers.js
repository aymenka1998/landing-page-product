const { normalizeSecuritySettings } = require('./anti-fraud');

function buildRestoreSheetPayload(record) {
  const payload = record.order_payload && typeof record.order_payload === 'object' ? record.order_payload : {};
  return {
    ...payload,
    orderId: payload.orderId || `RST-${record.id}`,
    name: payload.name || record.customer_name || '',
    customerName: payload.customerName || payload.name || record.customer_name || '',
    phone: payload.phone || record.phone || '',
    city: payload.city || record.city || '',
    address: payload.address || record.address || '',
    product: payload.product || record.product || '',
    qty: Number(payload.qty || payload.quantity || record.quantity || 1),
    quantity: Number(payload.quantity || payload.qty || record.quantity || 1),
    deliveryType: payload.deliveryType || record.delivery_type || 'home',
    shippingFee: Number(payload.shippingFee ?? record.shipping_fee ?? 0),
    total: Number(payload.total ?? record.total ?? 0),
    status: 'جديد',
    notes: [
      payload.notes ? String(payload.notes).trim() : '',
      '[تمت استعادته يدوياً من قائمة المحظورة]',
    ].filter(Boolean).join(' — '),
    sheetTab: record.sheet_tab || payload.sheetTab || 'Orders',
  };
}

function createSecurityHandlers({ store, callSheet, withLock = (_key, fn) => fn() }) {
  async function getOverview() {
    const { settings, secrets } = await store.loadConfigAndSecrets();
    const [blacklist, blockedOrders] = await Promise.all([
      store.listBlacklist(),
      store.listBlockedOrders(),
    ]);
    return {
      settings,
      secretsStatus: store.buildSecretsStatus(secrets),
      blacklist,
      blockedOrders,
    };
  }

  async function updateSettings(body = {}) {
    const rawSettings = body.settings && typeof body.settings === 'object' ? body.settings : body;
    const normalized = normalizeSecuritySettings(rawSettings);
    const saved = await withLock('security-config', () => store.saveConfigAndSecrets({
      settings: normalized,
      turnstileSecretKey: typeof body.turnstileSecretKey === 'string' ? body.turnstileSecretKey : undefined,
      clearTurnstileSecret: Boolean(body.clearTurnstileSecret),
    }));
    return {
      success: true,
      message: saved.settings.mode === 'monitor'
        ? 'تم حفظ إعدادات الحماية (وضع المراقبة نشط — لا حظر تلقائي).'
        : 'تم حفظ إعدادات الحماية (وضع الحماية النشطة مفعّل).',
      ...saved,
    };
  }

  async function addBlacklist(body = {}) {
    const entry = await withLock('security-blacklist', () => store.addToBlacklist({
      phone: body.phone,
      reason: body.reason,
    }));
    return {
      success: true,
      message: `تمت إضافة الرقم ${entry.phone} إلى القائمة السوداء اليدوية.`,
      entry,
      blacklist: await store.listBlacklist(),
    };
  }

  async function removeBlacklist(phoneOrId) {
    await withLock('security-blacklist', () => store.removeFromBlacklist(phoneOrId));
    return {
      success: true,
      message: 'تمت إزالة الرقم من القائمة السوداء.',
      blacklist: await store.listBlacklist(),
    };
  }

  async function restoreBlockedOrder(id) {
    const cleanId = String(id || '').trim();
    if (!cleanId) {
      throw Object.assign(new Error('معرّف الطلب المحظور غير صالح.'), { status: 400 });
    }

    return withLock(`security-restore:${cleanId}`, async () => {
      // Atomically claim order (quarantined -> restoring). Prevents duplicate sends on double-click or race.
      const claimed = await store.claimBlockedOrderForRestore(cleanId);
      const sheetPayload = buildRestoreSheetPayload(claimed);

      try {
        const sheetResult = await callSheet('create', sheetPayload);
        await store.updateBlockedOrderStatus(cleanId, 'restored');
        return {
          success: true,
          message: 'تمت استعادة الطلب وإرساله إلى جدول الطلبات بنجاح.',
          orderId: sheetResult?.orderId || sheetPayload.orderId,
          blockedOrders: await store.listBlockedOrders(),
        };
      } catch (error) {
        // Fail-safe rollback: if sending to Google Sheets fails, keep the order quarantined!
        await store.updateBlockedOrderStatus(cleanId, 'quarantined').catch(() => {});
        throw Object.assign(
          new Error(error?.message || 'تعذر إرسال الطلب المستعاد إلى Google Sheets. بقي الطلب في القائمة المحظورة.'),
          { status: 502 },
        );
      }
    });
  }

  async function deleteBlockedOrder(id) {
    const cleanId = String(id || '').trim();
    if (!cleanId) {
      throw Object.assign(new Error('معرّف الطلب المحظور غير صالح.'), { status: 400 });
    }
    await withLock(`security-restore:${cleanId}`, () => store.deleteBlockedOrder(cleanId));
    return {
      success: true,
      message: 'تم حذف الطلب من القائمة المحظورة نهائياً.',
      blockedOrders: await store.listBlockedOrders(),
    };
  }

  return {
    addBlacklist,
    deleteBlockedOrder,
    getOverview,
    removeBlacklist,
    restoreBlockedOrder,
    updateSettings,
  };
}

module.exports = {
  buildRestoreSheetPayload,
  createSecurityHandlers,
};
