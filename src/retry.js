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

/**
 * Which upstream statuses are retried, as a compact admin-page spec:
 *   `408,425,429,500-599,!501`
 * Comma/space/semicolon separated entries are either one 3-digit status or an
 * inclusive `from-to` range; a leading `!` removes an entry from the set again.
 * This is the historical transient set (408/425/429 plus 5xx except 501), kept
 * as the default so existing installs behave exactly as before.
 */
export const RETRY_STATUS_WHITELIST_DEFAULT = '408,425,429,500-599,!501';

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

/** Bounds for the per-status rules edited from the admin page. */
export const RETRY_RULE_LIMITS = Object.freeze({
  maxRules: 32,
  maxElapsedMs: Object.freeze({ min: 5_000, max: 3_600_000 }),
  delayMs: Object.freeze({ min: 0, max: 600_000 }),
  delayExprLength: 128,
});

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE', 'PUT', 'DELETE']);

// ---------------------------------------------------------------------------
// Status whitelist spec
// ---------------------------------------------------------------------------

const MAX_STATUS_SPEC_LENGTH = 1024;
const MAX_STATUS_SPEC_TOKENS = 64;
const STATUS_SPEC_SPLIT_RE = /[\s,;，；]+/;
const STATUS_SPEC_TOKEN_RE = /^(\d{3})(?:-(\d{3}))?$/;

function collectStatusSpec(spec) {
  const include = new Set();
  const exclude = new Set();
  const tokens = [];
  const raw = Array.isArray(spec) ? spec.join(',') : String(spec ?? '');
  // `500 - 599`, `500–599` and `500—599` are all one range.
  const text = raw.slice(0, MAX_STATUS_SPEC_LENGTH).replace(/\s*[–—-]\s*/g, '-');
  for (const rawToken of text.split(STATUS_SPEC_SPLIT_RE)) {
    if (tokens.length >= MAX_STATUS_SPEC_TOKENS) break;
    if (!rawToken) continue;
    const negated = rawToken.startsWith('!') || rawToken.startsWith('！');
    const match = STATUS_SPEC_TOKEN_RE.exec(negated ? rawToken.slice(1) : rawToken);
    if (!match) continue;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    if (from < 100 || to > 599 || from > to) continue;
    tokens.push(`${negated ? '!' : ''}${from === to ? from : `${from}-${to}`}`);
    for (let code = from; code <= to; code += 1) {
      (negated ? exclude : include).add(code);
    }
  }
  return { include, exclude, tokens };
}

/** Stored spec -> the set a request path tests against. 499 is never included. */
function parseStatusSpec(spec) {
  const { include, exclude } = collectStatusSpec(spec);
  // An exclusion-only spec subtracts from the default whitelist, so `!503`
  // means "the historical transient set without 503" instead of matching
  // nothing. A spec with no usable token at all still yields an empty set.
  if (!include.size && exclude.size) {
    const defaults = collectStatusSpec(RETRY_STATUS_WHITELIST_DEFAULT);
    for (const code of defaults.include) include.add(code);
    for (const code of defaults.exclude) include.delete(code);
  }
  for (const code of exclude) include.delete(code);
  // 499 is the proxy's own "client went away" marker, and a provider that
  // literally answers 499 means the same thing: there is no point replaying a
  // request nobody is waiting for.
  include.delete(499);
  return include;
}

/** Stored spec -> canonical admin-page text (`503,500-502,!501`). */
function normalizeStatusSpec(spec) {
  const text = Array.isArray(spec) ? spec.join(',') : String(spec ?? '');
  if (!text.trim()) return '';
  return [...new Set(collectStatusSpec(spec).tokens)].join(',');
}

// ---------------------------------------------------------------------------
// Retry-delay expression
// ---------------------------------------------------------------------------

// `{n}` (or bare `n`) is the upcoming retry number, starting at 1. Supported
// operators: + - * / % ^ ** and parentheses. Deliberately a tiny recursive
// descent parser instead of `Function`: a config string must never execute.
const delayExpressionCache = new Map();
const MAX_RETRY_DELAY_MS = 600_000;

