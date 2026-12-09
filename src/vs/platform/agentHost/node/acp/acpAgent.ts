/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';
import * as fs from 'fs';
import { Emitter, Event } from '../../../../base/common/event.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { dirname, join } from '../../../../base/common/path.js';
import { observableValue } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { AgentPermissionKind, resolveAgentChatContext, type AgentChatMigrationResult, type AgentProvider, type AgentSignal, type IActiveClient, type IAgent, type IAgentActionSignal, type IAgentChatConfigCompletionsParams, type IAgentChatContext, type IAgentChatMetadata, type IAgentChats, type IAgentCreateChatResult, type IAgentDescriptor, type IAgentDiscoveredChat, type IAgentModelInfo, type IAgentResolveChatConfigParams } from '../../common/agent.js';
import type { ResolveSessionConfigResult, SessionConfigCompletionsResult } from '../../common/state/protocol/commands.js';
import type { ProtectedResourceMetadata, ToolDefinition } from '../../common/state/protocol/state.js';
import { ActionType, type ChatAction } from '../../common/state/sessionActions.js';
import { createErrorResponsePart, MessageKind, ResponsePartKind, ToolCallConfirmationReason, ToolCallStatus, ToolResultContentType, TurnState, type ClientPluginCustomization, type Customization, type MessageAttachment, type ResponsePart, type ToolCallResult, type Turn } from '../../common/state/sessionState.js';
import { AcpConnection, AcpError } from './acpConnection.js';
import type { IAcpAgentDefinition } from './acpAgentDefinitions.js';

/** Protocol version of the Agent Client Protocol this client speaks. */
const ACP_PROTOCOL_VERSION = 1;

interface IAcpContentBlock {
	readonly type: string;
	readonly text?: string;
}

interface IAcpToolCallContent {
	readonly type: 'content' | 'diff' | 'terminal';
	readonly content?: IAcpContentBlock;
	readonly path?: string;
	readonly oldText?: string | null;
	readonly newText?: string;
}

interface IAcpToolCall {
	readonly toolCallId: string;
	readonly title?: string;
	readonly kind?: string;
	readonly status?: 'pending' | 'in_progress' | 'completed' | 'failed';
	readonly content?: readonly IAcpToolCallContent[];
	readonly locations?: readonly { readonly path: string; readonly line?: number }[];
	readonly rawInput?: unknown;
}

interface IAcpSessionUpdate extends Partial<IAcpToolCall> {
	readonly sessionUpdate: string;
	readonly content?: IAcpContentBlock & readonly IAcpToolCallContent[];
}

interface IAcpPermissionOption {
	readonly optionId: string;
	readonly name: string;
	readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

/** What is kept about a chat between runs of the agent host: enough to show it again and resume it. */
interface IAcpChatRecord {
	readonly chat: string;
	readonly session: string;
	cwd: string | undefined;
	acpSessionId: string | undefined;
	createdAt: number;
	modifiedAt: number;
	title: string | undefined;
	turns: Turn[];
}

interface IActiveAcpTurn {
	readonly turn: Turn;
	readonly startedAt: number;
	markdownPartId: string | undefined;
	reasoningPartId: string | undefined;
	readonly toolCalls: Map<string, { readonly title: string; readonly kind: string; done: boolean }>;
	cancelled: boolean;
}

interface IAcpChat {
	readonly record: IAcpChatRecord;
	connection: AcpConnection | undefined;
	connecting: Promise<AcpConnection> | undefined;
	/** The connection on which the chat's ACP session is open. */
	sessionOpenOn: AcpConnection | undefined;
	supportsLoadSession: boolean;
	loading: boolean;
	active: IActiveAcpTurn | undefined;
	readonly permissions: Map<string, (approved: boolean) => void>;
}

/**
 * Runs any agent that speaks the Agent Client Protocol (https://agentclientprotocol.com), such as
 * Hermes (`hermes acp`), Pi (through `pi-acp`), Gemini CLI, Goose or OpenCode. Each chat gets its
 * own agent process, started in the chat's working directory. The agent's messages, thoughts and
 * tool calls become chat actions; its permission requests become tool confirmations; its file
 * reads and writes go to the local disk.
 */
export class AcpAgent implements IAgent {

