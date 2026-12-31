const dns = require('dns').promises;
const net = require('net');
const sharp = require('sharp');
const { getSchema } = require('./schema-loader');
const { validateImageBuffer } = require('./image-security');

const MAX_HTML_BYTES = 1_500_000; // 1.5 MB cap for HTML scraping
const MAX_REDIRECTS = 4;
const DEFAULT_FETCH_TIMEOUT_MS = 12_000;
const MAX_EXTRACTED_IMAGES = 24;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateIp(address) {
  const clean = String(address || '').trim().toLowerCase().split('%')[0];
  if (!clean) return true;
  const ver = net.isIP(clean);
  if (ver === 4) return isPrivateIpv4(clean);
  if (ver === 6) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('::ffff:')) {
      const mapped = clean.slice(7);
      if (net.isIP(mapped) === 4) return isPrivateIpv4(mapped);
    }
    if (/^(fc|fd|fe8|fe9|fea|feb|ff)/i.test(clean)) return true;
    return false;
  }
  return true;
}

async function assertSafePublicHttpUrl(rawUrl, { dnsLookup = dns.lookup } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw Object.assign(new Error('أدخل رابطاً صالحاً يبدأ بـ https://'), { status: 400 });
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 2048 || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw Object.assign(new Error('الرابط غير صالح أو طويل جداً.'), { status: 400 });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(new Error('صيغة الرابط غير صحيحة. مثال: https://example.com/product'), { status: 400 });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw Object.assign(new Error('يُسمح فقط بروابط http:// أو https:// العامة.'), { status: 400 });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('لا يُسمح ببيانات دخول داخل الرابط.'), { status: 400 });
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    throw Object.assign(new Error('لا يُسمح بالوصول إلى عناوين محلية أو داخلية.'), { status: 400 });
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw Object.assign(new Error('لا يُسمح بالوصول إلى عناوين IP خاصة أو محلية.'), { status: 400 });
    }
    return parsed;
  }
  let records;
  try {
    records = await dnsLookup(host, { all: true });
  } catch {
    throw Object.assign(new Error('تعذر حل اسم النطاق (DNS). تحقق من صحة الرابط.'), { status: 400 });
  }
  const list = Array.isArray(records) ? records : (records ? [records] : []);
  if (!list.length) {
    throw Object.assign(new Error('لم يتم العثور على عنوان للنطاق المحدد.'), { status: 400 });
  }
  for (const rec of list) {
    if (isPrivateIp(rec?.address)) {
      throw Object.assign(new Error('النطاق يشير إلى عنوان شبكة خاص محظور لأسباب أمنية.'), { status: 400 });
    }
  }
  return parsed;
}

async function readBoundedBuffer(response, maxBytes) {
  const contentLen = Number(response.headers?.get?.('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw Object.assign(new Error(`حجم المحتوى يتجاوز الحد المسموح (${Math.round(maxBytes / (1024 * 1024))}MB).`), { status: 400 });
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw Object.assign(new Error(`حجم المحتوى يتجاوز الحد المسموح (${Math.round(maxBytes / (1024 * 1024))}MB).`), { status: 400 });
    }
    return Buffer.from(ab);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      total += buf.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw Object.assign(new Error(`حجم المحتوى يتجاوز الحد المسموح (${Math.round(maxBytes / (1024 * 1024))}MB).`), { status: 400 });
      }
      chunks.push(buf);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks);
}

