import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createUsageAccumulator,
  extractUsage,
  mergeUsage,
  normalizeUsage,
  providerFromHost,
} from '../src/usage.js';

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  total: 0,
  usageFound: false,
};

test('empty accumulator has zeroed snapshot and no usage', () => {
  const acc = createUsageAccumulator();

  assert.deepEqual(acc.snapshot(), ZERO_USAGE);
  assert.equal(acc.hasUsage, false);
  assert.equal(typeof acc.hasUsage, 'boolean');

  acc.observe({});
  acc.observe(null);
  acc.observe([]);
  assert.deepEqual(acc.snapshot(), ZERO_USAGE);
  assert.equal(acc.hasUsage, false);
});

test('OpenAI Chat Completions: prompt_tokens is the total prompt input', () => {
  const usage = extractUsage({
    id: 'chatcmpl-123',
    object: 'chat.completion',
    model: 'gpt-4.1',
    choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' } }],
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 200,
      total_tokens: 1200,
      prompt_tokens_details: { cached_tokens: 800, audio_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 50 },
    },
  });

  assert.deepEqual(usage, {
    input: 1000,
    output: 200,
    cacheRead: 800,
    cacheWrite: 0,
    reasoning: 50,
    total: 1200,
    usageFound: true,
  });
});

test('OpenAI Images: modality detail tokens never double-count input/output', () => {
  const usage = extractUsage({
    created: 1760000000,
    data: [{ b64_json: 'iVBORw0KGgo=' }],
    usage: {
      total_tokens: 100,
      input_tokens: 60,
      output_tokens: 40,
      input_tokens_details: {
        text_tokens: 10,
        image_tokens: 50,
      },
    },
  });

  assert.deepEqual(usage, {
    input: 60, // image_tokens is part of input_tokens, not an extra 50
    output: 40,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 100,
    usageFound: true,
  });
});

test('camelCase detail containers keep modality tokens out of totals', () => {
  const usage = normalizeUsage({
    inputTokens: 300,
    outputTokens: 120,
    totalTokens: 420,
    inputTokensDetails: {
      cachedTokens: 90,
      textTokens: 40,
      imageTokens: 200,
      audioTokens: 0,
      videoTokens: 60,
    },
    outputTokensDetails: {
      reasoningTokens: 35,
      imageTokens: 80,
      audioTokens: 0,
    },
  });

  assert.deepEqual(usage, {
    input: 300, // modality details are subsets of inputTokens
    output: 120, // reasoning/image details are subsets of outputTokens
    cacheRead: 90,
    cacheWrite: 0,
    reasoning: 35,
    total: 420,
    usageFound: true,
  });
});

test('camelCase detail containers are discoverable by extractUsage', () => {
  const usage = extractUsage({
    response: {
      inputTokensDetails: { cachedTokens: 24 },
      outputTokensDetails: { reasoningTokens: 6 },
    },
  });

  assert.equal(usage.cacheRead, 24);
  assert.equal(usage.reasoning, 6);
  assert.equal(usage.usageFound, true);
});

test('OpenAI Responses: cached input is a subset, not additive', () => {
  const usage = extractUsage({
    type: 'response.completed',
    response: {
      id: 'resp_456',
      model: 'gpt-5',
      usage: {
        input_tokens: 500,
        output_tokens: 100,
        total_tokens: 600,
        input_tokens_details: { cached_tokens: 300 },
        output_tokens_details: { reasoning_tokens: 40 },
      },
    },
  });

  assert.deepEqual(usage, {
    input: 500,
    output: 100,
    cacheRead: 300,
    cacheWrite: 0,
    reasoning: 40,
    total: 600,
    usageFound: true,
  });
});

test('Anthropic: cache read/write are separate additive prompt components', () => {
  const usage = normalizeUsage({
    input_tokens: 100,
    cache_creation_input_tokens: 50,
    cache_read_input_tokens: 400,
    output_tokens: 80,
  });

  assert.deepEqual(usage, {
    input: 550,
    output: 80,
    cacheRead: 400,
    cacheWrite: 50,
    reasoning: 0,
    total: 630,
    usageFound: true,
  });
});

