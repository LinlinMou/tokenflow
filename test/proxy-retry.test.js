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

/**
 * A scripted upstream: `script` is either an array of steps or a function that
 * decides per hit. A step of `'hang'` accepts the request and never answers,
 * which is how the per-attempt timeout is exercised.
 */
async function startScriptedUpstream(script) {
  const hits = [];
  const server = createServer(async (req, res) => {
    let body = Buffer.alloc(0);
    try {
      body = await readBody(req);
    } catch {
      body = Buffer.alloc(0);
    }
    const index = hits.length;
    hits.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    });
    const step = typeof script === 'function'
      ? script(index, req, res)
      : script[Math.min(index, script.length - 1)];
    if (step === 'hang') return;
    if (step.delayMs) await new Promise((resolve) => setTimeout(resolve, step.delayMs));

    const payload = Buffer.from(JSON.stringify(step.body ?? {}));
    res.writeHead(step.status ?? 200, {
      'content-type': 'application/json',
      'content-length': String(payload.length),
      ...(step.headers || {}),
    });
    res.end(payload);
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

async function fixture(t, { script = [], config: overrides = {}, retry = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenflow-retry-'));
  const store = new Store(join(dir, 'test.db')).init();
  const mock = await startScriptedUpstream(script);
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
  const settings = {
    ...DEFAULT_ADMIN_CONFIG,
    retryMaxRetries: 3,
    retryTotalTimeoutMs: 10_000,
    retryAttemptTimeoutMs: 5_000,
    ...retry,
  };
  const server = createServer(createProxyHandler({
    config,
    store,
    onRecord: (record) => records.push(record),
    ownAddresses: new Set(),
    adminConfig: { get: () => settings },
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

test('retries a 503 and relays the successful response, replaying the body', async (t) => {
  const { base, mock, records } = await fixture(t, {
    script: [
      { status: 503, body: { error: 'busy' } },
      { status: 200, body: { ok: true, usage: { prompt_tokens: 4, completion_tokens: 2 } } },
    ],
  });
  const payload = JSON.stringify({ model: 'gpt-retry', messages: [{ role: 'user', content: 'hi' }] });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: { ...JSON_HEADERS, authorization: 'Bearer secret' },
    body: payload,
  });
  assert.equal(response.status, 200);
  assert.equal(mock.hits.length, 2);
  assert.equal(mock.hits[1].body.toString('utf8'), payload);
  assert.equal(mock.hits[1].headers.authorization, 'Bearer secret');

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 200);
  assert.equal(record.input, 4);
  assert.equal(record.output, 2);
});

test('never retries deterministic client errors such as 401 and 400', async (t) => {
  const { base, mock, records } = await fixture(t, {
    script: [{ status: 401, body: { error: { message: 'bad key' } } }],
  });
  const first = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(first.status, 401);
  assert.equal(mock.hits.length, 1);

  const second = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(second.status, 401);
  // Two client requests, one upstream hit each: neither 401 was replayed.
  assert.equal(mock.hits.length, 2);

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 401);
});

test('a 501 is treated as permanent and not retried', async (t) => {
  const { base, mock } = await fixture(t, {
    script: [{ status: 501, body: { error: 'not implemented' } }],
  });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(response.status, 501);
  assert.equal(mock.hits.length, 1);
});

test('forwards the final upstream error once retries are exhausted', async (t) => {
  const { base, mock, records } = await fixture(t, {
    script: [{ status: 500, body: { error: 'boom' } }],
    retry: { retryMaxRetries: 2 },
  });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'boom' });
  assert.equal(mock.hits.length, 3, 'one attempt plus two retries');

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 500);
});

test('retryEnabled = false restores a single attempt', async (t) => {
  const { base, mock } = await fixture(t, {
    script: [{ status: 503, body: { error: 'busy' } }, { status: 200, body: {} }],
    retry: { retryEnabled: false },
  });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(response.status, 503);
  assert.equal(mock.hits.length, 1);
});

