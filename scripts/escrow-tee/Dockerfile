# Linux amd64 node:26.15.1-bookworm-slim. The model runs in a separate
# container on the enclave's closed network.
FROM node@sha256:4efb752c7d33702f7c9411ee09342c53b41dacc97fa06620593b20c33521bc7c
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY cases.mjs cli.mjs hardware.mjs nostr.mjs session.mjs tinfoil.mjs ./
USER 1000:1000
ENTRYPOINT ["node", "cli.mjs", "serve"]
