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
const zlib = require('zlib');
const minimist = require('minimist');

const APP_ROOT = path.join(__dirname, '..');
const AGENT_HOST_MAIN = path.join(APP_ROOT, 'out', 'vs', 'platform', 'agentHost', 'node', 'agentHostServerMain.js');
const CODEX_CLI = path.join(APP_ROOT, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
const API_PREFIX = '/api/agent-console/';
/** The bundled console that `agent-console.sh` builds: one script and one stylesheet instead of thousands of modules. */
const BUNDLE_OUT = 'out-agent-console';
const BUNDLE_ENTRY = 'vs/sessions/sessions.web.main.internal';
const STATIC_ROOTS = ['out', BUNDLE_OUT, 'node_modules', 'extensions', 'resources', '.build'];
/** Text assets worth compressing; fonts, images and source maps are sent as they are. */
const COMPRESSIBLE = new Set(['.js', '.mjs', '.css', '.html', '.json', '.svg', '.wasm', '.ttf']);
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
	readonly keys: KeyStore;
	readonly agentHost: AgentHostProcess;
	readonly demo: boolean;
	/** The folder the console's code is served from: {@link BUNDLE_OUT}, or `out` when serving the sources unbundled. */
	readonly outDir: string;
	/** Whether {@link outDir} is the bundle. */
	readonly bundled: boolean;
	/** Host names the console answers to (see {@link isAllowedHost}). */
	readonly allowedHosts: ReadonlySet<string>;
	readonly developerPort: number | undefined;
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
		'  --allowed-host <name>  Another host name the console answers to, such as a server name (repeatable).',
		'  --dev                  Serve the unbundled sources from out/ (for working on the console itself).',
	].join('\n'));
}

async function main() {
	const args = minimist(process.argv.slice(2), {
		boolean: ['help', 'demo', 'open', 'developer-view', 'dev'],
		string: ['host', 'port', 'workspace', 'data', 'name', 'allowed-host'],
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

	const bundled = !args.dev && fs.existsSync(path.join(APP_ROOT, BUNDLE_OUT, `${BUNDLE_ENTRY}.js`));
	if (!bundled && !args.dev) {
		console.log('  The console is not bundled yet, so it loads slowly. Run ./scripts/agent-console.sh --build to bundle it.');
	}
	const outDir = bundled ? BUNDLE_OUT : 'out';
	const extraHosts = ([] as string[]).concat(args['allowed-host'] ?? [], (process.env['AGENT_CONSOLE_ALLOWED_HOSTS'] ?? '').split(','));
	const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]', ...(host === '0.0.0.0' ? [] : [host]), ...extraHosts]
		.map(name => name.trim().toLowerCase()).filter(Boolean));
	const context: IConsoleContext = {
		host, port, browserHost, productName, apiToken, agentHostToken, agentHostPort,
		workspaceDir, keys, agentHost, demo: !!args.demo,
		outDir, bundled, allowedHosts, developerPort: developerViewUrl ? developerPort : undefined,
	};
	if (bundled) {
		// Compress the bundle now, so the first page load does not wait for it.
		for (const file of [`${BUNDLE_ENTRY}.js`, `${BUNDLE_ENTRY}.css`]) {
			getCompressed(path.join(APP_ROOT, BUNDLE_OUT, file), 'gzip').catch(() => { /* compressed on request instead */ });
		}
	}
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
		res.end(getConsoleHTML(ctx, req.headers.host!));
		return;
	}

	if (url.pathname.startsWith(API_PREFIX)) {
		await handleApi(req, res, url.pathname.slice(API_PREFIX.length), ctx);
		return;
	}

	serveStatic(req, url.pathname, res);
}

/**
 * Accepts only the names this server was started for, so a web page on
 * another site cannot reach it through a rebound DNS name.
 */
function isAllowedHost(hostHeader: string | undefined, ctx: IConsoleContext): boolean {
	const hostname = parseHostname(hostHeader);
	return !!hostname && ctx.allowedHosts.has(hostname);
}

