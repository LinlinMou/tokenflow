import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RETRY_DEFAULTS,
  RETRY_UNLIMITED,
  backoffDelayMs,
  isRetriableNetworkError,
  isRetriableStatus,
  normalizeRetrySettings,
  resolveRetryPolicy,
  retryAfterDelayMs,
  sleep,
} from '../src/retry.js';

test('transient statuses are retriable, deterministic ones are not', () => {
  for (const status of [408, 425, 429, 500, 502, 503, 504, 520, 599]) {
    assert.equal(isRetriableStatus(status), true, `status ${status} should retry`);
  }
  for (const status of [200, 204, 301, 304, 400, 401, 403, 404, 409, 422, 499, 501, 600, 0]) {
    assert.equal(isRetriableStatus(status), false, `status ${status} should not retry`);
  }
  assert.equal(isRetriableStatus(undefined), false);
  assert.equal(isRetriableStatus('503'), true);
});

test('backoff grows exponentially, stays jittered and is capped', () => {
  // A neutral random value gives the exact series: 0.5s, 1s, 2s, 4s, 8s, 8s.
  const neutral = () => 0.5;
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map((attempt) => backoffDelayMs(attempt, neutral)),
    [500, 1000, 2000, 4000, 8000, 8000],
  );

  // Jitter is +/-25% around the base delay.
  assert.equal(backoffDelayMs(0, () => 0), 375);
  assert.equal(backoffDelayMs(0, () => 1), 625);
  assert.equal(backoffDelayMs(99, () => 0), 6000);
  assert.equal(backoffDelayMs(99, () => 1), 10000);
  assert.ok(backoffDelayMs(-5, neutral) >= 500);
});

test('Retry-After understands seconds and HTTP dates, and is capped', () => {
  assert.equal(retryAfterDelayMs('2'), 2000);
  assert.equal(retryAfterDelayMs('0'), 0);
  assert.equal(retryAfterDelayMs('0.5'), 500);
  // A provider asking for minutes must not park a relay slot.
  assert.equal(retryAfterDelayMs('120'), 30_000);

  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(retryAfterDelayMs('Thu, 01 Jan 2026 00:00:05 GMT', now), 5000);
  assert.equal(retryAfterDelayMs('Wed, 31 Dec 2025 23:59:00 GMT', now), 0);
  assert.equal(retryAfterDelayMs('not-a-date'), null);
  assert.equal(retryAfterDelayMs(''), null);
  assert.equal(retryAfterDelayMs(null), null);
});

test('stored settings are normalized and clamped to the admin ranges', () => {
  assert.deepEqual(normalizeRetrySettings({}), {
    retryEnabled: true,
    retryMaxRetries: 5,
    retryTotalTimeoutMs: 300_000,
    retryAttemptTimeoutMs: 60_000,
  });
  assert.equal(normalizeRetrySettings(undefined).retryMaxRetries, RETRY_DEFAULTS.maxRetries);
  assert.equal(normalizeRetrySettings({ retryEnabled: false }).retryEnabled, false);
  assert.equal(normalizeRetrySettings({ retryEnabled: 'yes' }).retryEnabled, true);

  // Counts are integers: 0..10; a negative value means unlimited (-1).
  assert.equal(normalizeRetrySettings({ retryMaxRetries: -3 }).retryMaxRetries, RETRY_UNLIMITED);
  assert.equal(normalizeRetrySettings({ retryMaxRetries: 99 }).retryMaxRetries, 10);
  assert.equal(normalizeRetrySettings({ retryMaxRetries: 2.6 }).retryMaxRetries, 3);

  // Timeouts are clamped to their own ranges.
  assert.equal(normalizeRetrySettings({ retryTotalTimeoutMs: 1 }).retryTotalTimeoutMs, 5000);
  assert.equal(normalizeRetrySettings({ retryTotalTimeoutMs: 9_999_999 }).retryTotalTimeoutMs, 3_600_000);
  assert.equal(normalizeRetrySettings({ retryAttemptTimeoutMs: 1 }).retryAttemptTimeoutMs, 5000);
  assert.equal(normalizeRetrySettings({ retryAttemptTimeoutMs: 9_999_999 }).retryAttemptTimeoutMs, 600_000);

  // Garbage falls back to the defaults instead of failing the save.
  const garbage = normalizeRetrySettings({ retryMaxRetries: 'many', retryTotalTimeoutMs: null });
  assert.equal(garbage.retryMaxRetries, 5);
  assert.equal(garbage.retryTotalTimeoutMs, 300_000);

  // A negative value is the documented "unlimited" spelling and is stored as -1.
  const unlimited = normalizeRetrySettings({
    retryMaxRetries: -1,
    retryTotalTimeoutMs: -1,
    retryAttemptTimeoutMs: -7,
  });
  assert.equal(unlimited.retryMaxRetries, RETRY_UNLIMITED);
  assert.equal(unlimited.retryTotalTimeoutMs, RETRY_UNLIMITED);
  assert.equal(unlimited.retryAttemptTimeoutMs, RETRY_UNLIMITED);
  // Zero still means "no retries", not unlimited.
  assert.equal(normalizeRetrySettings({ retryMaxRetries: 0 }).retryMaxRetries, 0);
});

