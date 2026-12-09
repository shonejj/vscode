/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * Agent Console router: everything on one port.
 *
 *   /                    the console (console/web)
 *   /api/…               projects, agents, keys, runtimes, settings
 *   /p/<id>/ahp          WebSocket to the project's agent engine
 *   /p/<id>/code/…       VS Code for the project
 *
 * Each project runs in its own box (console/runtime/box.ts), started by a runtime adapter:
 * on this machine, in a container, or anywhere else. The router starts a project's box when
 * the project is opened and adds the box token to every request it forwards; the browser
 * never sees a token or a key.
 */

import * as cp from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as zlib from 'node:zlib';
import { AGENT_CATALOG, allKeys, hasRequiredKeys, type IAgentCatalogEntry, type IBoxAgent } from '../common/agents.ts';
import { proxyRequest, proxyUpgrade } from '../common/proxy.ts';
import { DockerRuntime } from './runtimes/docker.ts';
import { LocalRuntime } from './runtimes/local.ts';
import { ExecRuntime, RemoteRuntime } from './runtimes/remote.ts';
import type { IBoxEndpoint, IRuntimeAdapter } from './runtimes/runtime.ts';
import { ConsoleStore, KeyStore, type ICustomAgent, type IProject } from './store.ts';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEB_DIST = path.join(APP_ROOT, 'console', 'web', 'dist');
const MAX_BODY = 64 * 1024;

//#region Options

const { values: args } = parseArgs({
	options: {
		port: { type: 'string', default: process.env.AGENT_CONSOLE_PORT ?? '8080' },
		host: { type: 'string', default: process.env.AGENT_CONSOLE_HOST ?? '127.0.0.1' },
		data: { type: 'string', default: process.env.AGENT_CONSOLE_HOME || path.join(os.homedir(), '.agent-console') },
		workspace: { type: 'string', default: process.env.AGENT_CONSOLE_WORKSPACE ?? path.join(os.homedir(), 'AgentConsole') },
		'box-image': { type: 'string', default: process.env.AGENT_CONSOLE_BOX_IMAGE ?? 'agent-console-box' },
		'allowed-host': { type: 'string', multiple: true, default: [] },
		password: { type: 'string', default: process.env.AGENT_CONSOLE_PASSWORD ?? '' },
		name: { type: 'string', default: process.env.AGENT_CONSOLE_NAME ?? 'Agent Console' },
		open: { type: 'boolean', default: true },
		'no-open': { type: 'boolean', default: false },
		help: { type: 'boolean', default: false },
	},
	allowPositionals: false,
});

if (args.help) {
	console.log(`Usage: ./scripts/agent-console.sh [options]

  --port <port>            Port for everything (default 8080)
  --host <address>         Address to listen on (default 127.0.0.1)
  --allowed-host <name>    Another host name to answer to, such as a server name (repeatable)
  --password <password>    Ask for this password before showing the console (AGENT_CONSOLE_PASSWORD)
  --data <folder>          Where projects, settings and keys are kept (default ~/.agent-console)
  --workspace <folder>     Where project folders are created (default ~/AgentConsole)
  --box-image <image>      Image for projects that run in Docker (default agent-console-box)
  --name <name>            Product name (default "Agent Console")
  --no-open                Do not open a browser

Environment: AGENT_CONSOLE_PORT, _HOST, _HOME, _WORKSPACE, _BOX_IMAGE, _PASSWORD, _NAME,
_ALLOWED_HOSTS (comma separated) and _DEFAULT_RUNTIME (local or docker) set the same things.`);
	process.exit(0);
}

const port = Number(args.port);
const bindHost = args.host!;
const dataDir = path.resolve(args.data!);
const workspaceRoot = path.resolve(args.workspace!);
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceRoot, { recursive: true });

const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]', ...(args['allowed-host'] ?? []), ...(process.env.AGENT_CONSOLE_ALLOWED_HOSTS ?? '').split(',').map(h => h.trim()).filter(Boolean)]);
if (bindHost !== '0.0.0.0' && bindHost !== '::') {
	allowedHosts.add(bindHost);
}

