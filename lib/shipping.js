const {
  WILAYAS_DZ,
  WILAYA_BY_CODE,
  buildDefaultShippingSettings,
  findWilaya,
} = require('./wilayas-dz');

const ALLOWED_CARRIERS = new Set(['manual', 'yalidine', 'zrexpress', 'ecotrack', 'maystro']);
const MAX_SHIPPING_PRICE = 100000;

function isValidCarrierBaseUrl(value) {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
    host.includes(':')
  ) {
    return false;
  }
  return true;
}

function sanitizePrice(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > MAX_SHIPPING_PRICE) return fallback;
  return Math.round(num);
}

function normalizeShippingSettings(raw) {
  const originCode = raw && WILAYA_BY_CODE.has(Number(raw.originWilayaCode))
    ? Number(raw.originWilayaCode)
    : 24;
  const defaults = buildDefaultShippingSettings(originCode);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }

  const incomingByCode = new Map();
  if (Array.isArray(raw.wilayas)) {
    for (const item of raw.wilayas) {
      if (!item || typeof item !== 'object') continue;
      const found = findWilaya(item.code ?? item.name ?? item.nameFr);
      if (found) incomingByCode.set(found.code, item);
    }
  }

  const defaultHome = sanitizePrice(raw.defaultHomePrice, defaults.defaultHomePrice);
  const defaultDesk = sanitizePrice(raw.defaultDeskPrice, defaults.defaultDeskPrice);

  const wilayas = defaults.wilayas.map((base) => {
    const override = incomingByCode.get(base.code);
    if (!override) return base;
    return {
      code: base.code,
      name: base.name,
      nameFr: base.nameFr,
      parentCode: base.parentCode,
      home: sanitizePrice(override.home, base.home),
      desk: sanitizePrice(override.desk, base.desk),
      active: override.active === undefined ? true : Boolean(override.active),
    };
  });

  const carrier = typeof raw.carrier === 'string' && ALLOWED_CARRIERS.has(raw.carrier)
    ? raw.carrier
    : defaults.carrier;

  const ecotrackBaseUrl = typeof raw.ecotrackBaseUrl === 'string' && isValidCarrierBaseUrl(raw.ecotrackBaseUrl)
    ? raw.ecotrackBaseUrl.trim().replace(/\/+$/, '')
    : '';

  let homeDeliveryEnabled = raw.homeDeliveryEnabled === undefined ? true : Boolean(raw.homeDeliveryEnabled);
  let stopDeskEnabled = raw.stopDeskEnabled === undefined ? true : Boolean(raw.stopDeskEnabled);
  if (!homeDeliveryEnabled && !stopDeskEnabled) {
    homeDeliveryEnabled = true;
  }

  return {
    version: 1,
    originWilayaCode: originCode,
    carrier,
    carrierLabel: typeof raw.carrierLabel === 'string' && raw.carrierLabel.trim()
      ? raw.carrierLabel.trim().slice(0, 80)
      : defaults.carrierLabel,
    ecotrackBaseUrl,
    homeDeliveryEnabled,
    stopDeskEnabled,
    defaultHomePrice: defaultHome,
    defaultDeskPrice: defaultDesk,
    freeShippingThreshold: sanitizePrice(raw.freeShippingThreshold, 0),
    lastSyncedAt: typeof raw.lastSyncedAt === 'string' && raw.lastSyncedAt.trim()
      ? raw.lastSyncedAt.trim().slice(0, 64)
      : null,
    wilayas,
  };
}

