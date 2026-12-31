const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const {
  HEALTH_TABLES,
  buildMigratedProductRecord,
  checkSupabaseHealth,
  parseSupabaseError,
} = require('../lib/supabase');
const { createShippingStore } = require('../lib/shipping-store');
const { createSecurityStore } = require('../lib/security-store');
const {
  assertSafePublicHttpUrl,
  downloadAndValidateImage,
  extractImageUrlsFromHtml,
  isPrivateIp,
  remapVariantImageIndicesOnDelete,
  remapVariantImageIndicesOnReorder,
} = require('../lib/image-pull');
const { buildStarterProduct } = require('../scripts/new-client');
const { createApp } = require('../server');

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

function httpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const buf = body !== undefined ? Buffer.from(String(body), 'utf8') : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: { Connection: 'close', ...headers, ...(buf ? { 'Content-Length': buf.length } : {}) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (buf) req.write(buf);
    req.end();
  });
}

test('Supabase helpers classify errors, unify migration metadata, and report health accurately', async () => {
  const authErr = parseSupabaseError({ status: 401 }, { code: 'PGRST301' });
  assert.equal(authErr.code, 'SUPABASE_AUTH_ERROR');
  assert.match(authErr.message, /SUPABASE_SECRET_KEY/);

  const missingErr = parseSupabaseError({ status: 404 }, { code: 'PGRST205' });
  assert.equal(missingErr.code, 'SUPABASE_MISSING_TABLE');
  assert.match(missingErr.message, /schema\.sql/);

  const migratedCustom = buildMigratedProductRecord({
    name: 'منتج',
    template_id: 'cosmetics',
    theme_color: '#db2777',
    sheet_tab: 'CosmeticsOrders',
  });
  assert.equal(migratedCustom.template_id, 'cosmetics');
  assert.equal(migratedCustom.theme_color, '#db2777');
  assert.equal(migratedCustom.sheet_tab, 'CosmeticsOrders');

  const migratedFallback = buildMigratedProductRecord({
    name: 'قديم',
    template_id: 'unknown-tpl',
    theme_color: 'red',
    sheet_tab: '   ',
  });
  assert.equal(migratedFallback.template_id, 'storedz');
  assert.equal(migratedFallback.theme_color, '#0f766e');
  assert.equal(migratedFallback.sheet_tab, 'Orders');

  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SECRET_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://demo-proj.supabase.co';
  process.env.SUPABASE_SECRET_KEY = 'dummy-test-service-key-value';
  try {
    const healthy = await checkSupabaseHealth({
      restFn: async () => ({ ok: true, status: 200, json: async () => [] }),
      storageFetchFn: async () => ({ ok: true, status: 200, json: async () => ({ id: 'product-images', public: true }) }),
    });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.missingTables.length, 0);
    assert.equal(healthy.host, 'demo-proj.supabase.co');
    assert.equal(Object.keys(healthy.tables).length, HEALTH_TABLES.length);
    assert.doesNotMatch(JSON.stringify(healthy), /dummy-test-service-key/);

    const degraded = await checkSupabaseHealth({
      restFn: async (url) => {
        if (url.startsWith('blocked_orders')) {
          return { ok: false, status: 404, json: async () => ({ code: 'PGRST205' }) };
        }
        return { ok: true, status: 200, json: async () => [] };
      },
      storageFetchFn: async () => ({ ok: false, status: 404, json: async () => ({ message: 'Not found' }) }),
    });
    assert.equal(degraded.ok, false);
    assert.deepEqual(degraded.missingTables, ['blocked_orders']);
    assert.equal(degraded.storageBucket.ok, false);
  } finally {
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SECRET_KEY;
    else process.env.SUPABASE_SECRET_KEY = prevKey;
  }
});