function parseDelayExpression(source) {
  let index = 0;
  const fail = () => { throw new Error('invalid retry delay expression'); };
  const skip = () => {
    while (index < source.length && /\s/.test(source[index])) index += 1;
  };
  const eat = (token) => {
    skip();
    if (!source.startsWith(token, index)) return false;
    index += token.length;
    return true;
  };
  const parseNumber = () => {
    skip();
    const match = /^\d+(?:\.\d+)?/.exec(source.slice(index));
    if (!match) fail();
    index += match[0].length;
    const value = Number(match[0]);
    return () => value;
  };
  const parsePrimary = () => {
    skip();
    if (eat('(')) {
      const node = parseSum();
      if (!eat(')')) fail();
      return node;
    }
    // `{…}` (and `${…}`) groups an expression around the retry counter, so
    // both `500*2^{n}` and `500*2^{n-1}` work. A bare `n` is accepted too.
    if (source[index] === '{' || (source[index] === '$' && source[index + 1] === '{')) {
      if (source[index] === '$') index += 1;
      if (!eat('{')) fail();
      const node = parseSum();
      if (!eat('}')) fail();
      return node;
    }
    if (source[index] === 'n' || source[index] === 'N') {
      index += 1;
      return (n) => n;
    }
    return parseNumber();
  };
  const parsePower = () => {
    const base = parsePrimary();
    skip();
    if (eat('**') || eat('^')) {
      // Right associative, so `2^n-1` is `(2^n)-1` and `2^2^3` is `2^(2^3)`.
      const exponent = parseUnary();
      return (n) => base(n) ** exponent(n);
    }
    return base;
  };
  const parseUnary = () => {
    if (eat('+')) return parseUnary();
    if (eat('-')) {
      const operand = parseUnary();
      return (n) => -operand(n);
    }
    return parsePower();
  };
  const parseTerm = () => {
    let node = parseUnary();
    for (;;) {
      if (eat('*')) {
        const left = node;
        const right = parseUnary();
        node = (n) => left(n) * right(n);
      } else if (eat('/')) {
        const left = node;
        const right = parseUnary();
        node = (n) => left(n) / right(n);
      } else if (eat('%')) {
        const left = node;
        const right = parseUnary();
        node = (n) => left(n) % right(n);
      } else {
        return node;
      }
    }
  };
  function parseSum() {
    let node = parseTerm();
    for (;;) {
      if (eat('+')) {
        const left = node;
        const right = parseTerm();
        node = (n) => left(n) + right(n);
      } else if (eat('-')) {
        const left = node;
        const right = parseTerm();
        node = (n) => left(n) - right(n);
      } else {
        return node;
      }
    }
  }

  const node = parseSum();
  skip();
  if (index !== source.length) fail();
  return node;
}

function compileDelayExpression(expression) {
  const expr = String(expression ?? '').trim();
  if (!expr || expr.length > RETRY_RULE_LIMITS.delayExprLength) return null;
  if (delayExpressionCache.has(expr)) return delayExpressionCache.get(expr);
  let compiled = null;
  try {
    compiled = parseDelayExpression(expr);
  } catch {
    compiled = null;
  }
  if (delayExpressionCache.size >= 64) delayExpressionCache.clear();
  delayExpressionCache.set(expr, compiled);
  return compiled;
}

/** Evaluate an admin-page delay expression for retry number `n` (1-based). */
export function evaluateDelayExpression(expression, retryNumber) {
  const compiled = compileDelayExpression(expression);
  if (!compiled) return null;
  const n = Math.max(1, Math.round(Number(retryNumber) || 1));
  const value = compiled(n);
  return Number.isFinite(value) ? value : null;
}

// ---------------------------------------------------------------------------
// Per-status retry rules
// ---------------------------------------------------------------------------

/** One whitelist rule that inherits every unset policy field from the globals. */
export function defaultRetryRules() {
  return [{
    statuses: RETRY_STATUS_WHITELIST_DEFAULT,
    maxRetries: null,
    maxElapsedMs: null,
    delayExpr: '',
    minDelayMs: null,
    maxDelayMs: null,
  }];
}

function optionalClampedInt(value, { min, max }) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  if (number < 0) return RETRY_UNLIMITED;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function optionalDelayMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  return Math.min(RETRY_RULE_LIMITS.delayMs.max, Math.round(number));
}

function normalizeDelayExpression(value) {
  const expr = String(value ?? '').trim();
  if (!expr || expr.length > RETRY_RULE_LIMITS.delayExprLength) return '';
  return compileDelayExpression(expr) ? expr : '';
}

/**
 * Admin input -> stored rule list. An empty array means "no status-based
 * retries at all"; blank rows are dropped; a list with rows but no usable rule
 * falls back to the default whitelist rather than silently stopping retries.
 */
