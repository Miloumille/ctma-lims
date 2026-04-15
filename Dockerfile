FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

# gosu is used by docker-entrypoint.sh to drop privileges from root to the
# 'node' user after fixing ownership of the persistent volume. The -slim
# variant of the official node image does not include it by default.
RUN apt-get update \
    && apt-get install -y --no-install-recommends gosu \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY public ./public
COPY src ./src
COPY sql ./sql
COPY scripts ./scripts
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Create default data/backups dirs used by docker-compose local dev.
# (Fly.io will mount a volume at /data which takes precedence at runtime.)
RUN mkdir -p /app/data /app/backups && chown -R node:node /app

# Note: we intentionally do NOT set `USER node` here. The entrypoint runs as
# root just long enough to chown the persistent volume, then drops to the
# `node` user via `gosu` before execing the application.

EXPOSE 3000

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]
