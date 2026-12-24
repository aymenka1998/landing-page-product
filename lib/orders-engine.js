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

module.exports = {
  ORDER_CSV_HEADERS,
  buildOrderIndex,
  cleanWaPhone,
  escapeCsvCell,
  exportOrdersToCsv,
  filterOrderIndex,
  formatOrderDate,
  orderStatus,
  orderValue,
  sanitizeTelHref,
};
