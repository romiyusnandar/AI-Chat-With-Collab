// app.js — direct AI chat frontend (split sidebar, SSE streaming, abort, settings drawer)
let TOKEN = localStorage.getItem('token') || '';
let chats = [];
let currentChat = null;
let currentSettings = null;
let thinkingEnabled = localStorage.getItem('thinkingEnabled') !== 'off';
let toolsEnabled = localStorage.getItem('toolsEnabled') !== 'off';
let activeAbortController = null;
let isStreaming = false;
let autoScrollPinned = true;

// ── SVG Icons ────────────────────────────────────────────────────────────────
const ICONS = {
  copy: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  check: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  refresh: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><polyline points="21 3 21 8 16 8"/></svg>',
  edit: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
  trash: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>',
  chevron: '<svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
  spark: '<svg class="icon" style="width:14px;height:14px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3z"/></svg>',
};

// ── DOM Shortcuts ────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);

// ── Toast & Confirm Utilities ────────────────────────────────────────────────
function toast(message, type = 'info') {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 180ms ease';
    setTimeout(() => el.remove(), 200);
  }, 3000);
}

function confirmDialog({ title = 'Konfirmasi', message, okLabel = 'Hapus' }) {
  return new Promise((resolve) => {
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('confirm-ok').textContent = okLabel;
    $('confirm-modal').classList.remove('hidden');

    const cleanup = (result) => {
      $('confirm-modal').classList.add('hidden');
      $('confirm-ok').onclick = null;
      $('confirm-cancel').onclick = null;
      resolve(result);
    };
    $('confirm-ok').onclick = () => cleanup(true);
    $('confirm-cancel').onclick = () => cleanup(false);
  });
}

// ── API Helper ───────────────────────────────────────────────────────────────
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (TOKEN) headers['Authorization'] = `Bearer ${TOKEN}`;
  const res = await fetch(path, { ...opts, headers });
  if (res.status === 401) {
    showLogin(true);
    throw new Error('Tidak diizinkan');
  }
  return res;
}

// ── Auth Flow ────────────────────────────────────────────────────────────────
async function init() {
  try {
    const { required } = await (await fetch('/api/auth-required')).json();
    if (required && !TOKEN) return showLogin(false);
    await bootstrapApp();
  } catch {
    showLogin(false);
  }
}

async function bootstrapApp() {
  await Promise.all([loadSettings(), loadChats()]);
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  showWelcome();
  checkConnection(true);
  $('input').focus();
}

function showLogin(bad = false) {
  $('login').classList.remove('hidden');
  $('app').classList.add('hidden');
  $('token-error').classList.toggle('hidden', !bad);
  $('token-input').focus();
}

$('login-form').onsubmit = async (e) => {
  e.preventDefault();
  TOKEN = $('token-input').value.trim();
  localStorage.setItem('token', TOKEN);
  try {
    await bootstrapApp();
  } catch {
    showLogin(true);
  }
};

// ── Sidebar Toggle (Desktop & Mobile) ────────────────────────────────────────
function isMobile() { return window.innerWidth <= 768; }

function closeMobileSidebar() {
  $('sidebar').classList.remove('mobile-open');
  $('sidebar-backdrop').classList.add('hidden');
}

$('toggle-sidebar-btn').onclick = () => {
  if (isMobile()) {
    const open = $('sidebar').classList.toggle('mobile-open');
    $('sidebar-backdrop').classList.toggle('hidden', !open);
  } else {
    $('app').classList.toggle('sidebar-collapsed');
  }
};
$('sidebar-backdrop').onclick = closeMobileSidebar;

// ── Settings & Connection Status ─────────────────────────────────────────────
async function loadSettings() {
  currentSettings = await (await api('/api/settings')).json();
  updateConnectionPillMeta();
  const unconfigured = !currentSettings.base_url || currentSettings.base_url.includes('your-colab-url');
  $('setup-banner').classList.toggle('hidden', !unconfigured);
}

function updateConnectionPillMeta() {
  if (!currentSettings) return;
  $('conn-model').textContent = currentSettings.model_name || 'Belum diatur';
}

async function checkConnection(silent = false) {
  const dot = $('conn-dot');
  const sub = $('conn-sub');
  dot.className = 'status-dot checking';
  sub.textContent = 'Menguji koneksi…';

  try {
    const res = await api('/api/test-connection');
    const data = await res.json();
    if (res.ok && data.ok) {
      dot.className = 'status-dot online';
      sub.textContent = `Terhubung · ${data.latencyMs} ms`;
      populateModelDatalist(data.models || []);
      if (!silent) toast(`Terhubung ke Colab (${data.latencyMs} ms)`, 'success');
      return { ok: true, data };
    }
    throw new Error(data.error || 'Gagal terhubung');
  } catch (err) {
    dot.className = 'status-dot offline';
    sub.textContent = 'Terputus — klik untuk cek';
    if (!silent) toast(err.message, 'error');
    return { ok: false, error: err.message };
  }
}

