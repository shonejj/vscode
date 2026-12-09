# syntax=docker/dockerfile:1
#
# Agent Console images. One Dockerfile, two targets:
#
#   app  the console: one port for the page, the API and every project. Projects run as
#        processes inside it, or as containers of their own when given the Docker socket.
#   box  one project: its agent, its engine and its VS Code. The console starts one per project.
#
#   docker build -t agent-console .
#   docker build --target box -t agent-console-box .
#   docker run --rm -p 127.0.0.1:8080:8080 -v agent-console-data:/data -v agent-console-projects:/projects agent-console
#
# Or `docker compose up` (see docker-compose.yml) for one container per project.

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

# The engine and VS Code run from out/; the built-in extensions build next to their sources.
# The icon font comes from node_modules; the full compile copies it, these faster builds do not.
RUN cp node_modules/@vscode/codicons/dist/codicon.ttf src/vs/base/browser/ui/codicons/codicon/codicon.ttf \
	&& pnpm run transpile-client \
	&& pnpm run build-fast-extensions \
	&& (pnpm run download-builtin-extensions || echo "Built-in extensions not downloaded; VS Code will miss some themes") \
	&& node console/web/build.ts \
	&& cp console/product.overrides.json product.overrides.json \
	&& echo "docker" > out/.agent-console-stamp

# What both images run: the engine, VS Code server, the console and its dependencies.
FROM node:${NODE_VERSION}-bookworm-slim AS runtime

# git: agents commit and diff; ripgrep: agents and VS Code search the project.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ca-certificates curl ripgrep libkrb5-3 libsecret-1-0 libxkbfile1 \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /app/package.json /app/product.json /app/product.overrides.json /app/.nvmrc ./
COPY --from=build /app/out ./out
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/extensions ./extensions
COPY --from=build /app/resources ./resources
COPY --from=build /app/.build ./.build
COPY --from=build /app/console ./console

# A project box. Extra open-source agents are installed here; leave EXTRA_AGENTS empty for a
# smaller image, and set HERMES=1 to add Hermes (Python).
FROM runtime AS box
ARG EXTRA_AGENTS="@mariozechner/pi-coding-agent pi-acp @google/gemini-cli opencode-ai"
ARG HERMES=0
RUN if [ -n "$EXTRA_AGENTS" ]; then npm install -g --omit=dev $EXTRA_AGENTS || echo "Some extra agents could not be installed"; fi \
	&& if [ "$HERMES" = "1" ]; then \
		apt-get update && apt-get install -y --no-install-recommends python3 python3-pip python3-venv \
		&& python3 -m venv /opt/hermes && /opt/hermes/bin/pip install "hermes-agent[acp]" \
		&& ln -s /opt/hermes/bin/hermes /usr/local/bin/hermes && rm -rf /var/lib/apt/lists/*; \
	fi \
	&& mkdir -p /workspace /data && chown node:node /workspace /data
USER node
ENV BOX_HOST=0.0.0.0 \
	BOX_PORT=7700 \
	BOX_WORKSPACE=/workspace \
	BOX_DATA=/data \
	BOX_ISOLATE_HOME=1
VOLUME ["/workspace", "/data"]
EXPOSE 7700
CMD ["node", "console/runtime/box.ts"]

# The console. Last, so that a plain `docker build .` builds it.
FROM runtime AS app
# The Docker client, for projects that run in containers of their own (mount the Docker socket).
ARG DOCKER_CLI_VERSION=27.5.1
ARG TARGETARCH
RUN arch=$([ "$TARGETARCH" = "arm64" ] && echo aarch64 || echo x86_64) \
	&& (curl -fsSL "https://download.docker.com/linux/static/stable/${arch}/docker-${DOCKER_CLI_VERSION}.tgz" | tar -xz --strip-components=1 -C /usr/local/bin docker/docker \
		|| echo "The Docker client was not installed; projects will run inside this container") \
	&& mkdir -p /data /projects && chown node:node /data /projects
USER node
ENV AGENT_CONSOLE_HOME=/data \
	AGENT_CONSOLE_WORKSPACE=/projects \
	AGENT_CONSOLE_HOST=0.0.0.0
VOLUME ["/data", "/projects"]
EXPOSE 8080
CMD ["node", "console/router/main.ts", "--no-open"]
