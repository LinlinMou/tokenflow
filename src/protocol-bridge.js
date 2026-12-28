const PROTOCOLS = new Set(['occ', 'ors', 'ams', 'ggc']);

export function normalizeProtocol(value, fallback = null) {
  const protocol = String(value || '').toLowerCase();
  return PROTOCOLS.has(protocol) ? protocol : fallback;
}

export function protocolFromPath(pathname) {
  const path = String(pathname || '');
  if (/\/chat\/completions\/?$/i.test(path)) return { protocol: 'occ' };
  if (/\/responses\/?$/i.test(path)) return { protocol: 'ors' };
  if (/\/messages\/?$/i.test(path)) return { protocol: 'ams' };
  const gemini = /\/models\/([^/:]+):(generateContent|streamGenerateContent)\/?$/i.exec(path);
  if (gemini) return { protocol: 'ggc', model: decodeURIComponentSafe(gemini[1]), action: gemini[2] };
  return null;
}

function decodeURIComponentSafe(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function cloneObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

function geminiText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (typeof part?.text === 'string') return part.text;
      if (part?.type === 'text' && typeof part.text === 'string') return part.text;
      return '';
    }).join('');
  }
  if (typeof content?.text === 'string') return content.text;
  return '';
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = content.map((item) => {
    if (typeof item === 'string') return item;
    if (item?.type === 'text' || item?.type === 'input_text' || item?.type === 'output_text') {
      return { type: 'text', text: item.text || '' };
    }
    if (item?.type === 'image' || item?.type === 'input_image') {
      const source = item.source || item.image_url || item;
      if (source.type === 'base64' && source.data) {
        return { type: 'image_url', image_url: { url: `data:${source.media_type || 'image/jpeg'};base64,${source.data}` } };
      }
      const url = typeof source === 'string' ? source : source.url;
      return url ? { type: 'image_url', image_url: { url, detail: source.detail, mime_type: source.media_type } } : item;
    }
    return item;
  });
  if (parts.every((part) => typeof part === 'string' || part?.type === 'text')) {
    return parts.map((part) => typeof part === 'string' ? part : part.text).join('');
  }
  return parts;
}

function normalizeGeminiContent(parts) {
  const converted = [];
  for (const part of parts || []) {
    if (typeof part?.text === 'string') converted.push({ type: 'text', text: part.text });
    else if (part?.inlineData) converted.push({
      type: 'image_url',
      image_url: {
        url: `data:${part.inlineData.mimeType || 'image/jpeg'};base64,${part.inlineData.data || ''}`,
        mime_type: part.inlineData.mimeType,
      },
    });
    else if (part?.fileData) converted.push({
      type: 'image_url',
      image_url: { url: part.fileData.fileUri, mime_type: part.fileData.mimeType },
    });
  }
  if (converted.every((part) => part.type === 'text')) return converted.map((part) => part.text).join('');
  return converted;
}

function toOpenAiToolChoice(choice, source) {
  if (choice == null) return choice;
  if (source === 'ggc') {
    const config = choice.functionCallingConfig || choice;
    const mode = String(config.mode || 'AUTO').toUpperCase();
    if (mode === 'NONE') return 'none';
    if (mode === 'ANY') {
      const name = config.allowedFunctionNames?.[0];
      return name ? { type: 'function', function: { name } } : 'required';
    }
    return 'auto';
  }
  if (source === 'ams') {
    if (choice.type === 'tool' && choice.name) return { type: 'function', function: { name: choice.name } };
    if (choice.type === 'any') return 'required';
    if (choice.type === 'none') return 'none';
    return 'auto';
  }
  if (source === 'ors') {
    if (choice.type === 'function' && choice.name) return { type: 'function', function: { name: choice.name } };
    return choice;
  }
  return choice;
}

function fromOpenAiToolChoice(choice, target) {
  if (choice == null) return choice;
  const name = typeof choice === 'object' ? (choice.function?.name || choice.name) : null;
  const mode = typeof choice === 'string' ? choice.toLowerCase() : (name ? 'required' : 'auto');
  if (target === 'ors') {
    if (name) return { type: 'function', name };
    return ['none', 'auto', 'required'].includes(mode) ? mode : 'auto';
  }
  if (target === 'ams') {
    if (name) return { type: 'tool', name };
    if (mode === 'none') return { type: 'none' };
    if (mode === 'required') return { type: 'any' };
    return { type: 'auto' };
  }
  if (target === 'ggc') {
    const config = { mode: mode === 'none' ? 'NONE' : mode === 'required' ? 'ANY' : 'AUTO' };
    if (name) config.allowedFunctionNames = [name];
    return { functionCallingConfig: config };
  }
  return choice;
}

function toOpenAiTools(tools, source) {
  if (!Array.isArray(tools)) return tools;
  if (source === 'ors') {
    return tools.map((tool) => tool?.type === 'function'
      ? { type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters, strict: tool.strict } }
      : tool);
  }
  if (source === 'ams') {
    return tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool?.name,
        description: tool?.description,
        parameters: tool?.input_schema,
        ...(tool?.strict === undefined ? {} : { strict: tool.strict }),
      },
    }));
  }
  if (source === 'ggc') {
    return tools.flatMap((group) => (group?.functionDeclarations || []).map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    })));
  }
  return tools;
}

