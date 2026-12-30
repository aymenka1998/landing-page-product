const { WILAYAS_DZ, WILAYA_BY_CODE, findWilaya } = require('./wilayas-dz');
const { isValidCarrierBaseUrl } = require('./shipping');

const CARRIER_PRESETS = {
  manual: {
    id: 'manual',
    name: 'إدخال يدوي (بدون ربط API)',
    needsApiId: false,
    needsApiToken: false,
    needsBaseUrl: false,
    apiIdLabel: '',
    apiTokenLabel: '',
    defaultBaseUrl: '',
  },
  yalidine: {
    id: 'yalidine',
    name: 'Yalidine Express / Guepex',
    needsApiId: true,
    needsApiToken: true,
    needsBaseUrl: false,
    apiIdLabel: 'X-API-ID (معرّف API من حساب ياليدين)',
    apiTokenLabel: 'X-API-TOKEN (مفتاح API السري)',
    defaultBaseUrl: 'https://api.yalidine.app/v1',
  },
  zrexpress: {
    id: 'zrexpress',
    name: 'ZR Express (Procolis)',
    needsApiId: true,
    needsApiToken: true,
    needsBaseUrl: false,
    apiIdLabel: 'Key (مفتاح الحساب من ZR Express)',
    apiTokenLabel: 'Token (رمز الوصول من ZR Express)',
    defaultBaseUrl: 'https://procolis.com/api_v1',
  },
  ecotrack: {
    id: 'ecotrack',
    name: 'Ecotrack (Noest / DHD / Anderson / 80+ شركة)',
    needsApiId: false,
    needsApiToken: true,
    needsBaseUrl: true,
    apiIdLabel: '',
    apiTokenLabel: 'API Token (من إعدادات حسابك في شركة التوصيل)',
    defaultBaseUrl: '',
  },
  maystro: {
    id: 'maystro',
    name: 'Maystro Delivery',
    needsApiId: false,
    needsApiToken: true,
    needsBaseUrl: false,
    apiIdLabel: '',
    apiTokenLabel: 'API Token (من لوحة Maystro)',
    defaultBaseUrl: 'https://backend.maystro-delivery.com/api',
  },
};

const FETCH_TIMEOUT_MS = 15000;

function parsePositiveNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : null;
}

function splitCustomerName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstname: 'عميل', familyname: 'متجر' };
  if (parts.length === 1) return { firstname: parts[0], familyname: parts[0] };
  return { firstname: parts[0], familyname: parts.slice(1).join(' ') };
}

function normalizePhoneDz(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('213') && digits.length === 12) return '0' + digits.slice(3);
  return digits;
}

function resolveCarrierWilaya(cityInput) {
  const wilaya = findWilaya(cityInput);
  if (!wilaya) {
    return { code: 16, legacyCode: 16, name: String(cityInput || 'الجزائر'), nameFr: 'Alger', inheritedCommune: '' };
  }
  const legacyCode = wilaya.parentCode || wilaya.code;
  const parent = wilaya.parentCode ? WILAYA_BY_CODE.get(wilaya.parentCode) : wilaya;
  return {
    code: wilaya.code,
    legacyCode,
    name: wilaya.name,
    nameFr: parent ? parent.nameFr : wilaya.nameFr,
    inheritedCommune: wilaya.parentCode ? wilaya.nameFr : '',
  };
}

function applySyncedMapTo69Wilayas(currentWilayas, rateMap) {
  let directMatches = 0;
  let inheritedMatches = 0;

  const updated = WILAYAS_DZ.map((meta) => {
    const existing = Array.isArray(currentWilayas)
      ? currentWilayas.find((w) => Number(w.code) === meta.code)
      : null;
    const direct = rateMap.get(meta.code);
    const parent = !direct && meta.parentCode ? rateMap.get(meta.parentCode) : null;
    const matched = direct || parent;

    if (direct) directMatches++;
    else if (parent) inheritedMatches++;

    const home = matched && matched.home !== null ? matched.home : (existing?.home ?? 700);
    const desk = matched && matched.desk !== null ? matched.desk : (existing?.desk ?? 450);

    return {
      code: meta.code,
      name: meta.name,
      nameFr: meta.nameFr,
      parentCode: meta.parentCode,
      home,
      desk,
      active: existing ? existing.active !== false : true,
    };
  });

  return { wilayas: updated, directMatches, inheritedMatches };
}

