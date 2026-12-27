// Google Apps Script bound to the order spreadsheet.
// Script Properties required:
// - ORDERS_ACCESS_TOKEN: same secret as GOOGLE_SHEET_ACCESS_TOKEN in Vercel.
// - ORDERS_SHEET_NAME: default tab name, e.g. Orders.

const ORDER_HEADERS = [
  'timestamp', 'orderId', 'status', 'customerName', 'phone', 'product',
  'unitPrice', 'quantity', 'subtotal', 'deliveryType', 'shippingFee',
  'city', 'address', 'total', 'carrier', 'trackingCode',
  'riskScore', 'riskLabel', 'riskReasons', 'notes', 'rawJson',
];

function doGet(e) {
  const params = e && e.parameter ? e.parameter : {};
  if (!isAuthorized_(params.token)) return json_({ success: false, error: 'غير مصرح.' });
  if (params.action !== 'list') return json_({ success: false, error: 'عملية غير معروفة.' });

  const sheet = getOrderSheet_(params.sheetTab);
  return listOrders_(sheet);
}

function doPost(e) {
  if (!e || !e.postData || !e.postData.contents) {
    return json_({ success: false, error: 'شغّل Web app عبر طلب HTTP؛ التشغيل اليدوي لا يمرر بيانات الطلب.' });
  }

  let data;
  try {
    data = JSON.parse(e.postData.contents);
  } catch (_) {
    return json_({ success: false, error: 'صيغة الطلب غير صالحة.' });
  }

  if (!isAuthorized_(data.token)) return json_({ success: false, error: 'غير مصرح.' });
  const sheet = getOrderSheet_(data.sheetTab);
  if (data.action === 'list') return listOrders_(sheet);
  if (data.action === 'update') return updateOrderStatus_(sheet, data, e);
  if (data.action === 'delete') return deleteOrder_(sheet, data, e);

  const incoming = { ...(data.order || data.data || data) };
  delete incoming.token;
  delete incoming.action;
  delete incoming.sheetTab;
  const order = normalizeOrder_(incoming);
  // Honeypot fields are optional for older forms. If a form sends one and a bot
  // fills it, quietly accept the request without putting it in the real order list.
  if (['website', 'company', 'fax', 'middleName'].some(key => String(incoming?.[key] || '').trim())) {
    return json_({ success: true, filtered: true });
  }

  let phone = String(order.phone || '').replace(/[\s().-]/g, '');
  if (/^002130[567]\d{8}$/.test(phone)) phone = '0' + phone.slice(6);
  else if (/^00213[567]\d{8}$/.test(phone)) phone = '0' + phone.slice(5);
  else if (/^\+?2130[567]\d{8}$/.test(phone)) phone = '0' + phone.replace(/^\+/, '').slice(4);
  else if (/^\+?213[567]\d{8}$/.test(phone)) phone = '0' + phone.replace(/^\+/, '').slice(3);
  else if (/^[567]\d{8}$/.test(phone)) phone = '0' + phone;
  const name = String(order.customerName || '').trim();
  const quantity = Number(order.quantity || incoming?.qty || 1);
  if (!name || name.length > 120 || !/^0[567]\d{8}$/.test(phone) ||
      !Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
    return json_({ success: false, error: 'بيانات الطلب غير مكتملة أو رقم الهاتف/الكمية غير صالح.' });
  }
  order.phone = phone;
  order.customerName = name;
  order.quantity = quantity;

  // Serialize duplicate checks so two simultaneous submissions cannot both pass.
  const fingerprint = duplicateFingerprint_(order, sheet.getName());
  const lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    const cache = CacheService.getScriptCache();
    if (cache.get(`order:${fingerprint}`)) {
      return json_({ success: false, duplicate: true, error: 'تم استلام هذا الطلب مؤخراً.' });
    }
    ensureHeaders_(sheet);
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
    const row = headers.map(header => {
      if (header === 'rawJson') return safeCell_(JSON.stringify(incoming));
      const canonical = canonicalField_(header);
      const rawValue = (canonical && order[canonical] !== undefined) ? order[canonical] : (incoming[header] ?? '');
      if (canonical === 'phone' && /^0\d{8,14}$/.test(String(rawValue))) return "'" + String(rawValue);
      return typeof rawValue === 'number' ? rawValue : safeCell_(rawValue);
    });

    sheet.appendRow(row);
    cache.put(`order:${fingerprint}`, '1', 600);
    return json_({ success: true, orderId: order.orderId });
  } finally {
    lock.releaseLock();
  }
}

