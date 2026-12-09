/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { IObservable, observableValue } from '../../../../base/common/observable.js';
import { IAgentConsoleProductConfiguration } from '../../../../base/common/product.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { agentHostUri } from '../../../../platform/agentHost/common/agentHostFileSystemProvider.js';
import { agentHostAuthority } from '../../../../platform/agentHost/common/agentHostUri.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IProductService } from '../../../../platform/product/common/productService.js';

/** How an agent is connected: a key given to the agent host, a key Codex stores itself, or the window's GitHub sign-in. */
export type AgentConsoleKeyKind = 'env' | 'codex' | 'signIn';

export interface IAgentConsoleAgent {
	/** The agent host's provider id, which is also the session type id of its sessions. */
	readonly id: string;
	readonly name: string;
	readonly vendor: string;
	readonly keyKind: AgentConsoleKeyKind;
	/** How the vendor's keys start, shown as a hint. */
	readonly keyPrefix?: string;
	/** Whether a key is saved. Undefined for agents that use a sign-in instead. */
	readonly configured?: boolean;
	/** The end of the saved key, so people can tell which one it is. */
	readonly keyHint?: string;
}

export interface IAgentConsoleProject {
	readonly name: string;
	/** Folder name inside the projects folder. */
	readonly folder: string;
	/** Absolute path on the agent host's machine. */
	readonly path: string;
	readonly modified: number;
}

export type AgentHostState = 'starting' | 'ready' | 'stopped' | 'failed';

export interface IAgentConsoleEngineStatus {
	readonly agentHost: AgentHostState;
	readonly agents: readonly IAgentConsoleAgent[];
	readonly workspaceFolder: string;
}

/** The id of the scripted agent that `--demo` adds. */
export const DEMO_AGENT_ID = 'mock';

export const IAgentConsoleEngineService = createDecorator<IAgentConsoleEngineService>('agentConsoleEngineService');

/**
 * The Agent Console engine as the window sees it: the launcher's API for agent
 * keys and projects. Only available when the window was served by the
 * launcher (`scripts/agent-console.ts`).
 */
export interface IAgentConsoleEngineService {
	readonly _serviceBrand: undefined;

	readonly configuration: IAgentConsoleProductConfiguration | undefined;

	/** The last status read from the engine; undefined until the first read and when it cannot be reached. */
	readonly status: IObservable<IAgentConsoleEngineStatus | undefined>;

	readonly projects: IObservable<readonly IAgentConsoleProject[]>;

	refresh(token?: CancellationToken): Promise<void>;

	/** Saves an agent's key; the engine restarts its agent host to pick it up. */
	saveKey(agentId: string, key: string): Promise<void>;

	removeKey(agentId: string): Promise<void>;

	createProject(name: string, brief: string): Promise<IAgentConsoleProject>;

	/** The folder of a project as the agent host's sessions address it. */
	projectUri(project: IAgentConsoleProject): URI;
}

export class AgentConsoleEngineService extends Disposable implements IAgentConsoleEngineService {

	declare readonly _serviceBrand: undefined;

	readonly configuration: IAgentConsoleProductConfiguration | undefined;

	private readonly _status = observableValue<IAgentConsoleEngineStatus | undefined>(this, undefined);
	readonly status: IObservable<IAgentConsoleEngineStatus | undefined> = this._status;

	private readonly _projects = observableValue<readonly IAgentConsoleProject[]>(this, []);
	readonly projects: IObservable<readonly IAgentConsoleProject[]> = this._projects;

	constructor(
		@IProductService productService: IProductService,
	) {
		super();
		this.configuration = productService.agentConsole;
	}

	async refresh(token: CancellationToken = CancellationToken.None): Promise<void> {
		if (!this.configuration) {
			return;
		}
		try {
			const [status, projects] = await Promise.all([
				this.request<IAgentConsoleEngineStatus>('GET', 'status', undefined, token),
				this.request<{ projects: IAgentConsoleProject[] }>('GET', 'projects', undefined, token),
			]);
			if (!token.isCancellationRequested) {
				this._status.set(status, undefined);
				this._projects.set(projects.projects, undefined);
			}
		} catch {
			if (!token.isCancellationRequested) {
				this._status.set(undefined, undefined);
			}
		}
	}

	async saveKey(agentId: string, key: string): Promise<void> {
		await this.request('PUT', `agents/${encodeURIComponent(agentId)}`, { key });
		await this.refresh();
	}

	async removeKey(agentId: string): Promise<void> {
		await this.request('DELETE', `agents/${encodeURIComponent(agentId)}`);
		await this.refresh();
	}

	async createProject(name: string, brief: string): Promise<IAgentConsoleProject> {
		const result = await this.request<{ project: IAgentConsoleProject }>('POST', 'projects', { name, brief });
		await this.refresh();
		return result.project;
	}

	projectUri(project: IAgentConsoleProject): URI {
		const configuration = this.requireConfiguration();
		return agentHostUri(agentHostAuthority(configuration.agentHostAddress), project.path);
	}

	private requireConfiguration(): IAgentConsoleProductConfiguration {
		if (!this.configuration) {
			throw new Error(localize('engineUnavailable', "This window was not started by Agent Console."));
		}
		return this.configuration;
	}

	private async request<T>(method: string, route: string, body?: unknown, token: CancellationToken = CancellationToken.None): Promise<T> {
		const configuration = this.requireConfiguration();
		// fetch takes an AbortSignal; adapt the token only at this boundary.
		const controller = new AbortController();
		const listener = token.onCancellationRequested(() => controller.abort());
		try {
			const response = await fetch(`${configuration.apiBase}${route}`, {
				method,
				headers: {
					'Content-Type': 'application/json',
					'X-Agent-Console-Token': configuration.apiToken,
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: controller.signal,
			});
			const json = await response.json().catch(() => undefined);
			if (!response.ok) {
				const message = typeof json?.error === 'string' ? json.error : localize('engineRequestFailed', "The request failed ({0}).", response.status);
				throw new Error(message);
			}
			return json as T;
		} finally {
			listener.dispose();
		}
	}
}
