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

test('a buffered multimodal body reaches the upstream intact after usage injection', async (t) => {
  const hits = [];
  const upstream = createServer(async (req, res) => {
    hits.push({ body: await readBody(req), headers: req.headers });
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': '2',
    });
    res.end('{}');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;

  const dir = mkdtempSync(join(tmpdir(), 'tokenflow-multimodal-'));
  const store = new Store(join(dir, 'test.db')).init();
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
  };
  const settings = { ...DEFAULT_ADMIN_CONFIG, holdEnabled: false };
  const server = createServer(createProxyHandler({
    config,
    store,
    onRecord: () => {},
    ownAddresses: new Set(),
    adminConfig: { get: () => settings },
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  config.proxyPort = server.address().port;
  const base = `http://127.0.0.1:${config.proxyPort}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    try { store.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  // 48 KiB of image bytes is enough to exceed any prefix-sniff shortcut.
  const image = Buffer.alloc(48 * 1024, 0x41).toString('base64');
  const imageUrl = `data:image/png;base64,${image}`;
  const sent = JSON.stringify({
    model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
    stream: true,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '描述这张图' },
        { type: 'image_url', image_url: { url: imageUrl } },
      ],
    }],
  });

  const response = await fetch(`${base}/http://127.0.0.1:${upstreamPort}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
    body: sent,
  });
  await response.text();
  assert.equal(response.status, 200);
  assert.equal(hits.length, 1, 'exactly one upstream attempt');

  const [hit] = hits;
  const forwarded = JSON.parse(hit.body.toString('utf8'));
  assert.equal(forwarded.stream_options?.include_usage, true, 'usage hint was injected');
  const receivedUrl = forwarded.messages[0].content[1].image_url.url;
  assert.equal(receivedUrl, imageUrl, 'the data URL survives the body rewrite byte for byte');
  assert.equal(
    Number(hit.headers['content-length']),
    hit.body.length,
    'Content-Length matches the rewritten body, not the original declaration',
  );
});
