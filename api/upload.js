const crypto = require('crypto');
const multer = require('multer');
const { getAdmin, parseSupabaseError, rest, sameOrigin, config, storageFetch } = require('../lib/supabase');
const { isReferencedByAnyProduct } = require('../lib/product-images');
const { getSchema } = require('../lib/schema-loader');
const { validateImageBuffer } = require('../lib/image-security');
const { validateSlug } = require('../lib/product-validator');

const schema = getSchema();
const MAX_BYTES = schema.limits.maxImageBytes;
const ALLOWED_MIMES = new Set(schema.allowedImageMimes);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES },
  fileFilter: (_req, file, callback) => callback(null, ALLOWED_MIMES.has(file.mimetype)),
});

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).end();
  if (!sameOrigin(req)) return res.status(403).json({ error: 'مصدر الطلب غير صالح.' });
  if (!await getAdmin(req, res).catch(() => null)) return res.status(401).json({ error: 'سجّل الدخول أولاً.' });
  const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
  if (slug && !validateSlug(slug)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });

  upload.single('image')(req, res, async (error) => {
    if (error || !req.file) return res.status(400).json({ error: 'اختر صورة JPG أو PNG أو WebP بحجم أقصى 4MB.' });
    const check = validateImageBuffer(req.file.buffer, { schema });
    if (!check.valid) return res.status(400).json({ error: check.error });
    const detectedMime = check.mime;

    const slot = Number(req.body?.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot >= schema.limits.maxImages) return res.status(400).json({ error: 'خانة الصورة غير صالحة.' });
    try {
      const rowsResponse = slug
        ? await rest(`products?slug=eq.${encodeURIComponent(slug)}&select=data&limit=1`)
        : await rest('product_settings?id=eq.1&select=data&limit=1');
      const rows = await rowsResponse.json().catch(() => null);
      if (!rowsResponse.ok || !rows?.[0]?.data) {
        const err = parseSupabaseError(rowsResponse, rows, 'تعذرت قراءة بيانات المنتج.');
        return res.status(err.status || 502).json({ error: err.message });
      }
      const data = rows[0].data;
      data.images = Array.isArray(data.images) ? data.images : [];
      if (slot > data.images.length || (slot === data.images.length && data.images.length >= schema.limits.maxImages)) {
        return res.status(400).json({ error: 'أضف الصور بالتتابع، والحد الأقصى 6 صور.' });
      }

      const c = config();
      const storagePath = `${crypto.randomUUID()}.${check.ext}`;
      const storageResponse = await storageFetch(`object/product-images/${storagePath}`, {
        method: 'POST',
        headers: { 'Content-Type': detectedMime, 'x-upsert': 'false' },
        body: req.file.buffer,
      });
      if (!storageResponse.ok) {
        const storageBody = await storageResponse.json().catch(() => null);
        const msg = storageResponse.status === 404
          ? 'حاوية الصور product-images غير موجودة في Supabase Storage. شغّل supabase/schema.sql أولاً.'
          : (storageBody?.message || 'تعذر حفظ الصورة في Supabase Storage.');
        return res.status(502).json({ error: msg });
      }

      const previous = data.images[slot] || {};
      const imageUrl = `${c.url}/storage/v1/object/public/product-images/${storagePath}`;
      data.images[slot] = { ...previous, src: imageUrl, storagePath };
      const saveResponse = slug
        ? await rest(`products?slug=eq.${encodeURIComponent(slug)}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({ data, updated_at: new Date().toISOString() }),
          })
        : await rest('product_settings?on_conflict=id', {
            method: 'POST',
            headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }),
          });
      if (!saveResponse.ok) {
        await storageFetch(`object/product-images/${storagePath}`, { method: 'DELETE' }).catch(() => {});
        return res.status(502).json({ error: 'تعذر تحديث بيانات المنتج بعد رفع الصورة.' });
      }
      if (slug && previous.storagePath && previous.storagePath !== storagePath) {
        try {
          if (!await isReferencedByAnyProduct(previous.storagePath)) {
            const removed = await storageFetch(`object/product-images/${encodeURIComponent(previous.storagePath)}`, { method: 'DELETE' });
            if (!removed.ok) console.error('[product-image] Could not delete replaced image:', removed.status);
          }
        } catch (cleanupError) {
          console.error('[product-image] Could not check references to replaced image:', cleanupError);
        }
      }
      return res.json({ success: true, path: imageUrl });
    } catch (err) {
      return res.status(err?.status || 503).json({ error: err?.message || 'تعذر الاتصال بخدمات Supabase.' });
    }
  });
};

module.exports.config = { api: { bodyParser: false } };