function listOrders_(sheet) {
  const values = sheet.getDataRange().getValues();
  if (values.length < 2 || !String(values[0][0] || '').trim()) {
    return json_({ success: true, orders: [] });
  }

  const headers = values[0].map(String);
  const hasArabicHeader = values.length > 2 && isDisplayHeader_(values[1]);
  const displayHeaders = hasArabicHeader ? values[1].map(String) : [];
  const idColumn = headers.indexOf('orderId');

  const orders = values.slice(1).map((row, index) => {
    const rowNumber = index + 2;
    if (isDisplayHeader_(row)) return null;

    // Older rows use the Arabic labels in row 2; newer rows have a UUID in orderId.
    const legacy = hasArabicHeader && rowNumber > 2 && !isUuid_(row[idColumn]);
    const rowHeaders = legacy ? displayHeaders : headers;
    const order = { rowNumber };

    rowHeaders.forEach((header, column) => {
      const field = canonicalField_(header) || header;
      const value = row[column] instanceof Date ? row[column].toISOString() : row[column];
      if (value !== '' && value != null) order[field] = value;
    });

    if (legacy) order.legacy = true;
    const dashboardStatusColumn = headers.indexOf('dashboardStatus');
    if (legacy && dashboardStatusColumn >= 0 && row[dashboardStatusColumn]) {
      order.status = row[dashboardStatusColumn];
    }
    return order;
  }).filter(order => order && (order.customerName || order.phone || order.product));

  return json_({ success: true, orders });
}

function duplicateFingerprint_(order, sheetName) {
  const identity = [sheetName, order.phone, order.customerName.toLowerCase(), order.product || '',
    order.quantity, order.city || '', order.address || ''].join('|').toLowerCase();
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, identity);
  return Utilities.base64EncodeWebSafe(digest).replace(/=+$/, '');
}

function updateOrderStatus_(sheet, data, e) {
  if (!isAuthorized_(data.token || (e.parameter && e.parameter.token))) {
    return json_({ success: false, error: 'غير مصرح.' });
  }

  const allValues = sheet.getDataRange().getValues();
  if (allValues.length < 2) {
    return json_({ success: false, error: 'لا توجد طلبات للتحديث.' });
  }

  const headers = allValues[0].map(String);
  const idColumn = headers.indexOf('orderId');
  let rowNumber = -1;

  const requestedOrderId = typeof data.orderId === 'string' ? data.orderId.trim() : '';
  if (requestedOrderId && idColumn >= 0) {
    for (let i = 1; i < allValues.length; i++) {
      if (String(allValues[i][idColumn] || '').trim() === requestedOrderId) {
        rowNumber = i + 1;
        break;
      }
    }
    if (rowNumber < 2) {
      return json_({ success: false, error: 'لم يتم العثور على الطلب المطلوب. حدّث القائمة وحاول مجدداً.' });
    }
  } else {
    rowNumber = Number(data.rowNumber);
    if (!Number.isInteger(rowNumber) || rowNumber < 2 || rowNumber > allValues.length) {
      return json_({ success: false, error: 'رقم الطلب غير صالح.' });
    }
  }

  const legacy = allValues.length > 2 && isDisplayHeader_(allValues[1]) && !isUuid_(allValues[rowNumber - 1][idColumn]);
  const statusHeader = legacy ? 'dashboardStatus' : 'status';
  let statusColumn = headers.indexOf(statusHeader) + 1;
  if (!statusColumn) {
    statusColumn = sheet.getLastColumn() + 1;
    sheet.getRange(1, statusColumn).setValue(statusHeader);
  }

  sheet.getRange(rowNumber, statusColumn).setValue(safeCell_(String(data.status || '')));

  if (data.carrier !== undefined && String(data.carrier).trim() !== '') {
    let carrierCol = headers.indexOf('carrier') + 1;
    if (!carrierCol) {
      carrierCol = sheet.getLastColumn() + 1;
      sheet.getRange(1, carrierCol).setValue('carrier');
      headers.push('carrier');
    }
    sheet.getRange(rowNumber, carrierCol).setValue(safeCell_(String(data.carrier).trim()));
  }
  if (data.trackingCode !== undefined && String(data.trackingCode).trim() !== '') {
    let trackingCol = headers.indexOf('trackingCode') + 1;
    if (!trackingCol) {
      trackingCol = sheet.getLastColumn() + 1;
      sheet.getRange(1, trackingCol).setValue('trackingCode');
      headers.push('trackingCode');
    }
    sheet.getRange(rowNumber, trackingCol).setValue(safeCell_(String(data.trackingCode).trim()));
  }
  return json_({ success: true });
}

function deleteOrder_(sheet, data, e) {
  if (!isAuthorized_(data.token || (e.parameter && e.parameter.token))) {
    return json_({ success: false, error: 'غير مصرح.' });
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    const allValues = sheet.getDataRange().getValues();
    if (allValues.length < 2) {
      return json_({ success: false, error: 'لا توجد طلبات للحذف.' });
    }

    const headers = allValues[0].map(String);
    const idColumn = headers.indexOf('orderId');
    let rowNumber = -1;

    const requestedOrderId = typeof data.orderId === 'string' ? data.orderId.trim() : '';
    if (requestedOrderId && idColumn >= 0) {
      for (let i = 1; i < allValues.length; i++) {
        if (String(allValues[i][idColumn] || '').trim() === requestedOrderId) {
          rowNumber = i + 1;
          break;
        }
      }
      if (rowNumber < 2) {
        return json_({ success: false, error: 'لم يتم العثور على الطلب المطلوب. حدّث القائمة وحاول مجدداً.' });
      }
    } else {
      rowNumber = Number(data.rowNumber);
      if (!Number.isInteger(rowNumber) || rowNumber < 2 || rowNumber > allValues.length) {
        return json_({ success: false, error: 'رقم الطلب غير صالح.' });
      }
      if (allValues.length > 2 && rowNumber === 2 && isDisplayHeader_(allValues[1])) {
        return json_({ success: false, error: 'لا يمكن حذف صف عناوين الجدول.' });
      }
    }

    sheet.deleteRow(rowNumber);
    return json_({ success: true, deletedRow: rowNumber, orderId: requestedOrderId || undefined });
  } finally {
    lock.releaseLock();
  }
}

