const fs = require('fs');
const { parseSupabaseError, rest } = require('./supabase');
const { readJsonWithFallback, writeJsonAtomic } = require('./atomic-fs');
const { buildDefaultShippingSettings } = require('./wilayas-dz');
const { buildCredentialsStatus, normalizeShippingSettings } = require('./shipping');

function readEnvCredentials() {
  const apiId = String(process.env.CARRIER_API_ID || '').trim();
  const apiToken = String(process.env.CARRIER_API_TOKEN || '').trim();
  if (!apiId && !apiToken) return null;
  return { apiId, apiToken };
}

function readLocalJson(filePath, backupPath) {
  try {
    if (!fs.existsSync(filePath) && (!backupPath || !fs.existsSync(backupPath))) {
      return null;
    }
    const { data } = readJsonWithFallback(filePath, { backupPath, logger: { warn() {} } });
    return data;
  } catch {
    return null;
  }
}

function createShippingStore({
  useSupabase = false,
  shippingPath,
  shippingBackupPath,
  secretsPath,
  supabaseRest = rest,
} = {}) {
  async function loadSettings() {
    if (useSupabase) {
      let response;
      try {
        response = await supabaseRest('shipping_settings?id=eq.1&select=data&limit=1');
      } catch (err) {
        const netErr = new Error(err?.name === 'TimeoutError'
          ? 'انتهت مهلة الاتصال بـ Supabase أثناء تحميل إعدادات التوصيل.'
          : 'تعذر الاتصال بـ Supabase لتحميل إعدادات التوصيل.');
        netErr.status = 503;
        throw netErr;
      }
      const rows = await response.json().catch(() => null);
      if (!response.ok) {
        const code = String(rows?.code || '');
        if (response.status === 404 || code === 'PGRST205' || code === '42P01') {
          throw Object.assign(
            new Error('جدول shipping_settings غير موجود في Supabase. شغّل ملف supabase/schema.sql المحدّث في SQL Editor أولاً.'),
            { status: 503 },
          );
        }
        throw parseSupabaseError(response, rows, 'تعذر تحميل إعدادات التوصيل من Supabase.');
      }
      if (rows?.[0]?.data && Object.keys(rows[0].data).length) {
        return normalizeShippingSettings(rows[0].data);
      }
      return buildDefaultShippingSettings(24);
    }
    const local = shippingPath ? readLocalJson(shippingPath, shippingBackupPath) : null;
    return local ? normalizeShippingSettings(local) : buildDefaultShippingSettings(24);
  }

  async function saveSettings(settings) {
    const normalized = normalizeShippingSettings(settings);
    if (useSupabase) {
      const response = await supabaseRest('shipping_settings?on_conflict=id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          id: 1,
          data: normalized,
          updated_at: new Date().toISOString(),
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        if (response.status === 404 || body?.code === 'PGRST205' || body?.code === '42P01') {
          throw Object.assign(
            new Error('جدول shipping_settings غير موجود في Supabase. شغّل ملف supabase/schema.sql المحدّث في SQL Editor أولاً.'),
            { status: 503 },
          );
        }
        throw parseSupabaseError(response, body, 'تعذر حفظ إعدادات التوصيل في Supabase.');
      }
      return normalized;
    }
    writeJsonAtomic(shippingPath, normalized, { backupPath: shippingBackupPath });
    return normalized;
  }

  async function loadCredentials() {
    if (useSupabase) {
      try {
        const response = await supabaseRest('shipping_credentials?id=eq.1&select=api_id,api_token&limit=1');
        const rows = await response.json().catch(() => null);
        if (response.ok && rows?.[0]) {
          const apiId = String(rows[0].api_id || '').trim();
          const apiToken = String(rows[0].api_token || '').trim();
          if (apiId || apiToken) {
            return { credentials: { apiId, apiToken }, source: 'supabase' };
          }
        }
      } catch {}
      const env = readEnvCredentials();
      if (env) return { credentials: env, source: 'env' };
      return { credentials: { apiId: '', apiToken: '' }, source: 'none' };
    }

    if (secretsPath) {
      const stored = readLocalJson(secretsPath);
      if (stored && typeof stored === 'object') {
        const apiId = String(stored.apiId || '').trim();
        const apiToken = String(stored.apiToken || '').trim();
        if (apiId || apiToken) {
          return { credentials: { apiId, apiToken }, source: 'local' };
        }
      }
    }
    const env = readEnvCredentials();
    if (env) return { credentials: env, source: 'env' };
    return { credentials: { apiId: '', apiToken: '' }, source: 'none' };
  }

  async function saveCredentials({ apiId, apiToken, clear = false }) {
    const existing = await loadCredentials();
    const next = clear
      ? { apiId: '', apiToken: '' }
      : {
          apiId: apiId !== undefined && String(apiId).trim() !== ''
            ? String(apiId).trim().slice(0, 256)
            : existing.credentials.apiId,
          apiToken: apiToken !== undefined && String(apiToken).trim() !== ''
            ? String(apiToken).trim().slice(0, 512)
            : existing.credentials.apiToken,
        };

    if (useSupabase) {
      const response = await supabaseRest('shipping_credentials?on_conflict=id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          id: 1,
          api_id: next.apiId,
          api_token: next.apiToken,
          updated_at: new Date().toISOString(),
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        if (response.status === 404 || body?.code === 'PGRST205' || body?.code === '42P01') {
          throw Object.assign(
            new Error('جدول shipping_credentials غير موجود في Supabase. شغّل supabase/schema.sql المحدّث أولاً.'),
            { status: 503 },
          );
        }
        throw parseSupabaseError(response, body, 'تعذر حفظ مفاتيح شركة التوصيل في Supabase.');
      }
      return buildCredentialsStatus(next, next.apiId || next.apiToken ? 'supabase' : 'none');
    }

    if (secretsPath) {
      writeJsonAtomic(secretsPath, { ...next, updatedAt: new Date().toISOString() }, { pretty: false });
    }
    return buildCredentialsStatus(next, next.apiId || next.apiToken ? 'local' : 'none');
  }

  return {
    loadCredentials,
    loadSettings,
    saveCredentials,
    saveSettings,
  };
}

module.exports = { createShippingStore };