const store = new ConsoleStore(dataDir, { brandName: args.name!, logoUrl: '', defaultRuntime: process.env.AGENT_CONSOLE_DEFAULT_RUNTIME || 'local', defaultAgent: 'demo' });
const keys = new KeyStore(dataDir);

//#endregion

//#region Runtimes and agents

const localRuntime = new LocalRuntime(workspaceRoot, path.join(dataDir, 'projects'), id => store.project(id)?.folder ?? id);
const dockerRuntime = new DockerRuntime(args['box-image']!);

function runtimes(): IRuntimeAdapter[] {
	return [
		localRuntime,
		dockerRuntime,
		...store.data.remotes.map(r => new RemoteRuntime(r)),
		...store.data.scripts.map(s => new ExecRuntime(s)),
	];
}

function runtimeById(id: string): IRuntimeAdapter | undefined {
	return runtimes().find(r => r.id === id);
}

function agents(): IAgentCatalogEntry[] {
	return [
		...AGENT_CATALOG,
		...store.data.customAgents.map((a: ICustomAgent): IAgentCatalogEntry => ({
			id: a.id, name: a.name, vendor: 'Custom', kind: 'acp', command: a.command, args: a.args,
			description: `Runs \`${[a.command, ...a.args].join(' ')}\` (Agent Client Protocol).`, keys: allKeys(), anyKey: true, custom: true,
		})),
	];
}

function boxAgent(agent: IAgentCatalogEntry): IBoxAgent {
	return { id: agent.id, name: agent.name, kind: agent.kind, command: agent.command, args: agent.args };
}

//#endregion

//#region Project boxes

type BoxState = 'stopped' | 'starting' | 'running' | 'failed';

interface IBox {
	state: BoxState;
	error?: string;
	endpoint?: IBoxEndpoint;
	starting?: Promise<IBoxEndpoint>;
	runtime?: IRuntimeAdapter;
}

const boxes = new Map<string, IBox>();

function boxOf(projectId: string): IBox {
	let box = boxes.get(projectId);
	if (!box) {
		box = { state: 'stopped' };
		boxes.set(projectId, box);
	}
	return box;
}

function ensureBox(project: IProject): Promise<IBoxEndpoint> {
	const box = boxOf(project.id);
	if (box.state === 'running' && box.endpoint) {
		return Promise.resolve(box.endpoint);
	}
	if (box.starting) {
		return box.starting;
	}
	const runtime = runtimeById(project.runtime);
	const agent = agents().find(a => a.id === project.agent);
	if (!runtime || !agent) {
		box.state = 'failed';
		box.error = !runtime ? `The runtime "${project.runtime}" no longer exists.` : `The agent "${project.agent}" no longer exists.`;
		return Promise.reject(new Error(box.error));
	}
	box.state = 'starting';
	box.error = undefined;
	box.runtime = runtime;
	box.starting = runtime.start({
		projectId: project.id,
		projectName: project.name,
		agent: boxAgent(agent),
		keys: keys.pick(agent.keys.map(k => k.env)),
		token: crypto.randomBytes(24).toString('hex'),
		basePath: `/p/${project.id}`,
	}).then(endpoint => {
		box.state = 'running';
		box.endpoint = endpoint;
		return endpoint;
	}, (error: unknown) => {
		box.state = 'failed';
		box.error = error instanceof Error ? error.message : String(error);
		throw error;
	}).finally(() => box.starting = undefined);
	return box.starting;
}

async function stopBox(project: IProject): Promise<void> {
	const box = boxOf(project.id);
	await (box.runtime ?? runtimeById(project.runtime))?.stop(project.id);
	box.state = 'stopped';
	box.endpoint = undefined;
	box.error = undefined;
}

function boxHeaders(project: IProject, endpoint: IBoxEndpoint): Record<string, string> {
	return { 'x-agent-console-box-token': endpoint.token, 'x-agent-console-base-path': `/p/${project.id}` };
}

//#endregion

//#region Sign-in (optional password)

const sessionSecret = crypto.randomBytes(32);
const SESSION_COOKIE = 'agent_console_session';

function sessionValue(): string {
	return crypto.createHmac('sha256', sessionSecret).update(args.password!).digest('hex');
}

