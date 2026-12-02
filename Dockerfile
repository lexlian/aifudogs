# aifudogs — the container image.
#
# Stage 1 builds the single-file bundle and the admin SPA. Stage 2 ships only
# those artefacts, so the runtime image has no toolchain and no workspace.

FROM node:26-bookworm-slim AS build
WORKDIR /app
# Node 25+ no longer ships Corepack; install the pinned pnpm with npm so the
# image builds on both the current LTS and a future base-image bump. The pin
# matches `packageManager` and pnpm/action-setup in CI.
RUN npm install -g pnpm@11.13.1 --no-audit --no-fund
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY config/tsconfig.base.json config/gateway.config.yaml config/registry.yaml ./config/
COPY config/container ./config/container
COPY .bun-version bunfig.toml ./
COPY patches ./patches
COPY packages ./packages
COPY vendor ./vendor
COPY scripts ./scripts
COPY LICENSE NOTICE ./
RUN pnpm install --frozen-lockfile
# `run build` is `tsc -b` plus the SPA, and the TypeScript emit has to happen
# first: every workspace package resolves through its `exports`, which point at
# `lib/`, so esbuild cannot produce the single file before the emit. Both steps
# are plain Node/pnpm entry points; no extra runtime is needed.
RUN pnpm run build && pnpm run build:standalone

FROM node:26-bookworm-slim
WORKDIR /app
# The control plane serves the SPA from AIFUDOGS_CONSOLE_DIR; the bundle's
# source-relative default cannot resolve inside this image.
ENV NODE_ENV=production \
    AIFUDOGS_CONSOLE_DIR=/app/console
COPY --from=build /app/dist ./dist
# version.ts reads ../package.json relative to the bundle.
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/packages/console-app/dist ./console
# The shipped deployment: a config with placeholder listen addresses, the
# registry, and the wrapper that fills them in and creates the demo identity.
COPY --from=build /app/config/container/gateway.config.yaml ./config/gateway.config.yaml
COPY --from=build /app/config/registry.yaml ./config/registry.yaml
COPY --from=build /app/config/container/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
# Apache-2.0 §4(a)/(d): the image ships the licence and the attribution
# notices, not only the code.
COPY --from=build /app/LICENSE /app/NOTICE ./
EXPOSE 8080 9080
# The gateway binds a concrete address, not 127.0.0.1; find the same address
# the entrypoint picked from the interface list.
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s \
  CMD node -e "const a=Object.values(require('os').networkInterfaces()).flat().find(i=>i.family==='IPv4'&&!i.internal);fetch('http://'+a.address+':8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
