/* TokenFlow 聊天页 — DeepSeek 式对话界面的本机复刻。
 *
 * 约束与口径：
 * - 纯客户端：设置与聊天记录存 localStorage，模型调用由浏览器直接请求用户
 *   填写的 BaseURL，不经过 TokenFlow 服务端、也不计入用量面板。即使 8787 /
 *   8788 服务不可用，已打开的页面仍可继续对话。
 * - 唯一离开本机的是用户显式上传的云端副本（/api/chat/sync，TTL 10 分钟 –
 *   7 天，到期即删）；服务端不可用时该功能报错，不影响聊天本身。
 * - 直连取决于上游是否允许浏览器跨域（CORS）；Anthropic 已带浏览器直连头。
 * - 无框架、无依赖、无内联事件；协议差异全部收敛在 PROTOCOLS 里。
 * - 主题与主站共用 tokenflow-theme 键，跨标签页实时同步。
 * - 界面文案与交互对齐 chat.deepseek.com（经其前端 bundle 一手核对）。
 */

(() => {
  'use strict';

  /* ---------------- 小工具 ---------------- */

  const $ = (id) => document.getElementById(id);

  function el(tag, className, textContent) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (textContent !== undefined) node.textContent = textContent;
    return node;
  }

  function clampNumber(value, min, max, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.round(number)));
  }

  function joinBase(base) {
    return String(base || '').trim().replace(/\/+$/, '') + '/';
  }

  /** OpenAI 兼容端点常带 /v1 前缀，容忍两种写法。 */
  function openaiBase(base) {
    return joinBase(base).replace(/\/v1\/$/, '/');
  }

  function formatTime(ts) {
    const date = new Date(ts);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const sameDay = date.toDateString() === now.toDateString();
    const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    return sameDay ? hm : `${date.getMonth() + 1}/${date.getDate()} ${hm}`;
  }

  function formatExpiry(ts) {
    const date = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
      `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  /* ---------------- 轻量 toast ---------------- */

  let toastTimer = null;
  function toast(message) {
    let node = $('chat-toast');
    if (!node) {
      node = el('div', 'chat-toast');
      node.id = 'chat-toast';
      document.body.appendChild(node);
    }
    node.textContent = message;
    node.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove('is-visible'), 1800);
  }

  /** 尊重系统"减少动态效果"设置：滚动与动效统一走这里。 */
  function prefersReducedMotion() {
    return Boolean(window.matchMedia
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  /* ---------------- 线性图标（stroke 风格，随 currentColor） ---------------- */

  const ICONS = {
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    pencil: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>',
    regen: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/></svg>',
    more: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 6l5 5 5-5"/><path d="M7 13l5 5 5-5"/></svg>',
    thumbUp: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3"/></svg>',
    thumbDown: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 15v4a3 3 0 0 0 3 3l4-9V2H5.72a2 2 0 0 0-2 1.7l-1.38 9a2 2 0 0 0 2 2.3zm7-13h2.67A2.31 2.31 0 0 1 22 4v7a2.31 2.31 0 0 1-2.33 2H17"/></svg>',
    x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  };

  /* ---------------- 模型能力标注 ---------------- */

  const MODEL_CATALOG = [
    [/^gpt-4o$|^gpt-4o-|^chatgpt-4o/, { ctx: '128K', vision: true, audio: true }],
    [/^gpt-4\.1$|^gpt-4\.1-/, { ctx: '1M', vision: true }],
    [/^o[134](-|$)/, { ctx: '200K', vision: true }],
    [/^gpt-4(-|$)/, { ctx: '8K–32K', vision: true }],
    [/^gpt-3\.5/, { ctx: '16K' }],
    [/^deepseek-chat/, { ctx: '128K' }],
    [/^deepseek-reasoner/, { ctx: '128K' }],
    [/^claude-/, { ctx: '200K', vision: true }],
    [/^gemini-2/, { ctx: '1M', vision: true, audio: true }],
    [/^glm-4\.[56]/, { ctx: '128K', vision: true }],
    [/^qwen-vl|^qwen2-vl|^qwen2\.5-vl/, { ctx: '128K', vision: true }],
    [/^qwen-max/, { ctx: '32K', vision: true }],
    [/^qwen-plus/, { ctx: '128K', vision: true }],
    [/^kimi-k2|^moonshot/, { ctx: '256K' }],
    [/^llama-?3/, { ctx: '128K' }],
    [/^mistral-large|^mistral-medium/, { ctx: '128K' }],
    [/^command-r/, { ctx: '128K' }],
    [/^doubao-|^ep-/, { ctx: '—' }],
  ];

  function annotateModel(modelId, apiInfo = {}) {
    let known = { ctx: null, vision: false, audio: false };
    for (const [pattern, info] of MODEL_CATALOG) {
      if (pattern.test(modelId)) { known = info; break; }
    }
    // 拉取模型列表时缓存的能力优先（如 OpenRouter 的 context_length / modalities）。
    const cached = state.modelInfo[modelId] || {};
    const merged = { ...known, ...Object.fromEntries(Object.entries(cached).filter(([, v]) => v !== undefined && v !== null && v !== '')) , ...Object.fromEntries(Object.entries(apiInfo).filter(([, v]) => v !== undefined && v !== null && v !== '')) };
    const vision = merged.vision
      || /vision|vl-|-vl$|-vlv|4o|omni|multimodal/i.test(modelId)
      || Boolean(apiInfo.vision);
    const audio = merged.audio
      || /audio|omni|tts|speech/i.test(modelId)
      || Boolean(apiInfo.audio);
    // 上下文未知就留空：不再显示"未知"。
    const ctx = apiInfo.ctx || cached.ctx || known.ctx || null;
    return { ctx, vision, audio };
  }

  function capabilityText(annotated) {
    const parts = [];
    if (annotated.ctx) parts.push(`上下文 ${annotated.ctx}`);
    if (annotated.vision) parts.push('识图');
    if (annotated.audio) parts.push('音频');
    return parts.join(' · ');
  }

  /** 从 /models 返回的原始条目里尽量提取上下文与多模态能力（各家字段不一）。 */
  function modelInfoFromEntry(entry) {
    if (!entry || typeof entry !== 'object') return {};
    const info = {};
    const ctx = entry.context_length ?? entry.max_context_length
      ?? entry.top_provider?.context_length ?? entry.max_tokens ?? entry.max_model_len;
    if (Number.isFinite(Number(ctx)) && Number(ctx) > 0) {
      info.ctx = `${Math.round(Number(ctx) / 1000)}K`;
    }
    const modalities = []
      .concat(entry.architecture?.input_modalities || [])
      .concat(entry.architecture?.output_modalities || [])
      .concat(entry.input_modalities || [])
      .concat(entry.output_modalities || []);
    const modalityText = String(entry.architecture?.modality || entry.modality || '');
    const vision = (entry.architecture?.input_modalities || entry.input_modalities)?.includes?.('image')
      || entry.capabilities?.vision === true
      || /image|vision/.test(modalityText)
      || modalities.includes('image');
    const audio = (entry.architecture?.input_modalities || entry.input_modalities)?.includes?.('audio')
      || /audio/.test(modalityText)
      || modalities.includes('audio');
    if (vision) info.vision = true;
    if (audio) info.audio = true;
    return info;
  }

  /* ---------------- 协议适配 ---------------- */

  /** 生效中的 System Prompt（角色卡启用时即角色卡内容）。 */
  function systemPromptText() {
    return String(state.system?.prompt || '').trim();
  }

  /** dataURL → { mimeType, base64 }；非 dataURL 返回 null。 */
  function splitDataUrl(url) {
    const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(url || ''));
    if (!m) return null;
    return { mimeType: m[1] || 'image/png', base64: m[3] || '' };
  }

  const PROTOCOLS = {
    openai: {
      label: 'OpenAI 兼容',
      modelsUrl: (s) => openaiBase(s.baseUrl) + 'v1/models',
      chatUrl: (s) => openaiBase(s.baseUrl) + 'v1/chat/completions',
      headers: (s) => ({ authorization: `Bearer ${s.key}` }),
      body: (s, messages) => ({
        model: s.model,
        messages: withSystemMessage(messages),
        stream: true,
        stream_options: { include_usage: true },
      }),
      parseModels: (payload) => (payload.data || []).map((m) => m.id).filter(Boolean),
      extractDelta: (payload) => payload.choices?.[0]?.delta?.content ?? '',
      extractReasoning: (payload) => {
        const delta = payload.choices?.[0]?.delta || {};
        return delta.reasoning_content ?? delta.reasoning ?? '';
      },
      isDone: (payload) => payload === '[DONE]',
    },
    anthropic: {
      label: 'Anthropic',
      modelsUrl: (s) => joinBase(s.baseUrl) + 'v1/models',
      chatUrl: (s) => joinBase(s.baseUrl) + 'v1/messages',
      // Anthropic only enables its CORS response when this explicit browser
      // opt-in header is present; nothing is proxied by TokenFlow.
      headers: (s) => ({
        'x-api-key': s.key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      }),
      body: (s, messages) => {
        const sp = systemPromptText();
        return {
          model: s.model,
          max_tokens: 8192,
          ...(sp ? { system: sp } : {}),
          messages: messages.map(anthropicMessage),
          stream: true,
        };
      },
      parseModels: (payload) => (payload.data || []).map((m) => m.id || m.display_name).filter(Boolean),
      extractDelta: (payload) => {
        if (payload.type === 'content_block_delta' && payload.delta?.type === 'text_delta') {
          return payload.delta.text ?? '';
        }
        return '';
      },
      extractReasoning: (payload) => {
        if (payload.type === 'content_block_delta' && payload.delta?.type === 'thinking_delta') {
          return payload.delta.thinking ?? '';
        }
        return '';
      },
      isDone: (payload) => payload.type === 'message_stop',
    },
    gemini: {
      label: 'Google Gemini',
      modelsUrl: (s) => joinBase(s.baseUrl) + 'v1beta/models',
      chatUrl: (s) => joinBase(s.baseUrl)
        + `v1beta/models/${encodeURIComponent(s.model)}:streamGenerateContent?alt=sse`,
      headers: (s) => ({ 'x-goog-api-key': s.key }),
      body: (s, messages) => {
        const sp = systemPromptText();
        return {
          ...(sp ? { systemInstruction: { parts: [{ text: sp }] } } : {}),
          contents: messages.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: geminiParts(m),
          })),
        };
      },
      parseModels: (payload) => (payload.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter(Boolean),
      extractDelta: (payload) => {
        const parts = payload.candidates?.[0]?.content?.parts || [];
        return parts.filter((p) => p.thought !== true).map((p) => p.text || '').join('');
      },
      extractReasoning: (payload) => {
        const parts = payload.candidates?.[0]?.content?.parts || [];
        return parts.filter((p) => p.thought === true).map((p) => p.text || '').join('');
      },
      isDone: () => false,
      modelInfoFromList: (m) => ({
        ctx: m.inputTokenLimit ? `${Math.round(m.inputTokenLimit / 1000)}K` : null,
      }),
    },
  };

  /** System prompt 按各协议注入：OpenAI 走 messages[0]，其余在 body 顶层字段。 */
  function withSystemMessage(messages) {
    const sp = systemPromptText();
    return sp ? [{ role: 'system', content: sp }, ...messages] : messages;
  }

  /** OpenAI 视觉格式：文本 + image_url（dataURL 直接可用）。 */
  function openaiContent(m) {
    if (!m.images?.length) return m.content;
    return [
      { type: 'text', text: m.content || '' },
      ...m.images.map((url) => ({ type: 'image_url', image_url: { url } })),
    ];
  }

  /** Anthropic 视觉格式：base64 source 块。 */
  function anthropicMessage(m) {
    const images = (m.images || []).map(splitDataUrl).filter(Boolean)
      .map(({ mimeType, base64 }) => ({ type: 'image', source: { type: 'base64', media_type: mimeType, data: base64 } }));
    return {
      role: m.role,
      content: images.length
        ? [{ type: 'text', text: m.content || '' }, ...images]
        : (m.content || ''),
    };
  }

  /** Gemini 视觉格式：inline_data 块。 */
  function geminiParts(m) {
    const parts = [];
    if (m.content) parts.push({ text: m.content });
    for (const url of m.images || []) {
      const parsed = splitDataUrl(url);
      if (parsed) parts.push({ inline_data: { mime_type: parsed.mimeType, data: parsed.base64 } });
    }
    return parts.length ? parts : [{ text: '' }];
  }

  /* ---------------- 流式 usage 提取 ---------------- */
  /* 口径与用量面板一致：input 是含缓存的总输入；字段逐块合并取最大值。 */

  function extractStreamUsage(protocol, payload, acc) {
    const merge = (part) => {
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
        const value = Number(part[key]);
        if (Number.isFinite(value) && value > (acc[key] || 0)) acc[key] = value;
      }
    };
    if (protocol === 'openai') {
      const u = payload.usage;
      if (u) {
        merge({
          input: u.prompt_tokens,
          output: u.completion_tokens,
          cacheRead: u.prompt_tokens_details?.cached_tokens,
        });
      }
      return;
    }
    if (protocol === 'anthropic') {
      const u = payload.usage;
      if (!u || (payload.type !== 'message_start' && payload.type !== 'message_delta')) return;
      merge({
        input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
        output: u.output_tokens,
        cacheRead: u.cache_read_input_tokens,
        cacheWrite: u.cache_creation_input_tokens,
      });
      return;
    }
    if (protocol === 'gemini') {
      const u = payload.usageMetadata;
      if (u) {
        merge({
          input: u.promptTokenCount,
          output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0),
        });
      }
    }
  }

  function finalizeUsageAcc(acc) {
    const usage = {
      input: acc.input || 0,
      output: acc.output || 0,
      cacheRead: acc.cacheRead || 0,
      cacheWrite: acc.cacheWrite || 0,
    };
    usage.total = usage.input + usage.output;
    return usage.input > 0 || usage.output > 0 ? usage : null;
  }

  const fmtInt = (n) => Number(n || 0).toLocaleString('en-US');

  function usageChipText(usage) {
    return `${fmtInt(usage.total)} tok（入 ${fmtInt(usage.input)} · 出 ${fmtInt(usage.output)}）`;
  }

  /* ---------------- Markdown 渲染（零依赖、先转义再变换） ---------------- */

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (ch) => ({
      '&': '&', '<': '<', '>': '>', '"': '"', "'": '&#39;',
    }[ch] || ch));
  }

  function inlineMarkdown(escaped) {
    return escaped
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
        '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  }

  function buildCodeBlock(lang, value) {
    const wrap = el('div', 'md-code');
    const head = el('div', 'md-code-head');
    head.appendChild(el('span', 'md-code-lang', lang || '代码'));
    const copyBtn = el('button', 'md-code-copy', '复制');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(value);
        copyBtn.textContent = '复制成功';
        toast('复制成功');
      } catch {
        copyBtn.textContent = '复制失败';
      }
      setTimeout(() => { copyBtn.textContent = '复制'; }, 1500);
    });
    head.appendChild(copyBtn);
    wrap.appendChild(head);
    const pre = el('pre', 'md-code-pre');
    pre.appendChild(el('code', '', value));
    wrap.appendChild(pre);
    return wrap;
  }

  /* —— 迷你 LaTeX：覆盖 LLM 输出最常见的子集（分数/上下标/根号/希腊字母/
       常用符号/矩阵与方程组），未知命令优雅降级为正体文本 —— */

  const TEX_GREEK = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
    zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ',
    mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ',
    phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
    Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  };

  const TEX_SYMBOLS = {
    times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', ast: '∗', star: '⋆', circ: '∘',
    bullet: '•', oplus: '⊕', ominus: '⊖', otimes: '⊗', oslash: '⊘',
    leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈',
    equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝', ll: '≪', gg: '≫',
    infty: '∞', partial: '∂', nabla: '∇', angle: '∠', degree: '°', prime: '′',
    in: '∈', notin: '∉', ni: '∋', subset: '⊂', supset: '⊃', subseteq: '⊆', supseteq: '⊇',
    cup: '∪', cap: '∩', emptyset: '∅', varnothing: '⌀',
    forall: '∀', exists: '∃', nexists: '∄', neg: '¬', land: '∧', lor: '∨',
    therefore: '∴', because: '∵', perp: '⊥', parallel: '∥',
    to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐',
    leftrightarrow: '↔', Leftrightarrow: '⇔', mapsto: '↦', uparrow: '↑', downarrow: '↓',
    sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
    aleph: 'ℵ', hbar: 'ℏ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', wp: '℘',
    cdots: '⋯', ldots: '…', dots: '…', vdots: '⋮', ddots: '⋱',
    langle: '〈', rangle: '〉', lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋',
    lbrace: '{', rbrace: '}',
  };

  const TEX_FUNCTIONS = new Set([
    'lim', 'log', 'ln', 'lg', 'sin', 'cos', 'tan', 'cot', 'sec', 'csc',
    'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh', 'exp', 'max', 'min',
    'sup', 'inf', 'det', 'dim', 'deg', 'mod', 'gcd', 'lcm', 'arg', 'Pr', 'erf',
  ]);

  function wrapDoubleStruck(html) {
    return html.replace(/[A-Za-z0-9]/g, (ch) => {
      const code = ch.charCodeAt(0);
      if (code >= 48 && code <= 57) return String.fromCodePoint(0x1D7D8 + code - 48);
      if (code >= 65 && code <= 90) {
        const special = { 67: 0x2102, 72: 0x210D, 78: 0x2115, 80: 0x2119, 81: 0x211A, 82: 0x211D, 90: 0x2124 }[code];
        return String.fromCodePoint(special || 0x1D538 + code - 65);
      }
      const special = { 101: 0x2147, 103: 0x2149, 111: 0x2134 }[code];
      return String.fromCodePoint(special || 0x1D552 + code - 97);
    });
  }

  function renderTex(src) {
    const input = String(src || '');
    let pos = 0;

    function escapeRun(run) {
      return escapeHtml(run).replace(/[A-Za-z]+/g, (w) => `<i>${w}</i>`);
    }

    function parseArg() {
      while (input[pos] === ' ') pos += 1;
      const ch = input[pos];
      if (ch === '{') { pos += 1; return parseUntil('}'); }
      if (ch === '\\') { pos += 1; return parseCommand(); }
      if (ch === undefined) return '';
      pos += 1;
      return escapeRun(ch);
    }

    function parseUntil(endChar) {
      let out = '';
      while (pos < input.length) {
        const ch = input[pos];
        if (endChar && ch === endChar) { pos += 1; return out; }
        if (ch === '{') { pos += 1; out += parseUntil('}'); continue; }
        if (ch === '}') { pos += 1; out += '}'; continue; }
        if (ch === '^' || ch === '_') {
          pos += 1;
          const arg = parseArg();
          out += ch === '^' ? `<sup>${arg}</sup>` : `<sub>${arg}</sub>`;
          continue;
        }
        if (ch === '\\') { pos += 1; out += parseCommand(); continue; }
        if (ch === '&' || ch === '$') { pos += 1; continue; }
        let run = '';
        while (pos < input.length && !'{}^_\\&$'.includes(input[pos])) {
          run += input[pos];
          pos += 1;
        }
        out += escapeRun(run);
      }
      return out;
    }

    function parseCommand() {
      const word = /^[a-zA-Z]+/.exec(input.slice(pos));
      if (word) {
        pos += word[0].length;
        return commandHtml(word[0]);
      }
      const ch = input[pos];
      if (ch === undefined) return '';
      pos += 1;
      if (ch === '\\') return '<br>';
      if (ch === ',') return '\u2009';
      if (ch === ';' || ch === ':') return '\u2005';
      if (ch === '!') return '';
      if (ch === ' ') return ' ';
      return escapeHtml(ch);
    }

    function commandHtml(name) {
      if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
        const num = parseArg();
        const den = parseArg();
        return `<span class="mm-frac"><span class="mm-num">${num}</span><span class="mm-den">${den}</span></span>`;
      }
      if (name === 'sqrt') {
        let idx = '';
        if (input[pos] === '[') { pos += 1; idx = parseUntil(']'); }
        const inner = parseArg();
        return `<span class="mm-sqrt">${idx ? `<sup class="mm-sqrt-idx">${idx}</sup>` : ''}<span class="mm-rad">√</span><span class="mm-inner">${inner}</span></span>`;
      }
      if (name === 'text' || name === 'mathrm' || name === 'operatorname' || name === 'mbox' || name === 'textrm') {
        return `<span class="mm-up">${parseArg()}</span>`;
      }
      if (name === 'mathbf' || name === 'bm' || name === 'boldsymbol') return `<b>${parseArg()}</b>`;
      if (name === 'mathbb') return wrapDoubleStruck(parseArg());
      if (name === 'mathit') return `<i>${parseArg()}</i>`;
      if (name === 'vec') return `${parseArg()}\u20D7`;
      if (name === 'hat') return `${parseArg()}\u0302`;
      if (name === 'tilde') return `${parseArg()}\u0303`;
      if (name === 'dot') return `${parseArg()}\u0307`;
      if (name === 'ddot') return `${parseArg()}\u0308`;
      if (name === 'bar' || name === 'overline') return `<span class="mm-overline">${parseArg()}</span>`;
      if (name === 'underline') return `<span class="mm-underline">${parseArg()}</span>`;
      if (name === 'left' || name === 'right') {
        while (input[pos] === ' ') pos += 1;
        let ch = input[pos];
        if (ch === undefined) return '';
        pos += 1;
        if (ch === '\\') { ch = input[pos]; if (ch === undefined) return ''; pos += 1; }
        return ch === '.' || ch === ',' ? '' : escapeHtml(ch);
      }
      if (name === 'begin') return parseBegin();
      if (name === 'end') { parseArg(); return ''; }
      if (name === 'quad') return '\u2003';
      if (name === 'qquad') return '\u2003\u2003';
      if (['limits', 'nolimits', 'displaystyle', 'textstyle', 'scriptstyle', 'leftline', 'centerline'].includes(name)) return '';
      if (TEX_FUNCTIONS.has(name)) return `<span class="mm-up">${name}</span>`;
      if (TEX_GREEK[name]) return `<i>${TEX_GREEK[name]}</i>`;
      if (TEX_SYMBOLS[name]) return `<span class="mm-op">${TEX_SYMBOLS[name]}</span>`;
      return `<span class="mm-up">${escapeHtml(name)}</span>`;
    }

    function parseBegin() {
      while (input[pos] === ' ') pos += 1;
      if (input[pos] !== '{') return '';
      pos += 1;
      let envName = '';
      while (pos < input.length && input[pos] !== '}') { envName += input[pos]; pos += 1; }
      pos += 1;
      const endTag = `\\end{${envName}}`;
      const endIdx = input.indexOf(endTag, pos);
      let body = endIdx === -1 ? input.slice(pos) : input.slice(pos, endIdx);
      pos = endIdx === -1 ? input.length : endIdx + endTag.length;
      if (envName === 'array') body = body.replace(/^\s*\{[^}]*\}/, '');
      const kind = envName.replace(/\*$/, '');
      const cells = body.split(/\\\\/)
        .map((row) => row.replace(/^\[[^\]]*\]/, ''))
        .filter((row) => row.trim().length)
        .map((row) => row.split('&').map((cell) => renderTex(cell)));
      return matrixHtml(cells, kind);
    }

    return parseUntil('');
  }

  function matrixHtml(cells, kind) {
    const rows = cells.map((row) => `<span class="mm-row">${row.map((cell) => `<span class="mm-cell">${cell}</span>`).join('')}</span>`).join('');
    const body = `<span class="mm-matrix">${rows}</span>`;
    const pairs = { pmatrix: '()', bmatrix: '[]', Bmatrix: '{}', vmatrix: '||', Vmatrix: '‖‖' };
    if (pairs[kind]) {
      const open = pairs[kind][0];
      const close = pairs[kind].length > 1 ? pairs[kind][1] : pairs[kind][0];
      return `<span class="mm-delims"><span class="mm-delim">${escapeHtml(open)}</span>${body}<span class="mm-delim">${escapeHtml(close)}</span></span>`;
    }
    if (kind === 'cases') {
      return `<span class="mm-delims"><span class="mm-delim">{</span>${body}</span>`;
    }
    return body;
  }

  function buildMathNode(tex, display) {
    const node = el(display ? 'div' : 'span', display ? 'md-math' : 'md-math-inline');
    if (display) node.setAttribute('role', 'math');
    node.innerHTML = renderTex(tex) || escapeHtml(tex);
    return node;
  }

  // 老引擎不支持 lookbehind 时优雅退化：行内公式不渲染，块级不受影响。
  const INLINE_MATH_RE = (() => {
    try {
      return new RegExp('(?<!\\\\)\\$(?!\\s)([^\\n$]{1,400}?)(?<!\\s)\\$(?!\\d)', 'g');
    } catch {
      return null;
    }
  })();

  /** 行内渲染：先保护代码段与行内公式，再转义做 Markdown 变换，最后还原。 */
  function renderInline(raw) {
    const store = [];
    const keep = (html) => `\u0001${store.push(html) - 1}\u0001`;
    let s = String(raw || '').replace(/`([^`\n]+)`/g, (m, code) => keep(`<code>${escapeHtml(code)}</code>`));
    if (INLINE_MATH_RE) {
      s = s.replace(INLINE_MATH_RE, (m, tex) => keep(`<span class="md-math-inline">${renderTex(tex)}</span>`));
    }
    s = escapeHtml(s)
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
        '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return s.replace(/\u0001(\d+)\u0001/g, (m, idx) => store[Number(idx)]);
  }

  function splitDisplayMath(text) {
    const parts = [];
    const re = /\$\$([\s\S]+?)\$\$/g;
    let lastIdx = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > lastIdx) parts.push({ type: 'text', value: text.slice(lastIdx, m.index) });
      if (m[1].trim()) parts.push({ type: 'math', value: m[1] });
      lastIdx = re.lastIndex;
    }
    if (lastIdx < text.length) parts.push({ type: 'text', value: text.slice(lastIdx) });
    return parts.length ? parts : [{ type: 'text', value: text }];
  }

  /* —— GFM 表格 —— */

  function isTableSeparator(line) {
    if (!line.includes('|') || !line.includes('-')) return false;
    const cells = line.split('|').map((c) => c.trim()).filter((c) => c.length);
    return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
  }

  function parseTableAligns(line) {
    return line.split('|').map((c) => {
      const cell = c.trim();
      const left = cell.startsWith(':');
      const right = cell.endsWith(':');
      return left && right ? 'center' : right ? 'right' : left ? 'left' : '';
    });
  }

  function parseTableRow(line) {
    const cells = [];
    let cur = '';
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '\\' && line[i + 1] === '|') { cur += '|'; i += 1; continue; }
      if (ch === '|') { cells.push(cur); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur);
    while (cells.length && !cells[0].trim()) cells.shift();
    while (cells.length && !cells[cells.length - 1].trim()) cells.pop();
    return cells.map((c) => c.trim());
  }

  function buildTable(lines) {
    const head = parseTableRow(lines[0]);
    const aligns = parseTableAligns(lines[1]);
    const wrap = el('div', 'md-table-wrap');
    const table = el('table', 'md-table');
    const thead = el('thead');
    const trh = el('tr');
    head.forEach((cellText, i) => {
      const th = el('th');
      th.innerHTML = renderInline(cellText);
      if (aligns[i]) th.style.textAlign = aligns[i];
      trh.appendChild(th);
    });
    thead.appendChild(trh);
    table.appendChild(thead);
    const tbody = el('tbody');
    for (const row of lines.slice(2).filter((l) => l.includes('|'))) {
      const cells = parseTableRow(row);
      const tr = el('tr');
      for (let i = 0; i < head.length; i += 1) {
        const td = el('td');
        td.innerHTML = renderInline(cells[i] || '');
        if (aligns[i]) td.style.textAlign = aligns[i];
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  function renderMarkdown(target, text) {
    target.textContent = '';
    const source = String(text || '');
    const segments = [];
    const fence = /```([A-Za-z0-9_+-]*)\n?([\s\S]*?)(?:```|$)/g;
    let last = 0;
    let match;
    while ((match = fence.exec(source))) {
      if (match.index > last) segments.push({ type: 'text', value: source.slice(last, match.index) });
      segments.push({ type: 'code', lang: match[1] || '', value: match[2].replace(/\n$/, '') });
      last = fence.lastIndex;
    }
    if (last < source.length) segments.push({ type: 'text', value: source.slice(last) });

    for (const segment of segments) {
      if (segment.type === 'code') {
        target.appendChild(buildCodeBlock(segment.lang, segment.value));
        continue;
      }
      // 独立公式 $$…$$ 先切出来块级渲染，其余文本走块解析。
      for (const part of splitDisplayMath(segment.value)) {
        if (part.type === 'math') {
          target.appendChild(buildMathNode(part.value, true));
          continue;
        }
        renderBlocks(target, part.value);
      }
    }
  }

  function renderBlocks(target, value) {
    for (const rawBlock of value.split(/\n{2,}/)) {
      const block = rawBlock.replace(/\s+$/, '');
      if (!block.trim()) continue;
      const lines = block.split('\n');
      const heading = /^#{1,4}\s/.exec(block);
      if (heading) {
        const level = Math.min(4, heading[0].trim().length);
        const node = el('div', `md-heading md-h${level}`);
        node.innerHTML = renderInline(block.replace(/^#+\s*/, ''));
        target.appendChild(node);
      } else if (lines.length >= 2 && lines[0].includes('|') && isTableSeparator(lines[1])) {
        target.appendChild(buildTable(lines));
      } else if (lines.every((l) => /^\s*[-*•]\s+/.test(l))) {
        const ul = el('ul', 'md-list');
        for (const line of lines) {
          const li = el('li');
          li.innerHTML = renderInline(line.replace(/^\s*[-*•]\s+/, ''));
          ul.appendChild(li);
        }
        target.appendChild(ul);
      } else if (lines.every((l) => /^\s*\d+[.、]\s*/.test(l))) {
        const ol = el('ol', 'md-list');
        for (const line of lines) {
          const li = el('li');
          li.innerHTML = renderInline(line.replace(/^\s*\d+[.、]\s*/, ''));
          ol.appendChild(li);
        }
        target.appendChild(ol);
      } else if (lines.every((l) => /^>\s?/.test(l))) {
        const quote = el('blockquote', 'md-quote');
        quote.innerHTML = renderInline(lines.map((l) => l.replace(/^>\s?/, '')).join('\n'));
        target.appendChild(quote);
      } else {
        const p = el('p', 'md-p');
        p.innerHTML = renderInline(block).replace(/\n/g, '<br>');
        target.appendChild(p);
      }
    }
  }

  /* ---------------- 本地存储 ---------------- */

  const SETTINGS_KEY = 'tfchat.settings.v1';
  const CHATS_KEY = 'tfchat.chats.v1';
  const UPLOADS_KEY = 'tfchat.uploads.v1';
  const SYSTEM_KEY = 'tfchat.system.v1';
  const CARDS_KEY = 'tfchat.rolecards.v1';
  const MODELINFO_KEY = 'tfchat.modelinfo.v1';
  const MAX_LOCAL_CHATS = 50;
  const MAX_UPLOAD_HISTORY = 100;
  const MAX_ROLE_CARDS = 50;
  const MAX_IMAGES_PER_MESSAGE = 4;
  const IMAGE_MAX_EDGE = 1024;

  /** 默认角色设定：用户可整段改写（连接设置），也可存成角色卡一键切换。 */
  const DEFAULT_SYSTEM_PROMPT = '你是 TokenFlow 的 AI 助手，请用与用户相同的语言回答。默认用 Markdown 组织内容：要点分条、对比用表格、代码用代码块；数学公式用 LaTeX（行内 $...$，独立公式独立成段 $$...$$）。回答保持准确、直接、不啰嗦。';

  function loadUploads() {
    try {
      const raw = JSON.parse(localStorage.getItem(UPLOADS_KEY) || '[]');
      if (Array.isArray(raw)) return raw.filter((u) => u && typeof u.id === 'string');
    } catch { /* ignore */ }
    return [];
  }

  function recordUpload(entry) {
    const list = loadUploads().filter((u) => u.id !== entry.id);
    list.unshift(entry);
    try {
      localStorage.setItem(UPLOADS_KEY, JSON.stringify(list.slice(0, MAX_UPLOAD_HISTORY)));
    } catch { /* ignore */ }
  }

  function loadSettings() {
    try {
      const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
      if (raw && typeof raw === 'object' && raw.baseUrl && raw.key && raw.model) return raw;
    } catch { /* ignore */ }
    return null;
  }

  function saveSettings(settings) {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
      return true;
    } catch { return false; }
  }

  function loadChats() {
    try {
      const raw = JSON.parse(localStorage.getItem(CHATS_KEY) || '[]');
      if (Array.isArray(raw)) return raw.filter((c) => c && Array.isArray(c.messages));
    } catch { /* ignore */ }
    return [];
  }

  /* —— 角色设定（System Prompt）：独立于连接设置，换 Key 不换人设 —— */

  function loadSystem() {
    try {
      const raw = JSON.parse(localStorage.getItem(SYSTEM_KEY) || 'null');
      if (raw && typeof raw === 'object' && typeof raw.prompt === 'string') {
        return {
          prompt: raw.prompt,
          activeCardId: typeof raw.activeCardId === 'string' ? raw.activeCardId : null,
        };
      }
    } catch { /* ignore */ }
    // 旧版本把提示词存在连接设置里：迁移一次。
    try {
      const legacy = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
      if (legacy && typeof legacy.systemPrompt === 'string' && legacy.systemPrompt) {
        return { prompt: legacy.systemPrompt, activeCardId: null };
      }
    } catch { /* ignore */ }
    return { prompt: DEFAULT_SYSTEM_PROMPT, activeCardId: null };
  }

  function persistSystem() {
    try {
      localStorage.setItem(SYSTEM_KEY, JSON.stringify(state.system));
      return true;
    } catch { return false; }
  }

  /* —— 角色卡：可复用的 System Prompt 预设，可整包上云 —— */

  function loadCards() {
    try {
      const raw = JSON.parse(localStorage.getItem(CARDS_KEY) || '[]');
      if (Array.isArray(raw)) {
        return raw
          .filter((c) => c && typeof c.name === 'string' && typeof c.prompt === 'string'
            && c.name.trim() && c.prompt.trim())
          .map((c) => ({
            id: typeof c.id === 'string' && c.id ? c.id : `card-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name: c.name.slice(0, 30),
            prompt: c.prompt,
            updatedAt: Number.isFinite(Number(c.updatedAt)) ? Number(c.updatedAt) : Date.now(),
          }));
      }
    } catch { /* ignore */ }
    return [];
  }

  function persistCards(cards) {
    const trimmed = cards.slice(0, MAX_ROLE_CARDS);
    try {
      localStorage.setItem(CARDS_KEY, JSON.stringify(trimmed));
      state.cards = trimmed;
      return true;
    } catch { return false; }
  }

  /* —— 模型能力缓存：拉取模型列表时顺手记下上下文 / 多模态 —— */

  function loadModelInfo() {
    try {
      const raw = JSON.parse(localStorage.getItem(MODELINFO_KEY) || '{}');
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
    } catch { /* ignore */ }
    return {};
  }

  function persistModelInfo() {
    try {
      localStorage.setItem(MODELINFO_KEY, JSON.stringify(state.modelInfo));
    } catch { /* ignore */ }
  }

  function persistChats() {
    const trimmed = state.chats.slice(0, MAX_LOCAL_CHATS);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        localStorage.setItem(CHATS_KEY, JSON.stringify(trimmed.slice(0, MAX_LOCAL_CHATS - attempt * 5)));
        state.chats = trimmed.slice(0, MAX_LOCAL_CHATS - attempt * 5);
        return true;
      } catch {
        // 配额不足：丢弃最旧的对话再试。
      }
    }
    return false;
  }

  /* ---------------- 状态 ---------------- */

  const state = {
    settings: loadSettings(),
    chats: loadChats(),
    system: loadSystem(),
    cards: loadCards(),
    modelInfo: loadModelInfo(),
    currentId: null,
    streaming: false,
    abort: null,
    models: [],
    editing: null,          // { chatId, index } 行内编辑中的用户消息
    streamReasoning: '',    // 正在流式输出的思考内容
    streamReasoningOpen: true,
    streamThinkMs: null,
    followBottom: true,     // 用户上滑阅读时暂停自动跟随，回到底部恢复
    pendingImages: [],      // 待发送的图片（dataURL）
  };

  // 思考过程的展开状态（会话内记忆，键 = `${chatId}:${index}`）。
  const expandedReasoning = new Set();

  /* ---------------- 侧栏折叠（桌面）/ 抽屉（移动） ---------------- */

  const SIDEBAR_KEY = 'tfchat.sidebar.v1';
  const isNarrowViewport = () => window.matchMedia('(max-width: 860px)').matches;

  function setSidebarCollapsed(collapsed, { persist = true } = {}) {
    $('chat-app').classList.toggle('is-side-collapsed', collapsed);
    $('btn-menu').setAttribute('aria-expanded', String(!collapsed));
    if (persist) {
      try { localStorage.setItem(SIDEBAR_KEY, collapsed ? 'collapsed' : 'open'); } catch { /* 尽力而为 */ }
    }
  }

  function initialSidebarCollapsed() {
    // 只在用户显式收起过时才保持收起：默认展开，侧栏不再被自动砍掉。
    try {
      if (localStorage.getItem(SIDEBAR_KEY) === 'collapsed') return true;
    } catch { /* 尽力而为 */ }
    return false;
  }

  function currentChat() {
    return state.chats.find((c) => c.id === state.currentId) || null;
  }

  function newChatObject() {
    return {
      id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title: '新对话',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    };
  }

  function touchChat(chat) {
    chat.updatedAt = Date.now();
    state.chats.sort((a, b) => b.updatedAt - a.updatedAt);
    persistChats();
  }

  /* ---------------- 侧栏：搜索 / 分组 / 重命名 / 删除 ---------------- */

  let pendingDeleteId = null;
  let pendingDeleteTimer = null;
  let renamingId = null;

  function cancelPendingDelete() {
    if (pendingDeleteId === null) return;
    pendingDeleteId = null;
    clearTimeout(pendingDeleteTimer);
    renderChatList();
  }

  function timelineLabel(ts) {
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const day = 86_400_000;
    if (ts >= startOfDay) return '今天';
    if (ts >= startOfDay - day) return '昨天';
    if (ts >= startOfDay - 7 * day) return '7 天内';
    if (ts >= startOfDay - 30 * day) return '30 天内';
    return '更早';
  }

  function renderChatList() {
    const list = $('chat-list');
    list.textContent = '';
    const filter = ($('chat-search').value || '').trim().toLowerCase();
    const chats = state.chats.filter((c) => !filter
      || (c.title || '').toLowerCase().includes(filter)
      || c.messages.some((m) => (m.content || '').toLowerCase().includes(filter)));
    if (!chats.length) {
      list.appendChild(el('p', 'chat-list-empty', filter ? '暂无相关结果' : '暂无历史对话'));
      return;
    }
    let lastGroup = null;
    for (const chat of chats) {
      if (!filter) {
        const group = timelineLabel(chat.updatedAt);
        if (group !== lastGroup) {
          lastGroup = group;
          list.appendChild(el('div', 'chat-list-group', group));
        }
      }
      const confirming = chat.id === pendingDeleteId;
      const renaming = chat.id === renamingId;
      const item = el('div', 'chat-list-item'
        + (chat.id === state.currentId ? ' is-active' : '')
        + (confirming ? ' is-confirming' : ''));
      item.dataset.chatId = chat.id;
      item.setAttribute('role', 'button');
      item.tabIndex = 0;

      if (renaming) {
        item.classList.add('is-renaming');
        const input = el('input', 'chat-rename-input');
        input.value = chat.title || '';
        input.maxLength = 40;
        input.setAttribute('aria-label', '重命名对话');
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') commitRename(chat.id, input.value);
          if (event.key === 'Escape') { renamingId = null; renderChatList(); }
        });
        input.addEventListener('blur', () => commitRename(chat.id, input.value));
        item.appendChild(input);
        list.appendChild(item);
        continue;
      }

      const title = el('span', 'chat-list-title', chat.title || '新对话');
      title.title = chat.title || '';
      item.appendChild(title);
      item.appendChild(el('span', 'chat-list-time', formatTime(chat.updatedAt)));

      const rename = el('span', 'chat-list-rename');
      rename.innerHTML = ICONS.pencil;
      rename.setAttribute('role', 'button');
      rename.setAttribute('aria-label', '重命名该对话');
      rename.title = '重命名';
      item.appendChild(rename);

      const del = el('span', 'chat-list-del');
      if (confirming) {
        del.textContent = '确认删除';
      } else {
        del.innerHTML = ICONS.x;
      }
      del.setAttribute('role', 'button');
      del.setAttribute('aria-label', confirming ? '再次点击确认删除该对话' : '删除该对话');
      del.title = confirming ? '再次点击确认删除' : '删除该对话（需二次确认）';
      item.appendChild(del);

      list.appendChild(item);
    }
  }

  function commitRename(id, value) {
    const chat = state.chats.find((c) => c.id === id);
    renamingId = null;
    const title = String(value || '').trim();
    if (chat && title) {
      chat.title = title.slice(0, 40);
      touchChat(chat);
    }
    renderChatList();
  }

  /* ---------------- 消息渲染 ---------------- */

  // 长用户消息折叠阈值：超过 14 行默认收起（收起消息/展开消息）。
  const USER_COLLAPSE_LINES = 14;
  const expandedUserMessages = new Set();

  function renderMessages() {
    const wrap = $('chat-messages');
    wrap.textContent = '';
    const chat = currentChat();
    const visible = chat ? chat.messages.filter((m) => !m.hidden) : [];
    $('chat-empty').hidden = Boolean(visible.length);
    if (!chat) return;
    let lastAssistantIndex = -1;
    for (let i = chat.messages.length - 1; i >= 0; i -= 1) {
      if (chat.messages[i].role === 'assistant' && !chat.messages[i].hidden) {
        lastAssistantIndex = i;
        break;
      }
    }
    chat.messages.forEach((message, index) => {
      if (message.hidden) return;
      wrap.appendChild(buildMessageNode(message, {
        streaming: false,
        msgIndex: index,
        chatId: chat.id,
        isLastAssistant: index === lastAssistantIndex && !state.streaming,
      }));
    });
    updateScrollDownButton();
  }

  function reasoningSection(message, key) {
    const expanded = expandedReasoning.has(key);
    const section = el('div', 'chat-reasoning' + (expanded ? ' is-expanded' : ''));
    const head = el('button', 'chat-reasoning-head');
    head.type = 'button';
    head.dataset.reasoningKey = key;
    const body = el('div', 'chat-reasoning-body');
    const text = el('div', 'chat-reasoning-text');
    body.appendChild(text);
    section.append(head, body);
    fillReasoning(section, message.reasoning || '', key, message.thinkMs || null, false);
    return section;
  }

  /** 原位写入思考区文案（不重建消息流，动画才顺滑）。 */
  function fillReasoning(section, reasoning, key, thinkMs, live = false) {
    const lines = reasoning.split('\n');
    const expanded = key === 'streaming' ? state.streamReasoningOpen : expandedReasoning.has(key);
    section.classList.toggle('is-expanded', expanded);
    section.classList.toggle('is-live', live && !thinkMs);
    const head = section.querySelector('.chat-reasoning-head');
    const text = section.querySelector('.chat-reasoning-text');
    if (!head || !text) return;
    if (thinkMs) {
      head.textContent = `已深度思考（用时 ${Math.max(1, Math.round(thinkMs / 1000))} 秒）${expanded ? ' ▾' : ' ▸'}`;
    } else if (live) {
      head.textContent = expanded ? '思考中… ▾' : `思考中… ▸（已思考 ${lines.length} 行）`;
    } else {
      head.textContent = expanded
        ? '思考过程 ▾'
        : `思考过程 ▸（显示最近 ${Math.min(5, lines.length)} 行）`;
    }
    text.textContent = expanded || live
      ? reasoning
      : (lines.length > 5 ? '……\n' : '') + lines.slice(-5).join('\n');
  }

  function buildMessageNode(message, opts = {}) {
    const isUser = message.role === 'user';
    const block = el('div', `chat-msg is-${isUser ? 'user' : 'assistant'}`
      + (opts.streaming ? ' is-streaming' : '')
      + (opts.isLastAssistant ? ' is-last' : ''));
    block.dataset.msgIndex = String(opts.msgIndex ?? -1);

    if (!isUser) {
      const avatar = el('span', 'chat-avatar');
      avatar.setAttribute('aria-hidden', 'true');
      block.appendChild(avatar);
    }

    const column = el('div', 'chat-msg-col');
    block.appendChild(column);

    if (isUser) {
      if (state.editing && state.editing.chatId === opts.chatId && state.editing.index === opts.msgIndex) {
        // DeepSeek 式行内编辑：气泡原地变成输入框。
        block.classList.add('is-editing');
        const area = el('textarea', 'chat-edit-area');
        area.value = message.content;
        area.rows = Math.min(8, Math.max(2, message.content.split('\n').length));
        column.appendChild(area);
        const actions = el('div', 'chat-edit-actions');
        const cancel = el('button', 'chat-ghost-btn', '取消');
        cancel.type = 'button';
        cancel.addEventListener('click', () => {
          state.editing = null;
          renderMessages();
        });
        const send = el('button', 'chat-primary-btn', '发送');
        send.type = 'button';
        send.title = '发送后，这条消息之后的回复将重新生成（原消耗保留在用量统计中）';
        send.addEventListener('click', () => commitEdit(area.value));
        actions.append(cancel, send);
        column.appendChild(actions);
        setTimeout(() => { area.focus(); area.selectionStart = area.value.length; }, 0);
        area.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            commitEdit(area.value);
          }
          if (event.key === 'Escape') {
            state.editing = null;
            renderMessages();
          }
        });
        return block;
      }

      const lines = (message.content || '').split('\n');
      const collapseKey = `${opts.chatId}:u${opts.msgIndex}`;
      const expanded = expandedUserMessages.has(collapseKey);
      const collapsed = !expanded && lines.length > USER_COLLAPSE_LINES;
      const bubble = el('div', 'chat-msg-body is-clickable');
      if (message.images?.length) {
        const strip = el('div', 'chat-msg-images');
        for (const url of message.images) {
          const img = document.createElement('img');
          img.src = url;
          img.alt = '随消息发送的图片';
          img.loading = 'lazy';
          img.addEventListener('click', (event) => {
            event.stopPropagation();
            openImageLightbox(url);
          });
          strip.appendChild(img);
        }
        bubble.appendChild(strip);
      }
      if (collapsed) {
        bubble.appendChild(el('span', 'chat-msg-text', lines.slice(0, USER_COLLAPSE_LINES).join('\n') + '\n……'));
      } else if (message.content) {
        bubble.appendChild(el('span', 'chat-msg-text', message.content));
      }
      bubble.title = '点击修改这条消息并重新发送';
      bubble.dataset.editIndex = String(opts.msgIndex);
      column.appendChild(bubble);
      if (collapsed) {
        const toggle = el('button', 'chat-collapse-toggle', '展开消息');
        toggle.type = 'button';
        toggle.dataset.collapseKey = collapseKey;
        column.appendChild(toggle);
      } else if (lines.length > USER_COLLAPSE_LINES) {
        const toggle = el('button', 'chat-collapse-toggle', '收起消息');
        toggle.type = 'button';
        toggle.dataset.collapseKey = collapseKey;
        column.appendChild(toggle);
      }

      const actions = el('div', 'chat-msg-actions is-user-actions');
      actions.appendChild(iconButton('copy', '复制', () => copyText(message.content)));
      actions.appendChild(iconButton('pencil', '修改', () => startEdit(opts.msgIndex),
        '点击修改这条消息并重新发送'));
      column.appendChild(actions);
      return block;
    }

    // —— assistant ——
    if (message.reasoning) {
      const key = opts.streaming ? 'streaming' : `${opts.chatId}:${opts.msgIndex}`;
      column.appendChild(reasoningSection(message, key));
    }

    const body = el('div', 'chat-msg-body md-body');
    if (opts.streaming) {
      body.textContent = message.content || '';
    } else {
      renderMarkdown(body, message.content);
    }
    column.appendChild(body);

    if (!opts.streaming) {
      const actions = el('div', 'chat-msg-actions');
      if (message.usage) {
        const chip = el('button', 'chat-usage-chip', usageChipText(message.usage));
        chip.type = 'button';
        chip.title = '查看本条消息的 token 用量明细';
        chip.dataset.msgIndex = String(opts.msgIndex ?? -1);
        actions.appendChild(chip);
      }
      actions.appendChild(iconButton('copy', '复制', () => copyText(message.content)));
      if (opts.isLastAssistant) {
        actions.appendChild(iconButton('regen', '重新生成', regenerate,
          '丢弃这条回复并重新生成；原回复的消耗仍计入对话用量'));
        actions.appendChild(iconButton('thumbUp', '赞', () => toast('感谢反馈')));
        actions.appendChild(iconButton('thumbDown', '踩', () => toast('已记录反馈')));
      }
      column.appendChild(actions);
    }
    return block;
  }

  /** 图标操作按钮：DeepSeek 式的小工具行，悬停见名。 */
  function iconButton(icon, label, onClick, title) {
    const button = el('button', 'chat-action-btn is-icon');
    button.type = 'button';
    button.innerHTML = ICONS[icon] || '';
    button.setAttribute('aria-label', label);
    button.title = title || label;
    button.addEventListener('click', onClick);
    return button;
  }

  /** 图片灯箱：点消息里的缩略图看原图。 */
  function openImageLightbox(url) {
    let box = $('image-lightbox');
    if (!box) {
      box = el('div', 'image-lightbox');
      box.id = 'image-lightbox';
      const img = document.createElement('img');
      img.alt = '图片预览';
      box.appendChild(img);
      box.addEventListener('click', () => box.classList.remove('is-open'));
      document.body.appendChild(box);
    }
    box.querySelector('img').src = url;
    box.classList.add('is-open');
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('复制成功');
    } catch {
      toast('复制失败，请手动选择复制');
    }
  }

  function nearBottom() {
    const scroller = $('chat-scroll');
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  }

  function scrollToEnd({ smooth = false } = {}) {
    const scroller = $('chat-scroll');
    state.followBottom = true;
    if (smooth && !prefersReducedMotion()) {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
    } else {
      scroller.scrollTop = scroller.scrollHeight;
    }
    updateScrollDownButton();
  }

  /** 流式输出期间：只有用户仍停留在底部时才自动跟随，上滑阅读即让位。 */
  function followScroll() {
    if (!state.followBottom) return;
    const scroller = $('chat-scroll');
    scroller.scrollTop = scroller.scrollHeight;
    updateScrollDownButton();
  }

  function updateScrollDownButton() {
    const scroller = $('chat-scroll');
    const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    $('btn-scroll-down').hidden = distance < 160;
  }

  function renderModelLine() {
    const line = $('chat-model-line');
    const chipName = $('chip-model-name');
    line.textContent = '';
    if (!state.settings) {
      line.textContent = '未连接';
      chipName.textContent = '未选择';
      return;
    }
    const annotated = annotateModel(state.settings.model);
    line.appendChild(el('span', 'chat-model-dot'));
    line.appendChild(el('span', 'chat-model-name', state.settings.model));
    const cap = capabilityText(annotated);
    if (cap) line.appendChild(el('span', 'chat-model-cap', cap));
    line.title = `${PROTOCOLS[state.settings.protocol].label} · ${state.settings.baseUrl}`;
    chipName.textContent = state.settings.model;
    chipName.title = cap || '能力未知，可在设置里拉取模型列表识别';
  }

  /* ---------------- 设置弹窗 ---------------- */

  function showSettings() {
    const s = state.settings || { protocol: 'openai', baseUrl: 'https://api.openai.com', key: '', model: '' };
    $('f-protocol').value = s.protocol;
    $('f-baseurl').value = s.baseUrl;
    $('f-key').value = s.key;
    $('f-system').value = state.system.prompt;
    if (s.model && state.models.includes(s.model)) {
      $('f-model').value = s.model;
    }
    setError('settings-error', null);
    $('settings-modal').hidden = false;
    $('f-baseurl').focus();
  }

  function hideSettings() {
    $('settings-modal').hidden = true;
  }

  function setError(id, message) {
    const node = $(id);
    node.textContent = message || '';
    node.hidden = !message;
  }

  /** 浏览器直连上游：不经 TokenFlow 服务端，因此也不在服务端计量。 */
  function providerFetch(url, options = {}) {
    return fetch(url, { mode: 'cors', credentials: 'omit', ...options });
  }

  /** 把跨域/网络类失败翻译成用户能处理的提示。 */
  function describeNetworkError(error) {
    if (error && error.name === 'AbortError') return error;
    const message = String(error?.message || '');
    if ((error instanceof TypeError) || /failed to fetch|networkerror|load failed/i.test(message)) {
      const wrapped = new Error('浏览器直连失败：上游可能不允许跨域（CORS）、网络不可达，或 BaseURL 写错');
      wrapped.name = error?.name || 'TypeError';
      return wrapped;
    }
    return error;
  }

  // Gemini 列表自带的 inputTokenLimit 需要原始条目，缓存一次。
  const payloadCache = { geminiModels: [] };

  async function fetchModels() {
    const s = snapshotSettingsForm();
    if (!s) return;
    setError('settings-error', null);
    const button = $('btn-fetch-models');
    button.disabled = true;
    button.textContent = '拉取中…';
    try {
      const profile = PROTOCOLS[s.protocol];
      const response = await providerFetch(profile.modelsUrl(s), { headers: profile.headers(s) });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}${detail ? ` · ${detail.slice(0, 200)}` : ''}`);
      }
      const payload = await response.json();
      const models = profile.parseModels(payload);
      if (!models.length) throw new Error('上游返回了空模型列表');
      if (s.protocol === 'gemini') payloadCache.geminiModels = payload.models || [];
      // 顺手把列表里能读到的能力（上下文 / 多模态）缓存下来。
      const rawEntries = payload.data || payload.models || payload || [];
      if (Array.isArray(rawEntries)) {
        for (const entry of rawEntries) {
          const id = String(entry?.id || entry?.name || '').replace(/^models\//, '');
          if (!id) continue;
          const info = s.protocol === 'gemini'
            ? (profile.modelInfoFromList(entry) || {})
            : modelInfoFromEntry(entry);
          if (info.ctx || info.vision || info.audio) {
            state.modelInfo[id] = { ...(state.modelInfo[id] || {}), ...info };
          }
        }
        persistModelInfo();
      }
      state.models = models;
      const select = $('f-model');
      select.textContent = '';
      for (const id of models) {
        select.appendChild(new Option(id, id));
      }
      if (s.model && models.includes(s.model)) select.value = s.model;
      $('model-picker').hidden = false;
      updateModelMeta();
      $('btn-save-settings').disabled = false;
    } catch (error) {
      setError('settings-error', `拉取模型失败：${describeNetworkError(error).message}。请检查 BaseURL、Key 与协议；浏览器直连要求上游允许 CORS。`);
    } finally {
      button.disabled = false;
      button.textContent = '拉取模型列表';
    }
  }

  function updateModelMeta() {
    const select = $('f-model');
    const modelId = select.value;
    if (!modelId) return;
    const s = snapshotSettingsForm() || state.settings || {};
    const profile = PROTOCOLS[s.protocol] || PROTOCOLS.openai;
    let apiInfo = {};
    if (s.protocol === 'gemini') {
      const raw = (payloadCache.geminiModels || []).find((m) => String(m.name || '').replace(/^models\//, '') === modelId);
      if (raw) apiInfo = profile.modelInfoFromList(raw) || {};
    }
    const annotated = annotateModel(modelId, apiInfo);
    const cap = capabilityText(annotated);
    $('model-meta').textContent = [cap, PROTOCOLS[s.protocol]?.label || ''].filter(Boolean).join(' · ')
      || '能力未知：先拉取模型列表，支持多模态的模型可直接拖入图片';
  }

  function snapshotSettingsForm() {
    const protocol = $('f-protocol').value;
    const baseUrl = $('f-baseurl').value.trim();
    const key = $('f-key').value.trim();
    if (!baseUrl) {
      setError('settings-error', 'BaseURL 不能为空。');
      return null;
    }
    if (!/^https?:\/\//i.test(baseUrl)) {
      setError('settings-error', 'BaseURL 需以 http(s):// 开头。');
      return null;
    }
    if (!key) {
      setError('settings-error', 'API Key 不能为空。');
      return null;
    }
    return { protocol, baseUrl, key, model: $('f-model').value || '' };
  }

  function saveSettingsForm() {
    const s = snapshotSettingsForm();
    if (!s) return;
    if (!s.model) {
      setError('settings-error', '请先拉取并选择模型。');
      return;
    }
    state.settings = s;
    if (!saveSettings(s)) {
      setError('settings-error', '本地存储写入失败（浏览器隐私模式或配额不足）。');
      return;
    }
    // 角色设定随连接一起保存；与某张角色卡一致则记为该卡启用。
    state.system.prompt = $('f-system').value;
    state.system.activeCardId = state.cards.find((c) => c.prompt === state.system.prompt)?.id || null;
    persistSystem();
    renderCardChip();
    renderModelLine();
    hideSettings();
    if (!state.currentId && !state.chats.length) {
      createChat();
    } else if (!state.currentId) {
      state.currentId = state.chats[0].id;
      renderChatList();
      renderMessages();
    }
  }

  /* ---------------- 模型快速切换（composer 芯片） ---------------- */

  function toggleModelMenu() {
    let menu = $('model-menu');
    if (menu) {
      menu.remove();
      return;
    }
    if (!state.models.length) {
      showSettings();
      return;
    }
    menu = el('div', 'chat-model-menu');
    menu.id = 'model-menu';
    for (const id of state.models) {
      const option = el('button', 'chat-model-option' + (state.settings?.model === id ? ' is-active' : ''));
      option.type = 'button';
      const visionMark = annotateModel(id).vision ? ' · 识图' : '';
      option.textContent = id + visionMark;
      option.title = visionMark ? '该模型支持图片输入' : '';
      option.addEventListener('click', () => {
        if (state.settings) {
          state.settings.model = id;
          saveSettings(state.settings);
          renderModelLine();
        }
        menu.remove();
        toast(`已切换到 ${id}`);
      });
      menu.appendChild(option);
    }
    $('chip-model').appendChild(menu);
  }

  /* ---------------- 发送 / 流式渲染 ---------------- */

  function trimMessagesForRequest(messages) {
    // 跳过被重新生成/编辑替换掉的隐藏消息，只发送最近 40 条可见消息（含图片）。
    const visible = messages.filter((m) => !m.hidden);
    return visible.slice(-40).map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.images?.length ? { images: m.images } : {}),
    }));
  }

  async function sendMessage() {
    if (state.streaming) {
      state.abort?.abort();
      return;
    }
    if (!state.settings) {
      showSettings();
      return;
    }
    const input = $('chat-input');
    const content = input.value.trim();
    const images = state.pendingImages.slice();
    if (!content && !images.length) return;

    let chat = currentChat();
    if (!chat) chat = createChat();
    chat.messages.push({
      role: 'user',
      content,
      ...(images.length ? { images } : {}),
      at: Date.now(),
    });
    if (chat.title === '新对话') {
      chat.title = content.slice(0, 24) + (content.length > 24 ? '…' : (images.length ? ' 🖼' : ''));
    }
    touchChat(chat);
    input.value = '';
    state.pendingImages = [];
    renderAttachStrip();
    autosizeInput();
    renderChatList();
    const userNode = buildMessageNode(
      { role: 'user', content, ...(images.length ? { images } : {}) },
      { streaming: false, msgIndex: chat.messages.length - 1, chatId: chat.id },
    );
    userNode.classList.add('is-entering');
    $('chat-messages').appendChild(userNode);
    scrollToEnd({ smooth: true });
    await streamAssistant(chat);
  }

  /** 一次性生成节点：思考点 + 思考区 + 正文，追加到消息流末尾。 */
  function buildStreamingNode() {
    const assistant = el('div', 'chat-msg is-assistant is-streaming is-entering is-waiting');
    const avatar = el('span', 'chat-avatar');
    avatar.setAttribute('aria-hidden', 'true');
    assistant.appendChild(avatar);
    const column = el('div', 'chat-msg-col');
    assistant.appendChild(column);
    const typing = el('div', 'chat-typing');
    typing.innerHTML = '<span></span><span></span><span></span>';
    column.appendChild(typing);
    const reasoning = el('div', 'chat-reasoning');
    reasoning.hidden = true;
    const head = el('button', 'chat-reasoning-head');
    head.type = 'button';
    head.dataset.reasoningKey = 'streaming';
    const reasoningBody = el('div', 'chat-reasoning-body');
    const reasoningText = el('div', 'chat-reasoning-text');
    reasoningBody.appendChild(reasoningText);
    reasoning.append(head, reasoningBody);
    column.appendChild(reasoning);
    const body = el('div', 'chat-msg-body md-body');
    column.appendChild(body);
    return { assistant, column, reasoning, body };
  }

  /** 流式思考区：thinking 时呼吸闪烁，出正文后定格折叠。 */
  function renderStreamReasoning(body) {
    const section = body.parentElement.querySelector('.chat-reasoning');
    if (!section) return;
    section.hidden = !state.streamReasoning;
    if (!state.streamReasoning) return;
    fillReasoning(section, state.streamReasoning, 'streaming', state.streamThinkMs, true);
  }

  /** 为当前对话发起一次模型调用并流式渲染；被替换的隐藏消息不参与请求。 */
  async function streamAssistant(chat) {
    if (state.streaming) return;
    state.streaming = true;
    state.abort = new AbortController();
    state.streamReasoning = '';
    state.streamReasoningOpen = true;
    state.streamThinkMs = null;
    updateSendButton();
    scrollToEnd();

    // 流式节点必须是真实 DOM 的一部分：先取引用再挂载，循环里才能原地增量渲染。
    const { assistant, body } = buildStreamingNode();
    $('chat-messages').appendChild(assistant);

    const profile = PROTOCOLS[state.settings.protocol];
    const started = Date.now();
    let full = '';
    const usageAcc = {};
    let lastMarkdownRender = 0;
    try {
      const response = await providerFetch(profile.chatUrl(state.settings), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...profile.headers(state.settings),
        },
        body: JSON.stringify(profile.body(state.settings, trimMessagesForRequest(chat.messages))),
        signal: state.abort.signal,
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        let message = `HTTP ${response.status}`;
        try {
          const parsed = JSON.parse(detail);
          message = parsed.error?.message || parsed.message || parsed.error || detail.slice(0, 300) || message;
        } catch {
          if (detail) message = detail.slice(0, 300);
        }
        throw new Error(String(message));
      }
      if (!response.body) throw new Error('响应没有内容流');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let done = false;
      while (!done) {
        const { value, done: readerDone } = await reader.read();
        if (readerDone) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.replace(/\r$/, '');
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          let payload;
          try {
            payload = JSON.parse(data);
          } catch {
            if (/^\[DONE\]$/i.test(data)) done = true;
            continue;
          }
          if (profile.isDone(payload)) { done = true; continue; }
          if (payload.type === 'error') {
            throw new Error(payload.error?.message || '上游返回错误');
          }
          extractStreamUsage(state.settings.protocol, payload, usageAcc);
          const thinkDelta = profile.extractReasoning(payload);
          if (thinkDelta) {
            assistant.classList.remove('is-waiting');
            state.streamReasoning += thinkDelta;
            renderStreamReasoning(body);
            followScroll();
          }
          const delta = profile.extractDelta(payload);
          if (delta) {
            assistant.classList.remove('is-waiting');
            if (!full && state.streamReasoning) {
              // 第一段正文出现：像 DeepSeek 一样自动收起思考区。
              state.streamThinkMs = Date.now() - started;
              state.streamReasoningOpen = false;
              renderStreamReasoning(body);
            }
            full += delta;
            // 流式期间节流渲染 markdown（最长 90ms 一帧），完成后整段精渲。
            const now = Date.now();
            if (now - lastMarkdownRender > 90) {
              lastMarkdownRender = now;
              renderMarkdown(body, full);
              followScroll();
            }
          }
        }
      }
      assistant.classList.remove('is-waiting');
      renderMarkdown(body, full || '（上游未返回内容）');
      if (!full) body.classList.add('is-error');
      renderStreamReasoning(body);
    } catch (error) {
      assistant.classList.remove('is-waiting');
      const friendly = describeNetworkError(error);
      const aborted = friendly.name === 'AbortError';
      const prefix = full;
      renderMarkdown(body, prefix);
      const note = el('p', 'chat-stream-note' + (aborted ? '' : ' is-error'),
        aborted ? '（已停止生成）' : `调用失败：${friendly.message}`);
      body.appendChild(note);
      if (prefix && aborted) {
        // 停止后的内容仍可“继续生成”。
        full = prefix;
      }
    } finally {
      state.streaming = false;
      state.abort = null;
      assistant.classList.remove('is-streaming');
      updateSendButton();
      const usage = finalizeUsageAcc(usageAcc);
      chat.messages.push({
        role: 'assistant',
        content: full,
        reasoning: state.streamReasoning || undefined,
        thinkMs: state.streamThinkMs || undefined,
        usage: usage || undefined,
        ms: Date.now() - started,
        at: Date.now(),
        model: state.settings?.model || null,
      });
      state.streamReasoning = '';
      state.streamThinkMs = null;
      touchChat(chat);
      renderChatList();
      renderMessages();
      followScroll();
    }
  }

  function regenerate() {
    if (state.streaming || !state.settings) return;
    const chat = currentChat();
    if (!chat) return;
    let idx = -1;
    for (let i = chat.messages.length - 1; i >= 0; i -= 1) {
      if (chat.messages[i].role === 'assistant' && !chat.messages[i].hidden) {
        idx = i;
        break;
      }
    }
    if (idx <= 0) return;
    chat.messages[idx].hidden = true;
    touchChat(chat);
    renderChatList();
    renderMessages();
    streamAssistant(chat);
  }

  function updateSendButton() {
    const button = $('btn-send');
    button.classList.toggle('is-stop', state.streaming);
    button.setAttribute('aria-label', state.streaming ? '停止生成' : '发送');
    button.title = state.streaming ? '停止生成' : '发送';
    button.disabled = !state.streaming && !$('chat-input').value.trim() && !state.pendingImages.length;
  }

  function autosizeInput() {
    const input = $('chat-input');
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
    updateSendButton();
  }

  /* ---------------- 图片输入：附件 / 粘贴 / 拖拽 ---------------- */

  /** 大图压到 1024px 内的 JPEG，避免请求体过大与本地存储超限。 */
  function compressImage(file) {
    return new Promise((resolve, reject) => {
      if (!/^image\//.test(file.type)) {
        reject(new Error('只支持图片文件'));
        return;
      }
      if (file.size > 10 * 1024 * 1024) {
        reject(new Error('图片超过 10MB'));
        return;
      }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('图片读取失败'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('图片解析失败'));
        img.onload = () => {
          try {
            const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
            const w = Math.max(1, Math.round(img.naturalWidth * scale));
            const h = Math.max(1, Math.round(img.naturalHeight * scale));
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
            resolve(canvas.toDataURL('image/jpeg', 0.85));
          } catch (error) {
            reject(error instanceof Error ? error : new Error('图片压缩失败'));
          }
        };
        img.src = String(reader.result);
      };
      reader.readAsDataURL(file);
    });
  }

  async function addPendingImages(files) {
    const room = MAX_IMAGES_PER_MESSAGE - state.pendingImages.length;
    if (room <= 0) {
      toast(`每条消息最多 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
      return;
    }
    const list = Array.from(files || []).slice(0, room);
    for (const file of list) {
      try {
        const dataUrl = await compressImage(file);
        state.pendingImages.push(dataUrl);
      } catch (error) {
        toast(`图片未能添加：${error.message}`);
      }
    }
    renderAttachStrip();
    // 模型列表声明过不支持图片时提醒一次。
    if (state.pendingImages.length && !state.visionWarned) {
      const annotated = state.settings ? annotateModel(state.settings.model) : { vision: true };
      if (annotated.vision === false) {
        state.visionWarned = true;
        toast('当前模型可能不支持图片输入，仍会尝试发送');
      }
    }
    updateSendButton();
  }

  function renderAttachStrip() {
    const strip = $('attach-strip');
    if (!strip) return;
    strip.textContent = '';
    strip.hidden = !state.pendingImages.length;
    state.pendingImages.forEach((url, index) => {
      const thumb = el('span', 'chat-attach-thumb');
      const img = document.createElement('img');
      img.src = url;
      img.alt = '待发送图片';
      thumb.appendChild(img);
      const remove = el('button', 'chat-attach-remove');
      remove.type = 'button';
      remove.innerHTML = ICONS.x;
      remove.setAttribute('aria-label', '移除图片');
      remove.title = '移除';
      remove.addEventListener('click', () => {
        state.pendingImages.splice(index, 1);
        renderAttachStrip();
        updateSendButton();
      });
      thumb.appendChild(remove);
      strip.appendChild(thumb);
    });
  }

  /* ---------------- 角色卡与 System Prompt ---------------- */

  function activeCard() {
    return state.cards.find((c) => c.id === state.system.activeCardId) || null;
  }

  function renderCardChip() {
    const chipName = $('chip-card-name');
    if (!chipName) return;
    const card = activeCard();
    chipName.textContent = card ? card.name : '默认角色';
    chipName.title = (card ? card.prompt : state.system.prompt).slice(0, 120);
  }

  function syncSystemPrompt(prompt, cardId) {
    state.system.prompt = prompt;
    state.system.activeCardId = cardId || null;
    persistSystem();
    if (!$('settings-modal').hidden) $('f-system').value = prompt;
    renderCardChip();
  }

  let editingCardId = null;
  let cardDeleteId = null;
  let cardDeleteTimer = null;

  function openCards() {
    hideCardEditor();
    setError('card-error', null);
    $('card-share-result').hidden = true;
    renderCardList();
    renderCardCloudHistory();
    updateCardCloudButton();
    $('cards-modal').hidden = false;
  }

  function hideCardEditor() {
    editingCardId = null;
    $('card-editor').hidden = true;
  }

  function renderCardList() {
    const list = $('card-list');
    list.textContent = '';
    if (!state.cards.length) {
      list.appendChild(el('p', 'chat-card-empty', '还没有角色卡。新建一张，或在下方凭云端标识符恢复。'));
      return;
    }
    for (const card of state.cards) {
      const isActive = state.system.activeCardId === card.id;
      const item = el('div', 'chat-card-item' + (isActive ? ' is-active' : ''));
      const main = el('div', 'chat-card-main');
      main.appendChild(el('span', 'chat-card-name', card.name));
      main.appendChild(el('span', 'chat-card-preview', card.prompt));
      item.appendChild(main);
      const ops = el('div', 'chat-card-ops');
      const useBtn = el('button', 'chat-mini-btn' + (isActive ? ' is-active' : ''), isActive ? '使用中' : '启用');
      useBtn.type = 'button';
      useBtn.title = '启用后，这张卡的内容会作为 System Prompt 发给模型';
      useBtn.addEventListener('click', () => {
        syncSystemPrompt(card.prompt, card.id);
        renderCardList();
        toast(`已启用角色卡「${card.name}」`);
      });
      const editBtn = el('button', 'chat-mini-btn', '编辑');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => startCardEdit(card.id));
      const delBtn = el('button', 'chat-mini-btn is-danger', cardDeleteId === card.id ? '确认删除' : '删除');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => {
        if (cardDeleteId === card.id) {
          deleteCard(card.id);
        } else {
          cardDeleteId = card.id;
          clearTimeout(cardDeleteTimer);
          cardDeleteTimer = setTimeout(() => { cardDeleteId = null; renderCardList(); }, 3000);
          renderCardList();
        }
      });
      ops.append(useBtn, editBtn, delBtn);
      item.appendChild(ops);
      list.appendChild(item);
    }
  }

  function startCardEdit(id) {
    const card = state.cards.find((c) => c.id === id);
    if (!card) return;
    editingCardId = id;
    $('f-card-name').value = card.name;
    $('f-card-prompt').value = card.prompt;
    setError('card-error', null);
    $('card-editor').hidden = false;
    $('f-card-name').focus();
  }

  function saveCardEditor() {
    const name = $('f-card-name').value.trim();
    const prompt = $('f-card-prompt').value.replace(/\s+$/, '');
    if (!name) { setError('card-error', '给角色卡起个名字。'); return; }
    if (!prompt.trim()) { setError('card-error', '角色卡内容（System Prompt）不能为空。'); return; }
    let id = editingCardId;
    if (id) {
      const card = state.cards.find((c) => c.id === id);
      if (card) {
        card.name = name.slice(0, 30);
        card.prompt = prompt;
        card.updatedAt = Date.now();
      }
    } else {
      id = `card-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      state.cards.unshift({ id, name: name.slice(0, 30), prompt, updatedAt: Date.now() });
    }
    persistCards(state.cards);
    // 编辑的是启用中的卡 → 同步生效中的提示词。
    if (state.system.activeCardId === id) syncSystemPrompt(prompt, id);
    hideCardEditor();
    renderCardList();
    toast('角色卡已保存');
  }

  function deleteCard(id) {
    cardDeleteId = null;
    clearTimeout(cardDeleteTimer);
    state.cards = state.cards.filter((c) => c.id !== id);
    persistCards(state.cards);
    if (state.system.activeCardId === id) {
      state.system.activeCardId = null;
      persistSystem();
      renderCardChip();
    }
    renderCardList();
    toast('角色卡已删除');
  }

  async function uploadCards() {
    if (!state.cards.length) {
      setError('card-error', '还没有角色卡可上传。');
      return;
    }
    const ttlMinutes = clampNumber($('f-card-ttl').value, 10, 10080, 10080);
    $('f-card-ttl').value = ttlMinutes;
    setError('card-error', null);
    const updateId = $('f-card-cloud-id').value.trim().toLowerCase();
    if (updateId && !/^[0-9a-f]{16}$/.test(updateId)) {
      setError('card-error', '标识符应为 16 位十六进制；留空则上传为新记录。');
      return;
    }
    const button = $('btn-card-cloud-save');
    button.disabled = true;
    button.textContent = updateId ? '更新中…' : '上传中…';
    try {
      const payload = { kind: 'rolecards', exportedAt: Date.now(), cards: state.cards };
      const response = await fetch(
        updateId ? `/api/chat/sync/${updateId}` : '/api/chat/sync',
        {
          method: updateId ? 'PUT' : 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: JSON.stringify(payload), ttlMinutes }),
        },
      );
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        const messages = {
          payload_too_large: '角色卡超过云端单条上限（可在服务端用 CHAT_MAX_BYTES 调整）。',
          ttl_required: '保存时长无效。',
          bad_json: '请求数据异常。',
          not_found: '该标识符不存在或已过期，无法更新；清空标识符可上传为新记录。',
        };
        throw new Error(messages[result.error] || `HTTP ${response.status}`);
      }
      recordUpload({
        id: result.id,
        kind: 'cards',
        title: `角色卡 × ${state.cards.length}`,
        uploadedAt: Date.now(),
        expiresAt: result.expiresAt,
        updated: Boolean(updateId),
      });
      $('card-share-result').hidden = false;
      $('card-share-id').textContent = result.id;
      $('card-share-expires').textContent = `${updateId ? '已更新，' : ''}将于 ${formatExpiry(result.expiresAt)} 自动删除（保存 ${result.ttlMinutes} 分钟）`;
      $('f-card-cloud-id').value = result.id;
      updateCardCloudButton();
      renderCardCloudHistory();
      toast('角色卡已上传到云端');
    } catch (error) {
      setError('card-error', `上传失败：${error.message}`);
    } finally {
      button.disabled = false;
      updateCardCloudButton();
    }
  }

  async function downloadCards() {
    const id = $('f-card-cloud-id').value.trim().toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(id)) {
      setError('card-error', '请输入 16 位十六进制的云端标识符。');
      return;
    }
    setError('card-error', null);
    const button = $('btn-card-cloud-load');
    button.disabled = true;
    button.textContent = '恢复中…';
    try {
      const response = await fetch(`/api/chat/sync/${id}`);
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(response.status === 404 ? '记录不存在或已过期。' : `HTTP ${response.status}`);
      }
      let payload;
      try {
        payload = JSON.parse(result.data);
      } catch {
        throw new Error('云端记录内容无法解析。');
      }
      if (!payload || payload.kind !== 'rolecards' || !Array.isArray(payload.cards)) {
        throw new Error('该记录不是角色卡数据。');
      }
      const incoming = payload.cards.filter((c) => c && typeof c.name === 'string' && typeof c.prompt === 'string' && c.name.trim() && c.prompt.trim())
        .map((c) => ({
          id: typeof c.id === 'string' && c.id ? c.id : `card-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: c.name.slice(0, 30),
          prompt: c.prompt,
          updatedAt: Number.isFinite(Number(c.updatedAt)) ? Number(c.updatedAt) : Date.now(),
        }));
      if (!incoming.length) throw new Error('云端记录里没有有效的角色卡。');
      const merged = [...state.cards];
      let added = 0;
      let updated = 0;
      for (const card of incoming) {
        const idx = merged.findIndex((c) => c.id === card.id);
        if (idx >= 0) { merged[idx] = card; updated += 1; } else { merged.unshift(card); added += 1; }
      }
      persistCards(merged);
      // 启用中的卡被云端更新 → 同步提示词。
      const active = activeCard();
      if (active && active.prompt !== state.system.prompt) {
        syncSystemPrompt(active.prompt, active.id);
      }
      renderCardList();
      renderCardCloudHistory();
      toast(`已恢复 ${added} 张新角色卡，更新 ${updated} 张`);
    } catch (error) {
      setError('card-error', `恢复失败：${error.message}`);
    } finally {
      button.disabled = false;
      button.textContent = '凭标识符恢复';
    }
  }

  function updateCardCloudButton() {
    $('btn-card-cloud-save').textContent = $('f-card-cloud-id').value.trim() ? '更新' : '上传到云端';
  }

  function renderCardCloudHistory() {
    const wrap = $('card-cloud-history');
    wrap.textContent = '';
    const uploads = loadUploads().filter((u) => u.kind === 'cards');
    if (!uploads.length) return;
    wrap.appendChild(el('p', 'chat-share-history-title', '本机产生过的云端标识符'));
    for (const entry of uploads.slice(0, 10)) {
      const row = el('button', 'chat-share-history-item');
      row.type = 'button';
      row.title = '点击填入标识符（可用于更新该记录）';
      row.appendChild(el('code', 'chat-share-history-id', entry.id));
      row.appendChild(el('span', 'chat-share-history-meta',
        `${entry.title || '角色卡'} · ${entry.updated ? '已更新' : formatTime(entry.uploadedAt)} · ${formatExpiry(entry.expiresAt)} 到期`));
      row.addEventListener('click', () => {
        $('f-card-cloud-id').value = entry.id;
        updateCardCloudButton();
      });
      wrap.appendChild(row);
    }
  }

  /* ---------------- 会话管理 ---------------- */

  function createChat() {
    const chat = newChatObject();
    state.chats.unshift(chat);
    state.currentId = chat.id;
    state.editing = null;
    state.followBottom = true;
    persistChats();
    renderChatList();
    renderMessages();
    closeDrawer();
    $('chat-input').value = '';
    autosizeInput();
    $('chat-input').focus();
    return chat;
  }

  function openChat(id) {
    state.currentId = id;
    state.editing = null;
    state.followBottom = true;
    renderChatList();
    renderMessages();
    closeDrawer();
    scrollToEnd();
  }

  function deleteChat(id) {
    pendingDeleteId = null;
    clearTimeout(pendingDeleteTimer);
    state.chats = state.chats.filter((c) => c.id !== id);
    if (state.currentId === id) {
      state.currentId = state.chats[0]?.id || null;
    }
    persistChats();
    renderChatList();
    renderMessages();
  }

  /* ---------------- 行内修改重发 ---------------- */

  function startEdit(index) {
    if (state.streaming) return;
    const chat = currentChat();
    const message = chat?.messages[index];
    if (!message || message.role !== 'user' || message.hidden) return;
    state.editing = { chatId: chat.id, index };
    renderMessages();
  }

  function commitEdit(value) {
    if (state.streaming) return;
    const chat = currentChat();
    if (!chat || !state.editing || state.editing.chatId !== chat.id) return;
    const content = String(value || '').trim();
    if (!content) {
      toast('修改后的内容不能为空');
      return;
    }
    // 隐藏从被编辑消息开始的整个旧分支（保留其用量），以新内容重新发送。
    for (let i = state.editing.index; i < chat.messages.length; i += 1) {
      chat.messages[i].hidden = true;
    }
    chat.messages.push({ role: 'user', content, at: Date.now() });
    state.editing = null;
    touchChat(chat);
    renderChatList();
    renderMessages();
    scrollToEnd();
    streamAssistant(chat);
  }

  /* ---------------- 用量统计 ---------------- */

  function chatUsageTotals(chat) {
    const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0, regenerations: 0 };
    for (const m of chat.messages) {
      if (m.role !== 'assistant' || !m.usage) continue;
      totals.input += m.usage.input || 0;
      totals.output += m.usage.output || 0;
      totals.cacheRead += m.usage.cacheRead || 0;
      totals.cacheWrite += m.usage.cacheWrite || 0;
      totals.total += m.usage.total || 0;
      totals.calls += 1;
      if (m.hidden) totals.regenerations += 1;
    }
    return totals;
  }

  function openUsageModal(focusIndex = -1) {
    const chat = currentChat();
    const wrap = $('usage-totals');
    const list = $('usage-list');
    wrap.textContent = '';
    list.textContent = '';
    if (!chat || !chat.messages.some((m) => m.usage)) {
      wrap.appendChild(el('p', 'usage-empty', '还没有可统计的用量：发起一次对话后，每条 AI 回复的 token 消耗会记录在这里。'));
      $('usage-modal').hidden = false;
      return;
    }
    const totals = chatUsageTotals(chat);
    const cells = [
      ['总 tokens', fmtInt(totals.total)],
      ['输入（含缓存）', fmtInt(totals.input)],
      ['输出', fmtInt(totals.output)],
      ['缓存读取', fmtInt(totals.cacheRead)],
      ['缓存写入', fmtInt(totals.cacheWrite)],
      ['AI 响应次数', `${fmtInt(totals.calls)} 次`],
      ['其中重新生成', `${fmtInt(totals.regenerations)} 次`],
    ];
    for (const [label, value] of cells) {
      const cell = el('div', 'usage-cell');
      cell.appendChild(el('span', 'usage-cell-label', label));
      cell.appendChild(el('strong', 'usage-cell-value', value));
      wrap.appendChild(cell);
    }
    chat.messages.forEach((m, index) => {
      if (m.role !== 'assistant' || !m.usage) return;
      const row = el('div', 'usage-row' + (m.hidden ? ' is-regenerated' : '') + (index === focusIndex ? ' is-focus' : ''));
      row.appendChild(el('span', 'usage-row-title', `${formatTime(m.at || chat.updatedAt)} · ${m.model || '未知模型'}` + (m.hidden ? ' · 已被重新生成' : '')));
      row.appendChild(el('span', 'usage-row-value', usageChipText(m.usage) + (m.ms ? ` · ${fmtInt(m.ms)} ms` : '')));
      list.appendChild(row);
    });
    $('usage-modal').hidden = false;
  }

  /* ---------------- 云端上传 / 加载 ---------------- */

  function clampTtlInput() {
    const input = $('f-ttl');
    input.value = clampNumber(input.value, 10, 10080, 1440);
  }

  function updateTtlPresetActive() {
    const value = Number($('f-ttl').value);
    for (const button of $('ttl-presets').querySelectorAll('button')) {
      button.classList.toggle('is-active', Number(button.dataset.minutes) === value);
    }
  }

  async function doShare() {
    const chat = currentChat();
    if (!chat || !chat.messages.length) {
      setError('share-error', '当前对话是空的，先聊点别的再上传。');
      return;
    }
    clampTtlInput();
    const ttlMinutes = clampNumber($('f-ttl').value, 10, 10080, 1440);
    $('f-ttl').value = ttlMinutes;
    updateTtlPresetActive();
    setError('share-error', null);
    const targetId = $('f-share-id').value.trim().toLowerCase();
    if (targetId && !/^[0-9a-f]{16}$/.test(targetId)) {
      setError('share-error', '标识符应为 16 位十六进制；留空则上传为新记录。');
      return;
    }
    const button = $('btn-do-share');
    button.disabled = true;
    button.textContent = targetId ? '更新中…' : '上传中…';
    try {
      const payload = {
        title: chat.title,
        model: state.settings?.model || null,
        protocol: state.settings?.protocol || null,
        exportedAt: Date.now(),
        messages: chat.messages,
      };
      const response = await fetch(
        targetId ? `/api/chat/sync/${targetId}` : '/api/chat/sync',
        {
          method: targetId ? 'PUT' : 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: JSON.stringify(payload), ttlMinutes }),
        },
      );
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        const messages = {
          payload_too_large: '对话内容超过云端单条上限（可在服务端用 CHAT_MAX_BYTES 调整）。',
          ttl_required: '保存时长无效。',
          bad_json: '请求数据异常。',
          not_found: '该标识符不存在或已过期，无法更新；清空标识符可上传为新记录。',
        };
        throw new Error(messages[result.error] || `HTTP ${response.status}`);
      }
      chat.cloudId = result.id;
      touchChat(chat);
      recordUpload({
        id: result.id,
        chatId: chat.id,
        title: chat.title,
        uploadedAt: Date.now(),
        expiresAt: result.expiresAt,
        updated: Boolean(targetId),
      });
      $('share-result').hidden = false;
      $('share-id').textContent = result.id;
      $('share-expires').textContent = `${targetId ? '已更新，' : ''}将于 ${formatExpiry(result.expiresAt)} 自动删除（保存 ${result.ttlMinutes} 分钟）`;
      $('f-share-id').value = result.id;
      updateShareButtonLabel();
      renderShareHistory();
    } catch (error) {
      setError('share-error', `${targetId ? '更新' : '上传'}失败：${error.message}`);
    } finally {
      button.disabled = false;
      updateShareButtonLabel();
    }
  }

  function updateShareButtonLabel() {
    $('btn-do-share').textContent = $('f-share-id').value.trim() ? '更新' : '上传';
  }

  function renderShareHistory() {
    const wrap = $('share-history');
    wrap.textContent = '';
    const uploads = loadUploads().filter((u) => u.kind !== 'cards');
    if (!uploads.length) return;
    wrap.appendChild(el('p', 'chat-share-history-title', '本机产生过的云端标识符'));
    for (const entry of uploads.slice(0, 10)) {
      const row = el('button', 'chat-share-history-item');
      row.type = 'button';
      row.title = '点击填入标识符（可用于更新该记录）';
      row.appendChild(el('code', 'chat-share-history-id', entry.id));
      row.appendChild(el('span', 'chat-share-history-meta',
        `${entry.title || '未命名'} · ${entry.updated ? '已更新' : formatTime(entry.uploadedAt)} · ${formatExpiry(entry.expiresAt)} 到期`));
      wrap.appendChild(row);
    }
  }

  async function doImport() {
    const id = $('f-import-id').value.trim().toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(id)) {
      setError('import-error', '标识符应为 16 位十六进制。');
      return;
    }
    setError('import-error', null);
    const button = $('btn-do-import');
    button.disabled = true;
    button.textContent = '加载中…';
    try {
      const response = await fetch(`/api/chat/sync/${id}`);
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(response.status === 404 ? '记录不存在或已过期。' : `HTTP ${response.status}`);
      }
      let payload;
      try {
        payload = JSON.parse(result.data);
      } catch {
        throw new Error('云端记录内容无法解析。');
      }
      if (!Array.isArray(payload.messages)) throw new Error('云端记录缺少消息列表。');
      const chat = newChatObject();
      chat.title = (payload.title || '云端导入的对话') + '（导入）';
      chat.createdAt = result.createdAt || Date.now();
      chat.cloudId = id;
      chat.messages = payload.messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map((m) => ({
          role: m.role,
          content: m.content,
          usage: m.usage && typeof m.usage === 'object' ? m.usage : undefined,
          reasoning: typeof m.reasoning === 'string' ? m.reasoning : undefined,
          thinkMs: Number.isFinite(Number(m.thinkMs)) ? Number(m.thinkMs) : undefined,
          ms: Number.isFinite(Number(m.ms)) ? Number(m.ms) : undefined,
          at: Number.isFinite(Number(m.at)) ? Number(m.at) : undefined,
          model: typeof m.model === 'string' ? m.model : undefined,
          hidden: Boolean(m.hidden),
        }));
      state.chats.unshift(chat);
      state.currentId = chat.id;
      persistChats();
      renderChatList();
      renderMessages();
      $('import-modal').hidden = true;
      closeDrawer();
    } catch (error) {
      setError('import-error', `加载失败：${error.message}`);
    } finally {
      button.disabled = false;
      button.textContent = '加载';
    }
  }

  /* ---------------- 抽屉与弹窗 ---------------- */

  function openDrawer() {
    $('chat-sidebar').classList.add('is-open');
    $('chat-backdrop').hidden = false;
    $('btn-menu').setAttribute('aria-expanded', 'true');
  }

  function closeDrawer() {
    $('chat-sidebar').classList.remove('is-open');
    $('chat-backdrop').hidden = true;
    $('btn-menu').setAttribute('aria-expanded', 'false');
  }

  function clearLocalData() {
    if (!window.confirm('确定清空本地的全部聊天记录、连接设置与角色卡？云端已上传的记录不受影响。')) return;
    localStorage.removeItem(CHATS_KEY);
    localStorage.removeItem(SETTINGS_KEY);
    localStorage.removeItem(SYSTEM_KEY);
    localStorage.removeItem(CARDS_KEY);
    localStorage.removeItem(MODELINFO_KEY);
    state.chats = [];
    state.currentId = null;
    state.settings = null;
    state.models = [];
    state.system = { prompt: DEFAULT_SYSTEM_PROMPT, activeCardId: null };
    state.cards = [];
    state.modelInfo = {};
    state.pendingImages = [];
    renderAttachStrip();
    renderCardChip();
    renderChatList();
    renderMessages();
    renderModelLine();
    hideSettings();
    showSettings();
  }

  /* ---------------- 主题：与主站同一键，一键深浅切换 ---------------- */

  const THEME_KEY = 'tokenflow-theme';
  const MOON_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
  const SUN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';

  function readStoredTheme() {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === 'light' || saved === 'dark') return saved;
    } catch { /* 隐私模式可能不可用 */ }
    return 'auto';
  }

  function effectiveTheme() {
    const theme = document.documentElement.getAttribute('data-theme') || 'auto';
    if (theme === 'dark' || theme === 'light') return theme;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function renderThemeToggle() {
    const toggle = $('theme-toggle');
    const dark = effectiveTheme() === 'dark';
    toggle.innerHTML = dark ? SUN_SVG : MOON_SVG;
    const label = dark ? '切换到浅色模式' : '切换到深色模式';
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
  }

  function updateMetaThemeColor() {
    const meta = $('theme-color-meta');
    if (!meta) return;
    meta.setAttribute('content', effectiveTheme() === 'dark' ? '#10110d' : '#f0ebe1');
  }

  function applyTheme(theme, { persist = true } = {}) {
    const next = theme === 'light' || theme === 'dark' ? theme : 'auto';
    document.documentElement.setAttribute('data-theme', next);
    if (persist) {
      try { localStorage.setItem(THEME_KEY, next); } catch { /* 尽力而为 */ }
    }
    renderThemeToggle();
    updateMetaThemeColor();
  }

  function wireTheme() {
    applyTheme(readStoredTheme(), { persist: false });
    $('theme-toggle').addEventListener('click', () => {
      applyTheme(effectiveTheme() === 'dark' ? 'light' : 'dark');
    });
    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
        renderThemeToggle();
        updateMetaThemeColor();
      });
    }
    window.addEventListener('storage', (event) => {
      if (event.key === THEME_KEY) applyTheme(event.newValue || 'auto', { persist: false });
    });
  }

  /* ---------------- 事件接线与启动 ---------------- */

  function wire() {
    $('btn-new-chat').addEventListener('click', createChat);
    $('btn-settings').addEventListener('click', showSettings);
    $('btn-settings-close').addEventListener('click', hideSettings);
    $('chat-search').addEventListener('input', renderChatList);

    $('btn-share').addEventListener('click', () => {
      if (!currentChat()) createChat();
      $('share-result').hidden = true;
      setError('share-error', null);
      $('f-share-id').value = currentChat().cloudId || '';
      updateShareButtonLabel();
      renderShareHistory();
      $('share-modal').hidden = false;
    });
    $('f-share-id').addEventListener('input', updateShareButtonLabel);
    $('btn-usage').addEventListener('click', () => openUsageModal());
    $('btn-usage-close').addEventListener('click', () => { $('usage-modal').hidden = true; });
    $('btn-share-close').addEventListener('click', () => { $('share-modal').hidden = true; });
    $('btn-do-share').addEventListener('click', doShare);
    $('btn-copy-id').addEventListener('click', async () => {
      const id = $('share-id').textContent;
      try {
        await navigator.clipboard.writeText(id);
        $('btn-copy-id').textContent = '已复制';
        toast('分享标识符已复制');
      } catch {
        window.prompt('请手动复制标识符：', id);
      }
      setTimeout(() => { $('btn-copy-id').textContent = '复制'; }, 1500);
    });
    $('f-ttl').addEventListener('change', () => { clampTtlInput(); updateTtlPresetActive(); });
    for (const button of $('ttl-presets').querySelectorAll('button')) {
      button.addEventListener('click', () => {
        $('f-ttl').value = button.dataset.minutes;
        updateTtlPresetActive();
      });
    }

    $('btn-import').addEventListener('click', () => {
      setError('import-error', null);
      $('import-modal').hidden = false;
      $('f-import-id').focus();
    });
    $('btn-import-close').addEventListener('click', () => { $('import-modal').hidden = true; });
    $('btn-do-import').addEventListener('click', doImport);

    $('btn-fetch-models').addEventListener('click', fetchModels);
    $('f-model').addEventListener('change', updateModelMeta);
    $('f-protocol').addEventListener('change', () => {
      if (!$('f-baseurl').value.trim()) {
        $('f-baseurl').value = $('f-protocol').value === 'anthropic'
          ? 'https://api.anthropic.com'
          : $('f-protocol').value === 'gemini' ? 'https://generativelanguage.googleapis.com' : 'https://api.openai.com';
      }
    });
    $('btn-save-settings').addEventListener('click', saveSettingsForm);
    $('btn-clear-local').addEventListener('click', clearLocalData);
    for (const modal of ['settings-modal', 'share-modal', 'usage-modal', 'import-modal', 'cards-modal']) {
      $(modal).addEventListener('click', (event) => {
        if (event.target === $(modal)) $(modal).hidden = true;
      });
    }

    // —— 角色设定（System Prompt）——
    $('f-system').addEventListener('input', () => {
      // 手改即视为自定义（解除角色卡联动），防抖落盘。
      state.system.prompt = $('f-system').value;
      state.system.activeCardId = null;
      clearTimeout(state.systemSaveTimer);
      state.systemSaveTimer = setTimeout(persistSystem, 400);
      renderCardChip();
    });
    $('btn-system-reset').addEventListener('click', () => {
      syncSystemPrompt(DEFAULT_SYSTEM_PROMPT, null);
      renderCardList();
      toast('已恢复默认提示词');
    });
    $('btn-open-cards').addEventListener('click', () => {
      hideSettings();
      openCards();
    });

    // —— 角色卡 ——
    $('btn-cards').addEventListener('click', openCards);
    $('chip-card').addEventListener('click', openCards);
    $('btn-cards-close').addEventListener('click', () => { $('cards-modal').hidden = true; });
    $('btn-card-new').addEventListener('click', () => {
      editingCardId = null;
      $('f-card-name').value = '';
      $('f-card-prompt').value = '';
      setError('card-error', null);
      $('card-editor').hidden = false;
      $('f-card-name').focus();
    });
    $('btn-card-cancel').addEventListener('click', hideCardEditor);
    $('btn-card-save').addEventListener('click', saveCardEditor);
    $('f-card-cloud-id').addEventListener('input', updateCardCloudButton);
    $('btn-card-cloud-save').addEventListener('click', uploadCards);
    $('btn-card-cloud-load').addEventListener('click', downloadCards);
    $('f-card-ttl').addEventListener('change', () => {
      $('f-card-ttl').value = clampNumber($('f-card-ttl').value, 10, 10080, 10080);
    });
    $('btn-card-copy-id').addEventListener('click', async () => {
      const id = $('card-share-id').textContent;
      try {
        await navigator.clipboard.writeText(id);
        $('btn-card-copy-id').textContent = '已复制';
        toast('角色卡标识符已复制');
      } catch {
        window.prompt('请手动复制标识符：', id);
      }
      setTimeout(() => { $('btn-card-copy-id').textContent = '复制'; }, 1500);
    });

    $('chip-model').addEventListener('click', toggleModelMenu);

    $('chat-list').addEventListener('click', (event) => {
      const del = event.target.closest('.chat-list-del');
      const rename = event.target.closest('.chat-list-rename');
      const item = event.target.closest('.chat-list-item');
      if (!item) return;
      const id = item.dataset.chatId;
      if (del) {
        if (pendingDeleteId === id) {
          deleteChat(id);
        } else {
          pendingDeleteId = id;
          clearTimeout(pendingDeleteTimer);
          pendingDeleteTimer = setTimeout(() => {
            pendingDeleteId = null;
            renderChatList();
          }, 3000);
          renderChatList();
        }
        return;
      }
      if (rename) {
        renamingId = id;
        renderChatList();
        return;
      }
      cancelPendingDelete();
      openChat(id);
    });

    $('chat-messages').addEventListener('click', (event) => {
      const reasoningHead = event.target.closest('.chat-reasoning-head');
      if (reasoningHead) {
        // 原位开合：不重建消息流，grid-rows 过渡才能播出来。
        const section = reasoningHead.closest('.chat-reasoning');
        const key = reasoningHead.dataset.reasoningKey;
        if (key === 'streaming') {
          state.streamReasoningOpen = !state.streamReasoningOpen;
          renderStreamReasoning(section.parentElement.querySelector('.chat-msg-body'));
        } else {
          if (expandedReasoning.has(key)) expandedReasoning.delete(key);
          else expandedReasoning.add(key);
          const block = section.closest('.chat-msg');
          const message = currentChat()?.messages[Number(block?.dataset.msgIndex)];
          fillReasoning(section, message?.reasoning
            || section.querySelector('.chat-reasoning-text')?.textContent || '',
            key, message?.thinkMs || null, false);
        }
        return;
      }
      const collapseToggle = event.target.closest('.chat-collapse-toggle');
      if (collapseToggle) {
        const key = collapseToggle.dataset.collapseKey;
        if (expandedUserMessages.has(key)) expandedUserMessages.delete(key);
        else expandedUserMessages.add(key);
        renderMessages();
        return;
      }
      const chip = event.target.closest('.chat-usage-chip');
      if (chip) {
        openUsageModal(Number(chip.dataset.msgIndex));
        return;
      }
      if (event.target.closest('.chat-regen-btn')) regenerate();
      const userBubble = event.target.closest('.chat-msg-body.is-clickable');
      if (userBubble) {
        startEdit(Number(userBubble.dataset.editIndex));
      }
    });

    $('btn-scroll-down').addEventListener('click', () => scrollToEnd({ smooth: true }));
    $('chat-scroll').addEventListener('scroll', () => {
      // 用户上滑阅读时暂停自动跟随；回到接近底部则恢复。
      state.followBottom = nearBottom();
      updateScrollDownButton();
    }, { passive: true });

    const input = $('chat-input');
    input.addEventListener('input', autosizeInput);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        // 流式进行中：回车只换行，不打断生成（停止走发送键）。
        if (state.streaming) return;
        event.preventDefault();
        sendMessage();
      }
    });
    $('btn-send').addEventListener('click', sendMessage);
    $('chip-attach').addEventListener('click', () => $('file-image').click());
    $('file-image').addEventListener('change', () => {
      addPendingImages($('file-image').files);
      $('file-image').value = '';
    });
    input.addEventListener('paste', (event) => {
      const files = Array.from(event.clipboardData?.files || []).filter((f) => /^image\//.test(f.type));
      if (files.length) {
        event.preventDefault();
        addPendingImages(files);
      }
    });
    const inputWrap = document.querySelector('.chat-input-wrap');
    if (inputWrap) {
      inputWrap.addEventListener('dragover', (event) => {
        event.preventDefault();
        inputWrap.classList.add('is-dragover');
      });
      inputWrap.addEventListener('dragleave', () => inputWrap.classList.remove('is-dragover'));
      inputWrap.addEventListener('drop', (event) => {
        event.preventDefault();
        inputWrap.classList.remove('is-dragover');
        const files = Array.from(event.dataTransfer?.files || []).filter((f) => /^image\//.test(f.type));
        if (files.length) addPendingImages(files);
      });
    }

    // 侧栏折叠（桌面）/ 抽屉按钮（移动）与 icon rail 的统一入口。
    $('btn-menu').addEventListener('click', () => {
      if (isNarrowViewport()) {
        if ($('chat-sidebar').classList.contains('is-open')) closeDrawer();
        else openDrawer();
      } else {
        setSidebarCollapsed(!$('chat-app').classList.contains('is-side-collapsed'));
      }
    });
    $('chat-sidebar').addEventListener('click', (event) => {
      const action = event.target.closest('[data-action]')?.dataset.action;
      if (!action) return;
      if (action === 'collapse') setSidebarCollapsed(true);
      if (action === 'expand') setSidebarCollapsed(false);
      if (action === 'new') {
        setSidebarCollapsed(false);
        createChat();
      }
      if (action === 'search') {
        setSidebarCollapsed(false);
        setTimeout(() => $('chat-search').focus(), prefersReducedMotion() ? 0 : 220);
      }
      if (action === 'theme') applyTheme(effectiveTheme() === 'dark' ? 'light' : 'dark');
      if (action === 'settings') showSettings();
      if (action === 'cards') openCards();
    });
    $('chat-backdrop').addEventListener('click', closeDrawer);

    document.addEventListener('click', (event) => {
      const menu = $('model-menu');
      if (menu && !event.target.closest('#model-menu') && !event.target.closest('#chip-model')) {
        menu.remove();
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        hideSettings();
        $('share-modal').hidden = true;
        $('usage-modal').hidden = true;
        $('import-modal').hidden = true;
        $('cards-modal').hidden = true;
        $('model-menu')?.remove();
        closeDrawer();
      }
    });
  }

  /* ---------------- 空状态建议提示词 ---------------- */

  const SUGGESTIONS = [
    '用通俗的语言解释一下：API 代理和 token 记账是干什么的？',
    '帮我写一个 Python 脚本，把当前目录的图片按日期重命名',
    '把这句话翻译成英文并润色得更专业：这个方案落地成本很低',
  ];

  function renderSuggestions() {
    const wrap = $('chat-suggestions');
    if (!wrap || wrap.childElementCount) return;
    for (const text of SUGGESTIONS) {
      const chip = el('button', 'chat-suggestion');
      chip.type = 'button';
      chip.textContent = text;
      chip.addEventListener('click', () => {
        if (state.streaming) return;
        const input = $('chat-input');
        input.value = text;
        autosizeInput();
        sendMessage();
      });
      wrap.appendChild(chip);
    }
  }

  async function boot() {
    wireTheme();
    setSidebarCollapsed(initialSidebarCollapsed(), { persist: false });
    wire();
    renderChatList();
    renderMessages();
    renderModelLine();
    renderCardChip();
    renderAttachStrip();
    renderSuggestions();
    if (state.chats.length) {
      state.currentId = state.chats[0].id;
      renderChatList();
      renderMessages();
    }
    if (!state.settings) showSettings();
    // 纯客户端启动：不依赖 /api/config 或任何 TokenFlow 服务端接口。
  }

  boot();
})();