test('Anthropic: detailed 5m/1h cache creation buckets add up', () => {
  const usage = normalizeUsage({
    input_tokens: 100,
    cache_read_input_tokens: 50,
    cache_creation: {
      ephemeral_5m_input_tokens: 10,
      ephemeral_1h_input_tokens: 5,
    },
    output_tokens: 20,
  });

  assert.equal(usage.input, 165);
  assert.equal(usage.cacheRead, 50);
  assert.equal(usage.cacheWrite, 15);
  assert.equal(usage.total, 185);
});

test('Bedrock: camelCase cache tokens are additive', () => {
  const usage = normalizeUsage({
    inputTokens: 200,
    outputTokens: 50,
    cacheReadInputTokens: 100,
    cacheWriteInputTokens: 20,
  });

  assert.deepEqual(usage, {
    input: 320,
    output: 50,
    cacheRead: 100,
    cacheWrite: 20,
    reasoning: 0,
    total: 370,
    usageFound: true,
  });
});

test('Bedrock: invocation-metrics TokenCount names are additive too', () => {
  const usage = normalizeUsage({
    inputTokenCount: 200,
    outputTokenCount: 50,
    cacheReadInputTokenCount: 100,
    cacheWriteInputTokenCount: 20,
  });

  assert.deepEqual(usage, {
    input: 320,
    output: 50,
    cacheRead: 100,
    cacheWrite: 20,
    reasoning: 0,
    total: 370,
    usageFound: true,
  });
});

test('prompt-token totals treat additive cache fields as subsets, never double-count', () => {
  // A gateway that keeps OpenAI's cache-inclusive prompt total while also
  // exposing Anthropic-style cache fields must not have them added on top.
  const usage = normalizeUsage({
    prompt_tokens: 1000,
    completion_tokens: 200,
    total_tokens: 1200,
    cache_read_input_tokens: 800,
  });

  assert.deepEqual(usage, {
    input: 1000, // 1200 would be the double-counted reading
    output: 200,
    cacheRead: 800,
    cacheWrite: 0,
    reasoning: 0,
    total: 1200,
    usageFound: true,
  });
});

test('a reported total_tokens arbitrates subset vs additive cache fields', () => {
  // The additive reading (1000 + 800 + 200 = 2000) contradicts total_tokens;
  // the subset reading (1000 + 200 = 1200) matches it exactly, so the cache
  // read was already included in input_tokens (gateway conversion-bug shape).
  const usage = normalizeUsage({
    input_tokens: 1000,
    cache_read_input_tokens: 800,
    output_tokens: 200,
    total_tokens: 1200,
  });
  assert.equal(usage.input, 1000);
  assert.equal(usage.cacheRead, 800);
  assert.equal(usage.total, 1200);

  // When the reported total confirms the additive reading, cache stays
  // additive: Bedrock Converse reports
  // totalTokens = inputTokens + cacheRead + cacheWrite + outputTokens.
  const bedrock = normalizeUsage({
    inputTokens: 200,
    outputTokens: 50,
    cacheReadInputTokens: 100,
    cacheWriteInputTokens: 20,
    totalTokens: 370,
  });
  assert.equal(bedrock.input, 320);
  assert.equal(bedrock.cacheRead, 100);
  assert.equal(bedrock.cacheWrite, 20);
  assert.equal(bedrock.total, 370);

  // Native Anthropic payloads carry no total_tokens and must stay additive.
  const anthropic = normalizeUsage({
    input_tokens: 100,
    cache_creation_input_tokens: 50,
    cache_read_input_tokens: 400,
    output_tokens: 80,
  });
  assert.equal(anthropic.input, 550);
  assert.equal(anthropic.total, 630);
});

test('Gemini: promptTokenCount is total and cached content is a subset', () => {
  const usage = extractUsage({
    candidates: [{ content: { parts: [{ text: 'Answer' }] } }],
    usageMetadata: {
      promptTokenCount: 1000,
      candidatesTokenCount: 100,
      thoughtsTokenCount: 40,
      cachedContentTokenCount: 600,
      totalTokenCount: 1140,
    },
  });

  assert.deepEqual(usage, {
    input: 1000,
    output: 140, // candidates + thoughts; cache is not added to input
    cacheRead: 600,
    cacheWrite: 0,
    reasoning: 40,
    total: 1140,
    usageFound: true,
  });
});

