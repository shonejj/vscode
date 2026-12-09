/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * A browser client for the Agent Host Protocol (JSON-RPC 2.0 over a WebSocket), as served by a
 * project box at `/p/<id>/ahp`. Chat state is kept with the protocol's own reducers, so the page
 * shows exactly what the engine's other clients would.
 */

import { chatReducer } from '../../../src/vs/platform/agentHost/common/state/protocol/channels-chat/reducer.js';
import type { ChatState } from '../../../src/vs/platform/agentHost/common/state/protocol/channels-chat/state.js';
import type { ChatAction } from '../../../src/vs/platform/agentHost/common/state/protocol/action-origin.generated.js';
import type { SessionSummary } from '../../../src/vs/platform/agentHost/common/state/protocol/channels-session/state.js';

export type { ChatState, SessionSummary };
export type { Turn, ActiveTurn, ResponsePart, ToolCallState, ConfirmationOption } from '../../../src/vs/platform/agentHost/common/state/protocol/channels-chat/state.js';

const PROTOCOL_VERSION = '1.2.0';
const ROOT = 'ahp-root://';

interface IEnvelope {
	channel: string;
	action: { type: string; [key: string]: unknown };
	rejectionReason?: string;
}

interface IRootAgent {
	provider: string;
	displayName?: string;
}

export class AhpClient {
	private readonly socket: WebSocket;
	private nextId = 1;
	private clientSeq = 1;
	private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	private readonly listeners = new Set<(envelope: IEnvelope) => void>();
	private readonly closeListeners = new Set<() => void>();
	readonly opened: Promise<void>;
	closed = false;
	provider = '';

	constructor(url: string) {
		this.socket = new WebSocket(url);
		this.opened = new Promise((resolve, reject) => {
			this.socket.addEventListener('open', () => resolve(), { once: true });
			this.socket.addEventListener('error', () => reject(new Error('Could not reach the project.')), { once: true });
		});
		this.socket.addEventListener('message', event => this.receive(String(event.data)));
		this.socket.addEventListener('close', () => {
			this.closed = true;
			for (const { reject } of this.pending.values()) {
				reject(new Error('The connection to the project closed.'));
			}
			this.pending.clear();
			for (const listener of this.closeListeners) {
				listener();
			}
		});
	}

	static async connect(projectId: string): Promise<AhpClient> {
		const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
		const client = new AhpClient(`${scheme}://${location.host}/p/${projectId}/ahp`);
		await client.opened;
		await client.request('initialize', { channel: ROOT, protocolVersions: [PROTOCOL_VERSION], clientId: `console-${Math.random().toString(36).slice(2)}` });
		const root = await client.request<{ snapshot: { state: { agents: IRootAgent[] } } }>('subscribe', { channel: ROOT });
		client.provider = root.snapshot.state.agents[0]?.provider ?? '';
		return client;
	}

