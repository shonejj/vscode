/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { IExecRuntimeConfig, IRemoteRuntimeConfig } from './runtimes/remote.ts';

export interface IProject {
	readonly id: string;
	name: string;
	/** Folder name under the workspace root (local runtime). */
	readonly folder: string;
	agent: string;
	runtime: string;
	readonly createdAt: number;
	openedAt: number;
}

export interface ICustomAgent {
	readonly id: string;
	readonly name: string;
	readonly command: string;
	readonly args: readonly string[];
}

export interface ISettings {
	brandName: string;
	logoUrl: string;
	defaultRuntime: string;
	defaultAgent: string;
}

export interface IConsoleData {
	settings: ISettings;
	projects: IProject[];
	remotes: IRemoteRuntimeConfig[];
	scripts: IExecRuntimeConfig[];
	customAgents: ICustomAgent[];
}

function writeJson(file: string, value: unknown, mode: number): void {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value, undefined, '\t'), { mode });
	fs.renameSync(tmp, file);
	fs.chmodSync(file, mode);
}

/** Projects, settings and runtimes, in `<data>/console.json`. */
export class ConsoleStore {

	readonly data: IConsoleData;
	private readonly file: string;

	constructor(dataDir: string, defaults: ISettings) {
		this.file = path.join(dataDir, 'console.json');
		let loaded: Partial<IConsoleData> = {};
		try {
			loaded = JSON.parse(fs.readFileSync(this.file, 'utf8'));
		} catch {
			// First run.
		}
		this.data = {
			settings: { ...defaults, ...loaded.settings },
			projects: loaded.projects ?? [],
			remotes: loaded.remotes ?? [],
			scripts: loaded.scripts ?? [],
			customAgents: loaded.customAgents ?? [],
		};
	}

	project(id: string): IProject | undefined {
		return this.data.projects.find(p => p.id === id);
	}

	save(): void {
		writeJson(this.file, this.data, 0o600);
	}
}

/** API keys by environment variable name, in `<data>/keys.json` (mode 0600). Never sent to the browser. */
export class KeyStore {

	private readonly file: string;
	private keys: Record<string, string>;

	constructor(dataDir: string) {
		this.file = path.join(dataDir, 'keys.json');
		try {
			this.keys = JSON.parse(fs.readFileSync(this.file, 'utf8'));
		} catch {
			this.keys = {};
		}
	}

	names(): Set<string> {
		return new Set(Object.keys(this.keys));
	}

	set(env: string, value: string): void {
		this.keys[env] = value;
		writeJson(this.file, this.keys, 0o600);
	}

	delete(env: string): void {
		delete this.keys[env];
		writeJson(this.file, this.keys, 0o600);
	}

	pick(envNames: readonly string[]): Record<string, string> {
		const result: Record<string, string> = {};
		for (const name of envNames) {
			if (this.keys[name]) {
				result[name] = this.keys[name];
			}
		}
		return result;
	}
}
