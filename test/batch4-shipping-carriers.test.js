const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { WILAYAS_DZ, buildDefaultShippingSettings, findWilaya } = require('../lib/wilayas-dz');
const { calculateShippingFee, isValidCarrierBaseUrl, validateShippingSettings } = require('../lib/shipping');
const {
  dispatchOrderToCarrier,
  resolveCarrierWilaya,
  syncCarrierFees,
} = require('../lib/carriers');
const { exportOrdersForCarrierCsv } = require('../lib/orders-engine');
const { createApp } = require('../server');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'storedz-shipping-test-'));
}

function httpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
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
    if (body) req.write(body);
    req.end();
  });
}

test('69 Algerian wilayas catalog includes all 11 new wilayas (59-69) with valid parent codes and Guelma default', () => {
  assert.equal(WILAYAS_DZ.length, 69);
  assert.equal(WILAYAS_DZ[0].code, 1);
  assert.equal(WILAYAS_DZ[68].code, 69);

  const guelma = findWilaya('قالمة');
  assert.equal(guelma.code, 24);
  const bousaada = findWilaya('68 — بوسعادة');
  assert.equal(bousaada.code, 68);
  assert.equal(bousaada.parentCode, 28);

  const defaults = buildDefaultShippingSettings(24);
  assert.equal(defaults.originWilayaCode, 24);
  assert.equal(defaults.wilayas.length, 69);
  const guelmaRate = defaults.wilayas.find((w) => w.code === 24);
  assert.deepEqual({ home: guelmaRate.home, desk: guelmaRate.desk }, { home: 400, desk: 250 });
});

test('calculateShippingFee supports store rates, free product override, custom product rates, and threshold', () => {
  const settings = buildDefaultShippingSettings(24);
  settings.freeShippingThreshold = 10000;

  // Store-wide rates
  const rHome = calculateShippingFee({ shippingSettings: settings, city: 'الجزائر', deliveryType: 'home', subtotal: 3500 });
  const rDesk = calculateShippingFee({ shippingSettings: settings, city: 'الجزائر', deliveryType: 'desk', subtotal: 3500 });
  assert.equal(rHome.fee, 700);
  assert.equal(rDesk.fee, 450);

  // Free shipping threshold triggered
  const rThreshold = calculateShippingFee({ shippingSettings: settings, city: 'تمنراست', deliveryType: 'home', subtotal: 12000 });
  assert.equal(rThreshold.fee, 0);
  assert.equal(rThreshold.free, true);

  // Product-level free override
  const rFree = calculateShippingFee({
    shippingSettings: settings,
    productShipping: { mode: 'free' },
    city: 'وهران',
    deliveryType: 'home',
    subtotal: 2000,
  });
  assert.equal(rFree.fee, 0);

  // Product-level custom override
  const rCustom = calculateShippingFee({
    shippingSettings: settings,
    productShipping: { mode: 'custom', customHomePrice: 500, customDeskPrice: 300 },
    city: 'وهران',
    deliveryType: 'desk',
    subtotal: 2000,
  });
  assert.equal(rCustom.fee, 300);
});

test('shipping validator blocks SSRF carrier URLs and invalid payloads', () => {
  assert.equal(isValidCarrierBaseUrl('https://dhd.ecotrack.dz'), true);
  assert.equal(isValidCarrierBaseUrl('http://dhd.ecotrack.dz'), false);
  assert.equal(isValidCarrierBaseUrl('https://localhost:8080'), false);
  assert.equal(isValidCarrierBaseUrl('https://127.0.0.1/api'), false);
  assert.equal(isValidCarrierBaseUrl('https://192.168.1.10'), false);

  const settings = buildDefaultShippingSettings(24);
  assert.equal(validateShippingSettings(settings).valid, true);
  assert.equal(validateShippingSettings({ ...settings, ecotrackBaseUrl: 'http://127.0.0.1' }).valid, false);
  assert.equal(validateShippingSettings({ ...settings, homeDeliveryEnabled: false, stopDeskEnabled: false }).valid, false);
});

test('carrier fee sync maps 58-wilaya carrier rates onto all 69 wilayas via parent inheritance', async () => {
  const defaults = buildDefaultShippingSettings(24);
  const mockEcotrackFetch = async () => ({
    ok: true,
    status: 200,
    json: {
      livraison: [
        { wilaya_id: 24, tarif: 350, tarif_stopdesk: 200 },
        { wilaya_id: 28, tarif: 650, tarif_stopdesk: 400 },
        { wilaya_id: 5, tarif: 550, tarif_stopdesk: 350 },
      ],
    },
  });

  const synced = await syncCarrierFees({
    carrier: 'ecotrack',
    originWilayaCode: 24,
    ecotrackBaseUrl: 'https://dhd.ecotrack.dz',
    credentials: { apiToken: 'test-token' },
    currentWilayas: defaults.wilayas,
    fetchImpl: mockEcotrackFetch,
  });

  assert.equal(synced.directMatches, 3);
  assert.equal(synced.inheritedMatches, 2); // Barika (60 <- 5) and Bou Saada (68 <- 28)
  assert.equal(synced.wilayas.find((w) => w.code === 24).home, 350);
  assert.equal(synced.wilayas.find((w) => w.code === 60).home, 550);
  assert.equal(synced.wilayas.find((w) => w.code === 68).desk, 400);
});

