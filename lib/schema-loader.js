const fs = require('fs');
const path = require('path');

const DEFAULT_SCHEMA_PATH = path.join(__dirname, '..', 'config', 'product-schema.json');

const FALLBACK_SCHEMA = Object.freeze({
  version: '1.1.0',
  templates: Object.freeze(['storedz', 'classic', 'luxury', 'modern', 'medical', 'cosmetics']),
  reservedSlugs: Object.freeze(['api', 'privacy', 'thank-you']),
  slugPattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$',
  themeColorPattern: '^#[0-9A-Fa-f]{6}$',
  limits: Object.freeze({
    minImages: 2,
    maxImages: 6,
    maxImageBytes: 4 * 1024 * 1024,
    minQty: 1,
    maxQty: 100,
    maxNameLength: 200,
    maxShortTextLength: 300,
    maxTextLength: 4000,
    maxSheetTabLength: 100,
    maxCities: 200,
    maxFeatures: 20,
    maxFaq: 30,
    minPasswordLength: 8,
    maxPasswordLength: 256,
  }),
  allowedImageMimes: Object.freeze(['image/jpeg', 'image/png', 'image/webp']),
  localImageSlots: Object.freeze([
    'product-front.jpg',
    'product-side.jpg',
    'product-back.jpg',
    'product-wrist.jpg',
    'product-detail.jpg',
    'product-extra.jpg',
  ]),
  legacyLocalImages: Object.freeze(['product-hero.jpg']),
  orderStatuses: Object.freeze(['جديد', 'قيد التأكيد', 'مؤكد', 'قيد التوصيل', 'مكتمل', 'ملغي']),
  rateLimit: Object.freeze({
    maxAttempts: 5,
    windowMs: 15 * 60 * 1000,
    maxEntries: 2000,
  }),
});

let cachedDefault = null;

function isNonEmptyStringArray(arr) {
  return Array.isArray(arr) && arr.length > 0 && arr.every((v) => typeof v === 'string' && v.trim().length > 0);
}

function isPositiveInt(n) {
  return Number.isInteger(n) && n > 0;
}

function isValidRegex(pattern) {
  if (typeof pattern !== 'string' || !pattern) return false;
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

function validateSchemaObject(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'Schema root must be an object.';
  if (!isNonEmptyStringArray(raw.templates)) return 'Schema templates must be a non-empty string array.';
  if (!isNonEmptyStringArray(raw.reservedSlugs)) return 'Schema reservedSlugs must be a non-empty string array.';
  if (!isValidRegex(raw.slugPattern)) return 'Schema slugPattern is invalid.';
  if (!isValidRegex(raw.themeColorPattern)) return 'Schema themeColorPattern is invalid.';
  if (!isNonEmptyStringArray(raw.allowedImageMimes)) return 'Schema allowedImageMimes must be a non-empty string array.';
  if (!isNonEmptyStringArray(raw.localImageSlots)) return 'Schema localImageSlots must be a non-empty string array.';
  if (!isNonEmptyStringArray(raw.orderStatuses)) return 'Schema orderStatuses must be a non-empty string array.';

  const lim = raw.limits;
  if (!lim || typeof lim !== 'object' || Array.isArray(lim)) return 'Schema limits must be an object.';
  const requiredPositive = [
    'minImages', 'maxImages', 'maxImageBytes', 'minQty', 'maxQty',
    'maxNameLength', 'maxShortTextLength', 'maxTextLength', 'maxSheetTabLength',
    'maxCities', 'maxFeatures', 'maxFaq', 'minPasswordLength', 'maxPasswordLength',
  ];
  for (const key of requiredPositive) {
    if (!isPositiveInt(lim[key])) return `Schema limits.${key} must be a positive integer.`;
  }
  if (lim.minImages > lim.maxImages) return 'Schema limits.minImages cannot exceed maxImages.';
  if (lim.minQty > lim.maxQty) return 'Schema limits.minQty cannot exceed maxQty.';
  if (lim.minPasswordLength > lim.maxPasswordLength) return 'Schema password bounds are invalid.';

  const rl = raw.rateLimit;
  if (!rl || typeof rl !== 'object' || !isPositiveInt(rl.maxAttempts) || !isPositiveInt(rl.windowMs) || !isPositiveInt(rl.maxEntries)) {
    return 'Schema rateLimit must specify positive integers for maxAttempts, windowMs, and maxEntries.';
  }
  return null;
}

function loadSchema(schemaPath = DEFAULT_SCHEMA_PATH, { logger = console } = {}) {
  const isDefault = schemaPath === DEFAULT_SCHEMA_PATH;
  if (isDefault && cachedDefault) return cachedDefault;

  try {
    const text = fs.readFileSync(schemaPath, 'utf8');
    const parsed = JSON.parse(text);
    const error = validateSchemaObject(parsed);
    if (error) {
      logger.warn(`[schema-loader] Invalid schema (${error}). Using built-in fallback.`);
      return { schema: FALLBACK_SCHEMA, fallback: true, reason: error };
    }
    const normalized = {
      ...FALLBACK_SCHEMA,
      ...parsed,
      limits: { ...FALLBACK_SCHEMA.limits, ...parsed.limits },
      rateLimit: { ...FALLBACK_SCHEMA.rateLimit, ...parsed.rateLimit },
      legacyLocalImages: Array.isArray(parsed.legacyLocalImages)
        ? parsed.legacyLocalImages.filter((x) => typeof x === 'string' && x.trim())
        : FALLBACK_SCHEMA.legacyLocalImages,
    };
    const result = { schema: normalized, fallback: false, reason: null };
    if (isDefault) cachedDefault = result;
    return result;
  } catch (err) {
    const reason = err && err.code === 'ENOENT' ? 'Schema file missing.' : 'Schema file unreadable or malformed JSON.';
    logger.warn(`[schema-loader] ${reason} Using built-in fallback.`);
    return { schema: FALLBACK_SCHEMA, fallback: true, reason };
  }
}

function getSchema() {
  return loadSchema().schema;
}

function clearSchemaCache() {
  cachedDefault = null;
}

module.exports = {
  DEFAULT_SCHEMA_PATH,
  FALLBACK_SCHEMA,
  clearSchemaCache,
  getSchema,
  loadSchema,
  validateSchemaObject,
};
