FROM node:22-slim AS frontend
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY src ./src
RUN npm run build

FROM node:22-slim
ENV NODE_ENV=production PORT=8787
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg ca-certificates fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server.mjs ./
COPY lib ./lib
COPY public ./public
COPY --from=frontend /app/public/assets ./public/assets
COPY demo ./demo
RUN mkdir -p data/jobs && chown -R node:node data
USER node
EXPOSE 8787
VOLUME ["/app/data"]
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "server.mjs", "--host", "0.0.0.0"]
