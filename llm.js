// llm.js — OpenAI-compatible LLM client with runtime settings, streaming, reasoning, tools, and abort
const { Settings } = require('./db');
const { TOOL_DEFINITIONS, executeTool } = require('./tools');

const estimateTokens = (text) => Math.ceil((text || '').length / 4);

const DEFAULTS = {
  base_url: () => (process.env.BASE_URL || '').trim(),
  api_key: () => (process.env.LLM_API_KEY || 'sk-colab-local').trim(),
  model_name: () => (process.env.MODEL_NAME || 'colab-llm').trim(),
  temperature: () => Number(process.env.TEMPERATURE ?? 0.7),
  top_p: () => Number(process.env.TOP_P ?? 0.9),
  top_k: () => Number(process.env.TOP_K ?? 40),
  max_tokens: () => Number(process.env.MAX_TOKENS ?? 4096),
  context_tokens: () => Number(process.env.CONTEXT_TOKENS ?? 12000),
  reply_language: () => (process.env.REPLY_LANGUAGE || 'auto').trim(),
  system_prompt: () => (process.env.SYSTEM_PROMPT || '').trim(),
  thinking_format: () => (process.env.THINKING_FORMAT || 'auto').trim(), // 'auto' | 'qwen3' | 'off'
};

function getRuntimeConfig() {
  const saved = Settings.getAll();
  const str = (key) => (saved[key] !== undefined ? saved[key].trim() : DEFAULTS[key]());
  const num = (key) => {
    if (saved[key] !== undefined && saved[key] !== '') {
      const n = Number(saved[key]);
      if (Number.isFinite(n)) return n;
    }
    return DEFAULTS[key]();
  };

  return {
    base_url: str('base_url').replace(/\/+$/, ''),
    api_key: str('api_key') || 'sk-colab-local',
    model_name: str('model_name') || 'colab-llm',
    temperature: num('temperature'),
    top_p: num('top_p'),
    top_k: num('top_k'),
    max_tokens: num('max_tokens'),
    context_tokens: num('context_tokens'),
    reply_language: str('reply_language') || 'auto',
    system_prompt: str('system_prompt'),
    thinking_format: str('thinking_format') || 'auto',
  };
}

function buildPromptToolsInstruction() {
  const specs = TOOL_DEFINITIONS.map((t) => {
    const fn = t.function;
    const params = JSON.stringify(fn.parameters?.properties || {});
    return `- ${fn.name}(${params}): ${fn.description}`;
  }).join('\n');

  return (
    'You have access to the following local tools:\n' +
    `${specs}\n\n` +
    'When you need to use a tool (for current date/time, web search, reading a URL, or math), ' +
    'reply ONLY with one or more blocks in this exact format and nothing else:\n' +
    '<tool_call>{"name": "tool_name", "arguments": {"param": "value"}}</tool_call>\n' +
    'After receiving <tool_response> results, answer the user clearly and concisely.'
  );
}

function parseInlineToolCalls(text) {
  const calls = [];
  const regex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  let match;
  let idx = 0;
  while ((match = regex.exec(text || '')) !== null) {
    try {
      const parsed = JSON.parse(match[1]);
      if (parsed && typeof parsed.name === 'string') {
        calls.push({
          id: `inline_call_${Date.now()}_${idx++}`,
          type: 'function',
          function: {
            name: parsed.name,
            arguments: JSON.stringify(parsed.arguments || parsed.parameters || {}),
          },
        });
      }
    } catch {
      // Ignore malformed JSON inside <tool_call>
    }
  }
  return calls;
}

function buildSystemPrompt(chatSystemPrompt = '', cfg = getRuntimeConfig(), { toolsEnabled = false, promptTools = false } = {}) {
  const parts = [];
  const basePrompt = (chatSystemPrompt || '').trim() || cfg.system_prompt;
  if (basePrompt) {
    parts.push(basePrompt);
  } else {
    parts.push('You are a helpful, accurate, and concise AI assistant.');
  }

  const nowStr = new Date().toLocaleString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  parts.push(`Current local date and time: ${nowStr}. Always use this current date/year when answering time-sensitive questions or searching the web.`);

  if (toolsEnabled) {
    parts.push(buildPromptToolsInstruction());
  }

  const lang = (cfg.reply_language || 'auto').trim();
  if (lang && !/^(auto|match)$/i.test(lang)) {
    parts.push(`Always reply in ${lang}, unless the user explicitly asks for another language.`);
  }
  return parts.join('\n\n');
}