function safeCell_(value) {
  const text = String(value == null ? '' : value);
  return /^[=+@\-\t\r]/.test(text) ? "'" + text : text;
}

function normalizeOrder_(incoming) {
  const result = {};
  Object.keys(incoming || {}).forEach(key => {
    const field = canonicalField_(key);
    if (field && incoming[key] !== '' && incoming[key] != null && result[field] === undefined) {
      result[field] = incoming[key];
    }
  });

  result.timestamp = result.timestamp || new Date().toISOString();
  result.orderId = result.orderId || Utilities.getUuid();
  result.status = result.status || 'جديد';
  return result;
}

function ensureHeaders_(sheet) {
  const lastColumn = sheet.getLastColumn();
  if (lastColumn === 0 || !String(sheet.getRange(1, 1).getValue() || '').trim()) {
    sheet.getRange(1, 1, 1, ORDER_HEADERS.length).setValues([ORDER_HEADERS]);
    return;
  }

  const headers = sheet.getRange(1, 1, 1, lastColumn).getValues()[0].map(String);
  const missing = ORDER_HEADERS.filter(header => !headers.includes(header));
  if (missing.length) {
    sheet.getRange(1, lastColumn + 1, 1, missing.length).setValues([missing]);
  }
}

function canonicalField_(header) {
  const key = String(header || '').trim().toLowerCase();
  const aliases = {
    timestamp: ['timestamp', 'date', 'createdat', 'التاريخ', 'تاريخ الطلب'],
    orderId: ['orderid', 'id', 'رقم الطلب', 'معرف الطلب'],
    status: ['status', 'الحالة', 'حالة الطلب'],
    customerName: ['customername', 'fullname', 'name', 'customer', 'الاسم', 'اسم العميل', 'الزبون'],
    phone: ['phone', 'phonenumber', 'mobile', 'الهاتف', 'رقم الهاتف', 'رقم الهاتف/واتساب'],
    product: ['product', 'productname', 'المنتج', 'اسم المنتج'],
    unitPrice: ['unitprice', 'price', 'سعر الوحدة', 'السعر'],
    quantity: ['quantity', 'qty', 'الكمية'],
    subtotal: ['subtotal', 'المجموع الفرعي', 'سعر المنتجات'],
    deliveryType: ['deliverytype', 'delivery_type', 'نوع التوصيل', 'طريقة التوصيل'],
    shippingFee: ['shippingfee', 'shipping_fee', 'shippingcost', 'deliveryfee', 'سعر التوصيل', 'تكلفة التوصيل'],
    city: ['city', 'province', 'المدينة', 'الولاية'],
    address: ['address', 'العنوان'],
    total: ['total', 'grandtotal', 'ordertotal', 'الإجمالي', 'المجموع', 'السعر الإجمالي'],
    carrier: ['carrier', 'شركة التوصيل'],
    trackingCode: ['trackingcode', 'tracking', 'رقم التتبع'],
    riskScore: ['riskscore', 'risk_score', 'درجة الخطورة'],
    riskLabel: ['risklabel', 'risk_label', 'حالة الأمان'],
    riskReasons: ['riskreasons', 'risk_reasons', 'أسباب التنبيه'],
    notes: ['notes', 'note', 'ملاحظات'],
  };

  for (const field in aliases) {
    if (aliases[field].includes(key)) return field;
  }
  return '';
}

function isDisplayHeader_(row) {
  const fields = row.map(value => canonicalField_(value));
  return fields.includes('timestamp') && fields.includes('customerName') && fields.includes('phone');
}

function isUuid_(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || '').trim());
}

function getOrderSheet_(requestedName) {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const configuredName = PropertiesService.getScriptProperties().getProperty('ORDERS_SHEET_NAME');
  const sheetName = requestedName ? String(requestedName).trim() :
    (configuredName ? configuredName.trim() : spreadsheet.getSheets()[0]?.getName());
  if (!sheetName || sheetName.length > 100) throw new Error('اسم تبويب الطلبات غير صالح.');
  const sheet = spreadsheet.getSheetByName(sheetName) || (requestedName ? spreadsheet.insertSheet(sheetName) : null);
  if (!sheet) throw new Error('عيّن ORDERS_SHEET_NAME باسم ورقة الطلبات في Script Properties.');
  return sheet;
}

function isAuthorized_(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('ORDERS_ACCESS_TOKEN');
  return Boolean(expected && token && String(token).trim() === expected.trim());
}

function json_(value) {
  return ContentService.createTextOutput(JSON.stringify(value))
    .setMimeType(ContentService.MimeType.JSON);
}
