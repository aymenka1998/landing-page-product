const crypto = require('crypto');
const { getAdmin, parseSupabaseError, rest, sameOrigin, config, storageFetch } = require('../lib/supabase');
const { isReferencedByAnyProduct } = require('../lib/product-images');
const { getSchema } = require('../lib/schema-loader');
const { validateSlug } = require('../lib/product-validator');
const {
  downloadAndValidateImage,
  extractImagesFromUrl,
  remapVariantImageIndicesOnDelete,
  remapVariantImageIndicesOnReorder,
} = require('../lib/image-pull');

const schema = getSchema();

async function loadProductData(slug) {
  const response = slug
    ? await rest(`products?slug=eq.${encodeURIComponent(slug)}&select=data&limit=1`)
    : await rest('product_settings?id=eq.1&select=data&limit=1');
  const rows = await response.json().catch(() => null);
  if (!response.ok || !rows?.[0]?.data) {
    throw parseSupabaseError(response, rows, 'تعذرت قراءة بيانات المنتج.');
  }
  return rows[0].data;
}

async function saveProductData(slug, data) {
  const saved = slug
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
  if (!saved.ok) {
    const body = await saved.json().catch(() => null);
    throw parseSupabaseError(saved, body, 'تعذر حفظ تعديل الصور في Supabase.');
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!['POST', 'PATCH', 'DELETE'].includes(req.method)) return res.status(405).end();
  if (!sameOrigin(req)) return res.status(403).json({ error: 'مصدر الطلب غير صالح.' });
  if (!await getAdmin(req, res).catch(() => null)) return res.status(401).json({ error: 'سجّل الدخول أولاً.' });

  const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
  if (slug && !validateSlug(slug)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });

  // POST /api/image: extract candidate images from a URL OR import selected image URLs into Supabase Storage
  if (req.method === 'POST') {
    const action = String(req.body?.action || '').trim().toLowerCase();
    try {
      if (action === 'extract') {
        const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
        const extracted = await extractImagesFromUrl(url, { schema });
        return res.json({ success: true, ...extracted });
      }
      if (action === 'import') {
        const rawUrls = Array.isArray(req.body?.urls) ? req.body.urls : (typeof req.body?.url === 'string' ? [req.body.url] : []);
        const urls = rawUrls.map((u) => String(u || '').trim()).filter(Boolean).slice(0, schema.limits.maxImages);
        if (!urls.length) return res.status(400).json({ error: 'اختر صورة واحدة على الأقل للاستيراد.' });

        const replaceSlot = req.body?.slot !== undefined && req.body?.slot !== null && req.body?.slot !== ''
          ? Number(req.body.slot)
          : null;
        if (replaceSlot !== null && (!Number.isInteger(replaceSlot) || replaceSlot < 0 || replaceSlot >= schema.limits.maxImages)) {
          return res.status(400).json({ error: 'خانة الصورة غير صالحة.' });
        }

        const data = await loadProductData(slug);
        data.images = Array.isArray(data.images) ? data.images : [];
        const availableSlots = replaceSlot !== null
          ? 1
          : Math.max(0, schema.limits.maxImages - data.images.length);
        if (availableSlots <= 0) {
          return res.status(400).json({ error: `الحد الأقصى للصور هو ${schema.limits.maxImages} صور. احذف صورة أو استبدل خانة حالية.` });
        }

        const c = config();
        const toProcess = urls.slice(0, availableSlots);
        const uploadedPaths = [];
        const replacedPaths = [];
        const imported = [];
        const failed = [];

        for (const imgUrl of toProcess) {
          try {
            const downloaded = await downloadAndValidateImage(imgUrl, { schema });
            const storagePath = `${crypto.randomUUID()}.${downloaded.ext}`;
            const storageRes = await storageFetch(`object/product-images/${storagePath}`, {
              method: 'POST',
              headers: { 'Content-Type': downloaded.mime, 'x-upsert': 'false' },
              body: downloaded.buffer,
            });
            if (!storageRes.ok) {
              failed.push({ url: imgUrl, error: 'تعذر حفظ الصورة في Supabase Storage.' });
              continue;
            }
            uploadedPaths.push(storagePath);
            const publicUrl = `${c.url}/storage/v1/object/public/product-images/${storagePath}`;
            if (replaceSlot !== null && replaceSlot < data.images.length) {
              const prev = data.images[replaceSlot] || {};
              if (prev.storagePath && prev.storagePath !== storagePath) replacedPaths.push(prev.storagePath);
              data.images[replaceSlot] = { ...prev, src: publicUrl, storagePath };
            } else {
              data.images.push({
                src: publicUrl,
                storagePath,
                title: `الصورة ${data.images.length + 1}`,
                desc: '',
              });
            }
            imported.push(publicUrl);
          } catch (err) {
            failed.push({ url: imgUrl, error: err?.message || 'تعذر سحب الصورة.' });
          }
        }

        if (!imported.length) {
          return res.status(400).json({ error: failed[0]?.error || 'تعذر سحب أي صورة صالحة من الروابط المحددة.', failed });
        }

        try {
          await saveProductData(slug, data);
        } catch (saveErr) {
          for (const p of uploadedPaths) {
            await storageFetch(`object/product-images/${encodeURIComponent(p)}`, { method: 'DELETE' }).catch(() => {});
          }
          throw saveErr;
        }

        if (slug && replacedPaths.length) {
          for (const oldPath of replacedPaths) {
            try {
              if (!await isReferencedByAnyProduct(oldPath)) {
                await storageFetch(`object/product-images/${encodeURIComponent(oldPath)}`, { method: 'DELETE' }).catch(() => {});
              }
            } catch {}
          }
        }

        return res.json({
          success: true,
          importedCount: imported.length,
          failedCount: failed.length,
          failed,
          images: data.images,
          message: failed.length
            ? `تم سحب ${imported.length} صورة بنجاح وتعذر سحب ${failed.length} صورة.`
            : `تم سحب وحفظ ${imported.length} صورة بنجاح.`,
        });
      }
      return res.status(400).json({ error: 'عملية الصور غير معروفة.' });
    } catch (error) {
      return res.status(error?.status || 503).json({ error: error?.message || 'تعذرت معالجة طلب سحب الصور.' });
    }
  }

  // PATCH /api/image: reorder product images and remap variant color imageIndex cleanly
  if (req.method === 'PATCH') {
    const order = req.body?.order;
    try {
      const data = await loadProductData(slug);
      data.images = Array.isArray(data.images) ? data.images : [];
      if (
        !Array.isArray(order) ||
        order.length !== data.images.length ||
        order.some((idx) => !Number.isInteger(idx) || idx < 0 || idx >= data.images.length) ||
        new Set(order).size !== data.images.length
      ) {
        return res.status(400).json({ error: 'ترتيب الصور غير صالح.' });
      }
      data.images = order.map((oldIdx) => data.images[oldIdx]);
      remapVariantImageIndicesOnReorder(data.variants, order);
      await saveProductData(slug, data);
      return res.json({ success: true, images: data.images, variants: data.variants, message: 'تم حفظ ترتيب الصور بنجاح.' });
    } catch (error) {
      return res.status(error?.status || 503).json({ error: error?.message || 'تعذر إعادة ترتيب الصور.' });
    }
  }

  // DELETE /api/image: remove image, remap variant color imageIndex, and clean unreferenced Storage file
  const index = Number(req.body?.index);
  if (!Number.isInteger(index) || index < 0 || index >= schema.limits.maxImages) {
    return res.status(400).json({ error: 'رقم الصورة غير صالح.' });
  }

  try {
    const data = await loadProductData(slug);
    data.images = Array.isArray(data.images) ? data.images : [];
    if (data.images.length <= schema.limits.minImages) return res.status(400).json({ error: 'يجب إبقاء صورتين على الأقل.' });
    if (index >= data.images.length) return res.status(404).json({ error: 'الصورة غير موجودة.' });
    const [removed] = data.images.splice(index, 1);
    remapVariantImageIndicesOnDelete(data.variants, index, data.images.length);
    await saveProductData(slug, data);

    // Delete only objects belonging to this project's public product-images bucket.
    const c = config();
    let storagePath = removed?.storagePath;
    if (!storagePath && typeof removed?.src === 'string') {
      const prefix = `${c.url}/storage/v1/object/public/product-images/`;
      if (removed.src.startsWith(prefix)) {
        const legacy = decodeURIComponent(removed.src.slice(prefix.length).split(/[?#]/)[0]);
        if (/^(product-(front|side|back|wrist)\.jpg)$/.test(legacy)) storagePath = legacy;
      }
    }
    if (typeof storagePath === 'string' && /^[a-zA-Z0-9._-]{1,120}$/.test(storagePath)) {
      try {
        const stillUsed = slug ? await isReferencedByAnyProduct(storagePath) : false;
        if (!stillUsed) {
          const removedObject = await storageFetch(`object/product-images/${encodeURIComponent(storagePath)}`, {
            method: 'DELETE',
          });
          if (!removedObject.ok) console.error('[product-image] Could not delete removed image:', removedObject.status);
        }
      } catch (cleanupError) {
        console.error('[product-image] Could not check references to removed image:', cleanupError);
      }
    }
    return res.json({ success: true });
  } catch (error) {
    return res.status(error?.status || 503).json({ error: error?.message || 'تعذر الاتصال بخدمات Supabase.' });
  }
};
