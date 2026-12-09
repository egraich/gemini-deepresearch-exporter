const MarkdownIt = require('markdown-it');
const katex = require('katex');
const hljs = require('highlight.js');

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMarkdownWithMath(rawMd, citationsMap, widgetById) {
  const placeholders = new Map();
  let tokenCounter = 0;

  function makeToken(prefix, html) {
    const key = `@@DRTOKEN_${prefix}_${tokenCounter++}@@`;
    placeholders.set(key, html);
    return key;
  }

  let src = rawMd.replace(/\r\n/g, '\n');

  // 1. Protect fenced code blocks FIRST so `$` inside code is NEVER parsed as math
  const fencedBlocks = [];
  src = src.replace(/```([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]*?)```/g, (match, lang, code) => {
    const idx = fencedBlocks.length;
    fencedBlocks.push({ lang: (lang || '').trim(), code });
    return `\n\n@@DRFENCE_${idx}@@\n\n`;
  });

  // 2. Replace [cite: 1, 2] with clickable superscript links BEFORE inline backticks
  //    (so an unclosed backtick in Gemini prose can never swallow a citation tag)
  src = src.replace(/\s*\[cite:\s*([0-9,\s]+)\]/g, (match, numsStr) => {
    const nums = numsStr
      .split(',')
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n));
    if (nums.length === 0) return '';
    const links = nums.map((n) => {
      const c = citationsMap.get(n);
      if (c && c.url) {
        return `<a class="cite-link" href="${escapeHtml(c.url)}" title="${escapeHtml(c.title)}">${n}</a>`;
      }
      return `<span>${n}</span>`;
    });
    return makeToken('CITE', `<sup class="cite-group">[${links.join(', ')}]</sup>`);
  });

  // 3. Protect inline code spans so `$` inside `code` is NEVER parsed as math
  const inlineCodes = [];
  src = src.replace(/`([^`\n]+)`/g, (match, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(code);
    return `@@DRINLINECODE_${idx}@@`;
  });

  // 4. Replace visual_element placeholders with clean block tokens
  const usedWidgets = new Set();
  src = src.replace(/^[ \t]*(http:\/\/googleusercontent\.com\/visual_element_\d+)[ \t]*$/gm, (match, id) => {
    const w = widgetById.get(id);
    if (!w) return '';
    usedWidgets.add(w.id);
    return `\n\n${makeToken('WIDGET', renderWidgetHtml(w))}\n\n`;
  });
  // Also catch inline occurrences just in case
  src = src.replace(/http:\/\/googleusercontent\.com\/visual_element_\d+/g, (id) => {
    const w = widgetById.get(id);
    if (!w) return '';
    usedWidgets.add(w.id);
    return `\n\n${makeToken('WIDGET', renderWidgetHtml(w))}\n\n`;
  });

  // 5. Extract display math: $$...$$ and \[...\]
  src = src.replace(/\$\$([\s\S]+?)\$\$/g, (match, tex) => {
    const rendered = renderKatexSafe(tex.trim(), true);
    return `\n\n${makeToken('DMATH', `<div class="math-display-wrap">${rendered}</div>`)}\n\n`;
  });
  src = src.replace(/\\\[([\s\S]+?)\\\]/g, (match, tex) => {
    const rendered = renderKatexSafe(tex.trim(), true);
    return `\n\n${makeToken('DMATH', `<div class="math-display-wrap">${rendered}</div>`)}\n\n`;
  });

  // 6. Extract inline math: \(...\) and $...$ (avoid matching currency like $100)
  src = src.replace(/\\\((.+?)\\\)/g, (match, tex) => {
    return makeToken('IMATH', renderKatexSafe(tex.trim(), false));
  });
  src = src.replace(/(^|[^\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/g, (match, lead, tex) => {
    // Skip pure currency numbers like $10 or $1,500
    if (/^\d[\d,.\s]*$/.test(tex.trim())) return match;
    return lead + makeToken('IMATH', renderKatexSafe(tex.trim(), false));
  });

  // 7. Restore inline code before markdown-it so markdown-it renders <code> cleanly
  src = src.replace(/@@DRINLINECODE_(\d+)@@/g, (_, idx) => '`' + inlineCodes[Number(idx)] + '`');

  // 8. Render markdown-it
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    typographer: false,
    breaks: false
  });

  let html = md.render(src);

  // 9. Restore fenced code blocks with crisp server-side highlight.js
  html = html.replace(/(?:<p>)?@@DRFENCE_(\d+)@@(?:<\/p>)?/g, (_, idx) => {
    const blk = fencedBlocks[Number(idx)];
    const langLabel = blk.lang ? blk.lang : 'Code';
    let highlighted;
    try {
      if (blk.lang && hljs.getLanguage(blk.lang)) {
        highlighted = hljs.highlight(blk.code, { language: blk.lang, ignoreIllegals: true }).value;
      } else {
        highlighted = hljs.highlightAuto(blk.code).value;
      }
    } catch {
      highlighted = escapeHtml(blk.code);
    }
    const lineCount = blk.code.replace(/\n$/, '').split('\n').length;
    return `
      <div class="code-card">
        <div class="code-header">
          <span class="code-lang">${escapeHtml(langLabel)}</span>
          <span class="code-meta">${lineCount} строк · полный листинг без обрезки</span>
        </div>
        <pre class="code-pre"><code class="hljs">${highlighted}</code></pre>
      </div>
    `;
  });

  // 10. Restore math, widgets, and citations tokens
  html = html.replace(/(?:<p>)?(@@DRTOKEN_(?:WIDGET|DMATH)_\d+@@)(?:<\/p>)?/g, (_, key) => placeholders.get(key) || '');
  html = html.replace(/@@DRTOKEN_[A-Z]+_\d+@@/g, (key) => placeholders.get(key) || '');

  // Append any widgets that weren't referenced by placeholder
  for (const w of widgetById.values()) {
    if (!usedWidgets.has(w.id)) {
      html += renderWidgetHtml(w);
    }
  }

  return html;
}

function renderKatexSafe(tex, displayMode) {
  try {
    return katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false
    });
  } catch {
    return `<code class="math-fallback">${escapeHtml(tex)}</code>`;
  }
}

const BADGE_BY_TYPE = {
  'multi-tab-interactive': 'Интерактивная схема · все вкладки развёрнуты',
  'interactive-simulator': 'Интерактивный симулятор · схема + пресеты',
  'interactive-filter-matrix': 'Интерактивная матрица · полный вид',
  'static-infographic': 'Визуальная инфографика'
};

function renderWidgetHtml(widget) {
  const num = widget.index + 1;
  const badge = BADGE_BY_TYPE[widget.interactiveType] || BADGE_BY_TYPE['static-infographic'];

  const blocks = [];
  blocks.push(`<section class="widget-block">`);
  blocks.push(`
    <div class="widget-head">
      <div class="widget-badge">СХЕМА #${num} &middot; ${escapeHtml(badge)}</div>
      <div class="widget-title">${escapeHtml(widget.titlePlain)}</div>
      ${widget.descriptionText ? `<div class="widget-desc">${escapeHtml(widget.descriptionText)}</div>` : ''}
    </div>
  `);

  for (const st of widget.states) {
    if (st.isTab) {
      blocks.push(`
        <div class="widget-tab-banner">
          <span class="tab-pill">Вкладка ${st.tabIndex} из ${st.tabTotal}</span>
          <span class="tab-name">${escapeHtml(st.label)}</span>
        </div>
      `);
    }
    for (let i = 0; i < st.images.length; i++) {
      const img = st.images[i];
      const partLabel =
        st.images.length > 1
          ? `<div class="widget-part-label">Фрагмент ${i + 1} из ${st.images.length}</div>`
          : '';
      blocks.push(`
        <div class="widget-image-frame">
          ${partLabel}
          <img class="widget-img" src="${img.dataUri}" alt="${escapeHtml(widget.titlePlain)}" />
        </div>
      `);
    }
  }

  if (widget.presetStates && widget.presetStates.length > 0) {
    const rows = widget.presetStates
      .map(
        (p) => `
        <tr>
          <td class="preset-name">${escapeHtml(p.label)}</td>
          <td class="preset-val">${escapeHtml(p.summary)}</td>
        </tr>
      `
      )
      .join('');
    blocks.push(`
      <div class="preset-box">
        <div class="preset-box-title">Автоматически снятые состояния интерактивных пресетов симулятора</div>
        <table class="preset-table">
          <thead>
            <tr>
              <th style="width: 28%;">Пресет / Сценарий</th>
              <th>Вычисленное состояние симулятора</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `);
  }

  blocks.push(`</section>`);
  return blocks.join('\n');
}

function renderReferencesHtml(citations) {
  if (!citations || citations.length === 0) return '';
  const items = citations
    .map(
      (c) => `
      <li id="ref-${c.num}">
        <span class="ref-num">[${c.num}]</span>
        <a href="${escapeHtml(c.url)}">${escapeHtml(c.title)}</a>
        <span class="ref-url">${escapeHtml(c.url)}</span>
      </li>
    `
    )
    .join('\n');
  return `
    <section class="references-section">
      <h2>Источники (References)</h2>
      <ol class="references-list">${items}</ol>
    </section>
  `;
}

function buildPrintHtml(report, renderedWidgets, katexCssUrl) {
  const widgetById = new Map();
  for (const w of renderedWidgets) {
    widgetById.set(w.id, w);
  }

  const bodyHtml = renderMarkdownWithMath(report.rawMarkdown, report.citationsMap, widgetById);
  const refsHtml = renderReferencesHtml(report.citations);
  const dateStr = new Date().toISOString().slice(0, 10);

  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(report.title)}</title>
  <link rel="stylesheet" href="${katexCssUrl}" />
  <style>
    @page {
      size: A4 portrait;
      margin: 12mm 11mm 14mm 11mm;
    }

    *, *::before, *::after {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }

    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #18181b;
      font-family: 'Noto Sans', 'Liberation Sans', 'DejaVu Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 9.6pt;
      line-height: 1.54;
    }

    .doc-meta-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      padding: 7px 11px;
      margin-bottom: 14px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 7px;
      font-size: 7.8pt;
      color: #475569;
    }
    .doc-meta-bar a {
      color: #1d4ed8;
      text-decoration: none;
      word-break: break-all;
    }
    .doc-meta-pill {
      white-space: nowrap;
      font-weight: 600;
      color: #0f172a;
      background: #e2e8f0;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 7.2pt;
    }

    /* Headings */
    h1 {
      margin: 0 0 12px 0;
      font-size: 18pt;
      line-height: 1.24;
      font-weight: 700;
      color: #0f172a;
      letter-spacing: -0.015em;
      break-after: avoid;
      page-break-after: avoid;
    }
    h2 {
      margin: 20px 0 8px 0;
      padding-bottom: 4px;
      border-bottom: 1.5px solid #e2e8f0;
      font-size: 13pt;
      line-height: 1.3;
      font-weight: 700;
      color: #0f172a;
      break-after: avoid;
      page-break-after: avoid;
    }
    h3 {
      margin: 14px 0 6px 0;
      font-size: 10.8pt;
      line-height: 1.35;
      font-weight: 700;
      color: #1e293b;
      break-after: avoid;
      page-break-after: avoid;
    }
    h4 {
      margin: 11px 0 5px 0;
      font-size: 9.8pt;
      font-weight: 700;
      color: #334155;
      break-after: avoid;
      page-break-after: avoid;
    }

    p {
      margin: 0 0 8px 0;
      orphans: 3;
      widows: 3;
    }

    ul, ol {
      margin: 0 0 10px 0;
      padding-left: 20px;
    }
    li {
      margin-bottom: 4px;
    }
    li > p {
      margin-bottom: 4px;
    }

    a {
      color: #1d4ed8;
      text-decoration: none;
    }

    hr {
      border: none;
      border-top: 1px solid #cbd5e1;
      margin: 16px 0;
    }

    blockquote {
      margin: 10px 0;
      padding: 8px 12px;
      border-left: 3px solid #2563eb;
      background: #f8fafc;
      color: #1e293b;
      border-radius: 0 6px 6px 0;
    }

    /* Inline citations */
    .cite-group {
      font-size: 7.2pt;
      line-height: 1;
      vertical-align: super;
      color: #2563eb;
      margin-left: 1px;
      font-weight: 600;
    }
    .cite-link {
      color: #2563eb;
      text-decoration: none;
    }

    /* Inline code */
    :not(pre) > code {
      font-family: 'DejaVu Sans Mono', 'Liberation Mono', 'Consolas', monospace;
      font-size: 8.3pt;
      background: #f1f5f9;
      color: #0f3d91;
      border: 1px solid #e2e8f0;
      border-radius: 4px;
      padding: 0.5px 4px;
      overflow-wrap: anywhere;
      word-break: break-word;
    }

    /* Code blocks: HIGH CONTRAST LIGHT THEME, ZERO SCROLLBARS, FULL WRAPPING */
    .code-card {
      margin: 12px 0;
      border: 1px solid #cbd5e1;
      border-radius: 7px;
      background: #f8fafc;
      overflow: visible;
      break-inside: auto;
      page-break-inside: auto;
    }
    .code-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 5px 10px;
      background: #eef2f6;
      border-bottom: 1px solid #cbd5e1;
      border-radius: 6px 6px 0 0;
      font-size: 8pt;
      color: #334155;
      break-after: avoid;
      page-break-after: avoid;
    }
    .code-lang {
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #0f172a;
    }
    .code-meta {
      font-family: 'DejaVu Sans Mono', 'Liberation Mono', monospace;
      font-size: 7.3pt;
      color: #64748b;
    }
    .code-pre {
      margin: 0;
      padding: 9px 11px;
      background: #f8fafc;
      color: #1f2328;
      font-family: 'DejaVu Sans Mono', 'Liberation Mono', 'Consolas', monospace;
      font-size: 7.9pt;
      line-height: 1.42;
      white-space: pre-wrap !important;
      overflow-wrap: anywhere !important;
      word-break: break-word !important;
      overflow: visible !important;
      max-height: none !important;
      tab-size: 4;
      border-radius: 0 0 6px 6px;
    }
    .code-pre code {
      background: transparent;
      border: none;
      padding: 0;
      font-family: inherit;
      font-size: inherit;
      color: #1f2328;
      white-space: pre-wrap !important;
      overflow-wrap: anywhere !important;
    }

    /* GitHub-Light Highlight.js high-contrast palette */
    .hljs { color: #1f2328; }
    .hljs-doctag, .hljs-keyword, .hljs-meta .hljs-keyword,
    .hljs-template-tag, .hljs-template-variable, .hljs-type,
    .hljs-variable.language_ { color: #cf222e; font-weight: 600; }
    .hljs-title, .hljs-title.class_, .hljs-title.class_.inherited__,
    .hljs-title.function_ { color: #8250df; font-weight: 600; }
    .hljs-attr, .hljs-attribute, .hljs-literal, .hljs-meta,
    .hljs-number, .hljs-operator, .hljs-variable,
    .hljs-selector-attr, .hljs-selector-class, .hljs-selector-id { color: #0550ae; }
    .hljs-regexp, .hljs-string, .hljs-meta .hljs-string { color: #0a3069; }
    .hljs-built_in, .hljs-symbol { color: #953800; }
    .hljs-comment, .hljs-code, .hljs-formula { color: #57606a; font-style: italic; }
    .hljs-name, .hljs-quote, .hljs-selector-tag, .hljs-selector-pseudo { color: #116329; }
    .hljs-subst { color: #1f2328; }
    .hljs-section { color: #0550ae; font-weight: 700; }

    /* Tables: ZERO RIGHT CLIPPING, REPEATING HEADERS */
    table {
      width: 100%;
      max-width: 100%;
      border-collapse: collapse;
      margin: 12px 0;
      font-size: 8.1pt;
      line-height: 1.36;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      break-inside: auto;
    }
    thead {
      display: table-header-group;
    }
    thead tr {
      break-after: avoid;
      page-break-after: avoid;
    }
    tr {
      break-inside: avoid;
      page-break-inside: avoid;
    }
    th {
      background: #f1f5f9;
      color: #0f172a;
      font-weight: 700;
      text-align: left;
      padding: 6px 7px;
      border: 1px solid #cbd5e1;
      vertical-align: top;
      overflow-wrap: break-word;
    }
    td {
      padding: 5px 7px;
      border: 1px solid #e2e8f0;
      vertical-align: top;
      color: #1e293b;
      overflow-wrap: break-word;
      word-break: normal;
    }
    tbody tr:nth-child(even) {
      background: #f8fafc;
    }
    td code, th code {
      font-size: 7.4pt;
      padding: 0.5px 3px;
      overflow-wrap: anywhere;
      word-break: break-word;
    }

    /* Math formulas (KaTeX) */
    .math-display-wrap {
      margin: 10px 0;
      padding: 6px 8px;
      background: #fafbfc;
      border: 1px solid #eef2f6;
      border-radius: 6px;
      overflow: visible;
      text-align: center;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .math-display-wrap .katex-display {
      margin: 0 !important;
      overflow: visible !important;
    }
    .katex {
      color: #0f172a;
      font-size: 1.02em;
    }

    /* Interactive widgets / Infographics */
    .widget-block {
      margin: 14px 0;
      padding: 10px 12px;
      background: #f8fafc;
      border: 1px solid #cbd5e1;
      border-radius: 9px;
      break-inside: auto;
    }
    .widget-head {
      margin-bottom: 8px;
      break-after: avoid;
      page-break-after: avoid;
    }
    .widget-badge {
      display: inline-block;
      font-size: 7pt;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: #1d4ed8;
      background: #dbeafe;
      border: 1px solid #bfdbfe;
      padding: 2px 7px;
      border-radius: 999px;
      margin-bottom: 5px;
    }
    .widget-title {
      font-size: 10.6pt;
      font-weight: 700;
      color: #0f172a;
      line-height: 1.3;
      margin-bottom: 3px;
    }
    .widget-desc {
      font-size: 8.2pt;
      color: #475569;
      line-height: 1.4;
    }
    .widget-tab-banner {
      display: flex;
      align-items: center;
      gap: 8px;
      margin: 10px 0 6px 0;
      padding: 5px 9px;
      background: #eff6ff;
      border: 1px solid #bfdbfe;
      border-radius: 6px;
      break-after: avoid;
      page-break-after: avoid;
    }
    .tab-pill {
      font-size: 7.2pt;
      font-weight: 700;
      color: #ffffff;
      background: #2563eb;
      padding: 1.5px 7px;
      border-radius: 999px;
      white-space: nowrap;
    }
    .tab-name {
      font-size: 8.8pt;
      font-weight: 600;
      color: #1e3a8a;
    }
    .widget-image-frame {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 7px;
      padding: 4px;
      margin: 6px 0;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .widget-part-label {
      font-size: 7pt;
      color: #64748b;
      text-align: right;
      padding: 0 4px 3px 0;
      font-family: 'DejaVu Sans Mono', monospace;
    }
    .widget-img {
      display: block;
      width: 100%;
      height: auto;
      border-radius: 4px;
    }

    /* Simulator presets table */
    .preset-box {
      margin-top: 8px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 7px;
      padding: 8px 10px;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .preset-box-title {
      font-size: 8.2pt;
      font-weight: 700;
      color: #0f172a;
      margin-bottom: 5px;
    }
    .preset-table {
      margin: 0;
      font-size: 7.6pt;
    }
    .preset-name {
      font-weight: 600;
      color: #0f172a;
    }
    .preset-val {
      font-family: 'DejaVu Sans Mono', 'Liberation Mono', monospace;
      font-size: 7.2pt;
      color: #1e293b;
      overflow-wrap: anywhere;
    }

    /* References */
    .references-section {
      margin-top: 20px;
      padding-top: 10px;
      border-top: 2px solid #cbd5e1;
    }
    .references-list {
      list-style: none;
      padding-left: 0;
      margin: 8px 0 0 0;
      column-count: 2;
      column-gap: 16px;
      font-size: 7.2pt;
      line-height: 1.35;
    }
    .references-list li {
      margin-bottom: 5px;
      break-inside: avoid;
      page-break-inside: avoid;
      overflow-wrap: anywhere;
    }
    .ref-num {
      font-weight: 700;
      color: #1d4ed8;
      margin-right: 3px;
    }
    .ref-url {
      display: block;
      color: #64748b;
      font-size: 6.6pt;
      word-break: break-all;
    }
  </style>
</head>
<body>
  <div class="doc-meta-bar">
    <div>
      <strong>Gemini Deep Research</strong> &middot; Источник:
      <a href="${escapeHtml(report.originalUrl)}">${escapeHtml(report.originalUrl)}</a>
    </div>
    <div class="doc-meta-pill">DeepResearch v2 &middot; ${dateStr}</div>
  </div>
  <main class="report-root">
    ${bodyHtml}
    ${refsHtml}
  </main>
</body>
</html>`;
}

