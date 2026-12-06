/**
 * Minimal fixed-window rate limiter for the dashboard.
 *
 * Zero-dependency and in-memory: a per-key counter that resets when its window
 * elapses. The bucket map is a bounded LRU so a flood of spoofed or rotating
 * addresses cannot grow it without limit — under pressure the least recently
 * seen key is evicted, which degrades to shared buckets instead of exhaustion.
 */
export function createRateLimiter({ limit, windowMs, maxEntries = 10_000 }) {
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new TypeError('rate limiter limit must be a positive number');
  }
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new TypeError('rate limiter windowMs must be a positive number');
  }

  const buckets = new Map();

  function admit(key, now) {
    let bucket = buckets.get(key);
    if (bucket && now - bucket.start >= windowMs) {
      // The window has rolled over: this key starts a fresh one.
      buckets.delete(key);
      bucket = undefined;
    }
    if (!bucket) {
      if (buckets.size >= maxEntries) {
        for (const [entryKey, entry] of buckets) {
          if (now - entry.start >= windowMs) buckets.delete(entryKey);
        }
        if (buckets.size >= maxEntries) {
          const oldest = buckets.keys().next();
          if (!oldest.done) buckets.delete(oldest.value);
        }
      }
      bucket = { start: now, count: 0 };
      buckets.set(key, bucket);
      return bucket;
    }
    // Refresh insertion order so the map approximates least-recently-seen.
    buckets.delete(key);
    buckets.set(key, bucket);
    return bucket;
  }

  return {
    /** Consume one slot for `key`. Returns `{ allowed, retryAfterMs? }`. */
    take(key, now = Date.now()) {
      const bucket = admit(String(key), now);
      if (bucket.count >= limit) {
        return { allowed: false, retryAfterMs: Math.max(1, bucket.start + windowMs - now) };
      }
      bucket.count += 1;
      return { allowed: true, retryAfterMs: 0 };
    },
    size() {
      return buckets.size;
    },
  };
}
