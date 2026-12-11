import { lookup as nodeDnsLookup } from 'node:dns';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { isIP, isIPv4 } from 'node:net';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import {
  applyHeaderOverrides,
  createAdminConfig,
  isLoopbackRequest,
} from './admin-config.js';
import { createMediaAccumulator } from './media.js';
import {
  backoffDelayMs,
  isRetriableNetworkError,
  isRetriableStatus,
  resolveRetryPolicy,
  retryAfterDelayMs,
  sleep,
} from './retry.js';
import { createUsageAccumulator } from './usage.js';
import { clientIp, json, sanitizeText, text } from './util.js';

const dnsLookup = promisify(nodeDnsLookup);

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

const JSON_TYPE = /(^|[/+])json\b|text\/plain/i;
const SSE_TYPE = /text\/event-stream|application\/(x-)?ndjson|text\/x-ndjson/i;

const ADMIN_PAGE_URL = new URL('../assets/proxy-admin.html', import.meta.url);
let adminPageBody = null;

function adminPage() {
  if (!adminPageBody) adminPageBody = readFileSync(ADMIN_PAGE_URL);
  return adminPageBody;
}

function serveAdminPage(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return text(res, 405, 'Method Not Allowed', { allow: 'GET, HEAD' });
  }
  let body;
  try {
    body = adminPage();
  } catch (error) {
    return text(res, 500, `管理页面不可用：${error.message}`);
  }
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  if (req.method === 'HEAD') return res.end();
  return res.end(body);
}

function readAdminBody(req, cap) {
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

async function handleAdminApi(req, res, admin) {
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    return json(res, 403, { error: 'cross_site_denied' });
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    const body = Buffer.from(JSON.stringify(admin.get()));
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': body.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    if (req.method === 'HEAD') return res.end();
    return res.end(body);
  }
  if (req.method === 'PUT' || req.method === 'POST') {
    let raw;
    try {
      raw = await readAdminBody(req, 64 * 1024);
    } catch (error) {
      return json(res, error?.status || 400, {
        error: error?.status === 413 ? 'payload_too_large' : 'bad_request',
      });
    }
    let payload;
    try {
      payload = JSON.parse(raw.toString('utf8') || '{}');
    } catch {
      return json(res, 400, { error: 'bad_json' });
    }
    try {
      admin.update(payload);
    } catch (error) {
      console.error('[tokenflow] 保存代理管理配置失败:', error.message);
      return json(res, 500, { error: 'save_failed' });
    }
    return json(res, 200, admin.get());
  }
  res.writeHead(405, { allow: 'GET, HEAD, PUT, POST' });
  return res.end();
}

/**
 * OpenAI only returns streaming usage when the request carries
 * `stream_options.include_usage: true`. Add it when the client did not ask, and
 * remember that the resulting usage-only event is synthetic so it can be kept
 * out of the client's stream.
 */
function maybeInjectUsage({ req, body, bodyInfo, target, settings }) {
  const untouched = { body, bodyInfo, injected: false, clientRequested: false };
  if (!settings?.includeUsage) return untouched;
  if (!body || body.length === 0) return untouched;
  if (req.method !== 'POST') return untouched;
  if (req.headers['content-encoding']) return untouched;
  if (!/\/chat\/completions\/?$/i.test(target.pathname)) return untouched;
  if (!bodyInfo.stream) return untouched;

  let parsed = bodyInfo.parsed;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      return untouched;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return untouched;

  const existing = parsed.stream_options;
  const clientRequested = Boolean(
    existing
    && typeof existing === 'object'
    && !Array.isArray(existing)
    && existing.include_usage === true,
  );
  if (clientRequested) {
    return { body, bodyInfo: { ...bodyInfo, parsed }, injected: false, clientRequested: true };
  }

  const nextOptions = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? { ...existing }
    : {};
  nextOptions.include_usage = true;
  parsed.stream_options = nextOptions;
  return {
    body: Buffer.from(JSON.stringify(parsed)),
    bodyInfo: { ...bodyInfo, parsed, stream: true },
    injected: true,
    clientRequested: false,
  };
}

/**
 * Streaming SSE filter for the synthetic usage-only event produced by
 * `include_usage`: the proxy has already parsed it for the ledger, so a client
 * that never requested usage does not receive the extra chunk.
 */
function createSseUsageStripper() {
  const decoder = new TextDecoder('utf-8');
  // A conforming SSE stream separates events with a blank line. If a provider
  // never does, stop trying to classify events rather than buffering the whole
  // response and turning a stream into a stall.
  const MAX_BUFFERED_EVENT = 512 * 1024;
  let buffer = '';

  function isUsageOnlyEvent(event) {
    const dataLines = [];
    for (const line of event.split(/\r?\n/)) {
      const match = /^data:\s?(.*)$/i.exec(line);
      if (match) dataLines.push(match[1]);
    }
    if (!dataLines.length) return false;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') return false;
    // Content deltas dominate long streams; only the final usage event needs
    // parsing, so a cheap substring check avoids a second JSON.parse per chunk.
    if (!payload.includes('"usage"')) return false;
    try {
      const value = JSON.parse(payload);
      if (!value || typeof value !== 'object') return false;
      const choices = value.choices;
      const hasUsage = value.usage && typeof value.usage === 'object';
      const noChoices = !Array.isArray(choices) || choices.length === 0;
      return Boolean(hasUsage && noChoices);
    } catch {
      return false;
    }
  }

  function drain(final) {
    let output = '';
    while (true) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match) break;
      const event = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      if (!isUsageOnlyEvent(event)) output += event + match[0];
    }
    if (!final && buffer.length > MAX_BUFFERED_EVENT) {
      output += buffer;
      buffer = '';
    }
    if (final && buffer) {
      if (!isUsageOnlyEvent(buffer)) output += buffer;
      buffer = '';
    }
    return output;
  }

  return {
    push(chunk) {
      buffer += decoder.decode(chunk, { stream: true });
      const output = drain(false);
      return output ? Buffer.from(output) : null;
    },
    finish() {
      buffer += decoder.decode();
      const output = drain(true);
      return output ? Buffer.from(output) : null;
    },
  };
}

class ProxyUrlError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function normalizeHost(hostname) {
  let host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice(7);
    if (mapped.includes('.')) {
      host = mapped;
    } else {
      const groups = mapped.split(':');
      if (groups.length === 2) {
        const hi = Number.parseInt(groups[0], 16);
        const lo = Number.parseInt(groups[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          const value = hi * 65536 + lo;
          host = [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.');
        }
      }
    }
  }
  if (host === '0:0:0:0:0:0:0:1') host = '::1';
  return host;
}

function isLoopbackHost(hostname) {
  const host = normalizeHost(hostname);
  return host === 'localhost'
    || host === '::1'
    || host === '0.0.0.0'
    || (isIPv4(host) && host.startsWith('127.'))
    || host.endsWith('.localhost');
}

function isBlockedTargetUrl(url) {
  const host = normalizeHost(url.hostname);
  if (host === '169.254.169.254' || host === '100.100.100.200'
    || host === 'metadata.google.internal' || host === 'metadata') {
    return true;
  }
  if (isIPv4(host) && (host.startsWith('169.254.') || host === '100.100.100.200')) return true;
  if (host.startsWith('fe80:') || host === 'fd00:ec2::254') return true;
  return false;
}

function isAllowedOrigin(origin) {
  if (!origin || typeof origin !== 'string') return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!isLoopbackHost(url.hostname)) return null;
    return origin;
  } catch {
    return null;
  }
}