async function fetchJsonSafe(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    cache: 'no-store',
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { ok: response.ok, status: response.status, json, text };
}

function extractYalidineRateMap(payload) {
  const map = new Map();
  if (!payload || typeof payload !== 'object') return map;

  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload.data)
      ? payload.data
      : payload.to_wilaya_id
        ? [payload]
        : [];

  for (const item of list) {
    const code = Number(item?.to_wilaya_id ?? item?.wilaya_id ?? item?.id);
    if (!Number.isInteger(code) || code < 1 || code > 69) continue;

    let home = parsePositiveNumber(item.express_home ?? item.home_fee ?? item.delivery_fee);
    let desk = parsePositiveNumber(item.express_desk ?? item.desk_fee ?? item.stopdesk_fee);

    if ((home === null || desk === null) && item.per_commune && typeof item.per_commune === 'object') {
      const communes = Object.values(item.per_commune);
      const firstHome = communes.map((c) => parsePositiveNumber(c?.express_home)).find((v) => v !== null);
      const firstDesk = communes.map((c) => parsePositiveNumber(c?.express_desk)).find((v) => v !== null);
      if (home === null && firstHome !== undefined) home = firstHome;
      if (desk === null && firstDesk !== undefined) desk = firstDesk;
    }

    if (home !== null || desk !== null) {
      map.set(code, { home: home ?? desk, desk: desk ?? home });
    }
  }
  return map;
}

function extractZrExpressRateMap(payload) {
  const map = new Map();
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.Tarifs)
        ? payload.Tarifs
        : [];

  for (const item of list) {
    const found = findWilaya(item?.IDWilaya ?? item?.wilaya_id ?? item?.Wilaya);
    if (!found) continue;
    const home = parsePositiveNumber(item.Domicile ?? item.domicile ?? item.home);
    const desk = parsePositiveNumber(item.Stopdesk ?? item.stopdesk ?? item.desk);
    if (home !== null || desk !== null) {
      map.set(found.code, { home: home ?? desk, desk: desk ?? home });
    }
  }
  return map;
}

function extractEcotrackRateMap(payload) {
  const map = new Map();
  const list = Array.isArray(payload?.livraison)
    ? payload.livraison
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload)
        ? payload
        : [];

  for (const item of list) {
    const found = findWilaya(item?.wilaya_id ?? item?.code_wilaya ?? item?.wilaya);
    if (!found) continue;
    const home = parsePositiveNumber(item.tarif ?? item.home ?? item.domicile);
    const desk = parsePositiveNumber(item.tarif_stopdesk ?? item.stopdesk ?? item.desk);
    if (home !== null || desk !== null) {
      map.set(found.code, { home: home ?? desk, desk: desk ?? home });
    }
  }
  return map;
}

function extractMaystroRateMap(payload) {
  const map = new Map();
  const list = Array.isArray(payload?.results)
    ? payload.results
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload)
        ? payload
        : [];

  for (const item of list) {
    const found = findWilaya(item?.wilaya ?? item?.wilaya_id ?? item?.id);
    if (!found) continue;
    const home = parsePositiveNumber(item.delivery_price ?? item.home_price ?? item.price);
    const desk = parsePositiveNumber(item.stop_desk_price ?? item.desk_price ?? item.pickup_price);
    if (home !== null || desk !== null) {
      map.set(found.code, { home: home ?? desk, desk: desk ?? home });
    }
  }
  return map;
}

