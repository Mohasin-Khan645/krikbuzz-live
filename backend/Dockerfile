# ---- Build stage ----
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
COPY prisma ./prisma/
RUN npm install

COPY tsconfig.json ./
COPY src ./src/
RUN ./node_modules/.bin/prisma generate && ./node_modules/.bin/tsc -p tsconfig.json

# ---- Runtime stage ----
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

RUN apk add --no-cache openssl \
  && addgroup -S krikbuzz \
  && adduser -S -h /home/krikbuzz krikbuzz -G krikbuzz \
  && mkdir -p /home/krikbuzz \
  && chown -R krikbuzz:krikbuzz /home/krikbuzz /app

COPY --chown=krikbuzz:krikbuzz --from=builder /app/package.json ./
COPY --chown=krikbuzz:krikbuzz --from=builder /app/node_modules ./node_modules
COPY --chown=krikbuzz:krikbuzz --from=builder /app/prisma ./prisma
COPY --chown=krikbuzz:krikbuzz --from=builder /app/dist ./dist

USER krikbuzz

EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:4000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server.js"]
