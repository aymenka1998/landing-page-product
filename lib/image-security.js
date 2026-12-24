const path = require('path');
const { getSchema } = require('./schema-loader');

const MIME_TO_EXT = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
});

function detectImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) return 'image/png';
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) return 'image/webp';
  return null;
}

function validateImageBuffer(buffer, options = {}) {
  const schema = options.schema || getSchema();
  const maxBytes = options.maxBytes || schema.limits.maxImageBytes;
  const allowed = new Set(schema.allowedImageMimes);

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { valid: false, mime: null, ext: null, error: 'لم يتم اختيار صورة صالحة.' };
  }
  if (buffer.length > maxBytes) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    return { valid: false, mime: null, ext: null, error: `حجم الصورة أكبر من الحد المسموح (${mb}MB).` };
  }
  const mime = detectImageMime(buffer);
  if (!mime || !allowed.has(mime)) {
    return { valid: false, mime: null, ext: null, error: 'محتوى الملف ليس صورة JPG أو PNG أو WebP صالحة.' };
  }
  return { valid: true, mime, ext: MIME_TO_EXT[mime], error: null };
}

function isAllowedLocalImageName(filename, schema = getSchema()) {
  if (typeof filename !== 'string' || !filename) return false;
  if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) return false;
  const allowed = new Set([...schema.localImageSlots, ...(schema.legacyLocalImages || [])]);
  return allowed.has(filename);
}

function resolveContainedPath(baseDir, filename) {
  if (typeof filename !== 'string' || !filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
    return null;
  }
  const root = path.resolve(baseDir);
  const target = path.resolve(root, filename);
  if (!target.startsWith(`${root}${path.sep}`)) return null;
  return target;
}

module.exports = {
  MIME_TO_EXT,
  detectImageMime,
  isAllowedLocalImageName,
  resolveContainedPath,
  validateImageBuffer,
};
