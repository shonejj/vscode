# Agent Console

Agent Console is a workspace where anyone can describe what they want built and have an AI
agent build it, with your own API keys. Every project gets a box of its own: a folder, an
agent (Claude Code, Codex, GitHub Copilot, Pi, Hermes, Gemini CLI, Goose, OpenCode, or any
agent that speaks the Agent Client Protocol) and a ready-to-use VS Code. Boxes run on your
machine, in a container per project, or anywhere you can start one.

## Run it

Locally, with Node.js 24 and git (macOS or Linux):

```bash
git clone https://github.com/shonejj/vscode.git && cd vscode && ./scripts/agent-console.sh
```

With Docker, one container per project:

```bash
git clone https://github.com/shonejj/vscode.git && cd vscode && docker compose build && docker compose up -d
```

Then open <http://localhost:8080/>. The built-in demo agent needs no key.
[AGENT_CONSOLE.md](AGENT_CONSOLE.md) covers options, architecture, agents, keys and running
projects on other machines.

## Built on Code - OSS

Agent Console is our own product, built on a fork of
[Code - OSS](https://github.com/microsoft/vscode), the open-source project behind Visual
Studio Code. Code - OSS is available under the [MIT license](LICENSE.txt), which allows
using, modifying and selling software built on it, provided the license and copyright notice
stay with it. Third-party components keep their own licenses: see
[ThirdPartyNotices.txt](ThirdPartyNotices.txt) and [cglicenses.json](cglicenses.json).

Agent Console is not affiliated with or endorsed by Microsoft. "Visual Studio Code" and the
VS Code logo are Microsoft trademarks and are not used as this product's branding.

## License

Copyright (c) 2015 - present Microsoft Corporation (Code - OSS).

Licensed under the [MIT](LICENSE.txt) license.
