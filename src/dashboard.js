import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { extname, resolve, sep } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { clamp, clientIp, json, text } from './util.js';
import { createRateLimiter } from './rate-limit.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

// The chat page is a pure browser client: its model calls go straight from the
// tab to the user's BaseURL, so the page needs a connect-src that allows any
// http(s) upstream. Everything else stays as locked down as the dashboard.
const CHAT_SECURITY_HEADERS = {
  ...SECURITY_HEADERS,
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' http: https:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

/**
 * Static assets in `public/` are read once and served from memory.
 *
 * The dashboard ships a ~130 KiB stylesheet and several large scripts, so
 * re-reading them from disk on every page load (and on every conditional
 * revalidation) was pure overhead. Brotli/gzip bodies are produced lazily on
 * the first accepting request and cached alongside the original bytes.
 */
const STATIC_CACHE_LIMIT = 64;
const STATIC_CACHE_FILE_MAX = 4 * 1024 * 1024;
const STATIC_COMPRESS_MIN = 1024;
const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:json|javascript|manifest\+json)|image\/svg\+xml)/i;
const staticBodyCache = new Map();

function staticEntry(filePath, stat) {
  const cached = staticBodyCache.get(filePath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached;

  const body = readFileSync(filePath);
  const entry = {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    body,
    etag: `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`,
    br: null,
    gzip: null,
  };
  if (body.length <= STATIC_CACHE_FILE_MAX) {
    if (staticBodyCache.size >= STATIC_CACHE_LIMIT) {
      const oldest = staticBodyCache.keys().next();
      if (!oldest.done) staticBodyCache.delete(oldest.value);
    }
    staticBodyCache.set(filePath, entry);
  }
  return entry;
}

function compressEntry(entry, encoding) {
  if (entry.body.length < STATIC_COMPRESS_MIN || entry.body.length > STATIC_CACHE_FILE_MAX) return null;
  if (encoding === 'br') {
    if (!entry.br) {
      entry.br = brotliCompressSync(entry.body, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
      });
    }
    return entry.br;
  }
  if (encoding === 'gzip') {
    if (!entry.gzip) entry.gzip = gzipSync(entry.body, { level: 6 });
    return entry.gzip;
  }
  return null;
}

function acceptedEncoding(header) {
  if (!header) return null;
  const value = String(header);
  if (/\bbr\b/.test(value)) return 'br';
  if (/\bgzip\b/.test(value)) return 'gzip';
  return null;
}

