import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Store } from '../src/store.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenflow-store-'));
  const store = new Store(join(dir, 'test.db')).init();
  t.after(() => {
    try { store.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

function record(overrides = {}) {
  return {
    ts: Date.now(),
    provider: 'OpenAI',
    model: 'gpt-test',
    method: 'POST',
    host: 'api.openai.com',
    path: '/v1/chat/completions',
    status: 200,
    stream: false,
    input: 100,
    output: 20,
    cacheRead: 40,
    cacheWrite: 0,
    reasoning: 0,
    usageFound: true,
    latencyMs: 300,
    ttfbMs: 120,
    bytesOut: 500,
    requestId: 'req-test',
    ...overrides,
  };
}

test('insertRecord returns id and normalizes total/cache ratio', (t) => {
  const store = fixture(t);
  const id = store.insertRecord(record());
  assert.ok(Number.isInteger(id) && id > 0);
  const list = store.listRequests({ from: Date.now() - 60_000, limit: 10, offset: 0 });
  assert.equal(list.total, 1);
  assert.equal(list.items[0].total, 120);
  assert.equal(list.items[0].cacheRatio, 0.4);
  assert.equal(list.items[0].usageFound, true);
});

test('overview aggregates 24 buckets and provider/model breakdown', (t) => {
  const store = fixture(t);
  const now = Date.now();
  store.insertRecord(record({ ts: now - 2_000, input: 1000, output: 200, cacheRead: 400 }));
  store.insertRecord(record({
    ts: now - 1_000,
    provider: 'Anthropic',
    model: 'claude-test',
    status: 429,
    input: 500,
    output: 50,
    cacheRead: 100,
    latencyMs: 900,
  }));
  const data = store.overview({ from: now - 86_400_000, to: now, now });
  assert.equal(data.hourly.length, 24);
  assert.equal(data.summary.requests, 2);
  assert.equal(data.summary.errors, 1);
  assert.equal(data.summary.input, 1500);
  assert.equal(data.summary.output, 250);
  assert.equal(data.summary.cacheRead, 500);
  assert.equal(data.summary.total, 1750);
  assert.equal(data.summary.cacheRatio, 0.3333);
  assert.equal(data.providers.length, 2);
  assert.ok(data.providers[0].share > 0.5);
  assert.equal(data.models.length, 2);
  assert.equal(data.hourly.at(-1).requests, 2);
});

test('listRequests filters status, provider, text and zero-token calls', (t) => {
  const store = fixture(t);
  const now = Date.now();
  store.insertRecord(record({ ts: now, model: 'alpha-model' }));
  store.insertRecord(record({
    ts: now,
    provider: 'Anthropic',
    model: 'claude-sonnet',
    status: 500,
    host: 'api.anthropic.com',
    path: '/v1/messages',
    input: 0,
    output: 0,
    usageFound: false,
  }));
  store.insertRecord(record({
    ts: now,
    provider: 'ZeroToken',
    model: 'empty-call',
    status: 200,
    host: 'zero.example',
    path: '/v1/no-usage',
    input: 0,
    output: 0,
    usageFound: false,
  }));
  const all = store.listRequests({ from: now - 1000, limit: 10, offset: 0 });
  assert.equal(all.total, 2);
  // Successful calls without any usage stay hidden, but error rows (which
  // naturally carry zero tokens) must always remain visible.
  assert.ok(all.items.every((item) => item.status >= 400 || item.input > 0 || item.output > 0));
  const errors = store.listRequests({ from: now - 1000, limit: 10, offset: 0, status: 'error' });
  assert.equal(errors.total, 1);
  assert.equal(errors.items[0].provider, 'Anthropic');
  const search = store.listRequests({ from: now - 1000, limit: 10, offset: 0, q: 'alpha' });
  assert.equal(search.total, 1);
  assert.equal(search.items[0].model, 'alpha-model');
  const byProvider = store.listRequests({ from: now - 1000, limit: 10, offset: 0, provider: 'OpenAI' });
  assert.equal(byProvider.total, 1);
  const page = store.listRequests({ from: now - 1000, limit: 1, offset: 1 });
  assert.equal(page.items.length, 1);
  assert.equal(page.hasMore, false);
});

test('p95 uses nearest-rank (ceil) for small samples', (t) => {
  const store = fixture(t);
  const now = Date.now();
  for (let i = 0; i < 10; i += 1) {
    store.insertRecord(record({ ts: now - i, latencyMs: 100 + i }));
  }
  const data = store.overview({ from: now - 60_000, to: now, now });
  assert.equal(data.summary.p95Latency, 109);
});

test('pruning removes detail but preserves all-time daily totals', (t) => {
  const store = fixture(t);
  const now = Date.now();
  const old = now - 25 * 3_600_000;
  store.insertRecord(record({ ts: old, input: 700, output: 30, usageFound: true }));
  store.insertRecord(record({ ts: now - 1_000, input: 100, output: 10 }));
  const removed = store.prune(now - 24 * 3_600_000);
  assert.equal(removed, 1);
  const summary = store.overview({ from: now - 86_400_000, to: now, now });
  assert.equal(summary.summary.requests, 1);
  assert.equal(summary.totals.requests, '2');
  assert.equal(summary.totals.input, '800');
  assert.equal(summary.totals.output, '40');
});

test('overview excludes providers and models with zero token consumption', (t) => {
  const store = fixture(t);
  const now = Date.now();
  store.insertRecord(record({
    ts: now - 2,
    provider: 'UsedProvider',
    model: 'used-model',
    input: 100,
    output: 10,
    usageFound: true,
  }));
  store.insertRecord(record({
    ts: now - 1,
    provider: 'ZeroProvider',
    model: 'zero-model',
    input: 0,
    output: 0,
    usageFound: false,
  }));
  const data = store.overview({ from: now - 60_000, to: now, now });
  assert.deepEqual(data.providers.map((item) => item.name), ['UsedProvider']);
  assert.deepEqual(data.models.map((item) => item.name), ['used-model']);
});

test('overview returns all providers and models for client-side pagination', (t) => {
  const store = fixture(t);
  const now = Date.now();
  for (let i = 0; i < 12; i += 1) {
    store.insertRecord(record({
      ts: now - i,
      provider: `provider-${i}.example`,
      model: `model-${i}`,
      input: 100 + i,
      output: 10,
      cacheRead: 0,
      usageFound: true,
    }));
  }
  const data = store.overview({ from: now - 60_000, to: now, now });
  assert.equal(data.providers.length, 12);
  assert.equal(data.models.length, 12);
});

test('lifetime strings stay exact beyond Number.MAX_SAFE_INTEGER', (t) => {
  const store = fixture(t);
  const now = Date.now();
  // Keep the huge rows outside the 24h window: 24h remains Number-based, while
  // lifetime totals must stay exact as decimal strings.
  store.insertRecord(record({
    ts: now - 30 * 3_600_000,
    input: 9_000_000_000_000_001,
    output: 20,
    cacheRead: 8_000_000_000_000_000,
  }));
  store.insertRecord(record({
    ts: now - 29 * 3_600_000,
    input: 9_000_000_000_000_002,
    output: 20,
    cacheRead: 8_000_000_000_000_000,
  }));
  const data = store.overview({ from: now - 60_000, to: now, now });
  assert.equal(data.totals.input, '18000000000000003');
  assert.equal(data.totals.output, '40');
  assert.equal(data.totals.cacheRead, '16000000000000000');
  assert.equal(data.totals.total, '18000000000000043');
  assert.equal(data.totals.requests, '2');
  assert.equal(typeof data.totals.total, 'string');
  assert.notEqual(String(Number(data.totals.total)), data.totals.total);
});

test('migrates legacy provider labels to the upstream host', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenflow-provider-'));
  const dbPath = join(dir, 'test.db');
  let migrated = null;
  t.after(() => {
    try { migrated?.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  const first = new Store(dbPath).init();
  first.insertRecord(record({
    provider: 'OpenAI',
    host: 'api.example.com',
    ts: Date.now(),
  }));
  first.close();

  const raw = new DatabaseSync(dbPath);
  raw.exec("DELETE FROM meta WHERE key = 'provider_host_v1'");
  raw.close();

  migrated = new Store(dbPath);
  const rows = migrated.listRequests({ from: Date.now() - 60_000, limit: 10, offset: 0 });
  assert.equal(rows.items[0].provider, 'api.example.com');
});

test('migrates existing daily aggregates into lifetime strings', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenflow-migrate-'));
  const dbPath = join(dir, 'test.db');
  let migrated = null;
  t.after(() => {
    try { migrated?.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  const first = new Store(dbPath).init();
  first.close();

  const raw = new DatabaseSync(dbPath);
  raw.exec("DELETE FROM meta WHERE key = 'lifetime_seeded'");
  raw.exec('DELETE FROM lifetime_stats');
  raw.exec(`
    INSERT INTO daily_stats (
      day, requests, errors, usage_requests, input_tokens, output_tokens,
      cache_read, cache_write, reasoning_tokens, total_tokens,
      image_count, audio_ms, video_ms, characters, bytes_out,
      latency_sum, latency_count
    ) VALUES (
      '2026-01-01', 5, 0, 5, 123456789012345678, 222,
      0, 0, 0, 123456789012345900,
      0, 0, 0, 0, 0,
      0, 0
    )
  `);
  raw.close();

  migrated = new Store(dbPath);
  const data = migrated.overview({ from: Date.now() - 86_400_000, to: Date.now(), now: Date.now() });
  assert.equal(data.totals.requests, '5');
  assert.equal(data.totals.usageRequests, '5');
  assert.equal(data.totals.input, '123456789012345678');
  assert.equal(data.totals.output, '222');
  assert.equal(data.totals.total, '123456789012345900');
});

test('visits count 24h and all time', (t) => {
  const store = fixture(t);
  const now = Date.now();
  const first = store.addVisit({ ts: now - 25 * 3_600_000, ip: '127.0.0.1', userAgent: 'test' });
  assert.deepEqual(first, { last24h: 0, total: 1 });
  const second = store.addVisit({ ts: now, ip: '127.0.0.1', userAgent: 'test' });
  assert.deepEqual(second, { last24h: 1, total: 2 });
  const summary = store.overview({ from: now - 86_400_000, to: now, now });
  assert.deepEqual(summary.visits, { last24h: 1, total: 2 });
});

test('web_visits are pruned while the all-time total stays exact', (t) => {
  const store = fixture(t);
  const now = Date.now();
  store.addVisit({ ts: now - 25 * 3_600_000 }); // outside the window, prunable
  store.addVisit({ ts: now - 30 * 60_000 });
  store.addVisit({ ts: now });

  const removed = store.pruneVisits(now - 24 * 3_600_000, 50_000);
  assert.equal(removed, 1);

  const data = store.overview({ from: now - 86_400_000, to: now, now });
  assert.equal(data.visits.last24h, 2);
  // One row moved into the baseline, so the lifetime count did not shrink.
  assert.equal(data.visits.total, 3);

  // The hard cap trims a flood regardless of age.
  const trimmed = store.pruneVisits(now - 24 * 3_600_000, 1);
  assert.equal(trimmed, 1);
  const after = store.overview({ from: now - 86_400_000, to: now, now });
  assert.equal(after.visits.total, 3);
  assert.equal(after.visits.last24h, 1);

  // The baseline survives a reopen. Closed in-body so the fixture's directory
  // cleanup never races a second open connection on Windows.
  const reopened = new Store(store.dbPath).init();
  let reopenTotal;
  try {
    reopenTotal = reopened.overview({ from: now - 86_400_000, to: now, now }).visits.total;
  } finally {
    reopened.close();
  }
  assert.equal(reopenTotal, 3);
});

test('listRequests returns only rows after sinceId but keeps the window total', (t) => {
  const store = fixture(t);
  const now = Date.now();
  for (let i = 0; i < 4; i += 1) {
    store.insertRecord(record({ ts: now - i * 1000, model: `model-${i}` }));
  }
  const all = store.listRequests({ from: now - 60_000, limit: 10, offset: 0 });
  assert.equal(all.total, 4);
  assert.equal(all.items.length, 4);
  assert.ok(all.maxId > 0);

  const newestId = all.maxId;
  store.insertRecord(record({ ts: now + 1000, model: 'brand-new' }));

  const delta = store.listRequests({
    from: now - 60_000,
    limit: 10,
    offset: 0,
    sinceId: newestId,
  });
  // Only the row added after the cursor comes back...
  assert.equal(delta.items.length, 1);
  assert.equal(delta.items[0].model, 'brand-new');
  // ...while total still describes the whole visible window.
  assert.equal(delta.total, 5);
  assert.equal(delta.hasMore, false);

  // A cursor at the head yields nothing, which keeps live refreshes cheap.
  const idle = store.listRequests({
    from: now - 60_000,
    limit: 10,
    offset: 0,
    sinceId: delta.maxId,
  });
  assert.equal(idle.items.length, 0);
  assert.equal(idle.total, 5);
});

test('successful media-only calls stay visible in the log', (t) => {
  const store = fixture(t);
  const now = Date.now();
  // An image or speech call can succeed with zero tokens but real media output;
  // hiding it would drop exactly the rows the media strip is counting.
  store.insertRecord(record({
    ts: now,
    model: 'gpt-image-1',
    input: 0,
    output: 0,
    usageFound: false,
    images: 2,
    usageNote: '二进制图片响应，未返回 usage',
  }));
  store.insertRecord(record({
    ts: now - 1,
    model: 'tts-1',
    input: 0,
    output: 0,
    usageFound: false,
    audioMs: 4200,
  }));
  // A call with nothing measurable at all remains hidden.
  store.insertRecord(record({
    ts: now - 2,
    model: 'silent',
    input: 0,
    output: 0,
    usageFound: false,
  }));

  const list = store.listRequests({ from: now - 60_000, limit: 10, offset: 0 });
  assert.equal(list.total, 2);
  assert.deepEqual(list.items.map((item) => item.model).sort(), ['gpt-image-1', 'tts-1']);
});

test('overview queries reuse a bounded prepared-statement cache', (t) => {
  const store = fixture(t);
  const now = Date.now();
  store.insertRecord(record({ ts: now, model: 'cached' }));

  // Repeated dashboard polls must not grow the cache without bound.
  for (let i = 0; i < 40; i += 1) {
    store.overview({ from: now - 60_000, to: now, now });
    store.listRequests({ from: now - 60_000, limit: 5, offset: 0, q: `cached-${i}` });
  }
  assert.ok(store.adHocStatements.size <= 64);
  assert.equal(store.overview({ from: now - 60_000, to: now, now }).summary.requests, 1);
});

