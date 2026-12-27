const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createFormToken,
  defaultSecuritySettings,
  evaluateOrderRisk,
  extractPublicSecurityConfig,
  hashIpHmac,
  normalizePhone,
  verifyFormToken,
} = require('../lib/anti-fraud');
const { createSecurityStore } = require('../lib/security-store');

const TEST_SECRETS = {
  hmacSecret: 'hmac-test-secret-0123456789abcdef',
  ipHashSecret: 'ip-hmac-secret-fedcba9876543210',
  turnstileSecretKey: 'ts-secret-key',
};

test('IP fingerprint uses HMAC-SHA256 with server secret (never plain SHA-256)', () => {
  const ip = '105.100.42.19';
  const plainSha = crypto.createHash('sha256').update(ip).digest('hex');
  const hmac1 = hashIpHmac(`::ffff:${ip}`, TEST_SECRETS.ipHashSecret);
  const hmac2 = hashIpHmac(ip, 'different-secret-key');

  assert.notEqual(hmac1, plainSha);
  assert.notEqual(hmac1, hmac2);
  assert.equal(hmac1, hashIpHmac(`${ip}, 10.0.0.1`, TEST_SECRETS.ipHashSecret));
  assert.throws(() => hashIpHmac(ip, ''), /required/i);
});

test('extractPublicSecurityConfig exposes ONLY turnstileSiteKey and turnstileEnabled', () => {
  const settings = {
    ...defaultSecuritySettings(),
    mode: 'enforce',
    ipHourlyWarnThreshold: 7,
    enforceBlockThreshold: 80,
    turnstileSiteKey: '0x4AAAAAA_PUBLIC_KEY',
    layers: { ...defaultSecuritySettings().layers, turnstile: true },
  };
  const pub = extractPublicSecurityConfig(settings);
  assert.deepEqual(Object.keys(pub).sort(), ['turnstileEnabled', 'turnstileSiteKey']);
  assert.equal(pub.turnstileEnabled, true);
  assert.equal(pub.turnstileSiteKey, '0x4AAAAAA_PUBLIC_KEY');

  const disabledPub = extractPublicSecurityConfig({
    ...settings,
    layers: { ...settings.layers, turnstile: false },
  });
  assert.equal(disabledPub.turnstileEnabled, false);
  assert.equal(disabledPub.turnstileSiteKey, '');
});

test('Monitor mode (default) logs risk score without auto-blocking, while manual blacklist still quarantines', async () => {
  const now = 1_750_000_000_000;
  const settings = defaultSecuritySettings();
  assert.equal(settings.mode, 'monitor');

  // High-risk submission (honeypot + fake phone + fake name) in Monitor Mode -> allowed with high risk score
  const monitored = await evaluateOrderRisk({
    order: { customerName: 'test', phone: '0555555555' },
    clientIp: '41.100.1.5',
    formToken: createFormToken({ secret: TEST_SECRETS.hmacSecret, now: now - 500 }),
    honeypotValue: 'http://spam.example',
    settings,
    secrets: TEST_SECRETS,
    now,
  });
  assert.equal(monitored.action, 'allow');
  assert.equal(monitored.riskLevel, 'high');
  assert.ok(monitored.riskScore >= 85);

  // Manual blacklist hit in Monitor Mode -> quarantined
  const blacklisted = await evaluateOrderRisk({
    order: { customerName: 'عميل عادي', phone: '0661234567' },
    clientIp: '41.100.1.5',
    formToken: createFormToken({ secret: TEST_SECRETS.hmacSecret, now: now - 10_000 }),
    settings,
    secrets: TEST_SECRETS,
    blacklistChecker: async ({ phone }) => (phone === '0661234567' ? { blocked: true, reason: 'متكرر الإلغاء' } : { blocked: false }),
    now,
  });
  assert.equal(blacklisted.action, 'quarantine');
  assert.equal(blacklisted.blockReason, 'متكرر الإلغاء');
});

