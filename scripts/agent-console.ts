/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * Agent Console: one process that runs the whole local stack.
 *
 *   console        http://<host>:<port>/        the Agents window, branded, connected to the agent host
 *   agent host     ws://<host>:<port + 1>        runs Claude Code, Codex and Copilot with the keys you save
 *   developer view http://<host>:<port + 2>/     classic VS Code on the same projects folder
 *
 * Keys are kept in <data>/keys.json (mode 0600) and given to the agent host as
 * environment variables; Codex keeps its key in its own CODEX_HOME. They never
 * leave this machine and are never sent back to the browser.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import type { ChildProcess } from 'child_process';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const minimist = require('minimist');

const APP_ROOT = path.join(__dirname, '..');
const AGENT_HOST_MAIN = path.join(APP_ROOT, 'out', 'vs', 'platform', 'agentHost', 'node', 'agentHostServerMain.js');
const CODEX_CLI = path.join(APP_ROOT, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
const API_PREFIX = '/api/agent-console/';
const STATIC_ROOTS = ['out', 'node_modules', 'extensions', 'resources', '.build'];
const MAX_BODY = 64 * 1024;

/**
 * The agents the console can connect. `env` agents receive their key as an
 * environment variable; `codex` stores its key with `codex login`; `copilot`
 * uses the GitHub sign-in of the window and takes no key here.
 */
interface IAgentDefinition {
	readonly id: string;
	readonly name: string;
	readonly vendor: string;
	readonly keyKind: 'env' | 'codex' | 'signIn';
	readonly env?: string;
	readonly keyPrefix?: string;
}

interface IConsoleContext {
	readonly host: string;
	readonly port: number;
	readonly browserHost: string;
	readonly productName: string;
	readonly apiToken: string;
	readonly agentHostToken: string;
	readonly agentHostPort: number;
	readonly workspaceDir: string;
	readonly developerViewUrl: string | undefined;
	readonly keys: KeyStore;
	readonly agentHost: AgentHostProcess;
	readonly demo: boolean;
}

interface IProject {
	readonly name: string;
	readonly folder: string;
	readonly path: string;
	readonly modified: number;
}

const AGENTS: readonly IAgentDefinition[] = [
	{ id: 'claude', name: 'Claude Code', vendor: 'Anthropic', keyKind: 'env', env: 'ANTHROPIC_API_KEY', keyPrefix: 'sk-ant-' },
	{ id: 'codex', name: 'Codex', vendor: 'OpenAI', keyKind: 'codex', keyPrefix: 'sk-' },
	{ id: 'copilot', name: 'GitHub Copilot', vendor: 'GitHub', keyKind: 'signIn' },
];

function usage() {
	console.log([
		'Usage: ./scripts/agent-console.sh [options]',
		'',
		'  --port <port>          Console port (default 8080). The agent host uses port + 1, the developer view port + 2.',
		'  --host <host>          Address to bind to (default 127.0.0.1).',
		'  --workspace <folder>   Where projects are created (default ~/AgentConsole).',
		'  --data <folder>        Where keys and settings are kept (default ~/.agent-console).',
		'  --name <name>          Product name shown in the console (default "Agent Console").',
		'  --demo                 Add a scripted demo agent, to try the console without any key.',
		'  --no-developer-view    Do not start the classic VS Code view.',
		'  --no-open              Do not open a browser.',
	].join('\n'));
}

async function main() {
	const args = minimist(process.argv.slice(2), {
		boolean: ['help', 'demo', 'open', 'developer-view'],
		string: ['host', 'port', 'workspace', 'data', 'name'],
		default: { open: true, 'developer-view': true },
	});
	if (args.help) {
		usage();
		return;
	}
	if (!fs.existsSync(AGENT_HOST_MAIN)) {
		console.error('The sources are not compiled yet. Run ./scripts/agent-console.sh, which builds them first.');
		process.exit(1);
	}

	const host = args.host || '127.0.0.1';
	const port = parseInt(args.port || '8080', 10);
	const agentHostPort = port + 1;
	const developerPort = port + 2;
	const dataDir = path.resolve(expandHome(args.data || process.env['AGENT_CONSOLE_HOME'] || '~/.agent-console'));
	const workspaceDir = path.resolve(expandHome(args.workspace || process.env['AGENT_CONSOLE_WORKSPACE'] || '~/AgentConsole'));
	const productName = String(args.name || 'Agent Console');
	const apiToken = crypto.randomBytes(24).toString('base64url');
	const agentHostToken = crypto.randomBytes(24).toString('base64url');
	const browserHost = host === '0.0.0.0' ? 'localhost' : host;

	fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(workspaceDir, { recursive: true });
	const keys = new KeyStore(dataDir);
	const agentHost = new AgentHostProcess({ host, port: agentHostPort, token: agentHostToken, demo: !!args.demo, keys, dataDir });

	const developerViewUrl = args['developer-view'] ? `http://${browserHost}:${developerPort}/` : undefined;
	if (developerViewUrl) {
		startDeveloperView(host, developerPort, workspaceDir);
	}

	const context: IConsoleContext = {
		host, port, browserHost, productName, apiToken, agentHostToken, agentHostPort,
		workspaceDir, developerViewUrl, keys, agentHost, demo: !!args.demo,
	};
	const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
		handle(req, res, context).catch((err: unknown) => {
			console.error('[agent-console]', err);
			sendJson(res, 500, { error: 'Internal error' });
		});
	});

	await agentHost.start();
	server.listen(port, host, () => {
		const url = `http://${browserHost}:${port}/`;
		console.log(`\n  ${productName} is running at ${url}`);
		console.log(`  Projects folder: ${workspaceDir}`);
		if (developerViewUrl) {
			console.log(`  Developer view:  ${developerViewUrl}`);
		}
		console.log('');
		if (args.open) {
			import('open').then(open => open.default(url)).catch(() => { /* no browser available */ });
		}
	});

	const shutdown = () => {
		agentHost.stop();
		server.close();
		process.exit(0);
	};
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
}

