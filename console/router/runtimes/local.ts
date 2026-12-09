/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForBoxReady, type IBoxEndpoint, type IBoxSpec, type IRuntimeAdapter, type IRuntimeAvailability } from './runtime.ts';

const BOX_MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'runtime', 'box.ts');

/**
 * Runs each project's box as a process on this machine. The project folder is a normal folder
 * (in the workspace root), and each project gets its own home folder for agent state, so
 * projects do not see each other's sessions or settings.
 */
export class LocalRuntime implements IRuntimeAdapter {

	readonly id = 'local';
	readonly kind = 'local';
	readonly label = 'This computer';
	readonly description = 'Runs each project as a separate process on the machine the console runs on.';

	private readonly processes = new Map<string, cp.ChildProcess>();
	private readonly workspaceRoot: string;
	private readonly dataRoot: string;
	private readonly folderOf: (projectId: string) => string;

	constructor(workspaceRoot: string, dataRoot: string, folderOf: (projectId: string) => string) {
		this.workspaceRoot = workspaceRoot;
		this.dataRoot = dataRoot;
		this.folderOf = folderOf;
	}

	async availability(): Promise<IRuntimeAvailability> {
		return { available: true, detail: `Project folders are in ${this.workspaceRoot}` };
	}

	describeLocation(projectId: string): string {
		return path.join(this.workspaceRoot, this.folderOf(projectId));
	}

	async start(spec: IBoxSpec): Promise<IBoxEndpoint> {
		await this.stop(spec.projectId);
		const dataDir = path.join(this.dataRoot, spec.projectId);
		fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		const logFile = fs.openSync(path.join(dataDir, 'box.log'), 'a');
		const proc = cp.spawn(process.execPath, [BOX_MAIN], {
			env: {
				...process.env,
				...spec.keys,
				BOX_TOKEN: spec.token,
				BOX_AGENT: JSON.stringify(spec.agent),
				BOX_PORT: '0',
				BOX_HOST: '127.0.0.1',
				BOX_WORKSPACE: this.describeLocation(spec.projectId),
				BOX_DATA: dataDir,
				BOX_ISOLATE_HOME: '1',
				BOX_EXIT_WITH_STDIN: '1',
			},
			// The box ends when this pipe closes, so boxes never outlive the console.
			stdio: ['pipe', 'pipe', logFile],
		});
		fs.closeSync(logFile);
		this.processes.set(spec.projectId, proc);
		proc.on('exit', () => {
			if (this.processes.get(spec.projectId) === proc) {
				this.processes.delete(spec.projectId);
			}
		});
		const port = await waitForBoxReady(proc.stdout!, listener => proc.on('exit', listener), 60_000);
		return { url: `http://127.0.0.1:${port}`, token: spec.token };
	}

	async stop(projectId: string): Promise<void> {
		const proc = this.processes.get(projectId);
		if (!proc) {
			return;
		}
		this.processes.delete(projectId);
		await new Promise<void>(resolve => {
			const timer = setTimeout(() => {
				proc.kill('SIGKILL');
				resolve();
			}, 5000);
			proc.once('exit', () => {
				clearTimeout(timer);
				resolve();
			});
			proc.kill('SIGTERM');
		});
	}

	async remove(projectId: string): Promise<void> {
		await this.stop(projectId);
		fs.rmSync(path.join(this.dataRoot, projectId), { recursive: true, force: true });
	}

	stopAll(): void {
		for (const proc of this.processes.values()) {
			proc.kill('SIGTERM');
		}
	}

	/** Whether the agent's program can be found on this machine. */
	static hasCommand(command: string): boolean {
		const dirs = (process.env.PATH ?? '').split(path.delimiter);
		const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
		return dirs.some(dir => exts.some(ext => fs.existsSync(path.join(dir, command + ext))));
	}
}
