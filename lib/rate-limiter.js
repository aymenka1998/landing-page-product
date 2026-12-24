function createRateLimiter({
  maxAttempts = 5,
  windowMs = 15 * 60 * 1000,
  maxEntries = 2000,
} = {}) {
  const records = new Map();

  function prune(now = Date.now()) {
    for (const [key, rec] of records.entries()) {
      if (rec.expiresAt <= now) records.delete(key);
    }
    while (records.size > maxEntries) {
      const oldestKey = records.keys().next().value;
      if (oldestKey === undefined) break;
      records.delete(oldestKey);
    }
  }

  function check(key, now = Date.now()) {
    const id = String(key || 'unknown');
    const rec = records.get(id);
    if (!rec) return { blocked: false, retryAfterMs: 0 };
    if (rec.expiresAt <= now) {
      records.delete(id);
      return { blocked: false, retryAfterMs: 0 };
    }
    if (rec.until > now) {
      return { blocked: true, retryAfterMs: rec.until - now };
    }
    return { blocked: false, retryAfterMs: 0 };
  }

  function recordFailure(key, now = Date.now()) {
    const id = String(key || 'unknown');
    if (records.size >= maxEntries) prune(now);
    const existing = records.get(id);
    const rec = existing && existing.expiresAt > now
      ? { ...existing }
      : { count: 0, until: 0, expiresAt: now + windowMs };

    rec.count += 1;
    rec.expiresAt = now + windowMs;
    if (rec.count >= maxAttempts) {
      rec.count = 0;
      rec.until = now + windowMs;
    }
    // Refresh insertion order for LRU-like eviction when full.
    records.delete(id);
    records.set(id, rec);
    if (records.size > maxEntries) prune(now);
    return { blocked: rec.until > now, until: rec.until };
  }

  function reset(key) {
    records.delete(String(key || 'unknown'));
  }

  function size() {
    return records.size;
  }

  return { check, prune, recordFailure, reset, size };
}

module.exports = { createRateLimiter };
