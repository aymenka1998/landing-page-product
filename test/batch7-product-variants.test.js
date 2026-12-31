const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LANDING_ROOT = path.resolve(ROOT, '..', 'product-landing');

const { validateProductPayload, validateProductVariants, applyLegacyDefaults } = require('../lib/product-validator');
const { orderVariantLabel, exportOrdersForCarrierCsv } = require('../lib/orders-engine');
const { dispatchOrderToCarrier } = require('../lib/carriers');

function baseProduct(overrides = {}) {
  return {
    name: 'حذاء رياضي أصلي',
    price: 4500,
    oldPrice: 5500,
    maxQty: 10,
    cities: ['الجزائر', 'وهران'],
    images: [
      { src: '/images/product-front.jpg', title: 'أسود' },
      { src: '/images/product-side.jpg', title: 'أبيض' },
    ],
    ...overrides,
  };
}

test('validateProductPayload accepts legacy product, colors-only, sizes-only, and colors+sizes', () => {
  assert.equal(validateProductPayload(baseProduct()).valid, true);

  // Colors only
  assert.equal(
    validateProductPayload(
      baseProduct({
        variants: {
          colorsEnabled: true,
          colorLabel: 'اللون',
          colors: [
            { name: 'أسود', hex: '#111827', imageIndex: 0, available: true },
            { name: 'أبيض', hex: '#ffffff', imageIndex: 1, available: false },
          ],
          sizesEnabled: false,
          sizes: [],
        },
      }),
    ).valid,
    true,
  );

  // Sizes only
  assert.equal(
    validateProductPayload(
      baseProduct({
        variants: {
          colorsEnabled: false,
          colors: [],
          sizesEnabled: true,
          sizeLabel: 'المقاس',
          sizes: [
            { name: '40', available: true },
            { name: '41', available: true },
            { name: '42', available: false },
          ],
        },
      }),
    ).valid,
    true,
  );

  // Colors + Sizes together
  assert.equal(
    validateProductPayload(
      baseProduct({
        variants: {
          colorsEnabled: true,
          colorLabel: 'اللون',
          colors: [
            { name: 'أسود', hex: '#111827', imageIndex: 0, available: true },
            { name: 'كحلي', hex: '#1e3a8a', imageIndex: null, available: true },
          ],
          sizesEnabled: true,
          sizeLabel: 'المقاس',
          sizes: [
            { name: 'M', available: true },
            { name: 'L', available: true },
          ],
        },
      }),
    ).valid,
    true,
  );
});

test('validateProductVariants rejects empty enabled lists, all-unavailable, bad hex, duplicates, and bad imageIndex', () => {
  // Enabled colors with empty array
  assert.equal(validateProductVariants({ colorsEnabled: true, colors: [] }).valid, false);
  // Enabled colors with all sold out
  assert.equal(
    validateProductVariants({
      colorsEnabled: true,
      colors: [{ name: 'أسود', hex: '#000000', available: false }],
    }).valid,
    false,
  );
  // Enabled sizes with empty array
  assert.equal(validateProductVariants({ sizesEnabled: true, sizes: [] }).valid, false);
  // Invalid hex
  assert.equal(
    validateProductVariants({
      colorsEnabled: true,
      colors: [{ name: 'أحمر', hex: 'red', available: true }],
    }).valid,
    false,
  );
  // Duplicate colors
  assert.equal(
    validateProductVariants({
      colorsEnabled: true,
      colors: [
        { name: 'أسود', hex: '#000000', available: true },
        { name: 'أسود', hex: '#111111', available: true },
      ],
    }).valid,
    false,
  );
  // Duplicate sizes (case-insensitive)
  assert.equal(
    validateProductVariants({
      sizesEnabled: true,
      sizes: [
        { name: 'xl', available: true },
        { name: 'XL', available: true },
      ],
    }).valid,
    false,
  );
  // Out-of-bounds imageIndex
  assert.equal(
    validateProductVariants({
      colorsEnabled: true,
      colors: [{ name: 'أزرق', hex: '#2563eb', imageIndex: 9, available: true }],
    }).valid,
    false,
  );

  // applyLegacyDefaults fills safe default variants structure
  const legacy = applyLegacyDefaults({ name: 'منتج قديم' });
  assert.equal(legacy.variants.colorsEnabled, false);
  assert.equal(legacy.variants.sizesEnabled, false);
  assert.deepEqual(legacy.variants.colors, []);
  assert.deepEqual(legacy.variants.sizes, []);
});

