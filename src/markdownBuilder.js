const TYPE_LABELS = {
  'multi-tab-interactive': 'Интерактивная многовкладочная схема (Explorable Explanation)',
  'interactive-simulator': 'Интерактивный симулятор с пресетами (Explorable Explanation)',
  'interactive-filter-matrix': 'Интерактивная фильтруемая матрица / таблица',
  'static-infographic': 'Визуальная инфографика / схема'
};

function formatWidgetMarkdown(widget, { includeAssetLinks = false } = {}) {
  const lines = [];
  const num = widget.index + 1;
  const typeLabel = TYPE_LABELS[widget.interactiveType] || TYPE_LABELS['static-infographic'];

  lines.push('');
  lines.push(`<!-- BEGIN INTERACTIVE VISUAL #${num}: ${widget.titlePlain} -->`);
  lines.push(`> ### 📊 Схема / Инфографика #${num}: ${widget.titlePlain}`);
  lines.push(`> **Тип блока:** ${typeLabel}`);
  if (widget.descriptionText) {
    lines.push(`> **Описание:** ${widget.descriptionText}`);
  }
  if (includeAssetLinks) {
    lines.push(`> **Оригинальный интерактивный HTML:** [\`widget_${num}.html\`](./interactive_widgets/widget_${num}.html)`);
  }

  for (let si = 0; si < widget.states.length; si++) {
    const st = widget.states[si];
    if (st.isTab) {
      lines.push(`>`);
      lines.push(`> #### Вкладка ${st.tabIndex}/${st.tabTotal}: ${st.label}`);
    }
    if (includeAssetLinks && st.images?.length) {
      for (const img of st.images) {
        const alt = st.isTab
          ? `${widget.titlePlain} — ${st.label}`
          : widget.titlePlain;
        lines.push(`> ![${alt}](./assets/${img.filename})`);
      }
    }

    // Emit extracted structured tables or clean text/SVG annotations
    if (st.structured?.tables?.length > 0) {
      lines.push('');
      for (const tbl of st.structured.tables) {
        lines.push(tbl);
        lines.push('');
      }
    } else if (st.structured) {
      if (st.structured.svgTexts?.length > 0) {
        lines.push(`> **Ключевые подписи на диаграмме (SVG):** ${st.structured.svgTexts.join(' | ')}`);
      }
      if (st.structured.visibleText) {
        const cleanBody = st.structured.visibleText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .join('\n> ');
        lines.push(`> **Текстовое содержимое блока:**\n> ${cleanBody}`);
      }
    }
  }

  if (widget.presetStates?.length > 0) {
    lines.push('');
    lines.push(`**Интерактивные пресеты симулятора (вычисленные состояния):**`);
    lines.push('');
    lines.push('| Пресет / Сценарий | Результат симулятора |');
    lines.push('| --- | --- |');
    for (const p of widget.presetStates) {
      const safeLabel = p.label.replace(/\|/g, '\\|');
      const safeSum = p.summary.replace(/\|/g, '\\|').replace(/\n/g, ' ');
      lines.push(`| **${safeLabel}** | ${safeSum} |`);
    }
    lines.push('');
  }

  lines.push(`<!-- END INTERACTIVE VISUAL #${num} -->`);
  lines.push('');
  return lines.join('\n');
}

function buildLlmMarkdown(report, renderedWidgets, { includeAssetLinks = false } = {}) {
  const widgetById = new Map();
  for (const w of renderedWidgets) {
    widgetById.set(w.id, w);
  }

  // Frontmatter for instant LLM orientation
  const totalInteractiveStates = renderedWidgets.reduce(
    (acc, w) => acc + w.states.length + (w.presetStates?.length || 0),
    0
  );

  const frontmatter = [
    '---',
    `title: "${report.title.replace(/"/g, '\\"')}"`,
    `source_url: "${report.originalUrl}"`,
    `resolved_url: "${report.resolvedUrl}"`,
    `exported_at: "${new Date().toISOString()}"`,
    `format: "${includeAssetLinks ? 'multimodal-llm-bundle-v2' : 'llm-optimized-markdown-v2'}"`,
    `visual_widgets: ${renderedWidgets.length}`,
    `unfolded_interactive_states: ${totalInteractiveStates}`,
    `citations_count: ${report.citations.length}`,
    `code_blocks: ${report.stats.codeBlocks}`,
    '---',
    ''
  ].join('\n');

  let body = report.rawMarkdown;

  // Normalize inline citations [cite: 1, 2] -> [1, 2] (referencing numbered bibliography below)
  body = body.replace(/\s*\[cite:\s*([0-9,\s]+)\]/g, (match, numsStr) => {
    const nums = numsStr
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (nums.length === 0) return '';
    return ` [${nums.join(', ')}]`;
  });

  // Replace visual_element placeholders in-place with structured interactive diagram blocks
  const usedIds = new Set();
  body = body.replace(/http:\/\/googleusercontent\.com\/visual_element_\d+/g, (placeholder) => {
    const w = widgetById.get(placeholder);
    if (!w) return '';
    usedIds.add(w.id);
    return formatWidgetMarkdown(w, { includeAssetLinks });
  });

  // Append any unreferenced widgets if Gemini didn't place a URL marker in markdown
  const extraWidgets = renderedWidgets.filter((w) => !usedIds.has(w.id));
  if (extraWidgets.length > 0) {
    body += '\n\n## Визуальные схемы и инфографики\n';
    for (const w of extraWidgets) {
      body += formatWidgetMarkdown(w, { includeAssetLinks });
    }
  }

  // Append complete numbered References section
  if (report.citations.length > 0) {
    body += '\n\n---\n\n## Источники (References)\n\n';
    for (const c of report.citations) {
      body += `${c.num}. [${c.title}](${c.url})\n`;
    }
  }

  return frontmatter + body.trim() + '\n';
}

function buildMetadataJson(report, renderedWidgets) {
  return {
    schema: 'deepresearch-llm-v2',
    exportedAt: new Date().toISOString(),
    title: report.title,
    shortTitle: report.shortTitle,
    shareId: report.shareId,
    originalUrl: report.originalUrl,
    resolvedUrl: report.resolvedUrl,
    isDeepResearch: report.isDeepResearch,
    fetchMethod: report.fetchMethod,
    stats: {
      ...report.stats,
      unfoldedStates: renderedWidgets.reduce(
        (acc, w) => acc + w.states.length + (w.presetStates?.length || 0),
        0
      )
    },
    widgets: renderedWidgets.map((w) => ({
      index: w.index + 1,
      id: w.id,
      title: w.titlePlain,
      description: w.descriptionText,
      interactiveType: w.interactiveType,
      controls: w.controlsSummary,
      states: w.states.map((s) => ({
        label: s.label,
        isTab: s.isTab,
        width: s.width,
        height: s.height,
        assets: s.images.map((im) => im.filename),
        tablesCount: s.structured?.tables?.length || 0
      })),
      presetStates: w.presetStates
    })),
    citations: report.citations
  };
}

module.exports = {
  buildLlmMarkdown,
  buildMetadataJson
};