test('IP velocity alone NEVER blocks even in enforce mode (CGNAT protection)', async () => {
  const now = 1_750_000_000_000;
  const settings = { ...defaultSecuritySettings(), mode: 'enforce', enforceBlockThreshold: 40 };

  const result = await evaluateOrderRisk({
    order: { customerName: 'محمد أمين', phone: '0551982734' },
    clientIp: '105.99.88.77',
    formToken: createFormToken({ secret: TEST_SECRETS.hmacSecret, now: now - 15_000 }),
    settings,
    secrets: TEST_SECRETS,
    signalCounter: async () => ({ ipHitsLastHour: 50, phoneHitsLastDay: 0 }),
    now,
  });

  assert.equal(result.action, 'allow');
  assert.equal(result.needsReview, true);
  assert.ok(result.reasons.some((r) => r.includes('لا حظر بسبب IP')));
});

test('Expired token alone and Turnstile failure alone NEVER block in enforce mode (review only)', async () => {
  const now = 1_750_000_000_000;
  const settings = {
    ...defaultSecuritySettings(),
    mode: 'enforce',
    enforceBlockThreshold: 40,
    layers: { ...defaultSecuritySettings().layers, turnstile: true },
  };

  // Expired token (> 2 hours old) + failed Turnstile on otherwise valid customer -> review only, NOT quarantined!
  const expiredToken = createFormToken({ secret: TEST_SECRETS.hmacSecret, now: now - (3 * 60 * 60 * 1000) });
  const tokenStatus = verifyFormToken({ token: expiredToken, secret: TEST_SECRETS.hmacSecret, now });
  assert.equal(tokenStatus.status, 'expired');
  assert.equal(tokenStatus.needsRefresh, true);

  const result = await evaluateOrderRisk({
    order: { customerName: 'يوسف بن عمر', phone: '0772849103' },
    clientIp: '41.98.12.34',
    formToken: expiredToken,
    turnstileToken: 'bad-token',
    settings,
    secrets: TEST_SECRETS,
    turnstileVerifier: async () => ({ status: 'failed', failOpen: false }),
    now,
  });

  assert.equal(result.action, 'allow');
  assert.equal(result.needsReview, true);
  assert.equal(result.tokenRefreshSuggested, true);
  assert.equal(result.riskLabel, 'يحتاج تدقيق');
});

test('Fail-Open: failing blacklist, signal counter, or Turnstile accepts order and flags for review', async () => {
  const now = 1_750_000_000_000;
  const settings = {
    ...defaultSecuritySettings(),
    mode: 'enforce',
    layers: { ...defaultSecuritySettings().layers, turnstile: true },
  };

  const result = await evaluateOrderRisk({
    order: { customerName: 'سارة منصوري', phone: '0662394817' },
    clientIp: '41.98.12.34',
    formToken: createFormToken({ secret: TEST_SECRETS.hmacSecret, now: now - 10_000 }),
    turnstileToken: 'some-token',
    settings,
    secrets: TEST_SECRETS,
    blacklistChecker: async () => { throw new Error('Supabase timeout'); },
    signalCounter: async () => { throw new Error('DB down'); },
    turnstileVerifier: async () => { throw new Error('Cloudflare unreachable'); },
    now,
  });

  assert.equal(result.action, 'allow');
  assert.equal(result.checkFailed, true);
  assert.equal(result.needsReview, true);
  assert.equal(result.riskLabel, 'يحتاج تدقيق');
  assert.ok(result.reasons.length >= 3);
});

test('Individual layer toggles cleanly disable each protection layer', async () => {
  const now = 1_750_000_000_000;
  const settings = {
    ...defaultSecuritySettings(),
    mode: 'enforce',
    layers: {
      hmacTiming: false,
      honeypot: false,
      rateSignals: false,
      patternHeuristics: false,
      manualBlacklist: false,
      turnstile: false,
    },
  };

  const result = await evaluateOrderRisk({
    order: { customerName: 'test', phone: '0555555555' },
    clientIp: '41.100.1.5',
    formToken: 'bad',
    honeypotValue: 'bot-filled',
    settings,
    secrets: TEST_SECRETS,
    blacklistChecker: async () => ({ blocked: true, reason: 'should be skipped' }),
    signalCounter: async () => ({ ipHitsLastHour: 99, phoneHitsLastDay: 99 }),
    now,
  });

  assert.equal(result.action, 'allow');
  assert.equal(result.riskScore, 0);
  assert.equal(result.riskLevel, 'safe');
  assert.equal(result.reasons.length, 0);
});