async function safeFetchPublic(rawUrl, {
  maxBytes = MAX_HTML_BYTES,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  maxRedirects = MAX_REDIRECTS,
  headers = {},
  fetchImpl = fetch,
  dnsLookup = dns.lookup,
} = {}) {
  let currentUrl = (await assertSafePublicHttpUrl(rawUrl, { dnsLookup })).href;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    let res;
    try {
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': USER_AGENT,
          'Accept-Language': 'ar,fr;q=0.9,en;q=0.8',
          ...headers,
        },
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw Object.assign(new Error('انتهت مهلة الاتصال بالرابط. حاول مجدداً أو استخدم رابط صورة مباشر.'), { status: 504 });
      }
      throw Object.assign(new Error('تعذر الاتصال بالموقع المطلوب لجلب الصور.'), { status: 502 });
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location');
      if (!loc) break;
      const nextUrl = new URL(loc, currentUrl).href;
      currentUrl = (await assertSafePublicHttpUrl(nextUrl, { dnsLookup })).href;
      continue;
    }

    if (!res.ok) {
      throw Object.assign(new Error(`رفض الموقع جلب المحتوى (HTTP ${res.status}). جرّب نسخ رابط الصورة مباشرة.`), { status: 502 });
    }
    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    const buffer = await readBoundedBuffer(res, maxBytes);
    return { finalUrl: currentUrl, contentType, buffer };
  }
  throw Object.assign(new Error('عدد التحويلات (Redirects) في الرابط أكبر من المسموح.'), { status: 400 });
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function parseAttributes(tagText) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(tagText)) !== null) {
    attrs[m[1].toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function pickBestFromSrcset(srcset) {
  const entries = String(srcset || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const pieces = part.split(/\s+/);
      const url = pieces[0] || '';
      const descriptor = pieces[1] || '';
      let score = 1;
      const wMatch = descriptor.match(/^(\d+)w$/i);
      const xMatch = descriptor.match(/^(\d+(?:\.\d+)?)x$/i);
      if (wMatch) score = Number(wMatch[1]);
      else if (xMatch) score = Number(xMatch[1]) * 1000;
      return { url, score };
    })
    .filter((item) => item.url);
  if (!entries.length) return '';
  entries.sort((a, b) => b.score - a.score);
  return entries[0].url;
}

function isLikelyProductImageUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  const lower = urlStr.toLowerCase();
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) return false;
  if (/\.(svg|ico|cur|css|js|woff2?|ttf|eot|mp4|webm|pdf)(\?|#|$)/i.test(lower)) return false;
  if (/(favicon|sprite|spacer|blank\.gif|1x1|pixel\.gif|doubleclick|facebook\.com\/tr|google-analytics|gravatar|emoji|badge-icon|payment-icon)/i.test(lower)) {
    return false;
  }
  return true;
}

function extractImageUrlsFromHtml(html, baseUrl) {
  const candidates = [];
  const seen = new Set();

  const addCandidate = (raw, alt = '', priority = 50) => {
    if (!raw || typeof raw !== 'string') return;
    const cleaned = decodeHtmlEntities(raw).trim();
    if (!cleaned || cleaned.startsWith('data:') || cleaned.startsWith('blob:') || cleaned.startsWith('javascript:')) return;
    let resolved;
    try {
      resolved = new URL(cleaned, baseUrl).href;
    } catch {
      return;
    }
    if (!isLikelyProductImageUrl(resolved)) return;
    const dedupeKey = resolved.split('#')[0];
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    candidates.push({ url: resolved, alt: String(alt || '').trim().slice(0, 120), priority });
  };

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim().slice(0, 140) : '';

  // 1) OpenGraph & Twitter Card meta images (highest priority)
  const metaRe = /<meta\b[^>]*>/gi;
  let m;
  while ((m = metaRe.exec(html)) !== null) {
    const attrs = parseAttributes(m[0]);
    const prop = (attrs.property || attrs.name || '').toLowerCase();
    if (prop === 'og:image' || prop === 'og:image:secure_url' || prop === 'twitter:image' || prop === 'twitter:image:src') {
      addCandidate(attrs.content, pageTitle, 100);
    }
  }

  // 2) JSON-LD product schema images
  const ldRe = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  while ((m = ldRe.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const walkLd = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach(walkLd);
          return;
        }
        if (node.image) {
          const imgs = Array.isArray(node.image) ? node.image : [node.image];
          for (const item of imgs) {
            if (typeof item === 'string') addCandidate(item, node.name || pageTitle, 95);
            else if (item && typeof item === 'object' && typeof item.url === 'string') {
              addCandidate(item.url, item.caption || node.name || pageTitle, 95);
            }
          }
        }
        if (node['@graph']) walkLd(node['@graph']);
      };
      walkLd(parsed);
    } catch {}
  }

  // 3) <img> tags (prefer high-res lazy attributes and srcset)
  const imgRe = /<img\b[^>]*>/gi;
  while ((m = imgRe.exec(html)) !== null) {
    const attrs = parseAttributes(m[0]);
    const w = Number(attrs.width || 0);
    const h = Number(attrs.height || 0);
    if ((w > 0 && w < 80) || (h > 0 && h < 80)) continue;
    const alt = attrs.alt || attrs.title || '';
    const bestLazy =
      attrs['data-zoom-image'] ||
      attrs['data-large_image'] ||
      attrs['data-large-image'] ||
      attrs['data-original'] ||
      attrs['data-full-src'] ||
      attrs['data-src'] ||
      attrs['data-lazy-src'] ||
      attrs['data-lazy'] ||
      '';
    const bestSrcset = pickBestFromSrcset(attrs['data-srcset'] || attrs.srcset || '');
    const primary = bestLazy || bestSrcset || attrs.src || '';
    if (primary) {
      const boost = (w >= 400 || h >= 400 || bestLazy) ? 80 : 60;
      addCandidate(primary, alt, boost);
    }
  }

  // 4) Preloaded images
  const linkRe = /<link\b[^>]*>/gi;
  while ((m = linkRe.exec(html)) !== null) {
    const attrs = parseAttributes(m[0]);
    if ((attrs.rel || '').toLowerCase() === 'preload' && (attrs.as || '').toLowerCase() === 'image') {
      addCandidate(attrs.href, pageTitle, 70);
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);
  return {
    pageTitle,
    images: candidates.slice(0, MAX_EXTRACTED_IMAGES),
  };
}