test('Shipping and security stores surface Supabase errors instead of silently returning defaults', async () => {
  const shippingStore = createShippingStore({
    useSupabase: true,
    supabaseRest: async () => ({ ok: false, status: 404, json: async () => ({ code: 'PGRST205' }) }),
  });
  await assert.rejects(() => shippingStore.loadSettings(), /shipping_settings/);

  const securityStore = createSecurityStore({
    useSupabase: true,
    supabaseRest: async () => ({ ok: false, status: 401, json: async () => ({ code: 'PGRST301' }) }),
  });
  await assert.rejects(() => securityStore.loadConfigAndSecrets(), /SUPABASE_SECRET_KEY/);
  await assert.rejects(() => securityStore.listBlacklist(), /SUPABASE_SECRET_KEY/);

  const securityPublicSyncFail = createSecurityStore({
    useSupabase: true,
    supabaseRest: async (endpoint) => {
      if (endpoint.startsWith('security_config?id=eq.1')) {
        return { ok: true, status: 200, json: async () => [] };
      }
      if (endpoint.startsWith('security_config?on_conflict=id')) {
        return { ok: true, status: 201, json: async () => null };
      }
      return { ok: false, status: 500, json: async () => ({ message: 'fail' }) };
    },
  });
  await assert.rejects(
    () => securityPublicSyncFail.saveConfigAndSecrets({ settings: { mode: 'monitor' } }),
    /security_public_config/,
  );
});

test('Image pull SSRF guard blocks private IPs, metadata endpoints, localhost, and DNS rebinding', async () => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('10.0.0.5'), true);
  assert.equal(isPrivateIp('172.16.4.2'), true);
  assert.equal(isPrivateIp('192.168.1.10'), true);
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateIp('93.184.216.34'), false);

  const blockedUrls = [
    'http://localhost/admin',
    'https://127.0.0.1/img.jpg',
    'http://169.254.169.254/latest/meta-data/',
    'https://192.168.1.1/pic.png',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@example.com/a.jpg',
    'https://printer.local/a.jpg',
  ];
  for (const bad of blockedUrls) {
    await assert.rejects(() => assertSafePublicHttpUrl(bad, { dnsLookup: PUBLIC_DNS }), `Expected SSRF block for ${bad}`);
  }

  // DNS rebinding to private IP must be blocked
  await assert.rejects(
    () => assertSafePublicHttpUrl('https://evil-rebind.example/img.jpg', {
      dnsLookup: async () => [{ address: '10.0.0.42', family: 4 }],
    }),
    /محظور/,
  );

  // Public domain resolving to public IP passes
  const safe = await assertSafePublicHttpUrl('https://shop.example.com/product', { dnsLookup: PUBLIC_DNS });
  assert.equal(safe.hostname, 'shop.example.com');
});

test('extractImageUrlsFromHtml prioritizes product images and filters trackers/SVGs/tiny icons', () => {
  const html = `<!doctype html><html><head>
    <title>ساعة فاخرة</title>
    <meta property="og:image" content="https://cdn.example.com/hero.jpg">
    <script type="application/ld+json">
      {"@type":"Product","name":"ساعة فاخرة","image":["https://cdn.example.com/hero.jpg","https://cdn.example.com/side.webp"]}
    </script>
  </head><body>
    <img src="/logo.svg" alt="logo">
    <img src="/favicon.ico" width="16" height="16">
    <img src="/pixel.gif" width="1" height="1">
    <img data-zoom-image="/gallery/zoom-1.jpg" src="/gallery/thumb-1.jpg" width="600" height="600" alt="صورة مكبرة">
    <img srcset="https://cdn.example.com/small.jpg 200w, https://cdn.example.com/large.jpg 1200w" alt="معرض">
  </body></html>`;

  const res = extractImageUrlsFromHtml(html, 'https://shop.example.com/p/watch');
  const urls = res.images.map((i) => i.url);
  assert.equal(res.pageTitle, 'ساعة فاخرة');
  assert.equal(urls[0], 'https://cdn.example.com/hero.jpg');
  assert.ok(urls.includes('https://cdn.example.com/side.webp'));
  assert.ok(urls.includes('https://shop.example.com/gallery/zoom-1.jpg'));
  assert.ok(urls.includes('https://cdn.example.com/large.jpg'));
  assert.ok(!urls.some((u) => u.includes('.svg') || u.includes('favicon') || u.includes('pixel.gif')));
});

test('downloadAndValidateImage accepts valid image and rejects disguised SVG/HTML', async () => {
  const pngBuf = await sharp({ create: { width: 40, height: 40, channels: 3, background: { r: 15, g: 118, b: 110 } } })
    .png()
    .toBuffer();

  const ok = await downloadAndValidateImage('https://cdn.example.com/good.png', {
    dnsLookup: PUBLIC_DNS,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png', 'content-length': String(pngBuf.length) }),
      arrayBuffer: async () => pngBuf.buffer.slice(pngBuf.byteOffset, pngBuf.byteOffset + pngBuf.byteLength),
    }),
  });
  assert.equal(ok.mime, 'image/png');
  assert.equal(ok.ext, 'png');

  const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  await assert.rejects(
    () => downloadAndValidateImage('https://cdn.example.com/evil.png', {
      dnsLookup: PUBLIC_DNS,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/png' }),
        arrayBuffer: async () => svgBuf.buffer.slice(svgBuf.byteOffset, svgBuf.byteOffset + svgBuf.byteLength),
      }),
    }),
    /HTML\/SVG|صورة صالحة/,
  );
});

