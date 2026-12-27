const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const sharp = require('sharp');

const {
  MAX_REVIEW_SCREENSHOT_BYTES,
  isAllowedReviewScreenshotName,
  sanitizeAndReencodeReviewImage,
} = require('../lib/image-security');
const { validateProductPayload } = require('../lib/product-validator');
const { createReviewScreenshotApiHandler } = require('../api/review-screenshot');
const { createApp } = require('../server');

function httpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(body));
    const reqHeaders = { Connection: 'close', ...headers };
    if (payload !== null && reqHeaders['Content-Length'] === undefined) {
      reqHeaders['Content-Length'] = payload.length;
    }
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function buildMultipart({ fields = {}, fileField = 'image', filename = 'chat.jpg', contentType = 'image/jpeg', fileBuffer }) {
  const boundary = '----TestReviewBoundary7MA4YWxkTrZu0gW';
  const parts = [];
  for (const [key, val] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`));
  }
  if (fileBuffer) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    ));
    parts.push(fileBuffer);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(parts),
  };
}

async function makeJpegWithExif() {
  return sharp({
    create: { width: 120, height: 180, channels: 3, background: { r: 22, g: 120, b: 95 } },
  })
    .jpeg({ quality: 90 })
    .withExif({
      IFD0: {
        Make: 'SecretPhoneModel',
        Artist: 'PrivateCustomerName',
        ImageDescription: 'GPS_PRIVATE_12345',
      },
    })
    .toBuffer();
}

function makeBaseProduct() {
  return {
    slug: 'serum-test',
    name: 'سيروم تجريبي',
    brand: 'StoreDz',
    price: 3900,
    oldPrice: 4500,
    currency: 'د.ج',
    images: [
      { src: '/images/product-front.jpg', alt: 'صورة أمامية' },
      { src: '/images/product-side.jpg', alt: 'صورة جانبية' },
    ],
    cities: ['الجزائر', 'قالمة'],
    testimonials: [],
    reviewScreenshots: [],
  };
}

test('sanitizeAndReencodeReviewImage accepts JPG/PNG/WebP, strips ALL EXIF metadata, and rejects spoofed or >5MB files', async () => {
  const jpegWithExif = await makeJpegWithExif();
  const beforeMeta = await sharp(jpegWithExif).metadata();
  assert.ok(beforeMeta.exif, 'Test fixture must contain EXIF before sanitization');
  assert.ok(jpegWithExif.includes(Buffer.from('SecretPhoneModel')), 'Raw fixture should contain EXIF Make string');

  const outJpg = await sanitizeAndReencodeReviewImage(jpegWithExif);
  assert.equal(outJpg.valid, true);
  assert.equal(outJpg.mime, 'image/webp');
  assert.equal(outJpg.ext, 'webp');

  const afterMeta = await sharp(outJpg.buffer).metadata();
  assert.equal(afterMeta.format, 'webp');
  assert.equal(afterMeta.exif, undefined, 'EXIF metadata MUST be stripped');
  assert.equal(afterMeta.xmp, undefined, 'XMP metadata MUST be stripped');
  assert.equal(afterMeta.iptc, undefined, 'IPTC metadata MUST be stripped');
  assert.equal(outJpg.buffer.includes(Buffer.from('SecretPhoneModel')), false);
  assert.equal(outJpg.buffer.includes(Buffer.from('PrivateCustomerName')), false);
  assert.equal(outJpg.buffer.includes(Buffer.from('GPS_PRIVATE_12345')), false);

  const pngBuf = await sharp({
    create: { width: 80, height: 80, channels: 4, background: { r: 200, g: 50, b: 80, alpha: 1 } },
  }).png().toBuffer();
  const outPng = await sanitizeAndReencodeReviewImage(pngBuf);
  assert.equal(outPng.valid, true);
  assert.equal(outPng.mime, 'image/webp');

  const webpBuf = await sharp({
    create: { width: 80, height: 80, channels: 3, background: { r: 30, g: 60, b: 90 } },
  }).webp().toBuffer();
  const outWebp = await sanitizeAndReencodeReviewImage(webpBuf);
  assert.equal(outWebp.valid, true);
  assert.equal(outWebp.mime, 'image/webp');

  const spoofed = await sanitizeAndReencodeReviewImage(Buffer.from('<html><script>alert(1)</script></html>'));
  assert.equal(spoofed.valid, false);

  const tooBig = await sanitizeAndReencodeReviewImage(Buffer.alloc(MAX_REVIEW_SCREENSHOT_BYTES + 64, 0xff));
  assert.equal(tooBig.valid, false);
});

test('validateProductPayload enforces consentConfirmed and safe URLs on reviewScreenshots', () => {
  const validProd = {
    ...makeBaseProduct(),
    reviewScreenshots: [
      {
        id: 'shot-1',
        src: '/images/review-00000000-0000-4000-8000-000000000001.webp',
        storagePath: 'review-00000000-0000-4000-8000-000000000001.webp',
        alt: 'رأي عميل',
        published: true,
        consentConfirmed: true,
        consentConfirmedAt: '2026-12-27T04:00:00.000Z',
        createdAt: '2026-12-27T04:00:00.000Z',
      },
    ],
  };
  assert.equal(validateProductPayload(validProd).valid, true);

  const noConsent = {
    ...makeBaseProduct(),
    reviewScreenshots: [{ ...validProd.reviewScreenshots[0], consentConfirmed: false }],
  };
  assert.equal(validateProductPayload(noConsent).valid, false);

  const badUrl = {
    ...makeBaseProduct(),
    reviewScreenshots: [{ ...validProd.reviewScreenshots[0], src: 'javascript:alert(1)' }],
  };
  assert.equal(validateProductPayload(badUrl).valid, false);
});

test('Express /api/review-screenshot enforces admin auth, CSRF, consent, EXIF stripping, publish toggle, and disk file deletion', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-shots-express-'));
  const configPath = path.join(dir, 'product.json');
  const imagesDir = path.join(dir, 'images');
  const authPath = path.join(dir, '.dashboard-auth.json');
  fs.mkdirSync(imagesDir, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(makeBaseProduct(), null, 2), 'utf8');

  const { app, getSetupCode } = createApp({
    configPath,
    imagesDir,
    authPath,
    useSupabase: false,
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  try {
    const jpegWithExif = await makeJpegWithExif();

    // 1) Unauthenticated -> 401 on POST, PATCH, DELETE
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      const r = await httpRequest(port, {
        method,
        reqPath: '/api/review-screenshot',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ id: 'any' }),
      });
      assert.equal(r.status, 401, `Expected 401 for unauthenticated ${method}`);
    }

    // Login as admin
    const setupRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/auth/setup',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ setupCode: getSetupCode(), username: 'admin', password: 'Password123!' }),
    });
    assert.equal(setupRes.status, 200);
    const cookie = setupRes.headers['set-cookie'][0].split(';')[0];

    // 2) Cross-origin / missing Origin -> 403 CSRF
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      const r = await httpRequest(port, {
        method,
        reqPath: '/api/review-screenshot',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://evil.example' },
        body: JSON.stringify({ id: 'any' }),
      });
      assert.equal(r.status, 403, `Expected 403 CSRF for ${method}`);
    }

    // 3) Upload without consent -> 400
    const noConsentForm = buildMultipart({
      fields: { consentConfirmed: 'false', published: 'true' },
      fileBuffer: jpegWithExif,
    });
    const rNoConsent = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/review-screenshot',
      headers: { 'Content-Type': noConsentForm.contentType, Cookie: cookie, Origin: origin },
      body: noConsentForm.body,
    });
    assert.equal(rNoConsent.status, 400);

    // 4) Upload with consent -> 201, random filename, EXIF stripped on disk
    const okForm = buildMultipart({
      fields: { consentConfirmed: 'true', published: 'true', alt: 'تقييم من واتساب' },
      fileBuffer: jpegWithExif,
    });
    const rUpload = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/review-screenshot',
      headers: { 'Content-Type': okForm.contentType, Cookie: cookie, Origin: origin },
      body: okForm.body,
    });
    assert.equal(rUpload.status, 201, rUpload.text);
    const item = rUpload.json.item;
    assert.ok(isAllowedReviewScreenshotName(item.storagePath), `Unexpected filename: ${item.storagePath}`);
    assert.equal(item.consentConfirmed, true);
    assert.ok(Date.parse(item.consentConfirmedAt) > 0);
    assert.equal(item.published, true);
    assert.equal(item.alt, 'تقييم من واتساب');

    const savedFilePath = path.join(imagesDir, item.storagePath);
    assert.equal(fs.existsSync(savedFilePath), true, 'Sanitized file must exist on disk');
    const savedBuf = fs.readFileSync(savedFilePath);
    const savedMeta = await sharp(savedBuf).metadata();
    assert.equal(savedMeta.format, 'webp');
    assert.equal(savedMeta.exif, undefined);
    assert.equal(savedBuf.includes(Buffer.from('SecretPhoneModel')), false);

    // 5) PATCH hide then publish
    const rHide = await httpRequest(port, {
      method: 'PATCH',
      reqPath: '/api/review-screenshot',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: origin },
      body: JSON.stringify({ id: item.id, published: false }),
    });
    assert.equal(rHide.status, 200);
    assert.equal(rHide.json.item.published, false);

    // 6) DELETE removes metadata AND deletes file from disk
    const rDel = await httpRequest(port, {
      method: 'DELETE',
      reqPath: '/api/review-screenshot',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: origin },
      body: JSON.stringify({ id: item.id }),
    });
    assert.equal(rDel.status, 200);
    assert.equal(rDel.json.reviewScreenshots.length, 0);
    assert.equal(fs.existsSync(savedFilePath), false, 'Deleted review screenshot MUST be removed from disk');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Vercel api/review-screenshot enforces auth, CSRF, consent, random WebP storage upload, and storage DELETE', async () => {
  let productRow = makeBaseProduct();
  const storageUploads = [];
  const storageDeletes = [];

  function makeMockRes() {
    const state = { statusCode: 200, headers: {}, body: null, ended: false };
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    const res = {
      setHeader(k, v) { state.headers[k] = v; },
      status(code) { state.statusCode = code; return res; },
      json(obj) { state.body = obj; state.ended = true; resolveDone(state); return res; },
      end(data) { state.body = data; state.ended = true; resolveDone(state); return res; },
    };
    return { res, done };
  }

  let authed = false;
  let originOk = true;

  const handler = createReviewScreenshotApiHandler({
    getAdminFn: async () => (authed ? { email: 'admin@test.dz' } : null),
    sameOriginFn: () => originOk,
    configFn: () => ({ url: 'https://mock.supabase.co' }),
    serviceHeadersFn: (extra = {}) => ({ apikey: 'mock', ...extra }),
    isReferencedFn: async () => false,
    restFn: async (_path, opts = {}) => {
      if (opts.method === 'PATCH' || opts.method === 'POST') {
        const parsed = JSON.parse(opts.body);
        productRow = parsed.data;
        return { ok: true, json: async () => ([]) };
      }
      return { ok: true, json: async () => ([{ data: structuredClone(productRow) }]) };
    },
    fetchFn: async (url, opts = {}) => {
      if (opts.method === 'POST') storageUploads.push({ url, body: opts.body, headers: opts.headers });
      if (opts.method === 'DELETE') storageDeletes.push({ url });
      return { ok: true };
    },
  });

  // 1) 401 when unauthenticated
  {
    const { res, done } = makeMockRes();
    await handler({ method: 'DELETE', query: {}, headers: {}, body: { id: 'x' } }, res);
    const out = await done;
    assert.equal(out.statusCode, 401);
  }

  // 2) 403 when CSRF origin check fails
  authed = true;
  originOk = false;
  {
    const { res, done } = makeMockRes();
    await handler({ method: 'PATCH', query: {}, headers: {}, body: { id: 'x' } }, res);
    const out = await done;
    assert.equal(out.statusCode, 403);
  }

  // 3) POST multipart with valid EXIF JPEG + consentConfirmed=true
  originOk = true;
  const jpegWithExif = await makeJpegWithExif();
  const mp = buildMultipart({
    fields: { consentConfirmed: 'true', published: 'false', alt: 'رسالة مسنجر' },
    fileBuffer: jpegWithExif,
  });
  const uploadReq = Readable.from([mp.body]);
  uploadReq.method = 'POST';
  uploadReq.query = { slug: 'serum-test' };
  uploadReq.headers = {
    'content-type': mp.contentType,
    'content-length': String(mp.body.length),
  };

  let createdItem;
  {
    const { res, done } = makeMockRes();
    handler(uploadReq, res);
    const out = await done;
    assert.equal(out.statusCode, 201);
    createdItem = out.body.item;
    assert.ok(isAllowedReviewScreenshotName(createdItem.storagePath));
    assert.equal(createdItem.published, false);
    assert.equal(createdItem.consentConfirmed, true);
    assert.equal(storageUploads.length, 1);
    const uploadedMeta = await sharp(storageUploads[0].body).metadata();
    assert.equal(uploadedMeta.format, 'webp');
    assert.equal(uploadedMeta.exif, undefined);
  }

  // 4) DELETE removes from productRow AND deletes from Supabase Storage
  {
    const { res, done } = makeMockRes();
    await handler({ method: 'DELETE', query: { slug: 'serum-test' }, headers: {}, body: { id: createdItem.id } }, res);
    const out = await done;
    assert.equal(out.statusCode, 200);
    assert.equal(productRow.reviewScreenshots.length, 0);
    assert.equal(storageDeletes.length, 1);
    assert.ok(storageDeletes[0].url.endsWith(`/storage/v1/object/product-images/${createdItem.storagePath}`));
  }
});

test('XSS safety & rating invariance: dashboard uses zero innerHTML and landing templates never alter star ratings from screenshots', () => {
  const dashHtml = fs.readFileSync(path.join(__dirname, '..', 'dashboard.html'), 'utf8');
  assert.equal(/\.innerHTML\s*=/.test(dashHtml), false, 'dashboard.html must NEVER use .innerHTML =');

  const landingRoot = path.resolve(__dirname, '..', '..', 'product-landing', 'src');
  if (fs.existsSync(landingRoot)) {
    const gallerySrc = fs.readFileSync(path.join(landingRoot, 'components', 'ReviewScreenshots.tsx'), 'utf8');
    assert.ok(gallerySrc.includes('loading="lazy"'), 'ReviewScreenshots must lazy-load images');
    assert.ok(gallerySrc.includes('published !== false'), 'ReviewScreenshots must only show published items');

    for (const tpl of ['StoredzTemplate.tsx', 'CosmeticsTemplate.tsx', 'ClassicTemplate.tsx', 'LuxuryTemplate.tsx', 'ModernTemplate.tsx', 'MedicalTemplate.tsx']) {
      const content = fs.readFileSync(path.join(landingRoot, 'components', 'templates', tpl), 'utf8');
      assert.ok(content.includes('ReviewScreenshots'), `${tpl} must render ReviewScreenshots`);
      assert.equal(/avgRating.*reviewScreenshots|reviewScreenshots.*avgRating/.test(content), false, `${tpl} must never compute ratings from reviewScreenshots`);
    }
  }
});