/** Admin pages/APIs only accept a same-origin browser request. */
function isSameOriginHost(origin, hostHeader) {
  if (!origin || !hostHeader) return false;
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && url.host === String(hostHeader).trim();
  } catch {
    return false;
  }
}

/** The admin surface is only reachable through a loopback Host header. */
function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return false;
  try {
    return isLoopbackHost(new URL(`http://${hostHeader}`).hostname);
  } catch {
    return false;
  }
}

function isSelfTarget(url, config, ownAddresses) {
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (port !== config.proxyPort && port !== config.dashPort) return false;
  const host = normalizeHost(url.hostname);
  return isLoopbackHost(host) || ownAddresses.has(host);
}

/**
 * Reject a target whose host merely *resolves* to this machine.
 *
 * The URL parser already canonicalises numeric spellings (`127.1`,
 * `2130706433`, `0x7f000001`), so a stacked `http://localhost:8787/…` prefix is
 * caught before this runs. What slips past a literal check is a DNS name that
 * points back here — a hosts-file entry, `localtest.me`, `*.nip.io`. Each such
 * hop re-enters the proxy and records the same usage again, so one request
 * multiplies the ledger by the number of stacked layers.
 *
 * Only runs when the port is one of our own: loopback upstreams on other ports
 * (a local Ollama, for example) must keep working, and the hot path must not
 * pay for a DNS lookup.
 */
const resolvedHostCache = new Map();
const RESOLVED_HOST_TTL = 60_000;
const RESOLVED_HOST_MAX = 256;

async function resolveHostAddresses(host, lookup) {
  const now = Date.now();
  const cached = resolvedHostCache.get(host);
  if (cached && now - cached.at < RESOLVED_HOST_TTL) return cached.addresses;

  let addresses = null;
  try {
    addresses = await lookup(host);
  } catch {
    addresses = null;
  }

  resolvedHostCache.set(host, { at: now, addresses });
  if (resolvedHostCache.size > RESOLVED_HOST_MAX) {
    const oldest = resolvedHostCache.keys().next();
    if (!oldest.done) resolvedHostCache.delete(oldest.value);
  }
  return addresses;
}

function isLoopbackIp(ip) {
  return ip === '::1'
    || ip === '::'
    || (isIPv4(ip) && ip.startsWith('127.'))
    || ip.startsWith('::ffff:127.');
}

async function rejectResolvedSelfTarget(url, config, ownIpSet, lookup) {
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (port !== config.proxyPort && port !== config.dashPort) return;
  const host = normalizeHost(url.hostname);
  if (isLoopbackHost(host)) return; // already rejected by validateTarget
  if (isIP(host) !== 0) return; // literal IP, nothing left to resolve

  const addresses = await resolveHostAddresses(host, lookup);
  if (!Array.isArray(addresses)) return; // unresolvable: the fetch will fail anyway

  for (const entry of addresses) {
    const ip = normalizeHost(String(entry?.address || ''));
    if (isLoopbackIp(ip) || ownIpSet.has(ip)) {
      throw new ProxyUrlError('检测到指向 TokenFlow 自身的代理回环', 508);
    }
  }
}


function decodeWholeTarget(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ProxyUrlError('无法解析目标 URL（百分号编码无效）');
  }
}

function appendQuery(url, rawQuery) {
  if (!rawQuery) return;
  const extra = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
  if (!extra) return;
  const existing = url.search ? url.search.slice(1) : '';
  url.search = existing ? `${existing}&${extra}` : extra;
}

function joinBaseUrl(base, suffix) {
  let target;
  try {
    target = new URL(String(base).trim());
  } catch {
    throw new ProxyUrlError('上游 BaseURL 无效');
  }
  const cleanSuffix = String(suffix || '').replace(/^\/+/, '');
  if (cleanSuffix) {
    const prefix = target.pathname.endsWith('/') ? target.pathname : `${target.pathname}/`;
    target.pathname = `${prefix}${cleanSuffix}`;
  }
  return target;
}

function validateTarget(url, config, ownAddresses) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ProxyUrlError('仅支持 http/https 上游');
  }
  if (url.username || url.password) {
    throw new ProxyUrlError('不支持在目标 URL 中携带用户名或密码，请改用 Authorization 请求头');
  }
  url.hash = '';
  if (isBlockedTargetUrl(url)) {
    throw new ProxyUrlError('目标地址属于云元数据/链路本地网段，已拒绝', 403);
  }
  if (isSelfTarget(url, config, ownAddresses)) {
    throw new ProxyUrlError('检测到指向 TokenFlow 自身的代理回环', 508);
  }
  return url;
}

/**
 * Accepts:
 *   /https://api.openai.com/v1/chat/completions?foo=bar
 *   /https%3A%2F%2Fapi.openai.com%2Fv1%2Fchat%2Fcompletions
 *   /v1/chat/completions  + x-tokenflow-upstream: https://api.openai.com
 *   /v1/chat/completions  + DEFAULT_UPSTREAM=https://api.openai.com
 *   /any/path             + x-tokenflow-target: https://host/full/path
 *
 * Literal targets are never percent-decoded: signed object keys frequently
 * contain %2F/%3F/%23 which must survive byte-for-byte.
 */
export function resolveTarget(req, config, ownAddresses = new Set()) {
  const requestUrl = req.url || '/';
  const queryIndex = requestUrl.indexOf('?');
  const rawPath = queryIndex >= 0 ? requestUrl.slice(0, queryIndex) : requestUrl;
  const rawQuery = queryIndex >= 0 ? requestUrl.slice(queryIndex) : '';
  const pathPart = rawPath.replace(/^\/+/, '');
  const withoutProxyPrefix = pathPart.replace(/^proxy\//i, '');

  const exactHeader = req.headers['x-tokenflow-target'];
  const baseHeader = req.headers['x-tokenflow-upstream'];
  let url;

  try {
    if (typeof exactHeader === 'string' && exactHeader.trim()) {
      url = new URL(exactHeader.trim());
      appendQuery(url, rawQuery);
    } else if (/^https?:\/\//i.test(withoutProxyPrefix)) {
      url = new URL(withoutProxyPrefix + rawQuery);
    } else if (/^https?%3a%2f%2f/i.test(withoutProxyPrefix)) {
      url = new URL(decodeWholeTarget(withoutProxyPrefix));
      appendQuery(url, rawQuery);
    } else if (typeof baseHeader === 'string' && baseHeader.trim()) {
      url = joinBaseUrl(baseHeader.trim(), withoutProxyPrefix);
      appendQuery(url, rawQuery);
    } else if (config.defaultUpstream) {
      url = joinBaseUrl(config.defaultUpstream, withoutProxyPrefix);
      appendQuery(url, rawQuery);
    } else {
      throw new ProxyUrlError('缺少上游地址。请在路径前追加完整 BaseURL，例如 /https://api.openai.com/v1/...');
    }
  } catch (error) {
    if (error instanceof ProxyUrlError) throw error;
    throw new ProxyUrlError('目标 URL 无效');
  }

  return validateTarget(url, config, ownAddresses);
}

export function requestHintsFromPrefix(buffer, contentType = '') {
  const result = { model: null, stream: false, parsed: null };
  if (!buffer?.length) return result;
  if (!JSON_TYPE.test(contentType) && buffer[0] !== 0x7b && buffer[0] !== 0x5b) return result;
  const text = buffer.subarray(0, 256 * 1024).toString('utf8');
  const model = text.match(/"model"\s*:\s*"([^"]{1,200})"/)?.[1];
  if (model) result.model = model;
  result.stream = /"stream"\s*:\s*true/.test(text);
  return result;
}

