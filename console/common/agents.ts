/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * The agents a project can run. `engine` agents are built into the agent engine (Claude Code,
 * Codex, Copilot); `acp` agents are any program that speaks the Agent Client Protocol and are
 * started with `command args…`. Users can add their own ACP agents in Settings.
 */

export interface IAgentKey {
	/** Environment variable the agent reads, such as `ANTHROPIC_API_KEY`. */
	readonly env: string;
	readonly label: string;
	readonly placeholder?: string;
}

export interface IAgentCatalogEntry {
	readonly id: string;
	readonly name: string;
	readonly vendor: string;
	readonly description: string;
	readonly kind: 'engine' | 'acp';
	/** For ACP agents: the program and its arguments. */
	readonly command?: string;
	readonly args?: readonly string[];
	/** Keys it can use. With `anyKey`, one of them is enough; otherwise each is needed. */
	readonly keys: readonly IAgentKey[];
	readonly anyKey?: boolean;
	/** How to install the agent where projects run, shown when it is missing. */
	readonly install?: string;
	readonly homepage?: string;
	/** Built in and needs nothing: the demo agent. */
	readonly builtIn?: boolean;
	readonly custom?: boolean;
}

export const KEYS = {
	anthropic: { env: 'ANTHROPIC_API_KEY', label: 'Anthropic API key', placeholder: 'sk-ant-…' },
	openai: { env: 'OPENAI_API_KEY', label: 'OpenAI API key', placeholder: 'sk-…' },
	github: { env: 'GITHUB_TOKEN', label: 'GitHub token with Copilot access', placeholder: 'ghp_… or github_pat_…' },
	gemini: { env: 'GEMINI_API_KEY', label: 'Gemini API key', placeholder: 'AIza…' },
	openrouter: { env: 'OPENROUTER_API_KEY', label: 'OpenRouter API key', placeholder: 'sk-or-…' },
} as const satisfies Record<string, IAgentKey>;

export const AGENT_CATALOG: readonly IAgentCatalogEntry[] = [
	{
		id: 'claude', name: 'Claude Code', vendor: 'Anthropic', kind: 'engine',
		description: 'Anthropic\'s coding agent. Strong at planning and editing across a whole project.',
		keys: [KEYS.anthropic], homepage: 'https://www.anthropic.com/claude-code',
	},
	{
		id: 'codex', name: 'Codex', vendor: 'OpenAI', kind: 'engine',
		description: 'OpenAI\'s coding agent, with its own sandbox for commands.',
		keys: [KEYS.openai], homepage: 'https://openai.com/codex',
	},
	{
		id: 'copilot', name: 'GitHub Copilot', vendor: 'GitHub', kind: 'engine',
		description: 'GitHub\'s coding agent. Needs a GitHub account with Copilot.',
		keys: [KEYS.github], homepage: 'https://github.com/features/copilot',
	},
	{
		id: 'pi', name: 'Pi', vendor: 'Open source', kind: 'acp', command: 'pi-acp', args: [],
		description: 'A small, fast open-source coding agent that works with many model providers.',
		keys: [KEYS.anthropic, KEYS.openai, KEYS.gemini, KEYS.openrouter], anyKey: true,
		install: 'npm install -g @mariozechner/pi-coding-agent pi-acp', homepage: 'https://pi.dev',
	},
	{
		id: 'hermes', name: 'Hermes', vendor: 'Nous Research', kind: 'acp', command: 'hermes', args: ['acp'],
		description: 'Nous Research\'s open-source agent, with memory and skills.',
		keys: [KEYS.openrouter, KEYS.anthropic, KEYS.openai], anyKey: true,
		install: 'pip install "hermes-agent[acp]"', homepage: 'https://hermes-agent.nousresearch.com',
	},
	{
		id: 'gemini', name: 'Gemini CLI', vendor: 'Google', kind: 'acp', command: 'gemini', args: ['--experimental-acp'],
		description: 'Google\'s open-source coding agent.',
		keys: [KEYS.gemini], install: 'npm install -g @google/gemini-cli', homepage: 'https://github.com/google-gemini/gemini-cli',
	},
	{
		id: 'goose', name: 'Goose', vendor: 'Block', kind: 'acp', command: 'goose', args: ['acp'],
		description: 'Block\'s open-source agent, extensible with MCP servers.',
		keys: [KEYS.anthropic, KEYS.openai, KEYS.openrouter], anyKey: true,
		install: 'See block.github.io/goose', homepage: 'https://block.github.io/goose',
	},
	{
		id: 'opencode', name: 'OpenCode', vendor: 'Open source', kind: 'acp', command: 'opencode', args: ['acp'],
		description: 'An open-source coding agent for the terminal, for any model provider.',
		keys: [KEYS.anthropic, KEYS.openai, KEYS.openrouter], anyKey: true,
		install: 'npm install -g opencode-ai', homepage: 'https://opencode.ai',
	},
	{
		id: 'demo', name: 'Demo agent', vendor: 'Built in', kind: 'acp', builtIn: true,
		description: 'A scripted agent to try the console without a key. It creates one page and explains it.',
		keys: [],
	},
];

/** All key definitions, without duplicates, in catalog order. */
export function allKeys(): IAgentKey[] {
	const seen = new Map<string, IAgentKey>();
	for (const agent of AGENT_CATALOG) {
		for (const key of agent.keys) {
			seen.set(key.env, key);
		}
	}
	return [...seen.values()];
}

/** Whether the keys saved are enough for `agent`. */
export function hasRequiredKeys(agent: IAgentCatalogEntry, savedKeys: ReadonlySet<string>): boolean {
	if (agent.keys.length === 0) {
		return true;
	}
	return agent.anyKey ? agent.keys.some(k => savedKeys.has(k.env)) : agent.keys.every(k => savedKeys.has(k.env));
}

/** What the project box needs to run an agent: its catalog entry, resolved for an ACP launch. */
export interface IBoxAgent {
	readonly id: string;
	readonly name: string;
	readonly kind: 'engine' | 'acp';
	readonly command?: string;
	readonly args?: readonly string[];
}
