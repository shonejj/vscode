# Agent Console

Agent Console is a workspace where anyone can describe what they want built and have an AI
agent build it: Claude Code, Codex or GitHub Copilot, with your own API keys. People without a
technical background start a project in plain words and follow the agent's work; developers
open the same projects in a full code editor.

Each project is a real agent session with chat, the changes the agent made (as diffs), files,
terminal, browser preview and GitHub integration.

## Run it

Locally, with Node.js 24 and git (macOS or Linux):

```bash
git clone https://github.com/shonejj/vscode.git && cd vscode && ./scripts/agent-console.sh
```

The first run installs and builds; later runs start in a couple of seconds and rebuild by
themselves after a pull. Add `--demo` to try it without an API key.

With Docker:

```bash
docker build -t agent-console . && docker run --rm -p 127.0.0.1:8080-8082:8080-8082 -v agent-console-data:/data -v agent-console-projects:/projects agent-console
```

Then open <http://localhost:8080/>. [AGENT_CONSOLE.md](AGENT_CONSOLE.md) covers options,
architecture, keys and the plans for the admin side.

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
