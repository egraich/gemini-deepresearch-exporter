const VIEWPORT_WIDTH = 900;
const DEVICE_SCALE_FACTOR = 2;
// Printable A4 width is ~710px at 96dpi (210mm - 20mm margins).
// When a 900px widget image fits 710px wide, height scales by 710/900 = 0.789.
// Keeping each DOM slice <= 1060px means rendered height <= 836px, fitting comfortably on one A4 page with caption/padding!
const MAX_SLICE_DOM_HEIGHT = 1060;
const MIN_SLICE_DOM_HEIGHT = 240;

async function prepareWidgetPage(page, rawHtml) {
  await page.setViewport({
    width: VIEWPORT_WIDTH,
    height: 1000,
    deviceScaleFactor: DEVICE_SCALE_FACTOR
  });
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);

  // Block only heavy tracking/media, allow Google Fonts or local/CDN libs if any widget uses Chart.js/D3
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const u = req.url();
    const t = req.resourceType();
    if (t === 'media' || u.includes('doubleclick') || u.includes('analytics')) {
      return req.abort();
    }
    req.continue();
  });

  await page.setContent(rawHtml, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});

  // Wait briefly for fonts & scripts (SVG/Canvas charts) to finish drawing
  await page
    .evaluate(async () => {
      if (document.fonts && document.fonts.ready) {
        await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]);
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    })
    .catch(() => {});
  await new Promise((r) => setTimeout(r, 250));

  // Enforce clean light mode, zero animations, zero clipped scrollbars inside widget
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'light');
    document.documentElement.classList.remove('dark', 'dark-theme');
    document.body?.classList.remove('dark', 'dark-theme');

    const style = document.createElement('style');
    style.id = 'dr-widget-normalize';
    style.textContent = `
      *, *::before, *::after {
        transition: none !important;
        animation: none !important;
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
      }
      html, body {
        margin: 0 !important;
        padding: 14px 16px !important;
        background: #ffffff !important;
        overflow: visible !important;
        height: auto !important;
        min-height: 0 !important;
        max-height: none !important;
        box-sizing: border-box !important;
      }
      [style*="overflow"], .table-wrap, .table-wrapper, .scroll-container, .horizontal-scroll {
        overflow: visible !important;
        max-height: none !important;
      }
      table {
        width: 100% !important;
        max-width: 100% !important;
      }
      td, th {
        overflow-wrap: break-word !important;
        word-break: break-word !important;
      }
    `;
    document.head?.appendChild(style);
  });

  await new Promise((r) => setTimeout(r, 120));
}

