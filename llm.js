// llm.js — OpenAI-compatible LLM client with runtime settings, streaming, reasoning support, and abort
const { Settings } = require('./db');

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

function buildSystemPrompt(chatSystemPrompt = '', cfg = getRuntimeConfig()) {
  const parts = [];
  const basePrompt = (chatSystemPrompt || '').trim() || cfg.system_prompt;
  if (basePrompt) {
    parts.push(basePrompt);
  } else {
    parts.push('You are a helpful, accurate, and concise AI assistant.');
  }

  const lang = (cfg.reply_language || 'auto').trim();
  if (lang && !/^(auto|match)$/i.test(lang)) {
    parts.push(`Always reply in ${lang}, unless the user explicitly asks for another language.`);
  }
  return parts.join('\n\n');
}

function buildMessages(history, { chatSystemPrompt = '', thinking = true, cfg = getRuntimeConfig() } = {}) {
  const system = buildSystemPrompt(chatSystemPrompt, cfg);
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
 * Streams chat completions from any OpenAI-compatible endpoint.
 * Yields structured events: { type: 'reasoning' | 'content', text: string }
 */
async function* streamChat(history, { chatSystemPrompt = '', thinking = true, signal = null } = {}) {
  const cfg = getRuntimeConfig();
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
    messages: buildMessages(history, { chatSystemPrompt, thinking, cfg }),
    temperature: cfg.temperature,
    top_p: cfg.top_p,
    max_tokens: cfg.max_tokens,
  };

  if (cfg.top_k > 0) body.top_k = cfg.top_k;
  if (cfg.thinking_format !== 'off') body.think = thinking;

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
      throw new Error(`Endpoint LLM merespons ${res.status}: ${txt.slice(0, 240) || res.statusText}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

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
        if (payload === '[DONE]') return;
        try {
          const json = JSON.parse(payload);
          const delta = json.choices?.[0]?.delta;
          if (!delta) continue;

          const reasoningChunk = delta.reasoning_content ?? delta.reasoning;
          if (reasoningChunk) yield { type: 'reasoning', text: reasoningChunk };

          if (delta.content) yield { type: 'content', text: delta.content };
        } catch {
          // Ignore malformed SSE keep-alive chunks
        }
      }
    }
  } finally {
    clearTimeout(timeout);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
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
