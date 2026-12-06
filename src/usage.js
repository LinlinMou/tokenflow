// Token usage normalization for TokenFlow.
//
// Every provider is mapped onto one shape. The important invariant is that
// `input` is the TOTAL prompt input: cache reads and cache writes are already
// included. Providers differ in whether cache tokens are part of the prompt
// total (OpenAI/Gemini/DeepSeek) or are separate additive components
// (Anthropic/Bedrock), so the source field names decide how they are combined.
//
// Cache-token vocabulary rules (how `input` is assembled):
//
// 1. Subset style. `prompt_tokens`-family totals ALREADY contain cache reads
//    and writes, so a total from that family is taken as-is and cache fields
//    are display metadata only. Additive-vocabulary cache fields reported next
//    to such a total are treated as subsets too: adding them on top would
//    double-count input (the classic gateway format-conversion bug that keeps
//    the full prompt count and also reports cache_read_input_tokens).
// 2. Additive style. `input_tokens`-family bases (Anthropic, Bedrock) EXCLUDE
//    cache, so cache read/write components are added on top of the base.
// 3. A reported `total_tokens` is authoritative. When the additive reading
//    contradicts it but the subset reading matches it exactly, the cache
//    values were already included in the base and must not be added.
//
// `output` is display output including "thinking" tokens. Reasoning counts are
// also reported separately as metadata, never added on top of output again.

/** @typedef {{input:number, output:number, cacheRead:number, cacheWrite:number, reasoning:number, total:number, usageFound:boolean}} Usage */

const TOKEN_FIELDS = new Map(Object.entries({
  // OpenAI, DeepSeek, Groq, Mistral, Together, Fireworks, Perplexity, etc.
  prompt_tokens: 'promptTotal',
  promptTokens: 'promptTotal',
  prompt_token_count: 'promptTotal',
  prompt_tokens_total: 'promptTotal',
  input_tokens: 'inputTotal',
  inputTokens: 'inputTotal',
  input_token_count: 'inputTotal',
  inputTokensCount: 'inputTotal',
  completion_tokens: 'outputTotal',
  completionTokens: 'outputTotal',
  completion_token_count: 'outputTotal',
  output_tokens: 'outputTotal',
  outputTokens: 'outputTotal',
  output_token_count: 'outputTotal',
  total_tokens: 'total',
  totalTokens: 'total',
  total_token_count: 'total',

  // Gemini / Vertex AI metadata.
  promptTokenCount: 'geminiPrompt',
  toolUsePromptTokenCount: 'geminiToolUsePrompt',
  tool_use_prompt_token_count: 'geminiToolUsePrompt',
  candidatesTokenCount: 'geminiCandidates',
  cachedContentTokenCount: 'geminiCached',
  thoughtsTokenCount: 'geminiThoughts',
  totalTokenCount: 'geminiTotal',

  // Separate additive prompt components (Anthropic, Bedrock).
  cache_read_input_tokens: 'cacheReadAdditive',
  cacheReadInputTokens: 'cacheReadAdditive',
  cache_creation_input_tokens: 'cacheWriteAdditive',
  cacheWriteInputTokens: 'cacheWriteAdditive',
  // Bedrock invocation metrics / some gateways spell the same additive fields
  // with a `TokenCount` suffix; semantics are identical.
  inputTokenCount: 'inputTotal',
  outputTokenCount: 'outputTotal',
  cacheReadInputTokenCount: 'cacheReadAdditive',
  cacheWriteInputTokenCount: 'cacheWriteAdditive',

  // Subsets of the prompt total (OpenAI details, DeepSeek, Cohere, Mistral).
  cache_read_tokens: 'cacheReadSubset',
  cacheReadTokens: 'cacheReadSubset',
  cache_write_tokens: 'cacheWriteSubset',
  cacheWriteTokens: 'cacheWriteSubset',
  cached_tokens: 'cacheReadSubset',
  cachedTokens: 'cacheReadSubset',
  num_cached_tokens: 'cacheReadSubset',
  prompt_cache_hit_tokens: 'cacheReadSubset',
  prompt_cache_miss_tokens: 'cacheMiss',

  // Native / local runtimes.
  prompt_eval_count: 'ollamaPrompt',
  eval_count: 'ollamaEval',
  tokens_evaluated: 'llamaPrompt',
  tokens_predicted: 'llamaEval',
  prompt_n: 'vllmPrompt',
  predicted_n: 'vllmEval',

  // Reasoning is metadata; it is normally a subset of output already.
  reasoning_tokens: 'reasoning',
  reasoningTokens: 'reasoning',

  // Anthropic's newer detailed cache creation breakdown.
  ephemeral_5m_input_tokens: 'cacheWriteEphemeral5m',
  ephemeral_1h_input_tokens: 'cacheWriteEphemeral1h',
}));

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function tokenCount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function isPresent(value) {
  return value !== null && value !== undefined;
}