async function measureCleanSliceRanges(page) {
  // Collapse viewport height briefly so scrollHeight / body rect reflects TRUE content height with zero empty bottom tail
  await page.setViewport({
    width: VIEWPORT_WIDTH,
    height: 120,
    deviceScaleFactor: DEVICE_SCALE_FACTOR
  });
  await new Promise((r) => setTimeout(r, 40));

  return page.evaluate((maxSliceH, minSliceH) => {
    const bodyRect = document.body.getBoundingClientRect();
    const offsetY = -bodyRect.top;
    const bodyStyle = getComputedStyle(document.body);
    const padBottom = parseFloat(bodyStyle.paddingBottom) || 14;

    // Measure actual visual bottom across all rendered elements
    let maxElemBottom = 0;
    document.querySelectorAll('body *').forEach((el) => {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return;
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.width > 0) {
        const b = r.bottom + offsetY;
        if (b > maxElemBottom) maxElemBottom = b;
      }
    });

    const totalH = Math.ceil(
      Math.max(
        maxElemBottom + padBottom,
        document.body?.offsetHeight || 0
      )
    );
    const totalW = Math.ceil(
      Math.max(
        document.documentElement.clientWidth,
        Math.min(document.body?.scrollWidth || 0, 1100)
      )
    );

    if (totalH <= maxSliceH + 60) {
      return { totalW, totalH, slices: [{ y: 0, height: totalH }] };
    }

    // Collect clean horizontal cut candidates (edges of rows, cards, panels, sections, svgs)
    const candidateSet = new Set([0, totalH]);
    const selectors = 'tr, section, article, svg, canvas, .card, [class*="panel"], [class*="grid"], [class*="controls"], [class*="sim"], [class*="legend"], [class*="chart"], [class*="footer"], [class*="sources"], header, footer, h2, h3';
    const els = Array.from(document.querySelectorAll(selectors));

    const rootWrapper = document.body.children.length === 1 ? document.body.children[0] : document.body;
    if (rootWrapper) {
      for (const ch of rootWrapper.children) els.push(ch);
    }

    // Collect non-splittable vertical intervals (table rows, badges, text lines, cards, svgs)
    const atomicBoxes = [];
    document.querySelectorAll('tr, td, th, svg, canvas, p, h1, h2, h3, button, span[class*="badge"], span[class*="tag"], span[class*="pill"]').forEach((el) => {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return;
      const r = el.getBoundingClientRect();
      if (r.height > 4 && r.height < maxSliceH * 0.85 && r.width > 12) {
        atomicBoxes.push({ top: r.top + offsetY, bottom: r.bottom + offsetY });
      }
    });

    for (const el of els) {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.height < 16 || r.width < 40) continue;
      const top = Math.floor(r.top + offsetY) - 1;
      const bottom = Math.ceil(r.bottom + offsetY) + 1;
      if (top > 40 && top < totalH - 40) candidateSet.add(top);
      if (bottom > 40 && bottom < totalH - 40) candidateSet.add(bottom);
    }

    const candidates = Array.from(candidateSet).sort((a, b) => a - b);

    function crossings(y) {
      let c = 0;
      for (const b of atomicBoxes) {
        if (b.top - 2 < y && b.bottom + 2 > y) c++;
      }
      return c;
    }

    const slices = [];
    let curY = 0;
    while (curY < totalH - 10) {
      const remaining = totalH - curY;
      if (remaining <= maxSliceH + 60) {
        slices.push({ y: curY, height: remaining });
        break;
      }

      const targetMax = curY + maxSliceH;
      const targetMin = curY + minSliceH;

      let bestY = null;
      let bestScore = Infinity;
      for (const cand of candidates) {
        if (cand < targetMin || cand > targetMax + 45) continue;
        const cr = crossings(cand);
        const overPenalty = cand > targetMax ? (cand - targetMax) * 15 : 0;
        const score = cr * 10000 + overPenalty + Math.max(0, targetMax - cand);
        if (score < bestScore) {
          bestScore = score;
          bestY = cand;
        }
      }

      if (!bestY || bestY <= curY + 80) {
        bestY = targetMax;
      }

      slices.push({ y: curY, height: bestY - curY });
      curY = bestY;
    }

    return { totalW, totalH, slices };
  }, MAX_SLICE_DOM_HEIGHT, MIN_SLICE_DOM_HEIGHT);
}

async function captureStateSlices(page, prefix) {
  const { totalW, totalH, slices } = await measureCleanSliceRanges(page);
  const captureW = Math.max(VIEWPORT_WIDTH, totalW);
  await page.setViewport({
    width: captureW,
    height: Math.min(Math.max(totalH + 20, 800), 6000),
    deviceScaleFactor: DEVICE_SCALE_FACTOR
  });
  await new Promise((r) => setTimeout(r, 80));

  const images = [];
  for (let i = 0; i < slices.length; i++) {
    const sl = slices[i];
    const buf = await page.screenshot({
      type: 'png',
      clip: {
        x: 0,
        y: sl.y,
        width: captureW,
        height: Math.max(10, sl.height)
      }
    });
    images.push({
      filename: slices.length > 1 ? `${prefix}_part${i + 1}.png` : `${prefix}.png`,
      width: captureW,
      height: sl.height,
      buffer: buf,
      dataUri: `data:image/png;base64,${buf.toString('base64')}`
    });
  }
  return { width: captureW, height: totalH, images };
}

async function extractStructuredWidgetText(page) {
  return page.evaluate(() => {
    // Extract clean Markdown tables from any <table> inside the widget
    const tables = [];
    document.querySelectorAll('table').forEach((tbl) => {
      const rows = [];
      tbl.querySelectorAll('tr').forEach((tr) => {
        const st = getComputedStyle(tr);
        if (st.display === 'none' || st.visibility === 'hidden') return;
        const cells = Array.from(tr.querySelectorAll('th, td')).map((c) =>
          (c.innerText || '').replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|')
        );
        if (cells.length > 0 && cells.some((c) => c.length > 0)) {
          rows.push(cells);
        }
      });
      if (rows.length >= 2) {
        const colCount = Math.max(...rows.map((r) => r.length));
        const normalized = rows.map((r) => {
          while (r.length < colCount) r.push('');
          return r;
        });
        const mdLines = [
          '| ' + normalized[0].join(' | ') + ' |',
          '| ' + normalized[0].map(() => '---').join(' | ') + ' |',
          ...normalized.slice(1).map((r) => '| ' + r.join(' | ') + ' |')
        ];
        tables.push(mdLines.join('\n'));
      }
    });

    // Extract SVG text labels (axis titles, annotations, callouts)
    const svgTexts = [];
    document.querySelectorAll('svg').forEach((svg) => {
      const labels = Array.from(svg.querySelectorAll('text'))
        .map((t) => (t.textContent || '').replace(/\s+/g, ' ').trim())
        .filter((t) => t.length > 1 && !/^\d+$/.test(t));
      const dedup = [...new Set(labels)];
      if (dedup.length > 0) svgTexts.push(dedup.join(' · '));
    });

    // Visible plain text (excluding hidden elements & scripts)
    const visibleText = (document.body?.innerText || '')
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return {
      tables,
      svgTexts,
      visibleText,
      rowCount: document.querySelectorAll('tr').length,
      svgCount: document.querySelectorAll('svg').length,
      canvasCount: document.querySelectorAll('canvas').length
    };
  });
}

