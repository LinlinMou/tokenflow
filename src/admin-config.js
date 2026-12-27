/**
 * Local-only settings for the 8787 proxy, edited from its root admin page.
 *
 * The proxy is loopback-only by default; the admin page inherits that and also
 * rejects non-loopback peers explicitly, so it deliberately has no password.
 */

import { RETRY_DEFAULTS, defaultRetryRules, normalizeRetrySettings } from './retry.js';

const META_KEY = 'proxy_admin_config_v1';
const MAX_HEADER_ROWS = 32;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MAX_HEADER_VALUE = 2048;
const MAX_USER_AGENT = 512;

// Held streaming mode: answer streaming requests with 200 + heartbeats before
// the upstream responds. The heartbeat keeps idle connection timers warm while
// a slow model is thinking; 3s is frequent enough for any sane client.
const HOLD_HEARTBEAT_MIN_MS = 1_000;
const HOLD_HEARTBEAT_MAX_MS = 60_000;
const HOLD_HEARTBEAT_DEFAULT_MS = 3_000;

function clampHeartbeatMs(value) {
  if (value === null || value === undefined || value === '') return HOLD_HEARTBEAT_DEFAULT_MS;
  const number = Number(value);
  if (!Number.isFinite(number)) return HOLD_HEARTBEAT_DEFAULT_MS;
  return Math.min(HOLD_HEARTBEAT_MAX_MS, Math.max(HOLD_HEARTBEAT_MIN_MS, Math.round(number)));
}

// Transport/framing headers must stay under the proxy's control. Cookie and
// accept-encoding are managed by the relay too (cookies are never forwarded,
// and identity responses keep usage parsing reliable).
const BLOCKED_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'cookie',
  'accept-encoding',
]);

export const DEFAULT_ADMIN_CONFIG = Object.freeze({
  userAgent: '',
  headerOverrides: [],
  includeUsage: true,
  stripInjectedUsage: true,
  // Upstream retry policy (see retry.js): 5 retries after the first attempt,
  // 300s of total retry budget, 60s per attempt (headers only). The status
  // rules are the whitelist: a status that no rule matches is never retried.
  retryEnabled: RETRY_DEFAULTS.enabled,
  retryRules: defaultRetryRules(),
  retryMaxRetries: RETRY_DEFAULTS.maxRetries,
  retryTotalTimeoutMs: RETRY_DEFAULTS.totalTimeoutMs,
  retryAttemptTimeoutMs: RETRY_DEFAULTS.attemptTimeoutMs,
  // Held streaming mode (see proxy.js): 200 + SSE immediately, then keep-alive
  // comment frames while waiting for the upstream's first token.
  holdEnabled: true,
  holdHeartbeatMs: HOLD_HEARTBEAT_DEFAULT_MS,
});

function cleanHeaderValue(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function validHeaderName(name) {
  const lower = name.toLowerCase();
  return HEADER_NAME_RE.test(name)
    && !BLOCKED_HEADERS.has(lower)
    && !lower.startsWith('x-tokenflow-');
}

/**
 * Accept only the fields the admin page owns, cap sizes and drop unsafe header
 * names. Unknown input is ignored rather than persisted.
 */
export function normalizeAdminConfig(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const rows = Array.isArray(source.headerOverrides) ? source.headerOverrides : [];
  const seen = new Set();
  const headerOverrides = [];

  for (const row of rows.slice(0, MAX_HEADER_ROWS)) {
    if (!row || typeof row !== 'object') continue;
    const name = String(row.name ?? '').trim();
    if (!name || !validHeaderName(name)) continue;
    const lower = name.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    headerOverrides.push({
      name,
      value: cleanHeaderValue(row.value).slice(0, MAX_HEADER_VALUE),
    });
  }

  return {
    userAgent: cleanHeaderValue(source.userAgent).slice(0, MAX_USER_AGENT),
    headerOverrides,
    includeUsage: source.includeUsage !== false,
    stripInjectedUsage: source.stripInjectedUsage !== false,
    holdEnabled: source.holdEnabled !== false,
    holdHeartbeatMs: clampHeartbeatMs(source.holdHeartbeatMs),
    ...normalizeRetrySettings(source),
  };
}

/**
 * In-memory current settings backed by the SQLite meta table. Saves take effect
 * on the next request without a restart.
 */
export function createAdminConfig({ store } = {}) {
  let current = normalizeAdminConfig(DEFAULT_ADMIN_CONFIG);

  if (store && typeof store.getMeta === 'function') {
    try {
      const raw = store.getMeta(META_KEY);
      if (raw) current = normalizeAdminConfig(JSON.parse(raw));
    } catch (error) {
      console.warn('[tokenflow] 读取代理管理配置失败，使用默认值:', error.message);
    }
  }

  return {
    get() {
      return current;
    },
    update(input) {
      const next = normalizeAdminConfig(input);
      if (store && typeof store.setMeta === 'function') {
        store.setMeta(META_KEY, JSON.stringify(next));
      }
      current = next;
      return current;
    },
  };
}

/** True only for a direct loopback peer; forwarded headers are not trusted. */
export function isLoopbackRequest(req) {
  let peer = String(req?.socket?.remoteAddress || '');
  if (peer.startsWith('::ffff:')) peer = peer.slice(7);
  return peer === ''
    || peer === '::1'
    || peer === '::'
    || peer === '0.0.0.0'
    || peer === '127.0.0.1'
    || peer.startsWith('127.');
}

/** Apply the admin's header overrides to an outbound request. */
export function applyHeaderOverrides(headers, settings) {
  if (!settings) return;
  for (const row of settings.headerOverrides || []) {
    if (!row?.name || !validHeaderName(row.name)) continue;
    if (row.value === '') headers.delete(row.name);
    else headers.set(row.name, row.value);
  }
  if (settings.userAgent) headers.set('user-agent', settings.userAgent);
}