function toOpenAiMessages(input, source) {
  if (source === 'occ') return Array.isArray(input) ? input : [];
  if (source === 'ors') {
    if (typeof input === 'string') return [{ role: 'user', content: input }];
    if (!Array.isArray(input)) return [];
    const messages = [];
    for (const item of input) {
      if (typeof item === 'string') {
        messages.push({ role: 'user', content: item });
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'function_call') {
        messages.push({
          role: 'assistant',
          tool_calls: [{ id: item.call_id || item.id, type: 'function', function: { name: item.name, arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) } }],
        });
      } else if (item.type === 'function_call_output') {
        messages.push({ role: 'tool', tool_call_id: item.call_id, content: item.output ?? '' });
      } else if (item.type === 'reasoning') {
        const reasoning = (item.summary || []).map((part) => part?.text || '').join('');
        messages.push({ role: 'assistant', reasoning_content: reasoning, encrypted_content: item.encrypted_content });
      } else if (item.type === 'message' || item.role) {
        messages.push({ role: item.role || 'user', content: contentText(item.content) });
      } else {
        messages.push({ role: 'user', content: item });
      }
    }
    return messages;
  }
  if (source === 'ams') {
    if (!Array.isArray(input)) return [];
    const messages = [];
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      const blocks = Array.isArray(item.content) ? item.content : [{ type: 'text', text: item.content ?? '' }];
      const textParts = [];
      const toolCalls = [];
      const reasoning = [];
      for (const block of blocks) {
        if (block?.type === 'text') textParts.push(block.text || '');
        else if (block?.type === 'image') textParts.push(contentText([block])[0]);
        else if (block?.type === 'tool_use') {
          toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
        } else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') reasoning.push(block);
        else if (block?.type === 'tool_result') {
          messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '') });
        } else textParts.push(block);
      }
      const message = { role: item.role || 'user', content: textParts.length ? textParts : null };
      if (toolCalls.length) message.tool_calls = toolCalls;
      if (reasoning.length) message.reasoning_content = reasoning.map((block) => block.thinking || block.data || '').join('');
      if (message.content !== null || toolCalls.length || reasoning.length) messages.push(message);
    }
    return messages;
  }
  if (source === 'ggc') {
    if (!Array.isArray(input)) return [];
    return input.map((item) => {
      const role = item?.role === 'model' ? 'assistant' : (item?.role || 'user');
      const parts = Array.isArray(item?.parts) ? item.parts : [];
      const calls = [];
      const results = [];
      const reasoning = [];
      for (const part of parts) {
        if (typeof part?.text === 'string' && part.thought) reasoning.push(part.text);
        else if (part?.functionCall) calls.push({
          id: part.functionCall.id || `${part.functionCall.name || 'call'}-${calls.length}`,
          type: 'function',
          function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args ?? {}) },
        });
        else if (part?.functionResponse) results.push({ role: 'tool', tool_call_id: part.functionResponse.id, name: part.functionResponse.name, content: JSON.stringify(part.functionResponse.response ?? {}) });
      }
      const content = normalizeGeminiContent(parts.filter((part) => !part?.functionCall && !part?.functionResponse && !part?.thought));
      const message = { role, content: content || null };
      if (reasoning.length) message.reasoning_content = reasoning.join('');
      if (calls.length) message.tool_calls = calls;
      return [message, ...results];
    }).flat();
  }
  return [];
}

export function toOpenAiChatRequest(payload, sourceProtocol, { model = null } = {}) {
  const source = normalizeProtocol(sourceProtocol, 'occ');
  const input = cloneObject(payload);
  if (source === 'occ') return input;
  const output = { ...input };
  const messages = toOpenAiMessages(input.messages ?? input.input ?? input.contents, source);
  if (source === 'ors') {
    delete output.input;
    delete output.output;
    delete output.instructions;
    if (input.instructions && !messages.some((message) => ['system', 'developer'].includes(message.role))) {
      messages.unshift({ role: 'system', content: input.instructions });
    }
    if (input.max_output_tokens != null && output.max_completion_tokens == null) output.max_completion_tokens = input.max_output_tokens;
    delete output.max_output_tokens;
  } else if (source === 'ams') {
    delete output.system;
    delete output.thinking;
    if (input.system != null) messages.unshift({ role: 'system', content: contentText(input.system) });
    if (input.max_tokens != null) output.max_tokens = input.max_tokens;
    if (input.stop_sequences != null && output.stop == null) output.stop = input.stop_sequences;
    if (input.thinking && output.reasoning == null) output.reasoning = input.thinking;
    if (input.thinking?.type === 'enabled' && output.reasoning_effort == null) output.reasoning_effort = 'high';
  } else if (source === 'ggc') {
    delete output.contents;
    delete output.systemInstruction;
    delete output.generationConfig;
    delete output.model;
    delete output.toolConfig;
    const generation = cloneObject(input.generationConfig);
    if (generation.maxOutputTokens != null) output.max_tokens = generation.maxOutputTokens;
    if (generation.temperature != null) output.temperature = generation.temperature;
    if (generation.topP != null) output.top_p = generation.topP;
    if (generation.stopSequences != null) output.stop = generation.stopSequences;
    if (generation.thinkingConfig) {
      output.reasoning = generation.thinkingConfig;
      if (generation.thinkingConfig.thinkingLevel && output.reasoning_effort == null) output.reasoning_effort = generation.thinkingConfig.thinkingLevel.toLowerCase();
    }
    if (input.systemInstruction) messages.unshift({ role: 'system', content: geminiText(input.systemInstruction.parts || input.systemInstruction) });
    if (input.model && !output.model) output.model = input.model;
    if (input.tools) output.tools = toOpenAiTools(input.tools, 'ggc');
  }
  output.messages = messages;
  if (input.tools && source !== 'ggc') output.tools = toOpenAiTools(input.tools, source);
  const sourceToolChoice = input.tool_choice ?? (source === 'ggc' ? input.toolConfig : null);
  if (sourceToolChoice != null) output.tool_choice = toOpenAiToolChoice(sourceToolChoice, source);
  else delete output.tool_choice;
  if (model && !output.model) output.model = model;
  return output;
}