async function detectInteractiveControls(page) {
  return page.evaluate(() => {
    const allButtons = Array.from(document.querySelectorAll('button, [role="tab"]')).map((el, idx) => {
      el.setAttribute('data-dr-btn-idx', String(idx));
      const txt = (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const cls = (el.className?.toString?.() || '').toLowerCase();
      const role = (el.getAttribute('role') || '').toLowerCase();
      const isActive =
        el.getAttribute('aria-selected') === 'true' ||
        cls.includes('active') ||
        cls.includes('selected');
      const isStepper =
        cls.includes('step') ||
        txt === '+' ||
        txt === '-' ||
        txt === '−' ||
        txt.length === 0;
      const isFilter =
        cls.includes('filter') ||
        cls.includes('pill') ||
        /^(все|all)\b/i.test(txt);
      const isTab =
        role === 'tab' ||
        cls.includes('tab') ||
        cls.includes('scenario') ||
        cls.includes('mode-btn') ||
        cls.includes('view-btn');
      const isPreset =
        cls.includes('preset') ||
        cls.includes('example') ||
        cls.includes('sample');
      return { idx, txt, cls, role, isActive, isStepper, isFilter, isTab, isPreset };
    });

    const tabs = allButtons.filter((b) => b.isTab && !b.isStepper && !b.isFilter);
    const presets = allButtons.filter((b) => b.isPreset && !b.isStepper && !b.isTab);
    const filters = allButtons.filter((b) => b.isFilter && !b.isStepper);
    const hasAllActiveFilter = filters.some((f) => f.isActive && /^(все|all)\b/i.test(f.txt));

    const sliders = document.querySelectorAll('input[type="range"]').length;
    const steppers = allButtons.filter((b) => b.isStepper).length;

    return {
      tabs: tabs.slice(0, 6),
      presets: presets.slice(0, 8),
      filters: filters.slice(0, 8),
      hasAllActiveFilter,
      isSimulator: presets.length > 0 || sliders > 0 || steppers >= 2
    };
  });
}

function diffLines(baseText, nextText) {
  const baseLines = new Set(baseText.split('\n').map((l) => l.trim()).filter(Boolean));
  const nextLines = nextText.split('\n').map((l) => l.trim()).filter(Boolean);
  const changed = nextLines.filter((l) => !baseLines.has(l));
  return changed.join(' | ').slice(0, 420);
}

async function renderSingleWidget(browser, widget) {
  const page = await browser.newPage();
  try {
    await prepareWidgetPage(page, widget.rawHtml);
    const controls = await detectInteractiveControls(page);
    const defaultStruct = await extractStructuredWidgetText(page);

    const states = [];
    const presetStates = [];
    let interactiveType = 'static-infographic';

    if (controls.tabs.length >= 2) {
      // Multi-tab interactive diagram (e.g., Scenario A / B / C): capture EVERY tab visually + textually!
      interactiveType = 'multi-tab-interactive';
      for (let ti = 0; ti < controls.tabs.length; ti++) {
        const tab = controls.tabs[ti];
        await page.evaluate((btnIdx) => {
          const el = document.querySelector(`[data-dr-btn-idx="${btnIdx}"]`);
          if (el) el.click();
        }, tab.idx);
        await new Promise((r) => setTimeout(r, 220));
        await page
          .evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
          .catch(() => {});

        const cap = await captureStateSlices(page, `widget_${widget.index + 1}_tab_${ti + 1}`);
        const stText = await extractStructuredWidgetText(page);
        states.push({
          label: tab.txt || `Вкладка ${ti + 1}`,
          isTab: true,
          tabIndex: ti + 1,
          tabTotal: controls.tabs.length,
          width: cap.width,
          height: cap.height,
          images: cap.images,
          structured: stText
        });
      }
    } else {
      // Default state screenshot (sliced cleanly along row/card boundaries if tall)
      const cap = await captureStateSlices(page, `widget_${widget.index + 1}`);
      states.push({
        label: null,
        isTab: false,
        width: cap.width,
        height: cap.height,
        images: cap.images,
        structured: defaultStruct
      });

      if (controls.presets.length >= 2) {
        interactiveType = 'interactive-simulator';
        // Capture full DOM text lines for EVERY preset, then diff across presets to extract exact dynamic outputs!
        const rawSnapshots = [];
        for (const preset of controls.presets) {
          await page.evaluate((btnIdx) => {
            const el = document.querySelector(`[data-dr-btn-idx="${btnIdx}"]`);
            if (el) el.click();
          }, preset.idx);
          await new Promise((r) => setTimeout(r, 150));

          const snap = await page.evaluate(() => {
            // Collect compact labeled rows (label + value pairs or short cards)
            const rows = [];
            document.querySelectorAll('div, li, tr, p').forEach((el) => {
              if (el.children.length === 2) {
                const a = (el.children[0].innerText || '').replace(/\s+/g, ' ').trim().replace(/:+$/, '');
                const b = (el.children[1].innerText || '').replace(/\s+/g, ' ').trim();
                if (
                  a && b && a.length <= 42 && b.length <= 64 &&
                  !a.includes(':') && !b.includes(':') &&
                  !a.includes('−') && !b.includes('−') && !b.includes('+')
                ) {
                  rows.push(`${a}: ${b}`);
                }
              }
            });
            const lines = (document.body?.innerText || '')
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l.length > 0 && l !== '−' && l !== '+' && l !== '-');
            return { rows: [...new Set(rows)], lines };
          });
          rawSnapshots.push({ label: preset.txt, ...snap });
        }

        // Find rows/lines that vary across presets (true dynamic simulator outputs!)
        const rowFreq = new Map();
        for (const s of rawSnapshots) {
          for (const r of new Set(s.rows)) rowFreq.set(r, (rowFreq.get(r) || 0) + 1);
        }
        const lineFreq = new Map();
        for (const s of rawSnapshots) {
          for (const l of new Set(s.lines)) lineFreq.set(l, (lineFreq.get(l) || 0) + 1);
        }

        const totalPresets = rawSnapshots.length;
        for (const s of rawSnapshots) {
          // Keep rows that are NOT identical across all presets (and skip raw single-digit stepper counts)
          const dynRows = s.rows.filter((r) => rowFreq.get(r) < totalPresets);
          // Also capture lines that vary across presets (like final verdict badges or explanations)
          const dynLines = s.lines.filter(
            (l) =>
              lineFreq.get(l) < totalPresets &&
              !/^\d+$/.test(l) &&
              !dynRows.some((r) => r.includes(l))
          );
          const combined = [...dynRows, ...dynLines];
          const dedup = [];
          for (const item of combined) {
            if (!dedup.some((prev) => prev.includes(item) || item.includes(prev))) {
              dedup.push(item);
            }
          }
          presetStates.push({
            label: s.label,
            summary: dedup.slice(0, 8).join(' · ').slice(0, 480) || s.rows.slice(0, 4).join(' · ')
          });
        }
      } else if (controls.isSimulator) {
        interactiveType = 'interactive-simulator';
      } else if (controls.filters.length > 0) {
        interactiveType = 'interactive-filter-matrix';
      }
    }

    return {
      ...widget,
      interactiveType,
      states,
      presetStates,
      controlsSummary: {
        tabs: controls.tabs.map((t) => t.txt),
        presets: controls.presets.map((p) => p.txt),
        filters: controls.filters.map((f) => f.txt)
      }
    };
  } finally {
    await page.close().catch(() => {});
  }
}

async function renderAllWidgets(browser, widgets, onProgress) {
  const rendered = [];
  for (let i = 0; i < widgets.length; i++) {
    const pct = 35 + Math.round(((i + 1) / Math.max(widgets.length, 1)) * 35);
    onProgress?.(pct, `Рендеринг и развертка интерактивной схемы ${i + 1}/${widgets.length}...`);
    const res = await renderSingleWidget(browser, widgets[i]);
    rendered.push(res);
  }
  return rendered;
}

module.exports = {
  renderAllWidgets
};
