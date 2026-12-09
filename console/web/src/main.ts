/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Agent Console: the page. A rail of projects, and for each project a conversation with its agent,
 * its files and what changed. Settings pages hold keys, agents and where projects run.
 */

import { AhpClient, ChatHandle, fileUri, type ChatState, type SessionSummary } from './ahp.ts';
import { api, ApiError, type IAgent, type IConsoleState, type IProject, type IRuntime } from './api.ts';
import { createChatView } from './chat.ts';
import { clear, h, icon, relativeTime, toast } from './dom.ts';

const app = document.getElementById('app')!;
let state: IConsoleState | undefined;
let disposeView: (() => void) | undefined;
const stateListeners = new Set<() => void>();

//#region State and routing

async function refresh(): Promise<void> {
	try {
		state = await api<IConsoleState>('GET', '/api/state');
	} catch (error) {
		if (error instanceof ApiError && error.status === 401) {
			state = undefined;
			showLogin();
			return;
		}
		throw error;
	}
	document.title = state.product.name;
	renderRail();
	for (const listener of stateListeners) {
		listener();
	}
}

function navigate(path: string, replace = false): void {
	if (replace) {
		history.replaceState(null, '', path);
	} else if (path !== location.pathname + location.search) {
		history.pushState(null, '', path);
	}
	route();
}

function link(path: string, attrs: Record<string, string> = {}, ...children: (Node | string | null)[]): HTMLAnchorElement {
	return h('a', {
		...attrs, href: path, onclick: (event: Event) => {
			const mouse = event as MouseEvent;
			if (!mouse.metaKey && !mouse.ctrlKey && !mouse.shiftKey && mouse.button === 0) {
				event.preventDefault();
				navigate(path);
			}
		},
	}, ...children);
}

function route(): void {
	disposeView?.();
	disposeView = undefined;
	stateListeners.clear();
	if (!state) {
		return;
	}
	renderRail();
	const main = document.querySelector('.main')!;
	clear(main);
	const path = location.pathname;
	const projectMatch = /^\/projects\/([a-z0-9]+)$/.exec(path);
	if (projectMatch) {
		const project = state.projects.find(p => p.id === projectMatch[1]);
		if (project) {
			disposeView = projectPage(main, project);
			return;
		}
	}
	if (path === '/agents') {
		agentsPage(main);
	} else if (path === '/runtimes') {
		runtimesPage(main);
	} else if (path === '/settings') {
		settingsPage(main);
	} else {
		homePage(main);
	}
}

window.addEventListener('popstate', route);

//#endregion

//#region Shell

function brandMark(): HTMLElement {
	const product = state!.product;
	if (product.logoUrl) {
		return h('img', { className: 'brand-logo', src: product.logoUrl, alt: '' });
	}
	return h('span', { className: 'brand-mark', 'aria-hidden': 'true' }, product.name.trim().charAt(0).toUpperCase() || 'A');
}

function stateLabel(project: IProject): string {
	switch (project.state) {
		case 'running': return 'Running';
		case 'starting': return 'Starting';
		case 'failed': return 'Needs attention';
		default: return 'Asleep';
	}
}

function renderRail(): void {
	if (!state) {
		return;
	}
	let shell = document.querySelector('.shell');
	if (!shell) {
		clear(app);
		shell = h('div', { className: 'shell' }, h('nav', { className: 'rail', 'aria-label': 'Projects' }), h('main', { className: 'main' }));
		app.appendChild(shell);
	}
	const rail = shell.querySelector('.rail')!;
	const path = location.pathname;
	const projects = state.projects;
	rail.replaceChildren(
		link('/', { className: 'brand' }, brandMark(), h('span', { className: 'brand-name' }, state.product.name)),
		link('/', { className: `btn primary block new-project${path === '/' ? ' current' : ''}` }, icon('plus'), 'New project'),
		h('div', { className: 'rail-label' }, 'Projects'),
		h('ul', { className: 'rail-projects' },
			projects.length ? projects.map(p => h('li', null, link(`/projects/${p.id}`, { className: path === `/projects/${p.id}` ? 'current' : '', title: `${p.name} · ${stateLabel(p)}` },
				h('span', { className: `dot ${p.state}`, 'aria-label': stateLabel(p) }), h('span', { className: 'truncate' }, p.name))))
				: h('li', { className: 'rail-empty' }, 'Your projects will show up here.')),
		h('div', { className: 'rail-foot' },
			link('/agents', { className: path === '/agents' ? 'current' : '' }, icon('key'), 'Agents & keys'),
			link('/runtimes', { className: path === '/runtimes' ? 'current' : '' }, icon('server'), 'Where projects run'),
			link('/settings', { className: path === '/settings' ? 'current' : '' }, icon('settings'), 'Settings')),
	);
}

function pageHeader(title: string, subtitle?: string, ...actions: (Node | null)[]): HTMLElement {
	return h('header', { className: 'page-head' },
		h('div', null, h('h1', null, title), subtitle ? h('p', { className: 'muted' }, subtitle) : null),
		h('div', { className: 'page-actions' }, ...actions));
}

