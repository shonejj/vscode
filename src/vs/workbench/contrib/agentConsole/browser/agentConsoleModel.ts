/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';

export type ProjectStatus = 'planning' | 'building' | 'review' | 'done';

export interface IConsoleTask {
	readonly id: string;
	title: string;
	done: boolean;
	readonly createdAt: number;
}

export interface IConsoleMessage {
	readonly role: 'user' | 'agent' | 'system';
	readonly text: string;
	readonly at: number;
}

export interface IConsoleProject {
	readonly id: string;
	name: string;
	brief: string;
	template: string;
	agentId: string;
	status: ProjectStatus;
	/** URI (as string) of the project's folder, when the workspace has one. */
	folder?: string;
	readonly createdAt: number;
	updatedAt: number;
	tasks: IConsoleTask[];
	messages: IConsoleMessage[];
}

export interface IConsoleActivity {
	readonly at: number;
	readonly kind: 'project' | 'task' | 'message' | 'agent' | 'plugin';
	readonly text: string;
	readonly projectId?: string;
}

export interface IAgentProvider {
	readonly id: string;
	readonly name: string;
	readonly vendor: string;
	readonly description: string;
	readonly keyPlaceholder: string;
	/** Agents that talk to any compatible server also need its address. */
	readonly needsEndpoint?: boolean;
}

/** The coding agents a project can run with. Each is connected with its own key. */
export const AGENT_PROVIDERS: readonly IAgentProvider[] = [
	{ id: 'claude-code', name: 'Claude Code', vendor: 'Anthropic', keyPlaceholder: 'sk-ant-...', description: localize('agent.claude', "Plans, writes and fixes whole apps from a plain-language brief.") },
	{ id: 'codex', name: 'Codex', vendor: 'OpenAI', keyPlaceholder: 'sk-...', description: localize('agent.codex', "OpenAI's coding agent for building and changing apps.") },
	{ id: 'copilot', name: 'GitHub Copilot', vendor: 'GitHub', keyPlaceholder: 'ghp_...', description: localize('agent.copilot', "Copilot's agent mode, connected with a GitHub token.") },
	{ id: 'gemini', name: 'Gemini CLI', vendor: 'Google', keyPlaceholder: 'AIza...', description: localize('agent.gemini', "Google's open-source coding agent.") },
	{ id: 'pi', name: 'Pi', vendor: 'Open source', keyPlaceholder: localize('agent.anyKey', "Provider API key"), description: localize('agent.pi', "A small, extensible coding agent that works with many model providers.") },
	{ id: 'hermes', name: 'Hermes Agent', vendor: 'Nous Research', keyPlaceholder: localize('agent.anyKey2', "Provider API key"), description: localize('agent.hermes', "An open agent that learns your project and keeps its own memory.") },
	{ id: 'opencode', name: 'OpenCode', vendor: 'Open source', keyPlaceholder: localize('agent.anyKey3', "Provider API key"), description: localize('agent.opencode', "An open-source agent that works with any model provider.") },
	{ id: 'custom', name: localize('agent.customName', "Custom agent"), vendor: localize('agent.customVendor', "Your own server"), keyPlaceholder: localize('agent.customKey', "API key"), needsEndpoint: true, description: localize('agent.custom', "Any agent or model behind an OpenAI-compatible address.") },
];

export interface IPluginItem {
	readonly id: string;
	readonly name: string;
	readonly kind: 'skill' | 'plugin' | 'connector';
	readonly description: string;
}

/** Ready-made capabilities a project can start with. */
export const PLUGIN_CATALOG: readonly IPluginItem[] = [
	{ id: 'calendar', name: 'Google Calendar', kind: 'connector', description: localize('plugin.calendar', "Show free slots and create bookings in your calendars.") },
	{ id: 'payments', name: 'Stripe payments', kind: 'plugin', description: localize('plugin.payments', "Take payments and deposits with a ready-made checkout.") },
	{ id: 'brand', name: localize('plugin.brandName', "Brand kit"), kind: 'skill', description: localize('plugin.brand', "Applies your logo, colours and tone of voice to what agents build.") },
	{ id: 'email', name: localize('plugin.emailName', "Email sender"), kind: 'plugin', description: localize('plugin.email', "Send confirmations, reminders and receipts.") },
	{ id: 'sheets', name: 'Google Sheets', kind: 'connector', description: localize('plugin.sheets', "Read and write rows: forms, lists and simple databases.") },
	{ id: 'seo', name: localize('plugin.seoName', "SEO writer"), kind: 'skill', description: localize('plugin.seo', "Writes page titles, descriptions and copy for search.") },
	{ id: 'slack', name: 'Slack', kind: 'connector', description: localize('plugin.slack', "Post updates and approvals to a channel.") },
	{ id: 'pdf', name: localize('plugin.pdfName', "PDF documents"), kind: 'skill', description: localize('plugin.pdf', "Generate invoices, quotes and reports as PDFs.") },
	{ id: 'database', name: 'Postgres', kind: 'connector', description: localize('plugin.database', "A database for apps that outgrow spreadsheets.") },
];

