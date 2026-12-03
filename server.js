// server.js — Express API + SSE streaming + static frontend for direct AI chat
require('dotenv').config();
const path = require('path');
const os = require('os');
const express = require('express');
const { v4: uuid } = require('uuid');
const { Chats, Messages, Settings } = require('./db');
const {
  getRuntimeConfig,
  estimateContextUsage,
  estimateTokens,
  streamChat,
  testConnection,
} = require('./llm');

const app = express();
const PORT = process.env.PORT || 3000;
app.use(express.json({ limit: '4mb' }));

const APP_TOKEN = (process.env.APP_TOKEN || '').trim();
function auth(req, res, next) {
  if (!APP_TOKEN) return next();
  const header = req.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (token === APP_TOKEN) return next();
  res.status(401).json({ error: 'Tidak diizinkan. Masukkan token akses.' });
}

app.get('/api/auth-required', (req, res) => res.json({ required: !!APP_TOKEN }));
app.use('/api', auth);

// ── Runtime Settings (stored in SQLite, fallback to .env) ────────────────────
const ALLOWED_SETTINGS = new Set([
  'base_url', 'api_key', 'model_name',
  'temperature', 'top_p', 'top_k',
  'max_tokens', 'context_tokens',
  'reply_language', 'system_prompt', 'thinking_format',
]);

app.get('/api/settings', (req, res) => {
  res.json(getRuntimeConfig());
});

app.put('/api/settings', (req, res) => {
  const body = req.body || {};
  const updates = {};
  for (const [k, v] of Object.entries(body)) {
    if (ALLOWED_SETTINGS.has(k) && v !== undefined && v !== null) {
      updates[k] = String(v).trim();
    }
  }
  Settings.setMany(updates);
  res.json(getRuntimeConfig());
});

