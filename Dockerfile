FROM node:22-bookworm-slim AS build
WORKDIR /app
# Build tools only in case better-sqlite3 has no prebuilt binary for this machine.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 DATA_DIR=/app/data CONFIG_PATH=/app/config/config.yaml
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
RUN mkdir -p /app/data /app/config && chown -R node:node /app/data /app/config
USER node
EXPOSE 8787
CMD ["node", "src/index.js"]