function signedIn(req: http.IncomingMessage): boolean {
	if (!args.password) {
		return true;
	}
	const cookie = req.headers.cookie ?? '';
	const value = cookie.split(';').map(c => c.trim()).find(c => c.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1) ?? '';
	const expected = sessionValue();
	return value.length === expected.length && crypto.timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}

//#endregion

//#region HTTP helpers

class HttpError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

function hostnameOf(hostHeader: string | undefined): string {
	try {
		return new URL(`http://${hostHeader ?? ''}`).hostname;
	} catch {
		return '';
	}
}

/** Only answer to known host names, against DNS rebinding. */
function allowedHost(req: http.IncomingMessage): boolean {
	const hostname = hostnameOf(req.headers.host);
	return allowedHosts.has(hostname) || allowedHosts.has(`[${hostname}]`) || hostname.endsWith('.localhost');
}

/** Requests that change something, and WebSockets, must come from the console's own page. */
function sameOrigin(req: http.IncomingMessage): boolean {
	const origin = req.headers.origin;
	if (!origin) {
		return true;
	}
	try {
		return new URL(origin).host === req.headers.host;
	} catch {
		return false;
	}
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
	res.end(JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY) {
			throw new HttpError(413, 'Request too large.');
		}
		chunks.push(chunk as Buffer);
	}
	if (!chunks.length) {
		return {};
	}
	try {
		const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		return value && typeof value === 'object' ? value : {};
	} catch {
		throw new HttpError(400, 'The request is not valid JSON.');
	}
}

function text(value: unknown, field: string, max = 200): string {
	if (typeof value !== 'string' || !value.trim()) {
		throw new HttpError(400, `${field} is required.`);
	}
	if (value.length > max) {
		throw new HttpError(400, `${field} is too long.`);
	}
	return value.trim();
}

function newId(): string {
	return crypto.randomBytes(6).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, 'x');
}

function slugify(name: string): string {
	return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'project';
}

function uniqueFolder(name: string): string {
	const base = slugify(name);
	let folder = base;
	for (let i = 2; store.data.projects.some(p => p.folder === folder) || fs.existsSync(path.join(workspaceRoot, folder)); i++) {
		folder = `${base}-${i}`;
	}
	return folder;
}

//#endregion

//#region API

