import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAdminConfig } from '../src/admin-config.js';
import { createProxyHandler, createSelfTargetGuard, resolveTarget } from '../src/proxy.js';
import { Store } from '../src/store.js';
import { convertProtocolResponse, createSseProtocolBridge, fromOpenAiChatRequest, toOpenAiChatRequest } from '../src/protocol-bridge.js';
import { startMockUpstream } from './mock-upstream.js';

async function fixture(t, overrides = {}, handlerExtras = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tokenflow-proxy-'));
  const store = new Store(join(dir, 'test.db')).init();
  const mock = await startMockUpstream();
  const records = [];
  const config = {
    version: '1.0.0',
    proxyPort: 0,
    dashPort: 8788,
    proxyTimeoutMs: 10_000,
    maxBodyBytes: 8 * 1024 * 1024,
    maxCaptureBytes: 1024 * 1024,
    defaultUpstream: '',
    proxyPublicUrl: '',
    ...overrides,
  };
  const server = createServer(createProxyHandler({
    config,
    store,
    onRecord: (record) => records.push(record),
    ownAddresses: new Set(),
    ...handlerExtras,
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  config.proxyPort = server.address().port;
  const base = `http://127.0.0.1:${config.proxyPort}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await mock.close();
    try { store.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return { base, mock, store, records, config };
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

function rawRequest(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('GGC client model and text/system parts survive conversion to OCC and AMS', () => {
  const gemini = {
    systemInstruction: { parts: [{ text: 'system rules' }] },
    contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    generationConfig: { maxOutputTokens: 100 },
  };
  const occ = toOpenAiChatRequest(gemini, 'ggc', { model: 'gemini-client-model' });
  assert.equal(occ.model, 'gemini-client-model');
  assert.equal(occ.messages[0].content, 'system rules');
  assert.equal(occ.messages[1].content, 'hello');

  const anthropic = fromOpenAiChatRequest(occ, 'ams');
  assert.equal(anthropic.system, 'system rules');
  assert.deepEqual(anthropic.messages[0].content, [{ type: 'text', text: 'hello' }]);

  const forcedRequest = {
    model: 'gpt',
    messages: [{ role: 'user', content: 'run lookup' }],
    tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
    tool_choice: { type: 'function', function: { name: 'lookup' } },
  };
  const forced = fromOpenAiChatRequest(forcedRequest, 'ams');
  assert.deepEqual(forced.tool_choice, { type: 'tool', name: 'lookup' });
  const responses = fromOpenAiChatRequest(forcedRequest, 'ors');
  assert.deepEqual(responses.tool_choice, { type: 'function', name: 'lookup' });
  const geminiChoice = fromOpenAiChatRequest(forcedRequest, 'ggc');
  assert.deepEqual(geminiChoice.toolConfig, {
    functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['lookup'] },
  });
});

test('GGC client request carries path model and valid text blocks to Anthropic', () => {
  const source = toOpenAiChatRequest({
    systemInstruction: { parts: [{ text: 'system rules' }] },
    contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
  }, 'ggc', { model: 'gemini-path-model' });
  const target = fromOpenAiChatRequest(source, 'ams');
  assert.equal(target.model, 'gemini-path-model');
  assert.equal(target.system, 'system rules');
  assert.deepEqual(target.messages[0].content, [{ type: 'text', text: 'hello' }]);
});

test('Anthropic cache usage stays additive across protocol conversion', () => {
  const converted = convertProtocolResponse({
    id: 'cache-test',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    usage: { input_tokens: 10, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 4 },
  }, 'ams', 'occ');
  assert.equal(converted.usage.prompt_tokens, 15);
  assert.equal(converted.usage.total_tokens, 19);

  const anthropic = convertProtocolResponse({
    id: 'openai-cache-test',
    model: 'm',
    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 15, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 }, cache_creation_input_tokens: 2 },
  }, 'occ', 'ams');
  assert.equal(anthropic.usage.input_tokens, 10);
  assert.equal(anthropic.usage.cache_read_input_tokens, 3);
  assert.equal(anthropic.usage.cache_creation_input_tokens, 2);
});

test('protocol route normalizes Gemini action casing and forwards source model', async () => {
  const req = {
    url: '/occ/https://api.example.test/v1beta/models/gemini-x:STREAMGENERATECONTENT',
    headers: {},
  };
  const target = resolveTarget(req, { proxyPort: 8787, dashPort: 8788, defaultUpstream: '' }, new Set());
  assert.equal(target.tokenflowProtocolRoute.clientProtocol, 'ggc');
  assert.equal(target.tokenflowProtocolRoute.streaming, true);
  assert.equal(target.pathname, '/v1/chat/completions');
});

test('protocol bridge preserves reasoning and maps OpenAI chat requests between protocols', () => {
  const responses = toOpenAiChatRequest({
    model: 'reasoning-model',
    instructions: 'system prompt',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    max_output_tokens: 2048,
    reasoning: { effort: 'high' },
    metadata: { request_tag: 'keep-me' },
  }, 'ors');
  assert.equal(responses.messages[0].role, 'system');
  assert.equal(responses.messages[1].content, 'hello');
  assert.equal(responses.max_completion_tokens, 2048);
  assert.deepEqual(responses.reasoning, { effort: 'high' });
  assert.deepEqual(responses.metadata, { request_tag: 'keep-me' });

  const anthropic = fromOpenAiChatRequest({
    model: 'reasoning-model',
    messages: [
      { role: 'system', content: 'rules' },
      { role: 'assistant', content: 'answer', reasoning_content: 'private thoughts' },
    ],
    max_tokens: 900,
  }, 'ams', { model: 'reasoning-model' });
  assert.equal(anthropic.system, 'rules');
  assert.equal(anthropic.messages[0].content[0].thinking, 'private thoughts');
  assert.equal(anthropic.messages[0].content[1].text, 'answer');
  assert.equal(anthropic.max_tokens, 900);

  const converted = convertProtocolResponse({
    id: 'resp-test',
    model: 'reasoning-model',
    output: [
      { type: 'reasoning', summary: [{ text: 'reasoning retained' }] },
      { type: 'message', content: [{ type: 'output_text', text: 'done' }] },
    ],
    usage: { input_tokens: 12, output_tokens: 7, output_tokens_details: { reasoning_tokens: 5 } },
  }, 'ors', 'occ');
  assert.equal(converted.choices[0].message.reasoning_content, 'reasoning retained');
  assert.equal(converted.choices[0].message.content, 'done');
  assert.equal(converted.usage.prompt_tokens, 12);
  assert.equal(converted.usage.completion_tokens_details.reasoning_tokens, 5);
});

test('SSE bridge retains reasoning and tool-call deltas across protocols', () => {
  const bridge = createSseProtocolBridge('occ', 'ams');
  const source = [
    { id: 'stream-1', model: 'reasoner', choices: [{ index: 0, delta: { reasoning_content: 'thinking' }, finish_reason: null }] },
    { id: 'stream-1', model: 'reasoner', choices: [{ index: 0, delta: { content: 'answer' }, finish_reason: null }] },
    { id: 'stream-1', model: 'reasoner', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":' } }] }, finish_reason: null }] },
    { id: 'stream-1', model: 'reasoner', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, finish_reason: null }] },
    { id: 'stream-1', model: 'reasoner', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ];
  let output = '';
  for (const value of source) output += bridge.push(Buffer.from(`data: ${JSON.stringify(value)}\n\n`))?.toString() || '';
  output += bridge.finish()?.toString() || '';
  assert.match(output, /thinking_delta/);
  assert.match(output, /text_delta/);
  assert.match(output, /tool_use/);
  assert.match(output, /partial_json/);
  assert.match(output, /tool_use/);
  assert.match(output, /message_stop/);
  assert.match(output, /max_tokens|tool_use/);
});

test('ORS SSE completion emits one terminal chunk and does not duplicate arguments.done', () => {
  const bridge = createSseProtocolBridge('ors', 'occ');
  const events = [
    { type: 'response.created', response: { id: 'resp-1', model: 'm' } },
    { type: 'response.output_item.added', output_index: 0, item: { id: 'call-1', call_id: 'call-1', type: 'function_call', name: 'lookup', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'call-1', delta: '{"q":"x"}' },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'call-1', arguments: '{"q":"x"}' },
    { type: 'response.completed', response: { id: 'resp-1', status: 'completed' } },
  ];
  let output = '';
  for (const event of events) output += bridge.push(Buffer.from(`data: ${JSON.stringify(event)}\n\n`))?.toString() || '';
  output += bridge.finish()?.toString() || '';
  const chunks = output.split(/\r?\n/)
    .filter((line) => line.startsWith('data: ') && line.slice(6) !== '[DONE]')
    .map((line) => JSON.parse(line.slice(6)));
  const toolArgs = chunks.flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls || [])
    .map((call) => call.function?.arguments || '').join('');
  assert.equal(toolArgs, '{"q":"x"}');
  assert.equal(chunks.filter((chunk) => ['stop', 'tool_calls'].includes(chunk.choices?.[0]?.finish_reason)).length, 1);
  assert.equal((output.match(/data: \[DONE\]/g) || []).length, 1);
});

test('SSE bridge accepts NDJSON chunks and maps to OpenAI Responses', () => {
  const bridge = createSseProtocolBridge('ggc', 'ors', 'gemini-test', { sourceFormat: 'ndjson' });
  let output = bridge.push(Buffer.from('{"candidates":[{"content":{"parts":[{"text":"hello"}]}}]}\n')).toString();
  output += bridge.push(Buffer.from('{"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":1}}\n'))?.toString() || '';
  output += bridge.finish()?.toString() || '';
  assert.match(output, /response.output_text.delta/);
  assert.match(output, /response.completed/);
  assert.match(output, /hello/);
});

test('protocol-prefixed BaseURLs replace appended DSH endpoint and translate both directions', async (t) => {
  const { base, mock } = await fixture(t);
  let received;
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = {
      url: req.url,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    };
    const body = Buffer.from(JSON.stringify({
      id: 'msg_upstream',
      type: 'message',
      role: 'assistant',
      model: 'claude-test',
      content: [{ type: 'thinking', thinking: 'reasoning kept' }, { type: 'text', text: 'hello' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 4, output_tokens: 2 },
    }));
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length });
    res.end(body);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const upstreamBase = `http://127.0.0.1:${upstream.address().port}/v1`;
  const response = await fetch(`${base}/ams/${upstreamBase}/v1/chat/completions?beta=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer preserved' },
    body: JSON.stringify({
      model: 'claude-test',
      messages: [{ role: 'assistant', content: 'hi', reasoning_content: 'think privately' }],
      max_tokens: 512,
      stream: false,
      metadata: { trace: 'keep' },
    }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(received.url, '/v1/messages?beta=true');
  assert.equal(received.body.max_tokens, 512);
  assert.equal(received.body.messages[0].content[0].thinking, 'think privately');
  assert.deepEqual(received.body.metadata, { trace: 'keep' });
  assert.equal(received.headers['x-api-key'], 'preserved');
  assert.equal(received.headers.authorization, undefined);
  assert.equal(received.headers['anthropic-version'], '2023-06-01');
  assert.equal(result.type, 'message');
  assert.equal(result.content[0].thinking, 'reasoning kept');
  assert.equal(result.content[1].text, 'hello');
});

test('protocol credentials are stripped on cross-origin redirects', async (t) => {
  const { base } = await fixture(t);
  const captured = [];
  const sink = createServer((req, res) => {
    const type = req.url.includes('/ams') ? 'ams' : 'ggc';
    captured.push({ type, headers: req.headers });
    const result = type === 'ams'
      ? { id: 'msg-redirect', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }
      : { modelVersion: 'gemini-test', candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
    const body = Buffer.from(JSON.stringify(result));
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length });
    res.end(body);
  });
  await new Promise((resolve) => sink.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => sink.close(resolve)));
  const sinkBase = `http://127.0.0.1:${sink.address().port}`;
  const redirector = createServer((req, res) => {
    const protocol = req.url.includes('/messages') ? 'ams' : 'ggc';
    res.writeHead(302, { location: `${sinkBase}/capture/${protocol}` });
    res.end();
  });
  await new Promise((resolve) => redirector.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => redirector.close(resolve)));
  const upstreamBase = `http://127.0.0.1:${redirector.address().port}`;

  const ams = await fetch(`${base}/ams/${upstreamBase}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer anthropic-secret', 'x-goog-api-key': 'also-secret' },
    body: JSON.stringify({ model: 'claude-test', messages: [{ role: 'user', content: 'hello' }], max_tokens: 16 }),
  });
  assert.equal(ams.status, 200);
  await ams.text();

  const ggc = await fetch(`${base}/ggc/${upstreamBase}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer gemini-secret', 'x-api-key': 'also-secret' },
    body: JSON.stringify({ model: 'gemini-test', messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(ggc.status, 200);
  await ggc.text();
  assert.equal(captured.length, 2);
  for (const item of captured) {
    assert.equal(item.headers.authorization, undefined);
    assert.equal(item.headers['x-api-key'], undefined);
    assert.equal(item.headers['x-goog-api-key'], undefined);
  }
});

test('GGC URL model is preserved when translating to an Anthropic upstream', async (t) => {
  const { base } = await fixture(t);
  let received;
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = { path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    const payload = Buffer.from(JSON.stringify({
      id: 'msg-from-ams', type: 'message', role: 'assistant', model: 'claude-test',
      content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 },
    }));
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': payload.length });
    res.end(payload);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}/v1beta`;
  const response = await fetch(`${base}/ams/${upstreamBase}/models/gemini-from-path:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
  });
  assert.equal(response.status, 200);
  await response.json();
  assert.equal(received.path, '/v1/messages');
  assert.equal(received.body.model, 'gemini-from-path');
  assert.deepEqual(received.body.messages[0].content, [{ type: 'text', text: 'hello' }]);
});

test('protocol-prefixed GGC route maps OpenAI chat requests and Gemini response paths', async (t) => {
  const { base } = await fixture(t);
  let received;
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = { url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    const responseBody = Buffer.from(JSON.stringify({
      modelVersion: 'gemini-test',
      candidates: [{ content: { role: 'model', parts: [{ text: 'thinking', thought: true }, { text: 'hello' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 2, totalTokenCount: 11 },
    }));
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': responseBody.length });
    res.end(responseBody);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const response = await fetch(`${base}/ggc/http://127.0.0.1:${upstream.address().port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer google-key' },
    body: JSON.stringify({
      model: 'gemini-test',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
      max_tokens: 256,
    }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const output = await response.text();
  assert.equal(received.url, '/v1beta/models/gemini-test:streamGenerateContent?alt=sse');
  assert.equal(received.headers['x-goog-api-key'], 'google-key');
  assert.equal(received.body.stream, undefined);
  assert.equal(received.body.stream_options, undefined);
  assert.equal(received.body.contents[0].parts[0].inlineData.mimeType, 'image/png');
  assert.equal(received.body.contents[0].parts[0].inlineData.data, 'AAAA');
  assert.match(output, /reasoning_content/);
  assert.match(output, /hello/);
  assert.match(output, /\[DONE\]/);
});

test('forwards a JSON chat completion, auth header and records usage', async (t) => {
  const { base, mock, records } = await fixture(t);
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.choices[0].message.content, '好');
  assert.equal(response.headers.get('x-tokenflow-request-id')?.length, 36);

  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 200);
  assert.equal(record.provider, `127.0.0.1:${mock.port}`);
  assert.equal(record.model, 'gpt-test');
  assert.equal(record.input, 120);
  assert.equal(record.output, 30);
  assert.equal(record.cacheRead, 80);
  assert.equal(record.usageFound, true);
  assert.equal(record.host, `127.0.0.1:${mock.port}`);
  assert.equal(record.path, '/v1/chat/completions');
});

test('passes SSE through and records the final usage chunk', async (t) => {
  const { base, mock, records } = await fixture(t);
  const response = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ model: 'gpt-stream', stream: true }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const body = await response.text();
  assert.match(body, /data: \[DONE\]/);
  assert.match(body, /你/);
  assert.match(body, /好/);

  const record = await waitFor(() => records[0]);
  assert.equal(record.stream, true);
  assert.equal(record.input, 120);
  assert.equal(record.output, 30);
  assert.equal(record.cacheRead, 80);
  assert.equal(record.model, 'gpt-stream');
});

test('requests streaming usage and hides the synthetic tail unless the client asked', async (t) => {
  const { base, mock, records } = await fixture(t);

  const implicit = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ model: 'gpt-stream', stream: true }),
  });
  assert.equal(implicit.status, 200);
  const implicitBody = await implicit.text();
  assert.match(implicitBody, /data: \[DONE\]/);
  assert.ok(!implicitBody.includes('"prompt_tokens"'), 'synthetic usage tail must not leak to the client');

  const implicitRecord = await waitFor(() => records[0]);
  assert.equal(implicitRecord.input, 120);
  assert.equal(implicitRecord.output, 30);

  const explicit = await fetch(proxyUrl(base, mock, '/v1/chat/completions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({
      model: 'gpt-stream',
      stream: true,
      stream_options: { include_usage: true },
    }),
  });
  assert.equal(explicit.status, 200);
  const explicitBody = await explicit.text();
  assert.ok(explicitBody.includes('"prompt_tokens":120'), 'explicit include_usage keeps the usage event');
});

test('parses NDJSON streamed with an application/json content type', async (t) => {
  const { base, mock, records } = await fixture(t);
  const response = await fetch(proxyUrl(base, mock, '/ndjson-as-json'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-test' }),
  });
  assert.equal(response.status, 200);
  await response.text();

  const record = await waitFor(() => records[0]);
  assert.equal(record.input, 100);
  assert.equal(record.output, 50);
  assert.equal(record.cacheRead, 40);
  assert.equal(record.usageFound, true);
});

test('transparently handles gzip upstream responses and strips content-encoding', async (t) => {
  const { base, mock, records } = await fixture(t);
  const response = await fetch(proxyUrl(base, mock, '/gzip'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-encoding'), null);
  const data = await response.json();
  assert.equal(data.usage.prompt_tokens, 9);
  const record = await waitFor(() => records[0]);
  assert.equal(record.input, 9);
  assert.equal(record.output, 4);
});

test('records embeddings, rerank total-only usage, images and audio', async (t) => {
  const { base, mock, records } = await fixture(t);
  await fetch(proxyUrl(base, mock, '/v1/embeddings'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'embed', input: 'hello' }),
  });
  await fetch(proxyUrl(base, mock, '/v1/rerank'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'rerank', query: 'q', documents: ['a'] }),
  });
  await fetch(proxyUrl(base, mock, '/v1/images/generations'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-image-1', prompt: 'cat' }),
  });
  await fetch(proxyUrl(base, mock, '/v1/audio/transcriptions'), {
    method: 'POST',
    headers: { 'content-type': 'audio/wav' },
    body: Buffer.from('RIFF'),
  });
  await waitFor(() => records.length === 4);

  assert.equal(records[0].input, 17);
  assert.equal(records[0].output, 0);
  assert.equal(records[1].input, 23);
  assert.equal(records[1].output, 0);
  assert.equal(records[2].images, 2);
  assert.equal(records[2].input, 10);
  assert.equal(records[2].output, 20);
  assert.equal(records[3].audioMs, 12_500);
  assert.equal(records[3].usageNote, null);
});

test('records an unsupported successful response with usageNote but still forwards it', async (t) => {
  const { base, mock, records } = await fixture(t);
  const response = await fetch(proxyUrl(base, mock, '/no-usage'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  const record = await waitFor(() => records[0]);
  assert.equal(record.usageFound, false);
  assert.match(record.usageNote, /未识别到 usage/);
  assert.equal(record.error, null);
});

test('records upstream 401 and binary image output', async (t) => {
  const { base, mock, records } = await fixture(t);
  const unauthorized = await fetch(proxyUrl(base, mock, '/status/401'));
  assert.equal(unauthorized.status, 401);
  const image = await fetch(proxyUrl(base, mock, '/binary-image'));
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  await image.arrayBuffer();
  await waitFor(() => records.length === 2);
  assert.equal(records[0].status, 401);
  assert.equal(records[0].usageNote, null);
  assert.equal(records[1].images, 1);
});

test('streams request bodies above the buffering threshold intact', async (t) => {
  const { base, mock, records } = await fixture(t, { maxBodyBytes: 1024 });
  const large = 'x'.repeat(40_000);
  const response = await fetch(proxyUrl(base, mock, '/echo'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer streamed' },
    body: JSON.stringify({ model: 'large', padding: large }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.received, Buffer.byteLength(JSON.stringify({ model: 'large', padding: large })));
  assert.match(data.body, /"model":"large"/);
  assert.equal(data.authorization, 'Bearer streamed');
  const record = await waitFor(() => records[0]);
  assert.equal(record.status, 200);
  assert.equal(record.input, 3);
});

test('returns CORS preflight without touching upstream', async (t) => {
  const { base } = await fixture(t);
  const response = await fetch(`${base}/https://example.test/v1/chat/completions`, {
    method: 'OPTIONS',
    headers: {
      origin: 'http://localhost:8788',
      'access-control-request-method': 'POST',
    },
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:8788');
});

test('merges split usage from JSON-array streaming responses', async (t) => {
  const { base, mock, records } = await fixture(t);
  const response = await fetch(proxyUrl(base, mock, '/array-usage'));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(Array.isArray(data), true);
  const record = await waitFor(() => records[0]);
  assert.equal(record.input, 100);
  assert.equal(record.output, 50);
  assert.equal(record.cacheRead, 40);
});

test('follows safe 307/308 redirects but blocks redirects to itself', async (t) => {
  const { base, mock, records } = await fixture(t);
  const redirected = await fetch(proxyUrl(base, mock, '/redirect308'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'redirected' }),
  });
  assert.equal(redirected.status, 200);
  assert.equal((await redirected.json()).model, 'redirected');
  const record = await waitFor(() => records[0]);
  assert.equal(record.input, 120);

  const loop = await fetch(proxyUrl(base, mock, '/redirect-self'));
  assert.equal(loop.status, 508);
  const loopBody = await loop.json();
  assert.doesNotMatch(JSON.stringify(loopBody), /8788\/api\/overview/);
});

test('rejects credentials in target URLs without persisting them', async (t) => {
  const { base, mock, records } = await fixture(t);
  const target = mock.base.replace('http://', 'http://user:supersecret@') + '/echo';
  const response = await fetch(`${base}/${target}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 400);
  const body = await response.text();
  assert.doesNotMatch(body, /supersecret/);
  assert.equal(records.length, 0);
});

test('denies untrusted browser origins, cross-site requests and navigation', async (t) => {
  const { base, mock } = await fixture(t);
  const evil = await fetch(proxyUrl(base, mock, '/no-usage'), {
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(evil.status, 403);

  const crossSite = await fetch(proxyUrl(base, mock, '/no-usage'), {
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);

  // Node's fetch treats sec-fetch-* as forbidden request headers, so use a raw
  // HTTP request to emulate a browser navigation.
  const navigate = await rawRequest(proxyUrl(base, mock, '/no-usage'), {
    'sec-fetch-mode': 'navigate',
  });
  assert.equal(navigate.status, 403);

  const lookalike = await fetch(proxyUrl(base, mock, '/no-usage'), {
    headers: { origin: 'http://127.evil.example' },
  });
  assert.equal(lookalike.status, 403);

  const deniedPreflight = await fetch(proxyUrl(base, mock, '/no-usage'), {
    method: 'OPTIONS',
    headers: {
      origin: 'https://evil.example',
      'access-control-request-method': 'POST',
    },
  });
  assert.equal(deniedPreflight.status, 403);

  const localBrowser = await fetch(proxyUrl(base, mock, '/no-usage'), {
    headers: { origin: 'http://localhost:8788' },
  });
  assert.equal(localBrowser.status, 200);
  assert.equal(localBrowser.headers.get('access-control-allow-origin'), 'http://localhost:8788');
  assert.match(localBrowser.headers.get('content-security-policy'), /sandbox/);
});

test('blocks cloud-metadata and IPv4-mapped loopback targets', async (t) => {
  const { base, config } = await fixture(t);
  const metadata = await fetch(`${base}/http://169.254.169.254/latest/meta-data`);
  assert.equal(metadata.status, 403);
  const mapped = await fetch(`${base}/http://[::ffff:127.0.0.1]:${config.proxyPort}/health`);
  assert.equal(mapped.status, 508);
});

test('does not forward cookies across upstreams or leak set-cookie', async (t) => {
  const { base, mock } = await fixture(t);
  const echoed = await fetch(proxyUrl(base, mock, '/echo'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'session=secret' },
    body: '{}',
  });
  const data = await echoed.json();
  assert.equal(data.cookie, null);
  const cookieResponse = await fetch(proxyUrl(base, mock, '/cookie'));
  assert.equal(cookieResponse.headers.get('set-cookie'), null);
});

test('preserves encoded path bytes and merges base-upstream query strings', async (t) => {
  const { base, mock } = await fixture(t);
  const literal = await fetch(proxyUrl(base, mock, '/raw-url/a%23b?foo=bar'));
  const literalData = await literal.json();
  assert.equal(literalData.url, '/raw-url/a%23b?foo=bar');

  const viaBase = await fetch(`${base}/raw-url?foo=bar`, {
    headers: { 'x-tokenflow-upstream': mock.base },
  });
  const baseData = await viaBase.json();
  assert.equal(baseData.url, '/raw-url?foo=bar');
});

test('accepts percent-encoded target URLs and preserves target query strings', async (t) => {
  const { base, mock, records } = await fixture(t);
  const target = `${mock.base}/echo?foo=bar&baz=1`;
  const response = await fetch(`${base}/${encodeURIComponent(target)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'encoded' }),
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.received, Buffer.byteLength(JSON.stringify({ model: 'encoded' })));
  const record = await waitFor(() => records[0]);
  assert.equal(record.path, '/echo');
});

test('only trusts x-forwarded-for from a loopback peer', async (t) => {
  const { base, mock, records } = await fixture(t);
  // The test client connects over 127.0.0.1, so the forwarded chain is trusted.
  await fetch(proxyUrl(base, mock, '/no-usage'), {
    headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' },
  });
  await waitFor(() => records.length === 1);
  assert.equal(records[0].clientIp, '203.0.113.9');

  // Without the header the peer address is recorded as-is.
  await fetch(proxyUrl(base, mock, '/no-usage'));
  await waitFor(() => records.length === 2);
  assert.equal(records[1].clientIp, '127.0.0.1');
});

test('a Cloudflare tunnel visitor is recorded from CF-Connecting-IP', async (t) => {
  const { base, mock, records } = await fixture(t);
  // cloudflared is a loopback peer, so the edge-verified header wins over the
  // append-only forwarded list a client could have seeded earlier.
  await fetch(proxyUrl(base, mock, '/no-usage'), {
    headers: {
      'cf-connecting-ip': '198.51.100.7',
      'x-forwarded-for': '203.0.113.9',
    },
  });
  await waitFor(() => records.length === 1);
  assert.equal(records[0].clientIp, '198.51.100.7');

  // XFF remains the fallback when Cloudflare's header is absent.
  await fetch(proxyUrl(base, mock, '/no-usage'), {
    headers: { 'x-forwarded-for': '203.0.113.9' },
  });
  await waitFor(() => records.length === 2);
  assert.equal(records[1].clientIp, '203.0.113.9');
});

test('an upstream that falls silent mid-stream is aborted and recorded', async (t) => {
  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"start"}}]}\n\n');
    // Then nothing: the socket stays open, no more bytes, no error.
  });
  const { base, records } = await fixture(t, { streamIdleTimeoutMs: 700 });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  t.after(async () => {
    await new Promise((resolve) => upstream.close(resolve));
  });

  const response = await fetch(`${base}/http://127.0.0.1:${upstreamPort}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true }),
  });
  assert.equal(response.status, 200);

  // Bounded wait: pre-fix this silence lasted until undici's 5-minute timeout.
  const record = await waitFor(() => records[0], 8000);
  assert.ok(record, 'an idle stream must be recorded');
  assert.ok(record.status >= 400, `expected an error status, got ${record.status}`);
  assert.match(record.error || '', /停滞|断开/);
});

test('a healthy stream is untouched by the idle watchdog', async (t) => {
  // Chunks slower than the tick but well inside the idle budget must flow.
  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let n = 0;
    const timer = setInterval(() => {
      n += 1;
      if (n > 3) {
        clearInterval(timer);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.write(`data: {"choices":[{"delta":{"content":"${n}"}}]}\n\n`);
    }, 120);
  });
  const { base, records } = await fixture(t, { streamIdleTimeoutMs: 2000 });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  t.after(async () => {
    await new Promise((resolve) => upstream.close(resolve));
  });

  const response = await fetch(`${base}/http://127.0.0.1:${upstreamPort}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true }),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(body.includes('[DONE]'), 'the stream must complete normally');
  const record = await waitFor(() => records[0], 3000);
  assert.equal(record.status, 200);
});

test('stacked proxy URLs are rejected before anything is recorded', async (t) => {
  const { base, mock, records } = await fixture(t);
  const spellings = [
    `http://localhost:${config_port(base)}`,
    `http://127.0.0.1:${config_port(base)}`,
    `http://127.1:${config_port(base)}`,
    `http://2130706433:${config_port(base)}`,
    `http://[::1]:${config_port(base)}`,
  ];
  for (const spelling of spellings) {
    for (const layers of [1, 4]) {
      const stacked = `${String(spelling).replace(/\/$/, '')}/`.repeat(layers)
        + `${mock.base}/no-usage`;
      const response = await fetch(`${base}/${stacked}`);
      assert.equal(response.status, 508, `${stacked} must be a loop`);
    }
  }
  // Nothing at all reached the ledger: no row, no multiplied tokens.
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(records.length, 0);
});

function config_port(base) {
  return Number(new URL(base).port);
}

test('a DNS name that resolves to this machine is a loop too', async (t) => {
  // Hosts-file entries and services like localtest.me point back at 127.0.0.1
  // while looking like an ordinary hostname, so the literal checks miss them.
  const fakeLookup = async (host) => {
    if (host === 'self.test' || host === 'lan-alias.test') {
      return host === 'self.test'
        ? [{ address: '127.0.0.1', family: 4 }]
        : [{ address: '198.51.100.42', family: 4 }];
    }
    throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
  };
  const { base, mock, records } = await fixture(t, {}, {
    lookup: fakeLookup,
    ownAddresses: new Set(['198.51.100.42']),
  });
  const port = config_port(base);

  for (const spelling of [`http://self.test:${port}`, `http://lan-alias.test:${port}`]) {
    const stacked = `${spelling}/${mock.base}/no-usage`;
    const response = await fetch(`${base}/${stacked}`);
    assert.equal(response.status, 508, `${stacked} must be a loop`);
  }

  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(records.length, 0);
});

test('a name on our port that resolves elsewhere is still allowed', async (t) => {
  // Port 8787 on some other machine is a legitimate upstream; only addresses
  // that come back to this machine are loops. Asserted directly on the guard:
  // a fake name cannot also satisfy undici's own resolver over real HTTP.
  const fakeLookup = async (host) => (host === 'elsewhere.test'
    ? [{ address: '203.0.113.55', family: 4 }]
    : Promise.reject(Object.assign(new Error('not found'), { code: 'ENOTFOUND' })));
  const guard = createSelfTargetGuard({
    config: { proxyPort: 8787, dashPort: 8788 },
    ownAddresses: new Set(['198.51.100.42']),
    lookup: fakeLookup,
  });

  // Resolves elsewhere → allowed, even on our own port.
  await guard.reject(new URL('http://elsewhere.test:8787/v1/x'));
  // Different port entirely → not our business (a local Ollama, for example).
  await guard.reject(new URL('http://elsewhere.test:11434/v1/x'));
  await guard.reject(new URL('http://127.0.0.1:11434/v1/x'));

  await assert.rejects(
    guard.reject(new URL('http://self.test:8787/v1/x')),
    /代理回环/,
  );
  // The machine's own interface addresses count as self, too.
  await assert.rejects(
    guard.reject(new URL('http://lan-alias.test:8787/v1/x')),
    /代理回环/,
  );
});

test('a redirect into the proxy through a self-resolving name is a loop', async (t) => {
  const { base, mock, records } = await fixture(t, {}, {
    lookup: async (host) => (host === 'self.test'
      ? [{ address: '127.0.0.1', family: 4 }]
      : Promise.reject(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }))),
  });
  const port = config_port(base);

  // An upstream that bounces the client back into the proxy, hidden behind a
  // name that resolves to 127.0.0.1.
  const upstream = createServer((req, res) => {
    res.writeHead(302, { location: `http://self.test:${port}/anything` });
    res.end();
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const response = await fetch(`${base}/http://127.0.0.1:${upstreamPort}/loop-redirect`);
  assert.equal(response.status, 508);
  await new Promise((resolve) => setTimeout(resolve, 120));
  // The blocked redirect records one error row at most — never a multiplier.
  assert.equal(records.filter((record) => record.status < 400).length, 0);
  void mock;
});

test('a client that stops reading stalls out instead of hanging forever', async (t) => {
  // The regression: such a client parked the forwarding loop inside
  // waitForDrain with no drain/close/error ever firing, so the request never
  // errored, never reached the ledger, and held the upstream socket open.
  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    // A chunk larger than the server's writable high-water mark is essential:
    // with tiny chunks every write can flush synchronously to the kernel and the
    // stalled consumer never produces backpressure on a fast loopback.
    const payload = 'x'.repeat(64 * 1024);
    const timer = setInterval(() => res.write(`data: ${payload}\n\n`), 5);
    res.on('close', () => clearInterval(timer));
  });
  const { base, records } = await fixture(t, { streamIdleTimeoutMs: 800 });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  t.after(async () => {
    await new Promise((resolve) => upstream.close(resolve));
  });

  // A client that reads the headers but never consumes the body.
  const stalled = new Promise((resolve, reject) => {
    const request = httpRequest(`${base}/http://127.0.0.1:${upstreamPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    request.on('error', reject);
    request.end('{}');
    request.on('response', (response) => {
      response.pause(); // never drain
      resolve(response);
    });
  });
  await stalled;

  // Bounded: the watchdog must surface a record; waiting forever here is the bug.
  // Loopback socket buffers can absorb several megabytes before write()
  // reports backpressure (the 800 ms idle window only starts once it does), so
  // the bound here is intentionally generous while still proving termination.
  const record = await waitFor(() => records[0], 15000);
  assert.ok(record, 'a stalled consumer must still produce a ledger record');
  assert.ok(record.status >= 400, `expected an error status, got ${record.status}`);
  assert.match(record.error || '', /停滞|断开/);
});

test('local admin page stores header overrides and applies them upstream', async (t) => {
  const { base, store } = await fixture(t);

  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const pageHtml = await page.text();
  assert.match(pageHtml, /代理管理/);
  // Every element id the inline script looks up must exist in the markup.
  const pageIds = new Set([...pageHtml.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
  const pageScript = pageHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1] || '';
  const missingPageIds = [...pageScript.matchAll(/\$\('([^']+)'\)/g)]
    .map((match) => match[1])
    .filter((id) => !pageIds.has(id));
  assert.deepEqual(missingPageIds, []);

  const seen = [];
  const upstream = createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const upstreamPort = upstream.address().port;

  const saved = await (await fetch(`${base}/__tokenflow/admin/config`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      userAgent: 'TokenFlow-Admin-Test/1',
      headerOverrides: [
        { name: 'x-usage', value: '1' },
        { name: 'host', value: 'blocked.example' },
      ],
      retryRules: [{
        statuses: ' 429 , 503-504 ',
        maxRetries: 2,
        maxElapsedMs: 60_000,
        delayExpr: '500*2^{n-1}',
        minDelayMs: 500,
        maxDelayMs: 8000,
      }],
    }),
  })).json();
  assert.equal(saved.userAgent, 'TokenFlow-Admin-Test/1');
  assert.deepEqual(saved.headerOverrides, [{ name: 'x-usage', value: '1' }]);
  assert.deepEqual(saved.retryRules, [{
    statuses: '429,503-504',
    maxRetries: 2,
    maxElapsedMs: 60_000,
    delayExpr: '500*2^{n-1}',
    minDelayMs: 500,
    maxDelayMs: 8000,
  }]);

  const response = await fetch(`${base}/http://127.0.0.1:${upstreamPort}/check`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'client-ua' },
    body: '{}',
  });
  assert.equal(response.status, 200);
  assert.equal(seen[0]['user-agent'], 'TokenFlow-Admin-Test/1');
  assert.equal(seen[0]['x-usage'], '1');
  assert.notEqual(seen[0].host, 'blocked.example');

  // Persisted settings are available to a handler created later.
  const reopened = createAdminConfig({ store });
  assert.equal(reopened.get().userAgent, 'TokenFlow-Admin-Test/1');
  assert.deepEqual(reopened.get().retryRules, saved.retryRules);
});