	request<T = unknown>(method: string, params: unknown): Promise<T> {
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			if (this.closed) {
				reject(new Error('The connection to the project closed.'));
				return;
			}
			this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
			this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
		});
	}

	dispatch(channel: string, action: ChatAction): void {
		if (!this.closed) {
			this.socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'dispatchAction', params: { channel, clientSeq: this.clientSeq++, action } }));
		}
	}

	onAction(listener: (envelope: IEnvelope) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	onClose(listener: () => void): () => void {
		this.closeListeners.add(listener);
		return () => this.closeListeners.delete(listener);
	}

	close(): void {
		this.socket.close();
	}

	async listSessions(): Promise<SessionSummary[]> {
		const result = await this.request<{ items: SessionSummary[] }>('listSessions', { channel: ROOT });
		return [...result.items].sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
	}

	async createSession(workspace: string): Promise<string> {
		const session = `${this.provider}:/${crypto.randomUUID()}`;
		await this.request('createSession', { channel: session, provider: this.provider, workingDirectories: [fileUri(workspace)], config: {} });
		return session;
	}

	/** Opens a conversation: subscribes to the session and its chat, and keeps the chat state current. */
	async openChat(session: string, onChange: (state: ChatState) => void): Promise<ChatHandle> {
		const sessionSnapshot = await this.request<{ snapshot: { state: { defaultChat: string } } }>('subscribe', { channel: session });
		const chat = sessionSnapshot.snapshot.state.defaultChat;
		const chatSnapshot = await this.request<{ snapshot: { state: ChatState } }>('subscribe', { channel: chat });
		return new ChatHandle(this, session, chat, chatSnapshot.snapshot.state, onChange);
	}

	async listFolder(uri: string): Promise<{ name: string; type: 'file' | 'directory' }[]> {
		const result = await this.request<{ entries: { name: string; type: 'file' | 'directory' }[] }>('resourceList', { channel: ROOT, uri });
		return result.entries;
	}

	async readFile(uri: string): Promise<{ text: string; binary: boolean; size?: number }> {
		const result = await this.request<{ data: string; encoding: string; size?: number }>('resourceRead', { channel: ROOT, uri });
		if (result.encoding === 'base64') {
			const bytes = Uint8Array.from(atob(result.data), c => c.charCodeAt(0));
			const binary = bytes.subarray(0, 8000).includes(0);
			return { text: binary ? '' : new TextDecoder().decode(bytes), binary, size: result.size ?? bytes.length };
		}
		return { text: result.data, binary: false, size: result.size };
	}

	private receive(data: string): void {
		let message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };
		try {
			message = JSON.parse(data);
		} catch {
			return;
		}
		if (typeof message.id === 'number' && this.pending.has(message.id)) {
			const entry = this.pending.get(message.id)!;
			this.pending.delete(message.id);
			if (message.error) {
				entry.reject(new Error(message.error.message ?? 'The request failed.'));
			} else {
				entry.resolve(message.result);
			}
			return;
		}
		if (message.method === 'action') {
			const envelope = message.params as IEnvelope;
			if (!envelope.rejectionReason) {
				for (const listener of this.listeners) {
					listener(envelope);
				}
			}
		}
	}
}

export class ChatHandle {
	private readonly client: AhpClient;
	readonly session: string;
	readonly chat: string;
	state: ChatState;
	private readonly onChange: (state: ChatState) => void;
	private readonly unlisten: () => void;

	constructor(client: AhpClient, session: string, chat: string, state: ChatState, onChange: (state: ChatState) => void) {
		this.client = client;
		this.session = session;
		this.chat = chat;
		this.state = state;
		this.onChange = onChange;
		this.unlisten = client.onAction(envelope => {
			if (envelope.channel === this.chat) {
				this.state = chatReducer(this.state, envelope.action as ChatAction);
				this.onChange(this.state);
			}
		});
	}

	get busy(): boolean {
		return !!this.state.activeTurn;
	}

	send(text: string): void {
		this.client.dispatch(this.chat, {
			type: 'chat/turnStarted',
			turnId: crypto.randomUUID(),
			startedAt: new Date().toISOString(),
			message: { text, origin: { kind: 'user' } },
		} as unknown as ChatAction);
	}

	stop(): void {
		const turn = this.state.activeTurn;
		if (turn) {
			this.client.dispatch(this.chat, { type: 'chat/turnCancelled', turnId: turn.id, duration: Date.now() - Date.parse(turn.startedAt) } as unknown as ChatAction);
		}
	}

	confirm(turnId: string, toolCallId: string, approved: boolean, optionId?: string): void {
		this.client.dispatch(this.chat, (approved
			? { type: 'chat/toolCallConfirmed', turnId, toolCallId, approved: true, confirmed: 'user-action', selectedOptionId: optionId }
			: { type: 'chat/toolCallConfirmed', turnId, toolCallId, approved: false, reason: 'denied', selectedOptionId: optionId }) as unknown as ChatAction);
	}

	dispose(): void {
		this.unlisten();
		if (!this.client.closed) {
			this.client.request('unsubscribe', { channel: this.chat }).catch(() => undefined);
			this.client.request('unsubscribe', { channel: this.session }).catch(() => undefined);
		}
	}
}

export function fileUri(path: string): string {
	return 'file://' + path.split('/').map(encodeURIComponent).join('/');
}
