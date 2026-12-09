/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';

/** Starts an Agent Client Protocol (ACP) agent: the program and its arguments, run in `cwd`. */
export interface IAcpLaunch {
	readonly command: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly cwd: string | undefined;
}

/** Answers the requests an ACP agent sends to its client (permissions, file reads and writes). */
export interface IAcpClientHandler {
	onNotification(method: string, params: unknown): void;
	onRequest(method: string, params: unknown): Promise<unknown>;
}

interface IPendingRequest {
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: Error) => void;
}

/** A JSON-RPC error answered by the ACP agent. */
export class AcpError extends Error {
	constructor(message: string, readonly code: number, readonly data?: unknown) {
		super(message);
	}
}

/**
 * One ACP agent process, spoken to with newline-delimited JSON-RPC 2.0 on its standard input and
 * output. Its standard error is passed to `log`.
 */
export class AcpConnection extends Disposable {

	private readonly _process: ChildProcessWithoutNullStreams;
	private readonly _pending = new Map<number, IPendingRequest>();
	private _nextId = 1;
	private _buffer = '';
	private _exited = false;

	private readonly _onDidExit = this._register(new Emitter<string>());
	/** Fires once, with a reason, when the process ends. */
	readonly onDidExit = this._onDidExit.event;

	constructor(launch: IAcpLaunch, private readonly _handler: IAcpClientHandler, private readonly _log: (message: string) => void) {
		super();
		this._process = spawn(launch.command, [...launch.args], {
			cwd: launch.cwd,
			env: { ...process.env, ...launch.env },
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		this._process.stdout.setEncoding('utf8');
		this._process.stdout.on('data', (chunk: string) => this._onData(chunk));
		this._process.stderr.setEncoding('utf8');
		this._process.stderr.on('data', (chunk: string) => this._log(chunk.trimEnd()));
		this._process.on('error', error => this._end(`could not start ${launch.command}: ${error.message}`));
		this._process.on('exit', (code, signal) => this._end(`${launch.command} exited (${signal ?? code})`));
	}

	get exited(): boolean {
		return this._exited;
	}

	request<T>(method: string, params: unknown): Promise<T> {
		if (this._exited) {
			return Promise.reject(new Error('The agent is not running.'));
		}
		const id = this._nextId++;
		return new Promise<T>((resolve, reject) => {
			this._pending.set(id, { resolve: value => resolve(value as T), reject });
			this._send({ jsonrpc: '2.0', id, method, params });
		});
	}

	notify(method: string, params: unknown): void {
		if (!this._exited) {
			this._send({ jsonrpc: '2.0', method, params });
		}
	}

	private _send(message: object): void {
		this._process.stdin.write(JSON.stringify(message) + '\n');
	}

	private _onData(chunk: string): void {
		this._buffer += chunk;
		let newline: number;
		while ((newline = this._buffer.indexOf('\n')) >= 0) {
			const line = this._buffer.slice(0, newline).trim();
			this._buffer = this._buffer.slice(newline + 1);
			if (line) {
				this._onLine(line);
			}
		}
	}

	private _onLine(line: string): void {
		let message: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
		try {
			message = JSON.parse(line);
		} catch {
			this._log(`ignored a line that is not JSON: ${line.slice(0, 200)}`);
			return;
		}
		if (message.method !== undefined && message.id !== undefined) {
			const id = message.id;
			this._handler.onRequest(message.method, message.params).then(
				result => this._send({ jsonrpc: '2.0', id, result: result ?? null }),
				(error: unknown) => {
					const code = error instanceof AcpError ? error.code : -32603;
					this._send({ jsonrpc: '2.0', id, error: { code, message: error instanceof Error ? error.message : String(error) } });
				},
			);
		} else if (message.method !== undefined) {
			this._handler.onNotification(message.method, message.params);
		} else if (typeof message.id === 'number') {
			const pending = this._pending.get(message.id);
			if (pending) {
				this._pending.delete(message.id);
				if (message.error) {
					pending.reject(new AcpError(message.error.message, message.error.code, message.error.data));
				} else {
					pending.resolve(message.result);
				}
			}
		}
	}

	private _end(reason: string): void {
		if (this._exited) {
			return;
		}
		this._exited = true;
		for (const pending of this._pending.values()) {
			pending.reject(new Error(reason));
		}
		this._pending.clear();
		this._onDidExit.fire(reason);
	}

	override dispose(): void {
		if (!this._exited) {
			this._process.kill();
		}
		super.dispose();
	}
}
