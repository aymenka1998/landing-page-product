const crypto = require('crypto');

const DEFAULT_LAYERS = {
  hmacTiming: true,
  honeypot: true,
  rateSignals: true,
  patternHeuristics: true,
  manualBlacklist: true,
  turnstile: false,
};

function defaultSecuritySettings() {
  return {
    version: 1,
    mode: 'monitor', // 'monitor' (default: log risk only, manual blacklist active) | 'enforce'
    layers: { ...DEFAULT_LAYERS },
    minFillMs: 2500,
    tokenTtlMs: 2 * 60 * 60 * 1000, // 2 hours
    ipHourlyWarnThreshold: 3,
    phoneDailyWarnThreshold: 2,
    enforceBlockThreshold: 75,
    turnstileSiteKey: '',
  };
}

function normalizeSecuritySettings(raw) {
  const base = defaultSecuritySettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const layersIn = raw.layers && typeof raw.layers === 'object' ? raw.layers : {};
  const clampInt = (v, min, max, fallback) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };

  return {
    version: 1,
    mode: raw.mode === 'enforce' ? 'enforce' : 'monitor',
    layers: {
      hmacTiming: layersIn.hmacTiming === undefined ? base.layers.hmacTiming : Boolean(layersIn.hmacTiming),
      honeypot: layersIn.honeypot === undefined ? base.layers.honeypot : Boolean(layersIn.honeypot),
      rateSignals: layersIn.rateSignals === undefined ? base.layers.rateSignals : Boolean(layersIn.rateSignals),
      patternHeuristics: layersIn.patternHeuristics === undefined ? base.layers.patternHeuristics : Boolean(layersIn.patternHeuristics),
      manualBlacklist: layersIn.manualBlacklist === undefined ? base.layers.manualBlacklist : Boolean(layersIn.manualBlacklist),
      turnstile: layersIn.turnstile === undefined ? base.layers.turnstile : Boolean(layersIn.turnstile),
    },
    minFillMs: clampInt(raw.minFillMs, 500, 30000, base.minFillMs),
    tokenTtlMs: clampInt(raw.tokenTtlMs, 60000, 24 * 60 * 60 * 1000, base.tokenTtlMs),
    ipHourlyWarnThreshold: clampInt(raw.ipHourlyWarnThreshold, 1, 100, base.ipHourlyWarnThreshold),
    phoneDailyWarnThreshold: clampInt(raw.phoneDailyWarnThreshold, 1, 50, base.phoneDailyWarnThreshold),
    enforceBlockThreshold: clampInt(raw.enforceBlockThreshold, 40, 100, base.enforceBlockThreshold),
    turnstileSiteKey: typeof raw.turnstileSiteKey === 'string' ? raw.turnstileSiteKey.trim().slice(0, 128) : '',
  };
}

// Public-safe projection: NEVER exposes mode, thresholds, layers, or secrets.
// Only exposes whether Turnstile widget should load and its public site key.
function extractPublicSecurityConfig(settings) {
  const s = normalizeSecuritySettings(settings);
  const siteKey = s.turnstileSiteKey || '';
  return {
    turnstileEnabled: Boolean(s.layers.turnstile && siteKey),
    turnstileSiteKey: s.layers.turnstile ? siteKey : '',
  };
}

function normalizePhone(raw) {
  const ascii = String(raw || '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
  let digits = ascii.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('002130') && digits.length === 15) return '0' + digits.slice(6);
  if (digits.startsWith('00213') && digits.length === 14) return '0' + digits.slice(5);
  if (digits.startsWith('2130') && digits.length === 13) return '0' + digits.slice(4);
  if (digits.startsWith('213') && digits.length === 12) return '0' + digits.slice(3);
  if (digits.length === 9 && /^[567]\d{8}$/.test(digits)) return '0' + digits;
  return digits;
}