//#region HTTP

async function handle(req: IncomingMessage, res: ServerResponse, ctx: IConsoleContext): Promise<void> {
	if (!isAllowedHost(req.headers.host, ctx)) {
		res.writeHead(421);
		res.end('Misdirected request');
		return;
	}
	const url = new URL(req.url || '/', `http://${req.headers.host}`);

	if (url.pathname === '/' || url.pathname === '/index.html') {
		res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
		res.end(getConsoleHTML(ctx));
		return;
	}

	if (url.pathname.startsWith(API_PREFIX)) {
		await handleApi(req, res, url.pathname.slice(API_PREFIX.length), ctx);
		return;
	}

	serveStatic(url.pathname, res);
}

/**
 * Accepts only the names this server was started for, so a web page on
 * another site cannot reach it through a rebound DNS name.
 */
function isAllowedHost(hostHeader: string | undefined, ctx: IConsoleContext): boolean {
	if (!hostHeader) {
		return false;
	}
	if (ctx.host === '0.0.0.0') {
		return true;
	}
	const allowed = new Set([`${ctx.host}:${ctx.port}`, `localhost:${ctx.port}`, `127.0.0.1:${ctx.port}`]);
	return allowed.has(hostHeader.toLowerCase());
}

async function handleApi(req: IncomingMessage, res: ServerResponse, route: string, ctx: IConsoleContext): Promise<void> {
	const token = req.headers['x-agent-console-token'];
	if (typeof token !== 'string' || !safeEqual(token, ctx.apiToken)) {
		sendJson(res, 401, { error: 'Unauthorized' });
		return;
	}

	const parts = route.split('/').filter(Boolean);
	if (req.method === 'GET' && parts[0] === 'status' && parts.length === 1) {
		sendJson(res, 200, {
			agentHost: ctx.agentHost.state,
			agents: agentStatuses(ctx),
			workspaceFolder: ctx.workspaceDir,
		});
		return;
	}

	if (parts[0] === 'agents' && parts.length === 2) {
		const agent = AGENTS.find(a => a.id === parts[1]);
		if (!agent || agent.keyKind === 'signIn') {
			sendJson(res, 404, { error: 'Unknown agent' });
			return;
		}
		if (req.method === 'PUT') {
			const body = await readJson(req);
			const key = typeof body?.key === 'string' ? body.key.trim() : '';
			if (key.length < 8 || key.length > 512 || /\s/.test(key)) {
				sendJson(res, 400, { error: 'That does not look like an API key.' });
				return;
			}
			await ctx.keys.set(agent, key);
			await ctx.agentHost.restart();
			sendJson(res, 200, { agents: agentStatuses(ctx) });
			return;
		}
		if (req.method === 'DELETE') {
			await ctx.keys.delete(agent);
			await ctx.agentHost.restart();
			sendJson(res, 200, { agents: agentStatuses(ctx) });
			return;
		}
	}

	if (parts[0] === 'projects' && parts.length === 1) {
		if (req.method === 'GET') {
			sendJson(res, 200, { projects: listProjects(ctx.workspaceDir) });
			return;
		}
		if (req.method === 'POST') {
			const body = await readJson(req);
			const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 80) : '';
			const brief = typeof body?.brief === 'string' ? body.brief.trim().slice(0, 4000) : '';
			if (!name) {
				sendJson(res, 400, { error: 'Give the project a name.' });
				return;
			}
			sendJson(res, 201, { project: createProject(ctx.workspaceDir, name, brief) });
			return;
		}
	}

	sendJson(res, 404, { error: 'Not found' });
}