/** The host name of a Host header (`[::1]` for IPv6), or undefined when it is not one. */
function parseHostname(hostHeader: string | undefined): string | undefined {
	if (!hostHeader) {
		return undefined;
	}
	try {
		return new URL(`http://${hostHeader}`).hostname.toLowerCase();
	} catch {
		return undefined;
	}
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

function serveStatic(req: IncomingMessage, pathname: string, res: ServerResponse): void {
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
		// Revalidated on every load: unchanged files cost a 304, and a rebuild is picked up at once.
		const etag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
		const headers: Record<string, string> = { 'Content-Type': contentType(filePath), 'Cache-Control': 'no-cache', 'ETag': etag };
		if (req.headers['if-none-match'] === etag) {
			res.writeHead(304, headers);
			res.end();
			return;
		}
		const encoding = COMPRESSIBLE.has(path.extname(filePath)) && stat.size > 1024 ? pickEncoding(req.headers['accept-encoding']) : undefined;
		if (!encoding) {
			res.writeHead(200, { ...headers, 'Content-Length': String(stat.size) });
			fs.createReadStream(filePath).pipe(res);
			return;
		}
		getCompressed(filePath, encoding).then(body => {
			res.writeHead(200, { ...headers, 'Content-Encoding': encoding, 'Content-Length': String(body.length), 'Vary': 'Accept-Encoding' });
			res.end(body);
		}, () => {
			res.writeHead(500);
			res.end();
		});
	});
}

type Encoding = 'br' | 'gzip';

function pickEncoding(acceptEncoding: string | string[] | undefined): Encoding | undefined {
	const accepted = String(acceptEncoding ?? '');
	return /\bbr\b/.test(accepted) ? 'br' : /\bgzip\b/.test(accepted) ? 'gzip' : undefined;
}

/** Compressed files, kept until the file changes. */
const compressedCache = new Map<string, { readonly mtimeMs: number; readonly body: Promise<Buffer> }>();

function getCompressed(filePath: string, encoding: Encoding): Promise<Buffer> {
	const key = `${encoding}:${filePath}`;
	const mtimeMs = fs.statSync(filePath).mtimeMs;
	const cached = compressedCache.get(key);
	if (cached && cached.mtimeMs === mtimeMs) {
		return cached.body;
	}
	const body = fs.promises.readFile(filePath).then((data: Buffer) => new Promise<Buffer>((resolve, reject) => {
		const done = (err: Error | null, result: Buffer) => err ? reject(err) : resolve(result);
		if (encoding === 'br') {
			// Quality 5 compresses about as fast as gzip and noticeably smaller.
			zlib.brotliCompress(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length } }, done);
		} else {
			zlib.gzip(data, { level: 6 }, done);
		}
	}));
	compressedCache.set(key, { mtimeMs, body });
	body.catch(() => compressedCache.delete(key));
	return body;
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

const cssImportsCache = new Map<string, Record<string, string>>();

/** Unbundled sources: an import map that turns each module's stylesheet import into a stylesheet load. */
function getCssImports(fileRoot: string): Record<string, string> {
	const cached = cssImportsCache.get(fileRoot);
	if (cached) {
		return cached;
	}
	const imports: Record<string, string> = {};
	cssImportsCache.set(fileRoot, imports);
	for (const cssModule of collectCssFiles(path.join(APP_ROOT, 'out'), '')) {
		const cssUrl = `${fileRoot}/${cssModule}`;
		const jsSrc = `globalThis._VSCODE_CSS_LOAD('${cssUrl}');\n`;
		imports[cssUrl] = `data:application/javascript;base64,${Buffer.from(jsSrc).toString('base64')}`;
	}
	return imports;
}

/**
 * The console page. Its URLs use the host the browser asked for, so it also works
 * behind a port mapping (Docker) or under a server name given with --allowed-host.
 */
function getConsoleHTML(ctx: IConsoleContext, hostHeader: string): string {
	const hostname = parseHostname(hostHeader)!;
	const fileRoot = `http://${hostHeader}/${ctx.outDir}`;
	const cssImports = ctx.bundled ? undefined : getCssImports(fileRoot);
	const developerViewUrl = ctx.developerPort ? `http://${hostname}:${ctx.developerPort}/` : undefined;

	const agentHostAddress = `${hostname}:${ctx.agentHostPort}`;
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
				developerViewUrl,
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
	${cssImports
			? `<script type="importmap">\n${JSON.stringify({ imports: cssImports }, null, 2)}\n\t</script>`
			: `<link rel="modulepreload" href="${fileRoot}/${BUNDLE_ENTRY}.js" />\n\t<link rel="stylesheet" href="${fileRoot}/${BUNDLE_ENTRY}.css" />`}
</head>
<body aria-label="">
	<script type="module">
		import { create } from '${fileRoot}/${BUNDLE_ENTRY}.js';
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
			// Its connection token stays out of the log.
			proc.stderr?.on('data', (data: Buffer) => process.stderr.write(data.toString().replace(/tkn=[^\s&]+/g, 'tkn=<hidden>')));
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
