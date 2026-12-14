FROM debian:bookworm-slim AS runtime-build
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl gcc libc6-dev libseccomp-dev xz-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY runtime/ runtime/
RUN runtime/fetch.sh /out

FROM node:24.24.0-bookworm-slim AS web-build
WORKDIR /opt/quickhost
COPY package.json package-lock.json tsconfig.json ./
COPY packages/cli/package.json packages/cli/
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY apps/dashboard/ apps/dashboard/
RUN ./node_modules/.bin/vite build --config apps/dashboard/vite.config.ts \
    && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24.24.0-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends libseccomp2 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 quickhost && useradd --uid 10001 --gid 10001 --no-create-home quickhost \
    && install -d -m 0700 -o quickhost -g quickhost /data
WORKDIR /opt/quickhost
COPY --from=runtime-build /out/quickhost-worker /usr/local/bin/quickhost-worker
COPY --from=runtime-build /out/quickjs-2026-06-04/LICENSE /usr/share/doc/quickhost/quickjs-license
COPY --from=web-build /opt/quickhost/node_modules/ node_modules/
COPY --from=web-build /opt/quickhost/apps/dashboard/dist/ apps/dashboard/dist/
COPY package.json ./
COPY apps/server/ apps/server/
COPY packages/shared/ packages/shared/
ENV NODE_ENV=production QUICKHOST_DATA=/data QUICKHOST_BIND=0.0.0.0 QUICKHOST_WORKER=/usr/local/bin/quickhost-worker
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=4s --start-period=10s CMD ["node", "apps/server/healthcheck.ts"]
CMD ["node", "--disable-warning=ExperimentalWarning", "apps/server/index.ts"]
