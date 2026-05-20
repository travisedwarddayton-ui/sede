# ---- builder ----
FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src

RUN npm run build

# ---- final ----
FROM node:22-alpine AS final

WORKDIR /app

ENV NODE_ENV=production

# Chromium for the AEAT cert-injected headless fetcher. Playwright's
# clientCertificates feature uses a local HTTP proxy, so the browser
# MUST run in the same network namespace as the Node process. Alpine's
# chromium is enough — we don't need full Playwright bundled binaries.
RUN apk add --no-cache \
      chromium \
      nss \
      freetype \
      freetype-dev \
      harfbuzz \
      ca-certificates \
      ttf-freefont \
      font-noto-emoji
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium-browser

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY public ./public

# Cert-login trust roots — PEM files loaded at runtime by trust-store.ts.
# tsc doesn't bundle non-.ts assets so we mirror the source tree's
# trust-roots/ directory into the compiled output location.
COPY src/core/cert-login/trust-roots ./dist/core/cert-login/trust-roots

EXPOSE 3200

CMD ["node", "dist/server.js"]