	readonly id: AgentProvider;
	readonly agentHostCapabilities = { workspaceConversion: false } as const;
	readonly models;

	private readonly _onDidChatProgress = new Emitter<AgentSignal>();
	readonly onDidChatProgress = this._onDidChatProgress.event;
	readonly onDidMaterializeChat = Event.None;
	readonly onDidChangeChatData = Event.None;
	readonly onDidSpawnChat = Event.None;
	readonly onDidDiscoverChats = Event.None as Event<readonly IAgentDiscoveredChat[]>;

	private readonly _chats = new Map<string, IAcpChat>();
	private readonly _opening = new Map<string, Promise<IAcpChat>>();
	private readonly _writes = new Map<string, Promise<void>>();
	private readonly _disposables = new DisposableStore();

	constructor(
		private readonly _definition: IAcpAgentDefinition,
		private readonly _stateDir: string,
		private readonly _log: (message: string) => void,
	) {
		this.id = _definition.id;
		const model: IAgentModelInfo = { provider: _definition.id, id: 'default', name: _definition.displayName, supportsVision: false };
		this.models = observableValue<readonly IAgentModelInfo[]>(this, [model]);
	}

	getDescriptor(): IAgentDescriptor {
		return { provider: this.id, displayName: this._definition.displayName, description: this._definition.description ?? `${this._definition.displayName} (Agent Client Protocol)` };
	}

	//#region Chats

	readonly chats: IAgentChats = {
		createChat: async (chat, context) => {
			await this._getChat(chat, context);
			return {} satisfies IAgentCreateChatResult;
		},
		disposeChat: async chat => {
			const entry = this._chats.get(chat.toString());
			this._chats.delete(chat.toString());
			entry?.connection?.dispose();
			const file = this._recordFile(chat);
			await this._writes.get(file);
			await fs.promises.rm(file, { force: true });
		},
		releaseChat: async chat => {
			const entry = this._chats.get(chat.toString());
			if (entry && !entry.active) {
				entry.connection?.dispose();
				entry.connection = undefined;
			}
		},
		sendMessage: async (chat, prompt, workingDirectories, attachments, turnId, _sender, clientTypeOrContext, context) => {
			const operationContext = context ?? (typeof clientTypeOrContext === 'string' ? undefined : clientTypeOrContext);
			const entry = await this._getChat(chat, operationContext);
			const directory = Array.isArray(workingDirectories) ? workingDirectories[0] : workingDirectories as URI | undefined;
			if (directory?.scheme === 'file') {
				entry.record.cwd = directory.fsPath;
			}
			this._startTurn(chat, entry, prompt, attachments, turnId ?? generateUuid());
		},
		abort: async chat => {
			const entry = this._chats.get(chat.toString());
			if (entry?.active && entry.connection && entry.record.acpSessionId) {
				entry.active.cancelled = true;
				for (const answer of entry.permissions.values()) {
					answer(false);
				}
				entry.permissions.clear();
				entry.connection.notify('session/cancel', { sessionId: entry.record.acpSessionId });
			}
		},
		changeModel: async () => { /* ACP agents choose their own model */ },
		changeAgent: async () => { /* one agent per provider */ },
		getMessages: async (chat, context) => (await this._getChat(chat, context)).record.turns,
	};

	async materializeChat(chat: URI, context: URI | IAgentChatContext): Promise<IAgentCreateChatResult | void> {
		await this._getChat(chat, context);
	}

	async getChatMetadata(chat: URI, context: URI | IAgentChatContext): Promise<IAgentChatMetadata | undefined> {
		const { record } = await this._getChat(chat, context);
		return { chat, startTime: record.createdAt, modifiedTime: record.modifiedAt, summary: record.title };
	}

	async listChatsToMigrate(): Promise<AgentChatMigrationResult> {
		return [];
	}