test('Gemini: reported total is used only when candidate counts are missing', () => {
  const usage = normalizeUsage({
    promptTokenCount: 80,
    totalTokenCount: 100,
  });

  assert.equal(usage.input, 80);
  assert.equal(usage.output, 20);
  assert.equal(usage.total, 100);
});

test('Gemini: tool-use prompt tokens are additive prompt input', () => {
  const usage = extractUsage({
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'get_weather', args: { city: 'Tokyo' } } }],
        },
        finishReason: 'STOP',
        groundingMetadata: {
          groundingChunks: [{ web: { uri: 'https://example.com/weather' } }],
        },
      },
    ],
    usageMetadata: {
      promptTokenCount: 1240,
      toolUsePromptTokenCount: 320,
      candidatesTokenCount: 48,
      thoughtsTokenCount: 16,
      cachedContentTokenCount: 800,
      totalTokenCount: 1624,
    },
  });

  assert.deepEqual(usage, {
    input: 1560, // promptTokenCount + toolUsePromptTokenCount
    output: 64, // candidatesTokenCount + thoughtsTokenCount
    cacheRead: 800, // subset of promptTokenCount, not added again
    cacheWrite: 0,
    reasoning: 16,
    total: 1624,
    usageFound: true,
  });
});

test('Gemini: tool-use-only metadata remains valid input', () => {
  const usage = normalizeUsage({
    toolUsePromptTokenCount: 12,
    candidatesTokenCount: 3,
    totalTokenCount: 15,
  });

  assert.equal(usage.input, 12);
  assert.equal(usage.output, 3);
  assert.equal(usage.total, 15);

  // totalTokenCount includes prompt + tool-use + candidates (+ thoughts).
  const noCandidates = normalizeUsage({
    promptTokenCount: 80,
    toolUsePromptTokenCount: 20,
    totalTokenCount: 100,
  });
  assert.equal(noCandidates.input, 100);
  assert.equal(noCandidates.output, 0);
  assert.equal(noCandidates.total, 100);
});

test('DeepSeek: cache hit tokens are a subset of prompt_tokens', () => {
  const usage = normalizeUsage({
    prompt_tokens: 1000,
    completion_tokens: 100,
    total_tokens: 1100,
    prompt_cache_hit_tokens: 700,
    prompt_cache_miss_tokens: 300,
  });

  assert.deepEqual(usage, {
    input: 1000,
    output: 100,
    cacheRead: 700,
    cacheWrite: 0,
    reasoning: 0,
    total: 1100,
    usageFound: true,
  });
});

test('Cohere: nested tokens beat billed_units', () => {
  const usage = extractUsage({
    usage: {
      tokens: { input_tokens: 120, output_tokens: 30, cached_tokens: 20 },
      billed_units: { input_tokens: 2, output_tokens: 1 },
    },
  });

  assert.deepEqual(usage, {
    input: 120,
    output: 30,
    cacheRead: 20,
    cacheWrite: 0,
    reasoning: 0,
    total: 150,
    usageFound: true,
  });

  const fallback = normalizeUsage({
    billed_units: { input_tokens: 2, output_tokens: 1 },
  });
  assert.equal(fallback.input, 2);
  assert.equal(fallback.output, 1);
});

test('rerank and embedding total-only usage maps total_tokens to input', () => {
  const jina = extractUsage({
    results: [{ index: 0, relevance_score: 0.91 }],
    usage: { total_tokens: 37 },
  });
  assert.deepEqual(jina, {
    input: 37,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 37,
    usageFound: true,
  });

  const voyage = extractUsage({
    object: 'list',
    data: [{ embedding: [0.1, 0.2], index: 0 }],
    usage: { total_tokens: 128 },
  });
  assert.equal(voyage.input, 128);
  assert.equal(voyage.output, 0);
  assert.equal(voyage.total, 128);

  const cohereRerank = extractUsage({
    results: [{ index: 0, relevance_score: 0.8 }],
    usage: { tokens: { input_tokens: 54, output_tokens: 0 } },
  });
  assert.equal(cohereRerank.input, 54);
  assert.equal(cohereRerank.output, 0);
  assert.equal(cohereRerank.total, 54);
});