function toResponsesInput(messages) {
  const input = [];
  let instructions = null;
  for (const message of messages || []) {
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'system' || message.role === 'developer') {
      instructions = [instructions, contentText(message.content)].filter(Boolean).join('\n');
    } else if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: message.content ?? '' });
    } else {
      if (message.content != null) input.push({ type: 'message', role: message.role || 'user', content: contentText(message.content) });
      for (const call of message.tool_calls || []) input.push({ type: 'function_call', call_id: call.id, name: call.function?.name, arguments: call.function?.arguments || '{}' });
    }
  }
  return { input, instructions };
}

function toAnthropicImage(item) {
  const url = item?.image_url?.url || '';
  const data = /^data:([^;,]+)?;base64,([\s\S]*)$/i.exec(url);
  if (data) return {
    type: 'image',
    source: { type: 'base64', media_type: data[1] || item.image_url?.mime_type || 'image/jpeg', data: data[2] },
  };
  return { type: 'image', source: { type: 'url', url, media_type: item?.image_url?.mime_type } };
}

function toAnthropicTools(tools) {
  if (!Array.isArray(tools)) return tools;
  return tools.map((tool) => tool?.type === 'function'
    ? { name: tool.function?.name, description: tool.function?.description, input_schema: tool.function?.parameters || { type: 'object', properties: {} } }
    : tool);
}

function toGeminiContents(messages) {
  const contents = [];
  let systemInstruction = null;
  const toolNames = new Map();
  const toolNameById = new Map();
  for (const message of messages || []) {
    for (const call of message?.tool_calls || []) {
      if (call?.id && call.function?.name) {
        toolNames.set(call.id, call.function.name);
        toolNameById.set(call.id, call.function.name);
      }
    }
  }
  for (const message of messages || []) {
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'system' || message.role === 'developer') {
      systemInstruction = systemInstruction || { parts: [] };
      systemInstruction.parts.push({ text: String(contentText(message.content) || '') });
      continue;
    }
    if (message.role === 'tool') {
      contents.push({ role: 'user', parts: [{ functionResponse: { id: message.tool_call_id, name: toolNames.get(message.tool_call_id) || toolNameById.get(message.tool_call_id) || message.name, response: { content: message.content ?? '' } } }] });
      continue;
    }
    const parts = [];
    if (typeof message.content === 'string') parts.push({ text: message.content });
    else if (Array.isArray(message.content)) {
      for (const item of message.content) {
        if (typeof item === 'string') parts.push({ text: item });
        else if (item?.type === 'image_url') {
          const url = item.image_url?.url || '';
          const dataUrl = /^data:([^;,]+)?;base64,([\s\S]*)$/i.exec(url);
          if (dataUrl) parts.push({ inlineData: { mimeType: dataUrl[1] || item.image_url?.mime_type || 'image/jpeg', data: dataUrl[2] } });
          else parts.push({ fileData: { fileUri: url, mimeType: item.image_url?.mime_type } });
        }
        else if (item?.type === 'text') parts.push({ text: item.text || '' });
        else parts.push(item);
      }
    }
    for (const call of message.tool_calls || []) {
      let args = {};
      try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = { raw: call.function?.arguments }; }
      parts.push({ functionCall: { id: call.id, name: call.function?.name, args } });
    }
    contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts });
  }
  return { contents, systemInstruction };
}