	async setWorkingDirectory(chat: URI, context: URI | IAgentChatContext, workingDirectory: URI): Promise<void> {
		const entry = await this._getChat(chat, context);
		entry.record.cwd = workingDirectory.fsPath;
		entry.connection?.dispose();
		entry.connection = undefined;
		entry.record.acpSessionId = undefined;
		this._save(entry.record);
	}

	private _getChat(chat: URI, context: URI | IAgentChatContext | undefined): Promise<IAcpChat> {
		const key = chat.toString();
		const existing = this._chats.get(key);
		if (existing) {
			return Promise.resolve(existing);
		}
		let opening = this._opening.get(key);
		if (!opening) {
			const session = context ? resolveAgentChatContext(context, chat).owner.get().toString() : key;
			const launchDirectory = context && !URI.isUri(context) ? context.launchWorkingDirectories?.[0] : undefined;
			opening = this._load(chat).then(loaded => {
				const record: IAcpChatRecord = loaded ?? {
					chat: key,
					session,
					cwd: launchDirectory?.scheme === 'file' ? launchDirectory.fsPath : undefined,
					acpSessionId: undefined,
					createdAt: Date.now(),
					modifiedAt: Date.now(),
					title: undefined,
					turns: [],
				};
				const entry: IAcpChat = { record, connection: undefined, connecting: undefined, sessionOpenOn: undefined, supportsLoadSession: false, loading: false, active: undefined, permissions: new Map() };
				this._chats.set(key, entry);
				return entry;
			}).finally(() => this._opening.delete(key));
			this._opening.set(key, opening);
		}
		return opening;
	}

	//#endregion

	//#region Turns

	private _startTurn(chat: URI, entry: IAcpChat, prompt: string, attachments: readonly MessageAttachment[] | undefined, turnId: string): void {
		const turn: Turn = {
			id: turnId,
			startedAt: new Date().toISOString(),
			message: { text: prompt, origin: { kind: MessageKind.User }, attachments: attachments ? [...attachments] : undefined },
			responseParts: [],
			usage: undefined,
			state: TurnState.Complete,
		};
		const active: IActiveAcpTurn = { turn, startedAt: Date.now(), markdownPartId: undefined, reasoningPartId: undefined, toolCalls: new Map(), cancelled: false };
		entry.active = active;
		entry.record.turns.push(turn);
		entry.record.modifiedAt = Date.now();
		entry.record.title ??= prompt.split('\n')[0].slice(0, 80);
		this._save(entry.record);

		void this._runTurn(chat, entry, active, prompt).catch((error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			this._log(`[${this.id}] turn failed: ${message}`);
			turn.state = TurnState.Error;
			turn.responseParts.push(createErrorResponsePart({ errorType: 'agentError', message }));
			this._fire(chat, { type: ActionType.ChatError, turnId, duration: Date.now() - active.startedAt, part: createErrorResponsePart({ errorType: 'agentError', message }) });
		}).finally(() => {
			if (entry.active === active) {
				entry.active = undefined;
			}
			turn.duration = Date.now() - active.startedAt;
			this._save(entry.record);
		});
	}

	private async _runTurn(chat: URI, entry: IAcpChat, active: IActiveAcpTurn, prompt: string): Promise<void> {
		const connection = await this._connect(chat, entry);
		const sessionId = await this._ensureSession(entry, connection);
		const result = await connection.request<{ stopReason?: string }>('session/prompt', {
			sessionId,
			prompt: [{ type: 'text', text: prompt }],
		});
		this._closeOpenToolCalls(chat, active);
		const duration = Date.now() - active.startedAt;
		if (result?.stopReason === 'cancelled' || active.cancelled) {
			active.turn.state = TurnState.Cancelled;
			this._fire(chat, { type: ActionType.ChatTurnCancelled, turnId: active.turn.id, duration });
		} else {
			if (result?.stopReason === 'refusal' || result?.stopReason === 'max_tokens' || result?.stopReason === 'max_turn_requests') {
				this._appendMarkdown(chat, active, `\n\n_The agent stopped: ${result.stopReason.replace(/_/g, ' ')}._`);
			}
			this._fire(chat, { type: ActionType.ChatTurnComplete, turnId: active.turn.id, duration });
		}
	}