test('Ollama native root-level counters are detected without a usage wrapper', () => {
  const usage = extractUsage({
    model: 'llama3.2',
    response: 'Hi there',
    done: true,
    prompt_eval_count: 50,
    eval_count: 10,
  });

  assert.equal(usage.input, 50);
  assert.equal(usage.output, 10);
  assert.equal(usage.total, 60);
  assert.equal(usage.usageFound, true);
});

test('llama.cpp and vLLM native token names are supported', () => {
  const llamaCpp = extractUsage({
    content: 'hello',
    tokens_evaluated: 64,
    tokens_predicted: 16,
  });
  assert.equal(llamaCpp.input, 64);
  assert.equal(llamaCpp.output, 16);
  assert.equal(llamaCpp.total, 80);

  const vllm = extractUsage({
    text: 'hello',
    prompt_n: 70,
    predicted_n: 14,
  });
  assert.equal(vllm.input, 70);
  assert.equal(vllm.output, 14);
  assert.equal(vllm.total, 84);
});

test('OpenAI SSE: final usage chunk merges by max and handles [DONE]', () => {
  const sse = [
    'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"He"}}]}',
    '',
    ': keep-alive comment',
    '',
    'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":10,"total_tokens":130}}',
    '',
    'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":35,"total_tokens":155,"prompt_tokens_details":{"cached_tokens":80}}}',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n');

  const acc = createUsageAccumulator();
  acc.observeSSEText(sse);

  assert.equal(acc.hasUsage, true);
  assert.deepEqual(acc.snapshot(), {
    input: 120,
    output: 35,
    cacheRead: 80,
    cacheWrite: 0,
    reasoning: 0,
    total: 155,
    usageFound: true,
  });
});

test('Anthropic SSE: message_start supplies input, message_delta grows output', () => {
  const sse = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":120,"cache_read_input_tokens":20,"cache_creation_input_tokens":10,"output_tokens":1}}}',
    '',
    'event: ping',
    'data: {"type":"ping"}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":50}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n');

  const acc = createUsageAccumulator();
  acc.observeSSEText(sse);

  assert.deepEqual(acc.snapshot(), {
    input: 150,
    output: 50,
    cacheRead: 20,
    cacheWrite: 10,
    reasoning: 0,
    total: 200,
    usageFound: true,
  });
});

test('OpenAI Responses SSE: response.completed nested usage is observed', () => {
  const sse = [
    'event: response.created',
    'data: {"type":"response.created","response":{"id":"resp_789","usage":null}}',
    '',
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"Hi"}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed","response":{"id":"resp_789","usage":{"input_tokens":640,"output_tokens":80,"total_tokens":720,"input_tokens_details":{"cached_tokens":512},"output_tokens_details":{"reasoning_tokens":24}}}}',
    '',
    '',
  ].join('\n');

  const acc = createUsageAccumulator();
  acc.observeSSEText(sse);

  assert.deepEqual(acc.snapshot(), {
    input: 640,
    output: 80,
    cacheRead: 512,
    cacheWrite: 0,
    reasoning: 24,
    total: 720,
    usageFound: true,
  });
});

test('Anthropic SSE: repeated cache fields merge by max, never sum', () => {
  const sse = [
    'event: message_start',
    'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":200,"cache_creation_input_tokens":30,"output_tokens":1}}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","usage":{"input_tokens":100,"cache_read_input_tokens":200,"cache_creation_input_tokens":30,"output_tokens":25}}',
    '',
    '',
  ].join('\n');

  const acc = createUsageAccumulator();
  acc.observeSSEText(sse);

  assert.deepEqual(acc.snapshot(), {
    input: 330,
    output: 25,
    cacheRead: 200,
    cacheWrite: 30,
    reasoning: 0,
    total: 355,
    usageFound: true,
  });
});

