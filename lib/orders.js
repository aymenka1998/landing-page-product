const { getAdmin, rest, sameOrigin } = require('./supabase');

function getConfig() {
  const endpoint = process.env.GOOGLE_SHEET_WEBHOOK?.trim();
  const token = process.env.GOOGLE_SHEET_ACCESS_TOKEN?.trim();
  if (!endpoint || !token) throw new Error('أكمل إعداد GOOGLE_SHEET_WEBHOOK و GOOGLE_SHEET_ACCESS_TOKEN في Vercel.');
  return { endpoint, token };
}

async function callSheet(action, payload = {}) {
  const { endpoint, token } = getConfig();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, action, token }),
    cache: 'no-store',
  });
  const text = await response.text();
  let result;
  try { result = JSON.parse(text); } catch {
    if (/^\s*<!doctype html|^\s*<html/i.test(text)) throw new Error('عاد Google صفحة HTML بدل بيانات الطلبات. تحقق من رابط Apps Script الذي ينتهي بـ /exec، ومن نشر أحدث إصدار بصلاحية الوصول Anyone.');
    throw new Error(`استجابة غير صالحة من Google Sheets (HTTP ${response.status}).`);
  }
  if (!response.ok || !result?.success) throw new Error(result?.error || 'تعذر الاتصال بجدول Google Sheets.');
  return result;
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'PATCH', 'DELETE'].includes(req.method)) return res.status(405).json({ error: 'الطريقة غير مدعومة.' });
  if (['PATCH', 'DELETE'].includes(req.method) && !sameOrigin(req)) return res.status(403).json({ error: 'مصدر الطلب غير صالح.' });
  if (!await getAdmin(req, res).catch(() => null)) return res.status(401).json({ error: 'سجّل الدخول لمتابعة استخدام لوحة التحكم.' });
  try {
    const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
    let sheetTab;
    if (slug) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });
      const productResponse = await rest(`products?slug=eq.${encodeURIComponent(slug)}&select=sheet_tab&limit=1`);
      const products = await productResponse.json().catch(() => null);
      if (!productResponse.ok) return res.status(502).json({ error: 'تعذر تحميل إعدادات طلبات المنتج.' });
      if (!products?.[0]) return res.status(404).json({ error: 'المنتج غير موجود.' });
      sheetTab = products[0].sheet_tab;
    }
    if (req.method === 'GET') return res.json(await callSheet('list', { sheetTab }));
    const source = req.body && typeof req.body === 'object' ? req.body : {};
    if (req.method === 'DELETE') {
      const rowNumber = source.rowNumber ?? req.query?.rowNumber;
      const orderId = source.orderId ?? req.query?.orderId;
      const validRow = Number.isInteger(Number(rowNumber)) && Number(rowNumber) >= 2;
      const validId = typeof orderId === 'string' && orderId.trim().length > 0 && orderId.trim().length <= 80;
      if (!validRow && !validId) {
        return res.status(400).json({ error: 'معرّف الطلب أو رقم صفّه غير صالح.' });
      }
      return res.json(await callSheet('delete', {
        ...(validRow ? { rowNumber: Number(rowNumber) } : {}),
        ...(validId ? { orderId: orderId.trim() } : {}),
        sheetTab,
      }));
    }
    const { rowNumber, orderId, status } = source;
    const validRow = Number.isInteger(Number(rowNumber)) && Number(rowNumber) >= 2;
    const validId = typeof orderId === 'string' && orderId.trim().length > 0 && orderId.trim().length <= 80;
    if ((!validRow && !validId) || typeof status !== 'string' || status.length > 40) {
      return res.status(400).json({ error: 'رقم الطلب أو حالته غير صالح.' });
    }
    return res.json(await callSheet('update', {
      ...(validRow ? { rowNumber: Number(rowNumber) } : {}),
      ...(validId ? { orderId: orderId.trim() } : {}),
      status,
      sheetTab,
    }));
  } catch (error) {
    return res.status(503).json({ error: error.message || 'تعذر تحميل الطلبات.' });
  }
}

module.exports = handler;
module.exports.callSheet = callSheet;