	private _connect(chat: URI, entry: IAcpChat): Promise<AcpConnection> {
		if (entry.connection && !entry.connection.exited) {
			return Promise.resolve(entry.connection);
		}
		entry.connecting ??= (async () => {
			const cwd = entry.record.cwd && await fs.promises.stat(entry.record.cwd).then(() => true, () => false) ? entry.record.cwd : undefined;
			const connection = new AcpConnection(
				{ command: this._definition.command, args: this._definition.args, env: this._definition.env, cwd },
				{
					onNotification: (method, params) => this._onNotification(chat, entry, method, params),
					onRequest: (method, params) => this._onRequest(chat, entry, method, params),
				},
				message => this._log(`[${this.id}] ${message}`),
			);
			this._disposables.add(connection.onDidExit(reason => {
				this._log(`[${this.id}] ${reason}`);
				if (entry.connection === connection) {
					entry.connection = undefined;
				}
			}));
			try {
				const initialized = await connection.request<{ agentCapabilities?: { loadSession?: boolean } }>('initialize', {
					protocolVersion: ACP_PROTOCOL_VERSION,
					clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
					clientInfo: { name: 'agent-console', version: '1.0.0' },
				});
				entry.supportsLoadSession = !!initialized?.agentCapabilities?.loadSession;
				entry.connection = connection;
				return connection;
			} catch (error) {
				connection.dispose();
				throw error;
			}
		})().finally(() => entry.connecting = undefined);
		return entry.connecting;
	}

	private async _ensureSession(entry: IAcpChat, connection: AcpConnection): Promise<string> {
		const cwd = entry.record.cwd ?? process.cwd();
		if (entry.record.acpSessionId && entry.sessionOpenOn === connection) {
			return entry.record.acpSessionId;
		}
		if (entry.record.acpSessionId && entry.supportsLoadSession) {
			entry.loading = true;
			try {
				await connection.request('session/load', { sessionId: entry.record.acpSessionId, cwd, mcpServers: [] });
				entry.sessionOpenOn = connection;
				return entry.record.acpSessionId;
			} catch (error) {
				this._log(`[${this.id}] could not resume session ${entry.record.acpSessionId}, starting a new one: ${error instanceof Error ? error.message : error}`);
			} finally {
				entry.loading = false;
			}
		}
		const created = await connection.request<{ sessionId: string }>('session/new', { cwd, mcpServers: [] });
		entry.record.acpSessionId = created.sessionId;
		entry.sessionOpenOn = connection;
		this._save(entry.record);
		return created.sessionId;
	}

	private _onNotification(chat: URI, entry: IAcpChat, method: string, params: unknown): void {
		if (method !== 'session/update' || entry.loading) {
			return;
		}
		const active = entry.active;
		const update = (params as { update?: IAcpSessionUpdate } | undefined)?.update;
		if (!active || !update) {
			return;
		}
		switch (update.sessionUpdate) {
			case 'agent_message_chunk':
				if (update.content?.type === 'text' && update.content.text) {
					this._appendMarkdown(chat, active, update.content.text);
				}
				break;
			case 'agent_thought_chunk':
				if (update.content?.type === 'text' && update.content.text) {
					this._appendReasoning(chat, active, update.content.text);
				}
				break;
			case 'tool_call':
				if (update.toolCallId) {
					this._startToolCall(chat, active, update as IAcpToolCall);
					if (update.status === 'completed' || update.status === 'failed') {
						this._completeToolCall(chat, active, update as IAcpToolCall);
					}
				}
				break;
			case 'tool_call_update':
				if (update.toolCallId) {
					if (!active.toolCalls.has(update.toolCallId)) {
						this._startToolCall(chat, active, update as IAcpToolCall);
					}
					if (update.status === 'completed' || update.status === 'failed') {
						this._completeToolCall(chat, active, update as IAcpToolCall);
					}
				}
				break;
			case 'plan': {
				const entries = (update as { entries?: readonly { content: string; status: string }[] }).entries;
				if (entries?.length) {
					const plan = entries.map(e => `- [${e.status === 'completed' ? 'x' : ' '}] ${e.content}`).join('\n');
					active.markdownPartId = undefined;
					this._appendMarkdown(chat, active, `**Plan**\n\n${plan}\n\n`);
					active.markdownPartId = undefined;
				}
				break;
			}
			default:
				// available_commands_update, current_mode_update, user_message_chunk: nothing to show.
				break;
		}
	}