async function syncCarrierFees({ carrier, originWilayaCode, ecotrackBaseUrl, credentials, currentWilayas, fetchImpl = fetchJsonSafe }) {
  const origin = Number(originWilayaCode) || 24;
  const originLegacy = WILAYA_BY_CODE.get(origin)?.parentCode || origin;
  const apiId = String(credentials?.apiId || '').trim();
  const apiToken = String(credentials?.apiToken || '').trim();

  if (carrier === 'manual') {
    throw Object.assign(new Error('اختر شركة توصيل أولاً (مثل Yalidine أو ZR Express أو Ecotrack) قبل المزامنة.'), { status: 400 });
  }

  let rateMap = new Map();

  if (carrier === 'yalidine') {
    if (!apiId || !apiToken) {
      throw Object.assign(new Error('أدخل X-API-ID و X-API-TOKEN الخاصين بحساب Yalidine أولاً.'), { status: 400 });
    }
    const base = CARRIER_PRESETS.yalidine.defaultBaseUrl;
    const res = await fetchImpl(`${base}/fees/?from_wilaya_id=${originLegacy}`, {
      method: 'GET',
      headers: {
        'X-API-ID': apiId,
        'X-API-TOKEN': apiToken,
        Accept: 'application/json',
      },
    });
    if (!res.ok || !res.json) {
      throw Object.assign(new Error(`تعذر جلب الأسعار من Yalidine (HTTP ${res.status}). تحقق من X-API-ID و X-API-TOKEN.`), { status: 502 });
    }
    rateMap = extractYalidineRateMap(res.json);
  } else if (carrier === 'zrexpress') {
    if (!apiId || !apiToken) {
      throw Object.assign(new Error('أدخل Key و Token الخاصين بحساب ZR Express أولاً.'), { status: 400 });
    }
    const base = CARRIER_PRESETS.zrexpress.defaultBaseUrl;
    const res = await fetchImpl(`${base}/tarification`, {
      method: 'POST',
      headers: {
        token: apiToken,
        key: apiId,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({}),
    });
    if (!res.ok || !res.json) {
      throw Object.assign(new Error(`تعذر جلب الأسعار من ZR Express (HTTP ${res.status}). تحقق من Key و Token.`), { status: 502 });
    }
    rateMap = extractZrExpressRateMap(res.json);
  } else if (carrier === 'ecotrack') {
    const cleanBase = String(ecotrackBaseUrl || '').trim().replace(/\/+$/, '');
    if (!cleanBase || !isValidCarrierBaseUrl(cleanBase)) {
      throw Object.assign(new Error('أدخل رابط منصة Ecotrack الصحيح الخاص بشركة التوصيل (مثال: https://dhd.ecotrack.dz).'), { status: 400 });
    }
    if (!apiToken) {
      throw Object.assign(new Error('أدخل API Token الخاص بحسابك في منصة Ecotrack أولاً.'), { status: 400 });
    }
    const res = await fetchImpl(`${cleanBase}/api/v1/get/fees`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        Accept: 'application/json',
      },
    });
    if (!res.ok || !res.json) {
      throw Object.assign(new Error(`تعذر جلب الأسعار من Ecotrack (HTTP ${res.status}). تحقق من رابط الشركة و API Token.`), { status: 502 });
    }
    rateMap = extractEcotrackRateMap(res.json);
  } else if (carrier === 'maystro') {
    if (!apiToken) {
      throw Object.assign(new Error('أدخل API Token الخاص بحساب Maystro Delivery أولاً.'), { status: 400 });
    }
    const base = CARRIER_PRESETS.maystro.defaultBaseUrl;
    const res = await fetchImpl(`${base}/base/delivery-prices/`, {
      method: 'GET',
      headers: {
        Authorization: `Token ${apiToken}`,
        Accept: 'application/json',
      },
    });
    if (!res.ok || !res.json) {
      throw Object.assign(new Error(`تعذر جلب الأسعار من Maystro Delivery (HTTP ${res.status}). تحقق من API Token.`), { status: 502 });
    }
    rateMap = extractMaystroRateMap(res.json);
  } else {
    throw Object.assign(new Error('شركة التوصيل غير مدعومة.'), { status: 400 });
  }

  if (rateMap.size === 0) {
    throw Object.assign(new Error('اتصل الخادم بشركة التوصيل لكنه لم يجد جدول أسعار صالحاً في الاستجابة.'), { status: 502 });
  }

  const applied = applySyncedMapTo69Wilayas(currentWilayas, rateMap);
  return {
    wilayas: applied.wilayas,
    directMatches: applied.directMatches,
    inheritedMatches: applied.inheritedMatches,
    syncedAt: new Date().toISOString(),
  };
}

