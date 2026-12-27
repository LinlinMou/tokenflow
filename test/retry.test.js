import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RETRY_DEFAULTS,
  RETRY_STATUS_WHITELIST_DEFAULT,
  RETRY_UNLIMITED,
  TRANSIENT_UPSTREAM_MAX_RETRIES,
  backoffDelayMs,
  defaultRetryRules,
  evaluateDelayExpression,
  findRetryRule,
  isRetriableNetworkError,
  isTransientUpstreamError,
  normalizeRetryRules,
  normalizeRetrySettings,
  resolveRetryPolicy,
  retryAfterDelayMs,
  retryDelayMs,
  sleep,
} from '../src/retry.js';

test('the default rules retry the historical transient statuses', () => {
  const policy = resolveRetryPolicy({});
  for (const status of [408, 425, 429, 500, 502, 503, 504, 520, 599]) {
    assert.ok(findRetryRule(policy.rules, status), `status ${status} should retry`);
  }
  for (const status of [200, 204, 301, 304, 400, 401, 403, 404, 409, 422, 499, 501, 600, 0]) {
    assert.equal(findRetryRule(policy.rules, status), null, `status ${status} should not retry`);
  }
  assert.equal(findRetryRule(policy.rules, '503')?.statuses.has(503), true);
  assert.equal(findRetryRule(policy.rules, undefined), null);
});

test('status rules accept ranges, exclusions, per-rule overrides and ordering', () => {
  const stored = normalizeRetryRules([
    { statuses: ' 503, 500-502, !501 ' },
    {
      statuses: '429',
      maxRetries: 2,
      maxElapsedMs: 30_000,
      delayExpr: '1000',
      minDelayMs: 500,
      maxDelayMs: 8000,
    },
  ]);
  assert.deepEqual(stored, [
    {
      statuses: '503,500-502,!501',
      maxRetries: null,
      maxElapsedMs: null,
      delayExpr: '',
      minDelayMs: null,
      maxDelayMs: null,
    },
    {
      statuses: '429',
      maxRetries: 2,
      maxElapsedMs: 30_000,
      delayExpr: '1000',
      minDelayMs: 500,
      maxDelayMs: 8000,
    },
  ]);

  const policy = resolveRetryPolicy({ retryRules: stored });
  assert.equal(findRetryRule(policy.rules, 500)?.statuses.has(500), true);
  assert.equal(findRetryRule(policy.rules, 501), null);
  assert.equal(findRetryRule(policy.rules, 503)?.maxRetries, null);
  assert.equal(findRetryRule(policy.rules, 429)?.maxRetries, 2);
  assert.equal(findRetryRule(policy.rules, 429)?.maxElapsedMs, 30_000);
  assert.equal(findRetryRule(policy.rules, 429)?.delayExpr, '1000');

  // Rules are matched top-down: an earlier broad range hides a later exact code.
  const overlapping = resolveRetryPolicy({
    retryRules: [
      { statuses: '500-599', maxRetries: 1 },
      { statuses: '503', maxRetries: 5 },
    ],
  });
  assert.equal(findRetryRule(overlapping.rules, 503)?.maxRetries, 1);

  // An exclusion-only spec subtracts from the default whitelist.
  const exclusionOnly = resolveRetryPolicy({ retryRules: [{ statuses: '!503' }] });
  assert.equal(findRetryRule(exclusionOnly.rules, 503), null);
  assert.equal(findRetryRule(exclusionOnly.rules, 502)?.statuses.has(502), true);
});

test('a blank rule list disables status-based retries; unusable input falls back', () => {
  assert.deepEqual(normalizeRetryRules([]), []);
  assert.deepEqual(resolveRetryPolicy({ retryRules: [] }).rules, []);
  assert.equal(findRetryRule(resolveRetryPolicy({ retryRules: [] }).rules, 503), null);
  // Blank rows are dropped; a list that only had blank rows means "none".
  assert.deepEqual(normalizeRetryRules([{ statuses: '' }]), []);
  // A list with non-empty but unusable rows falls back to the default rules.
  assert.deepEqual(normalizeRetryRules([{ statuses: 'nope' }]), defaultRetryRules());
  assert.equal(normalizeRetryRules(undefined)[0].statuses, RETRY_STATUS_WHITELIST_DEFAULT);
  // 499 can never be whitelisted, even explicitly.
  assert.deepEqual(normalizeRetryRules([{ statuses: '499' }]), defaultRetryRules());
  assert.equal(findRetryRule(resolveRetryPolicy({ retryRules: [{ statuses: '499' }] }).rules, 499), null);
});

test('rule fields are clamped, canonicalized and kept free of min/max conflicts', () => {
  const [clamped] = normalizeRetryRules([{
    statuses: '500-599',
    maxRetries: 99,
    maxElapsedMs: 1,
    delayExpr: 'not math',
    minDelayMs: -5,
    maxDelayMs: 400,
  }]);
  assert.equal(clamped.maxRetries, 10);
  assert.equal(clamped.maxElapsedMs, 5_000);
  assert.equal(clamped.delayExpr, '');
  assert.equal(clamped.minDelayMs, null);
  assert.equal(clamped.maxDelayMs, 400);

  const [expr] = normalizeRetryRules([{ statuses: '503', delayExpr: ' 500*2^{n-1} ' }]);
  assert.equal(expr.delayExpr, '500*2^{n-1}');

  const [conflict] = normalizeRetryRules([{ statuses: '503', minDelayMs: 900, maxDelayMs: 500 }]);
  assert.equal(conflict.maxDelayMs, 900);

  // Unlimited count is stored as -1 and becomes Infinity on the request path.
  const [unlimited] = normalizeRetryRules([{ statuses: '503', maxRetries: -4 }]);
  assert.equal(unlimited.maxRetries, RETRY_UNLIMITED);
  assert.equal(findRetryRule(resolveRetryPolicy({ retryRules: [unlimited] }).rules, 503)?.maxRetries, Number.POSITIVE_INFINITY);
});