test('the request-path policy keeps injected small values (for tests) and defaults', () => {
  assert.deepEqual(resolveRetryPolicy(undefined), {
    enabled: true,
    maxRetries: 5,
    totalTimeoutMs: 300_000,
    attemptTimeoutMs: 60_000,
  });
  assert.equal(resolveRetryPolicy({ retryEnabled: false }).enabled, false);
  assert.deepEqual(resolveRetryPolicy({
    retryMaxRetries: 2,
    retryTotalTimeoutMs: 900,
    retryAttemptTimeoutMs: 150,
  }), {
    enabled: true,
    maxRetries: 2,
    totalTimeoutMs: 900,
    attemptTimeoutMs: 150,
  });
  assert.equal(resolveRetryPolicy({ retryMaxRetries: -4 }).maxRetries, Number.POSITIVE_INFINITY);

  // -1 (stored unlimited) becomes Infinity for the request path.
  const unbounded = resolveRetryPolicy({
    retryMaxRetries: -1,
    retryTotalTimeoutMs: -1,
    retryAttemptTimeoutMs: -1,
  });
  assert.equal(unbounded.maxRetries, Number.POSITIVE_INFINITY);
  assert.equal(unbounded.totalTimeoutMs, Number.POSITIVE_INFINITY);
  assert.equal(unbounded.attemptTimeoutMs, Number.POSITIVE_INFINITY);
});

test('connection failures before the request is delivered are replayable for POST', () => {
  const refused = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  const dns = { cause: { code: 'ENOTFOUND' } };
  const connectTimeout = { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } };
  const tls = { cause: { code: 'CERT_HAS_EXPIRED' } };
  assert.equal(isRetriableNetworkError(refused, { method: 'POST' }), true);
  assert.equal(isRetriableNetworkError(dns, { method: 'POST' }), true);
  assert.equal(isRetriableNetworkError(connectTimeout, { method: 'POST' }), true);
  assert.equal(isRetriableNetworkError(tls, { method: 'POST' }), true);

  // AggregateError from a host with several addresses.
  const aggregate = { cause: { errors: [{ code: 'ECONNREFUSED' }, { code: 'ECONNREFUSED' }] } };
  assert.equal(isRetriableNetworkError(aggregate, { method: 'POST' }), true);
});

test('a dropped connection is only replayed for idempotent methods', () => {
  const reset = { code: 'ECONNRESET' };
  const socket = { cause: { code: 'UND_ERR_SOCKET' } };
  assert.equal(isRetriableNetworkError(reset, { method: 'POST' }), false);
  assert.equal(isRetriableNetworkError(socket, { method: 'POST' }), false);
  assert.equal(isRetriableNetworkError(reset, { method: 'GET' }), true);
  assert.equal(isRetriableNetworkError(reset, { method: 'PUT' }), true);
  assert.equal(isRetriableNetworkError(reset, { method: 'DELETE' }), true);
});

test('aborts and errors without a network code are handled conservatively', () => {
  const abort = new Error('This operation was aborted');
  abort.name = 'AbortError';
  abort.code = 'ABORT_ERR';
  assert.equal(isRetriableNetworkError(abort, { method: 'GET' }), false);

  // An unrecognised fetch failure carries no proof about whether the request
  // was processed, so only idempotent methods may replay it.
  const unknown = new TypeError('fetch failed');
  assert.equal(isRetriableNetworkError(unknown, { method: 'POST' }), false);
  assert.equal(isRetriableNetworkError(unknown, { method: 'GET' }), true);
});

test('sleep resolves true after the delay and false when aborted', async () => {
  assert.equal(await sleep(10), true);

  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await sleep(1000, aborted.signal), false);

  const controller = new AbortController();
  const started = Date.now();
  const pending = sleep(5000, controller.signal);
  controller.abort();
  assert.equal(await pending, false);
  assert.ok(Date.now() - started < 1000, 'an abort must not wait for the full delay');
});