test('mixed-vocabulary stream chunks merge without double-counting input', () => {
  const sse = [
    'data: {"usage":{"prompt_tokens":120,"cache_read_input_tokens":80,"completion_tokens":0}}',
    '',
    'data: {"usage":{"prompt_tokens":120,"cache_read_input_tokens":80,"completion_tokens":35,"total_tokens":155}}',
    '',
    '',
  ].join('\n');

  const acc = createUsageAccumulator();
  acc.observeSSEText(sse);

  assert.deepEqual(acc.snapshot(), {
    input: 120,
    output: 35,
    cacheRead: 80,
    cacheWrite: 0,
    reasoning: 0,
    total: 155,
    usageFound: true,
  });
});

test('Gemini SSE: cumulative metadata grows and is merged, never summed', () => {
  const sse = [
    'data: {"candidates":[{"content":{"parts":[{"text":"A"}]}}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":5,"totalTokenCount":105}}',
    '',
    'data: {"candidates":[{"content":{"parts":[{"text":"AB"}]}}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":20,"thoughtsTokenCount":5,"cachedContentTokenCount":60,"totalTokenCount":125}}',
    '',
    'data: {"candidates":[{"content":{"parts":[{"text":"ABC"}]}}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":20,"thoughtsTokenCount":5,"cachedContentTokenCount":60,"totalTokenCount":125}}',
    '',
    '',
  ].join('\n');

  const acc = createUsageAccumulator();
  acc.observeSSEText(sse);

  assert.deepEqual(acc.snapshot(), {
    input: 100,
    output: 25,
    cacheRead: 60,
    cacheWrite: 0,
    reasoning: 5,
    total: 125,
    usageFound: true,
  });
});

test('NDJSON and CRLF SSE bodies are parsed without double counting', () => {
  const ndjsonAcc = createUsageAccumulator();
  ndjsonAcc.observeSSEText(
    '{"prompt_eval_count":12,"eval_count":4}\n' +
    '{"prompt_eval_count":12,"eval_count":7}\n',
  );
  assert.equal(ndjsonAcc.snapshot().input, 12);
  assert.equal(ndjsonAcc.snapshot().output, 7);
  assert.equal(ndjsonAcc.snapshot().total, 19);

  const crlfAcc = createUsageAccumulator();
  crlfAcc.observeSSEText(
    'event: message_start\r\n' +
    'data: {"message":{"usage":{"input_tokens":9,"output_tokens":1}}}\r\n\r\n' +
    'data: {"usage":{"output_tokens":6}}\r\n\r\n',
  );
  assert.equal(crlfAcc.snapshot().input, 9);
  assert.equal(crlfAcc.snapshot().output, 6);
  assert.equal(crlfAcc.snapshot().total, 15);
});

test('Malformed SSE and empty bodies never throw and never invent usage', () => {
  const acc = createUsageAccumulator();
  acc.observeSSEText(
    'data: {"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n' +
    'data: {broken json\n\n' +
    'data: {"usage":{"prompt_tokens":10,"completion_tokens":4}}\n\n' +
    'data: [DONE]\n\n',
  );
  assert.equal(acc.snapshot().input, 10);
  assert.equal(acc.snapshot().output, 4);
  assert.equal(acc.snapshot().total, 14);

  const empty = createUsageAccumulator();
  empty.observeSSEText('');
  empty.observeSSEText('   \n\n');
  empty.observeSSEText('[DONE]');
  empty.observeSSEText('data: [DONE]');
  empty.observeSSEText('data: {oops');
  empty.observeSSEText('random text mentioning token 12345');
  empty.observeSSEText('data: {}');
  empty.observeSSEText('data: null');

  assert.equal(empty.hasUsage, false);
  assert.deepEqual(empty.snapshot(), ZERO_USAGE);
});

