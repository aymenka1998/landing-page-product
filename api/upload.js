const crypto = require('crypto');
const multer = require('multer');
const { getAdmin, rest, sameOrigin, config, serviceHeaders } = require('../lib/supabase');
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
  if (!validateSlug(slug)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });

  upload.single('image')(req, res, async (error) => {
    if (error || !req.file) return res.status(400).json({ error: 'اختر صورة JPG أو PNG أو WebP بحجم أقصى 4MB.' });
    const check = validateImageBuffer(req.file.buffer, { schema });
    if (!check.valid) return res.status(400).json({ error: check.error });
    const detectedMime = check.mime;

    const slot = Number(req.body?.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot >= schema.limits.maxImages) return res.status(400).json({ error: 'خانة الصورة غير صالحة.' });
    try {
      const rowsResponse = await rest(`products?slug=eq.${encodeURIComponent(slug)}&select=data&limit=1`);
      const rows = await rowsResponse.json();
      if (!rowsResponse.ok || !rows?.[0]?.data) return res.status(502).json({ error: 'تعذرت قراءة بيانات المنتج.' });
      const data = rows[0].data;
      data.images = Array.isArray(data.images) ? data.images : [];
      if (slot > data.images.length || (slot === data.images.length && data.images.length >= schema.limits.maxImages)) return res.status(400).json({ error: 'أضف الصور بالتتابع، والحد الأقصى 6 صور.' });

      const c = config();
      const storagePath = `${crypto.randomUUID()}.${check.ext}`;
      const storageResponse = await fetch(`${c.url}/storage/v1/object/product-images/${storagePath}`, {
        method: 'POST',
        headers: serviceHeaders({ 'Content-Type': detectedMime, 'x-upsert': 'false' }),
        body: req.file.buffer,
      });
      if (!storageResponse.ok) return res.status(502).json({ error: 'تعذر حفظ الصورة في Supabase Storage.' });

      const previous = data.images[slot] || {};
      const imageUrl = `${c.url}/storage/v1/object/public/product-images/${storagePath}`;
      data.images[slot] = { ...previous, src: imageUrl, storagePath };
      const saveResponse = await rest(`products?slug=eq.${encodeURIComponent(slug)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ data, updated_at: new Date().toISOString() }),
      });
      if (!saveResponse.ok) {
        await fetch(`${c.url}/storage/v1/object/product-images/${storagePath}`, { method: 'DELETE', headers: serviceHeaders() }).catch(() => {});
        return res.status(502).json({ error: 'تعذر تحديث بيانات المنتج بعد رفع الصورة.' });
      }
      if (previous.storagePath && previous.storagePath !== storagePath) {
        try {
          if (!await isReferencedByAnyProduct(previous.storagePath)) {
            const removed = await fetch(`${c.url}/storage/v1/object/product-images/${encodeURIComponent(previous.storagePath)}`, { method: 'DELETE', headers: serviceHeaders() });
            if (!removed.ok) console.error('[product-image] Could not delete replaced image:', removed.status);
          }
        } catch (cleanupError) {
          console.error('[product-image] Could not check references to replaced image:', cleanupError);
        }
      }
      return res.json({ success: true, path: imageUrl });
    } catch {
      return res.status(503).json({ error: 'تعذر الاتصال بخدمات Supabase.' });
    }
  });
};

module.exports.config = { api: { bodyParser: false } };
