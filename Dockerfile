# syntax=docker/dockerfile:1
#
# Self-contained SpannerCG image. Build from a clone:
#   docker build -t spannercg:local .
#
# Local indexing and CLI/MCP serving use the in-process SQLite graph.
# No host daemon, Spanner Omni, or API key is required for that path.

FROM node:24-bookworm-slim AS build
WORKDIR /src

COPY package.json package-lock.json tsconfig.json ./
COPY src ./src

RUN npm ci \
  && npm run build \
  && npm prune --omit=dev

FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/spannercg

COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY docker/entrypoint.sh /usr/local/bin/spannercg-entrypoint

RUN sed -i 's/\r$//' /usr/local/bin/spannercg-entrypoint \
  && chmod +x /usr/local/bin/spannercg-entrypoint /opt/spannercg/dist/bin/codegraph.js \
  && ln -s /opt/spannercg/dist/bin/codegraph.js /usr/local/bin/spannercg

ENV NODE_ENV=production \
    SPANNERCG_CODEBASE=/codebase \
    SPANNERCG_NO_DAEMON=1 \
    SPANNERCG_NO_WATCH=1 \
    SPANNERCG_MCP_TOOLS=explore,node,callers,impact,list_repos

WORKDIR /codebase

ENTRYPOINT ["spannercg-entrypoint"]

