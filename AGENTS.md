# Agent Instructions

## This repository is Agent Console

This is Agent Console, our own product built on a fork of Code - OSS. Work here serves the
product: it is not contributed back to microsoft/vscode, so skip upstream contribution steps
(CLA, upstream issues, upstream PR templates). Keep the MIT license and copyright notices,
which the license requires. Do not use Microsoft trademarks (Visual Studio Code, the VS Code
logo) as product branding, and do not point the product at the Visual Studio Marketplace,
whose terms only cover Microsoft products; Open VSX is the extension gallery to use. Product
docs: [AGENT_CONSOLE.md](AGENT_CONSOLE.md). The product's own code is in `console/` (router,
project box, page) and `src/vs/platform/agentHost/node/acp/` (the engine's ACP adapter).

## Codebase

This file provides instructions for AI coding agents working with the VS Code codebase.

For detailed project overview, architecture, coding guidelines, and validation steps, see the [Copilot Instructions](.github/copilot-instructions.md).

Prefer `CancellationToken`/`CancellationTokenSource` internally and adapt `AbortSignal` only at native or third-party API boundaries; see the [cancellation guidance](.github/copilot-instructions.md#cancellation).
