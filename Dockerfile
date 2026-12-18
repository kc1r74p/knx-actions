FROM oven/bun:1.5.0-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Ahead-of-time compile (Bun 1.5 `bun build --compile --aot`): machine code instead of JIT, faster start, less memory.
# The result is one executable with the runtime inside; the source is not shipped.
FROM oven/bun:1.5.0-slim AS build
WORKDIR /app
COPY package.json tsconfig.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY src ./src
RUN bun build --compile --aot --outfile knx-actions src/index.ts

FROM oven/bun:1.5.0-slim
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
    BUN_TMPDIR=/data \
    PORT=8080
COPY --from=build /app/knx-actions ./knx-actions
# variables (house mode, ...) are saved here; mount a volume to keep them across container updates.
# BUN_TMPDIR: the executable unpacks a native addon (serialport, from knxultimate) before loading it, and it must be
# able to execute it. /tmp is mounted noexec by the hardened compose/Helm setups, /data is not.
RUN mkdir -p /data && chown bun:bun /data
VOLUME /data
USER bun
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD bun -e "fetch('http://localhost:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["./knx-actions"]