interface IStoredState {
	projects: IConsoleProject[];
	activity: IConsoleActivity[];
	defaultAgent: string;
	plugins: { [id: string]: { installed: boolean; preload: boolean } };
	endpoints: { [agentId: string]: string };
}

const STATE_KEY = 'agentConsole.state';
const SECRET_PREFIX = 'agentConsole.agentKey.';
const MAX_ACTIVITY = 200;

/**
 * Projects, their tasks and conversations, the activity feed and which agents
 * are connected. Agent keys live in secret storage, never in settings.
 */
export class AgentConsoleModel extends Disposable {

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange: Event<void> = this._onDidChange.event;

	private state: IStoredState;
	private readonly connected = new Set<string>();

	constructor(
		@IStorageService private readonly storageService: IStorageService,
		@ISecretStorageService private readonly secretStorageService: ISecretStorageService,
	) {
		super();
		this.state = this.load();
		this.refreshConnections();
		this._register(this.secretStorageService.onDidChangeSecret(key => {
			if (key.startsWith(SECRET_PREFIX)) {
				this.refreshConnections();
			}
		}));
	}

	private load(): IStoredState {
		const empty: IStoredState = { projects: [], activity: [], defaultAgent: 'claude-code', plugins: { calendar: { installed: true, preload: true }, brand: { installed: true, preload: true }, email: { installed: true, preload: false } }, endpoints: {} };
		const raw = this.storageService.get(STATE_KEY, StorageScope.APPLICATION);
		if (!raw) {
			return empty;
		}
		try {
			return { ...empty, ...JSON.parse(raw) };
		} catch {
			return empty;
		}
	}

	private save(): void {
		this.storageService.store(STATE_KEY, JSON.stringify(this.state), StorageScope.APPLICATION, StorageTarget.MACHINE);
		this._onDidChange.fire();
	}

	private async refreshConnections(): Promise<void> {
		const before = [...this.connected].sort().join();
		for (const agent of AGENT_PROVIDERS) {
			const key = await this.secretStorageService.get(SECRET_PREFIX + agent.id);
			if (key) {
				this.connected.add(agent.id);
			} else {
				this.connected.delete(agent.id);
			}
		}
		if ([...this.connected].sort().join() !== before) {
			this._onDidChange.fire();
		}
	}

	// --- Agents

	isConnected(agentId: string): boolean {
		return this.connected.has(agentId);
	}

	get connectedCount(): number {
		return this.connected.size;
	}

	get defaultAgent(): string {
		return this.state.defaultAgent;
	}

	agent(agentId: string): IAgentProvider {
		return AGENT_PROVIDERS.find(a => a.id === agentId) ?? AGENT_PROVIDERS[0];
	}

	endpoint(agentId: string): string {
		return this.state.endpoints[agentId] ?? '';
	}

	async connect(agentId: string, key: string, endpoint?: string): Promise<void> {
		await this.secretStorageService.set(SECRET_PREFIX + agentId, key);
		if (endpoint !== undefined) {
			this.state.endpoints[agentId] = endpoint;
		}
		this.connected.add(agentId);
		this.log({ kind: 'agent', text: localize('activity.connected', "Connected {0}", this.agent(agentId).name) });
	}

	async disconnect(agentId: string): Promise<void> {
		await this.secretStorageService.delete(SECRET_PREFIX + agentId);
		this.connected.delete(agentId);
		this.log({ kind: 'agent', text: localize('activity.disconnected', "Disconnected {0}", this.agent(agentId).name) });
	}

	setDefaultAgent(agentId: string): void {
		this.state.defaultAgent = agentId;
		this.save();
	}

	// --- Projects

	get projects(): readonly IConsoleProject[] {
		return [...this.state.projects].sort((a, b) => b.updatedAt - a.updatedAt);
	}