async function extractImagesFromUrl(rawUrl, options = {}) {
  const schema = options.schema || getSchema();
  const { finalUrl, contentType, buffer } = await safeFetchPublic(rawUrl, {
    maxBytes: Math.max(MAX_HTML_BYTES, schema.limits.maxImageBytes),
    headers: { Accept: 'text/html,application/xhtml+xml,image/webp,image/png,image/jpeg,*/*;q=0.8' },
    fetchImpl: options.fetchImpl,
    dnsLookup: options.dnsLookup,
    timeoutMs: options.timeoutMs,
  });

  // Direct image URL check
  const directCheck = validateImageBuffer(buffer, { schema });
  if (directCheck.valid || contentType.startsWith('image/')) {
    if (contentType.includes('svg')) {
      throw Object.assign(new Error('صور SVG غير مدعومة لأسباب أمنية. اختر صور JPG أو PNG أو WebP.'), { status: 400 });
    }
    return {
      sourceUrl: finalUrl,
      pageTitle: '',
      direct: true,
      images: [{ url: finalUrl, alt: '', priority: 100, direct: true }],
    };
  }

  const html = buffer.subarray(0, MAX_HTML_BYTES).toString('utf8');
  const extracted = extractImageUrlsFromHtml(html, finalUrl);
  return {
    sourceUrl: finalUrl,
    pageTitle: extracted.pageTitle,
    direct: false,
    images: extracted.images,
  };
}

