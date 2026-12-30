const { getSchema } = require('./schema-loader');
const { validPixelSettings } = require('./pixel-settings');

const DANGEROUS_PROTOCOL_RE = /^\s*(?:javascript|data|vbscript|file):/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

function validateProductVariants(variants, schema = getSchema()) {
  if (variants === undefined || variants === null) return { valid: true };
  if (typeof variants !== 'object' || Array.isArray(variants)) {
    return { valid: false, error: 'إعدادات الألوان والقياسات غير صالحة.' };
  }

  const lim = schema.limits || {};
  const maxColors = Number(lim.maxVariantColors) || 30;
  const maxSizes = Number(lim.maxVariantSizes) || 30;
  const maxNameLen = Number(lim.maxVariantNameLength) || 60;
  const maxImages = Number(lim.maxImages) || 6;

  if (variants.colorsEnabled !== undefined && typeof variants.colorsEnabled !== 'boolean') {
    return { valid: false, error: 'حالة تفعيل الألوان غير صالحة.' };
  }
  if (variants.sizesEnabled !== undefined && typeof variants.sizesEnabled !== 'boolean') {
    return { valid: false, error: 'حالة تفعيل القياسات غير صالحة.' };
  }

  if (variants.colorLabel !== undefined && variants.colorLabel !== null) {
    if (typeof variants.colorLabel !== 'string' || variants.colorLabel.trim().length > maxNameLen || CONTROL_CHAR_RE.test(variants.colorLabel)) {
      return { valid: false, error: 'تسمية حقل الألوان غير صالحة.' };
    }
  }
  if (variants.sizeLabel !== undefined && variants.sizeLabel !== null) {
    if (typeof variants.sizeLabel !== 'string' || variants.sizeLabel.trim().length > maxNameLen || CONTROL_CHAR_RE.test(variants.sizeLabel)) {
      return { valid: false, error: 'تسمية حقل القياسات غير صالحة.' };
    }
  }

  const colors = variants.colors === undefined ? [] : variants.colors;
  if (!Array.isArray(colors) || colors.length > maxColors) {
    return { valid: false, error: `قائمة الألوان غير صالحة (الحد الأقصى ${maxColors} لوناً).` };
  }
  const seenColors = new Set();
  for (const item of colors) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { valid: false, error: 'بيانات أحد الألوان غير صالحة.' };
    }
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || name.length > maxNameLen || CONTROL_CHAR_RE.test(name)) {
      return { valid: false, error: 'أدخل اسماً صالحاً لكل لون (بدون ترك اسم اللون فارغاً).' };
    }
    const key = name.toLowerCase();
    if (seenColors.has(key)) {
      return { valid: false, error: `اسم اللون «${name}» مكرر. احذف التكرار أو استخدم اسماً مختلفاً.` };
    }
    seenColors.add(key);
    if (typeof item.hex !== 'string' || !HEX_COLOR_RE.test(item.hex.trim())) {
      return { valid: false, error: `كود اللون للخيار «${name}» غير صالح.` };
    }
    if (item.imageIndex !== undefined && item.imageIndex !== null && item.imageIndex !== '') {
      const idx = Number(item.imageIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx >= maxImages) {
        return { valid: false, error: `رقم الصورة المرتبطة باللون «${name}» غير صالح.` };
      }
    }
    if (item.available !== undefined && typeof item.available !== 'boolean') {
      return { valid: false, error: `حالة توفر اللون «${name}» غير صالحة.` };
    }
  }

  const sizes = variants.sizes === undefined ? [] : variants.sizes;
  if (!Array.isArray(sizes) || sizes.length > maxSizes) {
    return { valid: false, error: `قائمة القياسات غير صالحة (الحد الأقصى ${maxSizes} قياساً).` };
  }
  const seenSizes = new Set();
  for (const item of sizes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { valid: false, error: 'بيانات أحد القياسات غير صالحة.' };
    }
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || name.length > maxNameLen || CONTROL_CHAR_RE.test(name)) {
      return { valid: false, error: 'أدخل اسماً صالحاً لكل قياس (بدون ترك القياس فارغاً).' };
    }
    const key = name.toLowerCase();
    if (seenSizes.has(key)) {
      return { valid: false, error: `القياس «${name}» مكرر. احذف التكرار أو استخدم قياساً مختلفاً.` };
    }
    seenSizes.add(key);
    if (item.available !== undefined && typeof item.available !== 'boolean') {
      return { valid: false, error: `حالة توفر القياس «${name}» غير صالحة.` };
    }
  }

  if (variants.colorsEnabled === true) {
    const hasAvailableColor = colors.some((c) => c.available !== false);
    if (!colors.length || !hasAvailableColor) {
      return { valid: false, error: 'أضف لوناً واحداً متوفراً على الأقل عند تفعيل خيار الألوان.' };
    }
  }

  if (variants.sizesEnabled === true) {
    const hasAvailableSize = sizes.some((s) => s.available !== false);
    if (!sizes.length || !hasAvailableSize) {
      return { valid: false, error: 'أضف قياساً واحداً متوفراً على الأقل عند تفعيل خيار القياسات.' };
    }
  }

  return { valid: true };
}

