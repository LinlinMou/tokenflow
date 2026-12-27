import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_ADMIN_CONFIG } from '../src/admin-config.js';
import { createProxyHandler } from '../src/proxy.js';
import { Store } from '../src/store.js';

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startUpstream(handler) {
  const hits = [];
  const server = createServer(async (req, res) => {
    const body = await readBody(req).catch(() => Buffer.alloc(0));
    hits.push({ body, headers: req.headers });
    await handler(req, res, hits.length - 1);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

async function fixture(t, { handler, config: overrides = {}, settings = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenflow-hold-'));
  const store = new Store(join(dir, 'test.db')).init();
  const mock = await startUpstream(handler);
  const records = [];
  const config = {
    version: '1.0.0',
    proxyPort: 0,
    dashPort: 8788,
    proxyTimeoutMs: 30_000,
    maxBodyBytes: 8 * 1024 * 1024,
    maxCaptureBytes: 1024 * 1024,
    defaultUpstream: '',
    proxyPublicUrl: '',
    streamIdleTimeoutMs: 300_000,
    ...overrides,
  };
  const adminSettings = {
    ...DEFAULT_ADMIN_CONFIG,
    holdEnabled: true,
    holdHeartbeatMs: 100,
    retryMaxRetries: 2,
    retryTotalTimeoutMs: 10_000,
    retryAttemptTimeoutMs: 5_000,
    ...settings,
  };
  const server = createServer(createProxyHandler({
    config,
    store,
    onRecord: (record) => records.push(record),
    ownAddresses: new Set(),
    adminConfig: { get: () => adminSettings },
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  config.proxyPort = server.address().port;
  const base = `http://127.0.0.1:${config.proxyPort}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await mock.close();
    try { store.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return { base, mock, records };
}

async function waitFor(check, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('waitFor timeout');
}

function proxyUrl(base, mock, path) {
  return `${base}/${mock.base}${path}`;
}

const JSON_HEADERS = { 'content-type': 'application/json' };
const STREAM_BODY = JSON.stringify({ model: 'gpt-hold', stream: true, messages: [{ role: 'user', content: 'hi' }] });

function sseChunk(content, usage) {
  const chunk = {
    id: 'chatcmpl-hold',
    object: 'chat.completion.chunk',
    model: 'gpt-hold',
    choices: [{ index: 0, delta: { content } }],
  };
  if (usage) chunk.usage = usage;
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

test('answers a streaming request with 200 and heartbeats before the upstream speaks', async (t) => {
  const { base, mock, records } = await fixture(t, {
    handler: async (_req, res) => {
      await delay(700);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk('hi', { prompt_tokens: 12, completion_tokens: 3 }));
      res.write('data: [DONE]\n\n');
      res.end();
    },
  });

  const started = Date.now();
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: STREAM_BODY,
  });
  const headerMs = Date.now() - started;
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  assert.ok(headerMs < 400, `response headers must be immediate, took ${headerMs}ms`);

  const body = await response.text();
  assert.match(body, /^(: tokenflow keep-alive\n\n)+data: /, 'heartbeats must precede the first data frame');
  const beats = (body.match(/: tokenflow keep-alive/g) || []).length;
  assert.ok(beats >= 2, `expected several keep-alives while waiting, got ${beats}`);
  assert.match(body, /"content":"hi"/);
  assert.match(body, /data: \[DONE\]/);
  assert.ok(Date.now() - started >= 650, 'the upstream delay still happened');

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 200);
  assert.equal(record.input, 12);
  assert.equal(record.output, 3);
});

test('keeps the hold alive across automatic retries and still forwards the answer', async (t) => {
  const { base, mock } = await fixture(t, {
    handler: async (_req, res, index) => {
      if (index === 0) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'busy' }));
        return;
      }
      await delay(200);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk('recovered'));
      res.write('data: [DONE]\n\n');
      res.end();
    },
    settings: { retryMaxRetries: 1 },
  });

  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: STREAM_BODY,
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /"content":"recovered"/);
  assert.ok((body.match(/: tokenflow keep-alive/g) || []).length >= 2, 'heartbeats must span the retry wait');
  assert.equal(mock.hits.length, 2);
});

test('replays a temporary multimodal 4xx and still streams the answer', async (t) => {
  const transientError = {
    error: {
      message: 'An error occurred in model serving, error message is: '
        + '[Temporary multimodal download failure: timeout]',
      type: 'invalid_request_error',
    },
  };
  const { base, mock, records } = await fixture(t, {
    handler: async (_req, res, index) => {
      if (index === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify(transientError));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk('看到了', { prompt_tokens: 7, completion_tokens: 2 }));
      res.write('data: [DONE]\n\n');
      res.end();
    },
  });

  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: STREAM_BODY,
  });
  assert.equal(response.status, 200, 'the 200 was already held for the client');
  const body = await response.text();
  assert.match(body, /"content":"看到了"/);
  assert.doesNotMatch(body, /multimodal download failure/);
  assert.equal(mock.hits.length, 2, 'the failed first attempt was replayed once');

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 200);
  assert.equal(record.input, 7);
});

test('a deterministic 400 is never replayed inside the held stream', async (t) => {
  const { base, mock, records } = await fixture(t, {
    handler: (_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'image too large for this model' } }));
    },
  });

  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: STREAM_BODY,
  });
  const body = await response.text();
  assert.match(body, /"status":400/);
  assert.match(body, /image too large/);
  assert.equal(mock.hits.length, 1);

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 400);
});

test('the temporary multimodal replay is capped even when retries are unlimited', async (t) => {
  const transientError = {
    error: { message: '[Temporary multimodal download failure: timeout]' },
  };
  const { base, mock, records } = await fixture(t, {
    handler: (_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(transientError));
    },
    settings: { retryMaxRetries: -1, retryTotalTimeoutMs: -1, retryAttemptTimeoutMs: -1 },
  });

  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: STREAM_BODY,
  });
  const body = await response.text();
  assert.match(body, /multimodal download failure/);
  assert.equal(mock.hits.length, 3, 'first attempt + the two allowed replays, then stop');

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 400);
});

test('writes upstream HTTP errors into the held stream and closes it cleanly', async (t) => {
  const { base, mock, records } = await fixture(t, {
    handler: (_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad key' } }));
    },
  });

  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: STREAM_BODY,
  });
  assert.equal(response.status, 200, 'the 200 is sent before the upstream is contacted');
  const body = await response.text();
  assert.match(body, /data: \{"error":/);
  assert.match(body, /"code":"upstream_error"/);
  assert.match(body, /"status":401/);
  assert.match(body, /bad key/);
  assert.match(body, /data: \[DONE\]\n+$/);
  assert.equal(mock.hits.length, 1);

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 401);
  assert.match(record.usageNote || '', /提前返回 200/);
});

test('writes an unreachable upstream into the held stream', async (t) => {
  const probe = createServer((_req, res) => res.end());
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));

  const { base, records } = await fixture(t, {
    handler: (_req, res) => res.end(),
    settings: { retryMaxRetries: 0 },
  });
  const response = await fetch(`${base}/http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: STREAM_BODY,
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /"code":"upstream_unreachable"/);
  assert.match(body, /ECONNREFUSED/);
  assert.match(body, /data: \[DONE\]\n+$/);

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 502);
});

test('hold can be disabled, restoring the pass-through behaviour', async (t) => {
  const { base, mock } = await fixture(t, {
    handler: (_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad key' } }));
    },
    settings: { holdEnabled: false },
  });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: STREAM_BODY,
  });
  assert.equal(response.status, 401);
  assert.match(response.headers.get('content-type'), /application\/json/);
  const body = await response.text();
  assert.doesNotMatch(body, /tokenflow_proxy_error/);
});

test('non-streaming requests are not held', async (t) => {
  const { base, mock } = await fixture(t, {
    handler: async (_req, res) => {
      await delay(300);
      const payload = JSON.stringify({ ok: true, choices: [{ message: { content: 'plain' } }] });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) });
      res.end(payload);
    },
  });
  const started = Date.now();
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
  });
  const headerMs = Date.now() - started;
  assert.equal(response.status, 200);
  assert.ok(headerMs >= 250, `a non-streaming request must wait for the upstream, took ${headerMs}ms`);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await response.json(), { ok: true, choices: [{ message: { content: 'plain' } }] });
});