async function downloadAndValidateImage(imageUrl, options = {}) {
  const schema = options.schema || getSchema();
  const maxBytes = options.maxBytes || schema.limits.maxImageBytes;
  // Allow downloading up to 8MB raw if we can re-encode/resize cleanly down to <= 4MB
  const fetchCap = Math.max(maxBytes * 2, 8 * 1024 * 1024);

  const { finalUrl, contentType, buffer } = await safeFetchPublic(imageUrl, {
    maxBytes: fetchCap,
    headers: { Accept: 'image/webp,image/png,image/jpeg,image/*;q=0.8' },
    fetchImpl: options.fetchImpl,
    dnsLookup: options.dnsLookup,
    timeoutMs: options.timeoutMs || 15_000,
  });

  if (contentType.includes('svg') || contentType.includes('text/html')) {
    throw Object.assign(new Error('الرابط لا يشير إلى صورة صالحة (JPG / PNG / WebP).'), { status: 400 });
  }

  const directCheck = validateImageBuffer(buffer, { schema, maxBytes });
  if (directCheck.valid) {
    return {
      url: finalUrl,
      buffer,
      mime: directCheck.mime,
      ext: directCheck.ext,
    };
  }

  // Fallback: safely transcode raster images (e.g., AVIF or large JPEG > 4MB) into optimized WebP <= maxBytes.
  // Reject SVG / XML text buffers explicitly before passing to sharp.
  const headText = buffer.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
  if (headText.startsWith('<svg') || headText.startsWith('<?xml') || headText.startsWith('<!doctype') || headText.startsWith('<html')) {
    throw Object.assign(new Error('الرابط لا يحتوي على صورة صالحة (تم رفض محتوى HTML/SVG).'), { status: 400 });
  }

  try {
    const converted = await sharp(buffer, { limitInputPixels: 25_000_000, failOn: 'error' })
      .rotate()
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 86 })
      .toBuffer();
    const recheck = validateImageBuffer(converted, { schema, maxBytes });
    if (!recheck.valid) {
      throw Object.assign(new Error(recheck.error || 'تعذر تحويل الصورة ضمن الحجم المسموح (4MB).'), { status: 400 });
    }
    return {
      url: finalUrl,
      buffer: converted,
      mime: recheck.mime,
      ext: recheck.ext,
    };
  } catch (err) {
    if (err.status) throw err;
    throw Object.assign(new Error('تعذر قراءة الصورة من الرابط. تأكد أنه رابط صورة JPG أو PNG أو WebP صالح.'), { status: 400 });
  }
}

function remapVariantImageIndicesOnDelete(variants, deletedIndex, newImagesLength) {
  if (!variants || typeof variants !== 'object' || !Array.isArray(variants.colors)) return variants;
  for (const color of variants.colors) {
    if (!color || typeof color !== 'object') continue;
    const idx = color.imageIndex;
    if (!Number.isInteger(idx)) continue;
    if (idx === deletedIndex) {
      color.imageIndex = null;
    } else if (idx > deletedIndex) {
      const next = idx - 1;
      color.imageIndex = next >= 0 && next < newImagesLength ? next : null;
    } else if (idx >= newImagesLength) {
      color.imageIndex = null;
    }
  }
  return variants;
}

function remapVariantImageIndicesOnReorder(variants, order) {
  if (!variants || typeof variants !== 'object' || !Array.isArray(variants.colors) || !Array.isArray(order)) {
    return variants;
  }
  const oldToNew = new Map();
  for (let newIdx = 0; newIdx < order.length; newIdx++) {
    oldToNew.set(order[newIdx], newIdx);
  }
  for (const color of variants.colors) {
    if (!color || typeof color !== 'object') continue;
    const idx = color.imageIndex;
    if (!Number.isInteger(idx)) continue;
    color.imageIndex = oldToNew.has(idx) ? oldToNew.get(idx) : null;
  }
  return variants;
}

module.exports = {
  MAX_EXTRACTED_IMAGES,
  assertSafePublicHttpUrl,
  downloadAndValidateImage,
  extractImageUrlsFromHtml,
  extractImagesFromUrl,
  isPrivateIp,
  isPrivateIpv4,
  remapVariantImageIndicesOnDelete,
  remapVariantImageIndicesOnReorder,
  safeFetchPublic,
};
