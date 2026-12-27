const crypto = require('crypto');
const multer = require('multer');
const { getAdmin, rest, sameOrigin, config, serviceHeaders } = require('../lib/supabase');
const { isReferencedByAnyProduct } = require('../lib/product-images');
const { getSchema } = require('../lib/schema-loader');
const {
  MAX_REVIEW_SCREENSHOTS,
  MAX_REVIEW_SCREENSHOT_BYTES,
  isAllowedReviewScreenshotName,
  sanitizeAndReencodeReviewImage,
} = require('../lib/image-security');
const { validateSlug } = require('../lib/product-validator');

const schema = getSchema();
const ALLOWED_MIMES = new Set(schema.allowedImageMimes);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_REVIEW_SCREENSHOT_BYTES },
  fileFilter: (_req, file, callback) => callback(null, ALLOWED_MIMES.has(file.mimetype)),
});

function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 64 * 1024) {
        reject(Object.assign(new Error('حجم الطلب كبير جداً.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error('صيغة JSON غير صالحة.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function createReviewScreenshotApiHandler({
  getAdminFn = getAdmin,
  sameOriginFn = sameOrigin,
  restFn = rest,
  configFn = config,
  serviceHeadersFn = serviceHeaders,
  fetchFn = fetch,
  isReferencedFn = isReferencedByAnyProduct,
} = {}) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (!['POST', 'PATCH', 'DELETE'].includes(req.method)) return res.status(405).end();

    const admin = await getAdminFn(req, res).catch(() => null);
    if (!admin) return res.status(401).json({ error: 'سجّل الدخول لمتابعة استخدام لوحة التحكم.' });
    if (!sameOriginFn(req)) return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });

    const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
    if (slug && !validateSlug(slug)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });

    const loadProductRow = async () => {
      const response = slug
        ? await restFn(`products?slug=eq.${encodeURIComponent(slug)}&select=data&limit=1`)
        : await restFn('product_settings?id=eq.1&select=data&limit=1');
      const rows = await response.json().catch(() => null);
      if (!response.ok || !rows?.[0]?.data) {
        throw Object.assign(new Error('تعذرت قراءة بيانات المنتج.'), { status: 502 });
      }
      return rows[0].data;
    };

    const saveProductRow = async (data) => {
      const saveRes = slug
        ? await restFn(`products?slug=eq.${encodeURIComponent(slug)}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({ data, updated_at: new Date().toISOString() }),
          })
        : await restFn('product_settings?on_conflict=id', {
            method: 'POST',
            headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }),
          });
      if (!saveRes.ok) {
        throw Object.assign(new Error('تعذر حفظ تحديث لقطات الآراء في Supabase.'), { status: 502 });
      }
    };

    if (req.method === 'POST') {
      return upload.single('image')(req, res, async (err) => {
        if (err || !req.file) {
          return res.status(400).json({ error: 'ارفع صورة JPG أو PNG أو WebP صالحة بحجم أقصى 5MB.' });
        }
        const consentVal = String(req.body?.consentConfirmed || '').trim().toLowerCase();
        if (consentVal !== 'true' && consentVal !== '1') {
          return res.status(400).json({ error: 'يجب تأكيد الحصول على موافقة صاحب الرسالة قبل الرفع.' });
        }

        const sanitized = await sanitizeAndReencodeReviewImage(req.file.buffer, { schema });
        if (!sanitized.valid) {
          return res.status(400).json({ error: sanitized.error });
        }

        const published = String(req.body?.published ?? 'true').trim().toLowerCase() !== 'false';
        const alt = typeof req.body?.alt === 'string' ? req.body.alt.trim().slice(0, 200) : '';

        try {
          const data = await loadProductRow();
          data.reviewScreenshots = Array.isArray(data.reviewScreenshots) ? data.reviewScreenshots : [];
          if (data.reviewScreenshots.length >= MAX_REVIEW_SCREENSHOTS) {
            return res.status(400).json({ error: `الحد الأقصى للقطات الآراء لكل منتج هو ${MAX_REVIEW_SCREENSHOTS} لقطة.` });
          }

          const c = configFn();
          const storagePath = `review-${crypto.randomUUID()}.webp`;
          const storageRes = await fetchFn(`${c.url}/storage/v1/object/product-images/${storagePath}`, {
            method: 'POST',
            headers: serviceHeadersFn({ 'Content-Type': sanitized.mime, 'x-upsert': 'false' }),
            body: sanitized.buffer,
          });
          if (!storageRes.ok) {
            return res.status(502).json({ error: 'تعذر حفظ اللقطة في Supabase Storage.' });
          }

          const nowIso = new Date().toISOString();
          const item = {
            id: crypto.randomUUID(),
            src: `${c.url}/storage/v1/object/public/product-images/${storagePath}`,
            storagePath,
            alt,
            published,
            consentConfirmed: true,
            consentConfirmedAt: nowIso,
            createdAt: nowIso,
          };
          data.reviewScreenshots.unshift(item);

          try {
            await saveProductRow(data);
          } catch (saveErr) {
            await fetchFn(`${c.url}/storage/v1/object/product-images/${storagePath}`, {
              method: 'DELETE',
              headers: serviceHeadersFn(),
            }).catch(() => {});
            throw saveErr;
          }

          return res.status(201).json({
            success: true,
            message: published ? 'تمت معالجة التغطية ورفع اللقطة ونشرها بنجاح.' : 'تمت معالجة التغطية وحفظ اللقطة كمخفية للمراجعة.',
            item,
            reviewScreenshots: data.reviewScreenshots,
          });
        } catch (error) {
          return res.status(error.status || 503).json({ error: error.message || 'تعذر رفع لقطة الرأي.' });
        }
      });
    }

    try {
      const body = await readJsonBody(req);
      const id = typeof body?.id === 'string' ? body.id.trim() : '';
      if (!id || id.length > 80) return res.status(400).json({ error: 'معرّف اللقطة غير صالح.' });

      const data = await loadProductRow();
      data.reviewScreenshots = Array.isArray(data.reviewScreenshots) ? data.reviewScreenshots : [];
      const idx = data.reviewScreenshots.findIndex((item) => item && item.id === id);
      if (idx === -1) return res.status(404).json({ error: 'اللقطة غير موجودة.' });

      if (req.method === 'PATCH') {
        const target = data.reviewScreenshots[idx];
        if (body.published !== undefined) target.published = Boolean(body.published);
        if (typeof body.alt === 'string') target.alt = body.alt.trim().slice(0, 200);
        await saveProductRow(data);
        return res.json({
          success: true,
          message: target.published ? 'تم نشر اللقطة في صفحة المنتج.' : 'تم إخفاء اللقطة عن صفحة المنتج.',
          item: target,
          reviewScreenshots: data.reviewScreenshots,
        });
      }

      // DELETE: remove metadata AND delete file from Supabase Storage if no longer referenced
      const [removed] = data.reviewScreenshots.splice(idx, 1);
      await saveProductRow(data);

      const storagePath = removed?.storagePath;
      if (typeof storagePath === 'string' && isAllowedReviewScreenshotName(storagePath)) {
        try {
          const stillReferenced = slug ? await isReferencedFn(storagePath, restFn) : false;
          if (!stillReferenced) {
            const c = configFn();
            await fetchFn(`${c.url}/storage/v1/object/product-images/${encodeURIComponent(storagePath)}`, {
              method: 'DELETE',
              headers: serviceHeadersFn(),
            }).catch(() => {});
          }
        } catch {}
      }

      return res.json({
        success: true,
        message: 'تم حذف اللقطة وإزالة ملفها من التخزين نهائياً.',
        reviewScreenshots: data.reviewScreenshots,
      });
    } catch (error) {
      return res.status(error.status || 503).json({ error: error.message || 'تعذرت معالجة طلب اللقطة.' });
    }
  };
}

const defaultHandler = createReviewScreenshotApiHandler();
module.exports = defaultHandler;
module.exports.createReviewScreenshotApiHandler = createReviewScreenshotApiHandler;
module.exports.config = { api: { bodyParser: false } };
