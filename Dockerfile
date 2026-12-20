FROM node:22-slim AS frontend
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY src ./src
RUN npm run build

# «Лучшие моменты» — production-образ
FROM node:22-slim

ENV NODE_ENV=production
ENV PORT=8787

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg ca-certificates curl fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*

# yt-dlp (для ссылок на YouTube/VK и т.д.)
RUN curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
    -o /usr/local/bin/yt-dlp && chmod a+rx /usr/local/bin/yt-dlp

WORKDIR /app

COPY package.json server.mjs ./
COPY lib ./lib
COPY public ./public
COPY --from=frontend /app/public/assets ./public/assets
COPY demo ./demo
COPY test ./test
COPY README.md ./

RUN mkdir -p data/jobs

EXPOSE 8787
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8787/api/health || exit 1

CMD ["node", "server.mjs", "--host", "0.0.0.0", "--port", "8787"]