test('only statuses listed in the admin rules are retried', async (t) => {
  const { base, mock } = await fixture(t, {
    script: [{ status: 503, body: { error: 'busy' } }, { status: 200, body: { ok: true } }],
    retry: { retryRules: [{ statuses: '429' }] },
  });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(response.status, 503);
  assert.equal(mock.hits.length, 1, 'a 503 no longer in the whitelist must not be replayed');
});

test('a rule can add a 4xx status, override the count and control the delay', async (t) => {
  const { base, mock } = await fixture(t, {
    script: [
      { status: 400, body: { error: { message: 'temporary' } } },
      { status: 200, body: { ok: true } },
    ],
    retry: { retryRules: [{ statuses: '400', maxRetries: 1, delayExpr: '120' }] },
  });
  const started = Date.now();
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(response.status, 200);
  assert.equal(mock.hits.length, 2);
  assert.ok(Date.now() - started >= 100, 'the rule delay expression must be awaited');

  // The per-rule count overrides the fixture's global 3.
  const limited = await fixture(t, {
    script: [{ status: 503, body: { error: 'busy' } }],
    retry: { retryRules: [{ statuses: '503', maxRetries: 1, delayExpr: '10' }] },
  });
  const second = await fetch(proxyUrl(limited.base, limited.mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(second.status, 503);
  assert.equal(limited.mock.hits.length, 2, 'one retry, then the response goes back');
});

test('a rule max duration ends its retries below the global budget', async (t) => {
  const { base, mock } = await fixture(t, {
    script: [{ status: 503, body: { error: 'busy' } }],
    retry: {
      retryMaxRetries: -1,
      retryTotalTimeoutMs: 10_000,
      retryRules: [{ statuses: '503', maxRetries: -1, maxElapsedMs: 250, delayExpr: '25' }],
    },
  });
  const started = Date.now();
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  const elapsed = Date.now() - started;
  assert.ok([503, 504].includes(response.status), `unexpected final status ${response.status}`);
  assert.ok(mock.hits.length >= 2, `expected at least one retry, got ${mock.hits.length}`);
  assert.ok(mock.hits.length <= 30, `the rule duration must cap retries, got ${mock.hits.length}`);
  assert.ok(elapsed < 2000, `the rule duration must end the loop, took ${elapsed}ms`);
});

test('499 stays non-retriable even when a rule lists it', async (t) => {
  const { base, mock } = await fixture(t, {
    script: [{ status: 499, body: { error: 'client closed' } }, { status: 200, body: { ok: true } }],
    retry: { retryRules: [{ statuses: '499' }] },
  });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(response.status, 499);
  assert.equal(mock.hits.length, 1, 'a 499 must never be replayed, whatever the rules say');
});

test('honors a zero Retry-After (immediate retry) and ignores an unaffordable one', async (t) => {
  const { base, mock } = await fixture(t, {
    script: [
      { status: 429, headers: { 'retry-after': '0' }, body: {} },
      { status: 200, body: { ok: true } },
    ],
  });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(response.status, 200);
  assert.equal(mock.hits.length, 2);

  // A 30s hint cannot fit into a 2s retry window, so the response goes back
  // to the client without waiting.
  const other = await fixture(t, {
    script: [{ status: 429, headers: { 'retry-after': '30' }, body: { error: 'slow down' } }],
    retry: { retryTotalTimeoutMs: 2_000 },
  });
  const started = Date.now();
  const limited = await fetch(proxyUrl(other.base, other.mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(limited.status, 429);
  assert.equal(other.mock.hits.length, 1);
  assert.ok(Date.now() - started < 1500, 'an unaffordable Retry-After must not be slept on');
});

test('a streamed (non-replayable) request body is never retried', async (t) => {
  const { base, mock, records } = await fixture(t, {
    script: [{ status: 503, body: { error: 'busy' } }, { status: 200, body: {} }],
    config: { maxBodyBytes: 1024 },
  });
  const big = JSON.stringify({ model: 'm', pad: 'x'.repeat(4096) });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: big,
  });
  assert.equal(response.status, 503);
  assert.equal(mock.hits.length, 1, 'a consumed body cannot be replayed');

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 503);
});

test('retries after the per-attempt timeout fires', async (t) => {
  const { base, mock } = await fixture(t, {
    script: ['hang', { status: 200, body: { ok: true } }],
    retry: { retryMaxRetries: 1, retryAttemptTimeoutMs: 150 },
  });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(response.status, 200);
  assert.equal(mock.hits.length, 2);
});

test('stops retrying when the total budget runs out', async (t) => {
  const { base, mock } = await fixture(t, {
    script: [{ status: 503, body: { error: 'busy' } }],
    retry: { retryMaxRetries: 5, retryTotalTimeoutMs: 1_500 },
  });
  const started = Date.now();
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  const elapsed = Date.now() - started;
  assert.ok(response.status >= 500);
  assert.ok(mock.hits.length >= 2, 'at least one retry must have happened');
  assert.ok(mock.hits.length <= 3, `budget must cap the retries, got ${mock.hits.length}`);
  assert.ok(elapsed < 4000, 'the retry window, not the backoff series, must end the loop');
});

test('an upstream 499 is forwarded without retrying', async (t) => {
  const { base, mock } = await fixture(t, {
    script: [{ status: 499, body: { error: 'client closed' } }, { status: 200, body: { ok: true } }],
  });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(response.status, 499);
  assert.equal(mock.hits.length, 1, 'a 499 must never be replayed');
});

test('a client disconnect during the retry wait stops the loop', async (t) => {
  const { base, mock } = await fixture(t, {
    script: [{ status: 503, body: { error: 'busy' } }, { status: 200, body: { ok: true } }],
  });
  const controller = new AbortController();
  const pending = fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
    signal: controller.signal,
  }).catch(() => null);

  await waitFor(() => mock.hits.length === 1);
  controller.abort();
  await pending;
  // The first 503 scheduled a ~0.5s retry; aborting the client must cancel it.
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(mock.hits.length, 1, 'a disconnected client must not be retried');
});

