const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { createApp } = require('../server');
const { cleanupStaleTempFiles } = require('../lib/atomic-fs');

const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
  0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
]);

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-test-'));
  const configDir = path.join(root, 'src', 'config');
  const imagesDir = path.join(root, 'public', 'images');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(imagesDir, { recursive: true });

  const configPath = path.join(configDir, 'product.json');
  const backupPath = path.join(configDir, 'product.backup.json');
  const authPath = path.join(root, '.dashboard-auth.json');

  // Legacy-shaped product (missing tracking & thankYou, using product-hero.jpg)
  const initialProduct = {
    name: 'ساعة كلاسيكية أصلية',
    price: 3500,
    oldPrice: 4500,
    sheet_tab: 'WatchesTab',
    images: [
      { src: '/images/product-hero.jpg', title: 'رئيسية', desc: '' },
      { src: '/images/product-side.jpg', title: 'جانبية', desc: '' },
    ],
  };
  fs.writeFileSync(configPath, JSON.stringify(initialProduct, null, 2), 'utf8');
  fs.writeFileSync(path.join(imagesDir, 'product-hero.jpg'), VALID_JPEG);
  fs.writeFileSync(path.join(imagesDir, 'product-side.jpg'), VALID_JPEG);

  return { root, configPath, backupPath, imagesDir, authPath, initialProduct };
}