function isSafeUrl(value, { allowRelative = false, allowEmpty = true, allowLocalhostHttp = false } = {}) {
  if (value === undefined || value === null) return allowEmpty;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return allowEmpty;
  if (CONTROL_CHAR_RE.test(trimmed) || DANGEROUS_PROTOCOL_RE.test(trimmed)) return false;

  if (allowRelative && trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return false;
    if (trimmed.includes('..') || trimmed.includes('\\') || /[<>"'`]/.test(trimmed)) return false;
    return true;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === 'https:') return true;
  if (allowLocalhostHttp && parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
    return true;
  }
  return false;
}

function isSafeSocialLink(value) {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (CONTROL_CHAR_RE.test(trimmed) || DANGEROUS_PROTOCOL_RE.test(trimmed)) return false;
  if (/^@[A-Za-z0-9._-]{1,64}$/.test(trimmed)) return true;
  if (/^[A-Za-z0-9._-]{1,64}$/.test(trimmed)) return true;
  return isSafeUrl(trimmed, { allowRelative: false, allowEmpty: false, allowLocalhostHttp: false });
}

function validateSlug(slug, schema = getSchema()) {
  if (typeof slug !== 'string') return false;
  const pattern = new RegExp(schema.slugPattern);
  const reserved = new Set(schema.reservedSlugs);
  return pattern.test(slug) && !reserved.has(slug);
}

function validateProductPayload(data, options = {}) {
  const schema = options.schema || getSchema();
  const lim = schema.limits;
  const {
    requireCloudMeta = false,
    requireCities = false,
    requireMaxQty = false,
  } = options;

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { valid: false, error: 'بيانات المنتج غير صالحة.' };
  }

  if (typeof data.name !== 'string' || !data.name.trim() || data.name.trim().length > lim.maxNameLength) {
    return { valid: false, error: 'تحقق من اسم المنتج.' };
  }

  const price = Number(data.price);
  const oldPrice = Number(data.oldPrice);
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(oldPrice) || oldPrice <= 0) {
    return { valid: false, error: 'تحقق من بيانات المنتج والأسعار والصور.' };
  }

  if (data.maxQty !== undefined && data.maxQty !== null && data.maxQty !== '') {
    const maxQty = Number(data.maxQty);
    if (!Number.isInteger(maxQty) || maxQty < lim.minQty || maxQty > lim.maxQty) {
      return { valid: false, error: 'أقصى كمية للطلب يجب أن تكون رقماً صحيحاً بين 1 و100.' };
    }
  } else if (requireMaxQty) {
    return { valid: false, error: 'تحقق من أقصى كمية للطلب.' };
  }

  if (requireCities) {
    if (!Array.isArray(data.cities)) {
      return { valid: false, error: 'قائمة الولايات/المدن غير صالحة.' };
    }
  }
  if (data.cities !== undefined) {
    if (
      !Array.isArray(data.cities) ||
      data.cities.length > lim.maxCities ||
      data.cities.some((c) => typeof c !== 'string' || c.length > lim.maxShortTextLength)
    ) {
      return { valid: false, error: 'قائمة الولايات/المدن غير صالحة.' };
    }
  }

  if (
    !Array.isArray(data.images) ||
    data.images.length < lim.minImages ||
    data.images.length > lim.maxImages ||
    data.images.some(
      (image) =>
        !image ||
        typeof image !== 'object' ||
        typeof image.src !== 'string' ||
        !image.src.trim() ||
        !isSafeUrl(image.src, { allowRelative: true, allowEmpty: false, allowLocalhostHttp: true }),
    )
  ) {
    return { valid: false, error: 'تحقق من بيانات المنتج والأسعار والصور.' };
  }

  if (!validPixelSettings(data.tracking)) {
    return { valid: false, error: 'معرّف البيكسل غير صالح. اتركه فارغاً لتعطيله.' };
  }

  if (data.landingUrl !== undefined && data.landingUrl !== null && String(data.landingUrl).trim() !== '') {
    if (!isSafeUrl(String(data.landingUrl), { allowRelative: false, allowEmpty: true, allowLocalhostHttp: true })) {
      return { valid: false, error: 'رابط المتجر المنشور غير صالح. يجب أن يبدأ بـ https://.' };
    }
  }

  if (data.footer && typeof data.footer === 'object' && data.footer.socialLinks && typeof data.footer.socialLinks === 'object') {
    for (const key of ['instagram', 'twitter', 'tiktok']) {
      const link = data.footer.socialLinks[key];
      if (link !== undefined && link !== null && !isSafeSocialLink(link)) {
        return { valid: false, error: `رابط ${key} غير صالح. استخدم رابط https:// أو اسم المستخدم فقط.` };
      }
    }
  }

  if (data.features !== undefined) {
    if (
      !Array.isArray(data.features) ||
      data.features.length > lim.maxFeatures ||
      data.features.some(
        (f) =>
          !f ||
          typeof f !== 'object' ||
          (f.title !== undefined && (typeof f.title !== 'string' || f.title.length > lim.maxShortTextLength)) ||
          (f.description !== undefined && (typeof f.description !== 'string' || f.description.length > lim.maxTextLength)),
      )
    ) {
      return { valid: false, error: 'قائمة مميزات المنتج غير صالحة.' };
    }
  }

  if (data.faq !== undefined) {
    if (
      !Array.isArray(data.faq) ||
      data.faq.length > lim.maxFaq ||
      data.faq.some(
        (item) =>
          !item ||
          typeof item !== 'object' ||
          (item.question !== undefined && (typeof item.question !== 'string' || item.question.length > lim.maxShortTextLength)) ||
          (item.answer !== undefined && (typeof item.answer !== 'string' || item.answer.length > lim.maxTextLength)),
      )
    ) {
      return { valid: false, error: 'قائمة الأسئلة الشائعة غير صالحة.' };
    }
  }

  if (data.shipping !== undefined && data.shipping !== null) {
    if (typeof data.shipping !== 'object' || Array.isArray(data.shipping)) {
      return { valid: false, error: 'إعدادات توصيل المنتج غير صالحة.' };
    }
    const mode = data.shipping.mode ?? 'store';
    if (!['store', 'free', 'custom'].includes(mode)) {
      return { valid: false, error: 'وضع توصيل المنتج غير صالح.' };
    }
    if (mode === 'custom') {
      const ch = Number(data.shipping.customHomePrice);
      const cd = Number(data.shipping.customDeskPrice);
      if (!Number.isFinite(ch) || ch < 0 || ch > 100000 || !Number.isFinite(cd) || cd < 0 || cd > 100000) {
        return { valid: false, error: 'أسعار التوصيل المخصصة للمنتج غير صالحة.' };
      }
    }
  }

  if (data.variants !== undefined && data.variants !== null) {
    const variantsCheck = validateProductVariants(data.variants, schema);
    if (!variantsCheck.valid) return variantsCheck;
  }

  if (data.reviewScreenshots !== undefined) {
    if (
      !Array.isArray(data.reviewScreenshots) ||
      data.reviewScreenshots.length > 20 ||
      data.reviewScreenshots.some(
        (item) =>
          !item ||
          typeof item !== 'object' ||
          typeof item.id !== 'string' ||
          !item.id.trim() ||
          item.id.length > 80 ||
          typeof item.src !== 'string' ||
          !isSafeUrl(item.src, { allowRelative: true, allowEmpty: false, allowLocalhostHttp: true }) ||
          item.consentConfirmed !== true ||
          typeof item.consentConfirmedAt !== 'string' ||
          !item.consentConfirmedAt.trim() ||
          (item.alt !== undefined && (typeof item.alt !== 'string' || item.alt.length > 200)),
      )
    ) {
      return { valid: false, error: 'قائمة لقطات آراء العملاء غير صالحة أو ينقصها تأكيد موافقة صاحب الرسالة.' };
    }
  }

  if (data.thankYou && typeof data.thankYou === 'object' && data.thankYou.upsell && typeof data.thankYou.upsell === 'object') {
    const upsell = data.thankYou.upsell;
    if (upsell.enabled) {
      const upPrice = Number(upsell.price);
      const upOld = Number(upsell.oldPrice);
      if ((upsell.price !== undefined && upsell.price !== '' && (!Number.isFinite(upPrice) || upPrice < 0)) ||
          (upsell.oldPrice !== undefined && upsell.oldPrice !== '' && (!Number.isFinite(upOld) || upOld < 0))) {
        return { valid: false, error: 'أسعار العرض الإضافي غير صالحة.' };
      }
    }
  }

  if (requireCloudMeta) {
    const templates = new Set(schema.templates);
    const themeColorRe = new RegExp(schema.themeColorPattern);
    if (
      !validateSlug(data.slug, schema) ||
      !templates.has(data.template_id) ||
      typeof data.theme_color !== 'string' ||
      !themeColorRe.test(data.theme_color) ||
      typeof data.sheet_tab !== 'string' ||
      !data.sheet_tab.trim() ||
      data.sheet_tab.trim().length > lim.maxSheetTabLength
    ) {
      return { valid: false, error: 'تحقق من رابط المنتج والقالب واللون واسم تبويب الطلبات.' };
    }
  }

  return { valid: true };
}