function normalizeIp(raw) {
  const first = String(raw || '').split(',')[0].trim();
  if (!first) return '';
  return first.replace(/^::ffff:/i, '').split('%')[0].toLowerCase();
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// IP fingerprint MUST use HMAC-SHA256 with a server-only secret key (never plain SHA-256).
function hashIpHmac(rawIp, ipHashSecret) {
  const ip = normalizeIp(rawIp);
  const secret = String(ipHashSecret || '').trim();
  if (!ip) return '';
  if (!secret) {
    throw new Error('IP HMAC secret key is required.');
  }
  return crypto.createHmac('sha256', secret).update(ip).digest('hex');
}

function createFormToken({ secret, now = Date.now(), slug = '' } = {}) {
  const key = String(secret || '').trim();
  if (!key) throw new Error('Form HMAC secret key is required.');
  const payload = {
    iat: Number(now),
    slug: String(slug || '').slice(0, 100),
    nonce: crypto.randomBytes(8).toString('hex'),
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyFormToken({
  token,
  secret,
  now = Date.now(),
  minFillMs = 2500,
  ttlMs = 2 * 60 * 60 * 1000,
} = {}) {
  if (typeof token !== 'string' || !token.includes('.')) {
    return { status: 'missing', fillMs: null, needsRefresh: true };
  }
  const key = String(secret || '').trim();
  if (!key) {
    return { status: 'error', fillMs: null, needsRefresh: false };
  }
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) {
    return { status: 'invalid', fillMs: null, needsRefresh: true };
  }
  const expected = crypto.createHmac('sha256', key).update(encoded).digest('base64url');
  if (!safeEqual(sig, expected)) {
    return { status: 'invalid', fillMs: null, needsRefresh: true };
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return { status: 'invalid', fillMs: null, needsRefresh: true };
  }
  const iat = Number(payload?.iat);
  if (!Number.isFinite(iat)) {
    return { status: 'invalid', fillMs: null, needsRefresh: true };
  }
  const fillMs = Number(now) - iat;
  if (fillMs < 0) {
    return { status: 'invalid', fillMs, needsRefresh: true };
  }
  if (fillMs > ttlMs) {
    return { status: 'expired', fillMs, needsRefresh: true };
  }
  if (fillMs < minFillMs) {
    return { status: 'too_fast', fillMs, needsRefresh: false };
  }
  return { status: 'valid', fillMs, needsRefresh: false };
}

const SEQUENTIAL_PATTERNS = [
  '0123456', '1234567', '2345678', '3456789',
  '9876543', '8765432', '7654321', '6543210',
  '01234567', '12345678', '87654321',
];

const FAKE_NAME_WORDS = new Set([
  'test', 'testing', 'fake', 'spam', 'asdf', 'qwerty', 'azerty',
  'zxcv', 'aaa', 'aaaa', 'bbb', 'xxx', 'none', 'null', 'admin',
  'تجربة', 'تجريبي', 'تست', 'وهمي',
]);

function analyzePatterns({ phone, customerName } = {}) {
  const reasons = [];
  let score = 0;

  const cleanPhone = normalizePhone(phone);
  if (cleanPhone.length >= 9) {
    const tail = cleanPhone.slice(2); // digits after 05/06/07
    if (/^(\d)\1{5,}$/.test(tail) || /(\d)\1{5,}/.test(cleanPhone)) {
      score += 45;
      reasons.push('رقم هاتف يحتوي على أرقام متكررة بشكل وهمي');
    } else if (new Set(tail.split('')).size <= 2) {
      score += 35;
      reasons.push('رقم هاتف بنمط أرقام متشابهة جداً');
    }
    if (SEQUENTIAL_PATTERNS.some((seq) => cleanPhone.includes(seq))) {
      score += 40;
      reasons.push('رقم هاتف يحتوي على تسلسل أرقام نمطي');
    }
  }

  const name = String(customerName || '').trim();
  const lower = name.toLowerCase();
  if (name.length < 3) {
    score += 25;
    reasons.push('اسم العميل قصير جداً');
  } else if (/^\d+$/.test(name.replace(/\s+/g, ''))) {
    score += 40;
    reasons.push('اسم العميل يتكون من أرقام فقط');
  } else if (/(.)\1{3,}/u.test(lower)) {
    score += 35;
    reasons.push('اسم العميل يحتوي على أحرف مكررة بشكل غير طبيعي');
  } else if (FAKE_NAME_WORDS.has(lower)) {
    score += 45;
    reasons.push('اسم العميل يبدو تجريبياً أو وهمياً');
  }

  return { score, reasons };
}

async function verifyTurnstile({ token, secretKey, remoteIp = '', fetchImpl = fetch, timeoutMs = 2500 } = {}) {
  const secret = String(secretKey || '').trim();
  if (!secret) return { status: 'skipped', failOpen: false };
  if (typeof token !== 'string' || !token.trim()) {
    return { status: 'failed', failOpen: false };
  }
  try {
    const form = new URLSearchParams({
      secret,
      response: token.trim(),
      ...(remoteIp ? { remoteip: normalizeIp(remoteIp) } : {}),
    });
    const res = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { status: 'error', failOpen: true };
    const json = await res.json().catch(() => null);
    if (!json || typeof json !== 'object') return { status: 'error', failOpen: true };
    return json.success === true
      ? { status: 'valid', failOpen: false }
      : { status: 'failed', failOpen: false };
  } catch {
    return { status: 'error', failOpen: true };
  }
}

async function evaluateOrderRisk({
  order = {},
  clientIp = '',
  formToken = '',
  honeypotValue = '',
  turnstileToken = '',
  settings: rawSettings,
  secrets = {},
  blacklistChecker = null,
  signalCounter = null,
  turnstileVerifier = verifyTurnstile,
  now = Date.now(),
} = {}) {
  const settings = normalizeSecuritySettings(rawSettings);
  const layers = settings.layers;
  const reasons = [];
  let nonIpScore = 0;
  let ipOnlyScore = 0;
  let needsReview = false;
  let checkFailed = false;
  let honeypotTriggered = false;
  let tokenExpiredOnly = false;
  let turnstileFailedOnly = false;
  let tokenRefreshSuggested = false;

  const phone = normalizePhone(order.phone);
  let ipHash = '';

  // Compute HMAC-SHA256 IP fingerprint safely (Fail-Open if missing secret)
  if (clientIp) {
    try {
      ipHash = hashIpHmac(clientIp, secrets.ipHashSecret);
    } catch {
      checkFailed = true;
      needsReview = true;
      reasons.push('⚠️ تعذر إنشاء بصمة الشبكة — يحتاج تدقيقاً يدوياً');
    }
  }

  // Layer 5: Manual Blacklist (active even in Monitor Mode!)
  if (layers.manualBlacklist && phone && typeof blacklistChecker === 'function') {
    try {
      const hit = await blacklistChecker({ phone, ipHash });
      if (hit && hit.blocked) {
        return {
          action: 'quarantine',
          mode: settings.mode,
          riskScore: 100,
          riskLevel: 'high',
          riskLabel: 'محظور يدوياً',
          reasons: [hit.reason || 'الرقم مدرج في القائمة السوداء اليدوية'],
          blockReason: hit.reason || 'الرقم مدرج في القائمة السوداء اليدوية',
          needsReview: true,
          checkFailed: false,
          ipHash,
          tokenRefreshSuggested: false,
        };
      }
    } catch {
      checkFailed = true;
      needsReview = true;
      reasons.push('⚠️ تعذر فحص القائمة السوداء — تم قبول الطلب للتدقيق');
    }
  }

  // Layer 2: Honeypot
  if (layers.honeypot && String(honeypotValue || '').trim()) {
    honeypotTriggered = true;
    nonIpScore += 85;
    reasons.push('تمت تعبئة حقل الفخ المخفي (اشتباه بوت آلي)');
  }

  // Layer 1: HMAC Form Token + Timing Check
  // Expired token NEVER blocks alone -> marks "يحتاج تدقيق" + signals auto-refresh.
  if (layers.hmacTiming) {
    try {
      const check = verifyFormToken({
        token: formToken,
        secret: secrets.hmacSecret,
        now,
        minFillMs: settings.minFillMs,
        ttlMs: settings.tokenTtlMs,
      });
      if (check.needsRefresh) tokenRefreshSuggested = true;

      if (check.status === 'expired') {
        needsReview = true;
        tokenExpiredOnly = true;
        nonIpScore += 20;
        reasons.push('انتهت صلاحية توقيع النموذج (يحتاج تدقيقاً ولا يُحظر تلقائياً)');
      } else if (check.status === 'too_fast') {
        nonIpScore += 45;
        reasons.push(`تم إرسال النموذج بسرعة غير طبيعية (${Math.round(check.fillMs / 100) / 10} ثانية)`);
      } else if (check.status === 'invalid') {
        nonIpScore += 50;
        reasons.push('توقيع نموذج الطلب غير صالح');
      } else if (check.status === 'missing') {
        needsReview = true;
        nonIpScore += 25;
        reasons.push('توقيع نموذج الطلب غير مرفق (يحتاج تدقيقاً)');
      } else if (check.status === 'error') {
        checkFailed = true;
        needsReview = true;
        reasons.push('⚠️ تعذر التحقق من توقيع النموذج — تم قبول الطلب للتدقيق');
      }
    } catch {
      checkFailed = true;
      needsReview = true;
      reasons.push('⚠️ تعذر فحص توقيع النموذج — تم قبول الطلب للتدقيق');
    }
  }

  // Layer 4: Phone & Name Pattern Heuristics
  if (layers.patternHeuristics) {
    try {
      const pat = analyzePatterns({ phone, customerName: order.customerName || order.name });
      if (pat.score > 0) {
        nonIpScore += pat.score;
        reasons.push(...pat.reasons);
      }
    } catch {
      checkFailed = true;
      needsReview = true;
      reasons.push('⚠️ تعذر فحص أنماط البيانات — تم قبول الطلب للتدقيق');
    }
  }

  // Layer 3: Rate & Velocity Signals (IP & Phone)
  // RULE: IP alone NEVER triggers rejection or automatic blocking!
  if (layers.rateSignals && typeof signalCounter === 'function') {
    try {
      const counts = await signalCounter({ phone, ipHash, now });
      const ipHits = Number(counts?.ipHitsLastHour || 0);
      const phoneHits = Number(counts?.phoneHitsLastDay || 0);

      if (ipHash && ipHits >= settings.ipHourlyWarnThreshold) {
        ipOnlyScore += 30;
        needsReview = true;
        reasons.push(`إشارة شبكة: ${ipHits} طلبات سابقة من نفس الشبكة خلال ساعة (تنبيه فقط — لا حظر بسبب IP)`);
      }
      if (phone && phoneHits >= settings.phoneDailyWarnThreshold) {
        nonIpScore += 30;
        needsReview = true;
        reasons.push(`تكرار رقم الهاتف: ${phoneHits} طلبات سابقة خلال 24 ساعة`);
      }
    } catch {
      checkFailed = true;
      needsReview = true;
      reasons.push('⚠️ تعذر فحص معدل التكرار — تم قبول الطلب للتدقيق');
    }
  }

  // Layer 6: Cloudflare Turnstile (optional)
  // RULE: Turnstile failure alone NEVER causes blocking — only "يحتاج تدقيق"!
  if (layers.turnstile && secrets.turnstileSecretKey) {
    try {
      const ts = await turnstileVerifier({
        token: turnstileToken,
        secretKey: secrets.turnstileSecretKey,
        remoteIp: clientIp,
      });
      if (ts.status === 'error' || ts.failOpen) {
        checkFailed = true;
        needsReview = true;
        reasons.push('⚠️ تعذر الاتصال بـ Cloudflare Turnstile — تم قبول الطلب للتدقيق');
      } else if (ts.status === 'failed') {
        needsReview = true;
        turnstileFailedOnly = true;
        nonIpScore += 25;
        reasons.push('لم يكتمل تحقق Cloudflare Turnstile (يحتاج تدقيقاً ولا يُحظر وحده)');
      }
    } catch {
      checkFailed = true;
      needsReview = true;
      reasons.push('⚠️ تعذر فحص Cloudflare Turnstile — تم قبول الطلب للتدقيق');
    }
  }

  const totalScore = Math.min(100, nonIpScore + ipOnlyScore);

  // Subtract scores from "review-only" signals when computing enforce eligibility,
  // ensuring expired token alone, Turnstile failure alone, or IP signals alone NEVER auto-block.
  const reviewOnlyPenalty = (tokenExpiredOnly ? 20 : 0) + (turnstileFailedOnly ? 25 : 0);
  const enforceEligibleScore = Math.max(0, nonIpScore - reviewOnlyPenalty);

  let action = 'allow';
  let blockReason = '';

  if (settings.mode === 'enforce') {
    if (honeypotTriggered || enforceEligibleScore >= settings.enforceBlockThreshold) {
      action = 'quarantine';
      blockReason = reasons[0] || `درجة خطورة عالية (${totalScore}/100)`;
    }
  }

  let riskLevel = 'safe';
  let riskLabel = 'آمن';
  if (action === 'quarantine' || totalScore >= 65) {
    riskLevel = 'high';
    riskLabel = action === 'quarantine' ? 'محظور للمراجعة' : 'مشبوه';
  } else if (needsReview || checkFailed || totalScore >= 25) {
    riskLevel = 'review';
    riskLabel = 'يحتاج تدقيق';
  }

  return {
    action,
    mode: settings.mode,
    riskScore: totalScore,
    riskLevel,
    riskLabel,
    reasons,
    blockReason,
    needsReview: needsReview || riskLevel !== 'safe',
    checkFailed,
    ipHash,
    tokenRefreshSuggested,
  };
}

module.exports = {
  DEFAULT_LAYERS,
  analyzePatterns,
  createFormToken,
  defaultSecuritySettings,
  evaluateOrderRisk,
  extractPublicSecurityConfig,
  hashIpHmac,
  normalizeIp,
  normalizePhone,
  normalizeSecuritySettings,
  verifyFormToken,
  verifyTurnstile,
};