function buildMessages(history, { chatSystemPrompt = '', thinking = true, toolsEnabled = false, promptTools = false, cfg = getRuntimeConfig() } = {}) {
  const system = buildSystemPrompt(chatSystemPrompt, cfg, { toolsEnabled, promptTools });
  const tokenBudget = Math.max(512, cfg.context_tokens || 12000);
  let budget = tokenBudget - estimateTokens(system);
  const kept = [];

  for (let i = history.length - 1; i >= 0; i--) {
    const content = history[i].content || '';
    const t = estimateTokens(content);
    if (budget - t < 0 && kept.length > 0) break;
    budget -= t;
    kept.unshift({ role: history[i].role, content });
  }

  // Only append /think or /no_think when user explicitly chooses Qwen3 hybrid format
  if (cfg.thinking_format === 'qwen3') {
    for (let i = kept.length - 1; i >= 0; i--) {
      if (kept[i].role === 'user') {
        kept[i] = { ...kept[i], content: `${kept[i].content} ${thinking ? '/think' : '/no_think'}` };
        break;
      }
    }
  }

  return [{ role: 'system', content: system }, ...kept];
}

function estimateContextUsage(history, chatSystemPrompt = '') {
  const cfg = getRuntimeConfig();
  const system = buildSystemPrompt(chatSystemPrompt, cfg);
  let used = estimateTokens(system);
  for (const m of history) used += estimateTokens(m.content || '');
  return { used, limit: cfg.context_tokens || 12000 };
}

function requireEndpoint(cfg = getRuntimeConfig()) {
  if (!cfg.base_url || cfg.base_url.includes('your-colab-url')) {
    throw new Error('URL Colab (BASE_URL) belum diatur. Buka Pengaturan untuk menempelkan URL tunnel kamu.');
  }
  return {
    baseUrl: cfg.base_url,
    chatUrl: `${cfg.base_url}/v1/chat/completions`,
    modelsUrl: `${cfg.base_url}/v1/models`,
    apiKey: cfg.api_key,
    model: cfg.model_name,
  };
}

/**
 * Runs a single streaming chat completion turn.
 * Yields: { type: 'reasoning' | 'content', text } and finally { type: 'tool_calls', toolCalls } if any.
 */
