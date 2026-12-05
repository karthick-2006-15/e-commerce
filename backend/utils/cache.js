/**
 * Lightweight, bounded short-TTL in-memory cache for public read-heavy catalog endpoints
 * (products, categories, public config, store settings).
 * NEVER used for private customer orders, accounts, or payment responses.
 */
const store = new Map();
const MAX_KEYS = 200;

function getCache(key) {
  const entry = store.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    store.delete(key);
    return null;
  }
  return entry.value;
}

function setCache(key, value, ttlMs = 30000) {
  if (store.size >= MAX_KEYS) {
    const firstKey = store.keys().next().value;
    if (firstKey !== undefined) store.delete(firstKey);
  }
  store.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function invalidateCache(prefix) {
  if (!prefix) {
    store.clear();
    return;
  }
  for (const k of store.keys()) {
    if (k === prefix || k.startsWith(prefix + ':')) {
      store.delete(k);
    }
  }
}

module.exports = { getCache, setCache, invalidateCache };