function validateShippingSettings(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, error: 'بيانات إعدادات التوصيل غير صالحة.' };
  }
  const originCode = Number(payload.originWilayaCode);
  if (!Number.isInteger(originCode) || !WILAYA_BY_CODE.has(originCode)) {
    return { valid: false, error: 'اختر ولاية الإرسال (بين 01 و 69).' };
  }
  if (typeof payload.carrier !== 'string' || !ALLOWED_CARRIERS.has(payload.carrier)) {
    return { valid: false, error: 'شركة التوصيل المختارة غير مدعومة.' };
  }
  if (!isValidCarrierBaseUrl(payload.ecotrackBaseUrl)) {
    return { valid: false, error: 'رابط منصة شركة التوصيل غير صالح. يجب أن يكون رابط https:// عاماً.' };
  }
  if (payload.homeDeliveryEnabled === false && payload.stopDeskEnabled === false) {
    return { valid: false, error: 'يجب تفعيل خيار توصيل واحد على الأقل (للمنزل أو للمكتب).' };
  }
  const threshold = Number(payload.freeShippingThreshold ?? 0);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > MAX_SHIPPING_PRICE * 10) {
    return { valid: false, error: 'حد التوصيل المجاني غير صالح.' };
  }
  if (!Array.isArray(payload.wilayas) || payload.wilayas.length === 0 || payload.wilayas.length > WILAYAS_DZ.length) {
    return { valid: false, error: 'جدول أسعار الولايات غير صالح.' };
  }
  let activeCount = 0;
  for (const row of payload.wilayas) {
    if (!row || typeof row !== 'object') {
      return { valid: false, error: 'أحد صفوف أسعار الولايات غير صالح.' };
    }
    const code = Number(row.code);
    if (!Number.isInteger(code) || !WILAYA_BY_CODE.has(code)) {
      return { valid: false, error: `رمز الولاية غير صالح: ${row.code}` };
    }
    const home = Number(row.home);
    const desk = Number(row.desk);
    if (!Number.isFinite(home) || home < 0 || home > MAX_SHIPPING_PRICE ||
        !Number.isFinite(desk) || desk < 0 || desk > MAX_SHIPPING_PRICE) {
      return { valid: false, error: `سعر التوصيل غير صالح للولاية رقم ${code}.` };
    }
    if (row.active !== false) activeCount++;
  }
  if (activeCount === 0) {
    return { valid: false, error: 'يجب تفعيل ولاية واحدة على الأقل للتوصيل.' };
  }
  return { valid: true, normalized: normalizeShippingSettings(payload) };
}

function calculateShippingFee({
  shippingSettings,
  productShipping,
  city,
  deliveryType = 'home',
  subtotal = 0,
}) {
  const settings = normalizeShippingSettings(shippingSettings);
  const override = productShipping && typeof productShipping === 'object' ? productShipping : {};
  const mode = ['store', 'free', 'custom'].includes(override.mode) ? override.mode : 'store';
  const normalizedType = deliveryType === 'desk' ? 'desk' : 'home';

  if (mode === 'free') {
    return { fee: 0, free: true, deliveryType: normalizedType, wilaya: findWilaya(city) };
  }

  if (settings.freeShippingThreshold > 0 && Number(subtotal) >= settings.freeShippingThreshold) {
    return { fee: 0, free: true, deliveryType: normalizedType, wilaya: findWilaya(city) };
  }

  const wilaya = findWilaya(city);
  if (mode === 'custom') {
    const customFee = normalizedType === 'desk'
      ? sanitizePrice(override.customDeskPrice, settings.defaultDeskPrice)
      : sanitizePrice(override.customHomePrice, settings.defaultHomePrice);
    return { fee: customFee, free: customFee === 0, deliveryType: normalizedType, wilaya };
  }

  const row = wilaya ? settings.wilayas.find((w) => w.code === wilaya.code) : null;
  const fee = row
    ? (normalizedType === 'desk' ? row.desk : row.home)
    : (normalizedType === 'desk' ? settings.defaultDeskPrice : settings.defaultHomePrice);

  return { fee, free: fee === 0, deliveryType: normalizedType, wilaya };
}

function maskSecret(value) {
  const str = String(value || '').trim();
  if (!str) return '';
  if (str.length <= 6) return '••••••';
  return `${str.slice(0, 3)}••••${str.slice(-3)}`;
}

function buildCredentialsStatus(creds, source = 'none') {
  const apiId = String(creds?.apiId || '').trim();
  const apiToken = String(creds?.apiToken || '').trim();
  return {
    hasApiId: Boolean(apiId),
    hasApiToken: Boolean(apiToken),
    apiIdMasked: maskSecret(apiId),
    apiTokenMasked: maskSecret(apiToken),
    source: apiId || apiToken ? source : 'none',
  };
}

module.exports = {
  ALLOWED_CARRIERS,
  MAX_SHIPPING_PRICE,
  buildCredentialsStatus,
  calculateShippingFee,
  isValidCarrierBaseUrl,
  maskSecret,
  normalizeShippingSettings,
  validateShippingSettings,
};
