const crypto = require('crypto');
const fs = require('fs');
const { parseSupabaseError, rest } = require('./supabase');
const { readJsonWithFallback, writeJsonAtomic } = require('./atomic-fs');
const {
  defaultSecuritySettings,
  extractPublicSecurityConfig,
  normalizePhone,
  normalizeSecuritySettings,
} = require('./anti-fraud');

function maskSecret(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (s.length <= 6) return '••••••';
  return `${s.slice(0, 3)}••••${s.slice(-3)}`;
}

function readLocalJson(filePath, fallback) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    const { data } = readJsonWithFallback(filePath, { logger: { warn() {} } });
    return data;
  } catch {
    return fallback;
  }
}

function generateSecret() {
  return crypto.randomBytes(32).toString('hex');
}

function createSecurityStore({
  useSupabase = false,
  configPath,
  blacklistPath,
  blockedOrdersPath,
  signalsPath,
  supabaseRest = rest,
} = {}) {
  async function loadConfigAndSecrets() {
    if (useSupabase) {
      let res;
      try {
        res = await supabaseRest(
          'security_config?id=eq.1&select=settings,hmac_secret,ip_hash_secret,turnstile_secret_key&limit=1',
        );
      } catch (err) {
        const netErr = new Error(err?.name === 'TimeoutError'
          ? 'انتهت مهلة الاتصال بـ Supabase أثناء تحميل إعدادات الحماية.'
          : 'تعذر الاتصال بـ Supabase لتحميل إعدادات الحماية.');
        netErr.status = 503;
        throw netErr;
      }
      const rows = await res.json().catch(() => null);
      if (!res.ok) {
        const code = String(rows?.code || '');
        if (res.status === 404 || code === 'PGRST205' || code === '42P01') {
          throw Object.assign(
            new Error('جداول الحماية غير موجودة في Supabase. شغّل أحدث ملف supabase/schema.sql في SQL Editor أولاً.'),
            { status: 503 },
          );
        }
        throw parseSupabaseError(res, rows, 'تعذر تحميل إعدادات الحماية من Supabase.');
      }
      if (rows?.[0]) {
        const row = rows[0];
        const settings = normalizeSecuritySettings(row.settings);
        const secrets = {
          hmacSecret: String(row.hmac_secret || process.env.ORDER_HMAC_SECRET || '').trim(),
          ipHashSecret: String(row.ip_hash_secret || process.env.IP_HASH_SECRET || '').trim(),
          turnstileSecretKey: String(row.turnstile_secret_key || process.env.TURNSTILE_SECRET_KEY || '').trim(),
        };
        return { settings, secrets, persisted: true };
      }
      const defaults = defaultSecuritySettings();
      return {
        settings: defaults,
        secrets: {
          hmacSecret: String(process.env.ORDER_HMAC_SECRET || '').trim(),
          ipHashSecret: String(process.env.IP_HASH_SECRET || '').trim(),
          turnstileSecretKey: String(process.env.TURNSTILE_SECRET_KEY || '').trim(),
        },
        persisted: false,
      };
    }

    const stored = readLocalJson(configPath, null);
    if (stored && typeof stored === 'object') {
      const settings = normalizeSecuritySettings(stored.settings);
      let hmacSecret = String(stored.secrets?.hmacSecret || process.env.ORDER_HMAC_SECRET || '').trim();
      let ipHashSecret = String(stored.secrets?.ipHashSecret || process.env.IP_HASH_SECRET || '').trim();
      let dirty = false;
      if (!hmacSecret) { hmacSecret = generateSecret(); dirty = true; }
      if (!ipHashSecret) { ipHashSecret = generateSecret(); dirty = true; }
      const secrets = {
        hmacSecret,
        ipHashSecret,
        turnstileSecretKey: String(stored.secrets?.turnstileSecretKey || process.env.TURNSTILE_SECRET_KEY || '').trim(),
      };
      if (dirty && configPath) {
        writeJsonAtomic(configPath, { settings, secrets, updatedAt: new Date().toISOString() }, { pretty: false });
      }
      return { settings, secrets, persisted: true };
    }

    const settings = defaultSecuritySettings();
    const secrets = {
      hmacSecret: String(process.env.ORDER_HMAC_SECRET || '').trim() || generateSecret(),
      ipHashSecret: String(process.env.IP_HASH_SECRET || '').trim() || generateSecret(),
      turnstileSecretKey: String(process.env.TURNSTILE_SECRET_KEY || '').trim(),
    };
    if (configPath) {
      writeJsonAtomic(configPath, { settings, secrets, updatedAt: new Date().toISOString() }, { pretty: false });
    }
    return { settings, secrets, persisted: true };
  }

  async function saveConfigAndSecrets({ settings: rawSettings, turnstileSecretKey, clearTurnstileSecret = false } = {}) {
    const current = await loadConfigAndSecrets();
    const settings = normalizeSecuritySettings(rawSettings ?? current.settings);
    const nextSecrets = {
      hmacSecret: current.secrets.hmacSecret || generateSecret(),
      ipHashSecret: current.secrets.ipHashSecret || generateSecret(),
      turnstileSecretKey: clearTurnstileSecret
        ? ''
        : (typeof turnstileSecretKey === 'string' && turnstileSecretKey.trim() !== ''
            ? turnstileSecretKey.trim().slice(0, 256)
            : current.secrets.turnstileSecretKey),
    };

    if (useSupabase) {
      const res = await supabaseRest('security_config?on_conflict=id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          id: 1,
          settings,
          hmac_secret: nextSecrets.hmacSecret,
          ip_hash_secret: nextSecrets.ipHashSecret,
          turnstile_secret_key: nextSecrets.turnstileSecretKey,
          updated_at: new Date().toISOString(),
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        if (res.status === 404 || body?.code === 'PGRST205' || body?.code === '42P01') {
          throw Object.assign(
            new Error('جداول الحماية غير موجودة في قاعدة البيانات. شغّل أحدث ملف supabase/schema.sql في Supabase SQL Editor أولاً.'),
            { status: 503 },
          );
        }
        throw parseSupabaseError(res, body, 'تعذر حفظ إعدادات الحماية في Supabase.');
      }
      // Sync ONLY public Turnstile config (never thresholds/mode/layers/secrets!)
      const pub = extractPublicSecurityConfig(settings);
      const pubRes = await supabaseRest('security_public_config?on_conflict=id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          id: 1,
          turnstile_enabled: pub.turnstileEnabled,
          turnstile_site_key: pub.turnstileSiteKey,
          updated_at: new Date().toISOString(),
        }),
      });
      if (!pubRes.ok) {
        const pubBody = await pubRes.json().catch(() => null);
        throw parseSupabaseError(pubRes, pubBody, 'تم حفظ الإعدادات الخاصة لكن تعذرت مزامنة جدول security_public_config (Turnstile).');
      }
      return { settings, secretsStatus: buildSecretsStatus(nextSecrets) };
    }

    if (configPath) {
      writeJsonAtomic(configPath, { settings, secrets: nextSecrets, updatedAt: new Date().toISOString() }, { pretty: false });
    }
    return { settings, secretsStatus: buildSecretsStatus(nextSecrets) };
  }

  function buildSecretsStatus(secrets) {
    return {
      hasHmacSecret: Boolean(secrets?.hmacSecret),
      hasIpHashSecret: Boolean(secrets?.ipHashSecret),
      hasTurnstileSecret: Boolean(secrets?.turnstileSecretKey),
      turnstileSecretMasked: maskSecret(secrets?.turnstileSecretKey),
    };
  }

  async function listBlacklist() {
    if (useSupabase) {
      const res = await supabaseRest('security_blacklist?select=id,phone,reason,created_at&order=created_at.desc&limit=500');
      const rows = await res.json().catch(() => null);
      if (!res.ok) throw parseSupabaseError(res, rows, 'تعذر تحميل القائمة السوداء من Supabase.');
      return Array.isArray(rows) ? rows : [];
    }
    const stored = readLocalJson(blacklistPath, { items: [] });
    return Array.isArray(stored?.items) ? stored.items : [];
  }

  async function addToBlacklist({ phone, reason = 'حظر يدوي من لوحة التحكم' } = {}) {
    const cleanPhone = normalizePhone(phone);
    if (!cleanPhone || !/^0[567]\d{8}$/.test(cleanPhone)) {
      throw Object.assign(new Error('أدخل رقم هاتف جزائري صالحاً للحظر (يبدأ بـ 05 أو 06 أو 07).'), { status: 400 });
    }
    const cleanReason = String(reason || 'حظر يدوي من لوحة التحكم').trim().slice(0, 200);

    if (useSupabase) {
      const res = await supabaseRest('security_blacklist?on_conflict=phone', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({ phone: cleanPhone, reason: cleanReason }),
      });
      const rows = await res.json().catch(() => null);
      if (!res.ok) throw Object.assign(new Error('تعذر إضافة الرقم إلى القائمة السوداء.'), { status: 502 });
      return rows?.[0] || { phone: cleanPhone, reason: cleanReason };
    }

    const list = await listBlacklist();
    const existingIdx = list.findIndex((item) => item.phone === cleanPhone);
    const entry = {
      id: existingIdx >= 0 ? list[existingIdx].id : crypto.randomUUID(),
      phone: cleanPhone,
      reason: cleanReason,
      created_at: new Date().toISOString(),
    };
    if (existingIdx >= 0) list[existingIdx] = entry;
    else list.unshift(entry);
    if (blacklistPath) writeJsonAtomic(blacklistPath, { items: list }, { pretty: true });
    return entry;
  }

  async function removeFromBlacklist(phoneOrId) {
    const target = String(phoneOrId || '').trim();
    if (!target) throw Object.assign(new Error('حدّد الرقم المراد إزالته.'), { status: 400 });
    const cleanPhone = normalizePhone(target);

    if (useSupabase) {
      const query = /^0[567]\d{8}$/.test(cleanPhone)
        ? `security_blacklist?phone=eq.${encodeURIComponent(cleanPhone)}`
        : `security_blacklist?id=eq.${encodeURIComponent(target)}`;
      const res = await supabaseRest(query, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      if (!res.ok) throw Object.assign(new Error('تعذر إزالة الرقم من القائمة السوداء.'), { status: 502 });
      return { success: true };
    }

    const list = await listBlacklist();
    const next = list.filter((item) => item.id !== target && item.phone !== cleanPhone);
    if (blacklistPath) writeJsonAtomic(blacklistPath, { items: next }, { pretty: true });
    return { success: true };
  }

  async function checkBlacklist({ phone }) {
    const cleanPhone = normalizePhone(phone);
    if (!cleanPhone) return { blocked: false };
    if (useSupabase) {
      const res = await supabaseRest(
        `security_blacklist?phone=eq.${encodeURIComponent(cleanPhone)}&select=phone,reason&limit=1`,
      );
      if (!res.ok) throw new Error(`Blacklist lookup failed (HTTP ${res.status})`);
      const rows = await res.json().catch(() => null);
      if (rows?.[0]) return { blocked: true, reason: rows[0].reason || 'الرقم مدرج في القائمة السوداء اليدوية' };
      return { blocked: false };
    }
    const list = await listBlacklist();
    const found = list.find((item) => item.phone === cleanPhone);
    if (found) return { blocked: true, reason: found.reason || 'الرقم مدرج في القائمة السوداء اليدوية' };
    return { blocked: false };
  }

  async function listBlockedOrders() {
    if (useSupabase) {
      const res = await supabaseRest('blocked_orders?select=*&order=created_at.desc&limit=200');
      const rows = await res.json().catch(() => null);
      if (!res.ok) throw parseSupabaseError(res, rows, 'تعذر تحميل قائمة الطلبات المحظورة من Supabase.');
      return Array.isArray(rows) ? rows : [];
    }
    const stored = readLocalJson(blockedOrdersPath, { items: [] });
    return Array.isArray(stored?.items) ? stored.items : [];
  }

  async function addBlockedOrder(record) {
    const entry = {
      id: record.id || crypto.randomUUID(),
      created_at: record.created_at || new Date().toISOString(),
      slug: String(record.slug || ''),
      sheet_tab: String(record.sheet_tab || 'Orders'),
      customer_name: String(record.customer_name || ''),
      phone: normalizePhone(record.phone),
      city: String(record.city || ''),
      address: String(record.address || ''),
      product: String(record.product || ''),
      quantity: Number(record.quantity || 1),
      delivery_type: String(record.delivery_type || 'home'),
      shipping_fee: Number(record.shipping_fee || 0),
      total: Number(record.total || 0),
      block_reason: String(record.block_reason || 'محظور للمراجعة'),
      risk_score: Number(record.risk_score || 0),
      risk_reasons: Array.isArray(record.risk_reasons) ? record.risk_reasons : [],
      ip_hash: String(record.ip_hash || ''),
      status: 'quarantined',
      order_payload: record.order_payload || {},
    };

    if (useSupabase) {
      const res = await supabaseRest('blocked_orders', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(entry),
      });
      const rows = await res.json().catch(() => null);
      if (!res.ok) throw Object.assign(new Error('تعذر حفظ الطلب في قائمة المحظورة.'), { status: 502 });
      return rows?.[0] || entry;
    }

    const list = await listBlockedOrders();
    list.unshift(entry);
    if (list.length > 500) list.length = 500;
    if (blockedOrdersPath) writeJsonAtomic(blockedOrdersPath, { items: list }, { pretty: true });
    return entry;
  }

  async function getBlockedOrderById(id) {
    const cleanId = String(id || '').trim();
    if (!cleanId) return null;
    if (useSupabase) {
      const res = await supabaseRest(`blocked_orders?id=eq.${encodeURIComponent(cleanId)}&select=*&limit=1`);
      const rows = await res.json().catch(() => null);
      return res.ok && rows?.[0] ? rows[0] : null;
    }
    const list = await listBlockedOrders();
    return list.find((item) => item.id === cleanId) || null;
  }

  async function claimBlockedOrderForRestore(id) {
    const cleanId = String(id || '').trim();
    if (!cleanId) throw Object.assign(new Error('معرّف الطلب المحظور غير صالح.'), { status: 400 });
    if (useSupabase) {
      const res = await supabaseRest(
        `blocked_orders?id=eq.${encodeURIComponent(cleanId)}&status=eq.quarantined`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ status: 'restoring' }),
        },
      );
      if (!res.ok) throw Object.assign(new Error('تعذر قفل الطلب للاستعادة في قاعدة البيانات.'), { status: 502 });
      const rows = await res.json().catch(() => null);
      if (!Array.isArray(rows) || !rows.length) {
        const existing = await getBlockedOrderById(cleanId);
        if (!existing) throw Object.assign(new Error('الطلب المحظور غير موجود.'), { status: 404 });
        throw Object.assign(new Error('تمت استعادة هذا الطلب مسبقاً أو جارٍ إرساله حالياً.'), { status: 409 });
      }
      return rows[0];
    }

    const list = await listBlockedOrders();
    const target = list.find((item) => item.id === cleanId);
    if (!target) throw Object.assign(new Error('الطلب المحظور غير موجود.'), { status: 404 });
    if (target.status !== 'quarantined') {
      throw Object.assign(new Error('تمت استعادة هذا الطلب مسبقاً أو جارٍ إرساله حالياً.'), { status: 409 });
    }
    target.status = 'restoring';
    if (blockedOrdersPath) writeJsonAtomic(blockedOrdersPath, { items: list }, { pretty: true });
    return { ...target };
  }

  async function updateBlockedOrderStatus(id, status) {
    const cleanId = String(id || '').trim();
    if (!cleanId) throw Object.assign(new Error('معرّف الطلب المحظور غير صالح.'), { status: 400 });
    if (useSupabase) {
      const res = await supabaseRest(`blocked_orders?id=eq.${encodeURIComponent(cleanId)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw Object.assign(new Error('تعذر تحديث حالة الطلب المحظور.'), { status: 502 });
      return { success: true };
    }
    const list = await listBlockedOrders();
    const target = list.find((item) => item.id === cleanId);
    if (target) target.status = status;
    if (blockedOrdersPath) writeJsonAtomic(blockedOrdersPath, { items: list }, { pretty: true });
    return { success: true };
  }

  async function deleteBlockedOrder(id) {
    const cleanId = String(id || '').trim();
    if (!cleanId) throw Object.assign(new Error('معرّف الطلب المحظور غير صالح.'), { status: 400 });
    if (useSupabase) {
      const res = await supabaseRest(`blocked_orders?id=eq.${encodeURIComponent(cleanId)}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
      });
      if (!res.ok) throw Object.assign(new Error('تعذر حذف الطلب المحظور.'), { status: 502 });
      return { success: true };
    }
    const list = await listBlockedOrders();
    const next = list.filter((item) => item.id !== cleanId);
    if (blockedOrdersPath) writeJsonAtomic(blockedOrdersPath, { items: next }, { pretty: true });
    return { success: true };
  }

  async function countSignals({ phone, ipHash, now = Date.now() }) {
    const cleanPhone = normalizePhone(phone);
    const hourAgo = now - 60 * 60 * 1000;
    const dayAgo = now - 24 * 60 * 60 * 1000;

    if (useSupabase) {
      const dayIso = new Date(dayAgo).toISOString();
      const [ipRes, phoneRes] = await Promise.all([
        ipHash
          ? supabaseRest(`order_signals?ip_hash=eq.${encodeURIComponent(ipHash)}&created_at=gte.${encodeURIComponent(new Date(hourAgo).toISOString())}&select=id`)
          : Promise.resolve({ ok: true, json: async () => [] }),
        cleanPhone
          ? supabaseRest(`order_signals?phone=eq.${encodeURIComponent(cleanPhone)}&created_at=gte.${encodeURIComponent(dayIso)}&select=id`)
          : Promise.resolve({ ok: true, json: async () => [] }),
      ]);
      if (!ipRes.ok || !phoneRes.ok) throw new Error('Signal query failed');
      const ipRows = await ipRes.json().catch(() => []);
      const phoneRows = await phoneRes.json().catch(() => []);
      return {
        ipHitsLastHour: Array.isArray(ipRows) ? ipRows.length : 0,
        phoneHitsLastDay: Array.isArray(phoneRows) ? phoneRows.length : 0,
      };
    }

    const stored = readLocalJson(signalsPath, { items: [] });
    const list = Array.isArray(stored?.items) ? stored.items : [];
    const valid = list.filter((s) => Number(s.ts) >= dayAgo);
    const ipHitsLastHour = ipHash ? valid.filter((s) => s.ipHash === ipHash && Number(s.ts) >= hourAgo).length : 0;
    const phoneHitsLastDay = cleanPhone ? valid.filter((s) => s.phone === cleanPhone && Number(s.ts) >= dayAgo).length : 0;
    return { ipHitsLastHour, phoneHitsLastDay };
  }

  async function recordSignal({ phone, ipHash, now = Date.now() }) {
    const cleanPhone = normalizePhone(phone);
    if (useSupabase) {
      await supabaseRest('order_signals', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          phone: cleanPhone,
          ip_hash: String(ipHash || ''),
          created_at: new Date(now).toISOString(),
        }),
      }).catch(() => {});
      return;
    }
    const dayAgo = now - 24 * 60 * 60 * 1000;
    const stored = readLocalJson(signalsPath, { items: [] });
    const list = Array.isArray(stored?.items) ? stored.items : [];
    const pruned = list.filter((s) => Number(s.ts) >= dayAgo);
    pruned.push({ phone: cleanPhone, ipHash: String(ipHash || ''), ts: now });
    if (pruned.length > 5000) pruned.splice(0, pruned.length - 5000);
    if (signalsPath) writeJsonAtomic(signalsPath, { items: pruned }, { pretty: false });
  }

  return {
    addBlockedOrder,
    addToBlacklist,
    buildSecretsStatus,
    checkBlacklist,
    claimBlockedOrderForRestore,
    countSignals,
    deleteBlockedOrder,
    getBlockedOrderById,
    listBlacklist,
    listBlockedOrders,
    loadConfigAndSecrets,
    recordSignal,
    removeFromBlacklist,
    saveConfigAndSecrets,
    updateBlockedOrderStatus,
  };
}

module.exports = { createSecurityStore };
