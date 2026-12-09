const http = require('http');
const https = require('https');

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_SOCS = 'SOCS=CAESEwgDEgk2ODIwMzc5NDQaAmVuIAEaBgiA_LyaBg';

function httpsRequest(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === 'http:' ? http : https;
    const req = client.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: parsed.pathname + parsed.search,
        method: opts.method || 'GET',
        timeout: opts.timeout || 20000,
        headers: {
          'User-Agent': DEFAULT_UA,
          'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
          ...(opts.headers || {})
        }
      },
      (res) => {
        if (opts.noBody) {
          res.destroy();
          return resolve({ status: res.statusCode, headers: res.headers, body: '' });
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('HTTP request timeout'));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function validateAndParseShareUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Неверный формат URL ссылки.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Поддерживаются только HTTP/HTTPS ссылки.');
  }
  const isShort = parsed.hostname === 'share.gemini.google';
  const isLong = parsed.hostname === 'gemini.google.com' && parsed.pathname.startsWith('/share/');
  if (!isShort && !isLong) {
    throw new Error('Поддерживаются только ссылки share.gemini.google/... или gemini.google.com/share/...');
  }
  return { parsed, isShort, isLong };
}

async function resolveShareUrl(rawUrl) {
  const { parsed, isShort } = validateAndParseShareUrl(rawUrl);
  let targetUrl = parsed.toString();
  const cookies = [DEFAULT_SOCS];

  if (isShort) {
    const res = await httpsRequest(targetUrl, { method: 'GET', timeout: 10000, noBody: true });
    if (Array.isArray(res.headers['set-cookie'])) {
      for (const c of res.headers['set-cookie']) {
        const pair = c.split(';')[0].trim();
        if (pair) cookies.push(pair);
      }
    }
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      targetUrl = new URL(res.headers.location, targetUrl).toString();
    } else if (res.status === 404) {
      throw new Error('Ссылка на отчет Gemini не найдена (HTTP 404).');
    }
  }

  const m = targetUrl.match(/\/share\/([a-zA-Z0-9_-]+)/);
  if (!m) {
    throw new Error('Не удалось извлечь идентификатор отчета (shareId) из ссылки.');
  }
  return {
    originalUrl: rawUrl.trim(),
    resolvedUrl: targetUrl,
    shareId: m[1],
    cookies
  };
}

function extractRpcInnerFromBatch(rawBody) {
  if (!rawBody || typeof rawBody !== 'string') return null;
  const lines = rawBody.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('[[')) continue;
    let outer;
    try {
      outer = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!Array.isArray(outer)) continue;
    for (const item of outer) {
      if (Array.isArray(item) && item[0] === 'wrb.fr' && item[1] === 'ujx1Bf') {
        if (typeof item[2] === 'string' && item[2].length > 10) {
          return JSON.parse(item[2]);
        }
        // Check explicit Google RPC error codes (e.g. [5] = NOT_FOUND)
        if (item[2] === null && Array.isArray(item[5])) {
          const code = item[5][0];
          if (code === 5 || code === 7) {
            throw new Error('Ссылка на отчет Gemini не существует или доступ к ней закрыт.');
          }
        }
      }
    }
  }
  return null;
}

async function fetchRpcDirect(shareId, cookies = [DEFAULT_SOCS]) {
  const fReq = JSON.stringify([[['ujx1Bf', JSON.stringify([null, shareId, [4]]), null, 'generic']]]);
  const body = 'f.req=' + encodeURIComponent(fReq) + '&';
  const url = `https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=ujx1Bf&source-path=%2Fshare%2F${encodeURIComponent(shareId)}&hl=en&rt=c`;

  const res = await httpsRequest(url, {
    method: 'POST',
    timeout: 30000,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'Origin': 'https://gemini.google.com',
      'Referer': `https://gemini.google.com/share/${shareId}`,
      'Cookie': cookies.join('; ')
    },
    body
  });

  if (res.status !== 200) {
    throw new Error(`RPC HTTP ${res.status}`);
  }
  const inner = extractRpcInnerFromBatch(res.body);
  if (!inner) {
    throw new Error('Пустой ответ RPC ujx1Bf');
  }
  return inner;
}