// Keys that commonly wrap a usage object. A node carrying one of these is
// worth normalizing even if the token fields live one level below it.
const USAGE_CONTAINER_KEYS = new Set([
  'usage',
  'usageMetadata',
  'usage_metadata',
  'token_usage',
  'tokenUsage',
  'usage_stats',
  'tokens',
  'billed_units',
  'inputTokensDetails',
  'outputTokensDetails',
  'cache_creation',
  'cacheDetails',
]);

function hasUsageSignal(node) {
  for (const key of Object.keys(node)) {
    if (TOKEN_FIELDS.has(key) || USAGE_CONTAINER_KEYS.has(key)) return true;
    if (/details$/i.test(key)) return true;
  }
  return false;
}

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: null };
  }
}

function hasDirectNumericTokenField(obj) {
  for (const [key, value] of Object.entries(obj)) {
    if (TOKEN_FIELDS.has(key) && typeof value === 'number' && Number.isFinite(value)) {
      return true;
    }
  }
  return false;
}



/**
 * Recursively collect known numeric token fields. Only exact, provider-known
 * names count, which keeps max_tokens, token_limit, ids and strings out.
 *
 * Cohere reports both `tokens` (real token counts) and `billed_units`; when a
 * node carries both, `billed_units` is skipped. The decision is made while
 * descending so the tree is walked exactly once — this runs for every JSON
 * fragment of every streamed response, so a second preparatory pass is wasted
 * work.
 */
function collectFields(root) {
  const fields = new Map();
  const seen = new WeakSet();
  let present = false;

  const record = (name, value) => {
    present = true;
    const previous = fields.get(name);
    if (previous === undefined || value > previous) fields.set(name, value);
  };

  const visit = (node, depth) => {
    if (depth > 8 || !isPlainObject(node) || seen.has(node)) return;
    seen.add(node);

    // Whether this node's billed_units block must be ignored.
    let skipBilledUnits = false;
    if (isPlainObject(node.billed_units) && isPlainObject(node.tokens)) {
      skipBilledUnits = hasDirectNumericTokenField(node.tokens);
    }

    for (const [key, raw] of Object.entries(node)) {
      if (isPlainObject(raw)) {
        if (skipBilledUnits && key === 'billed_units') continue;
        visit(raw, depth + 1);
        continue;
      }

      if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
      const canonical = TOKEN_FIELDS.get(key);
      if (!canonical) continue;

      record(canonical, tokenCount(raw));
    }
  };

  visit(root, 0);
  return { fields, present };
}

/** Build a fresh normalized usage object. */
function buildUsage({ input, output, cacheRead, cacheWrite, reasoning, usageFound, totalOnly }) {
  const normalizedInput = tokenCount(input);
  const normalizedOutput = tokenCount(output);
  const usage = {
    input: normalizedInput,
    output: normalizedOutput,
    cacheRead: tokenCount(cacheRead),
    cacheWrite: tokenCount(cacheWrite),
    reasoning: tokenCount(reasoning),
    total: normalizedInput + normalizedOutput,
    usageFound: Boolean(usageFound),
  };
  if (totalOnly) {
    // Marks a usage whose input was derived from a reported total (only
    // `total_tokens` was present). Non-enumerable so it never leaks into
    // JSON output or deepEqual contract tests, but mergeUsage can use it to
    // avoid letting a derived input inflate the merged total.
    Object.defineProperty(usage, '_totalOnly', {
      value: true,
      enumerable: false,
      configurable: true,
    });
  }
  return usage;
}

function emptyUsage() {
  return buildUsage({ usageFound: false });
}

function inferredUsageFound(usage) {
  if (typeof usage?.usageFound === 'boolean') return usage.usageFound;
  return ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']
    .some((key) => tokenCount(usage?.[key]) > 0);
}