async function compilePdfFromHtml(browser, html) {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 794, height: 1123, deviceScaleFactor: 2 });
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 25000 }).catch(() => {});

    // Wait for KaTeX fonts and images
    await page
      .evaluate(async () => {
        if (document.fonts && document.fonts.ready) {
          await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2500))]);
        }
        const imgs = Array.from(document.querySelectorAll('img'));
        await Promise.all(
          imgs.map((im) =>
            im.complete
              ? Promise.resolve()
              : new Promise((r) => {
                  im.onload = r;
                  im.onerror = r;
                })
          )
        );
      })
      .catch(() => {});

    // Layout safety guard: auto-fit wide KaTeX display formulas and wide tables so ZERO clipping occurs!
    await page.evaluate(() => {
      const rootW = document.querySelector('.report-root')?.clientWidth || 700;

      // 1. Scale down any display math wider than container
      document.querySelectorAll('.math-display-wrap').forEach((wrap) => {
        const kd = wrap.querySelector('.katex-display, .katex');
        if (!kd) return;
        const avail = wrap.clientWidth - 16;
        const needed = kd.scrollWidth;
        if (needed > avail && avail > 100) {
          const ratio = Math.max(0.58, (avail / needed) * 0.98);
          kd.style.fontSize = `${(ratio * 100).toFixed(1)}%`;
        }
      });

      // 2. Auto-fit any wide table that exceeds printable width
      document.querySelectorAll('table').forEach((tbl) => {
        if (tbl.scrollWidth > rootW + 2) {
          tbl.style.fontSize = '7.4pt';
          tbl.querySelectorAll('th, td').forEach((c) => {
            c.style.padding = '4px 5px';
          });
        }
        if (tbl.scrollWidth > rootW + 2) {
          tbl.style.tableLayout = 'fixed';
          tbl.style.fontSize = '6.9pt';
          tbl.querySelectorAll('th, td').forEach((c) => {
            c.style.overflowWrap = 'anywhere';
            c.style.wordBreak = 'break-word';
          });
        }
      });
    });

    await new Promise((r) => setTimeout(r, 100));

    const brandName = (process.env.BRAND_NAME || 'Gemini DeepResearch Exporter').replace(/[<>]/g, '');
    const pdfBuffer = await page.pdf({
      format: 'A4',
      landscape: false,
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate: `
        <div style="width:100%;font-size:7.5px;color:#64748b;padding:0 11mm;display:flex;justify-content:space-between;font-family:sans-serif;">
          <span>${brandName}</span>
          <span><span class="pageNumber"></span> / <span class="totalPages"></span></span>
        </div>
      `
    });

    return Buffer.from(pdfBuffer);
  } finally {
    await page.close().catch(() => {});
  }
}

module.exports = {
  buildPrintHtml,
  compilePdfFromHtml
};
