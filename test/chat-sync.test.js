import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboardHandler } from '../src/dashboard.js';
import { EventHub } from '../src/event-hub.js';
import { Store } from '../src/store.js';

/**
 * Dashboard fixture with the chat fields present. The relay test also spins up
 * the real proxy handler in front of a mock upstream so the full path
 * browser → 8788 relay → 8787 proxy → upstream is exercised.
 */
async function fixture(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenflow-chat-'));
  const store = new Store(join(dir, 'test.db')).init();
  const hub = new EventHub();
  const config = {
    version: '1.0.0',
    dashPort: 8788,
    proxyPort: 8787,
    proxyHost: '127.0.0.1',
    proxyTimeoutMs: 10_000,
    retentionHours: 24,
    publicDir: join(dir, 'public'),
    proxyPublicUrl: '',
    chatMaxBytes: 4096,
    chatRowCap: 100,
    chatRelayPerMin: 600,
    ...overrides,
  };
  const server = createServer(createDashboardHandler({ config, store, hub, startedAt: Date.now() }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(async () => {
    hub.close();
    await new Promise((resolve) => server.close(resolve));
    try { store.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, base: `http://127.0.0.1:${port}`, config };
}

test('chat sync: create, load roundtrip and TTL clamping', async (t) => {
  const { base } = await fixture(t);

  const created = await (await fetch(`${base}/api/chat/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }), ttlMinutes: 999_999 }),
  })).json();
  assert.match(created.id, /^[0-9a-f]{16}$/);
  // 999999 minutes is clamped down to 7 days (10080 minutes).
  assert.equal(created.ttlMinutes, 10080);
  assert.ok(created.expiresAt - Date.now() <= 7 * 24 * 3_600_000 + 5_000);

  const underflow = await (await fetch(`${base}/api/chat/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: '{}', ttlMinutes: 1 }),
  })).json();
  assert.equal(underflow.ttlMinutes, 10);

  const loaded = await (await fetch(`${base}/api/chat/sync/${created.id}`)).json();
  assert.equal(loaded.id, created.id);
  assert.equal(JSON.parse(loaded.data).messages[0].content, 'hi');
  assert.equal(loaded.expiresAt, created.expiresAt);
});

test('chat sync: validation errors and unknown identifiers', async (t) => {
  const { base } = await fixture(t);

  const empty = await fetch(`${base}/api/chat/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ttlMinutes: 60 }),
  });
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).error, 'data_required');

  const noTtl = await fetch(`${base}/api/chat/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: '{}' }),
  });
  assert.equal(noTtl.status, 400);
  assert.equal((await noTtl.json()).error, 'ttl_required');

  const badJson = await fetch(`${base}/api/chat/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: 'not json',
  });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error, 'bad_json');

  const missing = await fetch(`${base}/api/chat/sync/0123456789abcdef`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, 'not_found');

  // A 17-hex path is not a chat identifier at all.
  const malformed = await fetch(`${base}/api/chat/sync/0123456789abcdef0`);
  assert.equal(malformed.status, 404);
});

test('chat sync: PUT updates content and expiry; expired records stay dead', async (t) => {
  const { store, base } = await fixture(t);

  const created = await (await fetch(`${base}/api/chat/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: JSON.stringify({ v: 1 }), ttlMinutes: 60 }),
  })).json();

  const firstLoad = await (await fetch(`${base}/api/chat/sync/${created.id}`)).json();

  const updated = await (await fetch(`${base}/api/chat/sync/${created.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: JSON.stringify({ v: 2, messages: [{ role: 'assistant', content: 'ok', usage: { input: 10, output: 5, total: 15 } }] }), ttlMinutes: 100_000 }),
  })).json();
  assert.equal(updated.id, created.id);
  assert.equal(updated.ttlMinutes, 10080);

  const loaded = await (await fetch(`${base}/api/chat/sync/${created.id}`)).json();
  assert.equal(JSON.parse(loaded.data).v, 2);
  // The identifier keeps its original creation time across updates.
  assert.equal(loaded.createdAt, firstLoad.createdAt);

  const putMissing = await fetch(`${base}/api/chat/sync/ffffffffffffffff`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: '{}', ttlMinutes: 60 }),
  });
  assert.equal(putMissing.status, 404);

  // An expired record reads as 404 and cannot be revived through PUT.
  const now = Date.now();
  store.putChatRecord({ id: 'deadbeefdeadbeef', now: now - 1000, expiresAt: now - 500, data: '{}' });
  const expiredGet = await fetch(`${base}/api/chat/sync/deadbeefdeadbeef`);
  assert.equal(expiredGet.status, 404);
  const expiredPut = await fetch(`${base}/api/chat/sync/deadbeefdeadbeef`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: '{}', ttlMinutes: 60 }),
  });
  assert.equal(expiredPut.status, 404);
});

test('chat sync: oversized payloads are rejected; row cap evicts oldest', async (t) => {
  const { store, base } = await fixture(t, { chatMaxBytes: 512, chatRowCap: 3 });

  const big = await fetch(`${base}/api/chat/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: 'x'.repeat(600), ttlMinutes: 60 }),
  });
  assert.equal(big.status, 413);
  assert.equal((await big.json()).error, 'payload_too_large');

  for (let i = 0; i < 5; i += 1) {
    await fetch(`${base}/api/chat/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: JSON.stringify({ i }), ttlMinutes: 60 }),
    });
  }
  assert.ok(store.pruneChats(Date.now(), 3) >= 0);
  const remaining = store.db.prepare('SELECT COUNT(*) AS total FROM chat_records').get().total;
  assert.ok(remaining <= 3, `row cap should bound the table, got ${remaining}`);
});

test('chat relay forwards through the local proxy and records usage', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenflow-relay-'));
  const store = new Store(join(dir, 'test.db')).init();

  // Mock upstream: an OpenAI-style streaming response with a usage tail.
  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '你' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
    })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;

  const { createProxyHandler } = await import('../src/proxy.js');
  const records = [];
  const proxy = createServer(createProxyHandler({
    config: {
      version: '1.0.0',
      proxyPort: 0,
      dashPort: 8788,
      proxyTimeoutMs: 10_000,
      maxBodyBytes: 8 * 1024 * 1024,
      maxCaptureBytes: 8 * 1024 * 1024,
      defaultUpstream: '',
      proxyPublicUrl: '',
    },
    store,
    onRecord: (record) => records.push(record),
    ownAddresses: new Set(),
  }));
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxy.address().port;

  const { base, config } = await fixture(t, { proxyPort });
  t.after(async () => {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    try { store.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  const upstreamUrl = `http://127.0.0.1:${upstreamPort}/v1/chat/completions`;
  const response = await fetch(`${base}/api/chat/relay?u=${encodeURIComponent(upstreamUrl)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-mock', stream: true }),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  // 原始 SSE 里"你""好"分属两个 data 块，不能断言它们相邻出现。
  assert.ok(body.includes('"content":"你"'), `first delta must pass through; got: ${body.slice(0, 300)}`);
  assert.ok(body.includes('"content":"好"'), 'second delta must pass through');
  // The proxy asks the upstream for usage on the client's behalf, but this
  // client never requested include_usage, so the synthetic usage-only event is
  // parsed into the ledger and deliberately withheld from the response.
  assert.ok(!body.includes('"prompt_tokens":12'), 'synthetic usage tail must not leak to the client');
  assert.ok(body.includes('[DONE]'));

  // The relayed call went through the local proxy, so the ledger saw it.
  const started = Date.now();
  while (!records.length && Date.now() - started < 5000) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(records.length, 1);
  assert.equal(records[0].input, 12);
  assert.equal(records[0].output, 3);

  // Relay guards: bad target and cross-site browser requests are refused.
  const badTarget = await fetch(`${base}/api/chat/relay?u=ftp://example.test/x`, { method: 'POST', body: '{}' });
  assert.equal(badTarget.status, 400);
  const crossSite = await fetch(`${base}/api/chat/relay?u=${encodeURIComponent(upstreamUrl)}`, {
    method: 'POST',
    headers: { 'sec-fetch-site': 'cross-site' },
    body: '{}',
  });
  assert.equal(crossSite.status, 403);

  // Sanity: the dashboard config the page reads carries the chat fields.
  assert.ok(config.chatMaxBytes > 0);
});