async function startTestServer(env, extraOptions = {}) {
  const { app, getSetupCode, cleanupTemps } = createApp({
    landingProject: env.root,
    configPath: env.configPath,
    backupPath: env.backupPath,
    imagesDir: env.imagesDir,
    authPath: env.authPath,
    setupCode: 'TESTCODE99',
    ...extraOptions,
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    server,
    baseUrl,
    getSetupCode,
    cleanupTemps,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function setupAndLogin(baseUrl) {
  const res = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({
      username: 'admin@store.dz',
      password: 'StrongPassword123',
      setupCode: 'TESTCODE99',
    }),
  });
  assert.equal(res.status, 200);
  const rawCookie = res.headers.get('set-cookie');
  assert.ok(rawCookie && rawCookie.includes('dashboard_session='));
  return rawCookie.split(';')[0];
}

test('failure scenarios: corrupt config fallback, rollback, missing image warning, and restart persistence', async () => {
  const env = makeTempEnv();
  const srv = await startTestServer(env);
  try {
    const cookie = await setupAndLogin(srv.baseUrl);

    // 1. Legacy product loads cleanly
    let res = await fetch(`${srv.baseUrl}/api/product`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-missing-images'), null);
    const loaded = await res.json();
    assert.equal(loaded.name, 'ساعة كلاسيكية أصلية');

    // 2. Update product -> creates backup automatically
    const updated = { ...loaded, name: 'ساعة ذكية مطورة بالعربية', price: 4000, maxQty: 15, cities: ['الجزائر', 'تيزي وزو'] };
    res = await fetch(`${srv.baseUrl}/api/product`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: cookie },
      body: JSON.stringify(updated),
    });
    assert.equal(res.status, 200);
    assert.equal(fs.existsSync(env.backupPath), true);

    // 3. Corrupt primary product.json -> GET recovers from backup instead of crashing with 500
    fs.writeFileSync(env.configPath, '{"name": "truncated', 'utf8');
    res = await fetch(`${srv.baseUrl}/api/product`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-config-recovered'), '1');
    const recovered = await res.json();
    assert.equal(recovered.name, 'ساعة كلاسيكية أصلية');

    // 4. Rollback endpoint restores valid product.json from backup
    res = await fetch(`${srv.baseUrl}/api/product/rollback`, {
      method: 'POST',
      headers: { Origin: srv.baseUrl, Cookie: cookie },
    });
    assert.equal(res.status, 200);
    const restoredOnDisk = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
    assert.equal(restoredOnDisk.name, 'ساعة كلاسيكية أصلية');

    // 5. Missing image file on disk -> flagged via X-Missing-Images header without crashing
    fs.unlinkSync(path.join(env.imagesDir, 'product-side.jpg'));
    res = await fetch(`${srv.baseUrl}/api/product`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-missing-images'), '1');
  } finally {
    await srv.close();
  }

  // 6. Restart persistence: new server instance reads persisted auth & product config cleanly
  const srv2 = await startTestServer(env);
  try {
    const loginRes = await fetch(`${srv2.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv2.baseUrl },
      body: JSON.stringify({ password: 'StrongPassword123' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie2 = loginRes.headers.get('set-cookie').split(';')[0];
    const prodRes = await fetch(`${srv2.baseUrl}/api/product`, { headers: { Cookie: cookie2 } });
    assert.equal(prodRes.status, 200);
    const prod = await prodRes.json();
    assert.equal(prod.name, 'ساعة كلاسيكية أصلية');
  } finally {
    await srv2.close();
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('security scenarios: spoofed MIME rejected without overwriting live image, XSS blocked, CSRF blocked, rate limit 429', async () => {
  const env = makeTempEnv();
  const srv = await startTestServer(env);
  try {
    const cookie = await setupAndLogin(srv.baseUrl);

    // 1. Cross-origin CSRF rejected
    let res = await fetch(`${srv.baseUrl}/api/product`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', Cookie: cookie },
      body: JSON.stringify(env.initialProduct),
    });
    assert.equal(res.status, 403);

    // 2. XSS javascript: URL rejected
    res = await fetch(`${srv.baseUrl}/api/product`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: cookie },
      body: JSON.stringify({ ...env.initialProduct, landingUrl: 'javascript:alert(document.cookie)' }),
    });
    assert.equal(res.status, 400);

    // 3. Spoofed MIME upload (HTML bytes pretending to be image/jpeg) rejected & existing image untouched
    const existingPath = path.join(env.imagesDir, 'product-front.jpg');
    fs.writeFileSync(existingPath, VALID_JPEG);
    const fakeForm = new FormData();
    fakeForm.append('slot', '0');
    fakeForm.append('image', new Blob(['<html><script>alert(1)</script></html>'], { type: 'image/jpeg' }), 'evil.jpg');
    res = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { Origin: srv.baseUrl, Cookie: cookie },
      body: fakeForm,
    });
    assert.equal(res.status, 400);
    assert.deepEqual(fs.readFileSync(existingPath), VALID_JPEG);

    // 4. Out-of-sequence slot rejected (would create sparse array in old code)
    const sparseForm = new FormData();
    sparseForm.append('slot', '5');
    sparseForm.append('image', new Blob([VALID_JPEG], { type: 'image/jpeg' }), 'ok.jpg');
    res = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { Origin: srv.baseUrl, Cookie: cookie },
      body: sparseForm,
    });
    assert.equal(res.status, 400);

    // 5. Valid magic-byte upload succeeds atomically with no leftover .tmp files
    const okForm = new FormData();
    okForm.append('slot', '2');
    okForm.append('image', new Blob([VALID_JPEG], { type: 'image/jpeg' }), 'third.jpg');
    res = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { Origin: srv.baseUrl, Cookie: cookie },
      body: okForm,
    });
    assert.equal(res.status, 200);
    const uploadJson = await res.json();
    assert.equal(uploadJson.path, '/images/product-back.jpg');
    assert.equal(fs.readdirSync(env.imagesDir).some((n) => n.endsWith('.tmp')), false);

    // 6. Rate limiting triggers 429 after 5 failed login attempts
    for (let i = 0; i < 5; i++) {
      const badLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl },
        body: JSON.stringify({ password: 'WrongPassword123' }),
      });
      assert.equal(badLogin.status, 401);
    }
    const locked = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl },
      body: JSON.stringify({ password: 'StrongPassword123' }),
    });
    assert.equal(locked.status, 429);
  } finally {
    await srv.close();
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('concurrency scenarios: parallel writes serialize cleanly, concurrent publish returns 409, and local orders pass sheetTab', async () => {
  const env = makeTempEnv();
  const sheetCalls = [];
  let releaseGit = null;
  let gitCalls = 0;

  const mockGit = async (args) => {
    gitCalls += 1;
    if (args[0] === 'status') {
      await new Promise((resolve) => { releaseGit = resolve; });
      return { stdout: ' M src/config/product.json\n' };
    }
    if (args[0] === 'remote') return { stdout: 'origin\n' };
    return { stdout: '' };
  };

  const mockSheet = async (action, payload) => {
    sheetCalls.push({ action, payload });
    return { success: true, orders: [] };
  };

  const srv = await startTestServer(env, { runGit: mockGit, callSheet: mockSheet });
  try {
    const cookie = await setupAndLogin(srv.baseUrl);

    // 1. 10 concurrent PUT /api/product writes must all succeed with zero corrupt JSON or .tmp leaks
    const writes = Array.from({ length: 10 }, (_, idx) =>
      fetch(`${srv.baseUrl}/api/product`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: cookie },
        body: JSON.stringify({ ...env.initialProduct, name: `منتج متزامن ${idx}`, price: 3000 + idx }),
      }),
    );
    const writeResults = await Promise.all(writes);
    assert.ok(writeResults.every((r) => r.status === 200));
    const finalJson = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
    assert.match(finalJson.name, /^منتج متزامن \d$/);
    assert.equal(fs.readdirSync(path.dirname(env.configPath)).some((n) => n.endsWith('.tmp')), false);

    // 2. Concurrent POST /api/publish -> first acquires lock, second immediately gets 409
    const publish1Promise = fetch(`${srv.baseUrl}/api/publish`, {
      method: 'POST',
      headers: { Origin: srv.baseUrl, Cookie: cookie },
    });
    // Wait briefly until mockGit has entered status call
    for (let i = 0; i < 50 && !releaseGit; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(releaseGit, 'Expected first publish to acquire lock and enter git');

    const publish2 = await fetch(`${srv.baseUrl}/api/publish`, {
      method: 'POST',
      headers: { Origin: srv.baseUrl, Cookie: cookie },
    });
    assert.equal(publish2.status, 409);

    releaseGit();
    const publish1 = await publish1Promise;
    assert.equal(publish1.status, 200);
    assert.equal(gitCalls, 5); // status, remote, add, commit, push — called once only

    // 3. Local GET /api/orders passes sheet_tab from product.json
    const ordersRes = await fetch(`${srv.baseUrl}/api/orders`, { headers: { Cookie: cookie } });
    assert.equal(ordersRes.status, 200);
    assert.equal(sheetCalls[0].action, 'list');
    assert.equal(sheetCalls[0].payload.sheetTab, 'WatchesTab');

    // 4. Temp cleanup removes only *.tmp files and preserves real files
    fs.writeFileSync(path.join(path.dirname(env.configPath), 'orphan.tmp'), 'stale');
    const removed = cleanupStaleTempFiles(path.dirname(env.configPath));
    assert.deepEqual(removed, ['orphan.tmp']);
    assert.equal(fs.existsSync(env.configPath), true);
  } finally {
    await srv.close();
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});