test('delay expressions understand {n}, arithmetic, precedence and clamp in retryDelayMs', () => {
  assert.equal(evaluateDelayExpression('500', 1), 500);
  assert.equal(evaluateDelayExpression('500*2^{n-1}', 1), 500);
  assert.equal(evaluateDelayExpression('500*2^{n-1}', 4), 4000);
  assert.equal(evaluateDelayExpression('500 * 2 ^ n', 1), 1000);
  assert.equal(evaluateDelayExpression('100+2*3', 3), 106);
  assert.equal(evaluateDelayExpression('(100+200)/2', 1), 150);
  assert.equal(evaluateDelayExpression('2**n', 3), 8);
  assert.equal(evaluateDelayExpression('-500*2^{n-1}+2000', 1), 1500);
  assert.equal(evaluateDelayExpression('', 1), null);
  assert.equal(evaluateDelayExpression('oops', 1), null);
  assert.equal(evaluateDelayExpression('1/0', 1), null);

  const rule = { delayExpr: '1000*{n}', minDelayMs: 500, maxDelayMs: 2500 };
  assert.equal(retryDelayMs(rule, 1), 1000);
  assert.equal(retryDelayMs(rule, 2), 2000);
  assert.equal(retryDelayMs(rule, 3), 2500);
  assert.equal(retryDelayMs({ delayExpr: '10', minDelayMs: 400 }, 1), 400);
  // Without an expression the historical jittered backoff is kept.
  const legacy = retryDelayMs({ delayExpr: '', minDelayMs: null, maxDelayMs: null }, 1);
  assert.ok(legacy >= 375 && legacy <= 625, `legacy backoff out of range: ${legacy}`);
  // An unparsable injected expression also falls back to the legacy backoff.
  const broken = retryDelayMs({ delayExpr: 'nope' }, 1);
  assert.ok(broken >= 375 && broken <= 625, `fallback backoff out of range: ${broken}`);
});

test('only the explicit temporary-multimodal class of 4xx is replayable', () => {
  const multimodal = '{"error":{"message":"An error occurred in model serving, error message is: '
    + '[Temporary multimodal download failure: timeout]","type":"invalid_request_error"}}';
  assert.equal(isTransientUpstreamError(400, multimodal), true);
  assert.equal(isTransientUpstreamError(429, multimodal), true);
  // The whole point of the narrow match: ordinary client errors never replay.
  assert.equal(isTransientUpstreamError(400, '{"error":{"message":"model must be a string"}}'), false);
  assert.equal(isTransientUpstreamError(422, '{"error":{"message":"image too large"}}'), false);
  assert.equal(isTransientUpstreamError(401, multimodal), false);
  assert.equal(isTransientUpstreamError(500, multimodal), false);
  assert.equal(isTransientUpstreamError(400, ''), false);
  assert.equal(isTransientUpstreamError(400, null), false);
  // A localized provider message is recognized too.
  assert.equal(isTransientUpstreamError(400, '{"error":{"message":"多模态图片下载超时"}}'), true);
  assert.equal(TRANSIENT_UPSTREAM_MAX_RETRIES >= 1, true);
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
    retryRules: defaultRetryRules(),
    retryMaxRetries: 5,
    retryTotalTimeoutMs: 300_000,
    retryAttemptTimeoutMs: 60_000,
  });
  assert.equal(normalizeRetrySettings(undefined).retryMaxRetries, RETRY_DEFAULTS.maxRetries);
  assert.equal(normalizeRetrySettings({ retryEnabled: false }).retryEnabled, false);
  assert.equal(normalizeRetrySettings({ retryEnabled: 'yes' }).retryEnabled, true);

  // The rule list is normalized together with the numeric fields.
  assert.deepEqual(normalizeRetrySettings({ retryRules: [] }).retryRules, []);
  const withRule = normalizeRetrySettings({ retryRules: [{ statuses: '429', maxRetries: -2 }] });
  assert.equal(withRule.retryRules[0].maxRetries, RETRY_UNLIMITED);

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
  const defaults = resolveRetryPolicy(undefined);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.maxRetries, 5);
  assert.equal(defaults.totalTimeoutMs, 300_000);
  assert.equal(defaults.attemptTimeoutMs, 60_000);
  assert.equal(defaults.rules.length, 1);
  assert.equal(findRetryRule(defaults.rules, 503)?.statuses.has(503), true);

  assert.equal(resolveRetryPolicy({ retryEnabled: false }).enabled, false);
  const custom = resolveRetryPolicy({
    retryMaxRetries: 2,
    retryTotalTimeoutMs: 900,
    retryAttemptTimeoutMs: 150,
  });
  assert.equal(custom.maxRetries, 2);
  assert.equal(custom.totalTimeoutMs, 900);
  assert.equal(custom.attemptTimeoutMs, 150);
  assert.equal(resolveRetryPolicy({ retryMaxRetries: -4 }).maxRetries, Number.POSITIVE_INFINITY);

  // Rule fields are not admin-clamped on the request path, so tests can inject
  // sub-second budgets and delays.
  const injected = resolveRetryPolicy({
    retryRules: [{ statuses: '503', maxRetries: 1, maxElapsedMs: 200, delayExpr: '50*{n}' }],
  });
  const rule = findRetryRule(injected.rules, 503);
  assert.equal(rule?.maxRetries, 1);
  assert.equal(rule?.maxElapsedMs, 200);
  assert.equal(rule?.delayExpr, '50*{n}');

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