function etagMatches(header, etag) {
  if (!header) return false;
  return String(header).split(',').some((part) => {
    const candidate = part.trim();
    return candidate === '*' || candidate === etag || candidate === etag.replace(/^W\//, '');
  });
}

function proxyBase(req, config) {
  if (config.proxyPublicUrl) return `${config.proxyPublicUrl}/`;
  let hostname = 'localhost';
  const bind = String(config.proxyHost || '127.0.0.1');
  const loopbackBind = bind === '127.0.0.1' || bind === 'localhost' || bind === '::1';
  if (!loopbackBind && bind !== '0.0.0.0' && bind !== '::') {
    hostname = bind;
  } else if (!loopbackBind) {
    try {
      const hostHeader = String(req.headers.host || 'localhost');
      hostname = new URL(`http://${hostHeader}`).hostname;
    } catch {
      // keep localhost
    }
  }
  const formatted = hostname.startsWith('[') || !hostname.includes(':')
    ? hostname
    : `[${hostname}]`;
  return `http://${formatted}:${config.proxyPort}/`;
}

/**
 * Where the chat relay forwards to: always the LOCAL proxy, reached from the
 * server process itself. A wildcard bind collapses to the loopback so the relay
 * works no matter how the dashboard was reached; the proxy then applies its own
 * URL-prefix rules (loopback-target blocking, usage extraction, ledger).
 */
function relayTargetBase(config) {
  if (config.proxyPublicUrl) return `${config.proxyPublicUrl}/`;
  const bind = String(config.proxyHost || '127.0.0.1');
  const wildcard = bind === '0.0.0.0' || bind === '::';
  const loopback = bind === '127.0.0.1' || bind === 'localhost' || bind === '::1';
  const host = wildcard || loopback ? '127.0.0.1' : bind;
  const formatted = host.startsWith('[') || !host.includes(':') ? host : `[${host}]`;
  return `http://${formatted}:${config.proxyPort}/`;
}

// Cloud chat records: TTL is part of the product spec, clamped on every path.
const CHAT_TTL_MIN_MS = 10 * 60_000;
const CHAT_TTL_MAX_MS = 7 * 24 * 3_600_000;
const CHAT_TTL_MIN_MINUTES = CHAT_TTL_MIN_MS / 60_000;
const CHAT_TTL_MAX_MINUTES = CHAT_TTL_MAX_MS / 60_000;
const CHAT_ID_RE = /^[0-9a-f]{16}$/;
// Only credential/protocol headers ride along on a relayed provider call.
const RELAY_FORWARD_HEADERS = [
  'authorization', 'x-api-key', 'x-goog-api-key', 'anthropic-version',
  'content-type', 'accept',
];

/**
 * Read the whole request body with a hard byte cap. Oversized uploads are
 * rejected before buffering completes so a flood cannot balloon memory.
 */
function readBody(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > cap) {
        const error = new Error('payload_too_large');
        error.status = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const notFoundCache = new Map();

function serve404(req, res, config) {
  // The 404 page is static; read each configured public dir once.
  const pagePath = resolve(config.publicDir, '404.html');
  if (!notFoundCache.has(pagePath)) {
    let body = null;
    try {
      body = readFileSync(pagePath);
    } catch {
      body = null;
    }
    notFoundCache.set(pagePath, body);
  }
  const notFoundBody = notFoundCache.get(pagePath);
  if (!notFoundBody) return text(res, 404, 'Not Found');
  res.writeHead(404, {
    ...SECURITY_HEADERS,
    'content-type': 'text/html; charset=utf-8',
    'content-length': notFoundBody.length,
    'cache-control': 'no-store, max-age=0',
  });
  if (req.method === 'HEAD') return res.end();
  return res.end(notFoundBody);
}

function serveStatic(req, res, config, forcedPath = null) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return text(res, 405, 'Method Not Allowed', { allow: 'GET, HEAD' });
  }
  let pathname = forcedPath;
  if (!pathname) {
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      return text(res, 400, 'Bad Request');
    }
    if (pathname.includes('\0')) return text(res, 400, 'Bad Request');
  }
  if (pathname === '/') pathname = '/index.html';

  const root = resolve(config.publicDir);
  let filePath = resolve(root, `.${pathname}`);
  if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
    return text(res, 403, 'Forbidden');
  }
  let stat;
  try {
    stat = statSync(filePath);
    if (stat.isDirectory()) {
      filePath = resolve(filePath, 'index.html');
      stat = statSync(filePath);
    }
  } catch {
    return serve404(req, res, config);
  }
  const type = MIME[extname(filePath).toLowerCase()] || 'application/octet-stream';
  const security = filePath.endsWith('chat.html') ? CHAT_SECURITY_HEADERS : SECURITY_HEADERS;
  const cacheControl = filePath.endsWith('index.html') || filePath.endsWith('chat.html')
    ? 'no-cache'
    : 'public, max-age=0, must-revalidate';
  const entry = staticEntry(filePath, stat);

  // Conditional revalidation: the body is unchanged, so a 304 costs two headers
  // instead of shipping the asset again. Browsers do this on every reload.
  if (etagMatches(req.headers['if-none-match'], entry.etag)) {
    res.writeHead(304, {
      ...security,
      etag: entry.etag,
      'cache-control': cacheControl,
      'last-modified': stat.mtime.toUTCString(),
    });
    return res.end();
  }

  const encoding = COMPRESSIBLE_TYPE.test(type) ? acceptedEncoding(req.headers['accept-encoding']) : null;
  const body = (encoding && compressEntry(entry, encoding)) || entry.body;
  const headers = {
    ...security,
    'content-type': type,
    'content-length': body.length,
    'cache-control': cacheControl,
    'last-modified': stat.mtime.toUTCString(),
    etag: entry.etag,
  };
  if (COMPRESSIBLE_TYPE.test(type)) headers.vary = 'Accept-Encoding';
  if (encoding && body !== entry.body) headers['content-encoding'] = encoding;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  res.end(body);
}

