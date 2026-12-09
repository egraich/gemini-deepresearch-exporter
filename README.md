# Gemini DeepResearch Exporter

A fast, lossless, self-hosted exporter for **Google Gemini Deep Research** shared reports (`share.gemini.google/...` and `gemini.google.com/share/...`).

Instead of fighting Google's Angular SPA with `Ctrl+P` (which clips horizontally scrollable code blocks, drops interactive HTML charts, breaks LaTeX equations, and leaves blank pages), this engine pulls the raw source payload directly and rebuilds clean, portable artifacts optimized for both **multimodal LLMs** and **human reading**:

- **Print-ready A4 PDF (`.pdf`)** — selectable vector text, local server-side KaTeX math (auto-scaled so wide formulas never clip), syntax-highlighted code blocks with full line wrapping, repeating table headers, clickable numbered citations, and 2x Retina visuals of every interactive diagram.
- **LLM-Optimized Markdown (`.md`)** — YAML frontmatter, exact raw LaTeX (`$...$`, `$$...$$`), untouched copy-pasteable code blocks, resolved bibliography, and structured data tables/readouts extracted from interactive diagrams.
- **Multimodal ZIP Bundle (`.zip`)** — `README_FOR_LLM.txt`, `report.md` (with relative image links), `report.pdf`, `metadata.json`, 2x Retina PNGs of every unfolded tab/state in `assets/`, and standalone interactive HTML files in `interactive_widgets/`.
- **Structured Metadata (`.json`)** — machine-readable report summary, stats, citations, and widget inventory.

---

## Key Features

- **Direct RPC Extraction + Automatic Fallback:** Fetches raw Markdown, citation metadata, and standalone HTML widgets directly from Gemini's `batchexecute` RPC endpoint in a few seconds, with an automatic headless browser fallback if Google changes headers or challenges the request.
- **Automatic Interactive Diagram Unfolding:** Detects Gemini's *Explorable Explanations* (`<web-preview>` widgets):
  - **Multi-tab charts** (`[role="tab"]`) — clicks every tab and captures each state both visually (2x Retina PNG) and structurally (text/SVG annotations).
  - **Interactive simulators with presets** (`.preset-btn`) — clicks every preset and extracts the live computed outputs into a clean comparison table.
  - **Smart A4 Boundary Slicing:** Measures DOM bounding boxes of table rows, cards, SVGs, and text lines so tall infographics are sliced cleanly between blocks without cutting text in half.
- **Cross-Platform Out of the Box:**
  - **Multi-arch Docker (`linux/amd64` + `linux/arm64`):** Uses lightweight `chrome-headless-shell` on `amd64` (~160 MiB RAM after render) and native Debian Chromium on `arm64` (Apple Silicon M1–M4, Raspberry Pi, AWS Graviton), running as a non-root user under `tini`.
  - **Native Node.js (Windows, macOS, Linux):** Auto-detects installed Google Chrome, Chromium, Microsoft Edge, or Brave — zero extra browser downloads needed.
- **Disk-Bounded LRU Cache:** Caches processed reports by canonical `shareId` with configurable TTL and max disk limit (`300 MiB` default) for instant `0 ms` repeat downloads.
- **Bilingual UI (`EN` / `RU`) & Self-Hosted LLM Discovery:** Auto-detects browser language and dynamically serves `/llms.txt`, `/llms-full.txt`, `/robots.txt`, and `/sitemap.xml` using your `PUBLIC_URL` (or incoming request host).

---

## Quick Start

### Option 1: Docker Compose (Recommended — Windows, macOS Intel/Apple Silicon, Linux)

```bash
git clone https://github.com/egraich/gemini-deepresearch-exporter.git
cd gemini-deepresearch-exporter
docker compose up -d --build
```

