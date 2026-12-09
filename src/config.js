import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, '..');

// Optional .env support without adding a dependency.
const envFile = join(ROOT, '.env');
if (existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envFile);
  } catch {
    // A malformed .env should not prevent the service from starting.
  }
}

function intEnv(name, fallback, min, max) {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

const packageInfo = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

/**
 * Optional dashboard authentication from DASH_AUTH, in "user:password" form.
 * Malformed values are reported and ignored: failing closed here would lock the
 * owner out of a service they can no longer log into, and the setting is
 * opt-in anyway.
 */
function parseDashAuth(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const separator = value.indexOf(':');
  if (separator <= 0 || separator === value.length - 1) {
    console.warn('[tokenflow] DASH_AUTH 需要 "用户名:密码" 格式，已忽略该设置。');
    return null;
  }
  return { user: value.slice(0, separator), password: value.slice(separator + 1) };
}

export const config = {
  version: packageInfo.version || '1.4.0',
  // The proxy stays local by default (it can carry API keys). The dashboard binds
  // all interfaces as requested so it can be opened from a phone on the LAN.
  proxyHost: process.env.PROXY_HOST || '127.0.0.1',
  dashHost: process.env.DASH_HOST || process.env.HOST || '0.0.0.0',
  proxyPort: intEnv('PROXY_PORT', 8787, 1, 65535),
  dashPort: intEnv('DASH_PORT', 8788, 1, 65535),
  retentionHours: 24,
  dbPath: resolve(ROOT, process.env.DB_PATH || 'data/tokenflow.db'),
  publicDir: resolve(ROOT, 'public'),
  defaultUpstream: (process.env.DEFAULT_UPSTREAM || '').replace(/\/+$/, ''),
  proxyTimeoutMs: intEnv('PROXY_TIMEOUT_MS', 10 * 60 * 1000, 5_000, 60 * 60 * 1000),
  // Request bodies up to this size are buffered so JSON model/stream hints can be
  // read. Larger bodies (audio/video uploads) are streamed through untouched.
  maxBodyBytes: intEnv('MAX_BODY_BYTES', 8 * 1024 * 1024, 64 * 1024, 512 * 1024 * 1024),
  maxCaptureBytes: intEnv('MAX_CAPTURE_BYTES', 32 * 1024 * 1024, 64 * 1024, 128 * 1024 * 1024),
  proxyPublicUrl: (process.env.PROXY_PUBLIC_URL || '').replace(/\/+$/, ''),

  // ---- Public-exposure guards (dashboard, 8788) ----
  // Optional HTTP Basic auth. /api/health stays open so the desktop launcher and
  // start.cmd can still detect a running instance.
  dashAuth: parseDashAuth(process.env.DASH_AUTH),
  // Per-client request budgets per minute: one bucket for /api/* and static
  // assets, a tighter one for the only write endpoint (POST /api/visit).
  rateLimitApiPerMin: intEnv('RATE_LIMIT_API_PER_MIN', 240, 1, 100_000),
  rateLimitVisitPerMin: intEnv('RATE_LIMIT_VISIT_PER_MIN', 30, 1, 10_000),
  // web_visits rows kept beyond the retention window; older rows (and any flood
  // overflow) are pruned while an exact baseline keeps the lifetime total.
  visitRowCap: intEnv('VISIT_ROW_CAP', 50_000, 1_000, 10_000_000),

  // ---- Chat page (dashboard, 8788) ----
  // Cloud-saved conversations are the ONLY content TokenFlow ever persists, and
  // only after the user explicitly uploads. Size-capped, TTL-clamped 10min–7d,
  // rows bounded so the upload endpoint cannot inflate the database.
  chatMaxBytes: intEnv('CHAT_MAX_BYTES', 256 * 1024, 1024, 8 * 1024 * 1024),
  // Relay POST body cap — separate from chatMaxBytes because vision models need
  // room for base64 images. Same-origin gated + rate limited, so a generous cap
  // only loosens the faucet for the browser's own chat calls.
  relayMaxBytes: intEnv('RELAY_MAX_BYTES', 8 * 1024 * 1024, 64 * 1024, 32 * 1024 * 1024),
  chatRowCap: intEnv('CHAT_ROW_CAP', 10_000, 100, 1_000_000),
  // Relay budget per client per minute; one chat turn is one relayed request.
  chatRelayPerMin: intEnv('CHAT_RELAY_PER_MIN', 60, 1, 600),
  // Upload/update budget for cloud chat records — a separate, tighter bucket
  // than the API limiter so a script cannot inflate the database.
  chatSyncPerMin: intEnv('CHAT_SYNC_PER_MIN', 20, 1, 300),
  // Global concurrent relay streams; protects the proxy from fan-out abuse.
  chatRelayMaxConcurrent: intEnv('CHAT_RELAY_MAX_CONCURRENT', 8, 1, 64),

  // ---- Streaming (proxy, 8787) ----
  // A streamed response that produces no bytes for this long is aborted instead
  // of hanging silently. Covers both directions: an upstream that stops sending
  // and a client that stops reading while holding the connection open.
  streamIdleTimeoutMs: intEnv('STREAM_IDLE_TIMEOUT_MS', 300_000, 5_000, 3_600_000),
};
