FROM node:22-slim

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY AGENTS.template.md client-release.json ./
COPY scripts/connect.mjs ./scripts/connect.mjs

RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4310
ENV DATA_DIR=/data

VOLUME ["/data"]
EXPOSE 4310

CMD ["node", "dist/cli.js", "start", "--host", "0.0.0.0", "--port", "4310", "--db", "/data/concord.db"]
