const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const os = require('os');
const { promisify } = require('util');
const { execFile } = require('child_process');
const multer = require('multer');

const { generateProductDraft } = require('./lib/ai-assistant');
const { callSheet: defaultCallSheet } = require('./lib/orders');
const { getSchema } = require('./lib/schema-loader');
const { validateProductPayload, validateSlug } = require('./lib/product-validator');
const { config: supabaseConfig, rest: supabaseRest, serviceHeaders: supabaseServiceHeaders } = require('./lib/supabase');
const { getReferencedStoragePaths, isReferencedByAnyProduct } = require('./lib/product-images');
const { createRateLimiter } = require('./lib/rate-limiter');
const {
  cleanupStaleTempFiles,
  readJsonWithFallback,
  rollbackFromBackup,
  writeBufferAtomic,
  writeJsonAtomic,
} = require('./lib/atomic-fs');
const { createKeyedLock } = require('./lib/concurrency-lock');
const {
  MAX_REVIEW_SCREENSHOTS,
  MAX_REVIEW_SCREENSHOT_BYTES,
  isAllowedLocalImageName,
  isAllowedReviewScreenshotName,
  resolveContainedPath,
  sanitizeAndReencodeReviewImage,
  validateImageBuffer,
} = require('./lib/image-security');
const { createShippingStore } = require('./lib/shipping-store');
const { buildCredentialsStatus, validateShippingSettings } = require('./lib/shipping');
const { CARRIER_PRESETS, dispatchOrderToCarrier, syncCarrierFees } = require('./lib/carriers');
const { createSecurityStore } = require('./lib/security-store');
const { createSecurityHandlers } = require('./lib/security-handlers');

const runFile = promisify(execFile);
const scrypt = promisify(crypto.scrypt);

try {
  const localEnv = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  for (const line of localEnv.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value;
  }
} catch {}

const promisifiedScrypt = async (password, salt) => Buffer.from(await scrypt(password, salt, 64)).toString('hex');