function safeEqual(a, b) {
  // Hash first so the comparison is length-independent, then compare in
  // constant time. Plain === on secrets leaks timing information.
  const left = createHash('sha256').update(a, 'utf8').digest();
  const right = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(left, right);
}

function basicAuthOk(header, expected) {
  const match = /^Basic\s+(.+)$/i.exec(String(header || '').trim());
  if (!match) return false;
  let decoded;
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8');
  } catch {
    return false;
  }
  const separator = decoded.indexOf(':');
  if (separator < 0) return false;
  const candidate = `${decoded.slice(0, separator)}:${decoded.slice(separator + 1)}`;
  return safeEqual(candidate, `${expected.user}:${expected.password}`);
}

function tooMany(res, retryAfterMs, pathname) {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  const headers = { 'retry-after': String(seconds) };
  if (pathname.startsWith('/api/')) {
    return json(res, 429, { error: 'rate_limited', retryAfter: seconds }, headers);
  }
  return text(res, 429, 'Too Many Requests', headers);
}

export function createDashboardHandler({ config, store, hub, startedAt }) {
  // Buckets live per handler instance, so every Store/process gets a fresh budget.
  const apiLimiter = createRateLimiter({
    limit: config.rateLimitApiPerMin || 240,
    windowMs: 60_000,
  });
  const visitLimiter = createRateLimiter({
    limit: config.rateLimitVisitPerMin || 30,
    windowMs: 60_000,
  });
  const chatRelayLimiter = createRateLimiter({
    limit: config.chatRelayPerMin || 60,
    windowMs: 60_000,
  });
  const chatSyncLimiter = createRateLimiter({
    limit: config.chatSyncPerMin || 20,
    windowMs: 60_000,
  });
  // Hand-built test configs may omit the chat fields; real configs always have
  // them from config.js. Defaults mirror config.js so routes stay usable.
  const chatMaxBytes = config.chatMaxBytes || 256 * 1024;
  const chatRowCap = config.chatRowCap || 10_000;
  // Global in-flight relay streams: even per-client limits allow many clients
  // to hold streams at once; this caps the total fan-out on the proxy.
  let chatRelayInFlight = 0;
  const chatRelayMaxConcurrent = config.chatRelayMaxConcurrent || 8;

  // A full 24h aggregate is the heaviest read the dashboard performs, and every
  // open tab asks for it on the same 9s poll. Reusing one result for a second
  // turns N concurrent tabs into one query while a store write still bumps the
  // revision and invalidates immediately.
  const AGGREGATE_CACHE_MS = 1500;
  let overviewCache = null;
  const mediaCache = new Map();
  function cachedOverview(args) {
    const revision = store.revision || 0;
    const now = Date.now();
    if (overviewCache && overviewCache.revision === revision && now - overviewCache.at < AGGREGATE_CACHE_MS) {
      return overviewCache.data;
    }
    const data = store.overview(args);
    overviewCache = { revision, at: now, data };
    return data;
  }
  function cachedMedia(key, args) {
    const revision = store.revision || 0;
    const now = Date.now();
    const hit = mediaCache.get(key);
    if (hit && hit.revision === revision && now - hit.at < AGGREGATE_CACHE_MS) return hit.data;
    const data = store.mediaOverview(args);
    if (mediaCache.size >= 16) {
      const oldest = mediaCache.keys().next();
      if (!oldest.done) mediaCache.delete(oldest.value);
    }
    mediaCache.set(key, { revision, at: now, data });
    return data;
  }

  return async function dashboardHandler(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return text(res, 400, 'Bad Request');
    }
    const pathname = url.pathname;

    // Per-client request budget. Behind a tunnel the key is the edge-verified
    // visitor IP; on a direct LAN connection it is the socket address, which a
    // client cannot forge.
    const limited = apiLimiter.take(clientIp(req) || 'unknown');
    if (!limited.allowed) {
      return tooMany(res, limited.retryAfterMs, pathname);
    }

    // The health probe stays open so launch.vbs and start.cmd can detect a
    // running instance; everything else requires credentials when configured.
    if (config.dashAuth && pathname !== '/api/health') {
      if (!basicAuthOk(req.headers.authorization, config.dashAuth)) {
        const headers = {
          'www-authenticate': 'Basic realm="TokenFlow", charset="UTF-8"',
        };
        if (pathname.startsWith('/api/')) {
          return json(res, 401, { error: 'unauthorized' }, headers);
        }
        return text(res, 401, '需要认证', headers);
      }
    }

    // The bare /api path is the API reference page; only /api/<name> is JSON.
    if (pathname === '/api' || pathname === '/api/') {
      return serveStatic(req, res, config, '/api.html');
    }

    // The bare /media path is the media ledger page.
    if (pathname === '/media' || pathname === '/media/') {
      return serveStatic(req, res, config, '/media.html');
    }

    // The bare /chat path is the API chat page.
    if (pathname === '/chat' || pathname === '/chat/') {
      return serveStatic(req, res, config, '/chat.html');
    }

    if (!pathname.startsWith('/api/')) {
      return serveStatic(req, res, config);
    }

    if (pathname === '/api/health') {
      return json(res, 200, {
        ok: true,
        uptime: Math.round((Date.now() - startedAt) / 1000),
        version: config.version,
        dbBytes: store.dbSize(),
        retentionHours: config.retentionHours,
      });
    }

    if (pathname === '/api/config') {
      return json(res, 200, {
        proxyBase: proxyBase(req, config),
        retentionHours: config.retentionHours,
        version: config.version,
      });
    }

    if (pathname === '/api/overview' && req.method === 'GET') {
      const now = Date.now();
      const from = now - config.retentionHours * 3_600_000;
      const data = cachedOverview({ from, to: now, now });
      return json(res, 200, {
        generatedAt: now,
        window: { hours: config.retentionHours, from, to: now },
        summary24h: data.summary,
        totals: data.totals,
        visits: data.visits,
        hourly: data.hourly,
        providers: data.providers,
        models: data.models,
        health: {
          uptime: Math.round((Date.now() - startedAt) / 1000),
          dbBytes: store.dbSize(),
          retentionHours: config.retentionHours,
          version: config.version,
        },
      });
    }

    if (pathname === '/api/media' && req.method === 'GET') {
      const now = Date.now();
      const from = now - config.retentionHours * 3_600_000;
      const limit = clamp(Number.parseInt(url.searchParams.get('limit') || '200', 10) || 200, 1, 2000);
      const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') || '0', 10) || 0);
      const data = cachedMedia(`${limit}:${offset}`, { from, to: now, now, limit, offset });
      return json(res, 200, {
        generatedAt: now,
        window: { hours: config.retentionHours, from, to: now },
        summary24h: data.summary,
        totals: data.totals,
        hourly: data.hourly,
        providers: data.providers,
        daily: data.daily,
        records: data.records,
      });
    }

    if (pathname === '/api/requests' && req.method === 'GET') {
      const now = Date.now();
      const from = now - config.retentionHours * 3_600_000;
      const limit = clamp(Number.parseInt(url.searchParams.get('limit') || '20', 10) || 20, 1, 2000);
      const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') || '0', 10) || 0);
      const sinceId = Math.max(0, Number.parseInt(url.searchParams.get('sinceId') || '0', 10) || 0);
      const status = ['all', 'success', 'error'].includes(url.searchParams.get('status'))
        ? url.searchParams.get('status')
        : 'all';
      const provider = (url.searchParams.get('provider') || 'all').slice(0, 100);
      const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
      return json(res, 200, store.listRequests({ from, limit, offset, q, status, provider, sinceId }));
    }

    if (pathname === '/api/visit') {
      if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
      const site = String(req.headers['sec-fetch-site'] || '');
      if (site === 'cross-site') return json(res, 403, { error: 'cross_site_denied' });
      // This is the only write endpoint reachable from 8788: give it its own,
      // much tighter budget so a flood cannot inflate the database.
      const visitLimited = visitLimiter.take(clientIp(req) || 'unknown');
      if (!visitLimited.allowed) {
        return tooMany(res, visitLimited.retryAfterMs, pathname);
      }
      req.resume();
      const stats = store.addVisit({
        ts: Date.now(),
        // Behind a tunnel the socket peer is always cloudflared's loopback;
        // clientIp() recovers the real visitor from CF-Connecting-IP.
        ip: clientIp(req),
        userAgent: req.headers['user-agent'] || null,
      });
      hub.broadcast('visit');
      return json(res, 200, stats);
    }

    // ---- Chat page: opt-in cloud sync + provider relay ----

    // Shared validation for POST (create) and PUT (update by identifier).
    const readChatPayload = async () => {
      let raw;
      try {
        raw = await readBody(req, chatMaxBytes + 4096);
      } catch (error) {
        return { error: [error?.status === 413 ? 413 : 400, error?.status === 413 ? 'payload_too_large' : 'bad_request'] };
      }
      let payload;
      try {
        payload = JSON.parse(raw.toString('utf8') || '{}');
      } catch {
        return { error: [400, 'bad_json'] };
      }
      const data = typeof payload.data === 'string' ? payload.data : null;
      if (data === null || data.length === 0) {
        return { error: [400, 'data_required'] };
      }
      if (Buffer.byteLength(data, 'utf8') > chatMaxBytes) {
        return { error: [413, 'payload_too_large'] };
      }
      const ttlMinutes = Number(payload.ttlMinutes);
      if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
        return { error: [400, 'ttl_required'] };
      }
      // User-supplied retention is clamped into the 10min-7d spec window.
      return { data, ttlMinutes: clamp(ttlMinutes, CHAT_TTL_MIN_MINUTES, CHAT_TTL_MAX_MINUTES) };
    };

    if (pathname === '/api/chat/sync' && req.method === 'POST') {
      // 上云是仅有的两个写数据端点之一:跨站拒绝 + 独立限流,防脚本刷库。
      if (String(req.headers['sec-fetch-site'] || '') === 'cross-site') {
        return json(res, 403, { error: 'cross_site_denied' });
      }
      const syncLimited = chatSyncLimiter.take(clientIp(req) || 'unknown');
      if (!syncLimited.allowed) {
        return tooMany(res, syncLimited.retryAfterMs, pathname);
      }
      const parsed = await readChatPayload();
      if (parsed.error) return json(res, parsed.error[0], { error: parsed.error[1] });
      const now = Date.now();
      const expiresAt = now + parsed.ttlMinutes * 60_000;
      const id = randomBytes(8).toString('hex');
      store.putChatRecord({ id, now, expiresAt, data: parsed.data });
      store.pruneChats(now, chatRowCap);
      return json(res, 200, { id, expiresAt, ttlMinutes: parsed.ttlMinutes });
    }

    const chatSyncMatch = /^\/api\/chat\/sync\/([0-9a-f]{16})$/.exec(pathname);
    if (chatSyncMatch) {
      const chatId = chatSyncMatch[1];
      if (req.method === 'GET') {
        const row = store.getChatRecord(chatId, Date.now());
        // Expired and unknown records are indistinguishable on purpose.
        if (!row) return json(res, 404, { error: 'not_found' });
        return json(res, 200, {
          id: row.id,
          data: row.data,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
        });
      }
      if (req.method === 'PUT') {
        // Updating an identifier rewrites content and retention; expired or
        // unknown identifiers stay 404 so a stale id cannot be revived.
        if (String(req.headers['sec-fetch-site'] || '') === 'cross-site') {
          return json(res, 403, { error: 'cross_site_denied' });
        }
        const syncLimited = chatSyncLimiter.take(clientIp(req) || 'unknown');
        if (!syncLimited.allowed) {
          return tooMany(res, syncLimited.retryAfterMs, pathname);
        }
        const existing = store.getChatRecord(chatId, Date.now());
        if (!existing) return json(res, 404, { error: 'not_found' });
        const parsed = await readChatPayload();
        if (parsed.error) return json(res, parsed.error[0], { error: parsed.error[1] });
        const now = Date.now();
        const expiresAt = now + parsed.ttlMinutes * 60_000;
        store.putChatRecord({ id: chatId, now: existing.created_at, expiresAt, data: parsed.data });
        return json(res, 200, {
          id: chatId,
          expiresAt,
          ttlMinutes: parsed.ttlMinutes,
          updatedAt: now,
        });
      }
      return json(res, 405, { error: 'method_not_allowed' });
    }

    if (pathname === '/api/chat/relay') {
      if (req.method !== 'POST' && req.method !== 'GET') {
        return json(res, 405, { error: 'method_not_allowed' });
      }
      const site = String(req.headers['sec-fetch-site'] || '');
      if (site === 'cross-site') return json(res, 403, { error: 'cross_site_denied' });
      // One chat turn is one relayed call; the tight per-client budget keeps a
      // script from turning the dashboard into a generic egress proxy.
      const relayLimited = chatRelayLimiter.take(clientIp(req) || 'unknown');
      if (!relayLimited.allowed) {
        return tooMany(res, relayLimited.retryAfterMs, pathname);
      }
      // 总并发上限:所有客户端共享的流数量天花板,防多 IP 合力打满代理。
      if (chatRelayInFlight >= chatRelayMaxConcurrent) {
        return json(res, 503, { error: 'relay_busy', message: '当前中转流已满，请稍后再试。' });
      }
      chatRelayInFlight += 1;
      res.on('close', () => { chatRelayInFlight -= 1; });
      const target = url.searchParams.get('u') || '';
      let targetUrl;
      try {
        targetUrl = new URL(target);
        if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
          throw new Error('protocol');
        }
      } catch {
        return json(res, 400, { error: 'bad_target' });
      }
      let body;
      if (req.method === 'POST') {
        try {
          // 图片走 base64 随请求体走中转，上限与云同步存储（chatMaxBytes）解耦。
          body = await readBody(req, Math.max(chatMaxBytes, config.relayMaxBytes || 0));
        } catch (error) {
          return json(res, error?.status === 413 ? 413 : 400, {
            error: error?.status === 413 ? 'payload_too_large' : 'bad_request',
          });
        }
      }
      const headers = {};
      for (const name of RELAY_FORWARD_HEADERS) {
        if (req.headers[name] !== undefined) headers[name] = req.headers[name];
      }
      let upstream;
      try {
        upstream = await fetch(`${relayTargetBase(config)}${target}`, {
          method: req.method,
          headers,
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(config.proxyTimeoutMs || 600_000),
        });
      } catch (error) {
        return json(res, 502, {
          error: 'relay_unreachable',
          message: `本地代理（端口 ${config.proxyPort}）不可达：${error.message}`,
        });
      }
      const headersOut = {
        'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
        'cache-control': 'no-cache, no-transform',
        ...SECURITY_HEADERS,
      };
      if (upstream.headers.get('x-accel-buffering')) headersOut['x-accel-buffering'] = 'no';
      res.writeHead(upstream.status, headersOut);
      if (req.method === 'HEAD' || !upstream.body) return res.end();
      const stream = Readable.fromWeb(upstream.body);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
      return;
    }

    if (pathname === '/api/events') {
      if (req.method !== 'GET') return json(res, 405, { error: 'method_not_allowed' });
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...SECURITY_HEADERS,
      });
      res.write('retry: 10000\n\n');
      hub.add(res);
      return;
    }

    return json(res, 404, { error: 'not_found' });
  };
}
