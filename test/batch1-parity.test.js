const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadSchema, FALLBACK_SCHEMA, clearSchemaCache } = require('../lib/schema-loader');
const { validateProductPayload, validateSlug, isSafeUrl, isSafeSocialLink, applyLegacyDefaults } = require('../lib/product-validator');
const {
  buildOrderIndex,
  filterOrderIndex,
  exportOrdersToCsv,
  orderStatus,
  cleanWaPhone,
  sanitizeTelHref,
} = require('../lib/orders-engine');
const { createRateLimiter } = require('../lib/rate-limiter');
const { getReferencedStoragePaths, isReferencedByAnyProduct } = require('../lib/product-images');

// Legacy reference filter from dashboard.html prior to indexing refactor
function legacyFilterOrders(orders, query, status) {
  const q = String(query || '').trim().toLowerCase();
  return orders.filter((o) => {
    const haystack = JSON.stringify(o).toLowerCase();
    return (!q || haystack.includes(q)) && (!status || orderStatus(o) === status);
  });
}

test('schema-loader loads valid config and falls back safely on missing/corrupt JSON', () => {
  clearSchemaCache();
  const loaded = loadSchema();
  assert.equal(loaded.fallback, false);
  assert.equal(loaded.schema.limits.maxImageBytes, 4 * 1024 * 1024);

  const warnings = [];
  const silentLogger = { warn: (msg) => warnings.push(msg) };

  const missing = loadSchema(path.join(os.tmpdir(), `nonexistent-${Date.now()}.json`), { logger: silentLogger });
  assert.equal(missing.fallback, true);
  assert.equal(missing.schema.limits.maxImages, FALLBACK_SCHEMA.limits.maxImages);
  assert.equal(warnings.length, 1);

  const corruptFile = path.join(os.tmpdir(), `corrupt-schema-${Date.now()}.json`);
  fs.writeFileSync(corruptFile, '{bad json', 'utf8');
  try {
    const corrupt = loadSchema(corruptFile, { logger: silentLogger });
    assert.equal(corrupt.fallback, true);
    assert.equal(warnings.length, 2);
  } finally {
    fs.unlinkSync(corruptFile);
  }
});

test('product-validator preserves backward compatibility with legacy product payloads', () => {
  const legacyPayload = {
    name: 'ساعة ذكية كلاسيكية',
    price: 3500,
    oldPrice: 4500,
    images: [
      { src: '/images/product-hero.jpg', title: 'الرئيسية' },
      { src: '/images/product-side.jpg', title: 'جانبية' },
    ],
    unknownLegacyField: 'keep-me',
  };
  assert.deepEqual(validateProductPayload(legacyPayload), { valid: true });

  const normalized = applyLegacyDefaults(legacyPayload);
  assert.equal(normalized.unknownLegacyField, 'keep-me');
  assert.equal(normalized.maxQty, 10);
  assert.deepEqual(normalized.tracking, { metaPixelId: '', tiktokPixelId: '' });
});

test('product-validator blocks XSS URLs, path traversal image srcs, and invalid fields', () => {
  const base = {
    name: 'منتج تجريبي',
    price: 2500,
    oldPrice: 3000,
    maxQty: 10,
    cities: ['الجزائر', 'وهران'],
    images: [
      { src: '/images/product-front.jpg', title: '1' },
      { src: '/images/product-side.jpg', title: '2' },
    ],
  };

  assert.equal(validateProductPayload(base).valid, true);
  assert.equal(validateProductPayload({ ...base, landingUrl: 'javascript:alert(1)' }).valid, false);
  assert.equal(validateProductPayload({ ...base, landingUrl: 'https://my-store.vercel.app' }).valid, true);
  assert.equal(validateProductPayload({ ...base, footer: { socialLinks: { instagram: 'javascript:evil()' } } }).valid, false);
  assert.equal(validateProductPayload({ ...base, footer: { socialLinks: { instagram: '@my_store.dz' } } }).valid, true);
  assert.equal(validateProductPayload({ ...base, images: [{ src: '/images/../../etc/passwd' }, { src: '/images/product-side.jpg' }] }).valid, false);
  assert.equal(validateProductPayload({ ...base, images: [{ src: 'data:text/html,<script>alert(1)</script>' }, { src: '/images/product-side.jpg' }] }).valid, false);
  assert.equal(validateProductPayload({ ...base, maxQty: 0 }).valid, false);
  assert.equal(validateProductPayload({ ...base, maxQty: 101 }).valid, false);

  assert.equal(validateSlug('smart-watch-2'), true);
  assert.equal(validateSlug('api'), false);
  assert.equal(validateSlug('../etc'), false);
  assert.equal(isSafeUrl('https://example.com'), true);
  assert.equal(isSafeUrl('http://evil.com'), false);
  assert.equal(isSafeUrl('http://localhost:3000', { allowLocalhostHttp: true }), true);
  assert.equal(isSafeSocialLink('https://instagram.com/shop'), true);
  assert.equal(isSafeSocialLink('vbscript:msgbox(1)'), false);

  // Verify all 6 registered templates (including cosmetics) pass cloud metadata validation
  for (const templateId of ['storedz', 'classic', 'luxury', 'modern', 'medical', 'cosmetics']) {
    const cloudPayload = {
      ...base,
      slug: `sample-${templateId}`,
      template_id: templateId,
      theme_color: '#6E8F78',
      sheet_tab: 'Orders',
    };
    assert.equal(validateProductPayload(cloudPayload, { requireCloudMeta: true }).valid, true, `Expected ${templateId} to be valid`);
  }
  assert.equal(
    validateProductPayload(
      { ...base, slug: 'bad-tpl', template_id: 'unknown-template', theme_color: '#6E8F78', sheet_tab: 'Orders' },
      { requireCloudMeta: true },
    ).valid,
    false,
  );
});

