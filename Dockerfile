FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY public ./public
COPY src ./src
COPY sql ./sql
COPY scripts ./scripts

RUN mkdir -p /app/data /app/backups && chown -R node:node /app

USER node

EXPOSE 3000

CMD ["node", "src/server.js"]