export function fromOpenAiChatRequest(payload, targetProtocol, { model = null, streaming = false } = {}) {
  const target = normalizeProtocol(targetProtocol, 'occ');
  const input = cloneObject(payload);
  if (target === 'occ') {
    if (model && !input.model) input.model = model;
    if (streaming) input.stream = true;
    return input;
  }
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const output = { ...input };
  delete output.messages;
  delete output.stream;
  delete output.stream_options;
  delete output.tool_choice;
  if (target === 'ors') {
    if (streaming) output.stream = true;
    if (input.tool_choice != null) output.tool_choice = fromOpenAiToolChoice(input.tool_choice, target);
    else delete output.tool_choice;
    const converted = toResponsesInput(messages);
    output.input = converted.input;
    if (converted.instructions) output.instructions = converted.instructions;
    output.tools = Array.isArray(input.tools) ? input.tools.map((tool) => tool?.type === 'function'
      ? { type: 'function', name: tool.function?.name, description: tool.function?.description, parameters: tool.function?.parameters, strict: tool.function?.strict }
      : tool) : input.tools;
    if (input.max_completion_tokens != null || input.max_tokens != null) output.max_output_tokens = input.max_completion_tokens ?? input.max_tokens;
    delete output.max_tokens;
    delete output.max_completion_tokens;
    if (input.response_format && output.text == null) output.text = { format: input.response_format };
    delete output.response_format;
  } else if (target === 'ams') {
    if (streaming) output.stream = true;
    if (input.tool_choice != null) output.tool_choice = fromOpenAiToolChoice(input.tool_choice, target);
    else delete output.tool_choice;
    const system = messages.filter((message) => ['system', 'developer'].includes(message?.role)).map((message) => contentText(message.content)).filter(Boolean).join('\n');
    if (input.stop != null) output.stop_sequences = Array.isArray(input.stop) ? input.stop : [input.stop];
    delete output.stop;
    delete output.response_format;
    output.system = system || undefined;
    output.messages = messages.filter((message) => !['system', 'developer'].includes(message?.role)).map((message) => {
      if (message?.role === 'tool') return { role: 'user', content: [{ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content ?? '' }] };
      const content = [];
      if (typeof message?.content === 'string' && message.content) content.push({ type: 'text', text: message.content });
      else if (Array.isArray(message?.content)) content.push(...message.content.map((item) => item?.type === 'image_url'
        ? toAnthropicImage(item)
        : item?.type === 'text' ? { type: 'text', text: item.text || '' } : item));
      for (const call of message?.tool_calls || []) {
        let args = {};
        try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = { raw: call.function?.arguments }; }
        content.push({ type: 'tool_use', id: call.id, name: call.function?.name, input: args });
      }
      if (message?.reasoning_content) content.unshift({ type: 'thinking', thinking: message.reasoning_content });
      return { role: message?.role === 'assistant' ? 'assistant' : 'user', content };
    });
    output.tools = toAnthropicTools(input.tools);
    output.max_tokens = input.max_tokens ?? input.max_completion_tokens ?? 4096;
    delete output.max_completion_tokens;
    delete output.reasoning_effort;
  } else if (target === 'ggc') {
    if (input.tool_choice != null) output.toolConfig = fromOpenAiToolChoice(input.tool_choice, target);
    else delete output.toolConfig;
    const converted = toGeminiContents(messages);
    output.contents = converted.contents;
    if (converted.systemInstruction) output.systemInstruction = converted.systemInstruction;
    const generationConfig = cloneObject(input.generationConfig);
    if (input.max_tokens != null || input.max_completion_tokens != null) generationConfig.maxOutputTokens = input.max_completion_tokens ?? input.max_tokens;
    if (input.temperature != null) generationConfig.temperature = input.temperature;
    if (input.top_p != null) generationConfig.topP = input.top_p;
    if (input.stop != null) generationConfig.stopSequences = Array.isArray(input.stop) ? input.stop : [input.stop];
    if (input.response_format && generationConfig.responseMimeType == null) generationConfig.responseMimeType = input.response_format.type === 'json_object' ? 'application/json' : undefined;
    if (generationConfig.thinkingConfig == null && input.reasoning_effort) {
      generationConfig.thinkingConfig = { thinkingLevel: String(input.reasoning_effort).toUpperCase() };
    }
    if (Object.keys(generationConfig).length) output.generationConfig = generationConfig;
    if (Array.isArray(input.tools)) output.tools = [{ functionDeclarations: input.tools.filter((tool) => tool?.type === 'function').map((tool) => ({ name: tool.function?.name, description: tool.function?.description, parameters: tool.function?.parameters })) }];
    delete output.model;
    delete output.tool_choice;
    delete output.max_tokens;
    delete output.max_completion_tokens;
    delete output.temperature;
    delete output.top_p;
    delete output.stop;
    delete output.reasoning_effort;
    delete output.response_format;
  }
  return output;
}

function usageFrom(value, protocol) {
  if (protocol === 'ams') {
    const baseInput = Number(value?.input_tokens) || 0;
    const cacheRead = Number(value?.cache_read_input_tokens) || 0;
    const cacheWrite = Number(value?.cache_creation_input_tokens) || 0;
    const promptTotal = baseInput + cacheRead + cacheWrite;
    return {
      prompt_tokens: promptTotal,
      completion_tokens: value?.output_tokens,
      total_tokens: promptTotal + (Number(value?.output_tokens) || 0),
      prompt_tokens_details: { cached_tokens: cacheRead },
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheWrite,
    };
  }
  if (protocol === 'ors') return {
    prompt_tokens: value?.input_tokens,
    completion_tokens: value?.output_tokens,
    total_tokens: (Number(value?.input_tokens) || 0) + (Number(value?.output_tokens) || 0),
    prompt_tokens_details: { cached_tokens: value?.input_tokens_details?.cached_tokens },
    completion_tokens_details: { reasoning_tokens: value?.output_tokens_details?.reasoning_tokens },
  };
  if (protocol === 'ggc') return {
    prompt_tokens: value?.promptTokenCount,
    completion_tokens: value?.candidatesTokenCount,
    total_tokens: value?.totalTokenCount,
    prompt_tokens_details: { cached_tokens: value?.cachedContentTokenCount },
    completion_tokens_details: { reasoning_tokens: value?.thoughtsTokenCount },
  };
  return value || {};
}

