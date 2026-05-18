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
