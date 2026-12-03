// tools.js — Built-in local tools for OpenAI-compatible function calling
const net = require('net');

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web for current information, news, documentation, or facts. Returns titles, URLs, and snippets.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The search query string.',
          },
          max_results: {
            type: 'integer',
            description: 'Maximum number of results to return (1-8, default 5).',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description: 'Fetch and extract readable text content from a public web page URL (http or https). Use this to read articles, documentation, or search result links.',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The full http:// or https:// URL to fetch.',
          },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_current_time',
      description: 'Get the current local date, time, day of week, and timezone.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'calculate',
      description: 'Evaluate a mathematical expression accurately (supports +, -, *, /, %, **, parentheses, sqrt, pow, sin, cos, tan, log, abs, round, floor, ceil, PI, E).',
      parameters: {
        type: 'object',
        properties: {
          expression: {
            type: 'string',
            description: 'Math expression to evaluate, e.g. "(14.6 - 8.2) / 0.5" or "sqrt(144) * 3".',
          },
        },
        required: ['expression'],
      },
    },
  },
];

// ── Helpers ──────────────────────────────────────────────────────────────────
function decodeHtmlEntities(str) {
  return (str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)));
}

function stripHtml(html) {
  return decodeHtmlEntities(
    (html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function isPrivateHost(hostname) {
  const h = (hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
  if (net.isIPv4(h)) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  }
  return false;
}

// ── Tool Implementations ─────────────────────────────────────────────────────
async function toolWebSearch({ query, max_results = 5 }, signal) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, summary: 'Query kosong', content: 'Error: query is required.' };
  const limit = Math.max(1, Math.min(8, Number(max_results) || 5));

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'id,en-US;q=0.9,en;q=0.8',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();

    const results = [];
    // Parse DuckDuckGo HTML result blocks
    const linkRegex = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRegex = /<(?:a|div)[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;

    const links = [...html.matchAll(linkRegex)];
    const snippets = [...html.matchAll(snippetRegex)];

    for (let i = 0; i < Math.min(links.length, limit); i++) {
      let href = decodeHtmlEntities(links[i][1]);
      // Unwrap DuckDuckGo redirect URLs (?uddg=...)
      const uddg = href.match(/[?&]uddg=([^&]+)/);
      if (uddg) {
        try { href = decodeURIComponent(uddg[1]); } catch {}
      }
      const title = stripHtml(links[i][2]);
      const snippet = snippets[i] ? stripHtml(snippets[i][1]) : '';
      if (title && href) results.push({ title, url: href, snippet });
    }

    if (!results.length) {
      return {
        ok: true,
        summary: 'Tidak ada hasil ditemukan',
        content: `No search results found for "${q}".`,
      };
    }

    const formatted = results
      .map((r, idx) => `${idx + 1}. ${r.title}\n   URL: ${r.url}\n   ${r.snippet}`)
      .join('\n\n');

    return {
      ok: true,
      summary: `${results.length} hasil ditemukan`,
      content: formatted,
    };
  } catch (err) {
    return {
      ok: false,
      summary: `Gagal mencari (${err.message})`,
      content: `Web search failed: ${err.message}`,
    };
  } finally {
    clearTimeout(timeout);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function toolFetchUrl({ url }, signal) {
  const rawUrl = String(url || '').trim();
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, summary: 'URL tidak valid', content: `Error: invalid URL "${rawUrl}".` };
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    return { ok: false, summary: 'Protokol tidak didukung', content: 'Error: only http and https URLs are allowed.' };
  }
  if (isPrivateHost(parsed.hostname)) {
    return { ok: false, summary: 'Host lokal diblokir', content: 'Error: fetching private/local network addresses is not allowed.' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const rawText = await res.text();
    let title = '';
    let bodyText = '';

    if (contentType.includes('application/json')) {
      bodyText = rawText.slice(0, 6000);
    } else if (contentType.includes('text/html') || rawText.trim().startsWith('<')) {
      const tMatch = rawText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      title = tMatch ? stripHtml(tMatch[1]) : '';
      bodyText = stripHtml(rawText).slice(0, 6000);
    } else {
      bodyText = rawText.slice(0, 6000);
    }

    const header = title ? `Title: ${title}\nURL: ${parsed.toString()}\n\n` : `URL: ${parsed.toString()}\n\n`;
    return {
      ok: true,
      summary: title ? title.slice(0, 48) : parsed.hostname,
      content: `${header}${bodyText || '(halaman kosong)'}`,
    };
  } catch (err) {
    return {
      ok: false,
      summary: `Gagal membuka (${err.message})`,
      content: `Failed to fetch ${rawUrl}: ${err.message}`,
    };
  } finally {
    clearTimeout(timeout);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function toolGetCurrentTime() {
  const now = new Date();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const formatted = now.toLocaleString('id-ID', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  });
  return {
    ok: true,
    summary: formatted,
    content: JSON.stringify({ iso: now.toISOString(), local: formatted, timezone: tz }),
  };
}

async function toolCalculate({ expression }) {
  const expr = String(expression || '').trim();
  if (!expr) return { ok: false, summary: 'Ekspresi kosong', content: 'Error: expression is required.' };

  // Strict whitelist: digits, operators, whitespace, parens, commas, and safe Math identifiers
  const allowedTokens = expr.replace(/\b(sqrt|pow|sin|cos|tan|log|log10|exp|abs|round|floor|ceil|min|max|PI|E)\b/g, '');
  if (/[^0-9+\-*/%().,\s^]/.test(allowedTokens)) {
    return { ok: false, summary: 'Karakter tidak diizinkan', content: `Error: invalid characters in expression "${expr}".` };
  }

  try {
    const jsExpr = expr
      .replace(/\^/g, '**')
      .replace(/\b(sqrt|pow|sin|cos|tan|log|log10|exp|abs|round|floor|ceil|min|max|PI|E)\b/g, 'Math.$1');
    const result = Function(`"use strict"; return (${jsExpr});`)();
    if (typeof result !== 'number' || !Number.isFinite(result)) {
      throw new Error('Hasil bukan angka valid');
    }
    return {
      ok: true,
      summary: `= ${result}`,
      content: `${expr} = ${result}`,
    };
  } catch (err) {
    return {
      ok: false,
      summary: 'Gagal menghitung',
      content: `Calculation error for "${expr}": ${err.message}`,
    };
  }
}

async function executeTool(name, rawArgs, signal) {
  let args = rawArgs;
  if (typeof rawArgs === 'string') {
    try { args = JSON.parse(rawArgs || '{}'); } catch { args = {}; }
  }
  args = args || {};

  switch (name) {
    case 'web_search': return toolWebSearch(args, signal);
    case 'fetch_url': return toolFetchUrl(args, signal);
    case 'get_current_time': return toolGetCurrentTime();
    case 'calculate': return toolCalculate(args);
    default:
      return { ok: false, summary: `Tool tidak dikenal: ${name}`, content: `Error: unknown tool "${name}".` };
  }
}

module.exports = { TOOL_DEFINITIONS, executeTool };