function populateModelDatalist(models) {
  const dl = $('available-models');
  dl.innerHTML = '';
  models.forEach((m) => {
    const opt = document.createElement('option');
    opt.value = m;
    dl.appendChild(opt);
  });
}

$('conn-status-btn').onclick = () => checkConnection(false);

function openSettingsDrawer() {
  if (!currentSettings) return;
  $('s-base-url').value = currentSettings.base_url || '';
  $('s-api-key').value = currentSettings.api_key || '';
  $('s-model-name').value = currentSettings.model_name || '';
  $('s-temp').value = currentSettings.temperature ?? 0.7;
  $('s-temp-val').textContent = String(currentSettings.temperature ?? 0.7);
  $('s-top-p').value = currentSettings.top_p ?? 0.9;
  $('s-top-p-val').textContent = String(currentSettings.top_p ?? 0.9);
  $('s-top-k').value = currentSettings.top_k ?? 40;
  $('s-max-tokens').value = currentSettings.max_tokens ?? 4096;
  $('s-context-tokens').value = currentSettings.context_tokens ?? 12000;
  $('s-language').value = currentSettings.reply_language || 'auto';
  $('s-thinking-format').value = currentSettings.thinking_format || 'auto';
  $('s-system-prompt').value = currentSettings.system_prompt || '';
  $('settings-test-status').textContent = '';

  $('settings-backdrop').classList.remove('hidden');
  $('settings-drawer').classList.remove('hidden');
  closeMobileSidebar();
}

function closeSettingsDrawer() {
  $('settings-backdrop').classList.add('hidden');
  $('settings-drawer').classList.add('hidden');
}

$('open-settings-btn').onclick = openSettingsDrawer;
$('banner-settings-btn').onclick = openSettingsDrawer;
$('close-settings-btn').onclick = closeSettingsDrawer;
$('settings-cancel-btn').onclick = closeSettingsDrawer;
$('settings-backdrop').onclick = closeSettingsDrawer;

$('s-temp').oninput = (e) => { $('s-temp-val').textContent = e.target.value; };
$('s-top-p').oninput = (e) => { $('s-top-p-val').textContent = e.target.value; };

function collectSettingsForm() {
  return {
    base_url: $('s-base-url').value.trim(),
    api_key: $('s-api-key').value.trim(),
    model_name: $('s-model-name').value.trim(),
    temperature: $('s-temp').value,
    top_p: $('s-top-p').value,
    top_k: $('s-top-k').value,
    max_tokens: $('s-max-tokens').value,
    context_tokens: $('s-context-tokens').value,
    reply_language: $('s-language').value,
    thinking_format: $('s-thinking-format').value,
    system_prompt: $('s-system-prompt').value.trim(),
  };
}

