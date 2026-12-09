/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * Project box: everything one project runs, behind one port.
 *
 *   /ahp            WebSocket to the agent engine (Agent Host Protocol), running the project's agent
 *   <base>/code/…   VS Code for the project folder, started on first use
 *   /health         status
 *
 * The router starts one box per project: as a process on this machine, as a container, or
 * anywhere else (a VM, a microVM, another cloud) through a runtime adapter. Every request must
 * carry the box token in the `x-agent-console-box-token` header; the router adds it.
 *
 * Configuration comes from the environment, so it works the same in a container:
 *   BOX_TOKEN      required    shared secret with the router
 *   BOX_AGENT      required    JSON { id, name, kind, command?, args? }
 *   BOX_PORT       7700        port to listen on (0 picks a free one)
 *   BOX_HOST       127.0.0.1   address to listen on (0.0.0.0 in a container)
 *   BOX_WORKSPACE  /workspace  the project folder
 *   BOX_DATA       /data       engine state, agent sessions, VS Code settings
 *   BOX_ISOLATE_HOME           set to 1 to give the agents their own home folder under BOX_DATA
 * and the agent's keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, GITHUB_TOKEN, …).
 */

import * as cp from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IBoxAgent } from '../common/agents.ts';
import { proxyRequest, proxyUpgrade } from '../common/proxy.ts';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENGINE_MAIN = path.join(APP_ROOT, 'out', 'vs', 'platform', 'agentHost', 'node', 'agentHostServerMain.js');
const CODE_SERVER_MAIN = path.join(APP_ROOT, 'out', 'server-main.js');
const DEMO_AGENT = path.join(APP_ROOT, 'console', 'agents', 'demo-agent.ts');
const CODEX_CLI = path.join(APP_ROOT, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');

export const BOX_TOKEN_HEADER = 'x-agent-console-box-token';
export const BOX_BASE_PATH_HEADER = 'x-agent-console-base-path';

const env = process.env;
const token = env.BOX_TOKEN ?? '';
const agent = JSON.parse(env.BOX_AGENT ?? 'null') as IBoxAgent | null;
if (!token || !agent?.id) {
	console.error('BOX_TOKEN and BOX_AGENT are required.');
	process.exit(2);
}
const port = Number(env.BOX_PORT ?? 7700);
const host = env.BOX_HOST ?? '127.0.0.1';
const workspace = path.resolve(env.BOX_WORKSPACE ?? '/workspace');
const dataDir = path.resolve(env.BOX_DATA ?? '/data');
fs.mkdirSync(workspace, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

const children = new Set<cp.ChildProcess>();
function stopAll(): void {
	for (const child of children) {
		child.kill();
	}
}
process.on('exit', stopAll);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.on(signal, () => process.exit(0));
}
if (env.BOX_EXIT_WITH_STDIN === '1') {
	process.stdin.on('end', () => process.exit(0));
	process.stdin.on('error', () => process.exit(0));
	process.stdin.resume();
}

function log(message: string): void {
	process.stderr.write(`[box ${agent!.id}] ${message.replace(/tkn=[^\s&"]+/g, 'tkn=<hidden>')}\n`);
}

/** Environment shared by the engine and VS Code: keys, and optionally a home folder of the project's own. */
function childEnv(): NodeJS.ProcessEnv {
	const result: NodeJS.ProcessEnv = { ...env, VSCODE_DEV: '1', NODE_ENV: 'development' };
	delete result.BOX_TOKEN;
	if (env.BOX_ISOLATE_HOME === '1') {
		const home = path.join(dataDir, 'home');
		fs.mkdirSync(home, { recursive: true, mode: 0o700 });
		result.HOME = home;
		result.USERPROFILE = home;
	}
	result.GIT_AUTHOR_NAME ??= 'Agent Console';
	result.GIT_AUTHOR_EMAIL ??= 'agent@agent-console.local';
	result.GIT_COMMITTER_NAME ??= result.GIT_AUTHOR_NAME;
	result.GIT_COMMITTER_EMAIL ??= result.GIT_AUTHOR_EMAIL;
	return result;
}

//#region Engine

const engineToken = crypto.randomBytes(24).toString('hex');
let enginePort = 0;

async function loginCodex(processEnv: NodeJS.ProcessEnv): Promise<void> {
	if (!processEnv.OPENAI_API_KEY || !fs.existsSync(CODEX_CLI)) {
		return;
	}
	await new Promise<void>(resolve => {
		const proc = cp.spawn(process.execPath, [CODEX_CLI, 'login', '--with-api-key'], { env: processEnv, stdio: ['pipe', 'ignore', 'pipe'] });
		proc.stderr.on('data', (d: Buffer) => log(`codex login: ${d.toString().trim()}`));
		proc.on('exit', () => resolve());
		proc.on('error', () => resolve());
		proc.stdin.end(processEnv.OPENAI_API_KEY);
	});
}

async function startEngine(): Promise<void> {
	const processEnv = childEnv();
	processEnv.VSCODE_AGENT_HOST_COPILOT_AGENT_ENABLED = String(agent!.id === 'copilot');
	processEnv.VSCODE_AGENT_HOST_CLAUDE_AGENT_ENABLED = String(agent!.id === 'claude');
	processEnv.VSCODE_AGENT_HOST_CODEX_AGENT_ENABLED = String(agent!.id === 'codex');
	processEnv.VSCODE_AGENT_HOST_ACP_STATE_DIR = path.join(dataDir, 'acp');
	if (agent!.id === 'codex') {
		processEnv.CODEX_HOME = path.join(dataDir, 'codex');
		fs.mkdirSync(processEnv.CODEX_HOME, { recursive: true, mode: 0o700 });
		await loginCodex(processEnv);
	}
	if (agent!.kind === 'acp') {
		const launch = agent!.id === 'demo'
			? { command: process.execPath, args: [DEMO_AGENT] }
			: { command: agent!.command ?? agent!.id, args: agent!.args ?? [] };
		processEnv.VSCODE_AGENT_HOST_ACP_AGENTS = JSON.stringify([{ id: agent!.id, displayName: agent!.name, ...launch }]);
	}
	const proc = cp.spawn(process.execPath, [ENGINE_MAIN, '--port', '0', '--host', '127.0.0.1', '--connection-token', engineToken], {
		cwd: workspace,
		env: processEnv,
		// The engine stops when its standard input closes, so it ends with the box.
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	children.add(proc);
	proc.stderr.on('data', (d: Buffer) => log(d.toString().trimEnd()));
	await new Promise<void>((resolve, reject) => {
		proc.stdout.on('data', (d: Buffer) => {
			const text = d.toString();
			const ready = /READY:(\d+)/.exec(text);
			if (ready) {
				enginePort = Number(ready[1]);
				resolve();
			}
			for (const line of text.split('\n')) {
				if (/registered/.test(line)) {
					log(line.replace('[AgentHostServer] ', '').trim());
				}
			}
		});
		proc.on('exit', code => {
			children.delete(proc);
			reject(new Error(`the agent engine exited (${code})`));
			log(`the agent engine exited (${code}); stopping the box`);
			process.exit(1);
		});
	});
	if (agent!.id === 'copilot' && env.GITHUB_TOKEN) {
		void authenticateCopilot(env.GITHUB_TOKEN);
	}
}

/** Gives the engine the GitHub token for Copilot over a connection the box keeps open. */
async function authenticateCopilot(githubToken: string): Promise<void> {
	const socket = new WebSocket(`ws://127.0.0.1:${enginePort}/?tkn=${engineToken}`);
	let id = 0;
	const call = (method: string, params: unknown) => socket.send(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
	socket.addEventListener('open', () => {
		call('initialize', { channel: 'ahp-root://', protocolVersions: ['1.2.0'], clientId: 'project-box' });
		call('authenticate', { channel: 'ahp-root://', resource: 'https://api.github.com', token: githubToken });
	});
	socket.addEventListener('error', () => log('could not give Copilot the GitHub token'));
}

//#endregion

//#region VS Code

interface ICodeServer {
	readonly basePath: string;
	readonly token: string;
	readonly ready: Promise<number>;
}
let codeServer: ICodeServer | undefined;

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.listen(0, '127.0.0.1', () => {
			const { port: chosen } = server.address() as net.AddressInfo;
			server.close(() => resolve(chosen));
		});
		server.on('error', reject);
	});
}

/** VS Code settings for project boxes: quiet, trusted, opened on the project folder. */
function writeCodeSettings(serverDataDir: string): void {
	const settingsFile = path.join(serverDataDir, 'data', 'Machine', 'settings.json');
	if (fs.existsSync(settingsFile)) {
		return;
	}
	fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
	fs.writeFileSync(settingsFile, JSON.stringify({
		'workbench.startupEditor': 'none',
		'telemetry.telemetryLevel': 'off',
		'security.workspace.trust.enabled': false,
		'extensions.autoCheckUpdates': false,
		'update.mode': 'none',
	}, undefined, '\t'));
}

function startCodeServer(basePath: string): ICodeServer {
	const codeToken = crypto.randomBytes(24).toString('hex');
	const serverDataDir = path.join(dataDir, 'vscode');
	writeCodeSettings(serverDataDir);
	const ready = (async () => {
		const codePort = await freePort();
		const proc = cp.spawn(process.execPath, [
			CODE_SERVER_MAIN,
			'--host', '127.0.0.1',
			'--port', String(codePort),
			'--connection-token', codeToken,
			'--server-base-path', `${basePath}/code`,
			'--server-data-dir', serverDataDir,
			'--default-folder', workspace,
			'--disable-workspace-trust',
			'--accept-server-license-terms',
			'--telemetry-level', 'off',
		], { cwd: workspace, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
		children.add(proc);
		proc.stderr.on('data', (d: Buffer) => log(`vscode: ${d.toString().trimEnd()}`));
		await new Promise<void>((resolve, reject) => {
			proc.stdout.on('data', (d: Buffer) => {
				if (/Web UI available at/.test(d.toString())) {
					resolve();
				}
			});
			proc.on('exit', code => {
				children.delete(proc);
				codeServer = undefined;
				reject(new Error(`VS Code exited (${code})`));
			});
		});
		log(`VS Code is ready at ${basePath}/code/`);
		return codePort;
	})();
	ready.catch(error => log(String(error)));
	return { basePath, token: codeToken, ready };
}

//#endregion

//#region Server

function authorized(req: http.IncomingMessage): boolean {
	const given = Buffer.from(String(req.headers[BOX_TOKEN_HEADER] ?? ''));
	const expected = Buffer.from(token);
	return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function basePathOf(req: http.IncomingMessage): string | undefined {
	const value = String(req.headers[BOX_BASE_PATH_HEADER] ?? '');
	return /^\/[\w\-/]*$/.test(value) ? value.replace(/\/$/, '') : undefined;
}

async function codeTarget(req: http.IncomingMessage): Promise<{ url: URL; headers: Record<string, string> } | undefined> {
	const basePath = basePathOf(req);
	const pathname = (req.url ?? '/').split('?')[0];
	if (!basePath || !(pathname === `${basePath}/code` || pathname.startsWith(`${basePath}/code/`))) {
		return undefined;
	}
	if (codeServer && codeServer.basePath !== basePath) {
		return undefined;
	}
	codeServer ??= startCodeServer(basePath);
	const codePort = await codeServer.ready;
	return { url: new URL(`http://127.0.0.1:${codePort}`), headers: { cookie: `vscode-tkn=${codeServer.token}` } };
}

const dropHeaders = [BOX_TOKEN_HEADER, BOX_BASE_PATH_HEADER];

const server = http.createServer(async (req, res) => {
	if (!authorized(req)) {
		res.writeHead(401).end();
		return;
	}
	if (req.url === '/health') {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ ok: true, agent: agent!.id, workspace, code: codeServer ? 'running' : 'stopped' }));
		return;
	}
	try {
		const target = await codeTarget(req);
		if (target) {
			proxyRequest(req, res, { url: target.url, headers: target.headers, dropHeaders, keepForwarded: true });
			return;
		}
	} catch (error) {
		res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }).end(`VS Code could not start: ${error instanceof Error ? error.message : error}`);
		return;
	}
	res.writeHead(404).end();
});

server.on('upgrade', async (req, socket, head) => {
	if (!authorized(req)) {
		socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
		return;
	}
	const pathname = (req.url ?? '/').split('?')[0];
	if (pathname === '/ahp') {
		proxyUpgrade(req, socket, head, { url: new URL(`http://127.0.0.1:${enginePort}`), path: `/?tkn=${engineToken}`, dropHeaders });
		return;
	}
	try {
		const target = await codeTarget(req);
		if (target) {
			proxyUpgrade(req, socket, head, { url: target.url, headers: target.headers, dropHeaders, keepForwarded: true });
			return;
		}
	} catch {
		// Falls through to 404.
	}
	socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
});

await startEngine();
server.listen(port, host, () => {
	const { port: listening } = server.address() as net.AddressInfo;
	process.stdout.write(`BOX_READY ${listening}\n`);
	log(`ready on ${host}:${listening}, project folder ${workspace}`);
});