async function fetchRpcViaPuppeteer(resolvedUrl, browser) {
  const page = await browser.newPage();
  let capturedInner = null;
  try {
    await page.setUserAgent(DEFAULT_UA);
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
    await page.setCookie(
      { name: 'SOCS', value: 'CAESEwgDEgk2ODIwMzc5NDQaAmVuIAEaBgiA_LyaBg', domain: '.google.com', path: '/' },
      { name: 'SOCS', value: 'CAESEwgDEgk2ODIwMzc5NDQaAmVuIAEaBgiA_LyaBg', domain: '.gemini.google.com', path: '/' }
    );
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const t = req.resourceType();
      if (t === 'image' || t === 'media' || t === 'font') return req.abort();
      req.continue();
    });
    page.on('response', async (res) => {
      if (capturedInner) return;
      if (res.url().includes('batchexecute') && res.url().includes('ujx1Bf')) {
        try {
          const text = await res.text();
          const parsed = extractRpcInnerFromBatch(text);
          if (parsed) capturedInner = parsed;
        } catch {}
      }
    });

    await page.goto(resolvedUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    const deadline = Date.now() + 25000;
    while (!capturedInner && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    return capturedInner;
  } finally {
    await page.close().catch(() => {});
  }
}

function stripHtmlTags(str) {
  if (!str) return '';
  return String(str)
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function fallbackTitleFromUrl(url) {
  try {
    const u = new URL(url);
    const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    if (seg && seg.length > 3) {
      return `${u.hostname} — ${seg.replace(/[_-]+/g, ' ').slice(0, 90)}`;
    }
    return u.hostname;
  } catch {
    return url;
  }
}

function extractCitationsFromMetadata(c5) {
  const byNum = new Map();
  if (!Array.isArray(c5)) return byNum;

  for (const entry of c5) {
    if (!entry || typeof entry !== 'object') continue;
    for (const val of Object.values(entry)) {
      if (!Array.isArray(val)) continue;
      for (const item of val) {
        if (!Array.isArray(item) || !Array.isArray(item[0]) || !Array.isArray(item[1])) continue;
        const tag = String(item[0][0] || '');
        const nums = (tag.match(/\d+/g) || []).map((n) => parseInt(n, 10));
        const srcs = item[1];
        for (let i = 0; i < nums.length && i < srcs.length; i++) {
          const num = nums[i];
          if (byNum.has(num)) continue;
          const s = srcs[i];
          const info = Array.isArray(s) && Array.isArray(s[3]) && Array.isArray(s[3][0]) ? s[3][0] : null;
          if (!info) continue;
          const url = typeof info[1] === 'string' ? info[1].trim() : null;
          if (!url || !/^https?:\/\//i.test(url)) continue;
          let title = typeof info[2] === 'string' && info[2].trim() ? info[2].trim() : null;
          if (!title || title.toLowerCase() === 'untitled') {
            title = fallbackTitleFromUrl(url);
          }
          let domain = '';
          try {
            domain = new URL(url).hostname.replace(/^www\./, '');
          } catch {}
          byNum.set(num, { num, url, title, domain });
        }
      }
    }
  }
  return byNum;
}

function extractWidgetsFromRc12(rc12) {
  const widgets = [];
  if (!Array.isArray(rc12) || !Array.isArray(rc12[68])) return widgets;
  for (let i = 0; i < rc12[68].length; i++) {
    const item = rc12[68][i];
    if (!Array.isArray(item) || !Array.isArray(item[0])) continue;
    const meta = item[0];
    const id = typeof meta[0] === 'string' ? meta[0] : `http://googleusercontent.com/visual_element_${i}`;
    const titleHtml = typeof meta[2] === 'string' ? meta[2] : `Визуальный блок #${i + 1}`;
    const descriptionHtml = typeof meta[3] === 'string' ? meta[3] : '';
    const rawHtml = typeof item[1] === 'string' ? item[1] : (typeof item[2] === 'string' ? item[2] : '');
    if (!rawHtml || !rawHtml.trim()) continue;
    widgets.push({
      index: i,
      id,
      titleHtml,
      titlePlain: stripHtmlTags(titleHtml),
      descriptionHtml,
      descriptionText: stripHtmlTags(descriptionHtml),
      rawHtml
    });
  }
  return widgets;
}

function parseGeminiPayload(inner, meta) {
  const turns = Array.isArray(inner) && Array.isArray(inner[0]) && Array.isArray(inner[0][1]) ? inner[0][1] : null;
  if (!turns || turns.length === 0) {
    throw new Error('Структура отчета Gemini не распознана (пустой список сообщений).');
  }

  // Prefer Deep Research immersive report in rc[30]
  let bestReport = null;
  let allWidgets = [];
  let citationsMap = new Map();

  for (const turn of turns) {
    const rc = Array.isArray(turn?.[3]?.[0]?.[0]) ? turn[3][0][0] : null;
    if (!rc) continue;

    const widgets = extractWidgetsFromRc12(rc[12]);
    if (widgets.length > 0) {
      allWidgets.push(...widgets);
    }

    if (Array.isArray(rc[30]) && Array.isArray(rc[30][0]) && typeof rc[30][0][4] === 'string' && rc[30][0][4].length > 200) {
      const doc = rc[30][0];
      const md = doc[4];
      const shortTitle = typeof doc[2] === 'string' ? doc[2].trim() : '';
      const cMap = extractCitationsFromMetadata(doc[5]);
      for (const [k, v] of cMap.entries()) citationsMap.set(k, v);
      if (!bestReport || md.length > bestReport.rawMarkdown.length) {
        bestReport = {
          isDeepResearch: true,
          shortTitle,
          rawMarkdown: md
        };
      }
    }
  }

  // Fallback for regular shared Gemini chats (not Deep Research immersive doc)
  if (!bestReport) {
    const parts = [];
    for (const turn of turns) {
      const userPrompt = turn?.[2]?.[0]?.[0];
      const modelText = turn?.[3]?.[0]?.[0]?.[1]?.[0];
      if (typeof userPrompt === 'string' && userPrompt.trim() && turns.length > 1) {
        parts.push(`## Запрос\n\n${userPrompt.trim()}`);
      }
      if (typeof modelText === 'string' && modelText.trim()) {
        parts.push(modelText.trim());
      }
    }
    const combined = parts.join('\n\n---\n\n');
    if (combined.length < 50) {
      throw new Error('Не удалось извлечь текст отчета из ссылки Gemini.');
    }
    bestReport = {
      isDeepResearch: false,
      shortTitle: '',
      rawMarkdown: combined
    };
  }

  // Deduplicate widgets by id
  const widgetMap = new Map();
  for (const w of allWidgets) {
    if (!widgetMap.has(w.id)) widgetMap.set(w.id, w);
  }
  const widgets = Array.from(widgetMap.values());

  // Determine canonical title from H1 in markdown, else shortTitle
  const h1Match = bestReport.rawMarkdown.match(/^#\s+(.+)$/m);
  const title = (h1Match ? stripHtmlTags(h1Match[1]).replace(/\*\*/g, '').trim() : '') ||
    bestReport.shortTitle ||
    'Gemini Deep Research Report';

  const citations = Array.from(citationsMap.values()).sort((a, b) => a.num - b.num);

  // Compute report stats
  const codeBlockMatches = [...bestReport.rawMarkdown.matchAll(/```[^\n]*\n([\s\S]*?)```/g)];
  const codeLines = codeBlockMatches.reduce((acc, m) => acc + m[1].split('\n').length, 0);
  const tableBlocks = (bestReport.rawMarkdown.match(/\n\|[^\n]+\|\n\|[\s:-]+\|/g) || []).length;
  const displayMath = (bestReport.rawMarkdown.match(/\$\$[\s\S]+?\$\$/g) || []).length;

  return {
    title,
    shortTitle: bestReport.shortTitle || title,
    isDeepResearch: bestReport.isDeepResearch,
    shareId: meta.shareId,
    originalUrl: meta.originalUrl,
    resolvedUrl: meta.resolvedUrl,
    rawMarkdown: bestReport.rawMarkdown,
    citations,
    citationsMap,
    widgets,
    stats: {
      chars: bestReport.rawMarkdown.length,
      codeBlocks: codeBlockMatches.length,
      codeLines,
      tables: tableBlocks,
      displayMath,
      citations: citations.length,
      widgets: widgets.length
    }
  };
}

async function fetchGeminiReport(rawUrl, getBrowserFn, onProgress) {
  onProgress?.(12, 'Разрешение короткой ссылки Google Gemini...');
  const meta = await resolveShareUrl(rawUrl);

  onProgress?.(22, 'Прямая загрузка структуры отчета (RPC)...');
  let inner = null;
  let fetchMethod = 'direct-rpc';
  try {
    inner = await fetchRpcDirect(meta.shareId, meta.cookies);
  } catch (err) {
    // If explicitly "doesn't exist", fail fast without launching browser
    if (err.message.includes('не существует') || err.message.includes('404')) {
      throw err;
    }
    console.warn(`[FETCH] Direct RPC failed (${err.message}), switching to Chromium RPC fallback...`);
    fetchMethod = 'chromium-rpc';
    onProgress?.(28, 'Резервная загрузка через браузерный движок...');
    const browser = await getBrowserFn();
    inner = await fetchRpcViaPuppeteer(meta.resolvedUrl, browser);
    if (!inner) {
      throw new Error('Не удалось получить данные отчета от Gemini (возможна блокировка или удалённая ссылка).');
    }
  }

  const parsed = parseGeminiPayload(inner, meta);
  parsed.fetchMethod = fetchMethod;
  return parsed;
}

module.exports = {
  validateAndParseShareUrl,
  resolveShareUrl,
  fetchGeminiReport
};
