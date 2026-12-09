/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** The conversation view: turns, streaming replies, tool calls and permission prompts. */

import type { ActiveTurn, ChatHandle, ChatState, ResponsePart, ToolCallState, Turn } from './ahp.ts';
import { h, icon } from './dom.ts';
import { renderMarkdown } from './markdown.ts';

type StringOrMarkdown = string | { markdown: string };

function plain(value: StringOrMarkdown | undefined): string {
	return value === undefined ? '' : typeof value === 'string' ? value : value.markdown;
}

function markdown(content: string, className = 'md'): HTMLElement {
	const el = h('div', { className });
	el.innerHTML = renderMarkdown(content);
	return el;
}

function toolResultText(tool: ToolCallState): string {
	const content = (tool as { content?: { type: string; text?: string }[] }).content;
	return (content ?? []).filter(c => c.type === 'text' && c.text).map(c => c.text).join('\n');
}

function toolRow(tool: ToolCallState, turnId: string, live: boolean, handle: ChatHandle): HTMLElement {
	const status = tool.status;
	const pending = status === 'pending-confirmation' && live;
	const failed = status === 'cancelled' || (status === 'completed' && (tool as { success?: boolean }).success === false);
	const running = live && (status === 'running' || status === 'streaming');
	const label = status === 'completed' ? plain((tool as { pastTenseMessage?: StringOrMarkdown }).pastTenseMessage) || plain(tool.invocationMessage) : plain(tool.invocationMessage) || tool.displayName;
	const stateIcon = pending ? icon('shield', 14) : failed ? icon('x', 14) : running ? h('span', { className: 'spinner', 'aria-hidden': 'true' }) : icon('check', 14);
	const result = toolResultText(tool);

	if (pending) {
		const pendingTool = tool as { confirmationTitle?: StringOrMarkdown; options?: { id: string; label: string; kind: string }[] };
		const options = pendingTool.options?.length ? pendingTool.options : [{ id: '', label: 'Allow', kind: 'approve' }, { id: '', label: 'Deny', kind: 'deny' }];
		return h('div', { className: 'tool pending', role: 'group', 'aria-label': 'Permission needed' },
			h('div', { className: 'tool-head' }, h('span', { className: 'tool-state' }, stateIcon), h('span', { className: 'tool-label' }, markdown(plain(pendingTool.confirmationTitle) || label, 'md inline'))),
			h('p', { className: 'tool-ask' }, 'The agent wants to do this. Allow it?'),
			h('div', { className: 'tool-actions' }, options.map(option => {
				const approve = option.kind !== 'deny' && option.kind !== 'reject';
				return h('button', {
					className: approve ? 'btn primary small' : 'btn small',
					onclick: (event: Event) => {
						(event.currentTarget as HTMLButtonElement).closest('.tool-actions')?.querySelectorAll('button').forEach(b => b.disabled = true);
						handle.confirm(turnId, tool.toolCallId, approve, option.id || undefined);
					},
				}, option.label);
			})));
	}
	const row = h('details', { className: `tool${failed ? ' failed' : ''}${running ? ' running' : ''}` },
		h('summary', { className: 'tool-head' }, h('span', { className: 'tool-state' }, stateIcon), h('span', { className: 'tool-label' }, markdown(label, 'md inline')), result ? icon('chevron', 14) : null),
		result ? h('pre', { className: 'tool-output' }, result) : null);
	if (!result) {
		row.addEventListener('click', e => e.preventDefault());
	}
	return row;
}

const PLAN = /^\*\*Plan\*\*\n/;

function partsView(parts: readonly ResponsePart[], turnId: string, live: boolean, handle: ChatHandle): HTMLElement {
	const body = h('div', { className: 'reply' });
	// Agents restate their plan as it progresses: show only the latest one, where the first one was.
	const plans = parts.filter(p => p.kind === 'markdown' && PLAN.test(p.content));
	const latestPlan = plans[plans.length - 1];
	for (const part of parts) {
		switch (part.kind) {
			case 'markdown':
				if (latestPlan && PLAN.test(part.content)) {
					if (part === plans[0]) {
						body.appendChild(markdown(latestPlan.kind === 'markdown' ? latestPlan.content : '', 'md plan'));
					}
					break;
				}
				body.appendChild(markdown(part.content));
				break;
			case 'reasoning':
				if (part.content.trim()) {
					body.appendChild(h('details', { className: 'thinking' }, h('summary', null, live && part === parts[parts.length - 1] ? 'Thinking…' : 'Thought it through'), h('div', { className: 'thinking-body' }, part.content)));
				}
				break;
			case 'toolCall':
				body.appendChild(toolRow(part.toolCall, turnId, live, handle));
				break;
			case 'error':
				body.appendChild(h('div', { className: 'notice error' }, (part as { message?: string }).message ?? 'Something went wrong.'));
				break;
			case 'systemNotification':
				body.appendChild(h('div', { className: 'notice' }, plain((part as { content?: StringOrMarkdown }).content)));
				break;
		}
	}
	return body;
}

function userMessage(text: string): HTMLElement {
	return h('div', { className: 'msg user' }, h('div', { className: 'bubble' }, text));
}

function turnView(turn: Turn, handle: ChatHandle): HTMLElement {
	const stateNote = turn.state === 'cancelled' ? h('div', { className: 'turn-note' }, 'Stopped') : turn.state === 'error' ? null : null;
	return h('div', { className: 'turn' },
		userMessage(turn.message.text),
		h('div', { className: 'msg agent' }, partsView(turn.responseParts, turn.id, false, handle), stateNote));
}

function activeTurnView(turn: ActiveTurn, handle: ChatHandle): HTMLElement {
	const parts = turn.responseParts;
	const waiting = !parts.length || parts.every(p => p.kind === 'toolCall' && p.toolCall.status !== 'pending-confirmation' && p.toolCall.status !== 'running');
	return h('div', { className: 'turn live' },
		userMessage(turn.message.text),
		h('div', { className: 'msg agent' }, partsView(parts, turn.id, true, handle), waiting ? h('div', { className: 'typing', 'aria-label': 'Working' }, h('span'), h('span'), h('span')) : null));
}

export interface IChatView {
	readonly element: HTMLElement;
	update(state: ChatState): void;
}

/** Renders a chat; finished turns are rendered once and kept, the live turn is redrawn per frame. */
export function createChatView(handle: ChatHandle, emptyHint: HTMLElement): IChatView {
	const element = h('div', { className: 'messages', role: 'log', 'aria-live': 'polite' });
	const cache = new WeakMap<Turn, HTMLElement>();
	let frame = 0;
	let first = true;
	let latest: ChatState | undefined;

	const render = () => {
		frame = 0;
		const state = latest!;
		const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
		const nodes: HTMLElement[] = [];
		for (const turn of state.turns) {
			let node = cache.get(turn);
			if (!node) {
				node = turnView(turn, handle);
				cache.set(turn, node);
			}
			nodes.push(node);
		}
		if (state.activeTurn) {
			nodes.push(activeTurnView(state.activeTurn, handle));
		}
		if (!nodes.length) {
			nodes.push(emptyHint);
		}
		element.replaceChildren(...nodes);
		if (nearBottom || first) {
			element.scrollTop = element.scrollHeight;
		}
		first = false;
	};

	return {
		element,
		update(state: ChatState) {
			latest = state;
			if (!frame) {
				frame = requestAnimationFrame(render);
			}
		},
	};
}
