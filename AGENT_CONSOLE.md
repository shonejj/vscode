# Agent Console

Agent Console is a workspace where anyone can describe what they want built and have an AI
agent build it. Each project gets its own box: a folder, an agent (Claude Code, Codex,
GitHub Copilot, Pi, Hermes, Gemini CLI, Goose, OpenCode or your own) and a VS Code that is
already set up on it. People without a technical background talk to the agent in a simple
page; developers open the same project in VS Code.

## Run it

### On your machine (one command)

Needs Node.js 24 (see `.nvmrc`) and git. On macOS or Linux:

```bash
git clone https://github.com/shonejj/vscode.git && cd vscode && ./scripts/agent-console.sh
```

The first run installs dependencies (several minutes: it is the whole editor platform) and
builds in about a minute. Later runs start in a second or two, and rebuild by themselves
when the sources changed. The console opens at <http://127.0.0.1:8080/>. The built-in
**Demo agent** works without any key, so you can try the whole flow first.

Options (all optional, also settable through the environment):

| Option | Environment | Default | Meaning |
| --- | --- | --- | --- |
| `--port` | `AGENT_CONSOLE_PORT` | `8080` | The one port for the page, the API and every project. |
| `--host` | `AGENT_CONSOLE_HOST` | `127.0.0.1` | Address to listen on. |
| `--allowed-host` | `AGENT_CONSOLE_ALLOWED_HOSTS` | | Another host name to answer to, such as a server name (comma separated in the environment). |
| `--password` | `AGENT_CONSOLE_PASSWORD` | | Ask for this password before showing anything. |
| `--workspace` | `AGENT_CONSOLE_WORKSPACE` | `~/AgentConsole` | Where local project folders are created. |
| `--data` | `AGENT_CONSOLE_HOME` | `~/.agent-console` | Projects, settings, keys and each project's engine state. |
| `--box-image` | `AGENT_CONSOLE_BOX_IMAGE` | `agent-console-box` | Image for projects that run in Docker. |
| `--name` | `AGENT_CONSOLE_NAME` | `Agent Console` | Product name, until changed in Settings. |
| | `AGENT_CONSOLE_DEFAULT_RUNTIME` | `local` | Where new projects run at first: `local` or `docker`. |
| `--build` | | | Rebuild even if nothing changed. |
| `--no-open` | | | Do not open a browser. |

### With Docker, one container per project

```bash
git clone https://github.com/shonejj/vscode.git && cd vscode && docker compose build && docker compose up -d
```

This builds two images from the one `Dockerfile`: `agent-console` (the console) and
`agent-console-box` (a project). The console gets the Docker socket and starts a container
from `agent-console-box` for every project, on the `agent-console` network. Keys and
settings live in the `console-data` volume; each project has a workspace volume and a data
volume of its own.

The box image includes Pi, Gemini CLI and OpenCode. Build it with `--build-arg HERMES=1`
to add Hermes, or `--build-arg EXTRA_AGENTS=` for a smaller image without them.

Without compose, as a single container that runs projects as processes inside it:

```bash
docker build -t agent-console . && docker run --rm -p 127.0.0.1:8080:8080 -v agent-console-data:/data -v agent-console-projects:/projects agent-console
```

## How it fits together

```
browser ──► router (console/router)      one port: the page, /api, /p/<project>/…
              │
              ├─ runtime adapters        where a project's box runs
              │    local    a process on this machine
              │    docker   a container per project
              │    remote   a box someone started elsewhere (address + token)
              │    script   your script starts boxes anywhere (VM, microVM, cloud)
              │
              └─► box (console/runtime/box.ts), one per project
                    ├─ engine: the Agent Host with one agent enabled  →  /p/<id>/ahp
                    └─ VS Code server, started on first use           →  /p/<id>/code/
```

- **Router** (`console/router/main.ts`): serves the console page and the API, keeps
  projects, settings and keys (`<data>/console.json` and `<data>/keys.json`, both mode
  600), starts and stops boxes through a runtime adapter, and forwards `/p/<id>/ahp` and
  `/p/<id>/code/` to the project's box. It answers only known host names, refuses
  cross-site requests and WebSockets, and can ask for a password.
- **Box** (`console/runtime/box.ts`): one project. It starts the engine with only the
  project's agent enabled, and VS Code the first time someone opens it, both bound to
  localhost behind the box's own port. Every request must carry the box token the router
  gave it. A box is the unit you move between machines: the same file runs as a local
  process, as the `box` image, or on any machine you can reach.