test('Local security-store persists secrets, manual blacklist, quarantine orders, and velocity signals', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'storedz-sec-store-'));
  try {
    const store = createSecurityStore({
      useSupabase: false,
      configPath: path.join(dir, '.security-config.json'),
      blacklistPath: path.join(dir, '.security-blacklist.json'),
      blockedOrdersPath: path.join(dir, '.security-blocked-orders.json'),
      signalsPath: path.join(dir, '.security-signals.json'),
    });

    const loaded = await store.loadConfigAndSecrets();
    assert.equal(loaded.settings.mode, 'monitor');
    assert.equal(loaded.secrets.hmacSecret.length, 64);
    assert.equal(loaded.secrets.ipHashSecret.length, 64);

    // Blacklist lifecycle
    await store.addToBlacklist({ phone: '+213 550 11 22 33', reason: 'وهمي متكرر' });
    const checkHit = await store.checkBlacklist({ phone: '0550112233' });
    assert.equal(checkHit.blocked, true);
    await store.removeFromBlacklist('0550112233');
    const checkMiss = await store.checkBlacklist({ phone: '0550112233' });
    assert.equal(checkMiss.blocked, false);

    // Quarantine queue lifecycle
    const quarantined = await store.addBlockedOrder({
      customer_name: 'تجربة',
      phone: '0550112233',
      city: 'قالمة',
      product: 'ساعة',
      total: 3900,
      block_reason: 'حظر يدوي',
      risk_score: 100,
    });
    const list = await store.listBlockedOrders();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, quarantined.id);
    await store.updateBlockedOrderStatus(quarantined.id, 'restored');
    const updated = await store.getBlockedOrderById(quarantined.id);
    assert.equal(updated.status, 'restored');

    // Velocity signals
    const ipHash = hashIpHmac('105.1.2.3', loaded.secrets.ipHashSecret);
    const now = Date.now();
    await store.recordSignal({ phone: '0661234567', ipHash, now: now - 1000 });
    await store.recordSignal({ phone: '0661234567', ipHash, now: now - 500 });
    const counts = await store.countSignals({ phone: '0661234567', ipHash, now });
    assert.equal(counts.ipHitsLastHour, 2);
    assert.equal(counts.phoneHitsLastDay, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phone normalization treats 0X, +213X, and 00213X as identical in blacklist and velocity counter', async () => {
  assert.equal(normalizePhone('0550112233'), '0550112233');
  assert.equal(normalizePhone('+213550112233'), '0550112233');
  assert.equal(normalizePhone('00213550112233'), '0550112233');
  assert.equal(normalizePhone('00213 550 11 22 33'), '0550112233');
  assert.equal(normalizePhone('+213 0550 11 22 33'), '0550112233');
  assert.equal(normalizePhone('002130550112233'), '0550112233');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'storedz-phone-norm-'));
  try {
    const store = createSecurityStore({
      useSupabase: false,
      configPath: path.join(dir, '.security-config.json'),
      blacklistPath: path.join(dir, '.security-blacklist.json'),
      blockedOrdersPath: path.join(dir, '.security-blocked-orders.json'),
      signalsPath: path.join(dir, '.security-signals.json'),
    });

    // Blacklist added as 00213X must block 0X, +213X, and 00213X equally
    await store.addToBlacklist({ phone: '00213 661 22 33 44', reason: 'اختبار التوحيد' });
    assert.equal((await store.checkBlacklist({ phone: '0661223344' })).blocked, true);
    assert.equal((await store.checkBlacklist({ phone: '+213661223344' })).blocked, true);
    assert.equal((await store.checkBlacklist({ phone: '00213661223344' })).blocked, true);

    // Velocity counter must aggregate 0X, +213X, and 00213X as the exact same phone
    const now = Date.now();
    await store.recordSignal({ phone: '0770998877', ipHash: 'h1', now: now - 3000 });
    await store.recordSignal({ phone: '+213770998877', ipHash: 'h2', now: now - 2000 });
    await store.recordSignal({ phone: '00213770998877', ipHash: 'h3', now: now - 1000 });

    assert.equal((await store.countSignals({ phone: '0770998877', ipHash: 'h4', now })).phoneHitsLastDay, 3);
    assert.equal((await store.countSignals({ phone: '+213770998877', ipHash: 'h4', now })).phoneHitsLastDay, 3);
    assert.equal((await store.countSignals({ phone: '00213770998877', ipHash: 'h4', now })).phoneHitsLastDay, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