Open [http://localhost:3820](http://localhost:3820).

### Option 2: Prebuilt Multi-Arch Docker Image (GHCR)

Once published via GitHub Actions, run directly without cloning:

```bash
docker run -d \
  --name gemini-deepresearch-exporter \
  -p 3820:3820 \
  --shm-size=512m \
  --restart unless-stopped \
  ghcr.io/egraich/gemini-deepresearch-exporter:latest
```

### Option 3: Native Node.js (Without Docker)

Requires **Node.js 20+** and any locally installed Chromium-based browser (**Google Chrome**, **Chromium**, **Microsoft Edge**, or **Brave** — auto-detected on Windows, macOS, and Linux).

```bash
git clone https://github.com/egraich/gemini-deepresearch-exporter.git
cd gemini-deepresearch-exporter
npm install
npm start
```

Open [http://localhost:3820](http://localhost:3820).

---

## Configuration (Environment Variables)

Copy [`.env.example`](.env.example) to `.env` (or pass environment variables directly to Docker):

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3820` | HTTP server port |
| `HOST` | `0.0.0.0` | Network interface to bind |
| `PUBLIC_URL` | *(auto from `Host`)* | Public base URL when behind a reverse proxy (used for `/llms.txt`, `/sitemap.xml`, `/robots.txt`, and Open Graph tags) |
| `BRAND_NAME` | `Gemini DeepResearch Exporter` | Footer label printed at the bottom-left of generated A4 PDFs |
| `CACHE_MAX_BYTES` | `314572800` (300 MiB) | Max disk budget for cached exports (LRU eviction) |
| `CACHE_TTL_MS` | `3600000` (1 hour) | Cache & job expiration time in milliseconds |
| `CHROME_BIN` | *(auto-detected)* | Explicit path to Chrome / Chromium / Edge / Brave / `chrome-headless-shell` (`PUPPETEER_EXECUTABLE_PATH` is also supported) |
| `PUPPETEER_HEADLESS_MODE` | *(auto: `shell` or `new`)* | Override Puppeteer headless launch mode |

---

## REST API

### Start an Extraction Job

```bash
curl -X POST http://localhost:3820/api/extract \
  -H "Content-Type: application/json" \
  -d '{"url": "https://share.gemini.google/AaaAaaAA3AAA"}'
```

Pass `"force": true` (or `?force=1`) to bypass the cache and force a fresh extraction.

### Poll Status & Download Artifacts

- `GET /api/status/:jobId` — live progress, extracted stats, file sizes, and download URLs
- `GET /api/download/:jobId/pdf` — compiled A4 PDF
- `GET /api/download/:jobId/markdown` — standalone LLM-ready Markdown (`.md`)
- `GET /api/download/:jobId/bundle` — Multimodal ZIP Bundle (`.zip`)
- `GET /api/download/:jobId/json` — structured metadata JSON (`.json`)
- `GET /api/preview/:jobId/markdown` — raw Markdown (`text/plain; charset=utf-8`)
- `GET /health` — server health, detected headless mode, and cache stats

---

## Project Structure

```text
├── .github/workflows/
│   └── ci-and-docker.yml   # Syntax/smoke CI + multi-arch (amd64/arm64) GHCR image build
├── Dockerfile              # Multi-arch Node 20 slim (amd64: headless-shell, arm64: chromium, tini, non-root)
├── docker-compose.yml      # Clean self-hosted compose setup
├── .env.example            # All supported environment variables
├── public/                 # Bilingual web UI (EN/RU), favicons, manifest, templated llms*.txt & sitemap
└── src/
    ├── server.js           # Express API, FIFO render queue, warm browser manager, LRU disk cache
    ├── geminiFetcher.js    # Direct batchexecute RPC extractor + Puppeteer fallback + citation mapper
    ├── widgetRenderer.js   # Interactive widget unfolder (tabs/presets) + smart A4 DOM slicer
    ├── markdownBuilder.js  # LLM-optimized Markdown + YAML frontmatter + metadata JSON
    ├── pdfBuilder.js       # Clean print HTML rebuild (local KaTeX + Highlight.js) -> A4 PDF
    └── bundleBuilder.js    # Multimodal ZIP Bundle archiver
```

---

## Notes & Limitations

- Only **publicly shared** Gemini links (`share.gemini.google/...` or `gemini.google.com/share/...`) are supported; private logged-in chats cannot be accessed.
- Direct extraction uses Google Gemini's internal `batchexecute` RPC endpoint with an automatic headless Chromium fallback.
- Because the app renders untrusted interactive HTML widgets inside a local headless browser container, run it self-hosted for your own links (or place it behind authentication / rate-limiting if exposing publicly).

---

## Credits

- [Puppeteer](https://pptr.dev/) & Chrome for Testing (`chrome-headless-shell`)
- [KaTeX](https://katex.org/), [markdown-it](https://github.com/markdown-it/markdown-it), [highlight.js](https://highlightjs.org/), and [Archiver](https://www.archiverjs.com/)

## License

[MIT](LICENSE)

---

Made by [egraich](https://egraich.dev) <3