export function normalizeRetryRules(value) {
  if (!Array.isArray(value)) return defaultRetryRules();
  if (value.length === 0) return [];
  const rules = [];
  let sawStatuses = false;
  for (const row of value.slice(0, RETRY_RULE_LIMITS.maxRules)) {
    if (!row || typeof row !== 'object') continue;
    const rawStatuses = Array.isArray(row.statuses) ? row.statuses.join(',') : String(row.statuses ?? '');
    if (rawStatuses.trim()) sawStatuses = true;
    const statuses = normalizeStatusSpec(row.statuses);
    // A rule has to match at least one real status; `!501` alone or `499` is
    // not a usable whitelist entry.
    if (!statuses || !parseStatusSpec(statuses).size) continue;
    let minDelayMs = optionalDelayMs(row.minDelayMs);
    let maxDelayMs = optionalDelayMs(row.maxDelayMs);
    // Make a min/max conflict resolve to the minimum instead of a silent no-op.
    if (minDelayMs !== null && maxDelayMs !== null && maxDelayMs < minDelayMs) {
      maxDelayMs = minDelayMs;
    }
    rules.push({
      statuses,
      maxRetries: optionalClampedInt(row.maxRetries, RETRY_LIMITS.maxRetries),
      maxElapsedMs: optionalClampedInt(row.maxElapsedMs, RETRY_RULE_LIMITS.maxElapsedMs),
      delayExpr: normalizeDelayExpression(row.delayExpr),
      minDelayMs,
      maxDelayMs,
    });
  }
  if (!rules.length && sawStatuses) return defaultRetryRules();
  return rules;
}

function requestNumber(value, { unlimited = true } = {}) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  if (number < 0) return unlimited ? Number.POSITIVE_INFINITY : null;
  return Math.max(0, Math.round(number));
}

function compileRetryRules(value) {
  const rows = Array.isArray(value) ? value : defaultRetryRules();
  const rules = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const statuses = parseStatusSpec(row.statuses);
    if (!statuses.size) continue;
    rules.push({
      statuses,
      maxRetries: requestNumber(row.maxRetries),
      maxElapsedMs: requestNumber(row.maxElapsedMs),
      delayExpr: typeof row.delayExpr === 'string'
        ? row.delayExpr.trim().slice(0, RETRY_RULE_LIMITS.delayExprLength)
        : '',
      minDelayMs: requestNumber(row.minDelayMs, { unlimited: false }),
      maxDelayMs: requestNumber(row.maxDelayMs, { unlimited: false }),
    });
  }
  if (!rules.length && rows.length) return compileRetryRules(defaultRetryRules());
  return rules;
}

/** First rule whose whitelist contains `status`; rules are matched top-down. */
export function findRetryRule(rules, status) {
  const code = Number(status);
  if (!Number.isInteger(code) || code === 499) return null;
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (rule?.statuses instanceof Set && rule.statuses.has(code)) return rule;
  }
  return null;
}

/**
 * Delay before retry number `retryNumber` (1-based) for one rule.
 *
 * Without an expression the historical jittered exponential backoff is kept.
 * With one, the expression result is used directly and clamped by the rule's
 * min/max interval. `Retry-After` is handled by the caller and still wins.
 */
export function retryDelayMs(rule, retryNumber) {
  const n = Math.max(1, Math.round(Number(retryNumber) || 1));
  const expression = rule && typeof rule.delayExpr === 'string' ? rule.delayExpr : '';
  const evaluated = expression ? evaluateDelayExpression(expression, n) : null;
  let delay = evaluated === null ? backoffDelayMs(n - 1) : Math.max(0, Math.round(evaluated));
  if (Number.isFinite(rule?.minDelayMs)) delay = Math.max(delay, Math.round(rule.minDelayMs));
  if (Number.isFinite(rule?.maxDelayMs)) delay = Math.min(delay, Math.round(rule.maxDelayMs));
  return Math.min(Math.max(0, delay), MAX_RETRY_DELAY_MS);
}

/**
 * One narrow exception to "a 4xx answer is deterministic": multimodal relays
 * sometimes fail to fetch/process an attached image on *their* side and report
 * it as a 400 whose message literally says the failure is temporary. The same
 * request usually succeeds on a later attempt, so the held-stream path replays
 * it. The pattern is deliberately specific — a validation, auth or payload
 * error must never be replayed.
 */
const TRANSIENT_UPSTREAM_ERROR_RE = /temporary multimodal (?:download|fetch|upload|processing) failure|多模态[^"\\]{0,40}(?:下载|获取|拉取)[^"\\]{0,40}(?:失败|超时)/i;

/** Extra attempts allowed for that one class, independent of the `-1` (unlimited) retry setting. */
export const TRANSIENT_UPSTREAM_MAX_RETRIES = 2;

/** Statuses that can carry the temporary-multimodal body. 401/403/404 stay deterministic. */
const TRANSIENT_UPSTREAM_STATUSES = new Set([400, 408, 422, 429]);

/** True when a 4xx upstream body identifies a temporary multimodal failure. */
export function isTransientUpstreamError(status, bodyText) {
  const code = Number(status);
  if (!TRANSIENT_UPSTREAM_STATUSES.has(code)) return false;
  if (bodyText == null) return false;
  const text = typeof bodyText === 'string' ? bodyText : String(bodyText);
  if (!text) return false;
  return TRANSIENT_UPSTREAM_ERROR_RE.test(text);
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
    retryRules: normalizeRetryRules(input.retryRules),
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
    rules: compileRetryRules(input.retryRules),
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