function showLogin(): void {
	clear(app);
	const error = h('p', { className: 'form-error', role: 'alert' });
	const input = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true, 'aria-label': 'Password' });
	const form = h('form', {
		className: 'login card', onsubmit: async (event: Event) => {
			event.preventDefault();
			error.textContent = '';
			try {
				await api('POST', '/api/login', { password: input.value });
				await refresh();
				route();
			} catch (e) {
				error.textContent = e instanceof Error ? e.message : String(e);
			}
		},
	},
		h('h1', null, 'Sign in'),
		h('p', { className: 'muted' }, 'This console is protected with a password.'),
		h('label', { className: 'field' }, h('span', null, 'Password'), input),
		error,
		h('button', { className: 'btn primary block', type: 'submit' }, 'Sign in'));
	app.appendChild(h('div', { className: 'login-wrap' }, form));
	input.focus();
}

function confirmDialog(title: string, body: string, action: string): Promise<boolean> {
	return new Promise(resolve => {
		const dialog = h('dialog', { className: 'dialog' },
			h('h2', null, title), h('p', { className: 'muted' }, body),
			h('form', { method: 'dialog', className: 'dialog-actions' },
				h('button', { className: 'btn', value: 'cancel' }, 'Cancel'),
				h('button', { className: 'btn danger', value: 'ok' }, action)));
		document.body.appendChild(dialog);
		dialog.addEventListener('close', () => {
			resolve(dialog.returnValue === 'ok');
			dialog.remove();
		});
		dialog.showModal();
	});
}

async function run<T>(button: HTMLButtonElement | null, task: () => Promise<T>): Promise<T | undefined> {
	button?.setAttribute('aria-busy', 'true');
	if (button) {
		button.disabled = true;
	}
	try {
		return await task();
	} catch (error) {
		toast(error instanceof Error ? error.message : String(error), 'error');
		return undefined;
	} finally {
		button?.removeAttribute('aria-busy');
		if (button) {
			button.disabled = false;
		}
	}
}

//#endregion

//#region Agents: readiness

function agentStatus(agent: IAgent, runtime?: IRuntime): { ready: boolean; text: string } {
	if (!agent.keysReady) {
		const labels = agent.keys.map(env => state!.keys.find(k => k.env === env)?.label ?? env);
		return { ready: false, text: agent.anyKey ? `Needs a key: ${labels.join(', ')} (any one)` : `Needs ${labels.join(' and ')}` };
	}
	if (runtime?.kind === 'local' && !agent.installedLocally) {
		return { ready: false, text: 'Not installed on this machine' };
	}
	return { ready: true, text: 'Ready' };
}

function keyForm(envs: string[], onSaved: () => void): HTMLElement {
	const wrap = h('div', { className: 'key-forms' });
	for (const env of envs) {
		const key = state!.keys.find(k => k.env === env);
		if (!key || key.saved) {
			continue;
		}
		const input = h('input', { type: 'password', placeholder: key.placeholder, autocomplete: 'off', spellcheck: 'false', 'aria-label': key.label });
		const button = h('button', { className: 'btn small', type: 'submit' }, 'Save key');
		wrap.appendChild(h('form', {
			className: 'inline-form', onsubmit: (event: Event) => {
				event.preventDefault();
				void run(button, async () => {
					await api('PUT', `/api/keys/${env}`, { value: input.value });
					toast(`${key.label} saved`);
					await refresh();
					onSaved();
				});
			},
		}, h('label', { className: 'field grow' }, h('span', null, key.label), input), button));
	}
	return wrap;
}

//#endregion

//#region Home: start a project

