/**
 * Upstream retry policy for the 8787 proxy.
 *
 * A retry is only ever considered *before* a single byte reaches the client:
 * once response headers are written the relay keeps what it got. That is what
 * makes "retry the 503" safe to bolt onto a streaming proxy — a half-forwarded
 * stream is never replayed, it is just ended.
 *
 * Only transient failures are retried. Authentication/validation answers (400,
 * 401, 403, 404, 422, …) are deterministic for the same request, so replaying
 * them would burn quota and latency without ever changing the outcome.
 *
 * Settings live in the 8787 admin config (persisted with the rest of the admin
 * settings), not in the environment: the proxy is configured from its own page.
 */

export const RETRY_DEFAULTS = Object.freeze({
  enabled: true,
  // Additional attempts after the first one: 5 retries = at most 6 requests.
  maxRetries: 5,
  // Whole retry window, measured from the start of the first attempt and
  // including every wait between attempts.
  totalTimeoutMs: 300_000,
  // Connection + response headers. Deliberately *not* the streaming body: a
  // long answer must not be cut off by an "attempt timeout".
  attemptTimeoutMs: 60_000,
});

/** The admin-page value that means "no limit"; any negative value normalizes to it. */
export const RETRY_UNLIMITED = -1;

export const RETRY_LIMITS = Object.freeze({
  maxRetries: Object.freeze({ min: 0, max: 10 }),
  totalTimeoutMs: Object.freeze({ min: 5_000, max: 3_600_000 }),
  attemptTimeoutMs: Object.freeze({ min: 5_000, max: 600_000 }),
});

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE', 'PUT', 'DELETE']);

// Statuses where the upstream itself says "try again". 501 is deliberately
// absent: "not implemented" is a property of the upstream, not a hiccup.
const RETRIABLE_STATUSES = new Set([408, 425, 429]);

export function isRetriableStatus(status) {
  const code = Number(status);
  if (!Number.isInteger(code)) return false;
  // 499 is the proxy's own "client went away" marker, and a provider that
  // literally answers 499 means the same thing: there is no point replaying a
  // request nobody is waiting for.
  if (code === 499) return false;
  if (RETRIABLE_STATUSES.has(code)) return true;
  return code >= 500 && code <= 599 && code !== 501;
}

// Failures that prove the request never reached the upstream handler, so even a
// non-idempotent POST can be replayed without risking a second billed
// generation. DNS/connect/TLS happen strictly before the request is written.
const NEVER_PROCESSED_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

const TLS_CODE_RE = /^(CERT_|ERR_TLS_|ERR_SSL_)|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO/;

function errorCodes(error, depth = 0, out = new Set()) {
  if (!error || depth > 3) return out;
  const code = error.code ?? error.name;
  if (typeof code === 'string' && code) out.add(code);
  if (Array.isArray(error.errors)) {
    for (const inner of error.errors) errorCodes(inner, depth + 1, out);
  }
  if (error.cause && error.cause !== error) errorCodes(error.cause, depth + 1, out);
  return out;
}

/**
 * Whether a failed fetch may be replayed.
 *
 * `method` matters: a connection that dies *after* the request was written
 * (ECONNRESET, premature socket close, header timeout) may have been processed
 * already, so it is only replayed for idempotent methods. Connect/DNS/TLS
 * failures are replayed for every method because nothing was delivered.
 */
export function isRetriableNetworkError(error, { method = 'POST' } = {}) {
  const codes = errorCodes(error);
  if (!codes.size) return false;
  for (const code of codes) {
    if (NEVER_PROCESSED_CODES.has(code) || TLS_CODE_RE.test(code)) return true;
  }
  if (codes.has('ABORT_ERR') || codes.has('AbortError')) return false; // caller owns abort bookkeeping
  return IDEMPOTENT_METHODS.has(String(method || '').toUpperCase());
}

const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 8_000;
const BACKOFF_JITTER = 0.25;
const MAX_RETRY_AFTER_MS = 30_000;

/** Exponential backoff with jitter: ~0.5s, 1s, 2s, 4s, 8s, then flat. */
export function backoffDelayMs(attemptIndex, random = Math.random) {
  const step = Math.min(Math.max(0, Number(attemptIndex) || 0), 10);
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** step);
  const jitter = base * BACKOFF_JITTER * ((random() * 2) - 1);
  return Math.max(0, Math.round(base + jitter));
}

/**
 * `Retry-After` in seconds or as an HTTP date. Capped: a provider asking for a
 * multi-minute pause is not worth blocking a relay slot for, and the caller
 * still checks the remaining total budget.
 */
export function retryAfterDelayMs(value, now = Date.now()) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const ms = Math.round(Number(raw) * 1000);
    return Number.isFinite(ms) ? Math.min(ms, MAX_RETRY_AFTER_MS) : null;
  }
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return null;
  return Math.min(Math.max(0, at - now), MAX_RETRY_AFTER_MS);
}

function clampInt(value, { min, max }, fallback) {
  // An absent field (or an empty admin-page input) means "use the default",
  // not "clamp zero up to the minimum".
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  // Any negative value is the documented "no limit" spelling (-1): no retry
  // count cap, no per-attempt timeout, no total retry budget.
  if (number < 0) return RETRY_UNLIMITED;
  return Math.min(max, Math.max(min, Math.round(number)));
}

/**
 * Admin-page input -> stored settings. Unknown/garbage values fall back to the
 * defaults rather than failing the save; enums are booleans so only an explicit
 * `false` disables a feature. A negative count/timeout means "unlimited".
 */
export function normalizeRetrySettings(source) {
  const input = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
  return {
    retryEnabled: input.retryEnabled !== false,
    retryMaxRetries: clampInt(input.retryMaxRetries, RETRY_LIMITS.maxRetries, RETRY_DEFAULTS.maxRetries),
    retryTotalTimeoutMs: clampInt(input.retryTotalTimeoutMs, RETRY_LIMITS.totalTimeoutMs, RETRY_DEFAULTS.totalTimeoutMs),
    retryAttemptTimeoutMs: clampInt(input.retryAttemptTimeoutMs, RETRY_LIMITS.attemptTimeoutMs, RETRY_DEFAULTS.attemptTimeoutMs),
  };
}

/**
 * Stored settings -> the values the request path uses.
 *
 * Unlike `normalizeRetrySettings` this does not clamp: admin data is already
 * normalized, and the request path only needs sane positive numbers so an
 * injected test policy of a few hundred milliseconds stays usable. A stored
 * `-1` (unlimited) becomes `Infinity`, which the retry loop understands natively.
 */
export function resolveRetryPolicy(settings) {
  const input = settings && typeof settings === 'object' ? settings : {};
  const number = (value, fallback) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    if (parsed < 0) return Number.POSITIVE_INFINITY;
    return Math.max(0, Math.round(parsed));
  };
  return {
    enabled: input.retryEnabled !== false,
    maxRetries: number(input.retryMaxRetries, RETRY_DEFAULTS.maxRetries),
    totalTimeoutMs: number(input.retryTotalTimeoutMs, RETRY_DEFAULTS.totalTimeoutMs),
    attemptTimeoutMs: number(input.retryAttemptTimeoutMs, RETRY_DEFAULTS.attemptTimeoutMs),
  };
}

/** Await a delay; resolves false when the signal aborted (client gone). */
export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => finish(true), Math.max(0, ms));
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    const onAbort = () => finish(false);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}