/**
 * Byte-level `"stream": true` scan over a whole buffered body.
 *
 * OpenAI-compatible clients put `stream` *after* the messages array, so on a
 * large context (DSH routinely sends hundreds of kilobytes) the flag falls
 * outside the 256 KiB prefix used for model sniffing. Held-stream mode and
 * usage injection depend on knowing this, so scan the full buffer instead of
 * paying for a JSON.parse of a multi-megabyte body.
 */
function hasStreamFlag(buffer) {
  if (!buffer?.length) return false;
  const marker = Buffer.from('"stream"');
  let index = buffer.indexOf(marker);
  while (index >= 0) {
    const tail = buffer
      .subarray(index + marker.length, index + marker.length + 12)
      .toString('latin1');
    if (/^\s*:\s*true/.test(tail)) return true;
    index = buffer.indexOf(marker, index + marker.length);
  }
  return false;
}

async function readRequestBody(req, bufferLimit, timeoutMs = 0) {
  const declared = Number.parseInt(String(req.headers['content-length'] || ''), 10);
  const sniffLimit = Number.isFinite(declared) && declared > bufferLimit
    ? Math.min(64 * 1024, bufferLimit)
    : bufferLimit;
  const chunks = [];
  let total = 0;
  const iterator = req[Symbol.asyncIterator]();

  // A client that announces a huge Content-Length and then stops sending must
  // not hold the connection forever. The proxy's request timeout would
  // otherwise never start (it only covers the upstream fetch), and
  // proxyServer.requestTimeout is disabled for large uploads.
  let timedOut = false;
  const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        req.destroy(new Error('request body read timed out'));
      }, timeoutMs)
    : null;

  try {
    while (true) {
      const { value, done } = await iterator.next();
      if (done) {
        const buffer = Buffer.concat(chunks);
        return { buffer, preview: buffer, declared };
      }
      chunks.push(value);
      total += value.length;

      if (total > sniffLimit || (Number.isFinite(declared) && declared > bufferLimit && total >= sniffLimit)) {
        const prefix = Buffer.concat(chunks);
        const stream = Readable.from((async function* replay() {
          yield prefix;
          while (true) {
            const next = await iterator.next();
            if (next.done) return;
            yield next.value;
          }
        })(), { objectMode: false });
        return {
          stream,
          preview: prefix.subarray(0, 256 * 1024),
          declared: Number.isFinite(declared) ? declared : null,
        };
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (timedOut) {
      throw new Error('request body read timed out');
    }
  }
}

function requestBodyInfo(buffer, contentType = '', contentEncoding = '') {
  const result = { model: null, stream: false, parsed: null };
  if (!buffer?.length) return result;
  let payload = buffer;
  const encoding = String(contentEncoding).toLowerCase();
  try {
    const maxOutputLength = 4 * 1024 * 1024;
    if (encoding.includes('gzip')) payload = gunzipSync(buffer, { maxOutputLength });
    else if (encoding.includes('br')) payload = brotliDecompressSync(buffer, { maxOutputLength });
    else if (encoding.includes('deflate')) payload = inflateSync(buffer, { maxOutputLength });
  } catch {
    return result;
  }
  const looksJson = JSON_TYPE.test(contentType)
    || (payload[0] === 0x7b || payload[0] === 0x5b);
  if (!looksJson || payload.length > 4 * 1024 * 1024) return result;
  try {
    result.parsed = JSON.parse(payload.toString('utf8'));
    if (typeof result.parsed?.model === 'string') result.model = result.parsed.model.slice(0, 200);
    else if (Array.isArray(result.parsed?.model)) result.model = String(result.parsed.model[0] || '').slice(0, 200) || null;
    result.stream = result.parsed?.stream === true;
  } catch {
    // Bodies are not persisted; malformed JSON is simply forwarded untouched.
  }
  return result;
}

function findModel(value, depth = 0) {
  if (!value || depth > 7) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findModel(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== 'object') return null;
  for (const key of ['model', 'modelVersion', 'model_name']) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim().slice(0, 200);
  }
  for (const item of Object.values(value)) {
    if (item && typeof item === 'object') {
      const found = findModel(item, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function responseHeaders(upstream, req, requestId, isStream, allowedOrigin) {
  const headers = {};
  for (const [key, value] of upstream.headers.entries()) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (lower === 'content-encoding' || lower === 'set-cookie') continue;
    headers[key] = value;
  }
  if (allowedOrigin) {
    headers['access-control-allow-origin'] = allowedOrigin;
    headers['access-control-expose-headers'] = 'x-request-id, x-tokenflow-request-id, x-ratelimit-limit-requests, x-ratelimit-remaining-requests';
    headers.vary = 'Origin';
  }
  headers['x-tokenflow-request-id'] = requestId;
  headers['x-content-type-options'] = 'nosniff';
  headers['referrer-policy'] = 'no-referrer';
  // Protects against using the loopback proxy origin to render attacker HTML/SVG.
  headers['content-security-policy'] = "sandbox; default-src 'none'; frame-ancestors 'none'";
  if (isStream) {
    headers['cache-control'] = 'no-cache, no-transform';
    headers['x-accel-buffering'] = 'no';
  }
  return headers;
}

/**
 * Wait until the client socket drains — or stops existing, or the request is
 * aborted. The abort listener is what keeps a consumer that stalls *without*
 * disconnecting from parking this promise (and the whole forwarding loop)
 * forever: nothing else would ever fire, and the request timeout aborts only
 * the fetch, not this wait.
 */
function waitForDrain(res, signal) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onClose);
      if (signal) signal.removeEventListener('abort', onClose);
      resolve(ok);
    };
    const onDrain = () => done(true);
    const onClose = () => done(false);
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
    if (signal) {
      if (signal.aborted) return done(false);
      signal.addEventListener('abort', onClose, { once: true });
    }
  });
}