function homePage(main: Element): void {
	const s = state!;
	const runtimes = s.runtimes;
	let agentId = s.agents.some(a => a.id === s.settings.defaultAgent) ? s.settings.defaultAgent : s.agents[0]?.id;
	let runtimeId = runtimes.find(r => r.id === s.settings.defaultRuntime && r.available)?.id ?? runtimes.find(r => r.available)?.id ?? 'local';

	const brief = h('textarea', { className: 'brief', rows: 4, placeholder: 'For example: a booking page for a dental clinic, with a form that emails the front desk.', 'aria-label': 'What should it build?' });
	const name = h('input', { type: 'text', placeholder: 'Named from your request', maxlength: 80, 'aria-label': 'Project name' });
	const agentList = h('div', { className: 'agent-grid', role: 'radiogroup', 'aria-label': 'Agent' });
	const agentNote = h('div', { className: 'agent-note' });
	const runtimeSelect = h('select', { 'aria-label': 'Runs on' }, runtimes.map(r => h('option', { value: r.id, disabled: !r.available, selected: r.id === runtimeId }, r.available ? r.label : `${r.label} (unavailable)`)));
	const create = h('button', { className: 'btn primary large', type: 'submit' }, icon('spark'), 'Create project');

	const renderAgents = () => {
		const live = state!;
		const runtime = live.runtimes.find(r => r.id === runtimeId);
		agentList.replaceChildren(...live.agents.map(agent => {
			const status = agentStatus(agent, runtime);
			return h('button', {
				type: 'button', role: 'radio', 'aria-checked': String(agent.id === agentId),
				className: `agent-card${agent.id === agentId ? ' selected' : ''}`,
				onclick: () => {
					agentId = agent.id;
					renderAgents();
				},
			},
				h('span', { className: 'agent-name' }, agent.name),
				h('span', { className: 'agent-vendor' }, agent.vendor),
				h('span', { className: `agent-status ${status.ready ? 'ok' : 'warn'}` }, status.text));
		}));
		const agent = live.agents.find(a => a.id === agentId);
		agentNote.replaceChildren();
		if (agent) {
			const status = agentStatus(agent, runtime);
			agentNote.appendChild(h('p', { className: 'muted small' }, agent.description));
			if (!agent.keysReady) {
				agentNote.appendChild(keyForm(agent.anyKey ? agent.keys.slice(0, 1) : agent.keys, renderAgents));
			} else if (!status.ready && agent.install) {
				agentNote.appendChild(h('p', { className: 'muted small' }, 'Install it on this machine first: ', h('code', null, agent.install)));
			}
		}
	};
	runtimeSelect.addEventListener('change', () => {
		runtimeId = runtimeSelect.value;
		renderAgents();
	});
	renderAgents();

	const form = h('form', {
		className: 'start card', onsubmit: (event: Event) => {
			event.preventDefault();
			const request = brief.value.trim();
			const projectName = name.value.trim() || nameFromBrief(request);
			if (!projectName) {
				brief.focus();
				toast('Say what to build, or give the project a name.', 'error');
				return;
			}
			void run(create, async () => {
				const project = await api<IProject>('POST', '/api/projects', { name: projectName, agent: agentId, runtime: runtimeId });
				if (request) {
					sessionStorage.setItem(`brief:${project.id}`, request);
				}
				await refresh();
				navigate(`/projects/${project.id}`);
			});
		},
	},
		h('label', { className: 'field' }, h('span', { className: 'field-title' }, 'What should it build?'), brief),
		h('div', { className: 'row two' },
			h('label', { className: 'field' }, h('span', null, 'Project name'), name),
			h('label', { className: 'field' }, h('span', null, 'Runs on'), runtimeSelect)),
		h('fieldset', { className: 'field' }, h('legend', null, 'Agent'), agentList, agentNote),
		h('div', { className: 'form-foot' }, h('p', { className: 'muted small' }, 'Each project gets its own folder and its own agent.'), create));

	brief.addEventListener('keydown', event => {
		if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
			form.requestSubmit();
		}
	});

	const recent = s.projects.slice(0, 6);
	main.append(
		h('section', { className: 'page narrow' },
			h('header', { className: 'hero' }, h('h1', null, 'Start a project'), h('p', { className: 'muted' }, 'Describe what you need. An agent builds it in a folder of its own, and you can follow along, step in, or open the code.')),
			form,
			recent.length ? h('div', { className: 'recent' },
				h('h2', null, 'Recent projects'),
				h('div', { className: 'project-grid' }, recent.map(p => link(`/projects/${p.id}`, { className: 'project-card' },
					h('span', { className: 'project-card-name' }, h('span', { className: `dot ${p.state}` }), p.name),
					h('span', { className: 'muted small' }, `${agentName(p.agent)} · opened ${relativeTime(p.openedAt)}`))))) : null));
	brief.focus();
}

function nameFromBrief(brief: string): string {
	const subject = brief.replace(/^(please\s+)?(build|make|create|write|design|set up)\s+(me\s+)?(an?\s+|the\s+)?/i, '').split(/\s+(?:with|that|which|so|where|using|including)\s+|[.,;:!?\n]/i)[0];
	const words = subject.split(/\s+/).filter(Boolean).slice(0, 6).join(' ');
	const trimmed = words.replace(/[.,;:!?]+$/, '');
	return trimmed ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : '';
}

function agentName(id: string): string {
	return state?.agents.find(a => a.id === id)?.name ?? id;
}

function runtimeLabel(id: string): string {
	return state?.runtimes.find(r => r.id === id)?.label ?? id;
}

//#endregion

//#region Project page

type Tab = 'chat' | 'files' | 'changes';