function responseToOpenAi(payload, protocol, fallbackModel = null) {
  const input = cloneObject(payload);
  if (protocol === 'occ') return input;
  let content = '';
  let reasoning = '';
  const toolCalls = [];
  let model = input.model || input.modelVersion || fallbackModel;
  let usage = {};
  let finishReason = 'stop';
  if (protocol === 'ors') {
    const output = Array.isArray(input.output) ? input.output : [];
    for (const item of output) {
      if (item?.type === 'message') {
        for (const part of item.content || []) {
          if (part?.type === 'output_text' || part?.type === 'text') content += part.text || '';
          if (part?.type === 'refusal') content += part.refusal || '';
        }
      } else if (item?.type === 'reasoning') {
        reasoning += (item.summary || []).map((part) => part.text || '').join('');
      } else if (item?.type === 'function_call') {
        toolCalls.push({ id: item.call_id || item.id, type: 'function', function: { name: item.name, arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) } });
      }
    }
    content ||= input.output_text || '';
    usage = usageFrom(input.usage, 'ors');
    model = input.model || fallbackModel;
    finishReason = input.status === 'incomplete' ? 'length' : 'stop';
  } else if (protocol === 'ams') {
    const blocks = Array.isArray(input.content) ? input.content : [];
    for (const block of blocks) {
      if (block?.type === 'text') content += block.text || '';
      else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') reasoning += block.thinking || block.data || '';
      else if (block?.type === 'tool_use') toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
    }
    usage = usageFrom(input.usage, 'ams');
    finishReason = input.stop_reason === 'max_tokens' ? 'length' : (toolCalls.length ? 'tool_calls' : 'stop');
  } else if (protocol === 'ggc') {
    const candidate = input.candidates?.[0] || {};
    for (const part of candidate.content?.parts || []) {
      if (typeof part?.text === 'string') {
        if (part.thought) reasoning += part.text;
        else content += part.text;
      } else if (part?.functionCall) {
        toolCalls.push({ id: part.functionCall.id || `call_${toolCalls.length}`, type: 'function', function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args ?? {}) } });
      }
    }
    usage = usageFrom(input.usageMetadata, 'ggc');
    model = input.modelVersion || fallbackModel;
    finishReason = candidate.finishReason === 'MAX_TOKENS' ? 'length' : (toolCalls.length ? 'tool_calls' : 'stop');
  }
  const message = { role: 'assistant', content: content || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    ...input,
    id: input.id || input.response_id || `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  };
}

export function fromOpenAiChatResponse(payload, targetProtocol, fallbackModel = null) {
  const target = normalizeProtocol(targetProtocol, 'occ');
  const input = cloneObject(payload);
  if (target === 'occ') return input;
  const choice = input.choices?.[0] || {};
  const message = choice.message || choice.delta || {};
  const content = typeof message.content === 'string' ? message.content : contentText(message.content);
  const reasoning = message.reasoning_content || message.reasoning || '';
  const model = input.model || fallbackModel;
  const usage = input.usage || {};
  const calls = (message.tool_calls || []).map((call) => {
    let args = {};
    try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = { raw: call.function?.arguments }; }
    return { id: call.id, name: call.function?.name, args };
  });
  if (target === 'ors') {
    const output = [];
    if (reasoning) output.push({ type: 'reasoning', id: `${input.id || 'resp'}_reasoning`, summary: [{ type: 'summary_text', text: reasoning }] });
    if (content) output.push({ type: 'message', id: `${input.id || 'resp'}_msg`, role: 'assistant', content: [{ type: 'output_text', text: content, annotations: [] }] });
    for (const call of message.tool_calls || []) output.push({ type: 'function_call', call_id: call.id, name: call.function?.name, arguments: call.function?.arguments || '{}' });
    return {
      ...input,
      id: input.id || `resp_${Date.now()}`,
      object: 'response', status: 'completed', model,
      output,
      output_text: content,
      usage: {
        input_tokens: Math.max(0, (Number(usage.prompt_tokens ?? usage.input_tokens) || 0)
          - (Number(usage.prompt_tokens_details?.cached_tokens) || 0)
          - (Number(usage.cache_creation_input_tokens) || 0)),
        output_tokens: usage.completion_tokens ?? usage.output_tokens ?? 0,
        total_tokens: usage.total_tokens ?? 0,
        input_tokens_details: { cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0 },
        output_tokens_details: { reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? 0 },
      },
    };
  }
  if (target === 'ams') {
    const blocks = [];
    if (reasoning) blocks.push({ type: 'thinking', thinking: reasoning });
    if (content) blocks.push({ type: 'text', text: content });
    for (const call of calls) blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
    return {
      ...input,
      id: input.id || `msg_${Date.now()}`, type: 'message', role: 'assistant', model,
      content: blocks,
      stop_reason: choice.finish_reason === 'length' ? 'max_tokens' : (calls.length ? 'tool_use' : 'end_turn'),
      stop_sequence: null,
      usage: {
        input_tokens: Math.max(0, (Number(usage.prompt_tokens ?? usage.input_tokens) || 0)
          - (Number(usage.prompt_tokens_details?.cached_tokens) || 0)
          - (Number(usage.cache_creation_input_tokens) || 0)),
        output_tokens: usage.completion_tokens ?? usage.output_tokens ?? 0,
        cache_read_input_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
        cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
      },
    };
  }
  if (target === 'ggc') {
    const parts = [];
    if (reasoning) parts.push({ text: reasoning, thought: true });
    if (content) parts.push({ text: content });
    for (const call of calls) parts.push({ functionCall: { id: call.id, name: call.name, args: call.args } });
    return {
      ...input,
      modelVersion: model,
      candidates: [{ content: { role: 'model', parts }, finishReason: choice.finish_reason === 'length' ? 'MAX_TOKENS' : 'STOP' }],
      usageMetadata: {
        promptTokenCount: usage.prompt_tokens ?? usage.input_tokens ?? 0,
        candidatesTokenCount: usage.completion_tokens ?? usage.output_tokens ?? 0,
        totalTokenCount: usage.total_tokens ?? 0,
        cachedContentTokenCount: usage.prompt_tokens_details?.cached_tokens ?? 0,
        thoughtsTokenCount: usage.completion_tokens_details?.reasoning_tokens ?? 0,
      },
    };
  }
  return input;
}

export function convertProtocolResponse(payload, sourceProtocol, targetProtocol, fallbackModel = null) {
  const source = normalizeProtocol(sourceProtocol, 'occ');
  const target = normalizeProtocol(targetProtocol, 'occ');
  if (source === target) return payload;
  const chat = responseToOpenAi(payload, source, fallbackModel);
  return fromOpenAiChatResponse(chat, target, fallbackModel);
}

export function convertProtocolResponseToSse(payload, sourceProtocol, targetProtocol, fallbackModel = null) {
  const chat = responseToOpenAi(payload, sourceProtocol, fallbackModel);
  const choice = chat.choices?.[0] || {};
  const message = choice.message || {};
  const bridge = createSseProtocolBridge('occ', targetProtocol, chat.model || fallbackModel);
  const chunk = {
    id: chat.id,
    object: 'chat.completion.chunk',
    model: chat.model || fallbackModel,
    choices: [{
      index: 0,
      delta: {
        ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}),
        ...(message.content ? { content: message.content } : {}),
        ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
      },
      finish_reason: choice.finish_reason || (message.tool_calls?.length ? 'tool_calls' : 'stop'),
    }],
    usage: chat.usage,
  };
  const first = bridge.push(Buffer.from(`data: ${JSON.stringify(chunk)}\n\n`));
  const last = bridge.finish();
  return Buffer.concat([first || Buffer.alloc(0), last || Buffer.alloc(0)]);
}

function extractStreamDelta(value, protocol) {
  const result = { text: '', reasoning: '', toolCalls: [], done: false, usage: null, id: null, model: null };
  if (protocol === 'occ') {
    const choice = value?.choices?.[0];
    const delta = choice?.delta || {};
    result.text = typeof delta.content === 'string' ? delta.content : '';
    result.reasoning = delta.reasoning_content || delta.reasoning || '';
    result.toolCalls = delta.tool_calls || [];
    result.done = choice?.finish_reason != null || value?.choices?.length === 0;
    result.finishReason = choice?.finish_reason || null;
    result.usage = value?.usage || null;
    result.id = value?.id;
    result.model = value?.model;
  } else if (protocol === 'ors') {
    const type = value?.type || '';
    result.text = type === 'response.output_text.delta' ? (value.delta || '') : '';
    result.reasoning = /reasoning.*\.delta/.test(type) ? (value.delta || '') : '';
    if (type === 'response.output_item.added' && value.item?.type === 'function_call') {
      result.toolCalls = [{ index: value.output_index || 0, id: value.item.call_id || value.item.id, function: { name: value.item.name, arguments: '' } }];
    } else if (type === 'response.function_call_arguments.delta') {
      result.toolCalls = [{ index: value.output_index || 0, id: value.item_id, function: { arguments: value.delta || '' } }];
    } else if (type === 'response.function_call_arguments.done') {
      result.toolCalls = [{
        index: value.output_index || 0,
        id: value.item_id,
        snapshot: true,
        function: { arguments: value.arguments || '' },
      }];
    }
    result.done = type === 'response.completed' || type === 'response.failed';
    result.finishReason = value?.response?.status === 'incomplete' ? 'length' : (type === 'response.failed' ? 'error' : null);
    result.usage = value?.response?.usage || null;
    result.id = value?.response?.id || value?.item_id;
    result.model = value?.response?.model;
  } else if (protocol === 'ams') {
    const type = value?.type || '';
    if (type === 'content_block_start' && value.content_block?.type === 'tool_use') {
      result.toolCalls = [{ index: value.index || 0, id: value.content_block.id, type: 'function', function: { name: value.content_block.name, arguments: '' } }];
    } else if (type === 'content_block_delta') {
      if (value.delta?.type === 'text_delta') result.text = value.delta.text || '';
      if (value.delta?.type === 'thinking_delta') result.reasoning = value.delta.thinking || '';
      if (value.delta?.type === 'input_json_delta') result.toolCalls = [{ index: value.index || 0, function: { arguments: value.delta.partial_json || '' } }];
    }
    result.done = type === 'message_stop';
    result.finishReason = value?.delta?.stop_reason || null;
    result.usage = value?.message?.usage || value?.usage || null;
    result.id = value?.message?.id;
    result.model = value?.message?.model;
  } else if (protocol === 'ggc') {
    const candidate = value?.candidates?.[0];
    for (const part of candidate?.content?.parts || []) {
      if (typeof part?.text === 'string') {
        if (part.thought) result.reasoning += part.text;
        else result.text += part.text;
      }
      if (part?.functionCall) result.toolCalls.push({
        index: result.toolCalls.length,
        id: part.functionCall.id,
        type: 'function',
        function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args || {}) },
      });
    }
    result.done = Boolean(candidate?.finishReason);
    result.finishReason = candidate?.finishReason === 'MAX_TOKENS' ? 'length' : (candidate?.finishReason ? 'stop' : null);
    result.usage = value?.usageMetadata || null;
    result.model = value?.modelVersion;
  }
  return result;
}

export function createSseProtocolBridge(sourceProtocol, targetProtocol, fallbackModel = null, { sourceFormat = 'sse' } = {}) {
  const source = normalizeProtocol(sourceProtocol, 'occ');
  const target = normalizeProtocol(targetProtocol, 'occ');
  const decoder = new TextDecoder();
  let buffer = '';
  let id = `bridge-${Date.now()}`;
  let model = fallbackModel;
  let outputText = '';
  let outputReasoning = '';
  let usage = null;
  let anthropicStarted = false;
  let responseStarted = false;
  let finished = false;
  let lastFinishReason = null;
  let amsFinishReason = 'end_turn';
  let outputTokens = 0;
  let inputTokens = 0;
  let nextAnthropicBlock = 0;
  const anthropicBlocks = new Map();
  const toolStates = new Map();
  const responseToolsStarted = new Set();
  const geminiToolsEmitted = new Set();
  const sourceNdjson = sourceFormat === 'ndjson';

  const frame = (value, event = null) => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(value)}\n\n`;
  function anthropicBlock(key, type, startValue = {}) {
    let block = anthropicBlocks.get(key);
    let out = '';
    if (!block) {
      block = { index: nextAnthropicBlock++, type };
      anthropicBlocks.set(key, block);
      const contentBlock = type === 'tool_use'
        ? { type, id: startValue.id, name: startValue.name, input: {} }
        : type === 'thinking' ? { type, thinking: '' } : { type, text: '' };
      out = frame({ type: 'content_block_start', index: block.index, content_block: contentBlock }, 'content_block_start');
    }
    return { block, out };
  }
  function convertEvent(data) {
    if (data.trim() === '[DONE]') return finishFrames();
    let value;
    try { value = JSON.parse(data); } catch { return `data: ${data}\n\n`; }
    const delta = extractStreamDelta(value, source);
    id = delta.id || id;
    model = delta.model || model;
    if (delta.usage) {
      usage = delta.usage;
      const normalizedUsage = usageFrom(usage, source);
      inputTokens = normalizedUsage.prompt_tokens ?? inputTokens;
      outputTokens = normalizedUsage.completion_tokens ?? outputTokens;
    }
    outputText += delta.text;
    outputReasoning += delta.reasoning;
    if (delta.finishReason) lastFinishReason = delta.finishReason;
    if (delta.finishReason === 'length' || delta.finishReason === 'max_tokens') amsFinishReason = 'max_tokens';
    if (delta.finishReason === 'error') amsFinishReason = 'refusal';
    const normalizedTools = delta.toolCalls.map((call, index) => {
      const key = call.index ?? index;
      const state = toolStates.get(key) || { index: key, id: call.id || `call_${key}`, name: '', arguments: '' };
      if (call.id) state.id = call.id;
      if (call.function?.name) state.name = call.function.name;
      if (call.function?.arguments) {
        state.arguments = call.snapshot ? call.function.arguments : state.arguments + call.function.arguments;
      }
      toolStates.set(key, state);
      return { ...call, index: key, id: state.id, function: { ...call.function, name: call.function?.name || state.name, arguments: call.function?.arguments || '' } };
    });
    if (source === target) {
      return frame(value, value?.type && target === 'ams' ? value.type : null);
    }
    const incrementalTools = normalizedTools.filter((call) => !call.snapshot);
    if (target === 'occ') {
      if (!delta.text && !delta.reasoning && !incrementalTools.length && !delta.done && !delta.usage) return '';
      const toolCalls = incrementalTools.map((call, index) => ({
      index: call.index ?? index,
      ...(call.id ? { id: call.id } : {}),
      ...(call.type ? { type: call.type } : {}),
      ...(call.function?.name ? { function: { name: call.function.name } } : {}),
      ...(call.function?.arguments ? { function: { ...(call.function?.name ? { name: call.function.name } : {}), arguments: call.function.arguments } } : {}),
    }));
      const part = { id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { ...(delta.reasoning ? { reasoning_content: delta.reasoning } : {}), ...(delta.text ? { content: delta.text } : {}), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: null }] };
      if (delta.usage) part.usage = usageFrom(delta.usage, source);
      if (delta.done) return '';
      return frame(part);
    }
    if (target === 'ams') {
      let out = '';
      if (!anthropicStarted) {
        anthropicStarted = true;
        out += frame({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: outputTokens } } }, 'message_start');
      }
      if (delta.reasoning) {
        const opened = anthropicBlock('reasoning', 'thinking');
        out += opened.out;
        out += frame({ type: 'content_block_delta', index: opened.block.index, delta: { type: 'thinking_delta', thinking: delta.reasoning } }, 'content_block_delta');
      }
      if (delta.text) {
        const opened = anthropicBlock('text', 'text');
        out += opened.out;
        out += frame({ type: 'content_block_delta', index: opened.block.index, delta: { type: 'text_delta', text: delta.text } }, 'content_block_delta');
      }
      for (const call of incrementalTools) {
        const state = toolStates.get(call.index);
        const opened = anthropicBlock(`tool:${call.index}`, 'tool_use', { id: state.id, name: state.name });
        out += opened.out;
        if (call.function?.arguments) out += frame({ type: 'content_block_delta', index: opened.block.index, delta: { type: 'input_json_delta', partial_json: call.function.arguments } }, 'content_block_delta');
      }
      if (delta.done) amsFinishReason = delta.finishReason === 'length' || delta.finishReason === 'max_tokens'
        ? 'max_tokens'
        : delta.finishReason === 'tool_calls' || delta.finishReason === 'tool_use' ? 'tool_use' : amsFinishReason;
      return out;
    }
    if (target === 'ors') {
      let out = '';
      if (!responseStarted) {
        responseStarted = true;
        out += frame({ type: 'response.created', response: { id, object: 'response', status: 'in_progress', model, output: [] } }, 'response.created');
      }
      if (delta.text) out += frame({ type: 'response.output_text.delta', item_id: `${id}_msg`, output_index: 0, content_index: 0, delta: delta.text }, 'response.output_text.delta');
      if (delta.reasoning) out += frame({ type: 'response.reasoning_summary_text.delta', item_id: `${id}_reason`, output_index: 0, summary_index: 0, delta: delta.reasoning }, 'response.reasoning_summary_text.delta');
      for (const call of incrementalTools) {
        const state = toolStates.get(call.index);
        if (!responseToolsStarted.has(call.index)) {
          responseToolsStarted.add(call.index);
          out += frame({ type: 'response.output_item.added', output_index: call.index + 1, item: { id: state.id, call_id: state.id, type: 'function_call', name: state.name, arguments: '' } }, 'response.output_item.added');
        }
        if (call.function?.arguments) out += frame({ type: 'response.function_call_arguments.delta', item_id: state.id, output_index: call.index + 1, delta: call.function.arguments }, 'response.function_call_arguments.delta');
      }
      return out;
    }
    if (target === 'ggc') {
      const parts = [];
      if (delta.reasoning) parts.push({ text: delta.reasoning, thought: true });
      if (delta.text) parts.push({ text: delta.text });
      if (delta.done) {
        for (const state of toolStates.values()) {
          if (geminiToolsEmitted.has(state.index)) continue;
          geminiToolsEmitted.add(state.index);
          let args = {};
          try { args = JSON.parse(state.arguments || '{}'); } catch { args = { raw: state.arguments }; }
          parts.push({ functionCall: { id: state.id, name: state.name, args } });
        }
      }
      return parts.length || delta.done ? frame({ candidates: [{ content: { role: 'model', parts }, ...(delta.done ? { finishReason: delta.finishReason === 'length' ? 'MAX_TOKENS' : 'STOP' } : {}) }], ...(delta.usage ? { usageMetadata: usageFrom(delta.usage, source) } : {}) }) : '';
    }
    return frame(value);
  }

  function finishFrames(finishReason = lastFinishReason) {
    if (finished) return '';
    finished = true;
    if (target === 'occ') {
      if (source === 'occ') return 'data: [DONE]\n\n';
      const reason = finishReason === 'length' || finishReason === 'max_tokens' ? 'length'
        : finishReason === 'tool_use' || finishReason === 'tool_calls' || toolStates.size ? 'tool_calls' : 'stop';
      return frame({ id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: reason }] }) + 'data: [DONE]\n\n';
    }
    if (target === 'ams') {
      let out = '';
      if (!anthropicStarted) out += frame({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: outputTokens } } }, 'message_start');
      for (const block of anthropicBlocks.values()) out += frame({ type: 'content_block_stop', index: block.index }, 'content_block_stop');
      const stopReason = finishReason === 'length' || finishReason === 'max_tokens' ? 'max_tokens'
        : finishReason === 'tool_calls' || finishReason === 'tool_use' || toolStates.size ? 'tool_use'
          : finishReason === 'error' || finishReason === 'refusal' ? 'refusal' : amsFinishReason;
      out += frame({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens } }, 'message_delta');
      out += frame({ type: 'message_stop' }, 'message_stop');
      return out;
    }
    if (target === 'ors') {
      if (!responseStarted) return '';
      const output = [];
      if (outputReasoning) output.push({ type: 'reasoning', id: `${id}_reason`, summary: [{ type: 'summary_text', text: outputReasoning }] });
      if (outputText) output.push({ type: 'message', id: `${id}_msg`, role: 'assistant', content: [{ type: 'output_text', text: outputText, annotations: [] }] });
      for (const state of toolStates.values()) output.push({ type: 'function_call', id: state.id, call_id: state.id, name: state.name, arguments: state.arguments });
      return frame({ type: 'response.completed', response: { id, object: 'response', status: finishReason === 'error' ? 'failed' : 'completed', model, output, output_text: outputText, usage: usage ? usageFrom(usage, source) : undefined } }, 'response.completed');
    }
    return '';
  }

  function drain(final = false) {
    let output = '';
    if (sourceNdjson) {
      while (true) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline).replace(/\r$/, '').trim();
        buffer = buffer.slice(newline + 1);
        if (line) output += convertEvent(line);
      }
      if (final && buffer.trim()) {
        output += convertEvent(buffer.trim());
        buffer = '';
      }
      return output ? Buffer.from(output) : null;
    }
    while (true) {
      const separator = /\r?\n\r?\n/.exec(buffer);
      if (!separator) break;
      const event = buffer.slice(0, separator.index);
      buffer = buffer.slice(separator.index + separator[0].length);
      const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
      if (data) output += convertEvent(data);
    }
    if (final && buffer.trim()) {
      const data = buffer.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
      if (data) output += convertEvent(data);
      buffer = '';
    }
    return output ? Buffer.from(output) : null;
  }

  return {
    push(chunk) {
      buffer += decoder.decode(chunk, { stream: true });
      return drain(false);
    },
    finish() {
      buffer += decoder.decode();
      const tail = drain(true);
      const final = finishFrames();
      if (!final) return tail;
      return Buffer.concat([tail || Buffer.alloc(0), Buffer.from(final)]);
    },
  };
}