$('settings-form').onsubmit = async (e) => {
  e.preventDefault();
  const payload = collectSettingsForm();
  currentSettings = await (await api('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })).json();
  updateConnectionPillMeta();
  const unconfigured = !currentSettings.base_url || currentSettings.base_url.includes('your-colab-url');
  $('setup-banner').classList.toggle('hidden', !unconfigured);
  closeSettingsDrawer();
  toast('Pengaturan disimpan', 'success');
  checkConnection(true);
};

$('settings-test-btn').onclick = async () => {
  const statusEl = $('settings-test-status');
  statusEl.textContent = 'Menyimpan & menguji…';
  statusEl.className = 'text-xs muted';
  const payload = collectSettingsForm();
  currentSettings = await (await api('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })).json();
  updateConnectionPillMeta();

  const res = await checkConnection(true);
  if (res.ok) {
    const count = res.data.models?.length || 0;
    statusEl.textContent = `Terhubung (${res.data.latencyMs} ms${count ? `, ${count} model` : ''})`;
    statusEl.style.color = 'var(--success)';
  } else {
    statusEl.textContent = res.error;
    statusEl.style.color = 'var(--danger)';
  }
};

// ── Chat List (Sidebar) ──────────────────────────────────────────────────────
let searchTimer = null;
$('search-chats').oninput = (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadChats(e.target.value), 160);
};

async function loadChats(query = $('search-chats').value) {
  const qs = query ? `?q=${encodeURIComponent(query)}` : '';
  chats = await (await api(`/api/chats${qs}`)).json();
  renderChatList();
}

function renderChatList() {
  const list = $('chat-list');
  list.innerHTML = '';
  if (!chats.length) {
    const searching = $('search-chats').value.trim().length > 0;
    list.innerHTML = `<div class="chat-list-empty">${searching ? 'Obrolan tidak ditemukan.' : 'Belum ada obrolan.'}</div>`;
    return;
  }

  chats.forEach((ch) => {
    const item = document.createElement('div');
    item.className = `chat-item${currentChat?.id === ch.id ? ' active' : ''}`;
    item.innerHTML = `
      <div class="chat-item-body">
        <div class="chat-item-title">${escapeHtml(ch.title || 'Obrolan baru')}</div>
        <div class="chat-item-meta">${ch.message_count || 0} pesan · ${formatDate(ch.updated_at)}</div>
      </div>
      <div class="chat-item-actions">
        <button type="button" class="btn-icon rename-btn" title="Ubah judul" aria-label="Ubah judul">${ICONS.edit}</button>
        <button type="button" class="btn-icon danger-icon del-btn" title="Hapus obrolan" aria-label="Hapus obrolan">${ICONS.trash}</button>
      </div>
    `;
    item.querySelector('.chat-item-body').onclick = () => {
      openChat(ch.id);
      closeMobileSidebar();
    };
    item.querySelector('.rename-btn').onclick = (e) => {
      e.stopPropagation();
      openRenameModal(ch);
    };
    item.querySelector('.del-btn').onclick = (e) => {
      e.stopPropagation();
      deleteChat(ch);
    };
    list.appendChild(item);
  });
}

function showWelcome() {
  if (isStreaming) stopGeneration();
  currentChat = null;
  $('chat-title').textContent = 'Obrolan baru';
  $('messages').innerHTML = '';
  $('welcome-view').classList.remove('hidden');
  $('context-meter').classList.add('hidden');
  $('chat-prompt-btn').classList.add('hidden');
  $('chat-prompt-bar').classList.add('hidden');
  $('delete-chat-btn').classList.add('hidden');
  $('scroll-bottom-btn').classList.add('hidden');
  renderChatList();
}

$('new-chat-btn').onclick = () => {
  showWelcome();
  closeMobileSidebar();
  $('input').focus();
};

async function openChat(chatId) {
  if (isStreaming) stopGeneration();
  const res = await api(`/api/chats/${chatId}/messages`);
  if (!res.ok) {
    toast('Gagal memuat obrolan', 'error');
    return;
  }
  const { chat, messages, context } = await res.json();
  currentChat = chat;
  $('chat-title').textContent = chat.title || 'Obrolan baru';
  $('welcome-view').classList.add('hidden');
  $('delete-chat-btn').classList.remove('hidden');
  $('chat-prompt-btn').classList.remove('hidden');
  $('chat-prompt-btn').classList.toggle('active', !!(chat.system_prompt || '').trim());
  $('chat-prompt-input').value = chat.system_prompt || '';
  $('chat-prompt-bar').classList.add('hidden');

  updateContextMeter(context);
  renderChatList();

  const box = $('messages');
  box.innerHTML = '';
  messages.forEach((m, idx) => {
    let parsedTools = [];
    if (m.tool_calls) {
      try { parsedTools = JSON.parse(m.tool_calls); } catch {}
    }
    addBubble({
      id: m.id,
      role: m.role,
      content: m.content,
      reasoning: m.reasoning || '',
      toolCalls: parsedTools,
      tokensPerSec: m.tokens_per_sec,
      isLast: idx === messages.length - 1,
    });
  });

  autoScrollPinned = true;
  scrollDown(true);
  $('input').focus();
}

function updateContextMeter(ctx) {
  if (!ctx) return;
  $('context-meter').classList.remove('hidden');
  const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  $('context-text').textContent = `${fmt(ctx.used)} / ${fmt(ctx.limit)} tok`;
  const pct = Math.min(100, Math.round((ctx.used / Math.max(1, ctx.limit)) * 100));
  const fill = $('context-fill');
  fill.style.width = `${pct}%`;
  fill.className = `context-fill${pct >= 85 ? ' high' : pct >= 65 ? ' warn' : ''}`;
}

async function deleteChat(chat) {
  const ok = await confirmDialog({
    title: 'Hapus obrolan?',
    message: `Obrolan "${chat.title || 'Obrolan baru'}" beserta seluruh pesannya akan dihapus permanen.`,
    okLabel: 'Hapus',
  });
  if (!ok) return;
  await api(`/api/chats/${chat.id}`, { method: 'DELETE' });
  if (currentChat?.id === chat.id) showWelcome();
  await loadChats();
  toast('Obrolan dihapus');
}

$('delete-chat-btn').onclick = () => {
  if (currentChat) deleteChat(currentChat);
};

// Rename modal
let renamingChat = null;
function openRenameModal(ch) {
  renamingChat = ch;
  $('rename-input').value = ch.title || '';
  $('rename-modal').classList.remove('hidden');
  $('rename-input').focus();
  $('rename-input').select();
}
function closeRenameModal() {
  renamingChat = null;
  $('rename-modal').classList.add('hidden');
}
$('rename-cancel').onclick = closeRenameModal;
$('rename-form').onsubmit = async (e) => {
  e.preventDefault();
  if (!renamingChat) return;
  const title = $('rename-input').value.trim();
  if (!title) return;
  const updated = await (await api(`/api/chats/${renamingChat.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ title }),
  })).json();
  if (currentChat?.id === updated.id) {
    currentChat = updated;
    $('chat-title').textContent = updated.title;
  }
  closeRenameModal();
  await loadChats();
};

// Per-chat System Prompt bar
$('chat-prompt-btn').onclick = () => {
  if (!currentChat) return;
  $('chat-prompt-bar').classList.toggle('hidden');
  if (!$('chat-prompt-bar').classList.contains('hidden')) {
    $('chat-prompt-input').focus();
  }
};
$('chat-prompt-close').onclick = () => $('chat-prompt-bar').classList.add('hidden');
$('chat-prompt-save').onclick = async () => {
  if (!currentChat) return;
  const system_prompt = $('chat-prompt-input').value.trim();
  currentChat = await (await api(`/api/chats/${currentChat.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ system_prompt }),
  })).json();
  $('chat-prompt-btn').classList.toggle('active', !!system_prompt);
  $('chat-prompt-bar').classList.add('hidden');
  toast('System prompt obrolan diperbarui', 'success');
};

// Starter prompt chips
document.querySelectorAll('.starter-chip').forEach((btn) => {
  btn.onclick = () => {
    const prompt = btn.getAttribute('data-prompt') || '';
    const input = $('input');
    input.value = prompt;
    autoResizeTextarea();
    input.focus();
  };
});

// ── Thinking & Tools Toggle + Composer ───────────────────────────────────────
function updateThinkingToggleUI() {
  const btn = $('thinking-toggle-btn');
  btn.classList.toggle('on', thinkingEnabled);
  btn.title = thinkingEnabled
    ? 'Mode berpikir: AKTIF (klik untuk matikan)'
    : 'Mode berpikir: NONAKTIF (klik untuk aktifkan)';
}
$('thinking-toggle-btn').onclick = () => {
  thinkingEnabled = !thinkingEnabled;
  localStorage.setItem('thinkingEnabled', thinkingEnabled ? 'on' : 'off');
  updateThinkingToggleUI();
};
updateThinkingToggleUI();

function updateToolsToggleUI() {
  const btn = $('tools-toggle-btn');
  if (!btn) return;
  btn.classList.toggle('on', toolsEnabled);
  btn.title = toolsEnabled
    ? 'Tools (Web Search, Fetch URL, Waktu, Kalkulator): AKTIF'
    : 'Tools: NONAKTIF (klik untuk aktifkan)';
}
$('tools-toggle-btn').onclick = () => {
  toolsEnabled = !toolsEnabled;
  localStorage.setItem('toolsEnabled', toolsEnabled ? 'on' : 'off');
  updateToolsToggleUI();
};
updateToolsToggleUI();

function autoResizeTextarea() {
  const ta = $('input');
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(180, ta.scrollHeight)}px`;
}
$('input').addEventListener('input', autoResizeTextarea);
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (!isStreaming) sendMessage();
  }
});

function setStreamingUI(streaming) {
  isStreaming = streaming;
  $('send-btn').classList.toggle('hidden', streaming);
  $('stop-btn').classList.toggle('hidden', !streaming);
  $('input').disabled = streaming;
}

function stopGeneration() {
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
}
$('stop-btn').onclick = stopGeneration;
$('send-btn').onclick = () => sendMessage();

// ── Smart Scroll ─────────────────────────────────────────────────────────────
const msgViewport = $('messages');
let lastScrollTop = 0;
let programmaticScroll = false;

msgViewport.addEventListener('scroll', () => {
  const st = msgViewport.scrollTop;
  const distanceFromBottom = msgViewport.scrollHeight - st - msgViewport.clientHeight;
  if (!programmaticScroll) {
    if (st < lastScrollTop - 4) {
      autoScrollPinned = false;
    } else if (distanceFromBottom < 60) {
      autoScrollPinned = true;
    }
  }
  lastScrollTop = st;
  $('scroll-bottom-btn').classList.toggle('hidden', autoScrollPinned || !msgViewport.children.length);
});
$('scroll-bottom-btn').onclick = () => {
  autoScrollPinned = true;
  scrollDown(true);
};
function scrollDown(force = false) {
  if (force || autoScrollPinned) {
    programmaticScroll = true;
    msgViewport.scrollTop = msgViewport.scrollHeight;
    lastScrollTop = msgViewport.scrollTop;
    $('scroll-bottom-btn').classList.add('hidden');
    requestAnimationFrame(() => { programmaticScroll = false; });
  }
}

// ── Send & Regenerate with rAF-throttled SSE Streaming ───────────────────────
async function ensureChatExists() {
  if (currentChat) return currentChat;
  const chat = await (await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ title: 'Obrolan baru' }),
  })).json();
  currentChat = chat;
  $('welcome-view').classList.add('hidden');
  $('delete-chat-btn').classList.remove('hidden');
  $('chat-prompt-btn').classList.remove('hidden');
  return chat;
}

async function sendMessage(overrideText = null) {
  const input = $('input');
  const text = (overrideText !== null ? overrideText : input.value).trim();
  if (!text || isStreaming) return;

  if (overrideText === null) {
    input.value = '';
    autoResizeTextarea();
  }

  await ensureChatExists();
  const userRow = addBubble({ role: 'user', content: text });
  autoScrollPinned = true;
  scrollDown(true);

  await streamIntoAssistantBubble(`/api/chats/${currentChat.id}/send`, {
    message: text,
    thinking: thinkingEnabled,
    tools: toolsEnabled,
  }, userRow);
}

async function regenerateLast() {
  if (!currentChat || isStreaming) return;
  const rows = $('messages').querySelectorAll('.msg-row');
  const lastRow = rows[rows.length - 1];
  if (lastRow && lastRow.classList.contains('assistant')) {
    lastRow.remove();
  }
  await streamIntoAssistantBubble(`/api/chats/${currentChat.id}/regenerate`, {
    thinking: thinkingEnabled,
    tools: toolsEnabled,
  });
}

async function streamIntoAssistantBubble(endpoint, payload, userRow = null) {
  setStreamingUI(true);
  activeAbortController = new AbortController();

  const row = addBubble({ role: 'assistant', content: '', reasoning: '', isLast: true });
  const card = row.querySelector('.msg-card');
  card.classList.add('typing');
  autoScrollPinned = true;
  scrollDown(true);

  let rawContent = '';
  let rawReasoning = '';
  let thinkStart = null;
  let thinkElapsed = null;
  let renderScheduled = false;

  const flushRender = () => {
    renderScheduled = false;
    renderAssistantContent(row, rawContent, rawReasoning, {
      streaming: true,
      thinkElapsed,
    });
    scrollDown(false);
  };
  const scheduleRender = () => {
    if (!renderScheduled) {
      renderScheduled = true;
      requestAnimationFrame(flushRender);
    }
  };

  try {
    const res = await api(endpoint, {
      method: 'POST',
      signal: activeAbortController.signal,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop();

      for (const part of parts) {
        const evMatch = part.match(/event:\s*(\w+)/);
        const dataMatch = part.match(/data:\s*(.+)/s);
        if (!evMatch || !dataMatch) continue;
        const event = evMatch[1];
        let data;
        try { data = JSON.parse(dataMatch[1]); } catch { continue; }

        if (event === 'tool_start') {
          upsertToolCard(row, { ...data, status: 'running' });
          scrollDown(false);
        } else if (event === 'tool_result') {
          upsertToolCard(row, { ...data, status: data.ok ? 'done' : 'failed' });
          scrollDown(false);
        } else if (event === 'reasoning') {
          if (thinkStart === null) thinkStart = Date.now();
          rawReasoning += data.t;
          thinkElapsed = ((Date.now() - thinkStart) / 1000).toFixed(1);
          scheduleRender();
        } else if (event === 'token') {
          rawContent += data.t;
          if (!rawReasoning && rawContent.includes('<think>') && thinkStart === null) {
            thinkStart = Date.now();
          }
          if (thinkStart !== null && !rawContent.includes('</think>') && !rawReasoning) {
            thinkElapsed = ((Date.now() - thinkStart) / 1000).toFixed(1);
          }
          scheduleRender();
        } else if (event === 'done') {
          if (userRow && data.userMessageId) userRow.dataset.msgId = String(data.userMessageId);
          row.dataset.msgId = data.messageId || '';
          row.dataset.rawContent = data.content || rawContent;
          renderAssistantContent(row, data.content || rawContent, data.reasoning || rawReasoning, {
            streaming: false,
            thinkElapsed,
          });
          setAssistantFooterMeta(row, data.tokensPerSec);
          scrollDown(false);
          if (data.context) updateContextMeter(data.context);
          if (data.title && currentChat) {
            currentChat.title = data.title;
            $('chat-title').textContent = data.title;
          }
        } else if (event === 'error') {
          throw new Error(data.error || 'Terjadi kesalahan saat streaming');
        }
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      renderAssistantContent(row, rawContent || '*(Generasi dihentikan)*', rawReasoning, {
        streaming: false,
        thinkElapsed,
      });
      toast('Generasi dihentikan');
    } else {
      renderAssistantContent(row, rawContent || `**Kesalahan:** ${err.message}`, rawReasoning, {
        streaming: false,
      });
      toast(err.message, 'error');
    }
  } finally {
    card.classList.remove('typing');
    activeAbortController = null;
    setStreamingUI(false);
    await loadChats();
    $('input').focus();
  }
}

// ── Message Rendering ────────────────────────────────────────────────────────
marked.setOptions({ breaks: true, gfm: true });

function addBubble({ id = '', role, content = '', reasoning = '', toolCalls = [], tokensPerSec = null, isLast = false }) {
  const box = $('messages');
  const row = document.createElement('div');
  row.className = `msg-row ${role}`;
  row.dataset.msgId = id || '';
  row.dataset.rawContent = content || '';

  if (role === 'assistant') {
    row.innerHTML = `
      <div class="msg-card">
        <div class="think-box hidden">
          <button type="button" class="think-toggle" aria-expanded="false">
            ${ICONS.spark}
            <span class="think-label">Proses berpikir</span>
            <span class="think-action">Lihat</span>
            ${ICONS.chevron}
          </button>
          <div class="think-body"></div>
        </div>
        <div class="tool-calls-box hidden"></div>
        <div class="msg-content"></div>
      </div>
      <div class="msg-footer">
        <button type="button" class="msg-action-btn copy-msg-btn" title="Salin jawaban">${ICONS.copy}<span>Salin</span></button>
        <button type="button" class="msg-action-btn regen-btn" title="Ulangi jawaban">${ICONS.refresh}<span>Ulangi</span></button>
        <span class="msg-tps tabular"></span>
      </div>
    `;
    if (Array.isArray(toolCalls) && toolCalls.length) {
      toolCalls.forEach((tc) => upsertToolCard(row, { ...tc, status: tc.ok === false ? 'failed' : 'done' }));
    }
    renderAssistantContent(row, content, reasoning, { streaming: false });
    setAssistantFooterMeta(row, tokensPerSec);
  } else {
    row.innerHTML = `
      <div class="msg-card">
        <div class="msg-content"></div>
      </div>
      <div class="msg-footer">
        <button type="button" class="msg-action-btn copy-msg-btn" title="Salin pesan">${ICONS.copy}<span>Salin</span></button>
        <button type="button" class="msg-action-btn edit-msg-btn" title="Edit & kirim ulang">${ICONS.edit}<span>Edit</span></button>
      </div>
    `;
    renderMarkdownInto(row.querySelector('.msg-content'), content);
  }

  // Only show Regenerate on the latest assistant message
  if (role === 'assistant' && isLast) {
    box.querySelectorAll('.regen-btn').forEach((b) => b.classList.add('hidden'));
  }

  box.appendChild(row);
  return row;
}

function setAssistantFooterMeta(row, tokensPerSec) {
  const tpsEl = row.querySelector('.msg-tps');
  if (!tpsEl) return;
  tpsEl.textContent = tokensPerSec ? `${tokensPerSec} tok/s` : '';
}

function formatToolTitle(name, args = {}) {
  if (name === 'web_search') return `Cari di web: "${args.query || ''}"`;
  if (name === 'fetch_url') return `Baca URL: ${args.url || ''}`;
  if (name === 'get_current_time') return 'Cek waktu saat ini';
  if (name === 'calculate') return `Hitung: ${args.expression || ''}`;
  return `Tool: ${name}`;
}

function upsertToolCard(row, { id, name, args = {}, status = 'running', summary = '', preview = '' }) {
  const container = row.querySelector('.tool-calls-box');
  if (!container) return;
  container.classList.remove('hidden');

  const safeId = CSS.escape ? CSS.escape(String(id || name)) : String(id || name);
  let card = container.querySelector(`.tool-card[data-tool-id="${safeId}"]`);
  if (!card) {
    card = document.createElement('div');
    card.className = `tool-card ${status}`;
    card.dataset.toolId = String(id || name);
    card.innerHTML = `
      <button type="button" class="tool-card-head">
        <span class="tool-card-dot" aria-hidden="true"></span>
        <span class="tool-card-title"></span>
        <span class="tool-card-summary"></span>
        ${ICONS.chevron}
      </button>
      <div class="tool-card-preview"></div>
    `;
    container.appendChild(card);
  }

  card.classList.remove('running', 'done', 'failed');
  card.classList.add(status);
  card.querySelector('.tool-card-title').textContent = formatToolTitle(name, args);
  card.querySelector('.tool-card-summary').textContent = status === 'running' ? 'Menjalankan…' : (summary || 'Selesai');
  if (preview) {
    card.querySelector('.tool-card-preview').textContent = preview;
  }
}

function splitThinkingClient(raw) {
  const text = raw || '';
  const paired = text.match(/^([\s\S]*?)<(?:think|thinking|thought)>([\s\S]*?)<\/(?:think|thinking|thought)>([\s\S]*)$/);
  if (paired) return { thinking: paired[2].trim(), answer: paired[3].trim(), open: false };
  const closingOnly = text.match(/^([\s\S]*?)<\/(?:think|thinking|thought)>([\s\S]*)$/);
  if (closingOnly) return { thinking: closingOnly[1].trim(), answer: closingOnly[2].trim(), open: false };
  const open = text.match(/^([\s\S]*?)<(?:think|thinking|thought)>([\s\S]*)$/);
  if (open) return { thinking: open[2], answer: '', open: true };
  return { thinking: '', answer: text, open: false };
}

function renderAssistantContent(row, rawContent, explicitReasoning = '', { streaming = false, thinkElapsed = null } = {}) {
  let thinking = explicitReasoning || '';
  let answer = rawContent || '';
  let thinkStillStreaming = false;

  if (!thinking) {
    const parsed = splitThinkingClient(rawContent);
    thinking = parsed.thinking;
    answer = parsed.answer;
    thinkStillStreaming = streaming && parsed.open;
  } else {
    thinkStillStreaming = streaming && !answer.trim();
  }

  const box = row.querySelector('.think-box');
  if (box) {
    const hasThink = !!thinking.trim();
    box.classList.toggle('hidden', !hasThink);
    box.classList.toggle('streaming', thinkStillStreaming);
    box.classList.toggle('done', hasThink && !thinkStillStreaming);

    if (hasThink) {
      const bodyEl = box.querySelector('.think-body');
      bodyEl.textContent = thinking.trim();
      const isExpanded = box.classList.contains('open');
      if (thinkStillStreaming || !isExpanded) {
        // Keep scrolled to the bottom so both live streaming and 2-line collapsed preview show the latest thinking
        requestAnimationFrame(() => { bodyEl.scrollTop = bodyEl.scrollHeight; });
      }

      const label = box.querySelector('.think-label');
      const action = box.querySelector('.think-action');

      if (thinkStillStreaming) {
        label.textContent = thinkElapsed ? `Sedang berpikir… (${thinkElapsed} dtk)` : 'Sedang berpikir…';
        if (action) action.textContent = '';
      } else {
        label.textContent = thinkElapsed ? `Proses berpikir · ${thinkElapsed} dtk` : 'Proses berpikir';
        if (action) action.textContent = isExpanded ? 'Sembunyikan' : 'Lihat';
      }
    }
  }

  row.dataset.rawContent = answer;
  renderMarkdownInto(row.querySelector('.msg-content'), answer);
}

function renderMarkdownInto(el, raw) {
  const { text: protectedText, mathSlots } = extractMath(raw || '');
  const html = marked.parse(protectedText);
  let safeHtml = DOMPurify.sanitize(html);

  if (mathSlots.length) {
    safeHtml = safeHtml.replace(/@@MATH_SLOT_(\d+)@@/g, (_, idx) => {
      const slot = mathSlots[Number(idx)];
      if (!slot) return '';
      if (window.katex) {
        try {
          return window.katex.renderToString(slot.expr, {
            displayMode: slot.display,
            throwOnError: false,
            strict: false,
          });
        } catch {
          return escapeHtml(slot.raw);
        }
      }
      return escapeHtml(slot.raw);
    });
  }

  el.innerHTML = safeHtml;
  enhanceCodeBlocks(el);
  enhanceTables(el);
}

// Protect LaTeX math ($$...$$, \[...\], \(...\), $...$) from marked while ignoring code blocks
function extractMath(src) {
  const codeSlots = [];
  const mathSlots = [];

  // 1. Temporarily mask fenced and inline code so $ inside code is untouched
  let text = src.replace(/(```[\s\S]*?```|`[^`\n]+`)/g, (m) => {
    const id = codeSlots.length;
    codeSlots.push(m);
    return `@@CODE_SLOT_${id}@@`;
  });

  const pushMath = (expr, display, raw) => {
    const id = mathSlots.length;
    mathSlots.push({ expr: expr.trim(), display, raw });
    return `@@MATH_SLOT_${id}@@`;
  };

  // 2. Display math: $$...$$ and \[...\]
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (m, expr) => pushMath(expr, true, m));
  text = text.replace(/\\\[([\s\S]+?)\\\]/g, (m, expr) => pushMath(expr, true, m));

  // 3. Inline math: \(...\) and $...$
  text = text.replace(/\\\((.+?)\\\)/g, (m, expr) => pushMath(expr, false, m));
  text = text.replace(/(^|[^\\$])\$(?!\s)((?:[^$\n]|\\\$)+?)(?<!\s)\$(?!\d)/g, (m, pre, expr) => {
    return `${pre}${pushMath(expr, false, `$${expr}$`)}`;
  });

  // 4. Restore masked code blocks
  text = text.replace(/@@CODE_SLOT_(\d+)@@/g, (_, idx) => codeSlots[Number(idx)] || '');

  return { text, mathSlots };
}