function projectPage(main: Element, initial: IProject): () => void {
	const projectId = initial.id;
	const project = () => state!.projects.find(p => p.id === projectId) ?? initial;
	let disposed = false;
	let client: AhpClient | undefined;
	let workspace = '';
	let chat: ChatHandle | undefined;
	let sessions: SessionSummary[] = [];
	let tab: Tab = (new URLSearchParams(location.search).get('tab') as Tab) || 'chat';
	let openFile: string | undefined;

	void api('POST', `/api/projects/${projectId}/open`).catch(() => undefined);

	// Header
	const title = h('h1', { className: 'project-title' });
	const chips = h('div', { className: 'chips' });
	const startStop = h('button', { className: 'btn' });
	const codeLink = h('a', { className: 'btn', href: `/p/${projectId}/code/`, target: '_blank', rel: 'noopener', title: 'Open the project in VS Code, in a new tab' }, icon('code'), 'Open VS Code');
	const remove = h('button', { className: 'btn ghost icon-only', title: 'Delete project', 'aria-label': 'Delete project' }, icon('trash'));
	const tabs = h('div', { className: 'tabs', role: 'tablist' });
	const body = h('div', { className: 'project-body' });
	main.append(h('section', { className: 'project' },
		h('header', { className: 'project-head' }, h('div', { className: 'project-id' }, title, chips), h('div', { className: 'page-actions' }, codeLink, startStop, remove)),
		tabs, body));

	const renderHeader = () => {
		const p = project();
		title.textContent = p.name;
		chips.replaceChildren(
			h('span', { className: `chip state ${p.state}` }, h('span', { className: `dot ${p.state}` }), stateLabel(p)),
			h('span', { className: 'chip' }, icon('bot', 14), agentName(p.agent)),
			h('span', { className: 'chip', title: p.location }, icon('server', 14), runtimeLabel(p.runtime)));
		startStop.replaceChildren(...(p.state === 'running' || p.state === 'starting' ? [icon('stop'), 'Stop'] : [icon('play'), 'Start']));
		startStop.onclick = () => void run(startStop, async () => {
			if (project().state === 'running' || project().state === 'starting') {
				client?.close();
				await api('POST', `/api/projects/${projectId}/stop`);
				await refresh();
				renderBody();
			} else {
				await connect();
			}
		});
		const tabButton = (id: Tab, label: string, glyph: string) => h('button', {
			role: 'tab', 'aria-selected': String(tab === id), className: tab === id ? 'tab current' : 'tab',
			onclick: () => {
				tab = id;
				history.replaceState(null, '', id === 'chat' ? `/projects/${projectId}` : `/projects/${projectId}?tab=${id}`);
				renderHeader();
				renderBody();
			},
		}, icon(glyph), label);
		tabs.replaceChildren(tabButton('chat', 'Conversation', 'chat'), tabButton('files', 'Files', 'files'), tabButton('changes', 'Changes', 'changes'));
	};
	remove.onclick = async () => {
		if (await confirmDialog(`Delete “${project().name}”?`, 'The project and its conversations are removed from the console. Files in a local project folder are kept on disk.', 'Delete project')) {
			await run(remove, async () => {
				client?.close();
				await api('DELETE', `/api/projects/${projectId}`);
				await refresh();
				navigate('/');
			});
		}
	};
	stateListeners.add(renderHeader);

	// Connection
	const status = (message: string, action?: HTMLElement) => {
		body.replaceChildren(h('div', { className: 'state-panel' }, h('p', null, message), action ?? null));
	};

	async function connect(): Promise<void> {
		status(`Waking up ${agentName(project().agent)}…`);
		body.querySelector('.state-panel')?.prepend(h('span', { className: 'spinner large', 'aria-hidden': 'true' }));
		try {
			const started = api<{ workspace?: string }>('POST', `/api/projects/${projectId}/start`);
			void refresh();
			const box = await started;
			workspace = box.workspace ?? '';
			void refresh();
			client = await AhpClient.connect(projectId);
			if (disposed) {
				client.close();
				return;
			}
			client.onClose(() => {
				if (!disposed) {
					chat = undefined;
					void refresh();
					status('The project went to sleep or lost its connection.', h('button', { className: 'btn primary', onclick: () => void connect() }, 'Reconnect'));
				}
			});
			sessions = await client.listSessions();
			const brief = sessionStorage.getItem(`brief:${projectId}`);
			if (brief) {
				sessionStorage.removeItem(`brief:${projectId}`);
				await openConversation(await client.createSession(workspace));
				chat?.send(brief);
				sessions = await client.listSessions();
			} else if (sessions.length) {
				await openConversation(sessions[0].resource);
			}
			renderBody();
		} catch (error) {
			await refresh();
			const message = error instanceof Error ? error.message : String(error);
			status(`The project could not start. ${message}`, h('button', { className: 'btn primary', onclick: () => void connect() }, 'Try again'));
		}
	}

	async function openConversation(session: string): Promise<void> {
		chat?.dispose();
		chat = undefined;
		if (!client) {
			return;
		}
		let wasBusy = false;
		const handle = await client.openChat(session, state => {
			chatListeners.forEach(l => l(state));
			if (wasBusy && !state.activeTurn) {
				void client!.listSessions().then(list => {
					sessions = list;
					renderConversations();
				});
			}
			wasBusy = !!state.activeTurn;
		});
		chat = handle;
	}

	const chatListeners = new Set<(state: ChatState) => void>();

	// Body
	const conversationList = h('ul', { className: 'conversations' });
	const renderConversations = () => {
		conversationList.replaceChildren(...sessions.map(s => h('li', null, h('button', {
			className: s.resource === chat?.session ? 'current' : '',
			onclick: () => void openConversation(s.resource).then(renderBody),
		}, h('span', { className: 'truncate' }, s.title || 'New conversation'), h('span', { className: 'muted small' }, relativeTime(s.modifiedAt))))));
	};

	function renderBody(): void {
		chatListeners.clear();
		if (!client || client.closed) {
			return;
		}
		if (tab === 'files') {
			renderFiles();
			return;
		}
		if (tab === 'changes') {
			renderChanges();
			return;
		}
		renderConversations();
		const side = h('aside', { className: 'conv-side' },
			h('button', {
				className: 'btn block', onclick: () => {
					chat?.dispose();
					chat = undefined;
					renderBody();
				},
			}, icon('plus'), 'New conversation'),
			conversationList);

		const input = h('textarea', { rows: 1, placeholder: chat ? 'Reply to the agent…' : 'What should the agent do?', 'aria-label': 'Message' });
		const send = h('button', { className: 'btn primary icon-only send', type: 'submit', 'aria-label': 'Send' }, icon('send'));
		const autosize = () => {
			input.style.height = 'auto';
			input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
		};
		input.addEventListener('input', autosize);
		input.addEventListener('keydown', event => {
			if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				composer.requestSubmit();
			}
		});
		const setBusy = (busy: boolean) => {
			send.replaceChildren(icon(busy ? 'stop' : 'send'));
			send.setAttribute('aria-label', busy ? 'Stop' : 'Send');
			send.classList.toggle('stop', busy);
		};
		const composer = h('form', {
			className: 'composer', onsubmit: async (event: Event) => {
				event.preventDefault();
				if (chat?.busy) {
					chat.stop();
					return;
				}
				const text = input.value.trim();
				if (!text || !client) {
					return;
				}
				input.value = '';
				autosize();
				if (!chat) {
					const session = await client.createSession(workspace);
					await openConversation(session);
					chat!.send(text);
					sessions = await client.listSessions();
					renderBody();
					return;
				}
				chat.send(text);
			},
		}, input, send);

		const empty = h('div', { className: 'empty-chat' },
			h('h2', null, 'What should we work on?'),
			h('p', { className: 'muted' }, `${agentName(project().agent)} works in this project's folder. It asks before it runs commands or touches files outside the folder.`));
		let thread: HTMLElement;
		if (chat) {
			const view = createChatView(chat, empty);
			view.update(chat.state);
			chatListeners.add(s => {
				view.update(s);
				setBusy(!!s.activeTurn);
			});
			setBusy(chat.busy);
			thread = view.element;
		} else {
			thread = h('div', { className: 'messages' }, empty);
		}
		body.replaceChildren(h('div', { className: 'chat-layout' }, side, h('div', { className: 'chat-main' }, thread, h('div', { className: 'composer-wrap' }, composer))));
		input.focus();
	}

	// Files
	function renderFiles(): void {
		const tree = h('div', { className: 'tree', role: 'tree' });
		const viewer = h('div', { className: 'viewer' }, h('div', { className: 'viewer-empty muted' }, 'Pick a file to see it.'));
		body.replaceChildren(h('div', { className: 'files-layout' }, h('div', { className: 'tree-wrap' }, h('div', { className: 'tree-head' }, h('span', null, project().folder), h('button', { className: 'btn ghost icon-only small', title: 'Refresh', 'aria-label': 'Refresh', onclick: () => renderFiles() }, icon('refresh', 14))), tree), viewer));

		const showFile = async (path: string) => {
			openFile = path;
			tree.querySelectorAll('.current').forEach(n => n.classList.remove('current'));
			tree.querySelector(`[data-path="${CSS.escape(path)}"]`)?.classList.add('current');
			viewer.replaceChildren(h('div', { className: 'viewer-empty muted' }, 'Loading…'));
			try {
				const file = await client!.readFile(fileUri(`${workspace}/${path}`));
				const isHtml = /\.html?$/i.test(path);
				const source = h('pre', { className: 'source' }, h('code', null, file.binary ? 'This file is not text.' : file.text));
				const frame = isHtml ? h('iframe', { className: 'preview', sandbox: '', title: `Preview of ${path}` }) as HTMLIFrameElement : undefined;
				if (frame) {
					frame.srcdoc = file.text;
				}
				let showing: 'preview' | 'source' = frame ? 'preview' : 'source';
				const content = h('div', { className: 'viewer-body' });
				const toggle = h('div', { className: 'segmented' });
				const draw = () => {
					content.replaceChildren(showing === 'preview' && frame ? frame : source);
					toggle.replaceChildren(...(frame ? (['preview', 'source'] as const).map(mode => h('button', {
						className: showing === mode ? 'current' : '', onclick: () => {
							showing = mode;
							draw();
						},
					}, mode === 'preview' ? 'Preview' : 'Source')) : []));
				};
				draw();
				viewer.replaceChildren(h('div', { className: 'viewer-head' }, h('span', { className: 'mono truncate' }, path), toggle), content);
			} catch (error) {
				viewer.replaceChildren(h('div', { className: 'viewer-empty muted' }, error instanceof Error ? error.message : String(error)));
			}
		};

		const listInto = async (container: HTMLElement, relative: string, depth: number) => {
			let entries: { name: string; type: 'file' | 'directory' }[];
			try {
				entries = await client!.listFolder(fileUri(relative ? `${workspace}/${relative}` : workspace));
			} catch (error) {
				container.appendChild(h('div', { className: 'muted small pad' }, error instanceof Error ? error.message : String(error)));
				return;
			}
			entries = entries.filter(e => e.name !== '.git').sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1);
			if (!entries.length && !relative) {
				container.appendChild(h('div', { className: 'muted small pad' }, 'No files yet. Ask the agent to make something.'));
			}
			for (const entry of entries) {
				const path = relative ? `${relative}/${entry.name}` : entry.name;
				const row = h('button', { className: 'tree-row', 'data-path': path, role: 'treeitem', style: `padding-left:${12 + depth * 14}px` },
					entry.type === 'directory' ? icon('chevron', 12) : h('span', { className: 'tree-gap' }), icon(entry.type === 'directory' ? 'folder' : 'file', 14), h('span', { className: 'truncate' }, entry.name));
				container.appendChild(row);
				if (entry.type === 'directory') {
					const children = h('div', { role: 'group', hidden: true });
					container.appendChild(children);
					let loaded = false;
					row.onclick = async () => {
						const open = children.hidden;
						children.hidden = !open;
						row.classList.toggle('open', !!open);
						if (open && !loaded) {
							loaded = true;
							await listInto(children, path, depth + 1);
						}
					};
				} else {
					row.onclick = () => void showFile(path);
				}
			}
		};
		void listInto(tree, '', 0).then(() => {
			if (openFile) {
				void showFile(openFile);
			}
		});
	}

	// Changes
	function renderChanges(): void {
		const changes = collectChanges(chat?.state, workspace);
		const list = changes.length
			? h('ul', { className: 'change-list' }, changes.map(change => h('li', null, h('button', {
				onclick: () => {
					openFile = change.path;
					tab = 'files';
					history.replaceState(null, '', `/projects/${projectId}?tab=files`);
					renderHeader();
					renderBody();
				},
			}, h('span', { className: `change-kind ${change.kind}` }, change.kind === 'created' ? 'New' : 'Edited'), h('span', { className: 'mono truncate' }, change.path), h('span', { className: 'muted small' }, change.when)))))
			: h('div', { className: 'state-panel' }, h('p', { className: 'muted' }, chat ? 'No file changes in this conversation yet.' : 'Open a conversation to see what it changed.'));
		body.replaceChildren(h('div', { className: 'changes' }, h('p', { className: 'muted small' }, 'Files the agent created or edited in this conversation. For a line-by-line diff, open VS Code.'), list));
	}

	renderHeader();
	void connect();
	return () => {
		disposed = true;
		chat?.dispose();
		client?.close();
	};
}

