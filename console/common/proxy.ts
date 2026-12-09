/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * HTTP and WebSocket reverse proxying, shared by the router (browser → project box) and the
 * project box (router → engine or VS Code server). No dependencies beyond Node.
 */

import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import type { Duplex } from 'node:stream';

export interface IProxyTarget {
	/** Base URL of the upstream, such as `http://127.0.0.1:7700`. */
	readonly url: URL;
	/** Path and query to request upstream; defaults to the incoming one. */
	readonly path?: string;
	/** Headers to add or replace, such as an upstream token. */
	readonly headers?: Readonly<Record<string, string>>;
	/** Headers to drop from the incoming request. */
	readonly dropHeaders?: readonly string[];
	/** Keep X-Forwarded-Host/Proto from the request: only for requests from a trusted proxy (the router). */
	readonly keepForwarded?: boolean;
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function outgoingHeaders(req: http.IncomingMessage, target: IProxyTarget, keepUpgrade: boolean): http.OutgoingHttpHeaders {
	const headers: http.OutgoingHttpHeaders = {};
	const drop = new Set((target.dropHeaders ?? []).map(h => h.toLowerCase()));
	for (const [name, value] of Object.entries(req.headers)) {
		if (value === undefined || drop.has(name) || (!keepUpgrade && HOP_BY_HOP.has(name))) {
			continue;
		}
		headers[name] = value;
	}
	headers['host'] = target.url.host;
	const forwardedHost = target.keepForwarded ? req.headers['x-forwarded-host'] : undefined;
	const forwardedProto = target.keepForwarded ? req.headers['x-forwarded-proto'] : undefined;
	headers['x-forwarded-host'] = forwardedHost ?? req.headers.host ?? '';
	headers['x-forwarded-proto'] = forwardedProto ?? ((req.socket as tls.TLSSocket).encrypted ? 'https' : 'http');
	for (const [name, value] of Object.entries(target.headers ?? {})) {
		const existing = headers[name.toLowerCase()];
		headers[name.toLowerCase()] = name.toLowerCase() === 'cookie' && existing ? `${existing}; ${value}` : value;
	}
	return headers;
}

function requestPath(req: http.IncomingMessage, target: IProxyTarget): string {
	const base = target.url.pathname.replace(/\/$/, '');
	return base + (target.path ?? req.url ?? '/');
}

/** Forwards an HTTP request and streams the answer back. */
export function proxyRequest(req: http.IncomingMessage, res: http.ServerResponse, target: IProxyTarget): void {
	const client = target.url.protocol === 'https:' ? https : http;
	const upstream = client.request({
		protocol: target.url.protocol,
		hostname: target.url.hostname,
		port: target.url.port || (target.url.protocol === 'https:' ? 443 : 80),
		method: req.method,
		path: requestPath(req, target),
		headers: outgoingHeaders(req, target, false),
	}, upstreamRes => {
		const headers: http.OutgoingHttpHeaders = {};
		for (const [name, value] of Object.entries(upstreamRes.headers)) {
			if (value !== undefined && !HOP_BY_HOP.has(name)) {
				headers[name] = value;
			}
		}
		res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, headers);
		upstreamRes.pipe(res);
	});
	upstream.on('error', error => {
		if (!res.headersSent) {
			res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
		}
		res.end(`The project is not reachable: ${error.message}`);
	});
	req.pipe(upstream);
}

/** Forwards a WebSocket (or any HTTP upgrade) and pipes both directions. */
export function proxyUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, target: IProxyTarget): void {
	const secure = target.url.protocol === 'https:' || target.url.protocol === 'wss:';
	const port = Number(target.url.port || (secure ? 443 : 80));
	const upstream: net.Socket = secure
		? tls.connect({ host: target.url.hostname, port, servername: target.url.hostname })
		: net.connect({ host: target.url.hostname, port });
	const fail = () => {
		socket.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n');
		upstream.destroy();
	};
	upstream.once(secure ? 'secureConnect' : 'connect', () => {
		upstream.off('error', fail);
		upstream.on('error', () => socket.destroy());
		socket.on('error', () => upstream.destroy());
		const headers = outgoingHeaders(req, target, true);
		let head1 = `${req.method} ${requestPath(req, target)} HTTP/1.1\r\n`;
		for (const [name, value] of Object.entries(headers)) {
			for (const v of Array.isArray(value) ? value : [value]) {
				head1 += `${name}: ${v}\r\n`;
			}
		}
		upstream.write(head1 + '\r\n');
		if (head.length) {
			upstream.write(head);
		}
		upstream.pipe(socket);
		socket.pipe(upstream);
	});
	upstream.once('error', fail);
}

/** Resolves once `url` answers HTTP (any status), or rejects after `timeoutMs`. */
export async function waitForHttp(url: string, timeoutMs: number, headers?: Record<string, string>): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastError = '';
	while (Date.now() < deadline) {
		try {
			const res = await fetch(url, { headers, signal: AbortSignal.timeout(2000) });
			await res.body?.cancel();
			if (res.status < 500) {
				return;
			}
			lastError = `HTTP ${res.status}`;
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
		await new Promise(resolve => setTimeout(resolve, 250));
	}
	throw new Error(`${url} did not answer in ${Math.round(timeoutMs / 1000)}s (${lastError})`);
}