test('unlimited retries are stopped only by a client disconnect', async (t) => {
  const { base, mock, records } = await fixture(t, {
    script: [{ status: 503, body: { error: 'busy' } }],
    retry: { retryMaxRetries: -1, retryTotalTimeoutMs: -1, retryAttemptTimeoutMs: -1 },
  });
  const controller = new AbortController();
  const pending = fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
    signal: controller.signal,
  }).catch(() => null);

  await waitFor(() => mock.hits.length >= 2, 4000);
  controller.abort();
  await pending;
  const record = await waitFor(() => records[0]);
  // No count/time cap and no PROXY_TIMEOUT_MS: the 499 is the only ending.
  assert.equal(record.status, 499);
  assert.ok(mock.hits.length >= 2);
});

test('unlimited timeouts outlive PROXY_TIMEOUT_MS', async (t) => {
  const { base, mock } = await fixture(t, {
    config: { proxyTimeoutMs: 150 },
    script: [{ delayMs: 400, status: 200, body: { ok: true } }],
    retry: { retryMaxRetries: -1, retryTotalTimeoutMs: -1, retryAttemptTimeoutMs: -1 },
  });
  const started = Date.now();
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  // A 150 ms whole-request cap must not fire when both retry timeouts are -1.
  assert.equal(response.status, 200);
  assert.ok(Date.now() - started >= 350, 'the slow upstream answer must be awaited');
});

test('unlimited retries still respect a finite total budget', async (t) => {
  const { base, mock } = await fixture(t, {
    script: [{ status: 503, body: { error: 'busy' } }],
    retry: { retryMaxRetries: -1, retryTotalTimeoutMs: 1_200 },
  });
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(response.status, 503);
  assert.ok(mock.hits.length >= 2, 'a finite budget still allows retries');
  assert.ok(mock.hits.length <= 4, `the budget must end the loop, got ${mock.hits.length}`);
});

test('retries a refused connection and reports the retry count', async (t) => {
  const probe = createServer((_req, res) => res.end());
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));

  const { base, records } = await fixture(t, {
    retry: { retryMaxRetries: 1 },
  });
  const response = await fetch(`${base}/http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: 'm' }),
  });
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.match(body.error.message, /ECONNREFUSED/);
  assert.match(body.error.message, /已重试 1 次/);

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 502);
  assert.match(record.error, /已重试 1 次/);
});