async function describeState() {
	const savedKeys = keys.names();
	const runtimeList = await Promise.all(runtimes().map(async r => ({ id: r.id, kind: r.kind, label: r.label, description: r.description, ...(await r.availability()) })));
	return {
		product: { name: store.data.settings.brandName, logoUrl: store.data.settings.logoUrl },
		settings: store.data.settings,
		passwordProtected: !!args.password,
		projects: [...store.data.projects].sort((a, b) => b.openedAt - a.openedAt).map(p => {
			const box = boxOf(p.id);
			return { ...p, state: box.state, error: box.error, location: runtimeById(p.runtime)?.describeLocation(p.id) ?? '' };
		}),
		agents: agents().map(a => ({
			id: a.id, name: a.name, vendor: a.vendor, description: a.description, kind: a.kind, install: a.install, homepage: a.homepage,
			builtIn: !!a.builtIn, custom: !!a.custom,
			keys: a.keys.map(k => k.env), anyKey: !!a.anyKey,
			keysReady: hasRequiredKeys(a, savedKeys),
			installedLocally: a.kind === 'engine' || a.builtIn ? true : LocalRuntime.hasCommand(a.command ?? a.id),
		})),
		keys: allKeys().map(k => ({ ...k, saved: savedKeys.has(k.env) })),
		runtimes: runtimeList,
		remotes: store.data.remotes.map(r => ({ id: r.id, name: r.name, url: r.url })),
		scripts: store.data.scripts,
		customAgents: store.data.customAgents,
	};
}

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
	const method = req.method ?? 'GET';
	if (method !== 'GET' && !sameOrigin(req)) {
		throw new HttpError(403, 'Cross-site request refused.');
	}
	if (pathname === '/api/login' && method === 'POST') {
		const body = await readJson(req);
		const given = Buffer.from(String(body.password ?? ''));
		const expected = Buffer.from(args.password!);
		if (!args.password || (given.length === expected.length && crypto.timingSafeEqual(given, expected))) {
			return sendJson(res, 200, { ok: true }, { 'set-cookie': `${SESSION_COOKIE}=${sessionValue()}; HttpOnly; SameSite=Strict; Path=/` });
		}
		await new Promise(resolve => setTimeout(resolve, 500));
		throw new HttpError(401, 'That password is not right.');
	}
	if (!signedIn(req)) {
		throw new HttpError(401, 'Sign in first.');
	}
	if (pathname === '/api/state' && method === 'GET') {
		return sendJson(res, 200, await describeState());
	}

	// Projects
	if (pathname === '/api/projects' && method === 'POST') {
		const body = await readJson(req);
		const name = text(body.name, 'Name', 80);
		const agentId = text(body.agent ?? store.data.settings.defaultAgent, 'Agent', 40);
		const runtimeId = text(body.runtime ?? store.data.settings.defaultRuntime, 'Runtime', 80);
		if (!agents().some(a => a.id === agentId)) {
			throw new HttpError(400, 'Unknown agent.');
		}
		if (!runtimeById(runtimeId)) {
			throw new HttpError(400, 'Unknown runtime.');
		}
		const project: IProject = { id: newId(), name, folder: uniqueFolder(name), agent: agentId, runtime: runtimeId, createdAt: Date.now(), openedAt: Date.now() };
		if (runtimeId === 'local') {
			fs.mkdirSync(path.join(workspaceRoot, project.folder), { recursive: true });
		}
		store.data.projects.push(project);
		store.save();
		return sendJson(res, 201, project);
	}
	const projectMatch = /^\/api\/projects\/([a-z0-9]+)(\/(start|stop|open))?$/.exec(pathname);
	if (projectMatch) {
		const project = store.project(projectMatch[1]);
		if (!project) {
			throw new HttpError(404, 'No such project.');
		}
		const action = projectMatch[3];
		if (action === 'start' && method === 'POST') {
			const endpoint = await ensureBox(project);
			const health = await fetch(`${endpoint.url.replace(/\/$/, '')}/health`, { headers: { 'x-agent-console-box-token': endpoint.token } })
				.then(r => r.json() as Promise<{ workspace?: string; agent?: string }>, () => ({ workspace: undefined, agent: undefined }));
			return sendJson(res, 200, { state: boxOf(project.id).state, workspace: health.workspace, agent: health.agent });
		}
		if (action === 'stop' && method === 'POST') {
			await stopBox(project);
			return sendJson(res, 200, { state: 'stopped' });
		}
		if (action === 'open' && method === 'POST') {
			project.openedAt = Date.now();
			store.save();
			return sendJson(res, 200, { ok: true });
		}
		if (!action && method === 'PATCH') {
			const body = await readJson(req);
			let restart = false;
			if (body.name !== undefined) {
				project.name = text(body.name, 'Name', 80);
			}
			if (body.agent !== undefined && body.agent !== project.agent) {
				if (!agents().some(a => a.id === body.agent)) {
					throw new HttpError(400, 'Unknown agent.');
				}
				project.agent = String(body.agent);
				restart = true;
			}
			store.save();
			if (restart && boxOf(project.id).state !== 'stopped') {
				await stopBox(project);
			}
			return sendJson(res, 200, project);
		}
		if (!action && method === 'DELETE') {
			await stopBox(project).catch(() => undefined);
			await runtimeById(project.runtime)?.remove(project.id).catch(() => undefined);
			store.data.projects = store.data.projects.filter(p => p.id !== project.id);
			store.save();
			boxes.delete(project.id);
			return sendJson(res, 200, { ok: true });
		}
	}

	// Keys
	const keyMatch = /^\/api\/keys\/([A-Z][A-Z0-9_]{1,63})$/.exec(pathname);
	if (keyMatch) {
		if (!allKeys().some(k => k.env === keyMatch[1])) {
			throw new HttpError(400, 'Unknown key.');
		}
		if (method === 'PUT') {
			const value = text((await readJson(req)).value, 'Key', 4096);
			keys.set(keyMatch[1], value);
			return sendJson(res, 200, { ok: true });
		}
		if (method === 'DELETE') {
			keys.delete(keyMatch[1]);
			return sendJson(res, 200, { ok: true });
		}
	}

	// Settings
	if (pathname === '/api/settings' && method === 'PUT') {
		const body = await readJson(req);
		const settings = store.data.settings;
		if (body.brandName !== undefined) {
			settings.brandName = text(body.brandName, 'Name', 60);
		}
		if (body.logoUrl !== undefined) {
			const logoUrl = String(body.logoUrl).trim();
			if (logoUrl && !/^(https:\/\/|data:image\/)/.test(logoUrl)) {
				throw new HttpError(400, 'The logo must be an https:// address or an image data URL.');
			}
			settings.logoUrl = logoUrl;
		}
		if (body.defaultRuntime !== undefined && runtimeById(String(body.defaultRuntime))) {
			settings.defaultRuntime = String(body.defaultRuntime);
		}
		if (body.defaultAgent !== undefined && agents().some(a => a.id === body.defaultAgent)) {
			settings.defaultAgent = String(body.defaultAgent);
		}
		store.save();
		return sendJson(res, 200, settings);
	}

	// Runtimes: remote boxes and provisioning scripts
	if (pathname === '/api/runtimes/remote' && method === 'POST') {
		const body = await readJson(req);
		const url = text(body.url, 'URL', 500);
		if (!/^https?:\/\//.test(url)) {
			throw new HttpError(400, 'The URL must start with http:// or https://.');
		}
		store.data.remotes.push({ id: newId(), name: text(body.name, 'Name', 60), url, token: text(body.token, 'Token', 500) });
		store.save();
		return sendJson(res, 201, { ok: true });
	}
	if (pathname === '/api/runtimes/script' && method === 'POST') {
		const body = await readJson(req);
		store.data.scripts.push({ id: newId(), name: text(body.name, 'Name', 60), command: text(body.command, 'Command', 500) });
		store.save();
		return sendJson(res, 201, { ok: true });
	}
	const runtimeMatch = /^\/api\/runtimes\/(remote|script)\/([a-z0-9]+)$/.exec(pathname);
	if (runtimeMatch && method === 'DELETE') {
		const [, kind, id] = runtimeMatch;
		if (kind === 'remote') {
			store.data.remotes = store.data.remotes.filter(r => r.id !== id);
		} else {
			store.data.scripts = store.data.scripts.filter(s => s.id !== id);
		}
		store.save();
		return sendJson(res, 200, { ok: true });
	}

	// Custom ACP agents
	if (pathname === '/api/agents' && method === 'POST') {
		const body = await readJson(req);
		const name = text(body.name, 'Name', 60);
		const commandLine = text(body.command, 'Command', 500).split(/\s+/);
		const id = slugify(String(body.id ?? name)).slice(0, 40);
		if (agents().some(a => a.id === id)) {
			throw new HttpError(400, 'An agent with that name already exists.');
		}
		store.data.customAgents.push({ id, name, command: commandLine[0], args: commandLine.slice(1) });
		store.save();
		return sendJson(res, 201, { ok: true });
	}
	const agentMatch = /^\/api\/agents\/([a-z0-9-]+)$/.exec(pathname);
	if (agentMatch && method === 'DELETE') {
		store.data.customAgents = store.data.customAgents.filter(a => a.id !== agentMatch[1]);
		store.save();
		return sendJson(res, 200, { ok: true });
	}

	throw new HttpError(404, 'Not found.');
}

