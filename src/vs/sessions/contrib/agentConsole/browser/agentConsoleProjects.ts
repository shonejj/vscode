/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { IReader, waitForState } from '../../../../base/common/observable.js';
import { isEqual } from '../../../../base/common/resources.js';
import { localize } from '../../../../nls.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { INewSessionComposerService } from '../../../../workbench/contrib/sessions/browser/newSessionComposerService.js';
import { ISessionsService } from '../../../../workbench/contrib/sessions/browser/sessionsService.js';
import { ISessionsManagementService } from '../../../../workbench/contrib/sessions/common/sessionsManagement.js';
import { ISession, SessionStatus } from '../../../../workbench/services/sessions/common/session.js';
import { DEMO_AGENT_ID, IAgentConsoleEngineService, IAgentConsoleProject } from './agentConsoleEngine.js';

export const AGENT_CONSOLE_DEFAULT_AGENT_SETTING = 'agentConsole.defaultAgent';

/** What a project's sessions are doing, most urgent first. */
export const enum ProjectActivity {
	NeedsInput = 'needsInput',
	Working = 'working',
	Failed = 'failed',
	Done = 'done',
	NotStarted = 'notStarted',
}

export interface IAgentChoice {
	readonly id: string;
	readonly name: string;
}

export function getProjectActivityLabel(activity: ProjectActivity): string {
	switch (activity) {
		case ProjectActivity.NeedsInput: return localize('activity.needsInput', "Needs your input");
		case ProjectActivity.Working: return localize('activity.working', "Working");
		case ProjectActivity.Failed: return localize('activity.failed', "Stopped with an error");
		case ProjectActivity.Done: return localize('activity.done', "Done");
		case ProjectActivity.NotStarted: return localize('activity.notStarted', "Not started");
	}
}

/** The activity of a set of sessions: the most urgent status any of them is in. */
export function getProjectActivity(statuses: readonly SessionStatus[]): ProjectActivity {
	if (statuses.includes(SessionStatus.NeedsInput)) {
		return ProjectActivity.NeedsInput;
	}
	if (statuses.includes(SessionStatus.InProgress)) {
		return ProjectActivity.Working;
	}
	if (statuses.includes(SessionStatus.Error)) {
		return ProjectActivity.Failed;
	}
	if (statuses.includes(SessionStatus.Completed)) {
		return ProjectActivity.Done;
	}
	return ProjectActivity.NotStarted;
}

/**
 * Starts and resumes agent sessions in projects. A project is a folder in the
 * engine's projects folder; its sessions are ordinary Agents window sessions
 * whose workspace is that folder, so their chat, changes, files, terminal and
 * preview are the Agents window's own.
 */
export class AgentConsoleProjects {

	constructor(
		@IAgentConsoleEngineService private readonly engine: IAgentConsoleEngineService,
		@ISessionsService private readonly sessionsService: ISessionsService,
		@ISessionsManagementService private readonly sessionsManagementService: ISessionsManagementService,
		@INewSessionComposerService private readonly composerService: INewSessionComposerService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
	) { }

	/** The agents a new session can use: those with a key, Copilot through the GitHub sign-in, and the demo agent. */
	getAgentChoices(reader?: IReader): IAgentChoice[] {
		const status = this.engine.status.read(reader);
		const choices: IAgentChoice[] = [];
		for (const agent of status?.agents ?? []) {
			if (agent.configured || agent.keyKind === 'signIn') {
				choices.push({ id: agent.id, name: agent.name });
			}
		}
		if (this.engine.configuration?.demo) {
			choices.push({ id: DEMO_AGENT_ID, name: localize('demoAgent', "Demo agent") });
		}
		return choices;
	}

	/** The agent new projects use: the chosen default when it can run, else the first agent with a key, else the demo agent. */
	getPreferredAgentId(reader?: IReader): string | undefined {
		const choices = this.getAgentChoices(reader);
		const preferred = this.configurationService.getValue<string>(AGENT_CONSOLE_DEFAULT_AGENT_SETTING);
		if (preferred && choices.some(choice => choice.id === preferred)) {
			return preferred;
		}
		const status = this.engine.status.read(reader);
		const withKey = status?.agents.find(agent => agent.configured);
		if (withKey) {
			return withKey.id;
		}
		return choices.find(choice => choice.id === DEMO_AGENT_ID)?.id ?? choices[0]?.id;
	}

	getSessions(project: IAgentConsoleProject): ISession[] {
		const folder = this.engine.projectUri(project);
		return this.sessionsManagementService.getSessions()
			.filter(session => session.workspace.get()?.folders.some(f => isEqual(f.root, folder) || isEqual(f.workingDirectory, folder)))
			.sort((a, b) => b.updatedAt.get().getTime() - a.updatedAt.get().getTime());
	}

	getActivity(project: IAgentConsoleProject, reader?: IReader): ProjectActivity {
		return getProjectActivity(this.getSessions(project).map(session => session.status.read(reader)));
	}

	async startProject(name: string, brief: string, agentId: string | undefined): Promise<void> {
		const project = await this.engine.createProject(name, brief);
		await this.newSession(project, agentId, brief);
	}

	/** Opens the project's latest session, or a new one when it has none. */
	async openProject(project: IAgentConsoleProject): Promise<void> {
		const latest = this.getSessions(project)[0];
		if (latest) {
			await this.sessionsService.openSession(latest.resource);
		} else {
			await this.newSession(project, this.getPreferredAgentId());
		}
	}

	/** Opens a new session in the project, with the brief typed into its composer for the user to send. */
	async newSession(project: IAgentConsoleProject, agentId: string | undefined, brief?: string): Promise<void> {
		const result = await this.sessionsService.openNewSession({
			folderUri: this.engine.projectUri(project),
			sessionTypeId: agentId,
			cancelRestore: true,
		});
		if (!result.session || !brief) {
			return;
		}
		const cts = new CancellationTokenSource();
		const timeout = setTimeout(() => cts.cancel(), 10_000);
		try {
			const composer = await waitForState(this.composerService.activeComposer, composer => !!composer && composer.isInputReady !== false, undefined, cts.token);
			// Written at once: a typing animation stops where it is when anything else touches the input while it plays.
			await composer?.animatePrompt(brief, 0, '', cts.token);
		} catch {
			// The composer did not appear in time; the session is open, only the brief is not typed in.
		} finally {
			clearTimeout(timeout);
			cts.dispose();
		}
	}
}
