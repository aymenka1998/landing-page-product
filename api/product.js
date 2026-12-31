const { getAdmin, parseSupabaseError, rest, sameOrigin } = require('../lib/supabase');
const { applyLegacyDefaults, validateProductPayload, validateSlug } = require('../lib/product-validator');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const admin = await getAdmin(req, res).catch(() => null);
  if (!admin) return res.status(401).json({ error: 'سجّل الدخول لمتابعة استخدام لوحة التحكم.' });
  const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
  if (req.method === 'GET') {
    if (slug) {
      if (!validateSlug(slug)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });
      const response = await rest(`products?slug=eq.${encodeURIComponent(slug)}&select=slug,template_id,theme_color,sheet_tab,data&limit=1`);
      const rows = await response.json().catch(() => null);
      if (!response.ok) {
        const err = parseSupabaseError(response, rows, 'تعذر تحميل بيانات المنتج من Supabase.');
        return res.status(err.status || 502).json({ error: err.message });
      }
      if (!rows?.[0]) return res.status(404).json({ error: 'المنتج غير موجود.' });
      return res.json(applyLegacyDefaults({ ...rows[0].data, slug: rows[0].slug, template_id: rows[0].template_id, theme_color: rows[0].theme_color, sheet_tab: rows[0].sheet_tab }));
    }
    const response = await rest('product_settings?id=eq.1&select=data');
    const rows = await response.json().catch(() => null);
    if (!response.ok) {
      const err = parseSupabaseError(response, rows, 'تعذر تحميل بيانات المنتج من Supabase.');
      return res.status(err.status || 502).json({ error: err.message });
    }
    if (!rows?.[0]?.data || !Object.keys(rows[0].data).length) return res.status(503).json({ error: 'أكمل إعداد قاعدة بيانات المنتج في Supabase.' });
    return res.json(applyLegacyDefaults(rows[0].data));
  }
  if (req.method !== 'PUT') return res.status(405).end();
  if (!sameOrigin(req)) return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });
  const data = req.body;
  const applyLandingUrlToAll = Boolean(data?.applyLandingUrlToAll);
  if (data && typeof data === 'object' && 'applyLandingUrlToAll' in data) {
    delete data.applyLandingUrlToAll;
  }
  const validation = validateProductPayload(data, {
    requireCities: true,
    requireCloudMeta: Boolean(slug),
  });
  if (!validation.valid) return res.status(400).json({ error: validation.error });
  if (slug) {
    if (!validateSlug(slug)) {
      return res.status(400).json({ error: 'تحقق من رابط المنتج والقالب واللون واسم تبويب الطلبات.' });
    }
    const response = await rest(`products?slug=eq.${encodeURIComponent(slug)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        slug: data.slug,
        template_id: data.template_id,
        theme_color: data.theme_color,
        sheet_tab: data.sheet_tab.trim(),
        data: { ...data, slug: data.slug, sheet_tab: data.sheet_tab.trim() },
        updated_at: new Date().toISOString(),
      }),
    });
    const updatedRows = await response.json().catch(() => null);
    if (response.status === 409) return res.status(409).json({ error: 'رابط المنتج مستخدم بالفعل. اختر slug آخر.' });
    if (!response.ok) {
      const err = parseSupabaseError(response, updatedRows, 'تعذر حفظ بيانات المنتج في Supabase.');
      return res.status(err.status || 502).json({ error: err.message });
    }
    if (!updatedRows?.length) return res.status(404).json({ error: 'المنتج غير موجود.' });
    if (applyLandingUrlToAll && typeof data.landingUrl === 'string' && data.landingUrl.trim()) {
      const targetLandingUrl = data.landingUrl.trim().replace(/\/+$/, '');
      const listRes = await rest('products?select=slug,data');
      const allRows = await listRes.json().catch(() => null);
      let failedCount = 0;
      if (listRes.ok && Array.isArray(allRows)) {
        const nowIso = new Date().toISOString();
        for (const row of allRows) {
          if (!row?.slug || row.slug === data.slug || !row.data || typeof row.data !== 'object') continue;
          const patchRes = await rest(`products?slug=eq.${encodeURIComponent(row.slug)}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({
              data: { ...row.data, landingUrl: targetLandingUrl },
              updated_at: nowIso,
            }),
          }).catch(() => ({ ok: false }));
          if (!patchRes.ok) failedCount++;
        }
      } else {
        failedCount = -1;
      }
      return res.json({
        success: true,
        failedCount,
        message: failedCount === 0
          ? 'تم حفظ بيانات المنتج وتطبيق رابط المتجر على جميع المنتجات.'
          : 'تم حفظ المنتج الحالي، لكن تعذر تحديث رابط المتجر لبعض المنتجات الأخرى.',
      });
    }
    return res.json({ success: true, message: 'تم حفظ بيانات المنتج.' });
  }
  const response = await rest('product_settings?on_conflict=id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }),
  });
  if (!response.ok) return res.status(502).json({ error: 'تعذر حفظ بيانات المنتج في Supabase.' });
  return res.json({ success: true, message: 'تم حفظ بيانات المنتج.' });
};