- **Engine**: this repository's Agent Host
  (`src/vs/platform/agentHost/node/agentHostServerMain.ts`). Claude Code, Codex and Copilot
  are its built-in providers. Every other agent speaks the
  [Agent Client Protocol](https://agentclientprotocol.com) and runs through the ACP
  adapter (`src/vs/platform/agentHost/node/acp/`), configured with
  `VSCODE_AGENT_HOST_ACP_AGENTS`.
- **Console page** (`console/web`): plain TypeScript, built with esbuild in under a second.
  It talks to each box over the Agent Host Protocol and keeps chat state with the engine's
  own reducers, so it shows exactly what VS Code's chat would.

### Agents and keys

| Agent | How it runs | Key |
| --- | --- | --- |
| Claude Code | engine provider | Anthropic API key |
| Codex | engine provider | OpenAI API key |
| GitHub Copilot | engine provider | GitHub token with Copilot access |
| Pi | ACP (`pi-acp`) | any one of Anthropic, OpenAI, Gemini, OpenRouter |
| Hermes | ACP (`hermes acp`) | any one of OpenRouter, Anthropic, OpenAI |
| Gemini CLI | ACP (`gemini --experimental-acp`) | Gemini API key |
| Goose | ACP (`goose acp`) | any one of Anthropic, OpenAI, OpenRouter |
| OpenCode | ACP (`opencode acp`) | any one of Anthropic, OpenAI, OpenRouter |
| Your own | ACP, any command | none required |
| Demo agent | ACP, built in | none |

Keys are stored by the router and handed to a box only for its agent, as environment
variables. They never reach the browser. On the local runtime the ACP agents must be
installed on the machine (the Agents page shows the install command); the box image comes
with Pi, Gemini CLI and OpenCode.

### Running projects anywhere

The **Where projects run** page adds places to run:

- **A box that is already running**: start `node console/runtime/box.ts` (or the `box`
  image) on any machine with `BOX_TOKEN` and `BOX_AGENT` set, and give the console its
  address and token. Put TLS in front of it if the network is not private.
- **A script**: the console calls it with `start`, `stop` or `remove`, passes the project in
  `PROJECT_ID`, `PROJECT_NAME`, `BOX_TOKEN`, `BOX_AGENT`, `BOX_BASE_PATH` and the agent's
  keys, and on `start` reads `{"url": "…"}` from its last line of output.
  `console/runtimes/examples/ssh-docker.sh` runs boxes as containers on another machine over
  SSH; the same contract fits VMs from a template, Firecracker microVMs, Fly Machines or
  Kubernetes pods.

A box is a long-lived process with an inbound WebSocket, so function platforms such as AWS
Lambda (15 minute limit, no inbound connections) cannot host one. Use a VM, a microVM or a
container service instead.

### Permissions

The engine runs each agent in its project folder. Edits inside that folder go ahead;
commands, and anything outside the folder, wait for the person in the console to allow or
deny them. In the box image the agent runs as an unprivileged user with only its project's
volumes.

## Working on the console

```bash
node console/web/build.ts --watch        # rebuild the page on change
node console/router/main.ts --no-open    # the router, after ./scripts/agent-console.sh built once
npx tsc -p console/tsconfig.json         # typecheck the router and box
npx tsc -p console/web/tsconfig.json     # typecheck the page
```

The demo agent (`console/agents/demo-agent.ts`) is a scripted ACP agent: it streams a
thought and a plan, writes `hello.html` through the client, asks permission to run a
command, and answers. It exercises every part of the page without a key.

## Later: the admin side

User accounts, keys set by an administrator for a team, and project templates (for example
an Odoo template with its own plugins, skills and MCP servers) belong in a control plane in
front of the router. The pieces are in place: the router already keeps each user's data
under its own `--data` folder, keys by agent, and where projects run by runtime adapter.

## Design skills

The console page was designed with four design skills for Claude Code: `frontend-design`
(Anthropic), `taste-skill`, `impeccable` and `ui-ux-pro-max`. They are not part of the
repository; install them, pinned to reviewed versions, with:

```bash
./scripts/install-design-skills.sh
```

## Limits today

- Each real agent needs its own key and, for ACP agents on the local runtime, its command
  installed. The demo agent runs through the same adapter and needs neither.
- The Changes tab lists the files a conversation created or edited; line-by-line diffs are
  in VS Code (Source Control).
- The console is for one person or one trusted team per router. Put it behind a password
  (`--password`) or your own sign-in before exposing it on a network.