function agentStatuses(ctx: IConsoleContext) {
	return AGENTS.map(agent => ({
		id: agent.id,
		name: agent.name,
		vendor: agent.vendor,
		keyKind: agent.keyKind,
		keyPrefix: agent.keyPrefix,
		configured: agent.keyKind === 'signIn' ? undefined : ctx.keys.has(agent),
		keyHint: agent.keyKind === 'signIn' ? undefined : ctx.keys.hint(agent),
	}));
}

function serveStatic(pathname: string, res: ServerResponse): void {
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		res.writeHead(400);
		res.end();
		return;
	}
	const filePath = path.normalize(path.join(APP_ROOT, decoded));
	const relative = path.relative(APP_ROOT, filePath);
	const top = relative.split(path.sep)[0];
	if (relative.startsWith('..') || path.isAbsolute(relative) || !STATIC_ROOTS.includes(top)) {
		res.writeHead(404);
		res.end('Not found');
		return;
	}
	fs.stat(filePath, (err: NodeJS.ErrnoException | null, stat: import('fs').Stats) => {
		if (err || !stat.isFile()) {
			res.writeHead(404);
			res.end('Not found');
			return;
		}
		res.writeHead(200, { 'Content-Type': contentType(filePath) });
		fs.createReadStream(filePath).pipe(res);
	});
}

const CONTENT_TYPES: Record<string, string> = {
		'.js': 'application/javascript',
		'.mjs': 'application/javascript',
		'.css': 'text/css',
		'.html': 'text/html',
		'.json': 'application/json',
		'.svg': 'image/svg+xml',
		'.png': 'image/png',
		'.ttf': 'font/ttf',
		'.woff': 'font/woff',
		'.woff2': 'font/woff2',
	'.wasm': 'application/wasm',
};

function contentType(filePath: string): string {
	return CONTENT_TYPES[path.extname(filePath)] || 'application/octet-stream';
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
	res.end(JSON.stringify(body));
}

/** The request's JSON object body, or undefined when it has none or it is not an object. */
function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				reject(new Error('Request too large'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => {
			try {
				const parsed: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
				resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined);
			} catch {
				resolve(undefined);
			}
		});
		req.on('error', reject);
	});
}

