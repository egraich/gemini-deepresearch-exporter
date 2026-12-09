const fs = require('fs');
const archiver = require('archiver');

function buildZipBundle({ outPath, markdownBundle, pdfBuffer, metadataJson, renderedWidgets }) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outPath);
    const archive = archiver('zip', { zlib: { level: 6 } });

    output.on('close', () => resolve({ size: archive.pointer(), outPath }));
    output.on('error', reject);
    archive.on('error', reject);

    archive.pipe(output);

    const readme = [
      'DeepResearch Multimodal LLM Bundle (v2)',
      '=======================================',
      '',
      'Recommended ingestion strategy for LLMs:',
      '1. Text/Code/RAG/IDE Agents: read `report.md` first (100% lossless LaTeX, complete code blocks, resolved citations, and structured data from all interactive widgets/tabs/presets).',
      '2. Visual inspection of diagrams/infographics: open referenced PNGs in `assets/` (2x Retina PNGs, including every unfolded tab of interactive Explorable Explanations).',
      '3. Single-file upload to Gemini / Claude / ChatGPT / NotebookLM: upload `report.pdf` (selectable vector text + crisp embedded visuals).',
      '4. Interactive exploration in browser: open standalone HTML files in `interactive_widgets/`.',
      '5. Structured programmatic pipeline: parse `metadata.json`.',
      ''
    ].join('\n');

    archive.append(readme, { name: 'README_FOR_LLM.txt' });
    archive.append(markdownBundle, { name: 'report.md' });
    archive.append(pdfBuffer, { name: 'report.pdf' });
    archive.append(JSON.stringify(metadataJson, null, 2), { name: 'metadata.json' });

    for (const w of renderedWidgets) {
      archive.append(w.rawHtml, { name: `interactive_widgets/widget_${w.index + 1}.html` });
      for (const st of w.states) {
        for (const img of st.images) {
          archive.append(img.buffer, { name: `assets/${img.filename}` });
        }
      }
    }

    archive.finalize();
  });
}

module.exports = {
  buildZipBundle
};
