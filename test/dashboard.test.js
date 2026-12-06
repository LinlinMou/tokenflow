import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createDashboardHandler } from '../src/dashboard.js';
import { EventHub } from '../src/event-hub.js';
import { Store } from '../src/store.js';

async function fixture(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenflow-dash-'));
  const store = new Store(join(dir, 'test.db')).init();
  const hub = new EventHub();
  const config = {
    version: '1.0.0',
    dashPort: 8788,
    proxyPort: 8787,
    retentionHours: 24,
    publicDir: join(dir, 'public'),
    proxyPublicUrl: '',
    ...overrides,
  };
  const server = createServer(createDashboardHandler({
    config,
    store,
    hub,
    startedAt: Date.now(),
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(async () => {
    hub.close();
    await new Promise((resolve) => server.close(resolve));
    try { store.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, base: `http://127.0.0.1:${port}` };
}

test('dashboard API exposes health, config, overview and visits', async (t) => {
  const { store, base } = await fixture(t);
  store.insertRecord({
    ts: Date.now() - 1000,
    provider: 'OpenAI',
    model: 'gpt-test',
    method: 'POST',
    host: 'api.openai.com',
    path: '/v1/chat/completions',
    status: 200,
    stream: true,
    input: 100,
    output: 20,
    cacheRead: 40,
    usageFound: true,
    latencyMs: 250,
    bytesOut: 300,
    images: 2,
    audioMs: 3000,
    characters: 50,
  });

  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.retentionHours, 24);

  const config = await (await fetch(`${base}/api/config`)).json();
  assert.match(config.proxyBase, /^http:\/\/localhost:8787\/$/);

  const overview = await (await fetch(`${base}/api/overview`)).json();
  assert.equal(overview.summary24h.requests, 1);
  assert.equal(overview.summary24h.images, 2);
  assert.equal(overview.summary24h.audioMs, 3000);
  assert.equal(overview.summary24h.characters, 50);
  assert.equal(overview.totals.requests, '1');
  assert.equal(overview.totals.total, '120');
  assert.equal(typeof overview.totals.total, 'string');
  assert.equal(overview.hourly.length, 24);
  assert.equal(overview.providers[0].name, 'OpenAI');

  const visit = await (await fetch(`${base}/api/visit`, { method: 'POST' })).json();
  assert.equal(visit.total, 1);
  const overview2 = await (await fetch(`${base}/api/overview`)).json();
  assert.equal(overview2.visits.last24h, 1);
});

test('the media ledger endpoint aggregates media output and daily book', async (t) => {
  const { store, base } = await fixture(t);
  const now = Date.now();
  // Two media rows (image + audio) inside the window and one token-only row.
  store.insertRecord({
    ts: now - 2000,
    provider: 'api.openai.com',
    model: 'gpt-image-1',
    method: 'POST',
    host: 'api.openai.com',
    path: '/v1/images/generations',
    status: 200,
    input: 12,
    output: 0,
    images: 3,
    usageFound: false,
  });
  store.insertRecord({
    ts: now - 1000,
    provider: 'api.openai.com',
    model: 'whisper-1',
    method: 'POST',
    host: 'api.openai.com',
    path: '/v1/audio/transcriptions',
    status: 200,
    input: 0,
    output: 0,
    audioMs: 95_000,
    characters: 420,
    usageFound: false,
  });
  store.insertRecord({
    ts: now,
    provider: 'api.openai.com',
    model: 'gpt-4.1-mini',
    method: 'POST',
    host: 'api.openai.com',
    path: '/v1/chat/completions',
    status: 200,
    input: 500,
    output: 40,
    usageFound: true,
  });

  const media = await (await fetch(`${base}/api/media?limit=10`)).json();
  assert.equal(media.summary24h.mediaRequests, 2);
  assert.equal(media.summary24h.images, 3);
  assert.equal(media.summary24h.audioMs, 95_000);
  assert.equal(media.summary24h.characters, 420);
  // Media sums never mix token-only calls into the picture.
  assert.equal(media.hourly.length, 24);
  // No cross-purpose error counter: the window's LLM/chat failures must not
  // surface as "media errors" on the ledger page.
  assert.ok(!("errors" in media.summary24h));
  const activeBuckets = media.hourly.filter((bucket) => bucket.mediaRequests > 0);
  assert.equal(activeBuckets.length, 1);
  assert.equal(activeBuckets[0].images, 3);

  // Providers are ranked by media activity; the chat-only call is absent.
  assert.equal(media.providers.length, 1);
  assert.equal(media.providers[0].mediaRequests, 2);

  // The permanent daily book arrives as exact decimal strings.
  assert.ok(Array.isArray(media.daily) && media.daily.length >= 1);
  assert.equal(typeof media.daily[0].day, 'string');
  assert.equal(typeof media.daily[0].images, 'string');
  assert.equal(media.daily[0].images, '3');
  assert.equal(media.daily[0].audioMs, '95000');

  // Records contain only media-bearing rows, newest first.
  assert.equal(media.records.total, 2);
  assert.equal(media.records.items.length, 2);
  assert.equal(media.records.items[0].model, 'whisper-1');
  assert.equal(media.records.items[0].audioMs, 95_000);
  assert.equal(media.records.hasMore, false);

  // Cumulative media counters are decimal strings.
  assert.equal(media.totals.images, '3');
  assert.equal(media.totals.audioMs, '95000');
  assert.equal(typeof media.totals.images, 'string');

  // Same data is reachable directly from the store.
  const storeView = store.mediaOverview({
    from: now - 60_000,
    to: now,
    now,
    limit: 10,
    offset: 0,
  });
  assert.equal(storeView.summary.mediaRequests, 2);
  assert.equal(storeView.records.total, 2);
});

test('dashboard request list supports filters and pagination shape', async (t) => {
  const { store, base } = await fixture(t);
  const now = Date.now();
  for (let i = 0; i < 3; i += 1) {
    store.insertRecord({
      ts: now - i * 1000,
      provider: i === 2 ? 'Anthropic' : 'OpenAI',
      model: `model-${i}`,
      method: 'POST',
      host: 'example.test',
      path: '/v1/messages',
      status: i === 1 ? 500 : 200,
      input: i === 1 ? 0 : 10,
      output: 0,
      usageFound: i !== 1,
      latencyMs: 100,
      usageNote: i === 0 ? '未识别到 usage' : null,
    });
  }
  const all = await (await fetch(`${base}/api/requests?limit=2&offset=0`)).json();
  assert.equal(all.total, 3);
  assert.equal(all.items.length, 2);
  assert.equal(all.hasMore, true);
  assert.equal(all.items[0].usageNote, '未识别到 usage');
  const errors = await (await fetch(`${base}/api/requests?status=error`)).json();
  assert.equal(errors.total, 1);
  const search = await (await fetch(`${base}/api/requests?q=model-2`)).json();
  assert.equal(search.total, 1);
});

test('serves the favicon as a real ICO file', async (t) => {
  const { base } = await fixture(t, { publicDir: resolve('public') });
  const response = await fetch(`${base}/favicon.ico`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/x-icon');
  const body = Buffer.from(await response.arrayBuffer());
  assert.ok(body.length > 1000);
  assert.deepEqual([...body.subarray(0, 4)], [0, 0, 1, 0]);
});

test('serves the themed HTML 404 page for missing static paths', async (t) => {
  const { base } = await fixture(t, { publicDir: resolve('public') });
  const response = await fetch(`${base}/this-page-does-not-exist`);
  assert.equal(response.status, 404);
  assert.match(response.headers.get('content-type'), /text\/html/);
  const body = await response.text();
  assert.match(body, /404/);
  assert.match(body, /返回 TokenFlow 主站/);
  assert.match(body, /data-theme-value="auto"/);
});

test('unknown API route is JSON 404 and static traversal is blocked', async (t) => {
  const { base } = await fixture(t);
  const notFound = await fetch(`${base}/api/nope`);
  assert.equal(notFound.status, 404);
  assert.deepEqual(await notFound.json(), { error: 'not_found' });
  const traversal = await fetch(`${base}/..%2f..%2fpackage.json`);
  assert.notEqual(traversal.status, 200);
});

test('request list accepts a sinceId cursor for incremental refreshes', async (t) => {
  const { store, base } = await fixture(t);
  const now = Date.now();
  for (let i = 0; i < 3; i += 1) {
    store.insertRecord({
      ts: now - i * 1000,
      provider: 'OpenAI',
      model: `model-${i}`,
      method: 'POST',
      host: 'api.openai.com',
      path: '/v1/chat/completions',
      status: 200,
      input: 10,
      output: 1,
      usageFound: true,
      latencyMs: 100,
    });
  }
  const first = await (await fetch(`${base}/api/requests?limit=10`)).json();
  assert.equal(first.total, 3);
  assert.equal(first.items.length, 3);
  assert.ok(first.maxId > 0);

  store.insertRecord({
    ts: now + 1000,
    provider: 'OpenAI',
    model: 'fresh',
    method: 'POST',
    host: 'api.openai.com',
    path: '/v1/chat/completions',
    status: 200,
    input: 10,
    output: 1,
    usageFound: true,
    latencyMs: 100,
  });

  const delta = await (await fetch(`${base}/api/requests?limit=10&sinceId=${first.maxId}`)).json();
  assert.equal(delta.items.length, 1);
  assert.equal(delta.items[0].model, 'fresh');
  assert.equal(delta.total, 4);
});

test('a visit behind a Cloudflare tunnel records the real visitor IP', async (t) => {
  const { store, base } = await fixture(t);
  // cloudflared is a loopback peer, so the visit would otherwise be recorded as
  // 127.0.0.1 for every public visitor.
  await fetch(`${base}/api/visit`, {
    method: 'POST',
    headers: { 'cf-connecting-ip': '198.51.100.7' },
  });
  const visit = store.db.prepare('SELECT ip FROM web_visits ORDER BY id DESC').get();
  assert.equal(visit.ip, '198.51.100.7');

  // Direct LAN access keeps the socket address.
  await fetch(`${base}/api/visit`, { method: 'POST' });
  const direct = store.db.prepare('SELECT ip FROM web_visits ORDER BY id DESC').get();
  assert.equal(direct.ip, '127.0.0.1');
});

test('the visit endpoint is rate limited independently of reads', async (t) => {
  const { base } = await fixture(t, { rateLimitVisitPerMin: 2 });

  assert.equal((await fetch(`${base}/api/visit`, { method: 'POST' })).status, 200);
  assert.equal((await fetch(`${base}/api/visit`, { method: 'POST' })).status, 200);

  const third = await fetch(`${base}/api/visit`, { method: 'POST' });
  assert.equal(third.status, 429);
  const retryAfter = Number(third.headers.get('retry-after'));
  assert.ok(retryAfter >= 1);
  assert.deepEqual(await third.json(), { error: 'rate_limited', retryAfter });

  // A flooded visitor must not take the read path down with them.
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  assert.equal((await fetch(`${base}/api/overview`)).status, 200);
});

test('static and api requests share one generous budget per client', async (t) => {
  const { base } = await fixture(t, { rateLimitApiPerMin: 3 });
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
  }
  assert.equal((await fetch(`${base}/api/health`)).status, 429);
  assert.equal((await fetch(`${base}/`)).status, 429);
});

test('optional basic auth protects the dashboard but keeps the health probe open', async (t) => {
  const { base } = await fixture(t, { dashAuth: { user: 'lin', password: 'secret' } });
  const credentials = `Basic ${Buffer.from('lin:secret').toString('base64')}`;

  const page = await fetch(`${base}/`);
  assert.equal(page.status, 401);
  assert.match(page.headers.get('www-authenticate'), /Basic/);

  const api = await fetch(`${base}/api/overview`);
  assert.equal(api.status, 401);
  assert.deepEqual(await api.json(), { error: 'unauthorized' });

  assert.equal((await fetch(`${base}/api/overview`, { headers: { authorization: credentials } })).status, 200);

  // The static path passes the auth gate too; this fixture's public dir is an
  // empty temp folder, so the handler proceeds to its own 404 rather than 401.
  const staticPath = await fetch(`${base}/`, { headers: { authorization: credentials } });
  assert.notEqual(staticPath.status, 401);

  const wrong = await fetch(`${base}/`, {
    headers: { authorization: `Basic ${Buffer.from('lin:nope').toString('base64')}` },
  });
  assert.equal(wrong.status, 401);

  // launch.vbs and start.cmd health-check without credentials.
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});

test('filter and record values are bound parameters, not SQL', async (t) => {
  const { store, base } = await fixture(t);
  const now = Date.now();
  const hostile = `x'); DROP TABLE usage_records;--`;
  store.insertRecord({
    ts: now,
    provider: hostile,
    model: `model' OR '1'='1`,
    method: 'POST',
    host: 'evil.example',
    path: `/v1/x'; DELETE FROM usage_records;--`,
    status: 200,
    input: 5,
    output: 1,
    usageFound: true,
    latencyMs: 10,
  });

  // Stored literally, byte for byte.
  const list = store.listRequests({ from: now - 60_000, limit: 10, offset: 0 });
  assert.equal(list.total, 1);
  assert.equal(list.items[0].provider, hostile);
  assert.equal(list.items[0].model, `model' OR '1'='1`);

  // Filter values never reach the SQL text: a match-all injection finds nothing.
  const search = await (await fetch(
    `${base}/api/requests?q=${encodeURIComponent("' OR 1=1 --")}`,
  )).json();
  assert.equal(search.total, 0);

  const provider = await (await fetch(
    `${base}/api/requests?provider=${encodeURIComponent("' OR '1'='1")}`,
  )).json();
  assert.equal(provider.total, 0);

  // Unknown status falls back to 'all' instead of being spliced in.
  const status = await (await fetch(
    `${base}/api/requests?status=${encodeURIComponent("all'--")}`,
  )).json();
  assert.equal(status.total, 1);

  // The table is intact and the aggregate still works.
  assert.equal(store.overview({ from: now - 60_000, to: now, now }).summary.requests, 1);
});


test('the bare /media path serves the media ledger page', async (t) => {
  const { base } = await fixture(t, { publicDir: resolve('public') });

  for (const path of ['/media', '/media/']) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /text\/html/, path);
    assert.match(
      response.headers.get('content-security-policy') || '',
      /default-src 'self'/,
      `${path} must carry the dashboard security headers`,
    );
    const body = await response.text();
    assert.match(body, /Token<em>Flow<\/em>/, `${path} keeps the wordmark`);
    assert.match(body, /media\.js/, `${path} loads the media page script`);
    assert.match(body, /\/styles\.css/, `${path} is styled by the shared stylesheet`);
  }
});

test('the bare /api path serves the API reference page, not JSON', async (t) => {
  const { base } = await fixture(t, { publicDir: resolve('public') });

  for (const path of ['/api', '/api/']) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /text\/html/, path);
    assert.match(
      response.headers.get('content-security-policy') || '',
      /default-src 'self'/,
      `${path} must carry the dashboard security headers`,
    );
    const body = await response.text();
    assert.match(body, /Token<em>Flow<\/em>/, `${path} keeps the wordmark`);
    assert.match(body, /id="api-overview"/, `${path} documents the overview endpoint`);
    assert.match(body, /sinceId/, `${path} documents the cursor parameter`);
    assert.match(body, /\/styles\.css/, `${path} is styled by the shared stylesheet`);
  }

  // Documented JSON endpoints stay JSON, and unknown /api/<name> stays a JSON 404.
  const health = await fetch(`${base}/api/health`);
  assert.match(health.headers.get('content-type'), /application\/json/);
  const notFound = await fetch(`${base}/api/definitely-not-a-route`);
  assert.equal(notFound.status, 404);
  assert.deepEqual(await notFound.json(), { error: 'not_found' });

  // The page itself is reachable through the dashboard's HEAD path too.
  const head = await fetch(`${base}/api`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