function privateIp(ip = '') {
  const value = String(ip).replace(/^::ffff:/, '').split('%')[0];
  if (value === '::1' || value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe80:')) return true;
  const m = value.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a === 127;
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function cookieValue(req, name) {
  const entry = (req.headers.cookie || '').split(';').map((x) => x.trim()).find((x) => x.startsWith(`${name}=`));
  return entry ? decodeURIComponent(entry.slice(name.length + 1)) : '';
}

function sessionToken(username, secret, expiresAt) {
  const body = Buffer.from(JSON.stringify({ username, expiresAt })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function setNoStore(res) {
  res.setHeader('Cache-Control', 'no-store');
}

function findMissingLocalImages(images, imagesDir) {
  if (!Array.isArray(images)) return [];
  const missing = [];
  for (const img of images) {
    if (!img || typeof img.src !== 'string') continue;
    if (!img.src.startsWith('/images/')) continue;
    const filename = img.src.slice('/images/'.length).split(/[?#]/)[0];
    const target = resolveContainedPath(imagesDir, filename);
    if (!target || !fs.existsSync(target)) {
      missing.push(filename || img.src);
    }
  }
  return missing;
}

function createApp(options = {}) {
  const schema = options.schema || getSchema();
  const PORT = Number(options.port || process.env.PORT || 4000);
  const LANDING_PROJECT = options.landingProject || path.resolve(__dirname, '..', 'product-landing');
  const CONFIG_PATH = options.configPath || path.join(LANDING_PROJECT, 'src', 'config', 'product.json');
  const BACKUP_PATH = options.backupPath || path.join(path.dirname(CONFIG_PATH), 'product.backup.json');
  const SHIPPING_PATH = options.shippingPath || path.join(path.dirname(CONFIG_PATH), 'shipping.json');
  const SHIPPING_BACKUP_PATH = options.shippingBackupPath || path.join(path.dirname(CONFIG_PATH), 'shipping.backup.json');
  const IMAGES_DIR = options.imagesDir || path.join(LANDING_PROJECT, 'public', 'images');
  const AUTH_PATH = options.authPath || path.join(__dirname, '.dashboard-auth.json');
  const SHIPPING_SECRETS_PATH = options.shippingSecretsPath || path.join(path.dirname(AUTH_PATH), '.shipping-secrets.json');
  const SECURITY_DIR = options.securityDir || path.dirname(AUTH_PATH);
  const ALLOWED_IMAGES = schema.localImageSlots;
  const MAX_IMAGE_BYTES = schema.limits.maxImageBytes;
  const imageTypes = new Set(schema.allowedImageMimes);
  const hasSupabaseEnv = Boolean(
    process.env.PRODUCT_CONFIG_SOURCE === 'supabase' &&
    process.env.NEXT_PUBLIC_SUPABASE_URL &&
    (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY),
  );
  const useSupabase = options.useSupabase !== undefined
    ? Boolean(options.useSupabase)
    : (!options.configPath && hasSupabaseEnv);

  const callSheet = options.callSheet || defaultCallSheet;
  const carrierFetch = options.carrierFetch;
  const shippingStore = createShippingStore({
    useSupabase,
    shippingPath: SHIPPING_PATH,
    shippingBackupPath: SHIPPING_BACKUP_PATH,
    secretsPath: SHIPPING_SECRETS_PATH,
    supabaseRest,
  });
  const securityStore = options.securityStore || createSecurityStore({
    useSupabase,
    configPath: path.join(SECURITY_DIR, '.security-config.json'),
    blacklistPath: path.join(SECURITY_DIR, '.security-blacklist.json'),
    blockedOrdersPath: path.join(SECURITY_DIR, '.security-blocked-orders.json'),
    signalsPath: path.join(SECURITY_DIR, '.security-signals.json'),
    supabaseRest,
  });
  const securityHandlers = createSecurityHandlers({
    store: securityStore,
    callSheet,
    withLock: (key, fn) => lock.withLock(key, fn),
  });
  const runGit = options.runGit || ((args) => runFile('git', args, { cwd: LANDING_PROJECT, windowsHide: true }));
  const rateLimiter = createRateLimiter(schema.rateLimit);
  const lock = createKeyedLock();

  const app = express();
  let setupInProgress = false;

  function readAuth() {
    try {
      return JSON.parse(fs.readFileSync(AUTH_PATH, 'utf8'));
    } catch {
      return null;
    }
  }

  let firstSetupCode = options.setupCode !== undefined
    ? options.setupCode
    : (readAuth() ? null : crypto.randomBytes(5).toString('hex').toUpperCase());

  function isAuthenticated(req) {
    const auth = readAuth();
    if (!auth) return false;
    const [body, signature] = cookieValue(req, 'dashboard_session').split('.');
    if (!body || !signature) return false;
    const expected = crypto.createHmac('sha256', auth.sessionSecret).update(body).digest('base64url');
    if (!safeEqual(signature, expected)) return false;
    try {
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return payload.username === auth.username && payload.expiresAt > Date.now();
    } catch {
      return false;
    }
  }

  function setSession(res, req, username, secret) {
    const maxAge = 8 * 60 * 60;
    const token = sessionToken(username, secret, Date.now() + maxAge * 1000);
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader(
      'Set-Cookie',
      `dashboard_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`,
    );
  }

  function sendLogin(res) {
    setNoStore(res);
    res.sendFile(path.join(__dirname, 'login.html'));
  }

  async function readCurrentSheetTab(slug) {
    if (useSupabase) {
      try {
        if (slug && validateSlug(slug, schema)) {
          const response = await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}&select=sheet_tab&limit=1`);
          const rows = await response.json().catch(() => null);
          if (response.ok && typeof rows?.[0]?.sheet_tab === 'string' && rows[0].sheet_tab.trim()) {
            return rows[0].sheet_tab.trim();
          }
        }
        const legacyRes = await supabaseRest('product_settings?id=eq.1&select=data&limit=1');
        const legacyRows = await legacyRes.json().catch(() => null);
        const tab = legacyRows?.[0]?.data?.sheet_tab;
        if (legacyRes.ok && typeof tab === 'string' && tab.trim()) {
          return tab.trim();
        }
      } catch {}
      return undefined;
    }
    try {
      const { data } = readJsonWithFallback(CONFIG_PATH, { backupPath: BACKUP_PATH, logger: { warn() {} } });
      if (typeof data?.sheet_tab === 'string' && data.sheet_tab.trim()) {
        return data.sheet_tab.trim();
      }
    } catch {}
    return undefined;
  }

  app.use((req, res, next) => {
    if (!privateIp(req.socket.remoteAddress)) return res.status(403).send('الوصول مسموح من الشبكة المحلية فقط.');
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  app.get('/api/auth/status', (req, res) => {
    setNoStore(res);
    const auth = readAuth();
    res.json({
      configured: Boolean(auth),
      authenticated: Boolean(auth && isAuthenticated(req)),
      localAddress: `https://${os.hostname()}.local:${PORT}`,
    });
  });

  app.post('/api/auth/setup', async (req, res) => {
    setNoStore(res);
    if (!sameOrigin(req)) return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });
    if (readAuth() || setupInProgress) return res.status(409).json({ error: 'تم إعداد حساب المسؤول مسبقاً.' });
    if (!firstSetupCode || !safeEqual(String(req.body?.setupCode || '').trim().toUpperCase(), firstSetupCode)) {
      return res.status(403).json({ error: 'رمز الإعداد غير صحيح. خذه من نافذة تشغيل اللوحة على الحاسوب.' });
    }
    const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (
      username.length < 3 || username.length > 64 ||
      password.length < schema.limits.minPasswordLength || password.length > schema.limits.maxPasswordLength
    ) {
      return res.status(400).json({ error: 'اسم المستخدم يجب أن يتكون من 3 أحرف على الأقل وكلمة المرور من 8 أحرف على الأقل.' });
    }
    setupInProgress = true;
    try {
      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = await promisifiedScrypt(password, salt);
      const auth = {
        username,
        salt,
        passwordHash,
        sessionSecret: crypto.randomBytes(32).toString('hex'),
        createdAt: new Date().toISOString(),
      };
      writeJsonAtomic(AUTH_PATH, auth, { pretty: false });
      firstSetupCode = null;
      setSession(res, req, username, auth.sessionSecret);
      res.json({ success: true });
    } catch {
      res.status(500).json({ error: 'تعذر إنشاء حساب المسؤول.' });
    } finally {
      setupInProgress = false;
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    setNoStore(res);
    if (!sameOrigin(req)) return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });
    const ip = req.socket.remoteAddress || 'local';
    if (rateLimiter.check(ip).blocked) {
      return res.status(429).json({ error: 'محاولات كثيرة. انتظر 15 دقيقة ثم حاول مجدداً.' });
    }
    const auth = readAuth();
    if (!auth) return res.status(409).json({ error: 'أنشئ حساب المسؤول أولاً.' });
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const candidate = await promisifiedScrypt(password, auth.salt);
    if (!safeEqual(candidate, auth.passwordHash)) {
      rateLimiter.recordFailure(ip);
      return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
    }
    rateLimiter.reset(ip);
    setSession(res, req, auth.username, auth.sessionSecret);
    res.json({ success: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    setNoStore(res);
    if (!sameOrigin(req)) return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader('Set-Cookie', `dashboard_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`);
    res.json({ success: true });
  });

  app.get('/', (req, res) => (isAuthenticated(req) ? (setNoStore(res), res.sendFile(path.join(__dirname, 'dashboard.html'))) : sendLogin(res)));
  app.get('/index.html', (req, res) => (isAuthenticated(req) ? (setNoStore(res), res.sendFile(path.join(__dirname, 'dashboard.html'))) : res.redirect('/')));

  app.use('/api', (req, res, next) => {
    if (!isAuthenticated(req)) return res.status(401).json({ error: 'سجّل الدخول لمتابعة استخدام لوحة التحكم.' });
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !sameOrigin(req)) {
      return res.status(403).json({ error: 'تعذر التحقق من مصدر الطلب.' });
    }
    next();
  });

  app.post('/api/auth/password', async (req, res) => {
    setNoStore(res);
    const auth = readAuth();
    if (!auth) return res.status(409).json({ error: 'حساب المسؤول غير مهيأ.' });
    const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    if (!currentPassword) return res.status(400).json({ error: 'أدخل كلمة المرور الحالية.' });
    if (newPassword.length < schema.limits.minPasswordLength || newPassword.length > schema.limits.maxPasswordLength) {
      return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تتكون من 8 أحرف على الأقل.' });
    }
    if (newPassword === currentPassword) {
      return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تختلف عن كلمة المرور الحالية.' });
    }
    try {
      const candidate = await promisifiedScrypt(currentPassword, auth.salt);
      if (!safeEqual(candidate, auth.passwordHash)) return res.status(401).json({ error: 'كلمة المرور الحالية غير صحيحة.' });
      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = await promisifiedScrypt(newPassword, salt);
      const updated = {
        ...auth,
        salt,
        passwordHash,
        sessionSecret: crypto.randomBytes(32).toString('hex'),
        updatedAt: new Date().toISOString(),
      };
      writeJsonAtomic(AUTH_PATH, updated, { pretty: false });
      setSession(res, req, updated.username, updated.sessionSecret);
      return res.json({ success: true, message: 'تم تغيير كلمة المرور بنجاح.' });
    } catch {
      return res.status(500).json({ error: 'تعذر تحديث كلمة المرور.' });
    }
  });

  app.get('/api/orders', async (req, res) => {
    setNoStore(res);
    try {
      const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
      const sheetTab = await readCurrentSheetTab(slug);
      res.json(await callSheet('list', sheetTab ? { sheetTab } : {}));
    } catch (error) {
      res.status(503).json({ error: error.message || 'تعذر تحميل الطلبات.' });
    }
  });

  app.patch('/api/orders', async (req, res) => {
    setNoStore(res);
    try {
      const { rowNumber, orderId, status } = req.body || {};
      const validRow = Number.isInteger(Number(rowNumber)) && Number(rowNumber) >= 2;
      const validId = typeof orderId === 'string' && orderId.trim().length > 0 && orderId.trim().length <= 80;
      if ((!validRow && !validId) || typeof status !== 'string' || !status.trim() || status.length > 40) {
        return res.status(400).json({ error: 'رقم الطلب أو حالته غير صالح.' });
      }
      const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
      const sheetTab = await readCurrentSheetTab(slug);
      res.json(await callSheet('update', {
        ...(validRow ? { rowNumber: Number(rowNumber) } : {}),
        ...(validId ? { orderId: orderId.trim() } : {}),
        status: status.trim(),
        ...(sheetTab ? { sheetTab } : {}),
      }));
    } catch (error) {
      res.status(503).json({ error: error.message || 'تعذر تحديث حالة الطلب.' });
    }
  });

  app.delete('/api/orders', async (req, res) => {
    setNoStore(res);
    try {
      const source = req.body && typeof req.body === 'object' ? req.body : {};
      const rowNumber = source.rowNumber ?? req.query?.rowNumber;
      const orderId = source.orderId ?? req.query?.orderId;
      const validRow = Number.isInteger(Number(rowNumber)) && Number(rowNumber) >= 2;
      const validId = typeof orderId === 'string' && orderId.trim().length > 0 && orderId.trim().length <= 80;
      if (!validRow && !validId) {
        return res.status(400).json({ error: 'معرّف الطلب أو رقم صفّه غير صالح.' });
      }
      const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
      const sheetTab = await readCurrentSheetTab(slug);
      res.json(await callSheet('delete', {
        ...(validRow ? { rowNumber: Number(rowNumber) } : {}),
        ...(validId ? { orderId: orderId.trim() } : {}),
        ...(sheetTab ? { sheetTab } : {}),
      }));
    } catch (error) {
      res.status(503).json({ error: error.message || 'تعذر حذف الطلب.' });
    }
  });

  if (useSupabase) {
    app.get('/api/products', async (_req, res) => {
      setNoStore(res);
      try {
        const response = await supabaseRest('products?select=slug,template_id,theme_color,sheet_tab,data,updated_at&order=created_at.asc');
        let rows = await response.json().catch(() => null);
        if (response.status === 404 || rows?.code === 'PGRST205' || rows?.code === '42P01') {
          return res.status(404).json({ error: 'جدول products غير مفعّل؛ سيتم استخدام product_settings.' });
        }
        if (!response.ok || !Array.isArray(rows)) return res.status(502).json({ error: 'تعذر تحميل قائمة المنتجات من Supabase.' });
        if (!rows.length) {
          const legacyResponse = await supabaseRest('product_settings?id=eq.1&select=data&limit=1');
          const legacyRows = await legacyResponse.json().catch(() => null);
          if (!legacyResponse.ok) return res.status(502).json({ error: 'تعذر تحميل المنتج الحالي من Supabase.' });
          if (legacyRows?.[0]?.data && Object.keys(legacyRows[0].data).length) {
            const migratedData = { ...legacyRows[0].data, slug: 'main-product', template_id: 'storedz', theme_color: '#0f766e', sheet_tab: 'Orders' };
            const migrated = await supabaseRest('products', {
              method: 'POST',
              headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
              body: JSON.stringify({ slug: 'main-product', template_id: 'storedz', theme_color: '#0f766e', sheet_tab: 'Orders', data: migratedData }),
            });
            if (!migrated.ok) return res.status(502).json({ error: 'تعذر تجهيز المنتج الحالي ضمن قائمة المنتجات.' });
            const refreshed = await supabaseRest('products?select=slug,template_id,theme_color,sheet_tab,data,updated_at&order=created_at.asc');
            rows = await refreshed.json().catch(() => null);
            if (!refreshed.ok || !Array.isArray(rows)) return res.status(502).json({ error: 'تعذر تحميل قائمة المنتجات بعد الترحيل.' });
          }
        }
        return res.json({ products: rows });
      } catch {
        return res.status(503).json({ error: 'تعذر الاتصال بخدمات Supabase.' });
      }
    });

    app.post('/api/products', async (req, res) => {
      setNoStore(res);
      const { slug, template_id: templateId, theme_color: themeColor, sheet_tab: sheetTab, data } = req.body || {};
      const productData = data && typeof data === 'object' && !Array.isArray(data)
        ? { ...data, slug, template_id: templateId, theme_color: themeColor, sheet_tab: typeof sheetTab === 'string' ? sheetTab.trim() : sheetTab }
        : null;
      const validation = validateProductPayload(productData, { schema, requireCities: true, requireCloudMeta: true });
      if (!validation.valid) return res.status(400).json({ error: validation.error });
      try {
        const response = await supabaseRest('products', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            slug,
            template_id: templateId,
            theme_color: themeColor,
            sheet_tab: sheetTab.trim(),
            data: productData,
          }),
        });
        const result = await response.json().catch(() => null);
        if (response.status === 409) return res.status(409).json({ error: 'رابط المنتج مستخدم بالفعل. اختر slug آخر.' });
        if (!response.ok || !result?.[0]) return res.status(502).json({ error: 'تعذر إنشاء المنتج في Supabase.' });
        return res.status(201).json({ product: result[0] });
      } catch {
        return res.status(503).json({ error: 'تعذر الاتصال بخدمات Supabase.' });
      }
    });

    app.delete('/api/products', async (req, res) => {
      setNoStore(res);
      const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
      if (!validateSlug(slug, schema)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });
      try {
        const listRes = await supabaseRest('products?select=slug,data');
        const allProducts = await listRes.json().catch(() => null);
        if (!listRes.ok || !Array.isArray(allProducts)) return res.status(502).json({ error: 'تعذر التحقق من قائمة المنتجات.' });
        const target = allProducts.find((item) => item.slug === slug);
        if (!target) return res.status(404).json({ error: 'المنتج غير موجود.' });
        if (allProducts.length <= 1) return res.status(400).json({ error: 'لا يمكن حذف آخر منتج في المتجر. أضف منتجاً آخر أولاً أو عدّل هذا المنتج.' });

        const delRes = await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}`, {
          method: 'DELETE',
          headers: { Prefer: 'return=minimal' },
        });
        if (!delRes.ok) return res.status(502).json({ error: 'تعذر حذف المنتج من Supabase.' });

        const c = supabaseConfig();
        const images = Array.isArray(target.data?.images) ? target.data.images : [];
        const shots = Array.isArray(target.data?.reviewScreenshots) ? target.data.reviewScreenshots : [];
        const candidatePaths = [...new Set(
          [...images, ...shots].map((img) => img?.storagePath).filter((p) => typeof p === 'string' && /^[a-zA-Z0-9._-]{1,120}$/.test(p)),
        )];
        if (candidatePaths.length) {
          try {
            const referenced = await getReferencedStoragePaths();
            for (const storagePath of candidatePaths) {
              if (!referenced.has(storagePath)) {
                await fetch(`${c.url}/storage/v1/object/product-images/${encodeURIComponent(storagePath)}`, {
                  method: 'DELETE',
                  headers: supabaseServiceHeaders(),
                }).catch(() => {});
              }
            }
          } catch {}
        }
        return res.json({ success: true, message: 'تم حذف المنتج بنجاح.' });
      } catch {
        return res.status(503).json({ error: 'تعذر الاتصال بخدمات Supabase.' });
      }
    });
  }

  app.get('/api/product', async (req, res) => {
    setNoStore(res);
    if (useSupabase) {
      const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
      try {
        if (slug) {
          if (!validateSlug(slug, schema)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });
          const response = await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}&select=slug,template_id,theme_color,sheet_tab,data&limit=1`);
          const rows = await response.json().catch(() => null);
          if (!response.ok) return res.status(502).json({ error: 'تعذر تحميل بيانات المنتج من Supabase.' });
          if (!rows?.[0]) return res.status(404).json({ error: 'المنتج غير موجود.' });
          return res.json({
            ...rows[0].data,
            slug: rows[0].slug,
            template_id: rows[0].template_id,
            theme_color: rows[0].theme_color,
            sheet_tab: rows[0].sheet_tab,
          });
        }
        const response = await supabaseRest('product_settings?id=eq.1&select=data');
        const rows = await response.json().catch(() => null);
        if (!response.ok || !rows?.[0]?.data || !Object.keys(rows[0].data).length) {
          return res.status(503).json({ error: 'أكمل إعداد قاعدة بيانات المنتج في Supabase.' });
        }
        return res.json(rows[0].data);
      } catch {
        return res.status(503).json({ error: 'تعذر الاتصال بخدمات Supabase.' });
      }
    }
    try {
      const { data, recoveredFromBackup } = readJsonWithFallback(CONFIG_PATH, { backupPath: BACKUP_PATH });
      const missingImages = findMissingLocalImages(data.images, IMAGES_DIR);
      if (recoveredFromBackup) res.setHeader('X-Config-Recovered', '1');
      if (fs.existsSync(BACKUP_PATH)) res.setHeader('X-Has-Backup', '1');
      if (missingImages.length) res.setHeader('X-Missing-Images', String(missingImages.length));
      res.json(data);
    } catch {
      res.status(500).json({ error: 'تعذر قراءة بيانات المنتج.' });
    }
  });

  app.put('/api/product', async (req, res) => {
    setNoStore(res);
    const data = req.body;
    const applyLandingUrlToAll = Boolean(data?.applyLandingUrlToAll);
    if (data && typeof data === 'object' && 'applyLandingUrlToAll' in data) {
      delete data.applyLandingUrlToAll;
    }
    if (useSupabase) {
      const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
      const validation = validateProductPayload(data, {
        schema,
        requireCities: true,
        requireCloudMeta: Boolean(slug),
      });
      if (!validation.valid) return res.status(400).json({ error: validation.error });
      try {
        if (slug) {
          if (!validateSlug(slug, schema)) {
            return res.status(400).json({ error: 'تحقق من رابط المنتج والقالب واللون واسم تبويب الطلبات.' });
          }
          const response = await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({
              slug: data.slug,
              template_id: data.template_id,
              theme_color: data.theme_color,
              sheet_tab: data.sheet_tab.trim(),
              data: { ...data, slug: data.slug, sheet_tab: data.sheet_tab.trim() },
              updated_at: new Date().toISOString(),
            }),
          });
          const updatedRows = await response.json().catch(() => null);
          if (response.status === 409) return res.status(409).json({ error: 'رابط المنتج مستخدم بالفعل. اختر slug آخر.' });
          if (!response.ok) return res.status(502).json({ error: 'تعذر حفظ بيانات المنتج في Supabase.' });
          if (!updatedRows?.length) return res.status(404).json({ error: 'المنتج غير موجود.' });
          if (applyLandingUrlToAll && typeof data.landingUrl === 'string' && data.landingUrl.trim()) {
            const targetLandingUrl = data.landingUrl.trim().replace(/\/+$/, '');
            const listRes = await supabaseRest('products?select=slug,data');
            const allRows = await listRes.json().catch(() => null);
            if (listRes.ok && Array.isArray(allRows)) {
              const nowIso = new Date().toISOString();
              for (const row of allRows) {
                if (!row?.slug || row.slug === data.slug || !row.data || typeof row.data !== 'object') continue;
                await supabaseRest(`products?slug=eq.${encodeURIComponent(row.slug)}`, {
                  method: 'PATCH',
                  headers: { Prefer: 'return=minimal' },
                  body: JSON.stringify({
                    data: { ...row.data, landingUrl: targetLandingUrl },
                    updated_at: nowIso,
                  }),
                });
              }
            }
            return res.json({ success: true, message: 'تم حفظ بيانات المنتج وتطبيق رابط المتجر على جميع المنتجات.' });
          }
          return res.json({ success: true, message: 'تم حفظ بيانات المنتج في Supabase.' });
        }
        const response = await supabaseRest('product_settings?on_conflict=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }),
        });
        if (!response.ok) return res.status(502).json({ error: 'تعذر حفظ بيانات المنتج في Supabase.' });
        return res.json({ success: true, message: 'تم حفظ بيانات المنتج في Supabase.' });
      } catch {
        return res.status(503).json({ error: 'تعذر الاتصال بخدمات Supabase.' });
      }
    }
    const validation = validateProductPayload(data, { schema, requireMaxQty: false });
    if (!validation.valid) return res.status(400).json({ error: validation.error });

    try {
      await lock.withLock('product-config', async () => {
        writeJsonAtomic(CONFIG_PATH, data, { backupPath: BACKUP_PATH });
      });
      res.json({ success: true, message: 'تم حفظ المنتج.' });
    } catch {
      res.status(500).json({ error: 'تعذر حفظ بيانات المنتج.' });
    }
  });

  app.post('/api/product/rollback', async (_req, res) => {
    setNoStore(res);
    try {
      const restored = await lock.withLock('product-config', async () => rollbackFromBackup(CONFIG_PATH, BACKUP_PATH));
      return res.json({ success: true, message: 'تمت استعادة آخر نسخة احتياطية بنجاح.', data: restored });
    } catch (error) {
      if (error.code === 'NO_BACKUP') return res.status(404).json({ error: error.message });
      if (error.code === 'CORRUPT_BACKUP') return res.status(422).json({ error: error.message });
      return res.status(500).json({ error: 'تعذرت استعادة النسخة الاحتياطية.' });
    }
  });

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_IMAGE_BYTES },
    fileFilter: (_req, file, cb) => cb(null, imageTypes.has(file.mimetype)),
  });

  const reviewUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_REVIEW_SCREENSHOT_BYTES },
    fileFilter: (_req, file, cb) => cb(null, imageTypes.has(file.mimetype)),
  });

  app.post('/api/upload', (req, res) => upload.single('image')(req, res, async (err) => {
    setNoStore(res);
    if (err || !req.file) {
      return res.status(400).json({ error: 'ارفع صورة JPG أو PNG أو WebP بحجم أقصى 4MB، واختر خانة صحيحة.' });
    }
    const check = validateImageBuffer(req.file.buffer, { schema });
    if (!check.valid) return res.status(400).json({ error: check.error });

    const slot = Number(req.body?.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot >= ALLOWED_IMAGES.length) {
      return res.status(400).json({ error: 'رقم خانة الصورة غير صالح.' });
    }

    if (useSupabase) {
      const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
      if (slug && !validateSlug(slug, schema)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });
      try {
        const rowsResponse = slug
          ? await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}&select=data&limit=1`)
          : await supabaseRest('product_settings?id=eq.1&select=data&limit=1');
        const rows = await rowsResponse.json();
        if (!rowsResponse.ok || !rows?.[0]?.data) return res.status(502).json({ error: 'تعذرت قراءة بيانات المنتج.' });
        const data = rows[0].data;
        data.images = Array.isArray(data.images) ? data.images : [];
        if (slot > data.images.length || (slot === data.images.length && data.images.length >= schema.limits.maxImages)) {
          return res.status(400).json({ error: 'أضف الصور بالتتابع، والحد الأقصى 6 صور.' });
        }
        const c = supabaseConfig();
        const storagePath = `${crypto.randomUUID()}.${check.ext}`;
        const storageResponse = await fetch(`${c.url}/storage/v1/object/product-images/${storagePath}`, {
          method: 'POST',
          headers: supabaseServiceHeaders({ 'Content-Type': check.mime, 'x-upsert': 'false' }),
          body: req.file.buffer,
        });
        if (!storageResponse.ok) return res.status(502).json({ error: 'تعذر حفظ الصورة في Supabase Storage.' });

        const previous = data.images[slot] || {};
        const imageUrl = `${c.url}/storage/v1/object/public/product-images/${storagePath}`;
        data.images[slot] = { ...previous, src: imageUrl, storagePath };
        const saveResponse = slug
          ? await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ data, updated_at: new Date().toISOString() }),
            })
          : await supabaseRest('product_settings?on_conflict=id', {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }),
            });
        if (!saveResponse.ok) {
          await fetch(`${c.url}/storage/v1/object/product-images/${storagePath}`, { method: 'DELETE', headers: supabaseServiceHeaders() }).catch(() => {});
          return res.status(502).json({ error: 'تعذر تحديث بيانات المنتج بعد رفع الصورة.' });
        }
        if (slug && previous.storagePath && previous.storagePath !== storagePath) {
          try {
            if (!await isReferencedByAnyProduct(previous.storagePath)) {
              await fetch(`${c.url}/storage/v1/object/product-images/${encodeURIComponent(previous.storagePath)}`, {
                method: 'DELETE',
                headers: supabaseServiceHeaders(),
              }).catch(() => {});
            }
          } catch {}
        }
        return res.json({ success: true, path: imageUrl });
      } catch {
        return res.status(503).json({ error: 'تعذر الاتصال بخدمات Supabase.' });
      }
    }

    try {
      const savedPath = await lock.withLock('product-config', async () => {
        const { data } = readJsonWithFallback(CONFIG_PATH, { backupPath: BACKUP_PATH });
        data.images = Array.isArray(data.images) ? data.images : [];
        if (slot > data.images.length || (slot === data.images.length && data.images.length >= schema.limits.maxImages)) {
          const rangeError = new Error('أضف الصور بالتتابع، والحد الأقصى 6 صور.');
          rangeError.status = 400;
          throw rangeError;
        }
        const filename = ALLOWED_IMAGES[slot];
        const target = resolveContainedPath(IMAGES_DIR, filename);
        if (!target) {
          const pathError = new Error('مسار الصورة غير صالح.');
          pathError.status = 400;
          throw pathError;
        }
        writeBufferAtomic(target, req.file.buffer);
        const previous = data.images[slot] || {};
        data.images[slot] = { ...previous, src: `/images/${filename}` };
        writeJsonAtomic(CONFIG_PATH, data, { backupPath: BACKUP_PATH });
        return `/images/${filename}`;
      });
      return res.json({ success: true, path: savedPath });
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message || 'تعذر حفظ الصورة.' });
    }
  }));

  app.delete('/api/image', async (req, res) => {
    setNoStore(res);
    const index = Number(req.body?.index);
    if (!Number.isInteger(index) || index < 0 || index >= ALLOWED_IMAGES.length) {
      return res.status(400).json({ error: 'رقم الصورة غير صالح.' });
    }

    if (useSupabase) {
      const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
      if (slug && !validateSlug(slug, schema)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });
      try {
        const response = slug
          ? await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}&select=data&limit=1`)
          : await supabaseRest('product_settings?id=eq.1&select=data&limit=1');
        const rows = await response.json();
        if (!response.ok || !rows?.[0]?.data) return res.status(502).json({ error: 'تعذرت قراءة بيانات المنتج.' });
        const data = rows[0].data;
        data.images = Array.isArray(data.images) ? data.images : [];
        if (data.images.length <= schema.limits.minImages) return res.status(400).json({ error: 'يجب إبقاء صورتين على الأقل.' });
        if (index >= data.images.length) return res.status(404).json({ error: 'الصورة غير موجودة.' });
        const [removed] = data.images.splice(index, 1);
        const saved = slug
          ? await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ data, updated_at: new Date().toISOString() }),
            })
          : await supabaseRest('product_settings?on_conflict=id', {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }),
            });
        if (!saved.ok) return res.status(502).json({ error: 'تعذر حفظ حذف الصورة.' });
        const c = supabaseConfig();
        const storagePath = removed?.storagePath;
        if (slug && typeof storagePath === 'string' && /^[a-zA-Z0-9._-]{1,120}$/.test(storagePath)) {
          try {
            if (!await isReferencedByAnyProduct(storagePath)) {
              await fetch(`${c.url}/storage/v1/object/product-images/${encodeURIComponent(storagePath)}`, {
                method: 'DELETE',
                headers: supabaseServiceHeaders(),
              }).catch(() => {});
            }
          } catch {}
        }
        return res.json({ success: true });
      } catch {
        return res.status(503).json({ error: 'تعذر الاتصال بخدمات Supabase.' });
      }
    }

    try {
      await lock.withLock('product-config', async () => {
        const { data } = readJsonWithFallback(CONFIG_PATH, { backupPath: BACKUP_PATH });
        data.images = Array.isArray(data.images) ? data.images : [];
        if (data.images.length <= schema.limits.minImages) {
          const minErr = new Error('يجب إبقاء صورتين على الأقل.');
          minErr.status = 400;
          throw minErr;
        }
        if (index >= data.images.length) {
          const idxErr = new Error('رقم الصورة غير صالح.');
          idxErr.status = 400;
          throw idxErr;
        }
        const [removed] = data.images.splice(index, 1);
        writeJsonAtomic(CONFIG_PATH, data, { backupPath: BACKUP_PATH });

        const rawSrc = String(removed?.src || '');
        if (rawSrc.startsWith('/images/')) {
          const filename = rawSrc.slice('/images/'.length).split(/[?#]/)[0];
          const stillUsed = data.images.some((img) => String(img?.src || '').split(/[?#]/)[0] === `/images/${filename}`);
          if (!stillUsed && isAllowedLocalImageName(filename, schema)) {
            const target = resolveContainedPath(IMAGES_DIR, filename);
            if (target && fs.existsSync(target)) fs.unlinkSync(target);
          }
        }
      });
      return res.json({ success: true });
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message || 'تعذر حذف الصورة.' });
    }
  });

  app.post('/api/review-screenshot', (req, res) => reviewUpload.single('image')(req, res, async (err) => {
    setNoStore(res);
    if (err || !req.file) {
      return res.status(400).json({ error: 'ارفع صورة JPG أو PNG أو WebP صالحة بحجم أقصى 5MB.' });
    }
    const consentVal = String(req.body?.consentConfirmed || '').trim().toLowerCase();
    if (consentVal !== 'true' && consentVal !== '1') {
      return res.status(400).json({ error: 'يجب تأكيد الحصول على موافقة صاحب الرسالة قبل الرفع.' });
    }
    const sanitized = await sanitizeAndReencodeReviewImage(req.file.buffer, { schema });
    if (!sanitized.valid) return res.status(400).json({ error: sanitized.error });

    const published = String(req.body?.published ?? 'true').trim().toLowerCase() !== 'false';
    const alt = typeof req.body?.alt === 'string' ? req.body.alt.trim().slice(0, 200) : '';
    const storagePath = `review-${crypto.randomUUID()}.webp`;

    if (useSupabase) {
      const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
      if (slug && !validateSlug(slug, schema)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });
      try {
        const rowsResponse = slug
          ? await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}&select=data&limit=1`)
          : await supabaseRest('product_settings?id=eq.1&select=data&limit=1');
        const rows = await rowsResponse.json();
        if (!rowsResponse.ok || !rows?.[0]?.data) return res.status(502).json({ error: 'تعذرت قراءة بيانات المنتج.' });
        const data = rows[0].data;
        data.reviewScreenshots = Array.isArray(data.reviewScreenshots) ? data.reviewScreenshots : [];
        if (data.reviewScreenshots.length >= MAX_REVIEW_SCREENSHOTS) {
          return res.status(400).json({ error: `الحد الأقصى للقطات الآراء لكل منتج هو ${MAX_REVIEW_SCREENSHOTS} لقطة.` });
        }
        const c = supabaseConfig();
        const storageResponse = await fetch(`${c.url}/storage/v1/object/product-images/${storagePath}`, {
          method: 'POST',
          headers: supabaseServiceHeaders({ 'Content-Type': sanitized.mime, 'x-upsert': 'false' }),
          body: sanitized.buffer,
        });
        if (!storageResponse.ok) return res.status(502).json({ error: 'تعذر حفظ اللقطة في Supabase Storage.' });

        const nowIso = new Date().toISOString();
        const item = {
          id: crypto.randomUUID(),
          src: `${c.url}/storage/v1/object/public/product-images/${storagePath}`,
          storagePath,
          alt,
          published,
          consentConfirmed: true,
          consentConfirmedAt: nowIso,
          createdAt: nowIso,
        };
        data.reviewScreenshots.unshift(item);
        const saveResponse = slug
          ? await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ data, updated_at: nowIso }),
            })
          : await supabaseRest('product_settings?on_conflict=id', {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: JSON.stringify({ id: 1, data, updated_at: nowIso }),
            });
        if (!saveResponse.ok) {
          await fetch(`${c.url}/storage/v1/object/product-images/${storagePath}`, { method: 'DELETE', headers: supabaseServiceHeaders() }).catch(() => {});
          return res.status(502).json({ error: 'تعذر تحديث بيانات المنتج بعد رفع اللقطة.' });
        }
        return res.status(201).json({
          success: true,
          message: published ? 'تمت معالجة التغطية ورفع اللقطة ونشرها بنجاح.' : 'تمت معالجة التغطية وحفظ اللقطة كمخفية للمراجعة.',
          item,
          reviewScreenshots: data.reviewScreenshots,
        });
      } catch {
        return res.status(503).json({ error: 'تعذر الاتصال بخدمات Supabase.' });
      }
    }

    try {
      const result = await lock.withLock('product-config', async () => {
        const { data } = readJsonWithFallback(CONFIG_PATH, { backupPath: BACKUP_PATH });
        data.reviewScreenshots = Array.isArray(data.reviewScreenshots) ? data.reviewScreenshots : [];
        if (data.reviewScreenshots.length >= MAX_REVIEW_SCREENSHOTS) {
          throw Object.assign(new Error(`الحد الأقصى للقطات الآراء لكل منتج هو ${MAX_REVIEW_SCREENSHOTS} لقطة.`), { status: 400 });
        }
        const target = resolveContainedPath(IMAGES_DIR, storagePath);
        if (!target) throw Object.assign(new Error('مسار الصورة غير صالح.'), { status: 400 });
        writeBufferAtomic(target, sanitized.buffer);
        const nowIso = new Date().toISOString();
        const item = {
          id: crypto.randomUUID(),
          src: `/images/${storagePath}`,
          storagePath,
          alt,
          published,
          consentConfirmed: true,
          consentConfirmedAt: nowIso,
          createdAt: nowIso,
        };
        data.reviewScreenshots.unshift(item);
        writeJsonAtomic(CONFIG_PATH, data, { backupPath: BACKUP_PATH });
        return { item, reviewScreenshots: data.reviewScreenshots };
      });
      return res.status(201).json({
        success: true,
        message: published ? 'تمت معالجة التغطية ورفع اللقطة ونشرها بنجاح.' : 'تمت معالجة التغطية وحفظ اللقطة كمخفية للمراجعة.',
        ...result,
      });
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message || 'تعذر حفظ لقطة الرأي.' });
    }
  }));

  app.patch('/api/review-screenshot', async (req, res) => {
    setNoStore(res);
    const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
    if (!id || id.length > 80) return res.status(400).json({ error: 'معرّف اللقطة غير صالح.' });

    if (useSupabase) {
      const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
      if (slug && !validateSlug(slug, schema)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });
      try {
        const response = slug
          ? await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}&select=data&limit=1`)
          : await supabaseRest('product_settings?id=eq.1&select=data&limit=1');
        const rows = await response.json();
        if (!response.ok || !rows?.[0]?.data) return res.status(502).json({ error: 'تعذرت قراءة بيانات المنتج.' });
        const data = rows[0].data;
        data.reviewScreenshots = Array.isArray(data.reviewScreenshots) ? data.reviewScreenshots : [];
        const target = data.reviewScreenshots.find((item) => item && item.id === id);
        if (!target) return res.status(404).json({ error: 'اللقطة غير موجودة.' });
        if (req.body.published !== undefined) target.published = Boolean(req.body.published);
        if (typeof req.body.alt === 'string') target.alt = req.body.alt.trim().slice(0, 200);
        const saved = slug
          ? await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ data, updated_at: new Date().toISOString() }),
            })
          : await supabaseRest('product_settings?on_conflict=id', {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }),
            });
        if (!saved.ok) return res.status(502).json({ error: 'تعذر تحديث حالة اللقطة.' });
        return res.json({
          success: true,
          message: target.published ? 'تم نشر اللقطة في صفحة المنتج.' : 'تم إخفاء اللقطة عن صفحة المنتج.',
          item: target,
          reviewScreenshots: data.reviewScreenshots,
        });
      } catch {
        return res.status(503).json({ error: 'تعذر الاتصال بخدمات Supabase.' });
      }
    }

    try {
      const result = await lock.withLock('product-config', async () => {
        const { data } = readJsonWithFallback(CONFIG_PATH, { backupPath: BACKUP_PATH });
        data.reviewScreenshots = Array.isArray(data.reviewScreenshots) ? data.reviewScreenshots : [];
        const target = data.reviewScreenshots.find((item) => item && item.id === id);
        if (!target) throw Object.assign(new Error('اللقطة غير موجودة.'), { status: 404 });
        if (req.body.published !== undefined) target.published = Boolean(req.body.published);
        if (typeof req.body.alt === 'string') target.alt = req.body.alt.trim().slice(0, 200);
        writeJsonAtomic(CONFIG_PATH, data, { backupPath: BACKUP_PATH });
        return { item: target, reviewScreenshots: data.reviewScreenshots };
      });
      return res.json({
        success: true,
        message: result.item.published ? 'تم نشر اللقطة في صفحة المنتج.' : 'تم إخفاء اللقطة عن صفحة المنتج.',
        ...result,
      });
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message || 'تعذر تحديث اللقطة.' });
    }
  });

  app.delete('/api/review-screenshot', async (req, res) => {
    setNoStore(res);
    const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
    if (!id || id.length > 80) return res.status(400).json({ error: 'معرّف اللقطة غير صالح.' });

    if (useSupabase) {
      const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
      if (slug && !validateSlug(slug, schema)) return res.status(400).json({ error: 'رابط المنتج غير صالح.' });
      try {
        const response = slug
          ? await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}&select=data&limit=1`)
          : await supabaseRest('product_settings?id=eq.1&select=data&limit=1');
        const rows = await response.json();
        if (!response.ok || !rows?.[0]?.data) return res.status(502).json({ error: 'تعذرت قراءة بيانات المنتج.' });
        const data = rows[0].data;
        data.reviewScreenshots = Array.isArray(data.reviewScreenshots) ? data.reviewScreenshots : [];
        const idx = data.reviewScreenshots.findIndex((item) => item && item.id === id);
        if (idx === -1) return res.status(404).json({ error: 'اللقطة غير موجودة.' });
        const [removed] = data.reviewScreenshots.splice(idx, 1);
        const saved = slug
          ? await supabaseRest(`products?slug=eq.${encodeURIComponent(slug)}`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({ data, updated_at: new Date().toISOString() }),
            })
          : await supabaseRest('product_settings?on_conflict=id', {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: JSON.stringify({ id: 1, data, updated_at: new Date().toISOString() }),
            });
        if (!saved.ok) return res.status(502).json({ error: 'تعذر حفظ حذف اللقطة.' });
        const storagePath = removed?.storagePath;
        if (typeof storagePath === 'string' && isAllowedReviewScreenshotName(storagePath)) {
          try {
            const stillReferenced = slug ? await isReferencedByAnyProduct(storagePath) : false;
            if (!stillReferenced) {
              const c = supabaseConfig();
              await fetch(`${c.url}/storage/v1/object/product-images/${encodeURIComponent(storagePath)}`, {
                method: 'DELETE',
                headers: supabaseServiceHeaders(),
              }).catch(() => {});
            }
          } catch {}
        }
        return res.json({
          success: true,
          message: 'تم حذف اللقطة وإزالة ملفها من التخزين نهائياً.',
          reviewScreenshots: data.reviewScreenshots,
        });
      } catch {
        return res.status(503).json({ error: 'تعذر الاتصال بخدمات Supabase.' });
      }
    }

    try {
      const reviewScreenshots = await lock.withLock('product-config', async () => {
        const { data } = readJsonWithFallback(CONFIG_PATH, { backupPath: BACKUP_PATH });
        data.reviewScreenshots = Array.isArray(data.reviewScreenshots) ? data.reviewScreenshots : [];
        const idx = data.reviewScreenshots.findIndex((item) => item && item.id === id);
        if (idx === -1) throw Object.assign(new Error('اللقطة غير موجودة.'), { status: 404 });
        const [removed] = data.reviewScreenshots.splice(idx, 1);
        writeJsonAtomic(CONFIG_PATH, data, { backupPath: BACKUP_PATH });

        const storagePath = removed?.storagePath || String(removed?.src || '').replace(/^\/images\//, '').split(/[?#]/)[0];
        if (isAllowedReviewScreenshotName(storagePath)) {
          const stillUsed = data.reviewScreenshots.some((s) => s?.storagePath === storagePath);
          if (!stillUsed) {
            const target = resolveContainedPath(IMAGES_DIR, storagePath);
            if (target && fs.existsSync(target)) fs.unlinkSync(target);
          }
        }
        return data.reviewScreenshots;
      });
      return res.json({
        success: true,
        message: 'تم حذف اللقطة وإزالة ملفها من التخزين نهائياً.',
        reviewScreenshots,
      });
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message || 'تعذر حذف اللقطة.' });
    }
  });

  app.get('/api/shipping', async (_req, res) => {
    setNoStore(res);
    try {
      const settings = await shippingStore.loadSettings();
      const { credentials, source } = await shippingStore.loadCredentials();
      return res.json({
        settings,
        credentialsStatus: buildCredentialsStatus(credentials, source),
        presets: CARRIER_PRESETS,
      });
    } catch (error) {
      return res.status(error.status || 503).json({ error: error.message || 'تعذر تحميل إعدادات التوصيل.' });
    }
  });

  app.put('/api/shipping', async (req, res) => {
    setNoStore(res);
    try {
      const body = req.body || {};
      const payload = body.settings && typeof body.settings === 'object' ? body.settings : body;
      const check = validateShippingSettings(payload);
      if (!check.valid) return res.status(400).json({ error: check.error });

      const saved = await lock.withLock('shipping-config', async () => shippingStore.saveSettings(check.normalized));
      let credentialsStatus;
      if (body.credentials && typeof body.credentials === 'object') {
        const hasUpdate = Boolean(
          body.credentials.clear ||
          (typeof body.credentials.apiId === 'string' && body.credentials.apiId.trim() !== '') ||
          (typeof body.credentials.apiToken === 'string' && body.credentials.apiToken.trim() !== ''),
        );
        if (hasUpdate) {
          credentialsStatus = await lock.withLock('shipping-secrets', async () => shippingStore.saveCredentials({
            apiId: body.credentials.apiId,
            apiToken: body.credentials.apiToken,
            clear: Boolean(body.credentials.clear),
          }));
        }
      }
      if (!credentialsStatus) {
        const { credentials, source } = await shippingStore.loadCredentials();
        credentialsStatus = buildCredentialsStatus(credentials, source);
      }
      return res.json({
        success: true,
        message: 'تم حفظ إعدادات وأسعار التوصيل للـ 69 ولاية بنجاح.',
        settings: saved,
        credentialsStatus,
      });
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message || 'تعذر حفظ إعدادات التوصيل.' });
    }
  });

  app.post('/api/shipping/sync', async (req, res) => {
    setNoStore(res);
    try {
      const body = req.body || {};
      const currentSettings = await shippingStore.loadSettings();
      const carrier = typeof body.carrier === 'string' ? body.carrier : currentSettings.carrier;
      const originWilayaCode = Number(body.originWilayaCode || currentSettings.originWilayaCode || 24);
      const ecotrackBaseUrl = typeof body.ecotrackBaseUrl === 'string'
        ? body.ecotrackBaseUrl
        : currentSettings.ecotrackBaseUrl;

      let { credentials } = await shippingStore.loadCredentials();
      const overrideApiId = typeof body.apiId === 'string' && body.apiId.trim() ? body.apiId.trim() : '';
      const overrideApiToken = typeof body.apiToken === 'string' && body.apiToken.trim() ? body.apiToken.trim() : '';
      if (overrideApiId || overrideApiToken) {
        await lock.withLock('shipping-secrets', async () => shippingStore.saveCredentials({
          apiId: overrideApiId,
          apiToken: overrideApiToken,
        }));
        credentials = (await shippingStore.loadCredentials()).credentials;
      }

      const synced = await syncCarrierFees({
        carrier,
        originWilayaCode,
        ecotrackBaseUrl,
        credentials,
        currentWilayas: currentSettings.wilayas,
        ...(carrierFetch ? { fetchImpl: carrierFetch } : {}),
      });

      const updatedSettings = await lock.withLock('shipping-config', async () => shippingStore.saveSettings({
        ...currentSettings,
        carrier,
        carrierLabel: CARRIER_PRESETS[carrier]?.name || currentSettings.carrierLabel,
        originWilayaCode,
        ecotrackBaseUrl,
        lastSyncedAt: synced.syncedAt,
        wilayas: synced.wilayas,
      }));
      const { credentials: finalCreds, source } = await shippingStore.loadCredentials();

      return res.json({
        success: true,
        message: `تمت مزامنة أسعار ${synced.directMatches} ولاية مباشرة${synced.inheritedMatches ? ` وورثت ${synced.inheritedMatches} ولاية جديدة تسعيرة ولايتها الأم تلقائياً` : ''}.`,
        settings: updatedSettings,
        credentialsStatus: buildCredentialsStatus(finalCreds, source),
        directMatches: synced.directMatches,
        inheritedMatches: synced.inheritedMatches,
      });
    } catch (error) {
      return res.status(error.status || 502).json({ error: error.message || 'تعذرت مزامنة أسعار التوصيل.' });
    }
  });

  app.post('/api/shipping/dispatch', async (req, res) => {
    setNoStore(res);
    try {
      const body = req.body || {};
      const order = body.order && typeof body.order === 'object' ? body.order : null;
      if (!order) return res.status(400).json({ error: 'بيانات الطلب غير صالحة.' });

      const settings = await shippingStore.loadSettings();
      const { credentials } = await shippingStore.loadCredentials();
      const carrier = typeof body.carrier === 'string' && body.carrier ? body.carrier : settings.carrier;

      const dispatched = await dispatchOrderToCarrier({
        carrier,
        settings,
        credentials,
        order,
        ...(carrierFetch ? { fetchImpl: carrierFetch } : {}),
      });

      let sheetUpdated = false;
      try {
        const slug = typeof req.query?.slug === 'string' ? req.query.slug : '';
        const sheetTab = await readCurrentSheetTab(slug);
        await callSheet('update', {
          ...(Number.isInteger(Number(order.rowNumber)) && Number(order.rowNumber) >= 2 ? { rowNumber: Number(order.rowNumber) } : {}),
          ...(order.orderId ? { orderId: String(order.orderId).trim() } : {}),
          status: 'قيد التوصيل',
          carrier: dispatched.carrier,
          trackingCode: dispatched.tracking,
          ...(sheetTab ? { sheetTab } : {}),
        });
        sheetUpdated = true;
      } catch {}

      return res.json({
        success: true,
        message: `تم إرسال الطلب إلى ${CARRIER_PRESETS[dispatched.carrier]?.name || dispatched.carrier} بنجاح — رقم التتبع: ${dispatched.tracking}`,
        ...dispatched,
        sheetUpdated,
      });
    } catch (error) {
      return res.status(error.status || 502).json({ error: error.message || 'تعذر إرسال الطلب إلى شركة التوصيل.' });
    }
  });

  app.get('/api/security', async (_req, res) => {
    setNoStore(res);
    try {
      return res.json(await securityHandlers.getOverview());
    } catch (error) {
      return res.status(error.status || 503).json({ error: error.message || 'تعذر تحميل إعدادات الحماية.' });
    }
  });

  app.put('/api/security', async (req, res) => {
    setNoStore(res);
    try {
      return res.json(await securityHandlers.updateSettings(req.body || {}));
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message || 'تعذر حفظ إعدادات الحماية.' });
    }
  });

  app.post('/api/security/blacklist', async (req, res) => {
    setNoStore(res);
    try {
      return res.json(await securityHandlers.addBlacklist(req.body || {}));
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message || 'تعذر إضافة الرقم إلى القائمة السوداء.' });
    }
  });

  app.delete('/api/security/blacklist', async (req, res) => {
    setNoStore(res);
    try {
      const target = req.body?.phone || req.body?.id || req.query?.phone || req.query?.id || '';
      return res.json(await securityHandlers.removeBlacklist(target));
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message || 'تعذر إزالة الرقم من القائمة السوداء.' });
    }
  });

  app.post('/api/security/restore', async (req, res) => {
    setNoStore(res);
    try {
      return res.json(await securityHandlers.restoreBlockedOrder(req.body?.id || ''));
    } catch (error) {
      return res.status(error.status || 502).json({ error: error.message || 'تعذرت استعادة الطلب.' });
    }
  });

  app.delete('/api/security/blocked', async (req, res) => {
    setNoStore(res);
    try {
      const target = req.body?.id || req.query?.id || '';
      return res.json(await securityHandlers.deleteBlockedOrder(target));
    } catch (error) {
      return res.status(error.status || 500).json({ error: error.message || 'تعذر حذف الطلب المحظور.' });
    }
  });

  app.post('/api/assistant', async (req, res) => {
    setNoStore(res);
    try {
      res.json({ success: true, draft: await generateProductDraft(req.body) });
    } catch (error) {
      res.status(error.status || 502).json({ error: error.message || 'تعذر الاتصال بالمساعد.' });
    }
  });

  app.post('/api/publish', async (_req, res) => {
    setNoStore(res);
    const attempt = await lock.tryWithLock('git-publish', async () => {
      const publishPaths = ['src/config/product.json', 'src/config/shipping.json', 'src/config/getProduct.ts', 'public/images'];
      const { stdout: status } = await runGit(['status', '--porcelain', '--', ...publishPaths]);
      if (!status.trim()) {
        return { statusCode: 200, body: { success: false, message: 'لا توجد تغييرات في بيانات المنتج أو الصور للنشر.' } };
      }
      const { stdout: remotes } = await runGit(['remote']);
      if (!remotes.trim()) {
        return { statusCode: 400, body: { error: 'لا يوجد remote مربوط بمستودع صفحة الهبوط.' } };
      }
      await runGit(['add', '--', ...publishPaths]);
      await runGit(['commit', '--only', '-m', `تحديث المنتج من لوحة التحكم - ${new Date().toLocaleDateString('sv-SE')}`, '--', ...publishPaths]);
      await runGit(['push']);
      return { statusCode: 200, body: { success: true, message: 'سيظهر التحديث على موقعك خلال 1-2 دقيقة.' } };
    }).catch((error) => ({ error }));

    if (attempt && attempt.error) {
      const error = attempt.error;
      const output = `${error.message || ''} ${error.stderr || ''}`;
      if (error.code === 'ENOENT') return res.status(500).json({ error: 'Git غير مثبت أو غير متاح في PATH.' });
      if (/not a git repository/i.test(output)) return res.status(400).json({ error: 'مجلد صفحة الهبوط ليس مستودع Git.' });
      if (/no configured push destination|has no upstream branch|no remote/i.test(output)) {
        return res.status(400).json({ error: 'لا يوجد remote أو فرع نشر مهيأ.' });
      }
      if (/authentication failed|permission denied|could not read username|publickey/i.test(output)) {
        return res.status(403).json({ error: 'فشلت مصادقة GitHub. سجّل الدخول أو حدّث بيانات Git.' });
      }
      return res.status(500).json({ error: 'فشل النشر عبر Git. تحقق من اتصال المستودع ثم حاول مجدداً.' });
    }

    if (!attempt.acquired) {
      return res.status(409).json({ error: 'عملية نشر أخرى قيد التنفيذ حالياً. انتظر انتهاءها ثم حاول مجدداً.' });
    }
    return res.status(attempt.value.statusCode).json(attempt.value.body);
  });

  app.use(express.static(path.join(__dirname, 'public'), { index: false, dotfiles: 'deny' }));
  app.use('/preview-images', express.static(IMAGES_DIR, { dotfiles: 'deny' }));

  return {
    app,
    useSupabase,
    getSetupCode: () => firstSetupCode,
    cleanupTemps: () => {
      cleanupStaleTempFiles(path.dirname(CONFIG_PATH));
      cleanupStaleTempFiles(IMAGES_DIR);
      cleanupStaleTempFiles(path.dirname(AUTH_PATH));
    },
  };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT || 4000);
  const TLS_CONFIG_PATH = path.join(__dirname, '.dashboard-https.json');
  const TLS_PFX_PATH = path.join(__dirname, '.dashboard-server.pfx');
  const { app, useSupabase, getSetupCode, cleanupTemps } = createApp({ port: PORT });
  cleanupTemps();

  const tlsConfig = (() => {
    try {
      return JSON.parse(fs.readFileSync(TLS_CONFIG_PATH, 'utf8'));
    } catch {
      return null;
    }
  })();

  const setupCode = getSetupCode();
  const modeLabel = useSupabase ? 'Supabase (متعدد المنتجات)' : 'ملف محلي product.json';
  if (tlsConfig && fs.existsSync(TLS_PFX_PATH)) {
    const server = https.createServer({ pfx: fs.readFileSync(TLS_PFX_PATH), passphrase: tlsConfig.passphrase }, app);
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`لوحة التحكم الآمنة: https://${os.hostname()}.local:${PORT} — وضع البيانات: ${modeLabel}`);
      if (setupCode) console.log(`رمز إعداد حساب المسؤول لمرة واحدة: ${setupCode}`);
    });
  } else {
    app.listen(PORT, '127.0.0.1', () => {
      console.log(`لوحة التحكم المحلية: http://localhost:${PORT} — وضع البيانات: ${modeLabel}`);
      if (setupCode) console.log(`رمز إعداد حساب المسؤول لمرة واحدة: ${setupCode}`);
    });
  }
}

module.exports = { createApp, findMissingLocalImages, privateIp, sameOrigin };