test('Variant imageIndex remaps accurately on image deletion and reordering', () => {
  const variantsDel = {
    colorsEnabled: true,
    colors: [
      { name: 'أسود', hex: '#000000', imageIndex: 0 },
      { name: 'أحمر', hex: '#ff0000', imageIndex: 1 },
      { name: 'أزرق', hex: '#0000ff', imageIndex: 2 },
      { name: 'أخضر', hex: '#00ff00', imageIndex: 3 },
    ],
  };
  remapVariantImageIndicesOnDelete(variantsDel, 1, 3);
  assert.deepEqual(variantsDel.colors.map((c) => c.imageIndex), [0, null, 1, 2]);

  const variantsReord = {
    colorsEnabled: true,
    colors: [
      { name: 'أسود', hex: '#000000', imageIndex: 0 },
      { name: 'أزرق', hex: '#0000ff', imageIndex: 1 },
      { name: 'أخضر', hex: '#00ff00', imageIndex: 2 },
    ],
  };
  // New order: [2, 0, 1] -> old 2 becomes 0, old 0 becomes 1, old 1 becomes 2
  remapVariantImageIndicesOnReorder(variantsReord, [2, 0, 1]);
  assert.deepEqual(variantsReord.colors.map((c) => c.imageIndex), [1, 2, 0]);
});