interface IChange {
	path: string;
	kind: 'created' | 'edited';
	when: string;
}

/** Files a conversation changed, newest first, from its tool calls. */
function collectChanges(chat: ChatState | undefined, workspace: string): IChange[] {
	if (!chat) {
		return [];
	}
	const found = new Map<string, IChange>();
	const relative = (value: string) => {
		const path = decodeURIComponent(value.replace(/^file:\/\//, ''));
		return path.startsWith(workspace + '/') ? path.slice(workspace.length + 1) : path;
	};
	const turns = [...chat.turns, ...(chat.activeTurn ? [chat.activeTurn] : [])];
	for (const turn of turns) {
		const when = relativeTime(turn.startedAt);
		for (const part of turn.responseParts) {
			if (part.kind !== 'toolCall') {
				continue;
			}
			const content = (part.toolCall as { content?: { type: string; text?: string; before?: { uri: string }; after?: { uri: string } }[] }).content ?? [];
			for (const item of content) {
				if (item.type === 'fileEdit') {
					const uri = item.after?.uri ?? item.before?.uri;
					if (uri) {
						found.set(uri, { path: relative(uri), kind: item.before ? 'edited' : 'created', when });
					}
				} else if (item.type === 'text' && item.text) {
					for (const line of item.text.split('\n')) {
						const match = /^(Created|Edited) (.+)$/.exec(line.trim());
						if (match) {
							found.set(match[2], { path: relative(match[2]), kind: match[1] === 'Created' ? 'created' : 'edited', when });
						}
					}
				}
			}
		}
	}
	return [...found.values()].reverse();
}

//#endregion

//#region Agents & keys

function agentsPage(main: Element): void {
	const draw = () => {
		const s = state!;
		clear(main);
		const keys = h('div', { className: 'card list' }, s.keys.map(key => {
			const input = h('input', { type: 'password', placeholder: key.saved ? 'Saved. Paste a new key to replace it.' : key.placeholder, autocomplete: 'off', spellcheck: 'false', 'aria-label': key.label });
			const save = h('button', { className: 'btn small', type: 'submit' }, 'Save');
			return h('form', {
				className: 'list-row', onsubmit: (event: Event) => {
					event.preventDefault();
					void run(save, async () => {
						await api('PUT', `/api/keys/${key.env}`, { value: input.value });
						toast(`${key.label} saved`);
						await refresh();
						draw();
					});
				},
			},
				h('div', { className: 'list-main' }, h('span', { className: 'list-title' }, key.label), h('span', { className: 'mono muted small' }, key.env)),
				key.saved ? h('span', { className: 'badge ok' }, icon('check', 12), 'Saved') : h('span', { className: 'badge' }, 'Not set'),
				h('div', { className: 'inline-form' }, input, save,
					key.saved ? h('button', {
						className: 'btn ghost small', type: 'button', onclick: (event: Event) => void run(event.currentTarget as HTMLButtonElement, async () => {
							await api('DELETE', `/api/keys/${key.env}`);
							await refresh();
							draw();
						}),
					}, 'Remove') : null));
		}));

		const agents = h('div', { className: 'agent-list' }, s.agents.map(agent => {
			const status = agentStatus(agent, s.runtimes.find(r => r.kind === 'local'));
			const isDefault = s.settings.defaultAgent === agent.id;
			return h('article', { className: 'card agent-row' },
				h('div', { className: 'agent-row-main' },
					h('div', { className: 'agent-row-title' }, h('h3', null, agent.name), h('span', { className: 'muted small' }, agent.vendor), isDefault ? h('span', { className: 'badge accent' }, 'Default') : null),
					h('p', { className: 'muted small' }, agent.description),
					agent.install && !agent.installedLocally ? h('p', { className: 'small' }, 'Install: ', h('code', null, agent.install)) : null),
				h('div', { className: 'agent-row-side' },
					h('span', { className: `badge ${status.ready ? 'ok' : 'warn'}` }, status.text),
					!isDefault ? h('button', {
						className: 'btn ghost small', onclick: (event: Event) => void run(event.currentTarget as HTMLButtonElement, async () => {
							await api('PUT', '/api/settings', { defaultAgent: agent.id });
							await refresh();
							draw();
						}),
					}, 'Make default') : null,
					agent.custom ? h('button', {
						className: 'btn ghost small', onclick: (event: Event) => void run(event.currentTarget as HTMLButtonElement, async () => {
							await api('DELETE', `/api/agents/${agent.id}`);
							await refresh();
							draw();
						}),
					}, 'Remove') : null));
		}));

		const customName = h('input', { type: 'text', placeholder: 'My agent', required: true });
		const customCommand = h('input', { type: 'text', placeholder: 'my-agent --acp', required: true, spellcheck: 'false' });
		const add = h('button', { className: 'btn', type: 'submit' }, icon('plus'), 'Add agent');
		const custom = h('form', {
			className: 'card form-card', onsubmit: (event: Event) => {
				event.preventDefault();
				void run(add, async () => {
					await api('POST', '/api/agents', { name: customName.value, command: customCommand.value });
					await refresh();
					draw();
				});
			},
		},
			h('h3', null, 'Add your own agent'),
			h('p', { className: 'muted small' }, 'Any agent that speaks the Agent Client Protocol on its standard input and output works. Give the command that starts it.'),
			h('div', { className: 'row two' }, h('label', { className: 'field' }, h('span', null, 'Name'), customName), h('label', { className: 'field' }, h('span', null, 'Command'), customCommand)),
			h('div', { className: 'form-foot' }, add));

		main.append(h('section', { className: 'page' },
			pageHeader('Agents & keys', 'Keys are stored on this server and only handed to the projects whose agent needs them.'),
			h('h2', null, 'Keys'), keys,
			h('h2', null, 'Agents'), agents,
			custom));
	};
	draw();
}

//#endregion

//#region Runtimes

function runtimesPage(main: Element): void {
	const draw = () => {
		const s = state!;
		clear(main);
		const list = h('div', { className: 'card list' }, s.runtimes.map(runtime => {
			const isDefault = s.settings.defaultRuntime === runtime.id;
			const [kind, id] = runtime.id.split(':');
			return h('div', { className: 'list-row' },
				h('div', { className: 'list-main' },
					h('span', { className: 'list-title' }, runtime.label, isDefault ? h('span', { className: 'badge accent' }, 'Default') : null),
					h('span', { className: 'muted small' }, runtime.description),
					!runtime.available && runtime.detail ? h('span', { className: 'small warn-text' }, runtime.detail) : null),
				h('span', { className: `badge ${runtime.available ? 'ok' : 'warn'}` }, runtime.available ? 'Available' : 'Unavailable'),
				h('div', { className: 'inline-form' },
					!isDefault && runtime.available ? h('button', {
						className: 'btn ghost small', onclick: (event: Event) => void run(event.currentTarget as HTMLButtonElement, async () => {
							await api('PUT', '/api/settings', { defaultRuntime: runtime.id });
							await refresh();
							draw();
						}),
					}, 'Make default') : null,
					kind === 'remote' || kind === 'exec' ? h('button', {
						className: 'btn ghost small', onclick: (event: Event) => void run(event.currentTarget as HTMLButtonElement, async () => {
							await api('DELETE', `/api/runtimes/${kind === 'exec' ? 'script' : 'remote'}/${id}`);
							await refresh();
							draw();
						}),
					}, 'Remove') : null));
		}));

		const remoteName = h('input', { type: 'text', placeholder: 'Build server', required: true });
		const remoteUrl = h('input', { type: 'url', placeholder: 'https://box.example.com', required: true });
		const remoteToken = h('input', { type: 'password', placeholder: 'The BOX_TOKEN it was started with', required: true, autocomplete: 'off' });
		const addRemote = h('button', { className: 'btn', type: 'submit' }, icon('plus'), 'Add box');
		const remoteForm = h('form', {
			className: 'card form-card', onsubmit: (event: Event) => {
				event.preventDefault();
				void run(addRemote, async () => {
					await api('POST', '/api/runtimes/remote', { name: remoteName.value, url: remoteUrl.value, token: remoteToken.value });
					await refresh();
					draw();
				});
			},
		},
			h('h3', null, 'A box that is already running'),
			h('p', { className: 'muted small' }, 'Start a project box anywhere (a VM, a cloud machine, a server in the office) and connect it here by address and token.'),
			h('div', { className: 'row three' },
				h('label', { className: 'field' }, h('span', null, 'Name'), remoteName),
				h('label', { className: 'field' }, h('span', null, 'Address'), remoteUrl),
				h('label', { className: 'field' }, h('span', null, 'Token'), remoteToken)),
			h('div', { className: 'form-foot' }, addRemote));

		const scriptName = h('input', { type: 'text', placeholder: 'Cloud VMs', required: true });
		const scriptCommand = h('input', { type: 'text', placeholder: '/opt/agent-console/ssh-docker.sh', required: true, spellcheck: 'false' });
		const addScript = h('button', { className: 'btn', type: 'submit' }, icon('plus'), 'Add script');
		const scriptForm = h('form', {
			className: 'card form-card', onsubmit: (event: Event) => {
				event.preventDefault();
				void run(addScript, async () => {
					await api('POST', '/api/runtimes/script', { name: scriptName.value, command: scriptCommand.value });
					await refresh();
					draw();
				});
			},
		},
			h('h3', null, 'Start boxes with a script'),
			h('p', { className: 'muted small' }, 'For any cloud: the script is called with start, stop or remove, gets the project in environment variables, and prints {"url": "…"} when its box is up. See console/runtimes/examples.'),
			h('div', { className: 'row two' },
				h('label', { className: 'field' }, h('span', null, 'Name'), scriptName),
				h('label', { className: 'field' }, h('span', null, 'Command'), scriptCommand)),
			h('div', { className: 'form-foot' }, addScript));

		main.append(h('section', { className: 'page' },
			pageHeader('Where projects run', 'Every project runs in a box of its own: its agent, its files and its VS Code. Choose where new boxes start.'),
			list,
			h('h2', null, 'Add a place to run'),
			remoteForm, scriptForm));
	};
	draw();
}

//#endregion

//#region Settings

function settingsPage(main: Element): void {
	const s = state!;
	const brand = h('input', { type: 'text', value: s.settings.brandName, maxlength: 60, required: true });
	const logo = h('input', { type: 'text', value: s.settings.logoUrl, placeholder: 'https://example.com/logo.svg' });
	const defaultAgent = h('select', null, s.agents.map(a => h('option', { value: a.id, selected: a.id === s.settings.defaultAgent }, a.name)));
	const defaultRuntime = h('select', null, s.runtimes.map(r => h('option', { value: r.id, selected: r.id === s.settings.defaultRuntime, disabled: !r.available }, r.label)));
	const save = h('button', { className: 'btn primary', type: 'submit' }, 'Save');
	main.append(h('section', { className: 'page narrow' },
		pageHeader('Settings'),
		h('form', {
			className: 'card form-card', onsubmit: (event: Event) => {
				event.preventDefault();
				void run(save, async () => {
					await api('PUT', '/api/settings', { brandName: brand.value, logoUrl: logo.value, defaultAgent: defaultAgent.value, defaultRuntime: defaultRuntime.value });
					await refresh();
					toast('Settings saved');
				});
			},
		},
			h('h3', null, 'Brand'),
			h('label', { className: 'field' }, h('span', null, 'Product name'), brand),
			h('label', { className: 'field' }, h('span', null, 'Logo address'), logo, h('small', { className: 'muted' }, 'An https:// image, or leave empty to show the first letter of the name.')),
			h('h3', null, 'New projects'),
			h('div', { className: 'row two' },
				h('label', { className: 'field' }, h('span', null, 'Default agent'), defaultAgent),
				h('label', { className: 'field' }, h('span', null, 'Default place to run'), defaultRuntime)),
			h('div', { className: 'form-foot' }, save))));
}

//#endregion

//#region Start

async function start(): Promise<void> {
	try {
		await refresh();
	} catch (error) {
		app.replaceChildren(h('div', { className: 'login-wrap' }, h('div', { className: 'card' }, h('h1', null, 'The console is not reachable'), h('p', { className: 'muted' }, error instanceof Error ? error.message : String(error)))));
		return;
	}
	if (state) {
		route();
	}
	setInterval(() => {
		if (state && document.visibilityState === 'visible') {
			void refresh().catch(() => undefined);
		}
	}, 5000);
}

void start();

//#endregion
