/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import { waitForHttp } from '../../common/proxy.ts';
import type { IBoxEndpoint, IBoxSpec, IRuntimeAdapter, IRuntimeAvailability } from './runtime.ts';

const BOX_PORT = 7700;
const NETWORK = 'agent-console';

function run(args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
	return new Promise((resolve, reject) => {
		cp.execFile('docker', [...args], { env: env ?? process.env, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) {
				reject(new Error((stderr || error.message).trim()));
			} else {
				resolve(stdout.trim());
			}
		});
	});
}

/**
 * Runs each project in its own container from the box image, with two volumes: the project
 * folder and the box's data. When the console itself runs in a container, boxes join the
 * `agent-console` network and are reached by name; otherwise their port is published on
 * 127.0.0.1 only.
 */
export class DockerRuntime implements IRuntimeAdapter {

	readonly id = 'docker';
	readonly kind = 'docker';
	readonly label = 'Docker';
	readonly description = 'Runs each project in its own container, with its own volumes.';

	private readonly image: string;
	private readonly insideContainer = fs.existsSync('/.dockerenv');

	constructor(image: string) {
		this.image = image;
	}

	private name(projectId: string): string {
		return `agent-console-${projectId}`;
	}

	describeLocation(projectId: string): string {
		return `Docker volume ${this.name(projectId)}-workspace`;
	}

	async availability(): Promise<IRuntimeAvailability> {
		try {
			await run(['version', '--format', '{{.Server.Version}}']);
		} catch {
			return { available: false, detail: 'Docker is not installed or not running.' };
		}
		try {
			await run(['image', 'inspect', '--format', '{{.Id}}', this.image]);
			return { available: true, detail: `Uses the image ${this.image}` };
		} catch {
			return { available: false, detail: `Build the project image first: docker build --target box -t ${this.image} .` };
		}
	}

	async start(spec: IBoxSpec): Promise<IBoxEndpoint> {
		const name = this.name(spec.projectId);
		await run(['rm', '-f', name]).catch(() => undefined);
		// Secrets reach the container through the docker client's environment, never its command line.
		const env: NodeJS.ProcessEnv = { ...process.env, ...spec.keys, BOX_TOKEN: spec.token, BOX_AGENT: JSON.stringify(spec.agent) };
		const args = [
			'run', '-d', '--rm', '--name', name,
			'--label', `agent-console.project=${spec.projectId}`,
			'-v', `${name}-workspace:/workspace`,
			'-v', `${name}-data:/data`,
			'-e', 'BOX_TOKEN', '-e', 'BOX_AGENT',
			...Object.keys(spec.keys).flatMap(key => ['-e', key]),
		];
		if (this.insideContainer) {
			await run(['network', 'create', NETWORK]).catch(() => undefined);
			args.push('--network', NETWORK);
		} else {
			args.push('-p', `127.0.0.1::${BOX_PORT}`);
		}
		args.push(this.image);
		await run(args, env);
		let url: string;
		if (this.insideContainer) {
			url = `http://${name}:${BOX_PORT}`;
		} else {
			const mapped = await run(['port', name, `${BOX_PORT}/tcp`]);
			const port = /:(\d+)\s*$/m.exec(mapped)?.[1];
			if (!port) {
				throw new Error(`Could not find the port of ${name}: ${mapped}`);
			}
			url = `http://127.0.0.1:${port}`;
		}
		await waitForHttp(`${url}/health`, 90_000, { 'x-agent-console-box-token': spec.token });
		return { url, token: spec.token };
	}

	async stop(projectId: string): Promise<void> {
		await run(['rm', '-f', this.name(projectId)]).catch(() => undefined);
	}

	async remove(projectId: string): Promise<void> {
		await this.stop(projectId);
		const name = this.name(projectId);
		await run(['volume', 'rm', '-f', `${name}-workspace`, `${name}-data`]).catch(() => undefined);
	}
}