test('End-to-end local server supports /api/auth/health, /api/image extract/import/reorder/delete with variant remapping', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'storedz-imgpull-'));
  const configPath = path.join(dir, 'product.json');
  const imagesDir = path.join(dir, 'images');
  const authPath = path.join(dir, '.dashboard-auth.json');
  fs.mkdirSync(imagesDir, { recursive: true });

  const redPng = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 220, g: 38, b: 38 } } }).png().toBuffer();
  const bluePng = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 37, g: 99, b: 235 } } }).png().toBuffer();
  fs.writeFileSync(path.join(imagesDir, 'product-front.jpg'), redPng);
  fs.writeFileSync(path.join(imagesDir, 'product-side.jpg'), bluePng);

  fs.writeFileSync(configPath, JSON.stringify({
    name: 'منتج اختبار',
    price: 3500,
    oldPrice: 4500,
    cities: ['قالمة'],
    images: [
      { src: '/images/product-front.jpg', title: 'رئيسية' },
      { src: '/images/product-side.jpg', title: 'جانبية' },
    ],
    variants: {
      colorsEnabled: true,
      colorLabel: 'اللون',
      colors: [
        { name: 'أحمر', hex: '#dc2626', imageIndex: 0, available: true },
        { name: 'أزرق', hex: '#2563eb', imageIndex: 1, available: true },
      ],
      sizesEnabled: false,
      sizeLabel: 'المقاس',
      sizes: [],
    },
  }));

  const pulledWebp = await sharp({ create: { width: 48, height: 48, channels: 3, background: { r: 15, g: 118, b: 110 } } }).webp().toBuffer();

  const { app, getSetupCode } = createApp({
    configPath,
    imagesDir,
    authPath,
    useSupabase: false,
    imagePullDns: PUBLIC_DNS,
    imagePullFetch: async (url) => {
      if (url === 'https://supplier.example.com/item') {
        const html = Buffer.from('<html><head><meta property="og:image" content="https://supplier.example.com/pic3.webp"></head></html>');
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          arrayBuffer: async () => html.buffer.slice(html.byteOffset, html.byteOffset + html.byteLength),
        };
      }
      if (url === 'https://supplier.example.com/pic3.webp') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'image/webp' }),
          arrayBuffer: async () => pulledWebp.buffer.slice(pulledWebp.byteOffset, pulledWebp.byteOffset + pulledWebp.byteLength),
        };
      }
      return { ok: false, status: 404, headers: new Headers() };
    },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  try {
    // Health endpoint requires auth
    const unauthHealth = await httpRequest(port, { reqPath: '/api/auth/health' });
    assert.equal(unauthHealth.status, 401);

    const setupRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/auth/setup',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ setupCode: getSetupCode(), username: 'admin', password: 'Password123!' }),
    });
    assert.equal(setupRes.status, 200);
    const cookie = setupRes.headers['set-cookie'][0].split(';')[0];

    const healthRes = await httpRequest(port, { reqPath: '/api/auth/health', headers: { Cookie: cookie } });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.mode, 'local');
    assert.equal(healthRes.json.localConfigExists, true);

    // SSRF blocked on extract
    const ssrfRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/image',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
      body: JSON.stringify({ action: 'extract', url: 'http://127.0.0.1/secret.jpg' }),
    });
    assert.equal(ssrfRes.status, 400);

    // Extract images from supplier HTML page
    const extractRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/image',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
      body: JSON.stringify({ action: 'extract', url: 'https://supplier.example.com/item' }),
    });
    assert.equal(extractRes.status, 200);
    assert.equal(extractRes.json.images.length, 1);
    assert.equal(extractRes.json.images[0].url, 'https://supplier.example.com/pic3.webp');

    // Import pulled image into slot 2
    const importRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/image',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
      body: JSON.stringify({ action: 'import', urls: ['https://supplier.example.com/pic3.webp'] }),
    });
    assert.equal(importRes.status, 200);
    assert.equal(importRes.json.importedCount, 1);
    assert.equal(importRes.json.images.length, 3);

    // Reorder images [2, 0, 1] and verify variant imageIndex remapped (0->1, 1->2)
    const reorderRes = await httpRequest(port, {
      method: 'PATCH',
      reqPath: '/api/image',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
      body: JSON.stringify({ order: [2, 0, 1] }),
    });
    assert.equal(reorderRes.status, 200);
    assert.equal(reorderRes.json.variants.colors[0].imageIndex, 1);
    assert.equal(reorderRes.json.variants.colors[1].imageIndex, 2);

    // Delete image index 1 (which 'أحمر' points to) -> 'أحمر' becomes null, 'أزرق' shifts 2->1
    const delRes = await httpRequest(port, {
      method: 'DELETE',
      reqPath: '/api/image',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
      body: JSON.stringify({ index: 1 }),
    });
    assert.equal(delRes.status, 200);
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(saved.images.length, 2);
    assert.equal(saved.variants.colors[0].imageIndex, null);
    assert.equal(saved.variants.colors[1].imageIndex, 1);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Electron desktop entry, dashboard UI image-pull/dropzone, and 69-wilaya starter pass static checks', () => {
  const root = path.join(__dirname, '..');
  const mainSrc = fs.readFileSync(path.join(root, 'electron', 'main.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(root, 'electron', 'preload.js'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const html = fs.readFileSync(path.join(root, 'dashboard.html'), 'utf8');

  assert.doesNotThrow(() => new Function(mainSrc));
  assert.doesNotThrow(() => new Function(preloadSrc));
  assert.match(mainSrc, /contextIsolation:\s*true/);
  assert.match(mainSrc, /nodeIntegration:\s*false/);
  assert.match(mainSrc, /sandbox:\s*true/);
  assert.equal(pkg.main, 'electron/main.js');
  assert.ok(Array.isArray(pkg.build?.files));
  assert.ok(!pkg.build.files.includes('.env'));
  assert.ok(!pkg.build.files.includes('.dashboard-auth.json'));

  // Dashboard UI checks
  assert.doesNotMatch(html, /\.innerHTML\s*=/);
  assert.match(html, /id="imageDropzone"/);
  assert.match(html, /id="imagePullUrl"/);
  assert.match(html, /id="imagePullExtractBtn"/);
  assert.match(html, /id="imagePullImportBtn"/);
  assert.match(html, /id="runHealthCheck"/);
  assert.match(html, /window\.addEventListener\('beforeunload'/);
  assert.match(html, /saveInFlight/);

  // 69 wilayas in starter product generator
  const starter = buildStarterProduct({
    storeName: 'متجر',
    whatsapp: '213555000000',
    email: '',
    productName: 'منتج',
    price: 3500,
    oldPrice: 4500,
    themeColor: '#0f766e',
    landingUrl: '',
  });
  assert.equal(starter.cities.length, 69);

  // Vercel Hobby 12-function limit strictly respected
  const apiFiles = fs.readdirSync(path.join(root, 'api')).filter((f) => f.endsWith('.js'));
  assert.ok(apiFiles.length <= 12, `Expected <= 12 Vercel API functions, found ${apiFiles.length}`);
});
