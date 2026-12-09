/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * Runtime adapters decide where a project's box runs. The router only ever talks to a box by
 * URL and token, so adding a place to run projects means adding an adapter:
 *
 *   local    a process on the machine the router runs on
 *   docker   one container per project
 *   remote   a box someone already runs elsewhere (a VM, a microVM, another cloud)
 *   exec     a script that starts and stops boxes anywhere (AWS, Fly, Firecracker, SSH, …)
 */

import type { IBoxAgent } from '../../common/agents.ts';

/** What a box needs to start. */
export interface IBoxSpec {
	readonly projectId: string;
	readonly projectName: string;
	readonly agent: IBoxAgent;
	/** The agent's keys, by environment variable name. */
	readonly keys: Readonly<Record<string, string>>;
	/** Shared secret the router presents on every request to the box. */
	readonly token: string;
	/** Public path of the project, such as `/p/abc123`; VS Code is served under `<basePath>/code`. */
	readonly basePath: string;
}

/** Where a started box answers. */
export interface IBoxEndpoint {
	/** Base URL of the box, such as `http://127.0.0.1:41234`. */
	readonly url: string;
	/** The token to present; adapters that do not start the box report the box's own token. */
	readonly token: string;
}

export interface IRuntimeAvailability {
	readonly available: boolean;
	readonly detail: string;
}

export interface IRuntimeAdapter {
	/** Stable id stored with each project, such as `local`, `docker` or `remote:staging`. */
	readonly id: string;
	readonly kind: 'local' | 'docker' | 'remote' | 'exec';
	readonly label: string;
	readonly description: string;
	availability(): Promise<IRuntimeAvailability>;
	start(spec: IBoxSpec): Promise<IBoxEndpoint>;
	stop(projectId: string): Promise<void>;
	/** Removes what the runtime keeps for a project (its folder or volumes). */
	remove(projectId: string): Promise<void>;
	/** Where the project's files are, for people: a folder, a volume name or a URL. */
	describeLocation(projectId: string): string;
}

/** Reads the first `BOX_READY <port>` line a box prints. */
export function waitForBoxReady(stdout: NodeJS.ReadableStream, onExit: (listener: (code: number | null) => void) => void, timeoutMs: number): Promise<number> {
	return new Promise((resolve, reject) => {
		let buffer = '';
		const timer = setTimeout(() => reject(new Error('the project did not start in time')), timeoutMs);
		stdout.on('data', (chunk: Buffer) => {
			buffer += chunk.toString();
			const ready = /BOX_READY (\d+)/.exec(buffer);
			if (ready) {
				clearTimeout(timer);
				resolve(Number(ready[1]));
			}
		});
		onExit(code => {
			clearTimeout(timer);
			reject(new Error(`the project stopped while starting (exit code ${code})`));
		});
	});
}