test('engages the hold for a large body whose stream flag sits past the sniff window', async (t) => {
  const { base, mock } = await fixture(t, {
    handler: async (_req, res) => {
      await delay(600);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk('big-context'));
      res.write('data: [DONE]\n\n');
      res.end();
    },
  });
  // OpenAI-compatible bodies put `stream` after the messages array; a 300 KiB
  // context therefore hides it from the 256 KiB prefix sniff.
  const bigBody = JSON.stringify({
    model: 'gpt-big',
    messages: [{ role: 'user', content: 'x'.repeat(300 * 1024) }],
    stream: true,
  });
  assert.ok(Buffer.byteLength(bigBody) > 256 * 1024);

  const started = Date.now();
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: bigBody,
  });
  const headerMs = Date.now() - started;
  assert.equal(response.status, 200);
  assert.ok(headerMs < 400, `held headers must be immediate, took ${headerMs}ms`);
  const body = await response.text();
  assert.match(body, /^(: tokenflow keep-alive\n\n)+data: /);
  assert.match(body, /big-context/);
});

test('bridges a non-streaming upstream answer into the held stream', async (t) => {
  const payload = JSON.stringify({
    choices: [{ message: { role: 'assistant', content: 'whole answer' } }],
    usage: { prompt_tokens: 7, completion_tokens: 5 },
  });
  const { base, mock, records } = await fixture(t, {
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) });
      res.end(payload);
    },
  });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: STREAM_BODY,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const body = await response.text();
  assert.match(body, /^(: tokenflow keep-alive\n\n)*data: \{/);
  assert.match(body, /whole answer/);
  assert.match(body, /data: \[DONE\]\n+$/);

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 200);
  assert.equal(record.input, 7);
  assert.equal(record.output, 5);
});