function safeEqual(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function getConsoleHTML(ctx: IConsoleContext): string {
	const fileRoot = `http://${ctx.browserHost}:${ctx.port}/out`;
	const imports: Record<string, string> = {};
	for (const cssModule of collectCssFiles(path.join(APP_ROOT, 'out'), '')) {
		const cssUrl = `${fileRoot}/${cssModule}`;
		const jsSrc = `globalThis._VSCODE_CSS_LOAD('${cssUrl}');\n`;
		imports[cssUrl] = `data:application/javascript;base64,${Buffer.from(jsSrc).toString('base64')}`;
	}

	const agentHostAddress = `${ctx.browserHost}:${ctx.agentHostPort}`;
	const options = {
		productConfiguration: {
			nameShort: ctx.productName,
			nameLong: ctx.productName,
			enableTelemetry: false,
			agentConsole: {
				apiBase: API_PREFIX,
				apiToken: ctx.apiToken,
				agentHostAddress,
				workspaceFolder: ctx.workspaceDir,
				developerViewUrl: ctx.developerViewUrl,
				demo: ctx.demo,
			},
		},
		configurationDefaults: {
			'chat.remoteAgentHosts': [{ address: agentHostAddress, name: ctx.productName, connectionToken: ctx.agentHostToken }],
			'workbench.colorTheme': 'Console Light',
		},
	};

	return `<!DOCTYPE html>
<html>
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<title>${escapeHtml(ctx.productName)}</title>
	<style id="vscode-css-modules"></style>
	<script>
		globalThis._VSCODE_FILE_ROOT = ${JSON.stringify(fileRoot)};
		const sheet = document.getElementById('vscode-css-modules').sheet;
		globalThis._VSCODE_CSS_LOAD = function (url) { sheet.insertRule('@import url(' + url + ');', sheet.cssRules.length); };
	</script>
	<script type="importmap">
${JSON.stringify({ imports }, null, 2)}
	</script>
</head>
<body aria-label="">
	<script type="module">
		import { create } from '${fileRoot}/vs/sessions/sessions.web.main.internal.js';
		const options = ${JSON.stringify(options).replace(/</g, '\\u003c')};
		create(document.body, {
			...options,
			workspaceProvider: {
				workspace: undefined,
				open: async () => false,
				payload: [['isSessionsWindow', 'true']],
			},
		});
	</script>
</body>
</html>`;
}

function collectCssFiles(dir: string, prefix: string): string[] {
	let results: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const rel = prefix ? prefix + '/' + entry.name : entry.name;
		if (entry.isDirectory()) {
			results = results.concat(collectCssFiles(path.join(dir, entry.name), rel));
		} else if (entry.name.endsWith('.css')) {
			results.push(rel);
		}
	}
	return results;
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

//#endregion

//#region Keys

class KeyStore {

	private readonly file: string;
	readonly codexHome: string;
	private readonly keys: Record<string, string> = {};

	constructor(dataDir: string) {
		this.file = path.join(dataDir, 'keys.json');
		this.codexHome = path.join(dataDir, 'codex');
		try {
			const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
			if (parsed && typeof parsed === 'object') {
				for (const [id, value] of Object.entries(parsed)) {
					if (typeof value === 'string') {
						this.keys[id] = value;
					}
				}
			}
		} catch {
			// No keys saved yet.
		}
	}

	has(agent: IAgentDefinition): boolean {
		return !!this.keys[agent.id];
	}

	/** The last four characters, so people can tell which key is saved. */
	hint(agent: IAgentDefinition): string | undefined {
		const key = this.keys[agent.id];
		return key ? `…${key.slice(-4)}` : undefined;
	}

	async set(agent: IAgentDefinition, key: string): Promise<void> {
		if (agent.keyKind === 'codex') {
			await this.runCodex(['login', '--with-api-key'], key);
		}
		this.keys[agent.id] = key;
		this.save();
	}

	async delete(agent: IAgentDefinition): Promise<void> {
		if (agent.keyKind === 'codex' && this.keys[agent.id]) {
			await this.runCodex(['logout']).catch(() => { /* already signed out */ });
		}
		delete this.keys[agent.id];
		this.save();
	}

	private save(): void {
		const tmp = `${this.file}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(this.keys, null, '\t'), { mode: 0o600 });
		fs.renameSync(tmp, this.file);
		fs.chmodSync(this.file, 0o600);
	}

	/** Environment for the agent host: the keys it reads, and the agents to turn on. */
	env(): Record<string, string> {
		const env: Record<string, string> = {};
		for (const agent of AGENTS) {
			if (agent.keyKind === 'env' && agent.env && this.keys[agent.id]) {
				env[agent.env] = this.keys[agent.id];
			}
		}
		env.CODEX_HOME = this.codexHome;
		if (this.keys.codex) {
			env.VSCODE_AGENT_HOST_CODEX_AGENT_ENABLED = 'true';
		}
		return env;
	}

	private runCodex(args: string[], input?: string): Promise<void> {
		fs.mkdirSync(this.codexHome, { recursive: true, mode: 0o700 });
		return new Promise((resolve, reject) => {
			const proc = cp.spawn(process.execPath, [CODEX_CLI, ...args], {
				env: { ...process.env, CODEX_HOME: this.codexHome },
				stdio: ['pipe', 'ignore', 'pipe'],
			});
			let stderr = '';
			proc.stderr.on('data', (d: Buffer) => stderr += d.toString());
			proc.on('error', reject);
			proc.on('exit', (code: number | null) => code === 0 ? resolve() : reject(new Error(`codex ${args[0]} failed: ${stderr.trim()}`)));
			proc.stdin.end(input ?? '');
		});
	}
}

//#endregion

//#region Agent host

interface IAgentHostOptions {
	readonly host: string;
	readonly port: number;
	readonly token: string;
	readonly demo: boolean;
	readonly keys: KeyStore;
	readonly dataDir: string;
}

class AgentHostProcess {

	private proc: ChildProcess | undefined;
	state: 'starting' | 'ready' | 'stopped' | 'failed' = 'stopped';
	private readonly options: IAgentHostOptions;

	constructor(options: IAgentHostOptions) {
		this.options = options;
	}

	start(): Promise<void> {
		const { host, port, token, demo, keys } = this.options;
		const args = [AGENT_HOST_MAIN, '--port', String(port), '--host', host, '--connection-token', token];
		if (demo) {
			args.push('--enable-mock-agent');
		}
		const env = { ...process.env, ...keys.env(), VSCODE_DEV: '1', NODE_ENV: 'development' };
		this.state = 'starting';
		const proc = this.proc = cp.spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
		return new Promise<void>(resolve => {
			let settled = false;
			const settle = () => {
				if (!settled) {
					settled = true;
					resolve();
				}
			};
			proc.stdout?.on('data', (data: Buffer) => {
				const text = data.toString();
				if (/READY:\d+/.test(text)) {
					this.state = 'ready';
					settle();
				}
				for (const line of text.split('\n')) {
					if (/registered/.test(line)) {
						console.log(`  ${line.replace('[AgentHostServer] ', '').trim()}`);
					}
				}
			});
			proc.stderr?.on('data', (data: Buffer) => process.stderr.write(data));
			proc.on('exit', (code: number | null) => {
				if (this.proc === proc) {
					this.proc = undefined;
					this.state = code === 0 ? 'stopped' : 'failed';
				}
				settle();
			});
		});
	}

	async restart(): Promise<void> {
		await this.stopAndWait();
		await this.start();
	}

	private stopAndWait(): Promise<void> {
		const proc = this.proc;
		if (!proc) {
			return Promise.resolve();
		}
		return new Promise<void>(resolve => {
			const timer = setTimeout(() => proc.kill('SIGKILL'), 5000);
			proc.once('exit', () => {
				clearTimeout(timer);
				resolve();
			});
			this.proc = undefined;
			this.state = 'stopped';
			proc.kill('SIGTERM');
		});
	}

	stop(): void {
		this.proc?.kill('SIGTERM');
		this.proc = undefined;
	}
}

//#endregion

//#region Projects

function listProjects(workspaceDir: string): IProject[] {
	const projects: IProject[] = [];
	for (const entry of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.name.startsWith('.')) {
			continue;
		}
		const folder = path.join(workspaceDir, entry.name);
		projects.push({
			name: readProjectName(folder) ?? entry.name,
			folder: entry.name,
			path: folder,
			modified: fs.statSync(folder).mtimeMs,
		});
	}
	return projects.sort((a, b) => b.modified - a.modified);
}

function readProjectName(folder: string): string | undefined {
	try {
		const first = fs.readFileSync(path.join(folder, 'README.md'), 'utf8').split('\n')[0];
		return first.startsWith('# ') ? first.slice(2).trim() : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Creates a folder with a README describing the brief, as a git repository so
 * the agent's changes show as diffs.
 */
function createProject(workspaceDir: string, name: string, brief: string): IProject {
	const base = slugify(name) || 'project';
	let slug = base;
	for (let i = 2; fs.existsSync(path.join(workspaceDir, slug)); i++) {
		slug = `${base}-${i}`;
	}
	const folder = path.join(workspaceDir, slug);
	fs.mkdirSync(folder);
	fs.writeFileSync(path.join(folder, 'README.md'), `# ${name}\n${brief ? `\n${brief}\n` : ''}`);
	try {
		const git = (...args: string[]) => cp.execFileSync('git', args, { cwd: folder, stdio: 'ignore' });
		git('init', '-q');
		git('add', '-A');
		git('-c', 'user.name=Agent Console', '-c', 'user.email=agent-console@localhost', 'commit', '-q', '-m', 'Start project');
	} catch {
		// Without git the project still works; changes just are not shown as diffs.
	}
	return { name, folder: slug, path: folder, modified: Date.now() };
}

function slugify(value: string): string {
	return value.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 48);
}

//#endregion

function startDeveloperView(host: string, port: number, workspaceDir: string): void {
	const proc = cp.spawn(process.execPath, [path.join(__dirname, 'code-web.js'), '--host', host, '--port', String(port), '--browserType', 'none', workspaceDir], {
		cwd: APP_ROOT,
		stdio: 'ignore',
	});
	process.on('exit', () => proc.kill());
}

function expandHome(value: string): string {
	return value === '~' || value.startsWith('~/') ? path.join(os.homedir(), value.slice(1)) : value;
}

if (require.main === module) {
	main();
}

module.exports = { slugify, createProject, listProjects, KeyStore };
