const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const puppeteer = require('puppeteer-core');

const { validateAndParseShareUrl, resolveShareUrl, fetchGeminiReport } = require('./geminiFetcher');
const { renderAllWidgets } = require('./widgetRenderer');
const { buildLlmMarkdown, buildMetadataJson } = require('./markdownBuilder');
const { buildPrintHtml, compilePdfFromHtml } = require('./pdfBuilder');
const { buildZipBundle } = require('./bundleBuilder');

const app = express();
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT) || 3820;
const HOST = process.env.HOST || '0.0.0.0';

app.use(cors());
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Некорректный JSON в запросе' });
  }
  next(err);
});

// Resolve public base URL dynamically from PUBLIC_URL env or incoming request host
function getPublicBaseUrl(req) {
  const envUrl = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (envUrl) return envUrl;
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  const host = (req.get('x-forwarded-host') || req.get('host') || `localhost:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

// Serve templated HTML/SEO/LLM endpoints dynamically BEFORE static middleware
const publicDir = path.join(__dirname, '..', 'public');
const templatedFiles = [
  { route: '/', file: 'index.html', contentType: 'text/html; charset=utf-8' },
  { route: '/index.html', file: 'index.html', contentType: 'text/html; charset=utf-8' },
  { route: '/llms.txt', file: 'llms.txt', contentType: 'text/markdown; charset=utf-8' },
  { route: '/llms-full.txt', file: 'llms-full.txt', contentType: 'text/markdown; charset=utf-8' },
  { route: '/robots.txt', file: 'robots.txt', contentType: 'text/plain; charset=utf-8' },
  { route: '/sitemap.xml', file: 'sitemap.xml', contentType: 'application/xml; charset=utf-8' }
];
for (const tpl of templatedFiles) {
  const fullPath = path.join(publicDir, tpl.file);
  if (!fs.existsSync(fullPath)) continue;
  const rawContent = fs.readFileSync(fullPath, 'utf8');
  app.get(tpl.route, (req, res) => {
    const baseUrl = getPublicBaseUrl(req);
    res.setHeader('Content-Type', tpl.contentType);
    res.send(rawContent.replace(/\{\{BASE_URL\}\}/g, baseUrl));
  });
}

// Serve remaining static frontend assets (favicons, manifest, etc.)
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir, { index: false }));
}

// Serve local KaTeX dist (CSS + WOFF2 fonts) so Chromium PDF builds 100% locally with zero CDN latency
const katexDistDir = path.dirname(require.resolve('katex/dist/katex.min.css'));
app.use('/vendor/katex', express.static(katexDistDir));

// Temporary storage for generated artifacts
const RENDERS_DIR = path.join(os.tmpdir(), 'deepresearch-v2-renders');
fs.mkdirSync(RENDERS_DIR, { recursive: true });

// Clean up orphaned artifact files left over from previous restarts
try {
  for (const name of fs.readdirSync(RENDERS_DIR)) {
    try {
      fs.unlinkSync(path.join(RENDERS_DIR, name));
    } catch {}
  }
} catch {}

// Disk-bounded LRU cache by shareId (TTL + strict max bytes on disk)
const CACHE_TTL_MS = Math.max(60000, Number(process.env.CACHE_TTL_MS) || 3600000);
const CACHE_MAX_BYTES = Math.max(10 * 1024 * 1024, Number(process.env.CACHE_MAX_BYTES) || 300 * 1024 * 1024);
const shareCache = new Map(); // shareId -> cacheEntry (Map order = LRU)
const urlToShareId = new Map(); // normalized originalUrl -> shareId
let cacheTotalBytes = 0;

function deleteFilesSafe(paths) {
  for (const p of paths) {
    if (p && fs.existsSync(p)) {
      try {
        fs.unlinkSync(p);
      } catch {}
    }
  }
}

function getCacheEntryPaths(entry) {
  return [entry.pdfPath, entry.mdPath, entry.zipPath, entry.jsonPath].filter(Boolean);
}

function cacheFilesExist(entry) {
  return Boolean(
    entry &&
      entry.pdfPath &&
      entry.mdPath &&
      entry.zipPath &&
      entry.jsonPath &&
      fs.existsSync(entry.pdfPath) &&
      fs.existsSync(entry.mdPath) &&
      fs.existsSync(entry.zipPath) &&
      fs.existsSync(entry.jsonPath)
  );
}

function evictCacheEntry(shareId, reason = 'evict') {
  const entry = shareCache.get(shareId);
  if (!entry) return;
  shareCache.delete(shareId);
  cacheTotalBytes = Math.max(0, cacheTotalBytes - (entry.totalBytes || 0));
  for (const u of entry.originalUrls) {
    if (urlToShareId.get(u) === shareId) {
      urlToShareId.delete(u);
    }
  }
  deleteFilesSafe(getCacheEntryPaths(entry));
  console.log(
    `[CACHE ${reason.toUpperCase()}] shareId=${shareId} freed=${entry.totalBytes}B (total=${cacheTotalBytes}B/${CACHE_MAX_BYTES}B)`
  );
}

function enforceCacheLimits() {
  const now = Date.now();
  for (const [sid, entry] of Array.from(shareCache.entries())) {
    if (now - entry.createdAt > CACHE_TTL_MS || !cacheFilesExist(entry)) {
      evictCacheEntry(sid, 'expired');
    }
  }
  while (cacheTotalBytes > CACHE_MAX_BYTES && shareCache.size > 0) {
    const oldestShareId = shareCache.keys().next().value;
    evictCacheEntry(oldestShareId, 'lru-limit');
  }
}

function getCachedByShareId(shareId) {
  if (!shareId) return null;
  const entry = shareCache.get(shareId);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > CACHE_TTL_MS || !cacheFilesExist(entry)) {
    evictCacheEntry(shareId, 'expired');
    return null;
  }
  // Refresh LRU position
  shareCache.delete(shareId);
  entry.lastAccessedAt = Date.now();
  shareCache.set(shareId, entry);
  return entry;
}

function getCachedByUrl(rawUrl) {
  const norm = String(rawUrl || '').trim();
  const mappedShareId = urlToShareId.get(norm);
  if (mappedShareId) {
    return getCachedByShareId(mappedShareId);
  }
  const m = norm.match(/gemini\.google\.com\/share\/([a-zA-Z0-9_-]+)/);
  if (m) {
    return getCachedByShareId(m[1]);
  }
  return null;
}

function putCacheEntry(shareId, originalUrl, entryData) {
  if (!shareId) return;
  if (shareCache.has(shareId)) {
    evictCacheEntry(shareId, 'replace');
  }
  const totalBytes =
    (entryData.sizes?.pdf || 0) +
    (entryData.sizes?.markdown || 0) +
    (entryData.sizes?.bundle || 0) +
    (entryData.sizes?.json || 0);

  // If a single report exceeds the entire disk budget, keep it uncached (owned by job only)
  if (totalBytes > CACHE_MAX_BYTES) {
    console.warn(`[CACHE SKIP] shareId=${shareId} size=${totalBytes}B exceeds CACHE_MAX_BYTES=${CACHE_MAX_BYTES}B`);
    return false;
  }

  const originalUrls = new Set();
  if (originalUrl) {
    const norm = String(originalUrl).trim();
    originalUrls.add(norm);
    urlToShareId.set(norm, shareId);
  }

  const entry = {
    shareId,
    originalUrls,
    createdAt: Date.now(),
    lastAccessedAt: Date.now(),
    totalBytes,
    ...entryData
  };
  shareCache.set(shareId, entry);
  cacheTotalBytes += totalBytes;
  enforceCacheLimits();
  return true;
}

// In-memory job store (TTL 1 hour)
const jobs = new Map();
setInterval(() => {
  const now = Date.now();
  enforceCacheLimits();
  for (const [id, job] of jobs.entries()) {
    if (now - job.createdAt > CACHE_TTL_MS) {
      cleanupJobFiles(job);
      jobs.delete(id);
    }
  }
}, 300000);

function cleanupJobFiles(job) {
  if (job.cachedShareId && shareCache.has(job.cachedShareId)) {
    // Files are owned by shareCache; do not unlink while cached
    return;
  }
  deleteFilesSafe([job.pdfPath, job.mdPath, job.zipPath, job.jsonPath]);
}

function getChromeExecutablePath() {
  const envCandidates = [
    process.env.CHROME_BIN,
    process.env.PUPPETEER_EXECUTABLE_PATH
  ];

  const home = os.homedir();
  const platform = process.platform;
  let osCandidates = [];

  if (platform === 'darwin') {
    osCandidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      path.join(home, 'Applications/Chromium.app/Contents/MacOS/Chromium'),
      '/opt/homebrew/bin/chromium',
      '/usr/local/bin/chromium'
    ];
  } else if (platform === 'win32') {
    const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    osCandidates = [
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(localApp, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(localApp, 'Chromium', 'Application', 'chrome.exe')
    ];
  } else {
    osCandidates = [
      '/usr/local/bin/chrome-headless-shell',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/brave-browser',
      '/usr/bin/microsoft-edge',
      '/snap/bin/chromium'
    ];
  }

  for (const p of [...envCandidates, ...osCandidates].filter(Boolean)) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function getHeadlessMode(chromePath) {
  const envMode = (process.env.PUPPETEER_HEADLESS_MODE || '').trim().toLowerCase();
  if (envMode === 'shell' || envMode === 'new') return envMode;
  if (chromePath && chromePath.includes('headless-shell')) return 'shell';
  return 'new';
}

// Warm singleton Chromium manager (protects VPS RAM/CPU & eliminates cold boot)
let browserInstance = null;
let browserJobsCount = 0;
let browserIdleTimer = null;
const MAX_JOBS_PER_BROWSER = 20;
const BROWSER_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

function resetBrowserIdleTimer() {
  if (browserIdleTimer) clearTimeout(browserIdleTimer);
  browserIdleTimer = setTimeout(async () => {
    if (browserInstance) {
      console.log('[BROWSER] Closing idle Chromium instance to free RAM');
      const b = browserInstance;
      browserInstance = null;
      browserJobsCount = 0;
      try {
        await b.close();
      } catch {}
    }
  }, BROWSER_IDLE_TIMEOUT_MS);
  if (browserIdleTimer.unref) browserIdleTimer.unref();
}

async function getBrowser() {
  const chromePath = getChromeExecutablePath();
  if (!chromePath) {
    throw new Error('Chromium/Chrome не найден на сервере.');
  }

  if (browserInstance && browserInstance.connected && browserJobsCount >= MAX_JOBS_PER_BROWSER) {
    console.log('[BROWSER] Recycling Chromium after', browserJobsCount, 'jobs');
    const old = browserInstance;
    browserInstance = null;
    browserJobsCount = 0;
    try {
      await old.close();
    } catch {}
  }

  if (!browserInstance || !browserInstance.connected) {
    const headlessMode = getHeadlessMode(chromePath);
    browserInstance = await puppeteer.launch({
      executablePath: chromePath,
      headless: headlessMode,
      protocolTimeout: 120000,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-blink-features=AutomationControlled',
        '--disable-extensions',
        '--no-first-run',
        '--window-size=900,1100',
        '--lang=ru-RU,ru,en-US,en'
      ]
    });
    browserJobsCount = 0;
    browserInstance.on('disconnected', () => {
      browserInstance = null;
      browserJobsCount = 0;
    });
    console.log(`[BROWSER] Launched warm browser (${headlessMode}: ${chromePath})`);
  }

  browserJobsCount++;
  resetBrowserIdleTimer();
  return browserInstance;
}

// Sequential queue: strictly 1 render job at a time to protect VPN/VPS resources
let renderQueue = Promise.resolve();
function enqueueJob(task) {
  renderQueue = renderQueue.then(task).catch((err) => {
    console.error('[QUEUE ERROR]', err);
  });
}

function makeSafeBaseName(title) {
  const cleaned = String(title || 'Gemini_Deep_Research')
    .replace(/[\/\\?%*:|"<>]/g, '')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 80);
  return cleaned || 'Gemini_Deep_Research';
}

function applyCacheHitToJob(job, cachedEntry, elapsedMs = 0) {
  job.cached = true;
  job.cachedShareId = cachedEntry.shareId;
  job.title = cachedEntry.title;
  job.baseName = cachedEntry.baseName;
  job.filename = cachedEntry.filename;
  job.stats = cachedEntry.stats;
  job.sizes = cachedEntry.sizes;
  job.pdfPath = cachedEntry.pdfPath;
  job.mdPath = cachedEntry.mdPath;
  job.jsonPath = cachedEntry.jsonPath;
  job.zipPath = cachedEntry.zipPath;
  job.elapsedMs = elapsedMs;
  job.status = 'done';
  job.progress = 100;
  job.message = 'Готово мгновенно (из кэша)!';
}

function handleStartExtraction(req, res) {
  const rawUrl = (req.body?.url || req.query.url || '').toString().trim();
  const forceRefresh = Boolean(
    req.body?.force || req.body?.nocache || req.query.force === '1' || req.query.nocache === '1'
  );
  if (!rawUrl) {
    return res.status(400).json({ error: 'Отсутствует параметр url' });
  }

  try {
    validateAndParseShareUrl(rawUrl);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const chromePath = getChromeExecutablePath();
  if (!chromePath) {
    return res.status(500).json({ error: 'Chromium браузер не найден на сервере.' });
  }

  const jobId = crypto.randomUUID();
  const job = {
    id: jobId,
    url: rawUrl,
    forceRefresh,
    cached: false,
    cachedShareId: null,
    status: 'queued',
    progress: 6,
    message: 'В очереди обработки...',
    createdAt: Date.now(),
    elapsedMs: null,
    title: null,
    baseName: null,
    filename: null,
    stats: null,
    pdfPath: null,
    mdPath: null,
    zipPath: null,
    jsonPath: null,
    sizes: null,
    error: null
  };
  jobs.set(jobId, job);

  // Instant 0ms cache hit if this URL or canonical shareId is already cached
  if (!forceRefresh) {
    const cached = getCachedByUrl(rawUrl);
    if (cached) {
      applyCacheHitToJob(job, cached, 0);
      console.log(`[JOB CACHE HIT] ${jobId} -> shareId=${cached.shareId} (instant, 0ms)`);
      return res.json({
        jobId,
        status: 'done',
        cached: true,
        pollUrl: `/api/status/${jobId}`
      });
    }
  }

  console.log(`[JOB CREATED] ${jobId} -> ${rawUrl}${forceRefresh ? ' (force)' : ''}`);
  enqueueJob(() => processJob(job));

  res.json({
    jobId,
    status: 'queued',
    cached: false,
    pollUrl: `/api/status/${jobId}`
  });
}

app.get('/health', (req, res) => {
  const chromePath = getChromeExecutablePath();
  res.json({
    status: 'ok',
    service: 'deepresearch-llm-extractor',
    version: '2.0.0',
    engine: 'direct-rpc + clean-rebuild + interactive-unfolder',
    chromeAvailable: Boolean(chromePath),
    headlessMode: getHeadlessMode(chromePath),
    warmBrowser: Boolean(browserInstance && browserInstance.connected),
    activeJobs: jobs.size,
    cache: {
      entries: shareCache.size,
      bytes: cacheTotalBytes,
      maxBytes: CACHE_MAX_BYTES,
      ttlMs: CACHE_TTL_MS
    }
  });
});

app.post('/api/extract', handleStartExtraction);
app.post('/api/render', handleStartExtraction);

app.get('/api/status/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Задача не найдена или истекла (TTL 1 час)' });
  }

  const isDone = job.status === 'done';
  res.json({
    id: job.id,
    status: job.status,
    cached: Boolean(job.cached),
    progress: job.progress,
    message: job.message,
    title: job.title,
    filename: job.filename,
    baseName: job.baseName,
    stats: job.stats,
    sizes: job.sizes,
    elapsedMs: job.elapsedMs,
    error: job.error,
    downloadUrl: isDone ? `/api/download/${job.id}/pdf` : null,
    downloads: isDone
      ? {
          pdf: `/api/download/${job.id}/pdf`,
          markdown: `/api/download/${job.id}/markdown`,
          bundle: `/api/download/${job.id}/bundle`,
          json: `/api/download/${job.id}/json`
        }
      : null,
    previewMarkdownUrl: isDone ? `/api/preview/${job.id}/markdown` : null
  });
});

function sendArtifact(req, res, type) {
  const job = jobs.get(req.params.jobId);
  if (!job || job.status !== 'done') {
    return res.status(404).send('Файл еще не готов или задача истекла.');
  }

  const map = {
    pdf: { path: job.pdfPath, mime: 'application/pdf', ext: 'pdf' },
    markdown: { path: job.mdPath, mime: 'text/markdown; charset=utf-8', ext: 'md' },
    bundle: { path: job.zipPath, mime: 'application/zip', ext: 'zip' },
    json: { path: job.jsonPath, mime: 'application/json; charset=utf-8', ext: 'json' }
  };

  const spec = map[type];
  if (!spec || !spec.path || !fs.existsSync(spec.path)) {
    return res.status(404).send('Запрошенный формат файла не найден.');
  }

  const dlName = `${job.baseName}.${spec.ext}`;
  res.setHeader('Content-Type', spec.mime);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(dlName)}`);
  fs.createReadStream(spec.path).pipe(res);
}

