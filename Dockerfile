FROM oven/bun:1.3.8-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.3.8-slim
ARG VERSION=dev
LABEL org.opencontainers.image.title="knx-actions" \
      org.opencontainers.image.description="KNX automation rules server" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="$VERSION"
WORKDIR /app
# Debian security fixes of the base image's packages (openssl, zlib, ...): the bun image is rebuilt rarely,
# so each release pulls them itself. CI scans the result (Trivy), see .github/workflows/ci.yml.
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    APP_VERSION=$VERSION \
    CONFIG_PATH=/config/config.yaml \
    STATE_PATH=/data/state.json \
    PORT=8080
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
# variables (house mode, ...) are saved here; mount a volume to keep them across container updates
RUN mkdir -p /data && chown bun:bun /data
VOLUME /data
USER bun
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD bun -e "fetch('http://localhost:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["bun", "src/index.ts"]