async function* streamSingleTurn(messages, { cfg, thinking = true, tools = null, signal = null }) {
  const { chatUrl, apiKey, model } = requireEndpoint(cfg);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('Request timeout (180s)')), 180000);
  const onExternalAbort = () => controller.abort(signal?.reason || new Error('Dibatalkan pengguna'));
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const body = {
    model,
    stream: true,
    messages,
    temperature: cfg.temperature,
    top_p: cfg.top_p,
    max_tokens: cfg.max_tokens,
  };

  if (cfg.top_k > 0) body.top_k = cfg.top_k;
  if (cfg.thinking_format !== 'off') body.think = thinking;
  if (tools && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  try {
    const res = await fetch(chatUrl, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const err = new Error(`Endpoint LLM merespons ${res.status}: ${txt.slice(0, 240) || res.statusText}`);
      err.status = res.status;
      err.rawBody = txt;
      throw err;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const toolMap = new Map();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') break;
        try {
          const json = JSON.parse(payload);
          const delta = json.choices?.[0]?.delta;
          if (!delta) continue;

          const reasoningChunk = delta.reasoning_content ?? delta.reasoning;
          if (reasoningChunk) yield { type: 'reasoning', text: reasoningChunk };

          if (delta.content) yield { type: 'content', text: delta.content };

          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              if (!toolMap.has(idx)) {
                toolMap.set(idx, {
                  id: tc.id || `call_${Date.now()}_${idx}`,
                  type: 'function',
                  function: { name: '', arguments: '' },
                });
              }
              const entry = toolMap.get(idx);
              if (tc.id) entry.id = tc.id;
              if (tc.function?.name) entry.function.name += tc.function.name;
              if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
            }
          }
        } catch {
          // Ignore malformed SSE keep-alive chunks
        }
      }
    }

    if (toolMap.size > 0) {
      const toolCalls = [...toolMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v)
        .filter((v) => v.function.name);
      if (toolCalls.length) {
        yield { type: 'tool_calls', toolCalls };
      }
    }
  } finally {
    clearTimeout(timeout);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Streams chat completions with optional multi-round local tool calling.
 * Yields:
 *  - { type: 'reasoning' | 'content', text }
 *  - { type: 'tool_start', id, name, args }
 *  - { type: 'tool_result', id, name, args, ok, summary, preview }
 */
async function* streamChat(history, { chatSystemPrompt = '', thinking = true, toolsEnabled = false, signal = null } = {}) {
  const cfg = getRuntimeConfig();
  let useNativeTools = toolsEnabled;
  let usePromptTools = false;
  let messages = buildMessages(history, { chatSystemPrompt, thinking, toolsEnabled, promptTools: false, cfg });
  const MAX_ROUNDS = 5;

  for (let round = 0; round < MAX_ROUNDS; round++) {
    let turnContent = '';
    let pendingToolCalls = null;
    const bufferedContent = [];

    try {
      for await (const ev of streamSingleTurn(messages, {
        cfg,
        thinking,
        tools: useNativeTools ? TOOL_DEFINITIONS : null,
        signal,
      })) {
        if (ev.type === 'tool_calls') {
          pendingToolCalls = ev.toolCalls;
        } else if (ev.type === 'content') {
          turnContent += ev.text;
          const trimmedStart = turnContent.trimStart();
          const maybeToolTag =
            toolsEnabled &&
            trimmedStart.length > 0 &&
            ('<tool_call>'.startsWith(trimmedStart) || trimmedStart.startsWith('<tool_call'));
          if (maybeToolTag) {
            bufferedContent.push(ev);
          } else {
            if (bufferedContent.length) {
              while (bufferedContent.length) yield bufferedContent.shift();
            }
            yield ev;
          }
        } else {
          yield ev;
        }
      }
    } catch (err) {
      // Fallback to prompt-based <tool_call> mode if model/Ollama rejects native `tools` param
      const msg = (err.rawBody || err.message || '').toLowerCase();
      if (useNativeTools && round === 0 && msg.includes('tool')) {
        console.warn('[tools] Model tidak mendukung native tools, beralih ke prompt-tool mode.');
        useNativeTools = false;
        usePromptTools = true;
        messages = buildMessages(history, { chatSystemPrompt, thinking, toolsEnabled: true, promptTools: true, cfg });
        round = -1; // retry round 0 in prompt-tool mode
        continue;
      }
      throw err;
    }

    // Also detect inline <tool_call>...</tool_call> emitted in content (works even if proxy drops `tools` param)
    let triggeredInline = false;
    if ((!pendingToolCalls || !pendingToolCalls.length) && toolsEnabled && turnContent.includes('<tool_call>')) {
      const inlineCalls = parseInlineToolCalls(turnContent);
      if (inlineCalls.length) {
        pendingToolCalls = inlineCalls;
        triggeredInline = true;
      } else if (bufferedContent.length) {
        for (const ev of bufferedContent) yield ev;
      }
    }

    if (!pendingToolCalls || !pendingToolCalls.length) return;

    const useTextToolProtocol = usePromptTools || triggeredInline;
    if (useTextToolProtocol) {
      messages.push({ role: 'assistant', content: turnContent });
    } else {
      messages.push({
        role: 'assistant',
        content: turnContent || '',
        tool_calls: pendingToolCalls,
      });
    }

    const promptToolResponses = [];
    for (const tc of pendingToolCalls) {
      if (signal?.aborted) return;
      let parsedArgs = {};
      try { parsedArgs = JSON.parse(tc.function.arguments || '{}'); } catch {}

      yield { type: 'tool_start', id: tc.id, name: tc.function.name, args: parsedArgs };
      const result = await executeTool(tc.function.name, parsedArgs, signal);
      yield {
        type: 'tool_result',
        id: tc.id,
        name: tc.function.name,
        args: parsedArgs,
        ok: result.ok,
        summary: result.summary,
        preview: (result.content || '').slice(0, 1200),
      };

      if (useTextToolProtocol) {
        promptToolResponses.push(`<tool_response name="${tc.function.name}">\n${result.content}\n</tool_response>`);
      } else {
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.function.name,
          content: result.content,
        });
      }
    }

    if (useTextToolProtocol && promptToolResponses.length) {
      messages.push({
        role: 'user',
        content: `${promptToolResponses.join('\n\n')}\n\nGunakan hasil tool di atas untuk menjawab pertanyaan pengguna secara langsung.`,
      });
    }
  }
}

async function testConnection() {
  const cfg = getRuntimeConfig();
  const { modelsUrl, apiKey, model } = requireEndpoint(cfg);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  const started = Date.now();

  try {
    const res = await fetch(modelsUrl, {
      method: 'GET',
      signal: controller.signal,
      headers: { 'Authorization': `Bearer ${apiKey}` },
    });

    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      const models = Array.isArray(data?.data) ? data.data.map(m => m.id).filter(Boolean) : [];
      return {
        ok: true,
        latencyMs: Date.now() - started,
        activeModel: model,
        models,
      };
    }

    // Fallback: some proxies don't expose /v1/models, try a 1-token ping
    const gen = streamChat([{ role: 'user', content: 'Hi' }], { thinking: false, signal: controller.signal });
    let sample = '';
    for await (const chunk of gen) {
      if (chunk.type === 'content') sample += chunk.text;
      if (sample.length >= 8) break;
    }
    return {
      ok: true,
      latencyMs: Date.now() - started,
      activeModel: model,
      models: [model],
    };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  getRuntimeConfig,
  buildSystemPrompt,
  buildMessages,
  estimateContextUsage,
  estimateTokens,
  streamChat,
  testConnection,
};