function finalizeUsage(usage) {
  return buildUsage({
    input: usage?.input,
    output: usage?.output,
    cacheRead: usage?.cacheRead,
    cacheWrite: usage?.cacheWrite,
    reasoning: usage?.reasoning,
    usageFound: inferredUsageFound(usage),
    totalOnly: usage?._totalOnly === true,
  });
}

/**
 * Normalize a single usage-like object. Returns null when no recognized,
 * numeric token field exists. A reported zero still counts as usage.
 *
 * @param {unknown} usageObject
 * @returns {Usage|null}
 */
export function normalizeUsage(usageObject) {
  if (!isPlainObject(usageObject)) return null;

  let collected;
  try {
    collected = collectFields(usageObject);
  } catch {
    return null;
  }
  if (!collected.present) return null;

  const { fields } = collected;
  const get = (name) => (fields.has(name) ? fields.get(name) : null);

  const reportedTotal = get('total');

  // Gemini/Vertex use a different vocabulary and cumulative metadata.
  const geminiPrompt = get('geminiPrompt');
  const geminiToolUsePrompt = get('geminiToolUsePrompt');
  const geminiCandidates = get('geminiCandidates');
  const geminiCached = get('geminiCached');
  const geminiThoughts = get('geminiThoughts');
  const geminiTotal = get('geminiTotal');
  const isGemini =
    isPresent(geminiPrompt) ||
    isPresent(geminiToolUsePrompt) ||
    isPresent(geminiCandidates) ||
    isPresent(geminiCached) ||
    isPresent(geminiThoughts) ||
    isPresent(geminiTotal);

  const baseCandidates = [
    geminiPrompt,
    get('promptTotal'),
    get('inputTotal'),
    get('ollamaPrompt'),
    get('llamaPrompt'),
    get('vllmPrompt'),
  ];
  const hasBase = baseCandidates.some(isPresent);
  const baseInput = hasBase ? Math.max(...baseCandidates.filter(isPresent)) : 0;

  const outputCandidates = [
    get('outputTotal'),
    get('ollamaEval'),
    get('llamaEval'),
    get('vllmEval'),
  ];
  const hasOutput = outputCandidates.some(isPresent);
  const completionOutput = hasOutput ? Math.max(...outputCandidates.filter(isPresent)) : 0;

  // Additive cache components (Anthropic, Bedrock) vs. subsets of a prompt total.
  const additiveRead = get('cacheReadAdditive');
  const additiveWrite = get('cacheWriteAdditive');
  const subsetRead = get('cacheReadSubset');
  const subsetWrite = get('cacheWriteSubset');
  const ephemeral5m = get('cacheWriteEphemeral5m');
  const ephemeral1h = get('cacheWriteEphemeral1h');
  const cacheMiss = get('cacheMiss');

  const cacheRead = isPresent(additiveRead)
    ? additiveRead
    : isPresent(geminiCached)
      ? geminiCached
      : isPresent(subsetRead)
        ? subsetRead
        : 0;

  let cacheWrite;
  let additiveWriteTotal = 0;
  if (isPresent(additiveWrite)) {
    cacheWrite = additiveWrite;
    additiveWriteTotal = additiveWrite;
  } else if (isPresent(ephemeral5m) || isPresent(ephemeral1h)) {
    // Anthropic can split cache creation into 5m and 1h buckets; they are additive.
    cacheWrite = (ephemeral5m ?? 0) + (ephemeral1h ?? 0);
    additiveWriteTotal = cacheWrite;
  } else {
    cacheWrite = subsetWrite ?? 0;
  }

  let input;
  let output;
  let totalOnly = false;

  if (isGemini) {
    // Gemini's promptTokenCount excludes tool-use prompt tokens; both are
    // prompt input. cachedContentTokenCount remains a subset of promptTokenCount.
    const geminiPromptInput = (geminiPrompt ?? 0) + (geminiToolUsePrompt ?? 0);
    if (isPresent(geminiPrompt) || isPresent(geminiToolUsePrompt)) {
      input = geminiPromptInput;
    } else if (isPresent(geminiTotal)) {
      input = Math.max(0, geminiTotal - (geminiCandidates ?? 0) - (geminiThoughts ?? 0));
    } else {
      input = baseInput;
    }

    if (isPresent(geminiCandidates)) {
      // Gemini's totalTokenCount includes thoughts; output should too.
      output = geminiCandidates + (geminiThoughts ?? 0);
    } else if (isPresent(geminiTotal) && (isPresent(geminiPrompt) || isPresent(geminiToolUsePrompt))) {
      // Reported total is only a fallback when candidate counts are absent.
      // Subtract the full prompt input (including tool-use prompt tokens).
      output = Math.max(0, geminiTotal - input);
    } else if (isPresent(geminiThoughts)) {
      output = geminiThoughts;
    } else {
      output = completionOutput;
    }

    if (!isPresent(geminiPrompt) && !isPresent(geminiToolUsePrompt) && isPresent(geminiTotal)) {
      input = Math.max(0, geminiTotal - output);
    } else if (
      !isPresent(geminiPrompt) &&
      !isPresent(geminiToolUsePrompt) &&
      !isPresent(geminiTotal) &&
      input === 0 &&
      cacheRead > 0
    ) {
      // Only a cached subset was reported; it is still prompt input.
      input = cacheRead;
    }
  } else {
    // Assemble `input` per the cache-token vocabulary rules in the file header.
    output = completionOutput;

    const promptTotalPresent = isPresent(get('promptTotal'));
    const additiveSum = (additiveRead ?? 0) + additiveWriteTotal;
    let cacheAdditive = !promptTotalPresent;

    if (
      cacheAdditive &&
      additiveSum > 0 &&
      hasBase &&
      isPresent(reportedTotal) &&
      // The additive reading (base + cache + output) contradicts the reported
      // total, while the subset reading (base + output) matches it exactly:
      // the cache values were already counted inside the base.
      baseInput + output + additiveSum !== reportedTotal &&
      (hasOutput ? baseInput + output : baseInput) === reportedTotal
    ) {
      cacheAdditive = false;
    }

    input = baseInput + (cacheAdditive ? additiveSum : 0);

    if (!hasBase && !hasOutput && isPresent(reportedTotal)) {
      // A total-only usage object still carries meaningful input volume.
      input = reportedTotal;
      output = 0;
      totalOnly = true;
    } else {
      if (!hasBase && isPresent(reportedTotal)) {
        input = Math.max(0, reportedTotal - output);
      }
      if (!hasOutput && isPresent(reportedTotal)) {
        output = Math.max(0, reportedTotal - input);
      }
      if (!hasBase && input === 0 && (isPresent(additiveRead) || additiveWriteTotal > 0)) {
        input = (additiveRead ?? 0) + additiveWriteTotal;
      }
      if (!hasBase && input === 0 && (isPresent(subsetRead) || isPresent(cacheMiss) || isPresent(subsetWrite))) {
        input = (subsetRead ?? 0) + (cacheMiss ?? 0) + (subsetWrite ?? 0);
      }
    }
  }

  const reasoning = Math.max(get('reasoning') ?? 0, geminiThoughts ?? 0);

  return buildUsage({
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
    usageFound: true,
    totalOnly,
  });
}