function createResponseParser(maxCaptureBytes, context = {}) {
  const mediaAccumulator = createMediaAccumulator(context);
  let mode = 'undecided';
  let firstBuffers = [];
  let firstBytes = 0;
  let jsonChunks = [];
  let jsonBytes = 0;
  let lineBuffer = '';
  let sseData = [];
  let sseDataBytes = 0;
  let skipEvent = false;
  let skipLongLine = false;
  const maxSseEventBytes = Math.min(maxCaptureBytes, 4 * 1024 * 1024);
  let decoder = new TextDecoder('utf-8');
  let capturedModel = null;
  let modelSearchBudget = 16;
  let observeCount = 0;
  const accumulator = createUsageAccumulator();

  function observeValue(value) {
    if (Array.isArray(value)) {
      // Gemini non-SSE streaming can return a JSON array of partial chunks.
      // Observe each element so input from one chunk and output from another
      // merge. Media is scanned per element (not on the array as well) so the
      // subtree is walked exactly once.
      for (const item of value) observeValue(item);
      return;
    }
    accumulator.observe(value);
    mediaAccumulator.observe(value);
    observeCount += 1;
    // The model is almost always in the first event of a stream. Walking every
    // later chunk just to re-find the same name is pure overhead on long
    // streams, so give the search a small bounded budget instead.
    if (!capturedModel && modelSearchBudget > 0) {
      modelSearchBudget -= 1;
      const model = findModel(value);
      if (model) capturedModel = model;
    }
  }

  function observePayload(payload) {
    const text = String(payload || '').trim();
    if (!text || text === '[DONE]' || text === 'DONE') return;
    try {
      observeValue(JSON.parse(text));
    } catch {
      // Ignore keepalives and malformed fragments.
    }
  }

  function processLine(line) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (!skipEvent && sseData.length) observePayload(sseData.join('\n'));
      sseData = [];
      sseDataBytes = 0;
      skipEvent = false;
      return;
    }
    if (skipEvent || trimmed.startsWith(':')) return;
    if (trimmed.startsWith('data:')) {
      const payload = trimmed.slice(5).trimStart();
      const size = Buffer.byteLength(payload);
      if (sseDataBytes + size > maxSseEventBytes) {
        // Oversized inline-image event: discard it, keep parsing later events.
        sseData = [];
        sseDataBytes = 0;
        skipEvent = true;
        return;
      }
      sseData.push(payload);
      sseDataBytes += size;
    } else if (mode === 'ndjson') observePayload(trimmed);
    else if (!trimmed.startsWith('event:') && !trimmed.startsWith('id:') && !trimmed.startsWith('retry:')) {
      // Some gateways omit the data: prefix on JSON lines.
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) observePayload(trimmed);
    }
  }

  function flushLines() {
    if (lineBuffer && !skipLongLine) {
      processLine(lineBuffer);
    }
    lineBuffer = '';
    skipLongLine = false;
    if (!skipEvent && sseData.length) observePayload(sseData.join('\n'));
    sseData = [];
    sseDataBytes = 0;
    skipEvent = false;
  }

  function decide(text, contentType) {
    if (SSE_TYPE.test(contentType)) return 'sse';
    const head = text.trimStart().slice(0, 512);
    // Some compatible gateways label SSE as application/json. A stream prefix is
    // a stronger signal than the (incorrect) content-type.
    if (/^(data:|event:|id:|:)/.test(head) || head.includes('\ndata:')) return 'sse';
    // NDJSON can also be mislabelled as application/json. When a line break is
    // followed by a JSON open brace/bracket, parse line-by-line instead of
    // treating the whole body as one JSON document.
    if (/\n[{[]/.test(head)) return 'ndjson';
    if (JSON_TYPE.test(contentType)) return 'json';
    return 'json';
  }

  function parseLines() {
    // Consume complete lines with a forward cursor and slice the remainder once.
    // Slicing the front of lineBuffer per line re-copies the tail every time,
    // which turns a long stream into quadratic work.
    let start = 0;
    let index;
    while ((index = lineBuffer.indexOf('\n', start)) >= 0) {
      let line = lineBuffer.slice(start, index);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      start = index + 1;
      if (skipLongLine) {
        skipLongLine = false;
        continue;
      }
      processLine(line);
    }
    if (start > 0) lineBuffer = lineBuffer.slice(start);
    if (lineBuffer.length > 4 * 1024 * 1024) {
      lineBuffer = '';
      skipLongLine = true;
    }
  }

  function feed(chunk, contentType = '') {
    if (!chunk?.length) return;
    if (mode === 'undecided' && !SSE_TYPE.test(contentType)
      && /^(image|audio|video|font)\/|^application\/octet-stream/i.test(contentType)) {
      mode = 'binary';
      return;
    }
    if (mode === 'binary') return;
    if (mode === 'undecided') {
      firstBuffers.push(chunk);
      firstBytes += chunk.length;
      // Keep the exact bytes; toString() at an arbitrary chunk edge can corrupt a
      // multi-byte UTF-8 character. 64 bytes is enough to detect JSON vs SSE.
      if (firstBytes < 64 && !SSE_TYPE.test(contentType)) return;
      const first = Buffer.concat(firstBuffers);
      firstBuffers = [];
      // latin1 keeps ASCII delimiters intact and is only used for sniffing.
      mode = decide(first.toString('latin1'), contentType);
      if (mode === 'json') {
        jsonChunks = [first];
        jsonBytes = first.length;
      } else {
        // The streaming decoder carries a partial multi-byte character into the
        // next chunk, while the full first buffer is still preserved.
        lineBuffer += decoder.decode(first, { stream: true });
        parseLines();
      }
      return;
    }

    if (mode === 'json') {
      if (jsonBytes < maxCaptureBytes) {
        jsonChunks.push(chunk);
        jsonBytes += chunk.length;
      }
      return;
    }

    lineBuffer += decoder.decode(chunk, { stream: true });
    parseLines();
  }

  function finish(contentType = '') {
    if (mode === 'binary') {
      return {
        usage: accumulator.snapshot(),
        model: capturedModel,
        media: mediaAccumulator.snapshot(),
        mediaKind: mediaAccumulator.kind,
        observeCount,
      };
    }
    if (mode === 'undecided') {
      const first = Buffer.concat(firstBuffers);
      mode = decide(first.toString('latin1'), contentType);
      if (mode === 'json') {
        jsonChunks = [first];
        jsonBytes = first.length;
      } else {
        lineBuffer += decoder.decode(first, { stream: true });
      }
    }
    if (mode === 'json') {
      const body = Buffer.concat(jsonChunks).toString('utf8').trim();
      if (body) {
        try {
          observeValue(JSON.parse(body));
        } catch {
          // A truncated/non-JSON body tells us nothing; the record is still kept.
        }
      }
    } else {
      lineBuffer += decoder.decode();
      parseLines();
      flushLines();
    }
    const usage = accumulator.snapshot();
    return {
      usage,
      model: capturedModel,
      media: mediaAccumulator.snapshot(),
      mediaKind: mediaAccumulator.kind,
      observeCount,
    };
  }

  return { feed, finish, get mode() { return mode; } };
}

function emptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
    usageFound: false,
  };
}

function relayingHeaders(req, contentLength = null, ip = null, settings = null) {
  const headers = new Headers();
  for (const [key, raw] of Object.entries(req.headers)) {
    if (raw == null) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower.startsWith('x-tokenflow-')) continue;
    if (lower === 'accept-encoding' || lower === 'expect' || lower === 'cookie') continue;
    if (Array.isArray(raw)) raw.forEach((value) => headers.append(key, value));
    else headers.set(key, raw);
  }
  if (contentLength && contentLength > 0) headers.set('content-length', String(contentLength));
  // Admin header overrides (UA, gateway-specific usage headers, …) apply after
  // the client copy but before the forwarded-for headers, which stay ours.
  applyHeaderOverrides(headers, settings);
  const clientAddress = ip ?? clientIp(req);
  if (clientAddress) headers.set('x-forwarded-for', clientAddress);
  headers.set('x-forwarded-proto', 'http');
  return headers;
}

function safeErrorCode(error) {
  return sanitizeText(
    String(error?.cause?.code || error?.code || error?.name || 'network_error'),
    80,
  ) || 'network_error';
}