function applyLegacyDefaults(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  return {
    ...raw,
    maxQty: Number.isInteger(Number(raw.maxQty)) && Number(raw.maxQty) >= 1 ? Number(raw.maxQty) : 10,
    tracking: raw.tracking && typeof raw.tracking === 'object'
      ? { metaPixelId: '', tiktokPixelId: '', ...raw.tracking }
      : { metaPixelId: '', tiktokPixelId: '' },
    cities: Array.isArray(raw.cities) ? raw.cities : [],
    features: Array.isArray(raw.features) ? raw.features : [],
    faq: Array.isArray(raw.faq) ? raw.faq : [],
    images: Array.isArray(raw.images) ? raw.images : [],
    variants: raw.variants && typeof raw.variants === 'object' && !Array.isArray(raw.variants)
      ? {
          colorsEnabled: Boolean(raw.variants.colorsEnabled),
          colorLabel: typeof raw.variants.colorLabel === 'string' && raw.variants.colorLabel.trim() ? raw.variants.colorLabel.trim() : 'اللون',
          colors: Array.isArray(raw.variants.colors) ? raw.variants.colors : [],
          sizesEnabled: Boolean(raw.variants.sizesEnabled),
          sizeLabel: typeof raw.variants.sizeLabel === 'string' && raw.variants.sizeLabel.trim() ? raw.variants.sizeLabel.trim() : 'المقاس',
          sizes: Array.isArray(raw.variants.sizes) ? raw.variants.sizes : [],
        }
      : {
          colorsEnabled: false,
          colorLabel: 'اللون',
          colors: [],
          sizesEnabled: false,
          sizeLabel: 'المقاس',
          sizes: [],
        },
  };
}

module.exports = {
  applyLegacyDefaults,
  isSafeSocialLink,
  isSafeUrl,
  validateProductPayload,
  validateProductVariants,
  validateSlug,
};