test('orders-engine indexed filtering has golden parity with legacy filter across edge cases', () => {
  const sampleOrders = [
    { rowNumber: 2, orderId: 'ORD-001', customerName: 'أحمد بن علي', phone: '0555123456', product: 'ساعة ذكية', city: 'الجزائر', status: 'جديد', total: 3500 },
    { rowNumber: 3, orderId: 'ORD-002', customerName: 'فاطمة الزهراء', phone: '0661987654', product: 'سماعة رياضية', city: 'وهران', status: 'مؤكد', total: 4200 },
    { rowNumber: 4, orderId: 'ORD-003', 'الاسم': 'كريم', 'الهاتف': '0770112233', 'المدينة': 'قسنطينة' }, // missing status -> defaults to جديد
    { rowNumber: 5, orderId: 'ORD-004', customerName: 'Yacine Test', phone: '+213550000111', city: 'Setif', status: 'ملغي', notes: { note: 'عميل طلب الإلغاء' } },
  ];

  const index = buildOrderIndex(sampleOrders);
  assert.equal(index.total, 4);
  assert.equal(index.statusCounts.get('جديد'), 2);
  assert.equal(index.statusCounts.get('مؤكد'), 1);
  assert.equal(index.statusCounts.get('ملغي'), 1);

  const testCases = [
    { query: '', status: '' },
    { query: 'الجزائر', status: '' },
    { query: '0661', status: 'مؤكد' },
    { query: 'yacine', status: '' },
    { query: 'كريم', status: 'جديد' },
    { query: 'الإلغاء', status: 'ملغي' },
    { query: 'غير-موجود', status: '' },
  ];

  for (const tc of testCases) {
    const expected = legacyFilterOrders(sampleOrders, tc.query, tc.status);
    const actual = filterOrderIndex(index, tc);
    assert.deepEqual(actual, expected, `Mismatch for query=${tc.query}, status=${tc.status}`);
  }

  // Empty input edge case
  const emptyIndex = buildOrderIndex([]);
  assert.deepEqual(filterOrderIndex(emptyIndex, { query: 'test', status: 'جديد' }), []);
});

test('orders-engine CSV export includes UTF-8 BOM, Arabic values, and formula injection escaping', () => {
  const csv = exportOrdersToCsv([
    {
      timestamp: '2026-05-01T10:00:00.000Z',
      orderId: 'ORD-9',
      customerName: '=CMD|"/C calc"!A0',
      phone: '+213555000111',
      product: 'منتج "خاص"',
      quantity: 2,
      city: 'الجزائر',
      address: 'حي النصر',
      total: 7000,
      status: 'جديد',
    },
  ]);

  assert.equal(csv.startsWith('\uFEFF'), true);
  assert.match(csv, /"'=CMD\|""\/C calc""!A0"/);
  assert.match(csv, /"'\+213555000111"/);
  assert.match(csv, /"منتج ""خاص"""/);
  assert.match(csv, /"الجزائر"/);

  assert.equal(cleanWaPhone('0555 12 34 56'), '213555123456');
  assert.equal(sanitizeTelHref('+213 555-123-456;ext=1'), '+2135551234561');
  assert.equal(sanitizeTelHref('javascript:alert(1)'), '1');
});

test('rate-limiter enforces window lockout and caps memory growth at maxEntries', () => {
  const rl = createRateLimiter({ maxAttempts: 3, windowMs: 10_000, maxEntries: 5 });
  const t0 = 1_000_000;

  assert.equal(rl.check('1.1.1.1', t0).blocked, false);
  rl.recordFailure('1.1.1.1', t0 + 1);
  rl.recordFailure('1.1.1.1', t0 + 2);
  assert.equal(rl.check('1.1.1.1', t0 + 3).blocked, false);
  rl.recordFailure('1.1.1.1', t0 + 4);
  assert.equal(rl.check('1.1.1.1', t0 + 5).blocked, true);
  assert.equal(rl.check('1.1.1.1', t0 + 20_000).blocked, false);

  for (let i = 0; i < 20; i++) {
    rl.recordFailure(`10.0.0.${i}`, t0 + i);
  }
  assert.ok(rl.size() <= 5, `Expected bounded size <= 5, got ${rl.size()}`);
});

test('product-images builds O(1) reference Set with a single fetch', async () => {
  let fetchCalls = 0;
  const mockFetcher = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      async json() {
        return [
          { slug: 'p1', data: { images: [{ storagePath: 'a.jpg' }, { storagePath: 'b.webp' }] } },
          { slug: 'p2', data: { images: [{ storagePath: 'c.png' }] } },
        ];
      },
    };
  };

  const refs = await getReferencedStoragePaths(mockFetcher);
  assert.equal(fetchCalls, 1);
  assert.equal(refs.has('a.jpg'), true);
  assert.equal(refs.has('c.png'), true);
  assert.equal(refs.has('unused.jpg'), false);
  assert.equal(await isReferencedByAnyProduct('b.webp', mockFetcher), true);
  assert.equal(fetchCalls, 2);
});