	project(id: string | undefined): IConsoleProject | undefined {
		return this.state.projects.find(p => p.id === id);
	}

	createProject(name: string, brief: string, template: string, agentId: string, folder?: string): IConsoleProject {
		const now = Date.now();
		const project: IConsoleProject = { id: generateUuid(), name, brief, template, agentId, status: 'planning', folder, createdAt: now, updatedAt: now, tasks: [], messages: [] };
		this.state.projects.push(project);
		this.log({ kind: 'project', projectId: project.id, text: localize('activity.created', "Created project {0}", name) });
		return project;
	}

	deleteProject(id: string): void {
		const project = this.project(id);
		this.state.projects = this.state.projects.filter(p => p.id !== id);
		if (project) {
			this.log({ kind: 'project', text: localize('activity.deleted', "Removed project {0}", project.name) });
		}
	}

	setStatus(project: IConsoleProject, status: ProjectStatus): void {
		project.status = status;
		this.touch(project);
	}

	setAgent(project: IConsoleProject, agentId: string): void {
		project.agentId = agentId;
		this.touch(project);
	}

	addTask(project: IConsoleProject, title: string): IConsoleTask {
		const task: IConsoleTask = { id: generateUuid(), title, done: false, createdAt: Date.now() };
		project.tasks.push(task);
		this.log({ kind: 'task', projectId: project.id, text: localize('activity.taskAdded', "New task in {0}: {1}", project.name, title) }, project);
		return task;
	}

	toggleTask(project: IConsoleProject, task: IConsoleTask): void {
		task.done = !task.done;
		if (task.done) {
			this.log({ kind: 'task', projectId: project.id, text: localize('activity.taskDone', "Finished in {0}: {1}", project.name, task.title) }, project);
		} else {
			this.touch(project);
		}
	}

	/**
	 * Records a request for the project's agent: it becomes a task in the
	 * project's progress list and the agent's reply explains what happens next.
	 */
	ask(project: IConsoleProject, text: string): void {
		const now = Date.now();
		project.messages.push({ role: 'user', text, at: now });
		const title = text.length > 80 ? text.slice(0, 77) + '...' : text;
		project.tasks.push({ id: generateUuid(), title, done: false, createdAt: now });
		const agent = this.agent(project.agentId);
		if (this.isConnected(agent.id)) {
			if (project.status === 'planning') {
				project.status = 'building';
			}
			project.messages.push({ role: 'agent', text: localize('reply.queued', "Got it. I've added this to the project's task list and queued it for {0}. You can follow it in Progress.", agent.name), at: now });
		} else {
			project.messages.push({ role: 'system', text: localize('reply.connect', "{0} isn't connected yet. Add its key in Agents and this task will be ready to run.", agent.name), at: now });
		}
		this.log({ kind: 'message', projectId: project.id, text: localize('activity.asked', "Asked {0} in {1}: {2}", agent.name, project.name, title) }, project);
	}

	progress(project: IConsoleProject): { done: number; total: number; percent: number } {
		const total = project.tasks.length;
		const done = project.tasks.filter(t => t.done).length;
		return { done, total, percent: total ? Math.round(done / total * 100) : 0 };
	}

	// --- Plugins

	plugin(id: string): { installed: boolean; preload: boolean } {
		return this.state.plugins[id] ?? { installed: false, preload: false };
	}

	setPlugin(id: string, installed: boolean, preload: boolean): void {
		const name = PLUGIN_CATALOG.find(p => p.id === id)?.name ?? id;
		const before = this.plugin(id);
		this.state.plugins[id] = { installed, preload: installed && preload };
		if (before.installed !== installed) {
			this.log({ kind: 'plugin', text: installed ? localize('activity.pluginAdded', "Added {0}", name) : localize('activity.pluginRemoved', "Removed {0}", name) });
		} else {
			this.save();
		}
	}

	// --- Activity

	get activity(): readonly IConsoleActivity[] {
		return this.state.activity;
	}

	private touch(project: IConsoleProject): void {
		project.updatedAt = Date.now();
		this.save();
	}

	private log(entry: Omit<IConsoleActivity, 'at'>, project?: IConsoleProject): void {
		this.state.activity = [{ ...entry, at: Date.now() }, ...this.state.activity].slice(0, MAX_ACTIVITY);
		if (project) {
			project.updatedAt = Date.now();
		}
		this.save();
	}
}
