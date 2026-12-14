# Agent Plane: the API and the web app in one image.
# Build: docker build -t agentplane .
# Run:   docker run -p 8080:8080 -e AGENTPLANE_REGISTRY=/registry -v <registry>:/registry:ro ... agentplane
# The image has no agent registry: the deployment mounts it (in the POC, nquandt/agents publishes it to /data/registry).

# Litestream 0.5.18 and its VFS extension. Keep the checksums in sync with Orchestra's handoff image.
FROM debian:bookworm-slim AS litestream
ARG LITESTREAM_VERSION=0.5.18
ARG LITESTREAM_SHA256=d3687b9fd0f2e9426bbd3da828429ff3f1dfc5c9b74d54fdf028e4ee510e7dea
ARG LITESTREAM_VFS_SHA256=a187cbbfa786d689e74a32b19ccf3342c50f5d1ed03bcc2933192ce2f15a6549
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/litestream
RUN base=https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}  && curl -fsSL -o program.tar.gz ${base}/litestream-${LITESTREAM_VERSION}-linux-x86_64.tar.gz  && curl -fsSL -o vfs.tar.gz ${base}/litestream-vfs-v${LITESTREAM_VERSION}-linux-amd64.tar.gz  && echo "${LITESTREAM_SHA256}  program.tar.gz" | sha256sum -c -  && echo "${LITESTREAM_VFS_SHA256}  vfs.tar.gz" | sha256sum -c -  && tar xzf program.tar.gz litestream && tar xzf vfs.tar.gz litestream.so  && rm program.tar.gz vfs.tar.gz

FROM oven/bun:1.3.14 AS build
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/handoff/package.json ./packages/handoff/package.json
RUN bun install --frozen-lockfile --production
COPY . .
# The web app is optional: build it when the folder is there.
RUN if [ -f web/package.json ]; then cd web && bun install --frozen-lockfile && bun run build; fi \
 && mkdir -p web/dist

FROM oven/bun:1.3.14
COPY --from=litestream /opt/litestream /opt/litestream
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production PORT=8080 PATH=/opt/litestream:$PATH LITESTREAM_VFS=/opt/litestream/litestream.so
COPY --from=build /app/package.json /app/bun.lock ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/handoff/package.json ./packages/handoff/package.json
COPY --from=build /app/packages/handoff/src ./packages/handoff/src
COPY --from=build /app/src ./src
COPY --from=build /app/examples ./examples
COPY --from=build /app/web/dist ./web/dist
# The image has the user "bun" (not root). Put the SQLite file on a volume that this user can write.
RUN mkdir -p /data /var/lib/agentplane && chown bun:bun /data /var/lib/agentplane
USER bun
EXPOSE 8080
CMD ["bun", "src/main.ts", "serve"]
