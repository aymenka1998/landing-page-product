const { resolveCarrierWilaya, normalizePhoneDz } = require('./carriers');

const ORDER_CSV_HEADERS = [
  'التاريخ', 'رقم الطلب', 'العميل', 'الهاتف', 'المنتج',
  'الكمية', 'المدينة', 'العنوان', 'الإجمالي', 'الحالة',
];

function orderValue(order, keys) {
  if (!order || typeof order !== 'object') return '—';
  for (const key of keys) {
    if (order[key] !== undefined && order[key] !== null && order[key] !== '') return order[key];
  }
  return '—';
}

function orderStatus(order) {
  const raw = String(orderValue(order, ['status', 'الحالة', 'حالة الطلب']));
  return raw === '—' ? 'جديد' : raw;
}

function formatOrderDate(value, locale = 'ar-DZ') {
  if (value === '—' || value === undefined || value === null || value === '') return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(locale);
}

function cleanWaPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0') && digits.length === 10) return '213' + digits.slice(1);
  return digits;
}

function sanitizeTelHref(raw) {
  const str = String(raw || '').trim();
  const hasPlus = str.startsWith('+');
  const digits = str.replace(/\D/g, '');
  if (!digits) return '';
  return hasPlus ? `+${digits}` : digits;
}

function extractSearchText(order) {
  if (!order || typeof order !== 'object') return '';
  const parts = [];
  for (const value of Object.values(order)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'object') {
      parts.push(JSON.stringify(value));
    } else {
      parts.push(String(value));
    }
  }
  return parts.join(' ').toLowerCase();
}

function buildOrderIndex(orders) {
  const list = Array.isArray(orders) ? orders : [];
  const entries = new Array(list.length);
  const statusCounts = new Map();

  for (let i = 0; i < list.length; i++) {
    const order = list[i];
    const status = orderStatus(order);
    statusCounts.set(status, (statusCounts.get(status) || 0) + 1);
    entries[i] = {
      order,
      status,
      searchText: extractSearchText(order),
    };
  }

  return {
    total: list.length,
    statusCounts,
    entries,
  };
}

function filterOrderIndex(index, { query = '', status = '' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const targetStatus = String(status || '');
  const entries = index?.entries || [];
  if (!q && !targetStatus) {
    return entries.map((entry) => entry.order);
  }
  const results = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (targetStatus && entry.status !== targetStatus) continue;
    if (q && entry.searchText.indexOf(q) === -1) continue;
    results.push(entry.order);
  }
  return results;
}

function escapeCsvCell(value) {
  const s = String(value ?? '').replace(/"/g, '""');
  return `"${/^[=+@\-\t\r]/.test(s) ? "'" + s : s}"`;
}

function exportOrdersToCsv(orders, { locale = 'ar-DZ', includeBom = true } = {}) {
  const list = Array.isArray(orders) ? orders : [];
  const lines = new Array(list.length + 1);
  lines[0] = ORDER_CSV_HEADERS.map(escapeCsvCell).join(',');

  for (let i = 0; i < list.length; i++) {
    const order = list[i];
    lines[i + 1] = [
      formatOrderDate(String(orderValue(order, ['timestamp', 'date', 'createdAt', 'التاريخ', 'تاريخ الطلب'])), locale),
      orderValue(order, ['orderId', 'id', 'رقم الطلب', 'معرف الطلب']),
      orderValue(order, ['customerName', 'name', 'الاسم', 'اسم العميل', 'الزبون']),
      orderValue(order, ['phone', 'phoneNumber', 'الهاتف', 'رقم الهاتف', 'رقم الهاتف/واتساب']),
      orderValue(order, ['product', 'productName', 'المنتج', 'اسم المنتج']),
      orderValue(order, ['quantity', 'qty', 'الكمية']),
      orderValue(order, ['city', 'المدينة', 'الولاية']),
      orderValue(order, ['address', 'العنوان']),
      orderValue(order, ['total', 'amount', 'الإجمالي', 'السعر']),
      orderStatus(order),
    ].map(escapeCsvCell).join(',');
  }

  const body = lines.join('\r\n');
  return includeBom ? '\uFEFF' + body : body;
}

function orderVariantLabel(order) {
  if (!order || typeof order !== 'object') return '';
  const direct = orderValue(order, ['variant', 'الخيار', 'اللون والقياس', 'المواصفات']);
  if (direct !== '—' && String(direct).trim()) return String(direct).trim();
  const color = orderValue(order, ['color', 'اللون']);
  const size = orderValue(order, ['size', 'المقاس', 'القياس']);
  const parts = [];
  if (color !== '—' && String(color).trim()) parts.push(String(color).trim());
  if (size !== '—' && String(size).trim()) parts.push(String(size).trim());
  if (parts.length) return parts.join(' / ');
  if (typeof order.rawJson === 'string' && order.rawJson.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(order.rawJson);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.variant === 'string' && parsed.variant.trim()) return parsed.variant.trim();
        const rawParts = [];
        if (typeof parsed.color === 'string' && parsed.color.trim()) rawParts.push(parsed.color.trim());
        if (typeof parsed.size === 'string' && parsed.size.trim()) rawParts.push(parsed.size.trim());
        if (rawParts.length) return rawParts.join(' / ');
      }
    } catch {}
  }
  return '';
}

