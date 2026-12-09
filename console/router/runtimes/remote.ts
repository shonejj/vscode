/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as cp from 'node:child_process';
import { waitForHttp } from '../../common/proxy.ts';
import type { IBoxEndpoint, IBoxSpec, IRuntimeAdapter, IRuntimeAvailability } from './runtime.ts';

export interface IRemoteRuntimeConfig {
	readonly id: string;
	readonly name: string;
	/** Base URL of a box someone runs elsewhere, such as `https://box-1.example.com`. */
	readonly url: string;
	readonly token: string;
}

/**
 * A box that already runs somewhere else: a VM, a microVM, a container service. Start it there
 * with the box image (`docker run -e BOX_TOKEN=… -e BOX_AGENT=… -p 7700:7700 agent-console-box`)
 * and add its URL and token here. One box serves one project.
 */
export class RemoteRuntime implements IRuntimeAdapter {

	readonly kind = 'remote';
	readonly id: string;
	readonly label: string;
	readonly description: string;
	private readonly config: IRemoteRuntimeConfig;

	constructor(config: IRemoteRuntimeConfig) {
		this.config = config;
		this.id = `remote:${config.id}`;
		this.label = config.name;
		this.description = `A project box running at ${new URL(config.url).host}.`;
	}

	describeLocation(): string {
		return this.config.url;
	}

	async availability(): Promise<IRuntimeAvailability> {
		try {
			await waitForHttp(`${this.config.url.replace(/\/$/, '')}/health`, 4000, { 'x-agent-console-box-token': this.config.token });
			return { available: true, detail: this.config.url };
		} catch (error) {
			return { available: false, detail: `Not reachable: ${error instanceof Error ? error.message : error}` };
		}
	}

	async start(): Promise<IBoxEndpoint> {
		const url = this.config.url.replace(/\/$/, '');
		await waitForHttp(`${url}/health`, 15_000, { 'x-agent-console-box-token': this.config.token });
		return { url, token: this.config.token };
	}

	async stop(): Promise<void> {
		// The box's owner runs it.
	}

	async remove(): Promise<void> {
		// The box's owner runs it.
	}
}

export interface IExecRuntimeConfig {
	readonly id: string;
	readonly name: string;
	/** A program that understands `start`, `stop` and `remove`; see console/runtimes/examples. */
	readonly command: string;
}

/**
 * Starts and stops boxes with a script, so projects can run on any infrastructure: an SSH host,
 * EC2, Fly Machines, Firecracker microVMs, Kubernetes. The script is called as
 * `<command> start|stop|remove` with PROJECT_ID, PROJECT_NAME, BOX_TOKEN, BOX_AGENT,
 * BOX_BASE_PATH and the agent's keys in its environment. `start` prints the box's URL as JSON on
 * its last line: `{"url":"https://…"}`.
 */
export class ExecRuntime implements IRuntimeAdapter {

	readonly kind = 'exec';
	readonly id: string;
	readonly label: string;
	readonly description: string;
	private readonly config: IExecRuntimeConfig;

	constructor(config: IExecRuntimeConfig) {
		this.config = config;
		this.id = `exec:${config.id}`;
		this.label = config.name;
		this.description = `Started by the script ${config.command}.`;
	}

	describeLocation(projectId: string): string {
		return `${this.config.name}, project ${projectId}`;
	}

	async availability(): Promise<IRuntimeAvailability> {
		return { available: true, detail: this.config.command };
	}

	private call(action: string, env: NodeJS.ProcessEnv): Promise<string> {
		return new Promise((resolve, reject) => {
			cp.execFile('/bin/sh', ['-c', `${this.config.command} ${action}`], { env: { ...process.env, ...env }, timeout: 5 * 60_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
				if (error) {
					reject(new Error(`${this.config.name} could not ${action} the project: ${(stderr || error.message).trim().slice(-500)}`));
				} else {
					resolve(stdout);
				}
			});
		});
	}

	async start(spec: IBoxSpec): Promise<IBoxEndpoint> {
		const output = await this.call('start', {
			...spec.keys,
			PROJECT_ID: spec.projectId,
			PROJECT_NAME: spec.projectName,
			BOX_TOKEN: spec.token,
			BOX_AGENT: JSON.stringify(spec.agent),
			BOX_BASE_PATH: spec.basePath,
		});
		const lastLine = output.trim().split('\n').pop() ?? '';
		let url: string;
		try {
			url = String((JSON.parse(lastLine) as { url: string }).url);
			new URL(url);
		} catch {
			throw new Error(`${this.config.name} did not print {"url": …} on its last line.`);
		}
		url = url.replace(/\/$/, '');
		await waitForHttp(`${url}/health`, 120_000, { 'x-agent-console-box-token': spec.token });
		return { url, token: spec.token };
	}

	async stop(projectId: string): Promise<void> {
		await this.call('stop', { PROJECT_ID: projectId });
	}

	async remove(projectId: string): Promise<void> {
		await this.call('remove', { PROJECT_ID: projectId }).catch(() => undefined);
	}
}