test('extractUsage handles arrays by choosing the best single usage', () => {
  const usage = extractUsage([
    { usage: { prompt_tokens: 10, completion_tokens: 1 } },
    { usage: { prompt_tokens: 20, completion_tokens: 5 } },
    { nope: true },
  ]);

  assert.equal(usage.input, 20);
  assert.equal(usage.output, 5);
  assert.equal(usage.total, 25);
});

test('extractUsage finds deeply nested usage in response envelopes', () => {
  const usage = extractUsage({
    outer: {
      inner: {
        payload: {
          result: {
            usage: {
              input_tokens: 77,
              output_tokens: 3,
              input_tokens_details: { cached_tokens: 50 },
            },
          },
        },
      },
    },
  });

  assert.deepEqual(usage, {
    input: 77,
    output: 3,
    cacheRead: 50,
    cacheWrite: 0,
    reasoning: 0,
    total: 80,
    usageFound: true,
  });
});

test('non-token fields and string values do not create false positives', () => {
  assert.equal(
    extractUsage({
      id: 'tok_abc123',
      max_tokens: 4096,
      token_limit: 9000,
      token_type: 'Bearer',
      note: 'a string that contains token 12345',
      usage: null,
    }),
    null,
  );

  assert.equal(
    normalizeUsage({
      prompt_tokens: '100',
      completion_tokens: '20',
      total_tokens: '120',
    }),
    null,
  );
});

test('zero-valued token fields still count as usage', () => {
  const zero = normalizeUsage({
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
  });
  assert.deepEqual(zero, {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
    usageFound: true,
  });

  const acc = createUsageAccumulator();
  acc.observe({ usage: { prompt_tokens: 0, completion_tokens: 0 } });
  assert.equal(acc.hasUsage, true);
  assert.equal(acc.snapshot().usageFound, true);
  assert.equal(acc.snapshot().total, 0);

  const cachedZero = normalizeUsage({
    prompt_tokens: 100,
    completion_tokens: 5,
    prompt_tokens_details: { cached_tokens: 0 },
  });
  assert.equal(cachedZero.cacheRead, 0);
  assert.equal(cachedZero.usageFound, true);

  const genericWrite = normalizeUsage({
    prompt_tokens: 100,
    completion_tokens: 5,
    cache_write_tokens: 10,
  });
  assert.equal(genericWrite.input, 100);
  assert.equal(genericWrite.cacheWrite, 10);
});

test('total-only usage objects remain useful', () => {
  const usage = normalizeUsage({ total_tokens: 42 });

  assert.deepEqual(usage, {
    input: 42,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 42,
    usageFound: true,
  });
});

test('mergeUsage is field-wise max and handles nulls', () => {
  const a = normalizeUsage({
    input_tokens: 100,
    output_tokens: 10,
    input_tokens_details: { cached_tokens: 40 },
  });
  const b = normalizeUsage({
    input_tokens: 100,
    output_tokens: 30,
    input_tokens_details: { cached_tokens: 20 },
  });

  assert.deepEqual(mergeUsage(a, b), {
    input: 100,
    output: 30,
    cacheRead: 40,
    cacheWrite: 0,
    reasoning: 0,
    total: 130,
    usageFound: true,
  });

  assert.deepEqual(mergeUsage(null, a), a);
  assert.deepEqual(mergeUsage(a, null), a);
  assert.equal(mergeUsage(null, null), null);
});

test('mergeUsage prefers detailed fields over a total-only derived input', () => {
  const totalOnly = normalizeUsage({ usage: { total_tokens: 120 } });
  const detailed = normalizeUsage({
    prompt_tokens: 100,
    completion_tokens: 20,
  });

  const merged = mergeUsage(totalOnly, detailed);
  assert.equal(merged.input, 100);
  assert.equal(merged.output, 20);
  assert.equal(merged.total, 120);

  // Reverse order gives the same result.
  assert.deepEqual(mergeUsage(detailed, totalOnly), merged);

  // A metadata-only detailed usage (e.g. reasoning) must not drop the volume.
  const reasoningOnly = normalizeUsage({ usage: { reasoning_tokens: 5 } });
  const kept = mergeUsage(totalOnly, reasoningOnly);
  assert.equal(kept.input, 120);
  assert.equal(kept.output, 0);
  assert.equal(kept.total, 120);

  // Two total-only usages still merge with max and stay total-only.
  const bigger = mergeUsage(totalOnly, normalizeUsage({ usage: { total_tokens: 130 } }));
  assert.equal(bigger.input, 130);
  assert.equal(bigger.output, 0);
});

