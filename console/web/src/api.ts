/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** The router's HTTP API, as the console page sees it. */

export type BoxState = 'stopped' | 'starting' | 'running' | 'failed';

export interface IProject {
	id: string;
	name: string;
	folder: string;
	agent: string;
	runtime: string;
	createdAt: number;
	openedAt: number;
	state: BoxState;
	error?: string;
	location: string;
}

export interface IAgent {
	id: string;
	name: string;
	vendor: string;
	description: string;
	kind: 'engine' | 'acp';
	install?: string;
	homepage?: string;
	builtIn: boolean;
	custom: boolean;
	keys: string[];
	anyKey: boolean;
	keysReady: boolean;
	installedLocally: boolean;
}

export interface IKey {
	env: string;
	label: string;
	placeholder: string;
	saved: boolean;
}

export interface IRuntime {
	id: string;
	kind: 'local' | 'docker' | 'remote' | 'exec';
	label: string;
	description: string;
	available: boolean;
	detail: string;
}

export interface ISettings {
	brandName: string;
	logoUrl: string;
	defaultRuntime: string;
	defaultAgent: string;
}

export interface IConsoleState {
	product: { name: string; logoUrl: string };
	settings: ISettings;
	passwordProtected: boolean;
	projects: IProject[];
	agents: IAgent[];
	keys: IKey[];
	runtimes: IRuntime[];
	remotes: { id: string; name: string; url: string }[];
	scripts: { id: string; name: string; command: string }[];
	customAgents: { id: string; name: string; command: string; args: string[] }[];
}

export class ApiError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
	const response = await fetch(path, {
		method,
		headers: body === undefined ? undefined : { 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
		credentials: 'same-origin',
	});
	const value = await response.json().catch(() => ({}));
	if (!response.ok) {
		throw new ApiError(response.status, (value as { error?: string }).error ?? `The request failed (${response.status}).`);
	}
	return value as T;
}