function respondError(res, status, message, extra = {}) {
  if (res.headersSent) {
    if (!res.destroyed) res.end();
    return;
  }
  const payload = Buffer.from(JSON.stringify({
    error: {
      type: 'tokenflow_proxy_error',
      message,
      ...extra,
    },
  }));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function forbidden(res, message = '该来源不允许访问本地代理') {
  const payload = Buffer.from(JSON.stringify({
    error: { type: 'tokenflow_origin_denied', message },
  }));
  res.writeHead(403, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function preflight(req, res, allowedOrigin) {
  if (!allowedOrigin) return forbidden(res);
  res.writeHead(204, {
    'access-control-allow-origin': allowedOrigin,
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS,HEAD',
    'access-control-allow-headers': req.headers['access-control-request-headers'] || '*',
    'access-control-max-age': '86400',
    'vary': 'Origin, Access-Control-Request-Headers',
  });
  res.end();
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

async function cancelBody(body) {
  try {
    await body?.cancel();
  } catch {
    // The socket is already gone; nothing left to release.
  }
}

// ---- Held streaming mode -------------------------------------------------
// A downstream client that gives up when response headers take too long (DSH
// allows 15s) would fail every slow upstream. For streaming requests the proxy
// therefore answers 200 + SSE *before* contacting the upstream, keeps the
// connection warm with SSE comment frames, and only then forwards the real
// stream. Comments are ignored by every SSE parser, so they cannot be mistaken
// for content.
const HELD_KEEPALIVE_FRAME = Buffer.from(': tokenflow keep-alive\n\n');
const HELD_DONE_FRAME = Buffer.from('data: [DONE]\n\n');
const HELD_HEARTBEAT_DEFAULT_MS = 3_000;
const HELD_ERROR_BODY_LIMIT = 64 * 1024;
const HELD_ERROR_BODY_WAIT_MS = 5_000;

function heldHeartbeatInterval(settings) {
  const value = Number(settings?.holdHeartbeatMs);
  return Number.isFinite(value) ? Math.max(50, Math.round(value)) : HELD_HEARTBEAT_DEFAULT_MS;
}

function heldHeaders(allowedOrigin, requestId) {
  const headers = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'x-accel-buffering': 'no',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
    'x-tokenflow-request-id': requestId,
  };
  if (allowedOrigin) {
    headers['access-control-allow-origin'] = allowedOrigin;
    headers['access-control-expose-headers'] = 'x-request-id, x-tokenflow-request-id, x-ratelimit-limit-requests, x-ratelimit-remaining-requests';
    headers.vary = 'Origin';
  }
  return headers;
}

/**
 * The Open-Style error frame used when the 200 was already sent and the failure
 * can only travel inside the stream: one data event carrying the error object,
 * then [DONE] so a client ends cleanly instead of waiting for more bytes.
 */
function heldErrorFrame({ status, message, code, requestId }) {
  const payload = {
    error: {
      message,
      type: 'tokenflow_proxy_error',
      code,
      status,
      request_id: requestId,
    },
  };
  return Buffer.from(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`);
}

/** Pull a human-readable message out of an upstream error/JSON body. */
function heldErrorMessage(raw, fallback) {
  const text = String(raw ?? '').trim();
  if (!text) return fallback;
  try {
    const value = JSON.parse(text);
    const message = value?.error?.message ?? value?.message ?? value?.error;
    if (typeof message === 'string' && message.trim()) return sanitizeText(message.trim(), 250);
    if (value?.error && typeof value.error === 'object') {
      const nested = value.error.message ?? value.error.detail;
      if (typeof nested === 'string' && nested.trim()) return sanitizeText(nested.trim(), 250);
    }
  } catch {
    // Not JSON: the raw text is the message.
  }
  return sanitizeText(text, 250);
}

/** Read at most `limit` bytes as UTF-8; a truncated body is still useful. */
async function readBoundedText(stream, limit = HELD_ERROR_BODY_LIMIT) {
  if (!stream) return '';
  const chunks = [];
  let size = 0;
  try {
    for await (const raw of stream) {
      const chunk = raw instanceof Uint8Array ? raw : Buffer.from(raw);
      if (size + chunk.length > limit) break;
      chunks.push(chunk);
      size += chunk.length;
    }
  } catch {
    // Whatever arrived before the socket died is enough for an error message.
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchFollowingSafeRedirects(startUrl, options, config, ownAddresses, rejectSelfTarget) {
  let current = startUrl;
  let method = options.method;
  let body = options.body;
  const headers = new Headers(options.headers);
  const streamBody = Boolean(body && typeof body.getReader === 'function');

  for (let hop = 0; hop <= 5; hop += 1) {
    const response = await fetch(current, {
      ...options,
      method,
      body,
      headers,
      redirect: 'manual',
    });
    const location = response.headers.get('location');
    if (!REDIRECT_STATUS.has(response.status) || !location) {
      return { response, finalUrl: current };
    }
    if (hop === 5) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      throw new ProxyUrlError('上游重定向次数过多', 502);
    }

    let next;
    try {
      next = new URL(location, current);
      validateTarget(next, config, ownAddresses);
      await rejectSelfTarget(next);
    } catch (error) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      if (error instanceof ProxyUrlError) throw error;
      throw new ProxyUrlError('上游重定向目标无效', 502);
    }

    if (next.origin !== current.origin) {
      headers.delete('authorization');
      headers.delete('cookie');
      headers.delete('proxy-authorization');
    }
    if (method !== 'GET' && method !== 'HEAD' && response.status !== 307 && response.status !== 308) {
      method = 'GET';
      body = undefined;
      headers.delete('content-type');
      headers.delete('content-length');
    } else if (streamBody && body !== undefined && (response.status === 307 || response.status === 308)) {
      // Only reject when the current hop still carries the original stream
      // body. After a 302/303 the method is already GET and body is gone, so a
      // later 307/308 must be followed normally instead of failing.
      try { await response.body?.cancel(); } catch { /* ignore */ }
      throw new ProxyUrlError('流式请求体无法跟随 307/308 重定向', 502);
    }

    try { await response.body?.cancel(); } catch { /* ignore */ }
    current = next;
  }
  throw new ProxyUrlError('上游重定向次数过多', 502);
}

/**
 * Build the self-target gate shared by the first hop and every redirect hop.
 *
 * Exported for tests: the "resolves elsewhere, allowed" branch cannot be
 * exercised over real HTTP without a name that genuinely resolves, so the gate
 * is unit-tested directly with an injected lookup.
 */
export function createSelfTargetGuard({ config, ownAddresses = new Set(), lookup = dnsLookup }) {
  const ownIpSet = new Set(
    [...ownAddresses]
      .filter((value) => isIP(value) !== 0)
      .map((value) => normalizeHost(value)),
  );
  return {
    ownIpSet,
    reject(url) {
      return rejectResolvedSelfTarget(url, config, ownIpSet, lookup);
    },
  };
}

export function createProxyHandler({
  config,
  store,
  onRecord,
  ownAddresses = new Set(),
  lookup = dnsLookup,
  adminConfig = null,
}) {
  const { reject: rejectSelfTarget } = createSelfTargetGuard({ config, ownAddresses, lookup });
  const admin = adminConfig || createAdminConfig({ store });

  return async function proxyHandler(req, res) {
    // / with no target header is the local admin page. A request that names an
    // upstream still proxies normally, even on "/". Admin traffic bypasses the
    // API-origin/preflight rules: it is loopback-only, same-origin-only and has
    // no CORS surface at all.
    const pathOnly = (req.url || '').split('?')[0];
    const isAdminApi = pathOnly === '/__tokenflow/admin/config'
      || pathOnly === '/__tokenflow/admin/config/';
    const isAdminRoot = (pathOnly === '/' || pathOnly === '')
      && !req.headers['x-tokenflow-target']
      && !req.headers['x-tokenflow-upstream'];
    if (isAdminApi || isAdminRoot) {
      if (!isLoopbackRequest(req) || !isLoopbackHostHeader(req.headers.host)) {
        return text(res, 403, '代理管理页面仅允许本机访问');
      }
      const site = String(req.headers['sec-fetch-site'] || '');
      if (site === 'cross-site' || site === 'same-site') {
        return text(res, 403, '代理管理页面仅允许同源访问');
      }
      if (req.headers.origin && !isSameOriginHost(req.headers.origin, req.headers.host)) {
        return text(res, 403, '代理管理页面仅允许同源访问');
      }
      if (isAdminApi && req.method === 'OPTIONS') {
        res.writeHead(405, { allow: 'GET, HEAD, PUT, POST', 'cache-control': 'no-store' });
        return res.end();
      }
      if (isAdminApi) return handleAdminApi(req, res, admin);
      return serveAdminPage(req, res);
    }

    const requestOrigin = req.headers.origin;
    const allowedOrigin = isAllowedOrigin(requestOrigin);
    if (requestOrigin && !allowedOrigin) return forbidden(res);
    if (req.headers['sec-fetch-site'] === 'cross-site' && !allowedOrigin) return forbidden(res);

    if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
      return preflight(req, res, allowedOrigin);
    }

    if (req.url === '/health' || req.url === '/healthz') {
      return json(res, 200, {
        ok: true,
        service: 'tokenflow-proxy',
        version: config.version,
      });
    }
    if (req.headers['sec-fetch-mode'] === 'navigate') {
      return forbidden(res, '本地代理仅供 API 客户端调用，请勿在浏览器中直接打开上游地址');
    }

    const settings = admin.get();
    const started = Date.now();
    const requestId = crypto.randomUUID();
    const ip = clientIp(req);
    let target;
    try {
      target = resolveTarget(req, config, ownAddresses);
      // Blocks DNS names that merely resolve back to this machine before any
      // byte is forwarded — the stacked-URL loop would multiply the ledger.
      await rejectSelfTarget(target);
    } catch (error) {
      req.resume();
      return respondError(res, error.status || 400, error.message, {
        hint: 'BaseURL 形如 http://localhost:8787/https://api.openai.com/v1',
        dashboard: `http://localhost:${config.dashPort}/`,
      });
    }

    let body = null;
    let bodyStream = null;
    let bodyPreview = Buffer.alloc(0);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        const read = await readRequestBody(req, config.maxBodyBytes, config.proxyTimeoutMs);
        if (read.stream) {
          bodyStream = read.stream;
          bodyPreview = read.preview;
        } else {
          body = read.buffer;
          bodyPreview = read.buffer;
        }
      } catch (error) {
        return respondError(res, 400, `读取请求体失败：${error.message}`);
      }
    }

    const contentType = String(req.headers['content-type'] || '');
    // Parsing a multi-megabyte JSON body just to read `model`/`stream` is pure
    // overhead on vision requests. Above 256 KiB an uncompressed body is
    // sniffed from its prefix instead; those fields always sit near the top.
    let bodyInfo = body
      ? (body.length > 256 * 1024 && !req.headers['content-encoding']
          ? requestHintsFromPrefix(body, contentType)
          : requestBodyInfo(body, contentType, req.headers['content-encoding']))
      : requestHintsFromPrefix(bodyPreview, contentType);
    // A large uncompressed body is only sniffed from its prefix above, and the
    // `stream` flag usually sits after the messages array. Scan the full buffer
    // so held mode (and usage injection) still recognises the request.
    if (!bodyInfo.stream && body && !req.headers['content-encoding'] && hasStreamFlag(body)) {
      bodyInfo = { ...bodyInfo, stream: true };
    }
    // Ask OpenAI-compatible streaming endpoints for a usage tail when the
    // client did not request one; the response filter below decides whether
    // that synthetic tail is visible to the client.
    const usageCapture = maybeInjectUsage({
      req,
      body,
      bodyInfo,
      target,
      settings,
    });
    body = usageCapture.body;
    bodyInfo = usageCapture.bodyInfo;
    const modelFromPath = target.pathname.match(/\/models\/([^/:]+)/)?.[1] || null;
    const requestModel = bodyInfo.model || safeDecodeOrNull(modelFromPath);
    const streamHint = bodyInfo.stream
      || /streamGenerateContent|:stream/i.test(target.pathname)
      || /text\/event-stream/i.test(String(req.headers.accept || ''));

    // Provider identity is the upstream base URL host (plus non-default port).
    // Never guess from the model ID.
    const provider = target.host || target.hostname || 'Unknown';
    const retryPolicy = resolveRetryPolicy(settings);
    // -1 on both the per-attempt and the total timeout means "no time-based
    // stop at all": the request then ends only when the client disconnects
    // (recorded as 499) or the stream fails. The whole-request PROXY_TIMEOUT_MS
    // is skipped as well — otherwise its default 10-minute cap would silently
    // end a run that the admin explicitly marked unlimited.
    const unlimitedTime = !Number.isFinite(retryPolicy.attemptTimeoutMs)
      && !Number.isFinite(retryPolicy.totalTimeoutMs);
    const controller = new AbortController();
    const timeout = unlimitedTime
      ? null
      : setTimeout(() => controller.abort('upstream_timeout'), config.proxyTimeoutMs);
    timeout?.unref?.();

    let clientClosed = false;
    const onClientClose = () => {
      if (!res.writableEnded) {
        clientClosed = true;
        controller.abort('client_closed');
      }
    };
    res.on('close', onClientClose);

    // ---- Held streaming mode ---------------------------------------------
    // Write 200 + SSE headers before the upstream is contacted so a downstream
    // queue/header timeout (DSH: 15s) can never fire while the model thinks.
    // Heartbeats are comment frames: valid SSE, invisible to content parsers.
    const held = settings.holdEnabled !== false
      && Boolean(streamHint)
      && req.method !== 'HEAD';
    const heartbeatIntervalMs = heldHeartbeatInterval(settings);
    let heartbeatTimer = null;
    const stopHeartbeat = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };
    const writeHeartbeat = () => {
      if (res.destroyed || res.writableEnded) {
        stopHeartbeat();
        return;
      }
      try {
        res.write(HELD_KEEPALIVE_FRAME);
      } catch {
        stopHeartbeat();
      }
    };
    if (held) {
      res.writeHead(200, heldHeaders(allowedOrigin, requestId));
      res.flushHeaders?.();
      writeHeartbeat();
      heartbeatTimer = setInterval(writeHeartbeat, heartbeatIntervalMs);
      heartbeatTimer.unref?.();
    }

    const replayable = !bodyStream;
    // The retry window starts with the first upstream attempt, not with the
    // request arrival: time spent reading the client body is not a retry.
    // An unlimited total becomes Infinity, so every budget comparison is a
    // no-op and only the client can end the loop.
    const retryDeadline = Number.isFinite(retryPolicy.totalTimeoutMs)
      ? Date.now() + retryPolicy.totalTimeoutMs
      : Number.POSITIVE_INFINITY;
    const retryLimitLabel = Number.isFinite(retryPolicy.maxRetries) ? retryPolicy.maxRetries : '∞';
    const outgoingBody = bodyStream
      ? Readable.toWeb(bodyStream)
      : (req.method === 'GET' || req.method === 'HEAD' ? undefined : body);

    let upstream = null;
    let retries = 0;
    let attempts = 0;
    let lastError = null;
    let lastTimedOut = false;
    let budgetExhausted = false;

    for (;;) {
      attempts += 1;
      // Each attempt gets its own controller so a timeout aborts this fetch
      // only. The request-wide controller still aborts every attempt when the
      // client disconnects or the overall PROXY_TIMEOUT_MS fires.
      const attemptController = new AbortController();
      const abortAttempt = () => attemptController.abort(controller.signal.reason);
      if (controller.signal.aborted) abortAttempt();
      else controller.signal.addEventListener('abort', abortAttempt, { once: true });

      // The per-attempt budget is capped by whatever is left of the retry
      // window, and it only covers connection + response headers: the body of
      // an accepted response keeps streaming under the idle watchdog. With both
      // timeouts unlimited the cap is Infinity and no timer is armed at all.
      const remainingMs = Number.isFinite(retryDeadline)
        ? Math.max(1, retryDeadline - Date.now())
        : Number.POSITIVE_INFINITY;
      const attemptTimeoutMs = Math.min(retryPolicy.attemptTimeoutMs, remainingMs);
      let attemptTimedOut = false;
      const attemptTimer = Number.isFinite(attemptTimeoutMs)
        ? setTimeout(() => {
            attemptTimedOut = true;
            attemptController.abort('attempt_timeout');
          }, Math.max(1, attemptTimeoutMs))
        : null;
      attemptTimer?.unref?.();

      let retryDelay = null;
      try {
        const fetched = await fetchFollowingSafeRedirects(target, {
          method: req.method,
          // Streaming bodies are forwarded chunked: the client's declared
          // Content-Length cannot be trusted (a lying length makes undici throw
          // and turns a large upload into a 502), so we never re-send it.
          headers: relayingHeaders(req, null, ip, settings),
          body: outgoingBody,
          duplex: bodyStream ? 'half' : undefined,
          signal: attemptController.signal,
        }, config, ownAddresses, rejectSelfTarget);
        upstream = fetched.response;
        lastError = null;
        lastTimedOut = false;

        if (retryPolicy.enabled && !clientClosed && !controller.signal.aborted
          && isRetriableStatus(upstream.status)) {
          const waitBudget = Math.max(0, retryDeadline - Date.now());
          // A provider hint wins over our own backoff, but both must fit inside
          // what is left of the retry window.
          const delay = retryAfterDelayMs(upstream.headers.get('retry-after'))
            ?? backoffDelayMs(retries);
          if (retries < retryPolicy.maxRetries && replayable && delay < waitBudget) {
            retryDelay = delay;
          }
        }
        if (retryDelay != null) {
          const retriedStatus = upstream.status;
          // Fire-and-forget: cancel() can wait on a body the provider never
          // finishes, and the retry must not inherit that wait.
          void cancelBody(upstream.body);
          upstream = null;
          retries += 1;
          console.warn(
            `[proxy] ${req.method} ${target.host}${target.pathname} · 上游 ${retriedStatus} · `
            + `第 ${retries}/${retryLimitLabel} 次重试（${retryDelay}ms 后）`,
          );
        }
      } catch (error) {
        lastError = error;
        lastTimedOut = attemptTimedOut;
        // A timed-out attempt is the textbook transient failure; other aborts
        // (client gone, overall timeout) are filtered by `controller.signal`.
        const retriableFailure = attemptTimedOut
          || (!(error instanceof ProxyUrlError)
            && isRetriableNetworkError(error, { method: req.method }));
        if (retryPolicy.enabled && !clientClosed && !controller.signal.aborted
          && retries < retryPolicy.maxRetries
          && replayable
          && retriableFailure) {
          const waitBudget = Math.max(0, retryDeadline - Date.now());
          const delay = backoffDelayMs(retries);
          if (delay < waitBudget) retryDelay = delay;
        }
        if (retryDelay != null) {
          retries += 1;
          const reason = attemptTimedOut
            ? '单次尝试超时'
            : `上游连接失败（${safeErrorCode(error)}）`;
          console.warn(
            `[proxy] ${req.method} ${target.host}${target.pathname} · `
            + `${reason} · 第 ${retries}/${retryLimitLabel} 次重试（${retryDelay}ms 后）`,
          );
        }
      } finally {
        if (attemptTimer) clearTimeout(attemptTimer);
        // The abort->attempt link is deliberately NOT removed here: an accepted
        // response keeps streaming under the request-wide controller, so the
        // client-close and stream-idle aborts must still reach the fetch body.
      }

      if (retryDelay == null) break;
      if (!(await sleep(retryDelay, controller.signal))) break;
      if (clientClosed || controller.signal.aborted) break;
      if (retryDeadline - Date.now() <= 0) {
        // Between-attempt budget exhaustion: the previous retriable response
        // was already discarded, so report the timeout instead of firing a
        // zero-length attempt at an upstream that keeps failing.
        budgetExhausted = true;
        break;
      }
    }

    if (!upstream) {
      stopHeartbeat();
      clearTimeout(timeout);
      res.off('close', onClientClose);
      const timedOut = lastTimedOut || budgetExhausted
        || controller.signal.reason === 'upstream_timeout';
      const status = clientClosed
        ? 499
        : lastError instanceof ProxyUrlError
          ? lastError.status
          : timedOut
            ? 504
            : 502;
      const retryNote = retries > 0 ? `，已重试 ${retries} 次（共 ${attempts} 次尝试）` : '';
      const message = clientClosed
        ? '客户端已断开'
        : lastError instanceof ProxyUrlError
          ? `${lastError.message}${retryNote}`
          : budgetExhausted
            ? `上游持续失败，重试预算已用尽${retryNote}`
            : timedOut
              ? `上游请求超时${retryNote}`
              : `无法连接上游（${safeErrorCode(lastError)}）${retryNote}`;
      const record = {
        ts: started,
        provider,
        model: requestModel,
        method: req.method,
        host: target.host,
        path: target.pathname,
        status,
        stream: Boolean(streamHint),
        ...emptyUsage(),
        latencyMs: Date.now() - started,
        ttfbMs: null,
        bytesOut: 0,
        usageNote: held ? '已提前返回 200，错误以流内事件下发' : null,
        error: sanitizeText(message, 250),
        clientIp: ip,
        userAgent: req.headers['user-agent'],
        requestId,
      };
      persist(store, record, onRecord);
      if (!clientClosed) {
        if (held) {
          const code = budgetExhausted || timedOut
            ? 'upstream_timeout'
            : (lastError instanceof ProxyUrlError ? 'proxy_target_rejected' : 'upstream_unreachable');
          res.end(heldErrorFrame({ status, message, code, requestId }));
        } else {
          respondError(res, status, message);
        }
      }
      return;
    }

    if (held && upstream.status >= 400) {
      // The 200 is already on the wire, so the upstream's error can only travel
      // inside the stream. Drain (a bounded part of) the error body first so the
      // client sees the provider's own message instead of a generic one.
      stopHeartbeat();
      const ttfbMs = Date.now() - started;
      const drainTimer = setTimeout(() => { void cancelBody(upstream.body); }, HELD_ERROR_BODY_WAIT_MS);
      const rawError = await readBoundedText(upstream.body);
      clearTimeout(drainTimer);
      clearTimeout(timeout);
      res.off('close', onClientClose);
      const message = heldErrorMessage(rawError, `上游返回 ${upstream.status}`);
      const record = {
        ts: started,
        provider,
        model: requestModel,
        method: req.method,
        host: target.host,
        path: target.pathname,
        status: upstream.status,
        stream: true,
        ...emptyUsage(),
        latencyMs: Date.now() - started,
        ttfbMs,
        bytesOut: 0,
        usageNote: '已提前返回 200，上游错误以流内事件下发',
        error: sanitizeText(message, 250),
        clientIp: ip,
        userAgent: req.headers['user-agent'],
        requestId,
      };
      persist(store, record, onRecord);
      if (!clientClosed && !res.destroyed && !res.writableEnded) {
        res.end(heldErrorFrame({
          status: upstream.status,
          message,
          code: 'upstream_error',
          requestId,
        }));
      }
      return;
    }

    const ttfbMs = Date.now() - started;
    const responseType = String(upstream.headers.get('content-type') || '');
    const isStream = SSE_TYPE.test(responseType)
      || Boolean(streamHint && upstream.body && !/json/i.test(responseType));
    const parser = createResponseParser(config.maxCaptureBytes, {
      pathname: target.pathname,
      model: requestModel,
    });
    // Only strip the tail we caused to exist: a client that explicitly asked
    // for include_usage still receives it, and an upstream that already sent
    // usage on its own is never rewritten.
    const stripInjectedUsage = usageCapture.injected
      && !usageCapture.clientRequested
      && settings.stripInjectedUsage !== false
      && /text\/event-stream/i.test(responseType);
    const usageStripper = stripInjectedUsage ? createSseUsageStripper() : null;
    let bytesOut = 0;
    let streamError = null;
    let streamTimedOut = false;
    let model = requestModel;

    if (!held) {
      res.writeHead(upstream.status, responseHeaders(upstream, req, requestId, isStream, allowedOrigin));
      res.flushHeaders?.();
    }

    if (held && !SSE_TYPE.test(responseType)) {
      // The client is already reading SSE, so a rare non-streaming upstream
      // answer is bridged into one data event instead of raw JSON bytes.
      stopHeartbeat();
      const drainTimer = setTimeout(() => { void cancelBody(upstream.body); }, HELD_ERROR_BODY_WAIT_MS * 4);
      const bodyText = await readBoundedText(
        upstream.body,
        Math.min(config.maxCaptureBytes, 4 * 1024 * 1024),
      );
      clearTimeout(drainTimer);
      if (bodyText) parser.feed(Buffer.from(bodyText, 'utf8'), responseType);
      if (!clientClosed && !res.destroyed && !res.writableEnded) {
        if (bodyText) {
          const frame = Buffer.from(`data: ${bodyText}\n\n`);
          bytesOut += frame.length;
          res.write(frame);
        }
        bytesOut += HELD_DONE_FRAME.length;
        res.write(HELD_DONE_FRAME);
        res.end();
      }
    } else if (upstream.body && req.method !== 'HEAD') {
      // Output-stall watchdog: "activity" is a byte actually handed to the
      // client, so it fires whether the upstream stops sending or the consumer
      // stops reading. Without it a stalled-but-open client parked the loop in
      // waitForDrain forever — no error, no record, upstream socket held.
      let lastWriteAt = Date.now();
      const idleTimer = setInterval(() => {
        if (Date.now() - lastWriteAt >= config.streamIdleTimeoutMs) {
          controller.abort('stream_idle');
        }
      }, 500);
      idleTimer.unref?.();

      const markClientClosed = () => {
        clientClosed = true;
        controller.abort(new Error('client_closed'));
      };

      /** true = written, false = client gone, Promise<boolean> = waiting for drain. */
      const sendChunk = (data) => {
        if (!data || !data.length) return true;
        if (res.destroyed || res.writableEnded) return false;
        bytesOut += data.length;
        if (res.write(data)) {
          lastWriteAt = Date.now();
          return true;
        }
        return waitForDrain(res, controller.signal).then((drained) => {
          if (!drained || res.destroyed || res.writableEnded) return false;
          lastWriteAt = Date.now();
          return true;
        });
      };

      try {
        let firstChunk = true;
        for await (const rawChunk of upstream.body) {
          if (firstChunk) {
            // Real bytes are flowing now; the hold heartbeat has done its job.
            firstChunk = false;
            stopHeartbeat();
          }
          // undici hands us a Uint8Array; res.write and the parser both accept
          // it directly. Copying into a Buffer per chunk was measurable on
          // large media/stream responses.
          const chunk = rawChunk instanceof Uint8Array ? rawChunk : Buffer.from(rawChunk);
          parser.feed(chunk, responseType);
          const outgoing = usageStripper ? usageStripper.push(chunk) : chunk;
          if (!outgoing || !outgoing.length) continue;
          // Fast path: when the socket accepts the chunk immediately, skip the
          // await entirely; only a full kernel buffer parks the forwarding loop.
          const sent = sendChunk(outgoing);
          if (sent === false) {
            markClientClosed();
            break;
          }
          if (sent !== true && !(await sent)) {
            markClientClosed();
            break;
          }
        }
        if (!res.writableEnded && !res.destroyed) {
          const tail = usageStripper?.finish();
          if (tail && tail.length) {
            const sent = sendChunk(tail);
            if (sent === false) markClientClosed();
            else if (sent !== true && !(await sent)) markClientClosed();
          }
        }
        if (!res.writableEnded && !res.destroyed) res.end();
      } catch (error) {
        streamError = error;
        streamTimedOut = controller.signal.reason === 'upstream_timeout'
          || controller.signal.reason === 'stream_idle';
        if (clientClosed) {
          // The client went away; keep the partial record.
        } else if (controller.signal.reason === 'stream_idle') {
          streamError = new Error('流式输出停滞超过空闲上限，已中断');
        } else if (streamTimedOut) {
          streamError = new Error('上游响应超时');
        } else {
          streamError = new Error(`上游响应中断（${safeErrorCode(error)}）`);
        }
        if (!res.writableEnded && !res.destroyed) {
          if (held) {
            // Headers said 200 already, so end the stream with an error event
            // instead of destroying the connection under the client.
            stopHeartbeat();
            const errorStatus = streamTimedOut ? 504 : 502;
            res.end(heldErrorFrame({
              status: errorStatus,
              message: streamError.message,
              code: streamTimedOut ? 'upstream_timeout' : 'upstream_stream_error',
              requestId,
            }));
          } else {
            res.destroy(error);
          }
        }
      }

      clearInterval(idleTimer);
    } else {
      res.end();
    }

    stopHeartbeat();
    clearTimeout(timeout);
    res.off('close', onClientClose);

    const parsed = parser.finish(responseType);
    const media = parsed.media || { images: 0, audioMs: 0, videoMs: 0, characters: 0 };
    // Direct binary image responses have no JSON object to inspect.
    const binaryImage = /^image\//i.test(responseType)
      || (parsed.mediaKind === 'image' && /^application\/octet-stream/i.test(responseType));
    if (binaryImage && upstream.status < 400 && req.method !== 'HEAD') {
      media.images = Math.max(media.images, 1);
    }
    if (!model) model = parsed.model || null;
    let status = upstream.status;
    let errorText = null;
    if (clientClosed) {
      status = 499;
      errorText = '客户端在响应完成前断开';
    } else if (streamError) {
      status = streamTimedOut ? 504 : 502;
      errorText = sanitizeText(streamError.message, 250);
    }

    let usageNote = null;
    const hasMedia = media.images > 0 || media.audioMs > 0 || media.videoMs > 0 || media.characters > 0;
    if (status < 400 && !parsed.usage.usageFound && !hasMedia && req.method !== 'HEAD'
      && upstream.status !== 204 && upstream.status !== 304) {
      if (/^audio\//i.test(responseType)) usageNote = '二进制音频响应，未返回 usage';
      else if (/^video\//i.test(responseType)) usageNote = '二进制视频响应，未返回 usage';
      else if (/^image\//i.test(responseType)) usageNote = '二进制图片响应，未返回 usage';
      else usageNote = '未识别到 usage，已原样转发';
    }
    if (held && status >= 400 && !usageNote) {
      usageNote = '已提前返回 200，错误以流内事件下发';
    }

    const record = {
      ts: started,
      provider,
      model,
      method: req.method,
      host: target.host,
      path: target.pathname,
      status,
      stream: Boolean(streamHint) || isStream || parser.mode === 'sse',
      ...parsed.usage,
      ...media,
      latencyMs: Date.now() - started,
      ttfbMs,
      bytesOut,
      usageNote,
      error: errorText,
      rawUsage: parsed.usage.usageFound ? parsed.usage : null,
      clientIp: ip,
      userAgent: req.headers['user-agent'],
      requestId,
    };
    persist(store, record, onRecord);
  };
}

function safeDecodeOrNull(value) {
  if (!value) return null;
  try {
    return decodeURIComponent(value).slice(0, 200);
  } catch {
    return String(value).slice(0, 200);
  }
}

function persist(store, record, onRecord) {
  try {
    record.id = store.insertRecord(record);
    onRecord?.(record);
  } catch (error) {
    console.error('[tokenflow] 写入用量记录失败:', error.message);
  }
}
