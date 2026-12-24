function createKeyedLock() {
  const queues = new Map();
  const active = new Set();

  async function withLock(key, fn) {
    const prev = queues.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    queues.set(key, tail);

    await prev;
    active.add(key);
    try {
      return await fn();
    } finally {
      active.delete(key);
      release();
      if (queues.get(key) === tail) {
        queues.delete(key);
      }
    }
  }

  async function tryWithLock(key, fn) {
    if (active.has(key) || queues.has(key)) {
      return { acquired: false, value: undefined };
    }
    const value = await withLock(key, fn);
    return { acquired: true, value };
  }

  function isLocked(key) {
    return active.has(key) || queues.has(key);
  }

  return { isLocked, tryWithLock, withLock };
}

module.exports = { createKeyedLock };
