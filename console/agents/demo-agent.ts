/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * Demo agent: a scripted agent that speaks the Agent Client Protocol on stdin/stdout, so the
 * console can be tried without an API key. For every prompt it thinks, asks permission to create
 * `hello.html` in the project folder, writes it through the client, asks permission to list the
 * folder, and reports what it did.
 * It answers "stop" by cancelling.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';

type Json = Record<string, unknown>;

let nextId = 1;
const pending = new Map<number, (result: unknown) => void>();
const sessions = new Map<string, { cwd: string; cancelled: boolean }>();

function send(message: Json): void {
	process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

function request(method: string, params: Json): Promise<any> {
	const id = nextId++;
	send({ id, method, params });
	return new Promise(resolve => pending.set(id, resolve));
}

function update(sessionId: string, value: Json): void {
	send({ method: 'session/update', params: { sessionId, update: value } });
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function streamText(sessionId: string, kind: 'agent_message_chunk' | 'agent_thought_chunk', text: string): Promise<void> {
	for (const word of text.split(/(?<= )/)) {
		update(sessionId, { sessionUpdate: kind, content: { type: 'text', text: word } });
		await pause(15);
	}
}

async function prompt(sessionId: string, text: string): Promise<{ stopReason: string }> {
	const session = sessions.get(sessionId);
	if (!session) {
		throw new Error(`Unknown session ${sessionId}`);
	}
	session.cancelled = false;
	await streamText(sessionId, 'agent_thought_chunk', 'Planning a small page for this request. ');
	update(sessionId, { sessionUpdate: 'plan', entries: [{ content: 'Create hello.html', status: 'in_progress', priority: 'high' }, { content: 'Explain the result', status: 'pending', priority: 'medium' }] });

	const file = path.join(session.cwd, 'hello.html');
	const toolCallId = `write-${Date.now()}`;
	update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: 'Create hello.html', kind: 'edit', status: 'pending', locations: [{ path: file }], rawInput: { path: file } });
	const permission = await request('session/request_permission', {
		sessionId,
		toolCall: { toolCallId, title: 'Create hello.html', kind: 'edit', locations: [{ path: file }] },
		options: [
			{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
			{ optionId: 'reject', name: 'Reject', kind: 'reject_once' },
		],
	});
	if (session.cancelled || permission?.outcome?.outcome === 'cancelled') {
		return { stopReason: 'cancelled' };
	}
	if (permission?.outcome?.optionId !== 'allow') {
		update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'Not allowed.' } }] });
		await streamText(sessionId, 'agent_message_chunk', 'Understood, I did not create the file.');
		return { stopReason: 'end_turn' };
	}
	const title = text.replace(/[<>&]/g, '').slice(0, 80) || 'Hello';
	const html = [
		'<!doctype html>',
		'<html lang="en">',
		`<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>`,
		'<style>body{margin:0;font:18px/1.6 system-ui,sans-serif;color:#1f2328;background:#faf9f6}main{max-width:40rem;margin:12vh auto;padding:0 1.5rem}h1{font-size:2.4rem;line-height:1.15;margin:0 0 .75rem}p{color:#57606a}</style>',
		'</head>',
		'<body>',
		`<main><h1>${title}</h1><p>A first page, made by the demo agent. Connect a real agent to build the rest.</p></main>`,
		'</body>',
		'</html>',
		'',
	].join('\n');
	await request('fs/write_text_file', { sessionId, path: file, content: html });
	update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'diff', path: file, oldText: null, newText: html }] });
	const listId = `list-${Date.now()}`;
	update(sessionId, { sessionUpdate: 'tool_call', toolCallId: listId, title: 'Run `ls` in the project folder', kind: 'execute', status: 'pending', rawInput: { command: 'ls' } });
	const listing = await request('session/request_permission', {
		sessionId,
		toolCall: { toolCallId: listId, title: 'Run `ls` in the project folder', kind: 'execute', rawInput: { command: 'ls' } },
		options: [
			{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
			{ optionId: 'reject', name: 'Reject', kind: 'reject_once' },
		],
	});
	if (session.cancelled || listing?.outcome?.outcome === 'cancelled') {
		return { stopReason: 'cancelled' };
	}
	const allowed = listing?.outcome?.optionId === 'allow';
	const files = allowed ? fs.readdirSync(session.cwd).sort().join('\n') : 'Not allowed.';
	update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: listId, status: allowed ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: files } }] });
	update(sessionId, { sessionUpdate: 'plan', entries: [{ content: 'Create hello.html', status: 'completed', priority: 'high' }, { content: 'Explain the result', status: 'completed', priority: 'medium' }] });
	await streamText(sessionId, 'agent_message_chunk', `I created **hello.html** with a heading for "${title}". This is the demo agent: connect a real agent on the Agents page to build for real.`);
	return { stopReason: session.cancelled ? 'cancelled' : 'end_turn' };
}

async function handle(message: { id?: number; method?: string; params?: any; result?: unknown }): Promise<void> {
	if (message.method === undefined) {
		if (typeof message.id === 'number') {
			pending.get(message.id)?.(message.result);
			pending.delete(message.id);
		}
		return;
	}
	const reply = (result: unknown): void => {
		if (message.id !== undefined) {
			send({ id: message.id, result });
		}
	};
	try {
		switch (message.method) {
			case 'initialize':
				return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] });
			case 'session/new': {
				const sessionId = `demo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
				sessions.set(sessionId, { cwd: message.params.cwd, cancelled: false });
				return reply({ sessionId });
			}
			case 'session/load':
				sessions.set(message.params.sessionId, { cwd: message.params.cwd, cancelled: false });
				return reply(null);
			case 'session/prompt':
				return reply(await prompt(message.params.sessionId, (message.params.prompt ?? []).map((p: { text?: string }) => p.text ?? '').join(' ')));
			case 'session/cancel': {
				const session = sessions.get(message.params.sessionId);
				if (session) {
					session.cancelled = true;
				}
				return;
			}
			default:
				if (message.id !== undefined) {
					send({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
				}
		}
	} catch (error) {
		if (message.id !== undefined) {
			send({ id: message.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
		}
	}
}

readline.createInterface({ input: process.stdin }).on('line', (line: string) => {
	if (line.trim()) {
		void handle(JSON.parse(line));
	}
});