app.get('/api/download/:jobId', (req, res) => sendArtifact(req, res, 'pdf'));
app.get('/api/download/:jobId/pdf', (req, res) => sendArtifact(req, res, 'pdf'));
app.get('/api/download/:jobId/markdown', (req, res) => sendArtifact(req, res, 'markdown'));
app.get('/api/download/:jobId/bundle', (req, res) => sendArtifact(req, res, 'bundle'));
app.get('/api/download/:jobId/json', (req, res) => sendArtifact(req, res, 'json'));

app.get('/api/preview/:jobId/markdown', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.status !== 'done' || !job.mdPath || !fs.existsSync(job.mdPath)) {
    return res.status(404).json({ error: 'Markdown не найден' });
  }
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  fs.createReadStream(job.mdPath).pipe(res);
});

async function processJob(job) {
  const tStart = Date.now();
  job.status = 'processing';
  const setProgress = (progress, message) => {
    job.progress = progress;
    job.message = message;
  };

  try {
    // 0. Check shareId cache (covers short-URL -> long-URL deduplication & queued duplicates)
    if (!job.forceRefresh) {
      const directCached = getCachedByUrl(job.url);
      if (directCached) {
        applyCacheHitToJob(job, directCached, Date.now() - tStart);
        console.log(`[JOB CACHE HIT] ${job.id} -> shareId=${directCached.shareId} in ${job.elapsedMs}ms`);
        return;
      }
      setProgress(10, 'Проверка кэша и ссылки Google Gemini...');
      const resolvedMeta = await resolveShareUrl(job.url);
      const cachedByShareId = getCachedByShareId(resolvedMeta.shareId);
      if (cachedByShareId) {
        const normUrl = String(job.url).trim();
        cachedByShareId.originalUrls.add(normUrl);
        urlToShareId.set(normUrl, resolvedMeta.shareId);
        applyCacheHitToJob(job, cachedByShareId, Date.now() - tStart);
        console.log(`[JOB CACHE HIT] ${job.id} -> shareId=${cachedByShareId.shareId} (resolved) in ${job.elapsedMs}ms`);
        return;
      }
    }

    // 1. Fast Direct RPC extraction (with automatic Chromium fallback)
    const report = await fetchGeminiReport(job.url, getBrowser, setProgress);
    job.title = report.title;
    job.baseName = makeSafeBaseName(report.title);
    job.filename = `${job.baseName}.pdf`;
    console.log(
      `[JOB ${job.id}] Extracted via ${report.fetchMethod} in ${Date.now() - tStart}ms: "${report.title}" (${report.stats.chars} chars, ${report.widgets.length} widgets, ${report.citations.length} citations)`
    );

    // 2. Launch/reuse warm Chromium for interactive widget rendering & clean PDF compilation
    const browser = await getBrowser();

    let renderedWidgets = [];
    if (report.widgets.length > 0) {
      setProgress(35, `Развертка ${report.widgets.length} интерактивных схем и вкладок...`);
      renderedWidgets = await renderAllWidgets(browser, report.widgets, setProgress);
    }

    // 3. Build LLM-Optimized Markdown (.md) + Metadata (.json)
    setProgress(74, 'Сборка LLM-оптимизированного Markdown и метаданных...');
    const standaloneMd = buildLlmMarkdown(report, renderedWidgets, { includeAssetLinks: false });
    const bundleMd = buildLlmMarkdown(report, renderedWidgets, { includeAssetLinks: true });
    const metadataJson = buildMetadataJson(report, renderedWidgets);

    // 4. Build Clean Print HTML & compile A4 PDF via local KaTeX fonts
    setProgress(82, 'Компиляция чистого A4 PDF (код, таблицы, KaTeX, схемы)...');
    const katexCssUrl = `http://127.0.0.1:${PORT}/vendor/katex/katex.min.css`;
    const printHtml = buildPrintHtml(report, renderedWidgets, katexCssUrl);
    const pdfBuffer = await compilePdfFromHtml(browser, printHtml);

    // 5. Write artifacts & build ZIP Multimodal Bundle
    setProgress(93, 'Упаковка Multimodal LLM Bundle (.zip)...');
    const pdfPath = path.join(RENDERS_DIR, `${job.id}.pdf`);
    const mdPath = path.join(RENDERS_DIR, `${job.id}.md`);
    const jsonPath = path.join(RENDERS_DIR, `${job.id}.json`);
    const zipPath = path.join(RENDERS_DIR, `${job.id}.zip`);

    fs.writeFileSync(pdfPath, pdfBuffer);
    fs.writeFileSync(mdPath, standaloneMd, 'utf8');
    fs.writeFileSync(jsonPath, JSON.stringify(metadataJson, null, 2), 'utf8');

    const zipRes = await buildZipBundle({
      outPath: zipPath,
      markdownBundle: bundleMd,
      pdfBuffer,
      metadataJson,
      renderedWidgets
    });

    const unfoldedStates = renderedWidgets.reduce(
      (acc, w) => acc + w.states.length + (w.presetStates?.length || 0),
      0
    );
    const totalWidgetImages = renderedWidgets.reduce(
      (acc, w) => acc + w.states.reduce((sAcc, st) => sAcc + st.images.length, 0),
      0
    );

    job.pdfPath = pdfPath;
    job.mdPath = mdPath;
    job.jsonPath = jsonPath;
    job.zipPath = zipPath;
    job.stats = {
      ...report.stats,
      unfoldedStates,
      widgetImages: totalWidgetImages,
      fetchMethod: report.fetchMethod
    };
    job.sizes = {
      pdf: pdfBuffer.length,
      markdown: Buffer.byteLength(standaloneMd, 'utf8'),
      bundle: zipRes.size,
      json: fs.statSync(jsonPath).size
    };

    if (report.shareId) {
      const stored = putCacheEntry(report.shareId, job.url, {
        title: job.title,
        baseName: job.baseName,
        filename: job.filename,
        stats: job.stats,
        sizes: job.sizes,
        pdfPath,
        mdPath,
        jsonPath,
        zipPath
      });
      if (stored) {
        job.cachedShareId = report.shareId;
      }
    }
    job.elapsedMs = Date.now() - tStart;
    job.status = 'done';
    job.progress = 100;
    job.message = `Готово за ${(job.elapsedMs / 1000).toFixed(1)} сек.!`;

    console.log(
      `[JOB SUCCESS] ${job.id}: PDF=${job.sizes.pdf}B, MD=${job.sizes.markdown}B, ZIP=${job.sizes.bundle}B in ${job.elapsedMs}ms`
    );
  } catch (err) {
    console.error(`[JOB ERROR] ${job.id}:`, err);
    job.status = 'error';
    job.error = err.message || 'Произошла ошибка при обработке отчета.';
    job.elapsedMs = Date.now() - tStart;
  }
}

const server = app.listen(PORT, HOST, () => {
  const displayHost = HOST === '0.0.0.0' ? 'localhost' : HOST;
  console.log(`[DEEPRESEARCH v2] Listening on http://${displayHost}:${PORT} (bound to ${HOST}:${PORT})`);
});

async function gracefulShutdown(signal) {
  console.log(`[SHUTDOWN] Received ${signal}, closing server & browser...`);
  if (browserIdleTimer) clearTimeout(browserIdleTimer);
  if (browserInstance) {
    try {
      await browserInstance.close();
    } catch {}
    browserInstance = null;
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