//#endregion

//#region Static files

const MIME: Record<string, string> = {
	'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
	'.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.map': 'application/json', '.woff2': 'font/woff2',
};
const gzipCache = new Map<string, { mtime: number; body: Buffer }>();

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
	const relative = pathname === '/' || !path.extname(pathname) ? 'index.html' : pathname.slice(1);
	const file = path.join(WEB_DIST, path.normalize(relative));
	if (!file.startsWith(WEB_DIST + path.sep)) {
		res.writeHead(403).end();
		return;
	}
	let stat: fs.Stats;
	try {
		stat = fs.statSync(file);
	} catch {
		res.writeHead(relative === 'index.html' ? 503 : 404, { 'content-type': 'text/plain; charset=utf-8' });
		res.end(relative === 'index.html' ? 'The console is not built yet: run ./scripts/agent-console.sh' : 'Not found');
		return;
	}
	const etag = `"${stat.size.toString(36)}-${stat.mtimeMs.toString(36)}"`;
	const headers: Record<string, string> = {
		'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
		'cache-control': 'no-cache',
		etag,
		'x-content-type-options': 'nosniff',
	};
	if (relative === 'index.html') {
		headers['content-security-policy'] = "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; frame-src 'self'; frame-ancestors 'self'";
	}
	if (req.headers['if-none-match'] === etag) {
		res.writeHead(304, headers).end();
		return;
	}
	const compressible = /\.(js|css|html|svg|map)$/.test(file);
	if (compressible && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
		let cached = gzipCache.get(file);
		if (!cached || cached.mtime !== stat.mtimeMs) {
			cached = { mtime: stat.mtimeMs, body: zlib.gzipSync(fs.readFileSync(file), { level: 6 }) };
			gzipCache.set(file, cached);
		}
		res.writeHead(200, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' });
		res.end(cached.body);
		return;
	}
	res.writeHead(200, headers);
	fs.createReadStream(file).pipe(res);
}