function formatProductWithVariant(order) {
  const prod = String(orderValue(order, ['product', 'productName', 'المنتج', 'اسم المنتج']));
  const variant = orderVariantLabel(order);
  return variant ? `${prod} (${variant})` : prod;
}

function deliveryTypeLabel(order) {
  const raw = String(orderValue(order, ['deliveryType', 'delivery_type', 'نوع التوصيل', 'طريقة التوصيل'])).toLowerCase();
  if (raw === 'desk' || raw === 'stopdesk' || raw.includes('مكتب')) return 'مكتب (Stop Desk)';
  if (raw === 'home' || raw === 'domicile' || raw.includes('منزل')) return 'للمنزل';
  return '—';
}

function isStopDeskOrder(order) {
  const raw = String(orderValue(order, ['deliveryType', 'delivery_type', 'نوع التوصيل', 'طريقة التوصيل'])).toLowerCase();
  return raw === 'desk' || raw === 'stopdesk' || raw.includes('مكتب');
}

function exportOrdersForCarrierCsv(orders, format = 'standard', { locale = 'ar-DZ', includeBom = true } = {}) {
  const list = Array.isArray(orders) ? orders : [];
  if (format === 'standard') {
    const headers = [
      'التاريخ', 'رقم الطلب', 'العميل', 'الهاتف', 'المنتج', 'اللون / القياس', 'الكمية',
      'الولاية', 'العنوان', 'نوع التوصيل', 'سعر التوصيل', 'الإجمالي',
      'شركة التوصيل', 'رقم التتبع', 'الحالة',
    ];
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (const order of list) {
      lines.push([
        formatOrderDate(String(orderValue(order, ['timestamp', 'date', 'createdAt', 'التاريخ', 'تاريخ الطلب'])), locale),
        orderValue(order, ['orderId', 'id', 'رقم الطلب', 'معرف الطلب']),
        orderValue(order, ['customerName', 'name', 'الاسم', 'اسم العميل', 'الزبون']),
        orderValue(order, ['phone', 'phoneNumber', 'الهاتف', 'رقم الهاتف', 'رقم الهاتف/واتساب']),
        orderValue(order, ['product', 'productName', 'المنتج', 'اسم المنتج']),
        orderVariantLabel(order) || '—',
        orderValue(order, ['quantity', 'qty', 'الكمية']),
        orderValue(order, ['city', 'المدينة', 'الولاية']),
        orderValue(order, ['address', 'العنوان']),
        deliveryTypeLabel(order),
        orderValue(order, ['shippingFee', 'shipping_fee', 'سعر التوصيل']),
        orderValue(order, ['total', 'amount', 'الإجمالي', 'السعر']),
        orderValue(order, ['carrier', 'شركة التوصيل']),
        orderValue(order, ['trackingCode', 'tracking', 'رقم التتبع']),
        orderStatus(order),
      ].map(escapeCsvCell).join(','));
    }
    const body = lines.join('\r\n');
    return includeBom ? '\uFEFF' + body : body;
  }

  if (format === 'yalidine') {
    const headers = ['order_id', 'firstname', 'familyname', 'contact_phone', 'address', 'to_wilaya_name', 'to_commune_name', 'product_list', 'price', 'is_stopdesk'];
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (const order of list) {
      const fullName = String(orderValue(order, ['customerName', 'name', 'الاسم', 'اسم العميل', 'الزبون']));
      const parts = fullName.trim().split(/\s+/).filter(Boolean);
      const w = resolveCarrierWilaya(orderValue(order, ['city', 'المدينة', 'الولاية']));
      const addr = String(orderValue(order, ['address', 'العنوان']));
      const cleanAddr = addr === '—' ? w.name : addr;
      const qty = Number(orderValue(order, ['quantity', 'qty', 'الكمية'])) || 1;
      const prod = formatProductWithVariant(order);
      lines.push([
        orderValue(order, ['orderId', 'id', 'رقم الطلب', 'معرف الطلب']),
        parts[0] || '',
        parts.slice(1).join(' ') || parts[0] || '',
        normalizePhoneDz(orderValue(order, ['phone', 'phoneNumber', 'الهاتف', 'رقم الهاتف', 'رقم الهاتف/واتساب'])),
        cleanAddr,
        w.nameFr,
        w.inheritedCommune || cleanAddr,
        qty > 1 ? `${prod} x${qty}` : prod,
        orderValue(order, ['total', 'amount', 'الإجمالي', 'السعر']),
        isStopDeskOrder(order) ? '1' : '0',
      ].map(escapeCsvCell).join(','));
    }
    const body = lines.join('\r\n');
    return includeBom ? '\uFEFF' + body : body;
  }

  if (format === 'zrexpress') {
    const headers = ['Nom Complet', 'Telephone', 'Wilaya', 'Commune', 'Adresse', 'Produit', 'Total', 'Stopdesk', 'Note', 'Reference'];
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (const order of list) {
      const w = resolveCarrierWilaya(orderValue(order, ['city', 'المدينة', 'الولاية']));
      const addr = String(orderValue(order, ['address', 'العنوان']));
      const cleanAddr = addr === '—' ? w.name : addr;
      const qty = Number(orderValue(order, ['quantity', 'qty', 'الكمية'])) || 1;
      const prod = formatProductWithVariant(order);
      const notes = orderValue(order, ['notes', 'note', 'ملاحظات']);
      lines.push([
        orderValue(order, ['customerName', 'name', 'الاسم', 'اسم العميل', 'الزبون']),
        normalizePhoneDz(orderValue(order, ['phone', 'phoneNumber', 'الهاتف', 'رقم الهاتف', 'رقم الهاتف/واتساب'])),
        w.legacyCode,
        w.inheritedCommune || cleanAddr,
        cleanAddr,
        qty > 1 ? `${prod} x${qty}` : prod,
        orderValue(order, ['total', 'amount', 'الإجمالي', 'السعر']),
        isStopDeskOrder(order) ? '1' : '0',
        notes === '—' ? '' : notes,
        orderValue(order, ['orderId', 'id', 'رقم الطلب', 'معرف الطلب']),
      ].map(escapeCsvCell).join(','));
    }
    const body = lines.join('\r\n');
    return includeBom ? '\uFEFF' + body : body;
  }

  // Ecotrack standard bulk import CSV
  const headers = ['reference', 'nom_client', 'telephone', 'code_wilaya', 'commune', 'adresse', 'produit', 'montant', 'stop_desk', 'remarque'];
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const order of list) {
    const w = resolveCarrierWilaya(orderValue(order, ['city', 'المدينة', 'الولاية']));
    const addr = String(orderValue(order, ['address', 'العنوان']));
    const cleanAddr = addr === '—' ? w.name : addr;
    const qty = Number(orderValue(order, ['quantity', 'qty', 'الكمية'])) || 1;
    const prod = formatProductWithVariant(order);
    const notes = orderValue(order, ['notes', 'note', 'ملاحظات']);
    lines.push([
      orderValue(order, ['orderId', 'id', 'رقم الطلب', 'معرف الطلب']),
      orderValue(order, ['customerName', 'name', 'الاسم', 'اسم العميل', 'الزبون']),
      normalizePhoneDz(orderValue(order, ['phone', 'phoneNumber', 'الهاتف', 'رقم الهاتف', 'رقم الهاتف/واتساب'])),
      w.legacyCode,
      w.inheritedCommune || cleanAddr,
      cleanAddr,
      qty > 1 ? `${prod} x${qty}` : prod,
      orderValue(order, ['total', 'amount', 'الإجمالي', 'السعر']),
      isStopDeskOrder(order) ? '1' : '0',
      notes === '—' ? '' : notes,
    ].map(escapeCsvCell).join(','));
  }
  const body = lines.join('\r\n');
  return includeBom ? '\uFEFF' + body : body;
}

module.exports = {
  ORDER_CSV_HEADERS,
  buildOrderIndex,
  cleanWaPhone,
  deliveryTypeLabel,
  escapeCsvCell,
  exportOrdersForCarrierCsv,
  exportOrdersToCsv,
  filterOrderIndex,
  formatOrderDate,
  formatProductWithVariant,
  isStopDeskOrder,
  orderStatus,
  orderValue,
  orderVariantLabel,
  sanitizeTelHref,
};