function enhanceCodeBlocks(container) {
  container.querySelectorAll('pre').forEach((pre) => {
    if (pre.parentElement?.classList.contains('code-block')) return;
    const codeEl = pre.querySelector('code');
    const langMatch = codeEl && codeEl.className.match(/language-(\S+)/);
    if (codeEl && window.hljs) {
      try {
        window.hljs.highlightElement(codeEl);
      } catch {
        // Fallback to plain code text
      }
    }
    const wrap = document.createElement('div');
    wrap.className = 'code-block';
    const head = document.createElement('div');
    head.className = 'code-block-head';
    head.innerHTML = `<span class="code-lang">${escapeHtml(langMatch ? langMatch[1] : 'text')}</span><button type="button" class="copy-code-btn">Salin</button>`;
    pre.replaceWith(wrap);
    wrap.appendChild(head);
    wrap.appendChild(pre);
  });
}

function enhanceTables(container) {
  container.querySelectorAll('table').forEach((table) => {
    if (table.parentElement?.classList.contains('table-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    table.replaceWith(wrap);
    wrap.appendChild(table);
  });
}

// ── Event Delegation on Messages ─────────────────────────────────────────────
$('messages').addEventListener('click', async (e) => {
  // Toggle tool card preview
  const toolHead = e.target.closest('.tool-card-head');
  if (toolHead) {
    toolHead.closest('.tool-card').classList.toggle('open');
    return;
  }

  // Toggle thinking box (header or collapsed 2-line preview)
  const thinkTrigger = e.target.closest('.think-toggle') || e.target.closest('.think-box.done:not(.open) .think-body');
  if (thinkTrigger) {
    const box = thinkTrigger.closest('.think-box');
    const isOpen = box.classList.toggle('open');
    const toggleBtn = box.querySelector('.think-toggle');
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(isOpen));
    const action = box.querySelector('.think-action');
    if (action && !box.classList.contains('streaming')) {
      action.textContent = isOpen ? 'Sembunyikan' : 'Lihat';
    }
    if (!isOpen) {
      const bodyEl = box.querySelector('.think-body');
      if (bodyEl) requestAnimationFrame(() => { bodyEl.scrollTop = bodyEl.scrollHeight; });
    }
    return;
  }

  // Copy code block
  const copyCodeBtn = e.target.closest('.copy-code-btn');
  if (copyCodeBtn) {
    const code = copyCodeBtn.closest('.code-block').querySelector('code').textContent;
    await navigator.clipboard.writeText(code);
    copyCodeBtn.textContent = 'Tersalin';
    copyCodeBtn.classList.add('copied');
    setTimeout(() => {
      copyCodeBtn.textContent = 'Salin';
      copyCodeBtn.classList.remove('copied');
    }, 1400);
    return;
  }

  // Copy message
  const copyMsgBtn = e.target.closest('.copy-msg-btn');
  if (copyMsgBtn) {
    const row = copyMsgBtn.closest('.msg-row');
    const text = row.dataset.rawContent || row.querySelector('.msg-content').innerText;
    await navigator.clipboard.writeText(text);
    const label = copyMsgBtn.querySelector('span');
    if (label) label.textContent = 'Tersalin';
    setTimeout(() => { if (label) label.textContent = 'Salin'; }, 1400);
    return;
  }

  // Regenerate
  if (e.target.closest('.regen-btn')) {
    regenerateLast();
    return;
  }

  // Inline Edit user message
  const editBtn = e.target.closest('.edit-msg-btn');
  if (editBtn && !isStreaming) {
    const row = editBtn.closest('.msg-row');
    startInlineEdit(row);
  }
});

function startInlineEdit(row) {
  const card = row.querySelector('.msg-card');
  const original = row.dataset.rawContent || '';
  card.innerHTML = `
    <div class="inline-edit-wrap">
      <textarea class="inline-edit-input">${escapeHtml(original)}</textarea>
      <div class="inline-edit-actions">
        <button type="button" class="btn btn-ghost btn-sm edit-cancel">Batal</button>
        <button type="button" class="btn btn-primary btn-sm edit-save">Simpan &amp; Kirim</button>
      </div>
    </div>
  `;
  const ta = card.querySelector('.inline-edit-input');
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);

  card.querySelector('.edit-cancel').onclick = () => {
    card.innerHTML = '<div class="msg-content"></div>';
    renderMarkdownInto(card.querySelector('.msg-content'), original);
  };

  card.querySelector('.edit-save').onclick = async () => {
    const nextText = ta.value.trim();
    if (!nextText || !currentChat) return;
    const msgId = row.dataset.msgId;

    if (msgId) {
      const res = await api(`/api/chats/${currentChat.id}/messages/${msgId}`, {
        method: 'PUT',
        body: JSON.stringify({ content: nextText }),
      });
      if (!res.ok) {
        toast('Gagal memperbarui pesan', 'error');
        return;
      }
      // Remove all DOM rows after this one
      while (row.nextElementSibling) row.nextElementSibling.remove();
      row.dataset.rawContent = nextText;
      card.innerHTML = '<div class="msg-content"></div>';
      renderMarkdownInto(card.querySelector('.msg-content'), nextText);
      await streamIntoAssistantBubble(`/api/chats/${currentChat.id}/regenerate`, {
        thinking: thinkingEnabled,
        tools: toolsEnabled,
      });
    } else {
      // Newly sent message without reloaded ID yet — reload chat first
      await openChat(currentChat.id);
      toast('Muat ulang obrolan selesai, silakan edit kembali.');
    }
  };
}

// ── Global Shortcuts ─────────────────────────────────────────────────────────
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeSettingsDrawer();
    closeRenameModal();
    closeMobileSidebar();
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'o') {
    e.preventDefault();
    showWelcome();
    $('input').focus();
  }
});

// ── Helpers ──────────────────────────────────────────────────────────────────
function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { day: '2-digit', month: 'short' });
}

function escapeHtml(s) {
  return (s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

init();