async function dispatchOrderToCarrier({ carrier, settings, credentials, order, fetchImpl = fetchJsonSafe }) {
  const apiId = String(credentials?.apiId || '').trim();
  const apiToken = String(credentials?.apiToken || '').trim();

  if (!carrier || carrier === 'manual') {
    throw Object.assign(new Error('اختر شركة توصيل مربوطة بـ API من قسم التوصيل أولاً، أو استخدم تصدير CSV.'), { status: 400 });
  }

  const customerName = String(order.customerName || order.name || '').trim();
  const phone = normalizePhoneDz(order.phone);
  const city = String(order.city || '').trim();
  const address = String(order.address || '').trim();
  const product = String(order.product || 'منتج').trim();
  const variant = String(order.variant || '').trim() || [order.color, order.size].map((v) => String(v || '').trim()).filter(Boolean).join(' / ');
  const productWithVariant = variant && !product.includes(variant) ? `${product} (${variant})` : product;
  const qty = Math.max(1, Number(order.quantity || order.qty || 1));
  const total = Math.max(0, Math.round(Number(order.total || 0)));
  const notes = String(order.notes || '').trim();
  const orderId = String(order.orderId || `ORD-${Date.now()}`).trim();
  const deliveryType = String(order.deliveryType || 'home').toLowerCase() === 'desk' ? 'desk' : 'home';
  const isStopDesk = deliveryType === 'desk';

  if (!customerName || !phone || !city) {
    throw Object.assign(new Error('بيانات الطلب ناقصة (الاسم، الهاتف، أو الولاية).'), { status: 400 });
  }

  const targetWilaya = resolveCarrierWilaya(city);
  const originWilaya = resolveCarrierWilaya(settings?.originWilayaCode || 24);
  const communeValue = address || targetWilaya.inheritedCommune || targetWilaya.nameFr;
  const fullAddress = targetWilaya.inheritedCommune && address && !address.includes(targetWilaya.name)
    ? `${targetWilaya.name} - ${address}`
    : (address || targetWilaya.name);
  const productLabel = qty > 1 ? `${productWithVariant} (×${qty})` : productWithVariant;

  if (carrier === 'yalidine') {
    if (!apiId || !apiToken) {
      throw Object.assign(new Error('أكمل مفاتيح Yalidine (X-API-ID و X-API-TOKEN) من قسم التوصيل أولاً.'), { status: 400 });
    }
    const { firstname, familyname } = splitCustomerName(customerName);
    const payload = [{
      order_id: orderId,
      from_wilaya_name: originWilaya.nameFr,
      firstname,
      familyname,
      contact_phone: phone,
      address: fullAddress,
      to_commune_name: communeValue,
      to_wilaya_name: targetWilaya.nameFr,
      product_list: productLabel,
      price: total,
      do_insurance: false,
      declared_value: total,
      freeshipping: Number(order.shippingFee || 0) === 0,
      is_stopdesk: isStopDesk,
      has_exchange: false,
    }];
    const res = await fetchImpl(`${CARRIER_PRESETS.yalidine.defaultBaseUrl}/parcels/`, {
      method: 'POST',
      headers: {
        'X-API-ID': apiId,
        'X-API-TOKEN': apiToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const entry = res.json?.[orderId] || (Array.isArray(res.json) ? res.json[0] : res.json);
    const tracking = entry?.tracking || entry?.tracking_id || '';
    if (!res.ok || !tracking || entry?.success === false) {
      const detail = entry?.message || res.json?.message || `HTTP ${res.status}`;
      throw Object.assign(new Error(`رفضت Yalidine إنشاء الطرد: ${detail}`), { status: 502 });
    }
    return {
      carrier: 'yalidine',
      tracking: String(tracking),
      labelUrl: entry?.label || '',
    };
  }

  if (carrier === 'zrexpress') {
    if (!apiId || !apiToken) {
      throw Object.assign(new Error('أكمل مفاتيح ZR Express (Key و Token) من قسم التوصيل أولاً.'), { status: 400 });
    }
    const payload = {
      Colis: [{
        Tracking: '',
        TypeLivraison: isStopDesk ? '1' : '0',
        TypeColis: '0',
        Confrimee: '',
        Client: customerName,
        MobileA: phone,
        MobileB: '',
        Adresse: fullAddress,
        IDWilaya: String(targetWilaya.legacyCode),
        Commune: communeValue,
        Total: String(total),
        Note: notes,
        TProduit: productLabel,
        id_Externe: orderId,
        Source: 'StoreDz',
      }],
    };
    const res = await fetchImpl(`${CARRIER_PRESETS.zrexpress.defaultBaseUrl}/add_colis`, {
      method: 'POST',
      headers: {
        token: apiToken,
        key: apiId,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const first = Array.isArray(res.json?.Colis) ? res.json.Colis[0] : res.json;
    const tracking = first?.Tracking || first?.tracking || '';
    if (!res.ok || !tracking) {
      const detail = first?.Message || res.json?.message || `HTTP ${res.status}`;
      throw Object.assign(new Error(`رفضت ZR Express إنشاء الطرد: ${detail}`), { status: 502 });
    }
    return {
      carrier: 'zrexpress',
      tracking: String(tracking),
      labelUrl: '',
    };
  }

  if (carrier === 'ecotrack') {
    const cleanBase = String(settings?.ecotrackBaseUrl || '').trim().replace(/\/+$/, '');
    if (!cleanBase || !isValidCarrierBaseUrl(cleanBase) || !apiToken) {
      throw Object.assign(new Error('أكمل رابط شركة Ecotrack و API Token من قسم التوصيل أولاً.'), { status: 400 });
    }
    const payload = {
      reference: orderId,
      nom_client: customerName,
      telephone: phone,
      adresse: fullAddress,
      commune: communeValue,
      code_wilaya: targetWilaya.legacyCode,
      produit: productLabel,
      montant: total,
      remarque: notes,
      type: 1,
      stop_desk: isStopDesk ? 1 : 0,
    };
    const res = await fetchImpl(`${cleanBase}/api/v1/create/order`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const tracking = res.json?.tracking || res.json?.data?.tracking || '';
    if (!res.ok || !tracking || res.json?.success === false) {
      const detail = res.json?.message || res.json?.error || `HTTP ${res.status}`;
      throw Object.assign(new Error(`رفضت منصة Ecotrack إنشاء الطرد: ${detail}`), { status: 502 });
    }
    return {
      carrier: 'ecotrack',
      tracking: String(tracking),
      labelUrl: res.json?.label || '',
    };
  }

  if (carrier === 'maystro') {
    if (!apiToken) {
      throw Object.assign(new Error('أكمل API Token الخاص بـ Maystro Delivery من قسم التوصيل أولاً.'), { status: 400 });
    }
    const payload = {
      external_id: orderId,
      customer_name: customerName,
      customer_phone: phone,
      destination_text: fullAddress,
      wilaya: targetWilaya.legacyCode,
      commune: communeValue,
      product_price: total,
      delivery_type: isStopDesk ? 1 : 0,
      note_to_driver: notes,
      details: [{ product: productLabel, quantity: qty }],
    };
    const res = await fetchImpl(`${CARRIER_PRESETS.maystro.defaultBaseUrl}/stores/orders_store/`, {
      method: 'POST',
      headers: {
        Authorization: `Token ${apiToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const tracking = res.json?.tracking || res.json?.id || res.json?.display_id || '';
    if (!res.ok || !tracking) {
      const detail = res.json?.detail || res.json?.message || `HTTP ${res.status}`;
      throw Object.assign(new Error(`رفضت Maystro إنشاء الطرد: ${detail}`), { status: 502 });
    }
    return {
      carrier: 'maystro',
      tracking: String(tracking),
      labelUrl: '',
    };
  }

  throw Object.assign(new Error('شركة التوصيل غير مدعومة.'), { status: 400 });
}

module.exports = {
  CARRIER_PRESETS,
  applySyncedMapTo69Wilayas,
  dispatchOrderToCarrier,
  extractEcotrackRateMap,
  extractMaystroRateMap,
  extractYalidineRateMap,
  extractZrExpressRateMap,
  normalizePhoneDz,
  resolveCarrierWilaya,
  syncCarrierFees,
};