	private async _onRequest(chat: URI, entry: IAcpChat, method: string, params: unknown): Promise<unknown> {
		switch (method) {
			case 'session/request_permission':
				return this._requestPermission(chat, entry, params as { toolCall: IAcpToolCall; options: readonly IAcpPermissionOption[] });
			case 'fs/read_text_file': {
				const { path: filePath, line, limit } = params as { path: string; line?: number; limit?: number };
				const content = await fs.promises.readFile(filePath, 'utf8');
				if (line === undefined && limit === undefined) {
					return { content };
				}
				const lines = content.split('\n');
				const start = Math.max(0, (line ?? 1) - 1);
				return { content: lines.slice(start, limit !== undefined ? start + limit : undefined).join('\n') };
			}
			case 'fs/write_text_file': {
				const { path: filePath, content } = params as { path: string; content: string };
				await fs.promises.mkdir(dirname(filePath), { recursive: true });
				await fs.promises.writeFile(filePath, content);
				return null;
			}
			default:
				throw new AcpError(`Method not supported: ${method}`, -32601);
		}
	}

	private _requestPermission(chat: URI, entry: IAcpChat, params: { toolCall: IAcpToolCall; options: readonly IAcpPermissionOption[] }): Promise<unknown> {
		const active = entry.active;
		const toolCall = params.toolCall;
		const pick = (approved: boolean) => {
			const kinds = approved ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
			const option = params.options.find(o => o.kind === kinds[0]) ?? params.options.find(o => o.kind === kinds[1]);
			return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } };
		};
		if (!active || active.cancelled) {
			return Promise.resolve({ outcome: { outcome: 'cancelled' } });
		}
		if (!active.toolCalls.has(toolCall.toolCallId)) {
			this._startToolCall(chat, active, toolCall);
		}
		const known = active.toolCalls.get(toolCall.toolCallId);
		const title = toolCall.title ?? known?.title ?? 'Run a tool';
		const kind = toolCall.kind ?? known?.kind;
		const location = toolCall.locations?.[0]?.path;
		return new Promise(resolve => {
			entry.permissions.set(toolCall.toolCallId, approved => resolve(pick(approved)));
			this._onDidChatProgress.fire({
				kind: 'pending_confirmation',
				chat,
				state: {
					status: ToolCallStatus.PendingConfirmation,
					toolCallId: toolCall.toolCallId,
					toolName: kind ?? 'tool',
					displayName: title,
					invocationMessage: title,
					toolInput: toolCall.rawInput !== undefined ? JSON.stringify(toolCall.rawInput, undefined, 2) : undefined,
					confirmationTitle: title,
				},
				permissionKind: kind === 'edit' || kind === 'delete' || kind === 'move' ? AgentPermissionKind.Write
					: kind === 'execute' ? AgentPermissionKind.Shell
						: kind === 'read' || kind === 'search' ? AgentPermissionKind.Read
							: kind === 'fetch' ? AgentPermissionKind.Url
								: AgentPermissionKind.CustomTool,
				permissionPath: location,
			});
		});
	}

	respondToPermissionRequest(requestId: string, approved: boolean): void {
		for (const entry of this._chats.values()) {
			const answer = entry.permissions.get(requestId);
			if (answer) {
				entry.permissions.delete(requestId);
				answer(approved);
				return;
			}
		}
	}

	respondToUserInputRequest(): void {
		// ACP agents ask through permission requests only.
	}

	//#endregion

	//#region Actions

	private _fire(chat: URI, action: ChatAction): void {
		const signal: IAgentActionSignal = { kind: 'action', resource: chat, action };
		this._onDidChatProgress.fire(signal);
	}

	private _appendMarkdown(chat: URI, active: IActiveAcpTurn, text: string): void {
		active.reasoningPartId = undefined;
		const parts = active.turn.responseParts;
		if (active.markdownPartId) {
			const part = parts.find(p => p.kind === ResponsePartKind.Markdown && p.id === active.markdownPartId);
			if (part?.kind === ResponsePartKind.Markdown) {
				part.content += text;
			}
			this._fire(chat, { type: ActionType.ChatDelta, turnId: active.turn.id, partId: active.markdownPartId, content: text });
		} else {
			const part: ResponsePart = { kind: ResponsePartKind.Markdown, id: generateUuid(), content: text };
			active.markdownPartId = part.id;
			parts.push(part);
			this._fire(chat, { type: ActionType.ChatResponsePart, turnId: active.turn.id, part: { ...part } });
		}
	}

	private _appendReasoning(chat: URI, active: IActiveAcpTurn, text: string): void {
		active.markdownPartId = undefined;
		if (active.reasoningPartId) {
			const part = active.turn.responseParts.find(p => p.kind === ResponsePartKind.Reasoning && p.id === active.reasoningPartId);
			if (part?.kind === ResponsePartKind.Reasoning) {
				part.content += text;
			}
			this._fire(chat, { type: ActionType.ChatReasoning, turnId: active.turn.id, partId: active.reasoningPartId, content: text });
		} else {
			const part: ResponsePart = { kind: ResponsePartKind.Reasoning, id: generateUuid(), content: text };
			active.reasoningPartId = part.id;
			active.turn.responseParts.push(part);
			this._fire(chat, { type: ActionType.ChatResponsePart, turnId: active.turn.id, part: { ...part } });
		}
	}

	private _startToolCall(chat: URI, active: IActiveAcpTurn, toolCall: IAcpToolCall): void {
		if (active.toolCalls.has(toolCall.toolCallId)) {
			return;
		}
		active.markdownPartId = undefined;
		active.reasoningPartId = undefined;
		const title = toolCall.title ?? 'Tool';
		const kind = toolCall.kind ?? 'other';
		active.toolCalls.set(toolCall.toolCallId, { title, kind, done: false });
		const toolInput = toolCall.rawInput !== undefined ? JSON.stringify(toolCall.rawInput, undefined, 2) : undefined;
		this._fire(chat, { type: ActionType.ChatToolCallStart, turnId: active.turn.id, toolCallId: toolCall.toolCallId, toolName: kind, displayName: title });
		this._fire(chat, { type: ActionType.ChatToolCallReady, turnId: active.turn.id, toolCallId: toolCall.toolCallId, invocationMessage: title, toolInput, confirmed: ToolCallConfirmationReason.NotNeeded });
	}

	private _completeToolCall(chat: URI, active: IActiveAcpTurn, toolCall: IAcpToolCall): void {
		const known = active.toolCalls.get(toolCall.toolCallId);
		if (!known || known.done) {
			return;
		}
		known.done = true;
		const success = toolCall.status !== 'failed';
		const text = describeToolContent(toolCall.content);
		const result: ToolCallResult = {
			success,
			pastTenseMessage: toolCall.title ?? known.title,
			content: text ? [{ type: ToolResultContentType.Text, text }] : undefined,
			error: success ? undefined : { message: text || 'The tool failed.' },
		};
		const part: ResponsePart = {
			kind: ResponsePartKind.ToolCall,
			toolCall: {
				status: ToolCallStatus.Completed,
				toolCallId: toolCall.toolCallId,
				toolName: known.kind,
				displayName: known.title,
				invocationMessage: known.title,
				confirmed: ToolCallConfirmationReason.NotNeeded,
				...result,
			},
		};
		active.turn.responseParts.push(part);
		this._fire(chat, { type: ActionType.ChatToolCallComplete, turnId: active.turn.id, toolCallId: toolCall.toolCallId, result });
	}

	private _closeOpenToolCalls(chat: URI, active: IActiveAcpTurn): void {
		for (const [toolCallId, known] of active.toolCalls) {
			if (!known.done) {
				this._completeToolCall(chat, active, { toolCallId, status: active.cancelled ? 'failed' : 'completed' });
			}
		}
	}

	//#endregion

	//#region Persistence

	private _recordFile(chat: URI): string {
		return join(this._stateDir, this.id, `${createHash('sha256').update(chat.toString()).digest('hex').slice(0, 32)}.json`);
	}

	private async _load(chat: URI): Promise<IAcpChatRecord | undefined> {
		try {
			return JSON.parse(await fs.promises.readFile(this._recordFile(chat), 'utf8')) as IAcpChatRecord;
		} catch {
			return undefined;
		}
	}

	/** Saves a chat in the background; writes to one file happen in order. */
	private _save(record: IAcpChatRecord): void {
		const file = this._recordFile(URI.parse(record.chat));
		const data = JSON.stringify(record);
		const write = (this._writes.get(file) ?? Promise.resolve()).then(async () => {
			await fs.promises.mkdir(dirname(file), { recursive: true });
			await fs.promises.writeFile(`${file}.tmp`, data);
			await fs.promises.rename(`${file}.tmp`, file);
		}).catch(error => this._log(`[${this.id}] could not save chat: ${error instanceof Error ? error.message : error}`));
		this._writes.set(file, write);
		void write.then(() => {
			if (this._writes.get(file) === write) {
				this._writes.delete(file);
			}
		});
	}

	//#endregion

	//#region Host seams this agent has nothing to add to

	getProtectedResources(): ProtectedResourceMetadata[] {
		return [];
	}

	async authenticate(): Promise<boolean> {
		return true;
	}

	async resolveChatConfig(_params: IAgentResolveChatConfigParams): Promise<ResolveSessionConfigResult> {
		return { schema: { type: 'object', properties: {} }, values: {} };
	}

	getInheritedChatConfig(): undefined {
		return undefined;
	}

	async chatConfigCompletions(_params: IAgentChatConfigCompletionsParams): Promise<SessionConfigCompletionsResult> {
		return { items: [] };
	}

	async getChatCustomizations(): Promise<readonly Customization[]> {
		return [];
	}

	getOrCreateActiveClient(_chat: URI, _context: URI | IAgentChatContext, client: { readonly clientId: string; readonly displayName?: string }): IActiveClient {
		let tools: readonly ToolDefinition[] = [];
		let customizations: readonly ClientPluginCustomization[] = [];
		return {
			clientId: client.clientId,
			displayName: client.displayName,
			get tools() { return tools; },
			set tools(value: readonly ToolDefinition[]) { tools = value; },
			get customizations() { return customizations; },
			set customizations(value: readonly ClientPluginCustomization[]) { customizations = value; },
		};
	}

	removeActiveClient(): void { }

	onClientToolCallComplete(): void { }

	async shutdown(): Promise<void> {
		for (const entry of this._chats.values()) {
			entry.connection?.dispose();
		}
	}

	dispose(): void {
		void this.shutdown();
		this._disposables.dispose();
		this._onDidChatProgress.dispose();
	}

	//#endregion
}

/** Text for a finished tool call: what it printed, or the files it changed. */
function describeToolContent(content: readonly IAcpToolCallContent[] | undefined): string {
	if (!content) {
		return '';
	}
	const lines: string[] = [];
	for (const item of content) {
		if (item.type === 'content' && item.content?.type === 'text' && item.content.text) {
			lines.push(item.content.text);
		} else if (item.type === 'diff' && item.path) {
			lines.push(item.oldText ? `Edited ${item.path}` : `Created ${item.path}`);
		}
	}
	return lines.join('\n');
}
