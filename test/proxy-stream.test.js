import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createProxyHandler } from '../src/proxy.js';
import { Store } from '../src/store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function completionChunk(usage) {
  return `data: ${JSON.stringify({
    id: 'c1',
    object: 'chat.completion.chunk',
    model: 'gpt-stream',
    choices: [{ index: 0, delta: { content: 'x' } }],
    ...(usage ? { usage } : {}),
  })}\n\n`;
}

test('long SSE streams are parsed in linear time and still record usage', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tokenflow-long-'));
  const store = new Store(join(dir, 'test.db')).init();

  // Upstream emits many chunks, then the usage-bearing final chunk.
  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let i = 0; i < 4000; i += 1) {
      res.write(completionChunk(null));
    }
    res.write(completionChunk({
      prompt_tokens: 55,
      completion_tokens: 66,
      total_tokens: 121,
      prompt_tokens_details: { cached_tokens: 22 },
    }));
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;

  const records = [];
  const proxy = createServer(createProxyHandler({
    config: {
      version: '1.0.0',
      proxyPort: 0,
      dashPort: 8788,
      proxyTimeoutMs: 20_000,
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

  t.after(async () => {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    try { store.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  const response = await fetch(
    `http://127.0.0.1:${proxyPort}/http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-stream', stream: true }),
    },
  );
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(body.includes('[DONE]'), 'stream must be passed through untouched');

  const started = Date.now();
  while (!records.length && Date.now() - started < 5000) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const record = records[0];
  assert.ok(record, 'a usage record must be written');
  assert.equal(record.input, 55);
  assert.equal(record.output, 66);
  assert.equal(record.cacheRead, 22);
  assert.equal(record.model, 'gpt-stream');
});
