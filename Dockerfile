# syntax=docker/dockerfile:1
#
# Agent Console in a container.
#
#   docker build -t agent-console .
#   docker run --rm -p 127.0.0.1:8080-8082:8080-8082 -v agent-console-data:/data -v agent-console-projects:/projects agent-console
#
# Then open http://localhost:8080/. Map the same port numbers on both sides: the
# browser connects to the agent host on 8081 and the developer view on 8082.
# Add `-e AGENT_CONSOLE_DEMO=1` to try it without an API key.

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-bookworm AS build

# Native modules (node-pty, sqlite, spdlog, kerberos, ...) compile during the install.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends git python3 make g++ pkg-config libkrb5-dev libxkbfile-dev libsecret-1-dev \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . .

ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
	PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# The install's last step runs `git config`, and the build reads the commit: both need a repository.
RUN --mount=type=cache,id=agent-console-pnpm,target=/root/.local/share/pnpm/store \
	corepack enable \
	&& git init -q \
	&& git -c user.name=build -c user.email=build@localhost commit -q --allow-empty -m "Docker build" \
	&& pnpm install --frozen-lockfile

# The agent host runs from out/, the console is one bundle in out-agent-console/.
# The icon font comes from node_modules; the full compile copies it, these faster builds do not.
RUN cp node_modules/@vscode/codicons/dist/codicon.ttf src/vs/base/browser/ui/codicons/codicon/codicon.ttf \
	&& pnpm run transpile-client \
	&& node build/next/index.ts bundle --minify --target web --out out-agent-console \
	&& (pnpm run download-builtin-extensions || echo "Built-in extensions not downloaded; the developer view will miss some") \
	&& echo "docker" > out-agent-console/.build-stamp

FROM node:${NODE_VERSION}-bookworm-slim

# git: every project is a repository, so the console can show the agent's changes.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ca-certificates libkrb5-3 libsecret-1-0 libxkbfile1 \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /app/package.json /app/product.json /app/.nvmrc ./
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/out ./out
COPY --from=build /app/out-agent-console ./out-agent-console
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/extensions ./extensions
COPY --from=build /app/resources ./resources
COPY --from=build /app/.build ./.build

RUN mkdir -p /data /projects && chown node:node /data /projects
USER node

ENV AGENT_CONSOLE_HOME=/data \
	AGENT_CONSOLE_WORKSPACE=/projects
VOLUME ["/data", "/projects"]
EXPOSE 8080 8081 8082

CMD ["sh", "-c", "exec node scripts/agent-console.ts --host 0.0.0.0 --no-open ${AGENT_CONSOLE_DEMO:+--demo}"]
