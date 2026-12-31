const { buildMigratedProductRecord, config, getAdmin, parseSupabaseError, rest, sameOrigin, storageFetch } = require('../lib/supabase');
const { getReferencedStoragePaths } = require('../lib/product-images');
const { validateProductPayload, validateSlug } = require('../lib/product-validator');

const DEFAULT_SLUG = 'main-product';

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) return res.status(405).end();
  const admin = await getAdmin(req, res).catch(() => null);
  if (!admin) return res.status(401).json({ error: 'سجّل الدخول لمتابعة استخدام لوحة التحكم.' });

  if (req.method === 'GET') {
    const response = await rest('products?select=slug,template_id,theme_color,sheet_tab,data,updated_at&order=created_at.asc');
    let rows = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(rows)) {
      const err = parseSupabaseError(response, rows, 'تعذر تحميل قائمة المنتجات من Supabase.');
      return res.status(err.status || 502).json({ error: err.message });
    }
    if (!rows.length) {
      const legacyResponse = await rest('product_settings?id=eq.1&select=data&limit=1');
      const legacyRows = await legacyResponse.json().catch(() => null);
      if (!legacyResponse.ok) {
        const err = parseSupabaseError(legacyResponse, legacyRows, 'تعذر تحميل المنتج الحالي من Supabase.');
        return res.status(err.status || 502).json({ error: err.message });
      }
      if (legacyRows?.[0]?.data && Object.keys(legacyRows[0].data).length) {
        const record = buildMigratedProductRecord(legacyRows[0].data, DEFAULT_SLUG);
        const migrated = await rest('products', {
          method: 'POST',
          headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
          body: JSON.stringify(record),
        });
        if (!migrated.ok) {
          const migBody = await migrated.json().catch(() => null);
          const err = parseSupabaseError(migrated, migBody, 'تعذر تجهيز المنتج الحالي ضمن قائمة المنتجات.');
          return res.status(err.status || 502).json({ error: err.message });
        }
        const refreshed = await rest('products?select=slug,template_id,theme_color,sheet_tab,data,updated_at&order=created_at.asc');
        rows = await refreshed.json().catch(() => null);
        if (!refreshed.ok || !Array.isArray(rows)) return res.status(502).json({ error: 'تعذر تحميل قائمة المنتجات بعد ترحيل المنتج الحالي.' });
      }
    }
    return res.json({ products: rows });
  }

  if (!sameOrigin(req)) return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });

  if (req.method === 'DELETE') {
    const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
    if (!validateSlug(slug)) {
      return res.status(400).json({ error: 'رابط المنتج غير صالح.' });
    }
    const listRes = await rest('products?select=slug,data');
    const allProducts = await listRes.json().catch(() => null);
    if (!listRes.ok || !Array.isArray(allProducts)) {
      return res.status(502).json({ error: 'تعذر التحقق من قائمة المنتجات.' });
    }
    const target = allProducts.find((item) => item.slug === slug);
    if (!target) return res.status(404).json({ error: 'المنتج غير موجود.' });
    if (allProducts.length <= 1) {
      return res.status(400).json({ error: 'لا يمكن حذف آخر منتج في المتجر. أضف منتجاً آخر أولاً أو عدّل هذا المنتج.' });
    }

    const delRes = await rest(`products?slug=eq.${encodeURIComponent(slug)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' },
    });
    if (!delRes.ok) return res.status(502).json({ error: 'تعذر حذف المنتج من Supabase.' });

    const c = config();
    const images = Array.isArray(target.data?.images) ? target.data.images : [];
    const shots = Array.isArray(target.data?.reviewScreenshots) ? target.data.reviewScreenshots : [];
    const candidatePaths = [...new Set(
      [...images, ...shots]
        .map((img) => img?.storagePath)
        .filter((p) => typeof p === 'string' && /^[a-zA-Z0-9._-]{1,120}$/.test(p)),
    )];
    if (candidatePaths.length) {
      try {
        const referenced = await getReferencedStoragePaths();
        for (const storagePath of candidatePaths) {
          if (!referenced.has(storagePath)) {
            await storageFetch(`object/product-images/${encodeURIComponent(storagePath)}`, {
              method: 'DELETE',
            }).catch(() => {});
          }
        }
      } catch {}
    }
    return res.json({ success: true, message: 'تم حذف المنتج بنجاح.' });
  }

  const { slug, template_id: templateId, theme_color: themeColor, sheet_tab: sheetTab, data } = req.body || {};
  const productData = data && typeof data === 'object' && !Array.isArray(data)
    ? { ...data, slug, template_id: templateId, theme_color: themeColor, sheet_tab: typeof sheetTab === 'string' ? sheetTab.trim() : sheetTab }
    : null;
  const validation = validateProductPayload(productData, { requireCities: true, requireCloudMeta: true });
  if (!validation.valid) {
    return res.status(400).json({ error: validation.error });
  }

  const response = await rest('products', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      slug,
      template_id: templateId,
      theme_color: themeColor,
      sheet_tab: sheetTab.trim(),
      data: productData,
    }),
  });
  const result = await response.json().catch(() => null);
  if (response.status === 409) return res.status(409).json({ error: 'رابط المنتج مستخدم بالفعل. اختر slug آخر.' });
  if (!response.ok || !result?.[0]) return res.status(502).json({ error: 'تعذر إنشاء المنتج في Supabase.' });
  return res.status(201).json({ product: result[0] });
};
