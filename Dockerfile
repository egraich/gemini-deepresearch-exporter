# syntax=docker/dockerfile:1
FROM node:20-slim

ARG TARGETARCH

ENV DEBIAN_FRONTEND=noninteractive \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    NODE_ENV=production \
    PORT=3820 \
    HOST=0.0.0.0

# 1. Install runtime libraries, tini init, and international/CJK/emoji fonts
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    tini \
    fonts-liberation \
    fonts-noto \
    fonts-noto-cjk \
    fonts-noto-color-emoji \
    fonts-dejavu-core \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libcairo2 \
    libcups2 \
    libdbus-1-3 \
    libdrm2 \
    libexpat1 \
    libgbm1 \
    libglib2.0-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libx11-6 \
    libx11-xcb1 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
    && rm -rf /var/lib/apt/lists/*

# 2. Multi-arch browser setup:
#    - linux/amd64: lightweight chrome-headless-shell@stable (~3x lower RAM, ~2x faster)
#    - linux/arm64 (Apple Silicon / Graviton / RPi): native Debian Chromium
RUN if [ "$TARGETARCH" = "amd64" ]; then \
      npx --yes @puppeteer/browsers install chrome-headless-shell@stable --path /opt/chrome-headless-shell \
      && BIN_PATH=$(find /opt/chrome-headless-shell -type f -name "chrome-headless-shell" | head -n 1) \
      && test -n "$BIN_PATH" \
      && ln -sf "$BIN_PATH" /usr/local/bin/chrome-headless-shell \
      && chmod -R a+rX /opt/chrome-headless-shell \
      && rm -rf /root/.npm /tmp/*; \
    else \
      apt-get update && apt-get install -y --no-install-recommends chromium \
      && rm -rf /var/lib/apt/lists/*; \
    fi

# 3. Run as non-root user for container security
RUN groupadd -r pptruser && useradd -r -g pptruser -m pptruser \
    && mkdir -p /app \
    && chown -R pptruser:pptruser /app

WORKDIR /app

COPY --chown=pptruser:pptruser package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=pptruser:pptruser src/ ./src/
COPY --chown=pptruser:pptruser public/ ./public/

USER pptruser

EXPOSE 3820

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3820) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/server.js"]