/**
 * Recursively find usage-like objects and return the most useful one.
 * "Best" means the largest computed total, then the richest set of fields.
 *
 * @param {unknown} value
 * @returns {Usage|null}
 */
export function extractUsage(value) {
  if (value === null || typeof value !== 'object') return null;

  let best = null;
  let bestDepth = Infinity;
  const seen = new WeakSet();

  const better = (candidate, depth) => {
    if (!best) return true;
    if (candidate.total !== best.total) return candidate.total > best.total;
    if (candidate.usageFound !== best.usageFound) return candidate.usageFound;

    const richness = (u) => [u.input, u.output, u.cacheRead, u.cacheWrite, u.reasoning]
      .filter((n) => n > 0).length;
    const candidateRichness = richness(candidate);
    const bestRichness = richness(best);
    if (candidateRichness !== bestRichness) return candidateRichness > bestRichness;

    return depth < bestDepth;
  };

  const visit = (node, depth) => {
    if (depth > 12 || node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }

    const usage = hasUsageSignal(node) ? normalizeUsage(node) : null;
    if (usage && better(usage, depth)) {
      best = usage;
      bestDepth = depth;
    }

    for (const child of Object.values(node)) {
      if (child !== null && typeof child === 'object') visit(child, depth + 1);
    }
  };

  visit(value, 0);
  return best;
}

/**
 * Field-wise max merge for cumulative/partial streaming usage.
 * Nullish operands are handled gracefully.
 *
 * @param {Usage|null|undefined} a
 * @param {Usage|null|undefined} b
 * @returns {Usage|null}
 */
