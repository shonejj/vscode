/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Environment variable that lists the Agent Client Protocol agents to run, as a JSON array of {@link IAcpAgentDefinition}. */
export const AgentHostAcpAgentsEnvVar = 'VSCODE_AGENT_HOST_ACP_AGENTS';

/** Environment variable for the folder where ACP chats are kept between runs. */
export const AgentHostAcpStateDirEnvVar = 'VSCODE_AGENT_HOST_ACP_STATE_DIR';

/** Environment variable that turns the Copilot agent off when set to `false`. */
export const AgentHostCopilotAgentEnabledEnvVar = 'VSCODE_AGENT_HOST_COPILOT_AGENT_ENABLED';

/** One agent that speaks the Agent Client Protocol, started as `command args…`. */
export interface IAcpAgentDefinition {
	/** Provider id, such as `hermes` or `pi`. */
	readonly id: string;
	readonly displayName: string;
	readonly description?: string;
	readonly command: string;
	readonly args: readonly string[];
	/** Extra environment for the agent process, such as its API key. */
	readonly env: Readonly<Record<string, string>>;
}

const RESERVED_IDS = new Set(['copilot', 'claude', 'codex', 'mock']);

/**
 * Reads the ACP agents from the environment. Entries that are malformed, reuse a built-in agent's
 * id or repeat an id are skipped and reported through `warn`.
 */
export function readAcpAgentDefinitions(value: string | undefined, warn: (message: string) => void): IAcpAgentDefinition[] {
	if (!value) {
		return [];
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		warn(`${AgentHostAcpAgentsEnvVar} is not valid JSON`);
		return [];
	}
	if (!Array.isArray(parsed)) {
		warn(`${AgentHostAcpAgentsEnvVar} must be a JSON array`);
		return [];
	}
	const seen = new Set<string>();
	const result: IAcpAgentDefinition[] = [];
	for (const item of parsed) {
		const entry = item as Partial<Record<keyof IAcpAgentDefinition, unknown>>;
		const id = typeof entry.id === 'string' ? entry.id.trim() : '';
		if (!/^[a-z][a-z0-9-]{0,39}$/.test(id) || typeof entry.command !== 'string' || !entry.command) {
			warn(`skipped an ACP agent without a valid id and command: ${JSON.stringify(item)}`);
			continue;
		}
		if (RESERVED_IDS.has(id) || seen.has(id)) {
			warn(`skipped ACP agent '${id}': the id is already used`);
			continue;
		}
		seen.add(id);
		const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === 'string') : [];
		const env: Record<string, string> = {};
		if (entry.env && typeof entry.env === 'object') {
			for (const [key, envValue] of Object.entries(entry.env)) {
				if (typeof envValue === 'string') {
					env[key] = envValue;
				}
			}
		}
		result.push({
			id,
			displayName: typeof entry.displayName === 'string' && entry.displayName ? entry.displayName : id,
			description: typeof entry.description === 'string' ? entry.description : undefined,
			command: entry.command,
			args,
			env,
		});
	}
	return result;
}