//#endregion

//#region Server

const PROJECT_PATH = /^\/p\/([a-z0-9]+)(\/.*)?$/;

const server = http.createServer(async (req, res) => {
	if (!allowedHost(req)) {
		res.writeHead(421, { 'content-type': 'text/plain' }).end('Unknown host name. Start the console with --allowed-host <name>.');
		return;
	}
	const pathname = new URL(req.url ?? '/', 'http://x').pathname;
	try {
		if (pathname.startsWith('/api/')) {
			await handleApi(req, res, pathname);
			return;
		}
		const projectPath = PROJECT_PATH.exec(pathname);
		if (projectPath) {
			if (!signedIn(req)) {
				throw new HttpError(401, 'Sign in first.');
			}
			const project = store.project(projectPath[1]);
			if (!project || !(projectPath[2] ?? '').startsWith('/code')) {
				throw new HttpError(404, 'Not found.');
			}
			const endpoint = await ensureBox(project);
			proxyRequest(req, res, { url: new URL(endpoint.url), headers: boxHeaders(project, endpoint), dropHeaders: ['cookie'] });
			return;
		}
		serveStatic(req, res, pathname);
	} catch (error) {
		const status = error instanceof HttpError ? error.status : 500;
		if (!res.headersSent) {
			sendJson(res, status, { error: error instanceof Error ? error.message : String(error) });
		}
	}
});

server.on('upgrade', async (req, socket, head) => {
	const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\n\r\n`);
	if (!allowedHost(req) || !sameOrigin(req)) {
		return refuse('403 Forbidden');
	}
	if (!signedIn(req)) {
		return refuse('401 Unauthorized');
	}
	const pathname = new URL(req.url ?? '/', 'http://x').pathname;
	const projectPath = PROJECT_PATH.exec(pathname);
	const project = projectPath ? store.project(projectPath[1]) : undefined;
	if (!project) {
		return refuse('404 Not Found');
	}
	try {
		const endpoint = await ensureBox(project);
		const rest = projectPath![2] ?? '';
		if (rest === '/ahp') {
			proxyUpgrade(req, socket, head, { url: new URL(endpoint.url), path: '/ahp', headers: boxHeaders(project, endpoint), dropHeaders: ['cookie'] });
		} else if (rest.startsWith('/code')) {
			proxyUpgrade(req, socket, head, { url: new URL(endpoint.url), headers: boxHeaders(project, endpoint), dropHeaders: ['cookie'] });
		} else {
			refuse('404 Not Found');
		}
	} catch {
		refuse('502 Bad Gateway');
	}
});

function shutdown(): void {
	localRuntime.stopAll();
	process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(port, bindHost, () => {
	const shownHost = bindHost === '0.0.0.0' || bindHost === '::' ? 'localhost' : bindHost;
	const url = `http://${shownHost}:${port}/`;
	console.log(`\n  ${store.data.settings.brandName} is running at ${url}`);
	console.log(`  Project folders: ${workspaceRoot}\n`);
	if (args.open && !args['no-open'] && (process.platform !== 'linux' || process.env.DISPLAY)) {
		const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
		cp.spawn(opener, [url], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
	}
});

//#endregion