export function mergeUsage(a, b) {
  const hasA = isPlainObject(a);
  const hasB = isPlainObject(b);
  if (!hasA && !hasB) return null;
  if (!hasA) return finalizeUsage(b);
  if (!hasB) return finalizeUsage(a);

  const aTotalOnly = a._totalOnly === true;
  const bTotalOnly = b._totalOnly === true;

  // A usage derived from a bare `total_tokens` has no explicit input/output
  // split. When it meets a detailed usage, the detailed fields are
  // authoritative: max-merging the derived input would inflate the total.
  // If the "detailed" side carries only metadata (reasoning/cache) with zero
  // input/output, keep the total-only volume instead.
  let input;
  let output;
  if (aTotalOnly !== bTotalOnly) {
    const detailed = aTotalOnly ? b : a;
    if (tokenCount(detailed.input) > 0 || tokenCount(detailed.output) > 0) {
      input = tokenCount(detailed.input);
      output = tokenCount(detailed.output);
    } else {
      input = Math.max(tokenCount(a.input), tokenCount(b.input));
      output = Math.max(tokenCount(a.output), tokenCount(b.output));
    }
  } else {
    input = Math.max(tokenCount(a.input), tokenCount(b.input));
    output = Math.max(tokenCount(a.output), tokenCount(b.output));
  }

  return buildUsage({
    input,
    output,
    cacheRead: Math.max(tokenCount(a.cacheRead), tokenCount(b.cacheRead)),
    cacheWrite: Math.max(tokenCount(a.cacheWrite), tokenCount(b.cacheWrite)),
    reasoning: Math.max(tokenCount(a.reasoning), tokenCount(b.reasoning)),
    usageFound: inferredUsageFound(a) || inferredUsageFound(b),
    totalOnly: aTotalOnly && bTotalOnly,
  });
}

/**
 * Create a streaming-friendly accumulator. Repeated SSE usage blocks are
 * cumulative or partial, so fields are merged with max, never summed.
 */
export function createUsageAccumulator() {
  let current = null;

  const observe = (value) => {
    try {
      const usage = extractUsage(value);
      if (!usage) return;
      current = current ? mergeUsage(current, usage) : usage;
    } catch {
      // Malformed/weird payloads must never break proxy accounting.
    }
  };

  const observeParsed = (value) => {
    // A parsed JSON array usually means an array of streaming chunks; observe
    // each so split usage (input in one item, output in another) can merge.
    if (Array.isArray(value)) {
      for (const item of value) observe(item);
    } else {
      observe(value);
    }
  };

  const observeSSEText = (text) => {
    if (typeof text !== 'string') return;

    const cleaned = text.replace(/^\uFEFF/, '');
    if (!cleaned.trim()) return;

    // Fast path: the whole body is one JSON document (non-streaming response).
    const whole = parseJson(cleaned.trim());
    if (whole.ok) {
      observeParsed(whole.value);
      return;
    }

    const lines = cleaned.replace(/\r\n?/g, '\n').split('\n');
    let dataLines = [];

    const flushDataLines = () => {
      if (!dataLines.length) return;

      const joined = parseJson(dataLines.join('\n').trim());
      if (joined.ok) {
        observeParsed(joined.value);
      } else {
        // Malformed or separator-less SSE: salvage any complete line.
        for (const line of dataLines) {
          const single = parseJson(line.trim());
          if (single.ok) observeParsed(single.value);
        }
      }
      dataLines = [];
    };

    for (const rawLine of lines) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

      if (!line.trim()) {
        flushDataLines();
        continue;
      }
      if (line.startsWith(':')) continue; // SSE comment / heartbeat

      const dataMatch = /^data\s*:\s?(.*)$/i.exec(line);
      if (dataMatch) {
        const payload = dataMatch[1];
        const trimmed = payload.trim();
        if (!trimmed) continue;
        if (/^\[DONE\]$/i.test(trimmed)) continue;
        dataLines.push(payload);
        continue;
      }

      if (/^(event|id|retry)\s*:/i.test(line)) continue;

      if (dataLines.length) {
        // A continuation line without its own data: prefix.
        dataLines.push(line);
      } else {
        const trimmed = line.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          const single = parseJson(trimmed);
          if (single.ok) observeParsed(single.value);
        }
      }
    }

    flushDataLines();
  };

  return {
    observe,
    observeSSEText,
    snapshot() {
      return current ? finalizeUsage(current) : emptyUsage();
    },
    get hasUsage() {
      return Boolean(current && current.usageFound);
    },
  };
}

