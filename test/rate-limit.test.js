import assert from 'node:assert/strict';
import test from 'node:test';
import { createRateLimiter } from '../src/rate-limit.js';

test('fixed window allows up to the limit then blocks until it resets', () => {
  const limiter = createRateLimiter({ limit: 2, windowMs: 1000 });
  const start = 50_000;

  assert.equal(limiter.take('a', start).allowed, true);
  assert.equal(limiter.take('a', start).allowed, true);

  const blocked = limiter.take('a', start + 500);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 0 && blocked.retryAfterMs <= 1000);

  // A rolled-over window grants a fresh budget.
  assert.equal(limiter.take('a', start + 1001).allowed, true);
  // Keys are independent.
  assert.equal(limiter.take('b', start).allowed, true);
});

test('the bucket map stays bounded under address churn', () => {
  const limiter = createRateLimiter({ limit: 1, windowMs: 60_000, maxEntries: 50 });
  const now = 10_000;

  for (let i = 0; i < 500; i += 1) {
    limiter.take(`ip-${i}`, now);
  }
  assert.ok(limiter.size() <= 50, `size grew to ${limiter.size()}`);

  // The most recently seen key survived eviction and has spent its budget.
  assert.equal(limiter.take('ip-499', now + 1).allowed, false);
});

test('expired entries are reclaimed instead of evicting live keys', () => {
  const limiter = createRateLimiter({ limit: 1, windowMs: 1000, maxEntries: 10 });
  const now = 100_000;

  for (let i = 0; i < 10; i += 1) limiter.take(`old-${i}`, now);
  // Everything expires together; new keys must fit without dropping each other.
  for (let i = 0; i < 10; i += 1) {
    limiter.take(`new-${i}`, now + 2000);
  }
  assert.ok(limiter.size() <= 10);
  assert.equal(limiter.take('new-9', now + 2000).allowed, false);
});