test('accumulator snapshots merge across calls and are not shared references', () => {
  const acc = createUsageAccumulator();

  acc.observe({ usage: { prompt_tokens: 10, completion_tokens: 2 } });
  const first = acc.snapshot();
  assert.equal(first.total, 12);

  acc.observe({ usage: { prompt_tokens: 10, completion_tokens: 9 } });
  const second = acc.snapshot();

  assert.equal(second.output, 9);
  assert.equal(second.total, 19);
  assert.equal(second.usageFound, true);
  assert.equal(first.output, 2); // earlier snapshot did not mutate
  assert.equal(first.total, 12);
});

test('cache ratios use total input for OpenAI and Anthropic', () => {
  const openai = normalizeUsage({
    prompt_tokens: 820,
    completion_tokens: 90,
    prompt_tokens_details: { cached_tokens: 700 },
  });
  assert.equal(openai.cacheRead / openai.input, 700 / 820);

  const anthropic = normalizeUsage({
    input_tokens: 10,
    cache_read_input_tokens: 90,
    output_tokens: 5,
  });
  assert.equal(anthropic.input, 100);
  assert.equal(anthropic.cacheRead / anthropic.input, 0.9);
});

test('providerFromHost maps friendly provider labels', () => {
  const cases = [
    ['api.openai.com', 'OpenAI'],
    ['API.OPENAI.COM:443', 'OpenAI'],
    ['www.openai.com', 'OpenAI'],
    ['https://api.openai.com:443/v1/chat/completions', 'OpenAI'],
    ['api.anthropic.com', 'Anthropic'],
    ['generativelanguage.googleapis.com', 'Google Gemini'],
    ['aiplatform.googleapis.com', 'Google Gemini'],
    ['us-central1-aiplatform.googleapis.com', 'Google Gemini'],
    ['europe-west4-aiplatform.googleapis.com', 'Google Gemini'],
    ['api.deepseek.com', 'DeepSeek'],
    ['openrouter.ai', 'OpenRouter'],
    ['api.groq.com', 'Groq'],
    ['api.mistral.ai', 'Mistral'],
    ['api.cohere.ai', 'Cohere'],
    ['api.cohere.com', 'Cohere'],
    ['api.x.ai', 'xAI'],
    ['localhost:11434', 'Ollama'],
    ['127.0.0.1:11434', 'Ollama'],
    ['LOCALHOST:11434', 'Ollama'],
    ['my-resource.openai.azure.com', 'Azure OpenAI'],
    ['azure-openai.openai.azure.com', 'Azure OpenAI'],
    ['api.together.xyz', 'Together'],
    ['api.fireworks.ai', 'Fireworks'],
    ['api.perplexity.ai', 'Perplexity'],
    ['api.siliconflow.cn', 'SiliconFlow'],
    ['api.moonshot.cn', 'Moonshot'],
    ['open.bigmodel.cn', 'Zhipu'],
    ['dashscope.aliyuncs.com', 'Alibaba Qwen'],
    ['ark.cn-beijing.volces.com', 'Volcano Engine'],
    ['unknown.example.com:8080', 'unknown.example.com'],
    ['example.com', 'example.com'],
  ];

  for (const [host, expected] of cases) {
    assert.equal(providerFromHost(host), expected, host);
  }
});

test('providerFromHost handles googleapis paths and local defaults', () => {
  assert.equal(
    providerFromHost(
      'regional-proxy.googleapis.com',
      '/v1/projects/demo/locations/us/publishers/google/models/gemini-2.5-pro:generateContent',
    ),
    'Google Gemini',
  );
  assert.equal(providerFromHost('localhost'), 'Local');
  assert.equal(providerFromHost('unknown.example.com', '/v1/chat'), 'unknown.example.com');
  assert.equal(providerFromHost(''), 'Unknown');
});