function splitHostPort(value) {
  let host = String(value ?? '').trim().toLowerCase();
  if (!host) return { host: '', port: null };

  // Be forgiving if a caller passed a full URL despite the hostname API.
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  const at = host.lastIndexOf('@');
  if (at !== -1) host = host.slice(at + 1);
  host = host.split('/')[0].split('?')[0].split('#')[0];

  let port = null;

  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end !== -1) {
      const remainder = host.slice(end + 1);
      const match = /^:(\d+)$/.exec(remainder);
      if (match) port = Number(match[1]);
      host = host.slice(1, end);
    }
  } else {
    const firstColon = host.indexOf(':');
    const lastColon = host.lastIndexOf(':');
    if (firstColon !== -1 && firstColon === lastColon) {
      const maybePort = host.slice(lastColon + 1);
      if (/^\d+$/.test(maybePort)) {
        port = Number(maybePort);
        host = host.slice(0, lastColon);
      }
    }
  }

  return { host: host.replace(/\.+$/, ''), port };
}

function hostMatches(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Friendly provider label for the dashboard.
 *
 * @param {string} hostname
 * @param {string} [pathname]
 * @returns {string}
 */
export function providerFromHost(hostname, pathname = '') {
  const { host, port } = splitHostPort(hostname);
  if (!host) return 'Unknown';

  const path = String(pathname ?? '').toLowerCase();
  const core = host.replace(/^(?:(?:api|www)\.)+/, '');

  // Local runtimes: Ollama's default port is the strongest signal.
  if (port === 11434 || host === 'ollama' || core === 'ollama') return 'Ollama';

  const local =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === 'host.docker.internal';
  if (local) return 'Local';

  // Azure must be checked before generic OpenAI matching.
  if (
    hostMatches(host, 'openai.azure.com') ||
    hostMatches(host, 'cognitiveservices.azure.com') ||
    hostMatches(host, 'services.ai.azure.com')
  ) {
    return 'Azure OpenAI';
  }

  // Google Gemini / Vertex endpoints live on many googleapis host variants.
  if (
    hostMatches(core, 'generativelanguage.googleapis.com') ||
    hostMatches(core, 'gemini.googleapis.com') ||
    hostMatches(core, 'aiplatform.googleapis.com') ||
    core.endsWith('-aiplatform.googleapis.com') ||
    hostMatches(core, 'vertexai.googleapis.com') ||
    hostMatches(core, 'ml.googleapis.com') ||
    core.endsWith('-ml.googleapis.com')
  ) {
    return 'Google Gemini';
  }
  if (
    (hostMatches(core, 'googleapis.com')) &&
    (/\/v1(?:beta)?\/projects\//.test(path) || /generatecontent/.test(path))
  ) {
    return 'Google Gemini';
  }

  const providers = [
    [['openai.com'], 'OpenAI'],
    [['anthropic.com'], 'Anthropic'],
    [['deepseek.com'], 'DeepSeek'],
    [['openrouter.ai'], 'OpenRouter'],
    [['groq.com'], 'Groq'],
    [['mistral.ai'], 'Mistral'],
    [['cohere.ai', 'cohere.com'], 'Cohere'],
    [['x.ai'], 'xAI'],
    [['together.ai', 'together.xyz'], 'Together'],
    [['fireworks.ai'], 'Fireworks'],
    [['perplexity.ai'], 'Perplexity'],
    [['siliconflow.cn', 'siliconflow.com'], 'SiliconFlow'],
    [['moonshot.cn', 'moonshot.ai', 'kimi.com', 'kimi.ai'], 'Moonshot'],
    [['zhipuai.cn', 'bigmodel.cn'], 'Zhipu'],
    [['aliyuncs.com', 'qwen.ai', 'alibabacloud.com'], 'Alibaba Qwen'],
    [['volces.com', 'volcengine.com'], 'Volcano Engine'],
  ];

  for (const [domains, label] of providers) {
    if (domains.some((domain) => hostMatches(core, domain))) return label;
  }

  // Unknown provider: show the cleaned hostname (without the port).
  return host;
}
