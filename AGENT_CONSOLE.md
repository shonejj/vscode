# Agent Console

Agent Console is a simpler front door to this repository's Agents window. Someone with no
technical background names a project, says in their own words what it should do, picks an
agent, and follows the agent's work. Technical users can open the same projects in the
classic VS Code view at any time.

## Run it locally (one command)

Needs Node.js 24 (see `.nvmrc`) and git. On macOS or Linux:

```bash
git clone https://github.com/shonejj/vscode.git && cd vscode && ./scripts/agent-console.sh
```

The first run installs dependencies and builds the sources, which takes a while. Later runs
start in seconds. The console opens at <http://127.0.0.1:8080/>.

To try it before you have any API key, add the scripted demo agent:

```bash
./scripts/agent-console.sh --demo
```

After pulling new changes, rebuild once:

```bash
./scripts/agent-console.sh --build
```

Other options (all optional):

| Option | Default | Meaning |
| --- | --- | --- |
| `--port` | `8080` | Console port. The agent host uses port + 1, the developer view port + 2. |
| `--host` | `127.0.0.1` | Address to listen on. Keep the default unless you know you need another. |
| `--workspace` | `~/AgentConsole` | Folder that holds the projects (`AGENT_CONSOLE_WORKSPACE`). |
| `--data` | `~/.agent-console` | Where keys and agent settings are kept (`AGENT_CONSOLE_HOME`). |
| `--name` | `Agent Console` | Product name shown in the window title. |
| `--demo` | off | Add the scripted demo agent. |
| `--no-developer-view` | off | Do not start the classic VS Code view. |
| `--no-open` | off | Do not open a browser. |

## What you get

The Agents window sidebar gets three entries above the sessions list:

- **Home**: start a project (name, what to build, which agent), see every project with
  how many sessions it has and whether an agent is working, needs input, is done or
  stopped with an error. Opening a project resumes its latest session.
- **Agents**: connect agents with your own keys (BYOK), see which are connected, and pick
  the agent new projects use.
- **Developer View**: the full VS Code editor on the same projects folder.

Everything else is the Agents window's own, unchanged: each project session has the chat,
the **Changes** view with diffs of what the agent edited, **Files**, terminal, browser
preview, GitHub integration, Automations, and Customizations (Plugins, MCP servers,
Skills, Instructions).

The brand name and logo are settings: `agentConsole.brand.name` and
`agentConsole.brand.logo` (an `https:` URL or a `data:image/...` URI).
`agentConsole.defaultAgent` is the agent new projects use.

## How it fits together

```
browser ──► scripts/agent-console.ts  (engine: serves the window, keys and projects API)
              │
              ├─► Agent Host (out/vs/platform/agentHost/node/agentHostServerMain.js)
              │     harnesses: Claude Code, Codex, GitHub Copilot (+ demo agent)
              │     runs each session in its project folder
              │
              └─► Developer view (scripts/code-web.js) on the same projects folder
```

- **Engine** (`scripts/agent-console.ts`): starts the Agent Host with a random connection
  token, serves the Agents window configured to connect to it, and exposes a small API
  guarded by a per-run token: agent keys (`/api/agent-console/agents/:id`) and projects
  (`/api/agent-console/projects`). A project is a folder with a README and a git
  repository, so the Changes view can diff the agent's work from the first edit.
- **Console** (`src/vs/sessions/contrib/agentConsole`): the Home and Agents pages. They are
  custom views of the Agents window built from VS Code widgets (input boxes, select box,
  buttons, the workbench list) and its theme tokens. Sessions are ordinary Agents window
  sessions whose folder is the project folder.
- **Sidebar entries** come from a new menu, `SessionsNavigationMenu`
  (`src/vs/workbench/contrib/sessions/browser/views/sessionsListCommon.ts`). Any
  contribution can add a row above the sessions list with it.

### Keys (BYOK)

| Agent | Key | Where it is kept |
| --- | --- | --- |
| Claude Code | Anthropic API key (`sk-ant-…`) | `<data>/keys.json` (mode 600), given to the Agent Host as `ANTHROPIC_API_KEY` |
| Codex | OpenAI API key (`sk-…`) | Codex's own login in `<data>/codex` (`codex login --with-api-key`) |
| GitHub Copilot | none | the window's GitHub sign-in, asked for when a Copilot session starts |

Keys never reach the browser: the API only returns the last four characters. Changing a
key restarts the Agent Host so the agent picks it up.

Other harnesses (for example Pi or Hermes) need an Agent Host provider like the Claude
and Codex ones in `src/vs/platform/agentHost/node`; once one exists, adding it to the
`AGENTS` table in `scripts/agent-console.ts` and to the Agents page is all the console
needs.

## Later: the admin side (separate service)

User accounts, sign-up and sign-in, keys set by a super admin, and project templates (for
example an Odoo template that comes with its own plugins, skills and MCP servers) belong
in a separate control-plane service in front of this engine, not inside it:

1. **Accounts**: the control plane signs users in and starts one engine per user or team,
   each with its own `--workspace` and `--data`.
2. **Keys**: an admin stores keys in the control plane, which writes them into that
   engine's data folder (the same `PUT /api/agent-console/agents/:id` call the Agents
   page makes), so users never see them.
3. **Templates**: a template is a starter folder plus the Customizations to install
   (plugins, skills, MCP servers, instructions). Creating a project from a template
   copies the folder and installs those, using the same Customizations the Agents window
   already manages.

The engine stays a single-user, local-first process. That keeps it simple to run and
test.

## Limits today

- The demo agent answers with fixed test replies. It checks that projects, sessions and
  the Changes view work, it does not build anything. In the sidebar its sessions appear
  under "Agent mock" rather than the project, because it reports no working folder.
- The engine serves the web build. The desktop (Electron) build is not wired to it yet.
- The engine is for one person on their own machine. Do not expose it on a network
  without the control plane above.