// ── Connection & Models Probe ────────────────────────────────────────────────
app.get('/api/test-connection', async (req, res) => {
  const cfg = getRuntimeConfig();
  if (!cfg.base_url || cfg.base_url.includes('your-colab-url')) {
    return res.json({
      ok: false,
      unconfigured: true,
      error: 'URL Colab (BASE_URL) belum diatur. Buka Pengaturan untuk menempelkan URL tunnel.',
    });
  }
  try {
    const result = await testConnection();
    res.json(result);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// ── Chats CRUD ───────────────────────────────────────────────────────────────
app.get('/api/chats', (req, res) => {
  res.json(Chats.list(req.query.q || ''));
});

app.post('/api/chats', (req, res) => {
  const { title = 'Obrolan baru', system_prompt = '' } = req.body || {};
  const chat = Chats.create({ id: uuid(), title, system_prompt });
  res.status(201).json(chat);
});

app.patch('/api/chats/:chatId', (req, res) => {
  const updated = Chats.update(req.params.chatId, req.body || {});
  if (!updated) return res.status(404).json({ error: 'Obrolan tidak ditemukan' });
  res.json(updated);
});

app.delete('/api/chats/:chatId', (req, res) => {
  Chats.remove(req.params.chatId);
  res.json({ ok: true });
});

app.get('/api/chats/:chatId/messages', (req, res) => {
  const chat = Chats.get(req.params.chatId);
  if (!chat) return res.status(404).json({ error: 'Obrolan tidak ditemukan' });
  const messages = Messages.listByChat(chat.id);
  const context = estimateContextUsage(messages, chat.system_prompt);
  res.json({ chat, messages, context });
});

// Edit a user message and truncate everything after it
app.put('/api/chats/:chatId/messages/:msgId', (req, res) => {
  const chat = Chats.get(req.params.chatId);
  if (!chat) return res.status(404).json({ error: 'Obrolan tidak ditemukan' });
  const msgId = Number(req.params.msgId);
  const msg = Messages.get(msgId);
  if (!msg || msg.chat_id !== chat.id) {
    return res.status(404).json({ error: 'Pesan tidak ditemukan' });
  }
  const content = (req.body?.content || '').trim();
  if (!content) return res.status(400).json({ error: 'Pesan tidak boleh kosong' });

  Messages.updateContent(msgId, content);
  Messages.removeAfter(chat.id, msgId);
  res.json({ ok: true, id: msgId, content });
});

// Helper: extract inline <think>...</think> (including implicit opening tag where only </think> is emitted)
function splitInlineThink(rawContent, existingReasoning) {
  if (existingReasoning) {
    return { reasoning: existingReasoning.trim(), content: (rawContent || '').trim() };
  }
  const text = rawContent || '';
  const paired = text.match(/^[\s\S]*?<(?:think|thinking|thought)>([\s\S]*?)<\/(?:think|thinking|thought)>([\s\S]*)$/);
  if (paired) {
    return { reasoning: paired[1].trim(), content: paired[2].trim() };
  }
  const closingOnly = text.match(/^([\s\S]*?)<\/(?:think|thinking|thought)>([\s\S]*)$/);
  if (closingOnly) {
    return { reasoning: closingOnly[1].trim(), content: closingOnly[2].trim() };
  }
  const open = text.match(/^[\s\S]*?<(?:think|thinking|thought)>([\s\S]*)$/);
  if (open) {
    return { reasoning: open[1].trim(), content: '' };
  }
  return { reasoning: '', content: text.trim() };
}

// Shared SSE streaming runner for both /send and /regenerate
async function runStreamResponse(req, res, chat, { thinking = true, toolsEnabled = false, userMessageId = null } = {}) {
  const history = Messages.listByChat(chat.id).map(m => ({ role: m.role, content: m.content }));

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const send = (event, data) => {
    if (!res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  const abortController = new AbortController();
  let clientClosed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
      abortController.abort(new Error('Client disconnected'));
    }
  });

  let rawContent = '';
  let rawReasoning = '';
  const recordedTools = [];
  const startedAt = Date.now();
  let firstChunkAt = null;

  try {
    for await (const chunk of streamChat(history, {
      chatSystemPrompt: chat.system_prompt,
      thinking,
      toolsEnabled,
      signal: abortController.signal,
    })) {
      if (chunk.type === 'tool_start') {
        send('tool_start', { id: chunk.id, name: chunk.name, args: chunk.args });
      } else if (chunk.type === 'tool_result') {
        recordedTools.push({
          id: chunk.id,
          name: chunk.name,
          args: chunk.args,
          ok: chunk.ok,
          summary: chunk.summary,
          preview: chunk.preview,
        });
        send('tool_result', {
          id: chunk.id,
          name: chunk.name,
          args: chunk.args,
          ok: chunk.ok,
          summary: chunk.summary,
          preview: chunk.preview,
        });
      } else if (chunk.type === 'reasoning') {
        if (firstChunkAt === null) firstChunkAt = Date.now();
        rawReasoning += chunk.text;
        send('reasoning', { t: chunk.text });
      } else if (chunk.type === 'content') {
        if (firstChunkAt === null) firstChunkAt = Date.now();
        rawContent += chunk.text;
        send('token', { t: chunk.text });
      }
    }

    const elapsedSec = Math.max(0.05, (Date.now() - (firstChunkAt || startedAt)) / 1000);
    const totalTokens = estimateTokens(rawContent + rawReasoning);
    const tokensPerSec = totalTokens > 0 ? Number((totalTokens / elapsedSec).toFixed(1)) : null;

    const { reasoning, content } = splitInlineThink(rawContent, rawReasoning);
    const finalContent = content || (reasoning ? '(hanya proses berpikir, tanpa jawaban akhir)' : '(tidak ada balasan)');
    const messageId = Messages.add(chat.id, 'assistant', finalContent, {
      reasoning,
      toolCalls: recordedTools,
      tokensPerSec,
    });

    const updatedMsgs = Messages.listByChat(chat.id);
    const context = estimateContextUsage(updatedMsgs, chat.system_prompt);

    send('done', {
      messageId,
      userMessageId,
      content: finalContent,
      reasoning,
      toolCalls: recordedTools,
      tokensPerSec,
      context,
      title: Chats.get(chat.id)?.title,
    });
  } catch (err) {
    const isAbort = clientClosed || err.name === 'AbortError' || abortController.signal.aborted;
    const { reasoning, content } = splitInlineThink(rawContent, rawReasoning);

    if (content || reasoning || recordedTools.length) {
      Messages.add(chat.id, 'assistant', content || '(dihentikan)', {
        reasoning,
        toolCalls: recordedTools,
      });
    }
    if (!isAbort) {
      console.error('Kesalahan stream:', err.message);
      send('error', { error: err.message });
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
}

app.post('/api/chats/:chatId/send', async (req, res) => {
  const chat = Chats.get(req.params.chatId);
  if (!chat) return res.status(404).json({ error: 'Obrolan tidak ditemukan' });

  const userMessage = (req.body?.message || '').trim();
  if (!userMessage) return res.status(400).json({ error: 'Pesan wajib diisi' });
  const thinking = req.body?.thinking !== false;
  const toolsEnabled = req.body?.tools === true;

  const userMessageId = Messages.add(chat.id, 'user', userMessage);

  // Auto-title on first user message
  const existingUserMsgs = Messages.listByChat(chat.id).filter(m => m.role === 'user');
  if (existingUserMsgs.length === 1 && (!chat.title || chat.title === 'Obrolan baru')) {
    const cleanTitle = userMessage.replace(/\s+/g, ' ').slice(0, 56) + (userMessage.length > 56 ? '…' : '');
    Chats.setTitle(chat.id, cleanTitle);
  }

  await runStreamResponse(req, res, Chats.get(chat.id), { thinking, toolsEnabled, userMessageId });
});

app.post('/api/chats/:chatId/regenerate', async (req, res) => {
  const chat = Chats.get(req.params.chatId);
  if (!chat) return res.status(404).json({ error: 'Obrolan tidak ditemukan' });

  const last = Messages.lastByChat(chat.id);
  if (last && last.role === 'assistant') {
    Messages.remove(last.id);
  }
  const hasUser = Messages.listByChat(chat.id).some(m => m.role === 'user');
  if (!hasUser) return res.status(400).json({ error: 'Tidak ada pesan untuk diulang' });

  const thinking = req.body?.thinking !== false;
  const toolsEnabled = req.body?.tools === true;
  await runStreamResponse(req, res, chat, { thinking, toolsEnabled });
});

// Serve browser builds of markdown/sanitizer/math/highlight libs straight from node_modules
app.use('/vendor/marked', express.static(path.join(__dirname, 'node_modules/marked/lib')));
app.use('/vendor/dompurify', express.static(path.join(__dirname, 'node_modules/dompurify/dist')));
app.use('/vendor/katex', express.static(path.join(__dirname, 'node_modules/katex/dist')));
app.use('/vendor/hljs', express.static(path.join(__dirname, 'node_modules/@highlightjs/cdn-assets')));

app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

function lanIps() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const ifaceList of Object.values(nets)) {
    for (const iface of ifaceList || []) {
      if (iface.family === 'IPv4' && !iface.internal) ips.push(iface.address);
    }
  }
  return ips;
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  AIChat With Colab berjalan:`);
  console.log(`   Lokal:    http://localhost:${PORT}`);
  const ips = lanIps();
  if (ips.length) ips.forEach(ip => console.log(`   Jaringan: http://${ip}:${PORT}`));
  console.log(`   Auth:     ${APP_TOKEN ? 'AKTIF (token diperlukan)' : 'NONAKTIF (terbuka — atur APP_TOKEN di .env)'}\n`);
});