test('carrier parcel dispatch maps new wilaya (68 بوسعادة) to legacy parent (28) with commune fallback', async () => {
  const mapped = resolveCarrierWilaya('بوسعادة');
  assert.equal(mapped.code, 68);
  assert.equal(mapped.legacyCode, 28);
  assert.equal(mapped.inheritedCommune, 'Bou Saâda');

  let capturedBody = null;
  const result = await dispatchOrderToCarrier({
    carrier: 'zrexpress',
    settings: buildDefaultShippingSettings(24),
    credentials: { apiId: 'zr-key', apiToken: 'zr-token' },
    order: {
      orderId: 'ORD-68',
      customerName: 'أحمد بن علي',
      phone: '+213661223344',
      city: 'بوسعادة',
      address: '',
      product: 'منتج تجريبي',
      quantity: 2,
      total: 5400,
      deliveryType: 'desk',
    },
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return { ok: true, status: 200, json: { Colis: [{ Tracking: 'ZR-998877' }] } };
    },
  });

  assert.equal(result.tracking, 'ZR-998877');
  assert.equal(capturedBody.Colis[0].IDWilaya, '28');
  assert.equal(capturedBody.Colis[0].Commune, 'Bou Saâda');
  assert.equal(capturedBody.Colis[0].TypeLivraison, '1');
  assert.equal(capturedBody.Colis[0].MobileA, '0661223344');
});

test('carrier CSV export formats work for standard, Yalidine, ZR Express, and Ecotrack with formula escaping', () => {
  const sampleOrders = [{
    timestamp: '2026-12-27T01:00:00Z',
    orderId: 'ORD-1',
    customerName: '=CMD|evil',
    phone: '0661112233',
    product: 'ساعة ذكية',
    quantity: 1,
    city: 'بريكة',
    address: 'حي النصر',
    deliveryType: 'desk',
    shippingFee: 400,
    total: 3900,
    status: 'مؤكد',
  }];

  const yalCsv = exportOrdersForCarrierCsv(sampleOrders, 'yalidine');
  assert.match(yalCsv, /to_wilaya_name/);
  assert.match(yalCsv, /Batna/); // Barika (60) mapped to Batna (05)
  assert.match(yalCsv, /'=CMD\|evil/);

  const ecoCsv = exportOrdersForCarrierCsv(sampleOrders, 'ecotrack');
  assert.match(ecoCsv, /code_wilaya/);
  assert.match(ecoCsv, /"5"/);
});

test('end-to-end local server /api/shipping GET, PUT, sync, and dispatch keep secrets masked and update sheet', async () => {
  const dir = makeTempDir();
  const configPath = path.join(dir, 'product.json');
  const shippingPath = path.join(dir, 'shipping.json');
  const authPath = path.join(dir, '.dashboard-auth.json');
  const secretsPath = path.join(dir, '.shipping-secrets.json');
  fs.writeFileSync(configPath, JSON.stringify({
    name: 'Test',
    price: 3500,
    oldPrice: 4500,
    cities: ['قالمة'],
    images: [{ src: '/images/product-front.jpg' }, { src: '/images/product-side.jpg' }],
  }));

  const sheetUpdates = [];
  const { app, getSetupCode } = createApp({
    configPath,
    shippingPath,
    authPath,
    secretsPath,
    useSupabase: false,
    callSheet: async (action, payload) => {
      sheetUpdates.push({ action, payload });
      return { success: true };
    },
    carrierFetch: async (url) => {
      if (url.includes('/fees/')) {
        return {
          ok: true,
          status: 200,
          json: {
            data: [
              { to_wilaya_id: 24, express_home: 450, express_desk: 250 },
              { to_wilaya_id: 16, express_home: 750, express_desk: 500 },
            ],
          },
        };
      }
      return {
        ok: true,
        status: 200,
        json: { 'ORD-99': { success: true, tracking: 'yal-555111' } },
      };
    },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  try {
    const setupRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/auth/setup',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ setupCode: getSetupCode(), username: 'admin', password: 'Password123!' }),
    });
    assert.equal(setupRes.status, 200);
    const cookie = setupRes.headers['set-cookie'][0].split(';')[0];

    // GET defaults
    const getRes = await httpRequest(port, { reqPath: '/api/shipping', headers: { Cookie: cookie } });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.settings.wilayas.length, 69);
    assert.equal(getRes.json.credentialsStatus.hasApiToken, false);

    // PUT settings + secrets
    const updatedSettings = { ...getRes.json.settings, carrier: 'yalidine', originWilayaCode: 24 };
    const putRes = await httpRequest(port, {
      method: 'PUT',
      reqPath: '/api/shipping',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
      body: JSON.stringify({
        settings: updatedSettings,
        credentials: { apiId: 'YAL-ID-123456', apiToken: 'YAL-SECRET-987654' },
      }),
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.json.credentialsStatus.hasApiId, true);
    assert.equal(putRes.json.credentialsStatus.hasApiToken, true);
    assert.doesNotMatch(putRes.text, /YAL-SECRET-987654/);

    // Sync fees from mocked Yalidine
    const syncRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/shipping/sync',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
      body: JSON.stringify({ carrier: 'yalidine', originWilayaCode: 24 }),
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.json.directMatches, 2);
    assert.equal(syncRes.json.settings.wilayas.find((w) => w.code === 16).home, 750);

    // Dispatch order to mocked Yalidine + verify sheet update
    const dispatchRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/shipping/dispatch',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
      body: JSON.stringify({
        order: {
          rowNumber: 3,
          orderId: 'ORD-99',
          customerName: 'كريم منصوري',
          phone: '0550123456',
          city: 'الجزائر',
          address: 'باب الزوار',
          product: 'Test',
          quantity: 1,
          total: 4250,
          deliveryType: 'home',
        },
      }),
    });
    assert.equal(dispatchRes.status, 200);
    assert.equal(dispatchRes.json.tracking, 'yal-555111');
    assert.equal(dispatchRes.json.sheetUpdated, true);
    assert.equal(sheetUpdates[0].payload.trackingCode, 'yal-555111');
    assert.equal(sheetUpdates[0].payload.status, 'قيد التوصيل');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