test('orders-engine and carriers include color/size variant in CSV exports and carrier dispatch', async () => {
  const orderWithVariant = {
    orderId: 'ORD-101',
    customerName: 'أمين بن علي',
    phone: '0550112233',
    product: 'حذاء رياضي',
    color: 'أسود',
    size: '42',
    variant: 'أسود / 42',
    quantity: 2,
    city: 'الجزائر',
    address: 'باب الزوار',
    deliveryType: 'home',
    shippingFee: 500,
    total: 9500,
    status: 'جديد',
  };
  const orderWithRawJsonOnly = {
    product: 'قميص',
    rawJson: JSON.stringify({ color: 'أبيض', size: 'XL' }),
  };

  assert.equal(orderVariantLabel(orderWithVariant), 'أسود / 42');
  assert.equal(orderVariantLabel(orderWithRawJsonOnly), 'أبيض / XL');

  const standardCsv = exportOrdersForCarrierCsv([orderWithVariant], 'standard');
  assert.match(standardCsv, /اللون \/ القياس/);
  assert.match(standardCsv, /أسود \/ 42/);

  const yalCsv = exportOrdersForCarrierCsv([orderWithVariant], 'yalidine');
  assert.match(yalCsv, /حذاء رياضي \(أسود \/ 42\) x2/);

  const zrCsv = exportOrdersForCarrierCsv([orderWithVariant], 'zrexpress');
  assert.match(zrCsv, /حذاء رياضي \(أسود \/ 42\) x2/);

  let sentPayload = null;
  const dispatchRes = await dispatchOrderToCarrier({
    carrier: 'yalidine',
    order: orderWithVariant,
    settings: { originWilayaCode: 16 },
    credentials: { apiId: 'id-1', apiToken: 'tok-1' },
    fetchImpl: async (_url, init) => {
      sentPayload = JSON.parse(init.body);
      return { ok: true, status: 200, json: { 'ORD-101': { tracking: 'YAL-999' } } };
    },
  });
  assert.equal(dispatchRes.tracking, 'YAL-999');
  assert.equal(sentPayload[0].product_list, 'حذاء رياضي (أسود / 42) (×2)');
});

test('dashboard.html, Google Apps Script, and product-landing templates wire variants safely with zero innerHTML', () => {
  const dashHtml = fs.readFileSync(path.join(ROOT, 'dashboard.html'), 'utf8');
  assert.doesNotMatch(dashHtml, /\.innerHTML\s*=/);
  assert.match(dashHtml, /id="variantsColorsEnabled"/);
  assert.match(dashHtml, /id="variantsSizesEnabled"/);
  assert.match(dashHtml, /function renderVariantsEditor\(/);
  assert.match(dashHtml, /function orderVariantLabel\(/);
  assert.match(dashHtml, /copy\.variants = defaultVariantsConfig\(\)/);
  assert.match(dashHtml, /variant-linked-thumb/);

  // Regression: ensureVariantsState must normalize in-place so color.imageIndex edits are NEVER detached
  const fnMatch = dashHtml.match(/function defaultVariantsConfig\(\)[\s\S]*?function ensureVariantsState\(\)[\s\S]*?\n    \}/);
  assert.ok(fnMatch, 'Expected ensureVariantsState in dashboard.html');
  const runner = new Function(`
    let data = { variants: { colorsEnabled: true, colors: [{ name: 'بيج', hex: '#d6c7b2', imageIndex: null, available: true }] } };
    ${fnMatch[0]}
    const first = ensureVariantsState();
    const colorRef = first.colors[0];
    // Simulate calling ensureVariantsState again inside updateVariantsSummaryAndPreview()
    ensureVariantsState();
    colorRef.imageIndex = 1;
    const after = ensureVariantsState();
    return { sameRef: after.colors[0] === colorRef, imageIndex: after.colors[0].imageIndex };
  `);
  const result = runner();
  assert.equal(result.sameRef, true);
  assert.equal(result.imageIndex, 1);

  const gasSrc = fs.readFileSync(path.join(ROOT, 'google-apps-script-orders.js'), 'utf8');
  assert.match(gasSrc, /'variant', 'color', 'size'/);
  assert.match(gasSrc, /order\.variant \|\| ''/);

  if (fs.existsSync(LANDING_ROOT)) {
    const orderRoute = fs.readFileSync(path.join(LANDING_ROOT, 'src', 'app', 'api', 'order', 'route.ts'), 'utf8');
    const storedz = fs.readFileSync(path.join(LANDING_ROOT, 'src', 'components', 'templates', 'StoredzTemplate.tsx'), 'utf8');
    const cosmetics = fs.readFileSync(path.join(LANDING_ROOT, 'src', 'components', 'templates', 'CosmeticsTemplate.tsx'), 'utf8');
    const orderForm = fs.readFileSync(path.join(LANDING_ROOT, 'src', 'components', 'OrderForm.tsx'), 'utf8');
    const thankYou = fs.readFileSync(path.join(LANDING_ROOT, 'src', 'app', 'thank-you', 'page.tsx'), 'utf8');

    assert.match(orderRoute, /validateSelectedVariant\(/);
    assert.match(storedz, /<VariantSelector/);
    assert.match(cosmetics, /<VariantSelector/);
    assert.match(orderForm, /<VariantSelector/);
    assert.match(thankYou, /normalizeProductVariants\(/);
  }
});
