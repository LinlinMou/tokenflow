import { networkInterfaces } from 'node:os';

export function nowMs() {
  return Date.now();
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function json(res, status, body, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store, max-age=0',
    ...extraHeaders,
  });
  res.end(payload);
}

export function text(res, status, body, extraHeaders = {}) {
  const payload = Buffer.from(body);
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store, max-age=0',
    ...extraHeaders,
  });
  res.end(payload);
}

export function safeInt(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

export function sanitizeText(value, maxLength = 300) {
  if (typeof value !== 'string') return null;
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLength) || null;
}

/**
 * Client address for the ledger.
 *
 * A reverse proxy on the loopback peer (cloudflared, nginx, …) is the only
 * chain entitled to name the client: `CF-Connecting-IP` and then
 * `x-forwarded-for` are honoured there and nowhere else. Trusting them from a
 * LAN peer would let any client forge the recorded IP.
 */
export function clientIp(req) {
  const peer = req.socket?.remoteAddress || '';
  const peerIsLoopback = peer === ''
    || peer === '::1'
    || peer === '::ffff:127.0.0.1'
    || peer.startsWith('127.');

  let address = peer;
  if (peerIsLoopback) {
    const firstOf = (value) => (Array.isArray(value) ? value[0] : value)
      ?.split(',')[0]
      ?.trim();
    // Cloudflare's header is a single edge-verified value, so it wins over the
    // append-only forwarded list a client could have seeded earlier.
    address = firstOf(req.headers['cf-connecting-ip'])
      || firstOf(req.headers['x-forwarded-for'])
      || address;
  }

  return address.replace(/^::ffff:/, '').slice(0, 64) || null;
}

export function localDay(ts) {
  const date = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function localHourKey(ts) {
  const date = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}`;
}

export function localHourStart(ts) {
  const date = new Date(ts);
  date.setMinutes(0, 0, 0);
  return date.getTime();
}

export function lanAddresses(port) {
  const result = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) result.push(`http://${entry.address}:${port}`);
    }
  }
  return result;
}

/**
 * Approximate on-disk database size.
 *
 * Callers that poll this (health + overview on every dashboard refresh) pass
 * their already-prepared PRAGMA statements so no SQL is re-compiled per call.
 */
export function dbSizeBytes(db, pageCountStatement = null, pageSizeStatement = null) {
  try {
    const pageCount = pageCountStatement
      ? pageCountStatement.get()?.page_count ?? 0
      : db.prepare('PRAGMA page_count').get()?.page_count ?? 0;
    const pageSize = pageSizeStatement
      ? pageSizeStatement.get()?.page_size ?? 0
      : db.prepare('PRAGMA page_size').get()?.page_size ?? 0;
    return Number(pageCount) * Number(pageSize);
  } catch {
    return 0;
  }
}
