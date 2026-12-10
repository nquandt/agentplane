# Agent Plane: the API and the web app in one image.
# Build: docker build -t agentplane .
# Run:   docker run -p 8080:8080 -e AGENTPLANE_REGISTRY=/registry -v <registry>:/registry:ro ... agentplane
# The image has no agent registry: the deployment mounts it (in the POC, nquandt/agents publishes it to /data/registry).

FROM oven/bun:1.3.14 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .
# The web app is optional: build it when the folder is there.
RUN if [ -f web/package.json ]; then cd web && bun install --frozen-lockfile && bun run build; fi \
 && mkdir -p web/dist

FROM oven/bun:1.3.14
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY --from=build /app/package.json /app/bun.lock ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/src ./src
COPY --from=build /app/examples ./examples
COPY --from=build /app/web/dist ./web/dist
# The image has the user "bun" (not root). Put the SQLite file on a volume that this user can write.
RUN mkdir -p /data && chown bun:bun /data
USER bun
EXPOSE 8080
CMD ["bun", "src/main.ts", "serve"]
