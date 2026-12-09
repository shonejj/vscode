/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/agentConsole.css';
import * as dom from '../../../../base/browser/dom.js';
import { Button } from '../../../../base/browser/ui/button/button.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { InputBox } from '../../../../base/browser/ui/inputbox/inputBox.js';
import { IListRenderer, IListVirtualDelegate } from '../../../../base/browser/ui/list/list.js';
import { SelectBox } from '../../../../base/browser/ui/selectBox/selectBox.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { fromNow } from '../../../../base/common/date.js';
import { toErrorMessage } from '../../../../base/common/errorMessage.js';
import { Event } from '../../../../base/common/event.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { autorun, constObservable, derived, IObservable, observableSignalFromEvent } from '../../../../base/common/observable.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextViewService } from '../../../../platform/contextview/browser/contextView.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { WorkbenchList } from '../../../../platform/list/browser/listService.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { defaultButtonStyles, defaultInputBoxStyles, defaultSelectBoxStyles } from '../../../../platform/theme/browser/defaultStyles.js';
import { AbstractCustomView } from '../../../../workbench/contrib/sessions/browser/customView.js';
import { ISessionsManagementService } from '../../../../workbench/contrib/sessions/common/sessionsManagement.js';
import { DEMO_AGENT_ID, IAgentConsoleAgent, IAgentConsoleEngineService, IAgentConsoleProject } from './agentConsoleEngine.js';
import { AGENT_CONSOLE_DEFAULT_AGENT_SETTING, AgentConsoleProjects, getProjectActivityLabel, IAgentChoice } from './agentConsoleProjects.js';

export const AGENT_CONSOLE_BRAND_NAME_SETTING = 'agentConsole.brand.name';
export const AGENT_CONSOLE_BRAND_LOGO_SETTING = 'agentConsole.brand.logo';
export const SHOW_AGENTS_COMMAND_ID = 'agentConsole.showAgents';

const PROJECT_ROW_HEIGHT = 48;
const MAX_VISIBLE_PROJECTS = 8;

const $ = dom.$;

function getAgentIcon(agentId: string): ThemeIcon {
	switch (agentId) {
		case 'claude': return Codicon.claude;
		case 'codex': return Codicon.openai;
		case 'copilot': return Codicon.copilot;
		default: return Codicon.beaker;
	}
}

/** The name and logo the console shows: the brand settings, else the product's name. */
export function getBrand(configurationService: IConfigurationService, productService: IProductService): { name: string; logo: string | undefined } {
	const name = configurationService.getValue<string>(AGENT_CONSOLE_BRAND_NAME_SETTING)?.trim() || productService.nameLong;
	const logo = configurationService.getValue<string>(AGENT_CONSOLE_BRAND_LOGO_SETTING)?.trim();
	// Only web and inline images: a logo must not point the page at other schemes.
	return { name, logo: logo && /^(https?:|data:image\/)/i.test(logo) ? logo : undefined };
}

function renderBrandMark(container: HTMLElement, brand: { name: string; logo: string | undefined }): void {
	const mark = dom.append(container, $('.agent-console-brand-mark'));
	if (brand.logo) {
		const img = dom.append(mark, $<HTMLImageElement>('img'));
		img.src = brand.logo;
		img.alt = '';
	} else {
		mark.textContent = brand.name.split(/\s+/).filter(Boolean).slice(0, 2).map(word => word[0]).join('').toUpperCase();
		mark.setAttribute('aria-hidden', 'true');
	}
}

//#region Home

class ProjectDelegate implements IListVirtualDelegate<IAgentConsoleProject> {
	getHeight(): number { return PROJECT_ROW_HEIGHT; }
	getTemplateId(): string { return 'agentConsoleProject'; }
}

interface IProjectTemplate {
	readonly name: HTMLElement;
	readonly detail: HTMLElement;
	readonly activity: HTMLElement;
	readonly disposables: DisposableStore;
}

class ProjectRenderer implements IListRenderer<IAgentConsoleProject, IProjectTemplate> {

	readonly templateId = 'agentConsoleProject';

	constructor(private readonly projects: AgentConsoleProjects, private readonly sessionsChanged: IObservable<void>) { }

	renderTemplate(container: HTMLElement): IProjectTemplate {
		const row = dom.append(container, $('.agent-console-project'));
		dom.append(row, renderIcon(Codicon.folder));
		const text = dom.append(row, $('.agent-console-project-text'));
		const name = dom.append(text, $('.agent-console-project-name'));
		const detail = dom.append(text, $('.agent-console-project-detail'));
		const activity = dom.append(row, $('.agent-console-activity'));
		return { name, detail, activity, disposables: new DisposableStore() };
	}

	renderElement(project: IAgentConsoleProject, _index: number, template: IProjectTemplate): void {
		template.disposables.clear();
		template.name.textContent = project.name;
		template.disposables.add(autorun(reader => {
			this.sessionsChanged.read(reader);
			const sessions = this.projects.getSessions(project);
			const activity = this.projects.getActivity(project, reader);
			const updated = sessions[0]?.updatedAt.read(reader).getTime() ?? project.modified;
			template.detail.textContent = sessions.length === 1
				? localize('projectDetailOne', "{0} · 1 session · updated {1}", project.folder, fromNow(updated, true))
				: localize('projectDetailMany', "{0} · {1} sessions · updated {2}", project.folder, sessions.length, fromNow(updated, true));
			template.activity.textContent = getProjectActivityLabel(activity);
			template.activity.dataset.activity = activity;
		}));
	}

	disposeTemplate(template: IProjectTemplate): void {
		template.disposables.dispose();
	}
}

/**
 * The console's start page: start a project by describing it, see every
 * project and what its agents are doing, and which agents are connected.
 */
export class AgentConsoleHomeView extends AbstractCustomView {

	readonly title: IObservable<string>;
	override readonly description: IObservable<string | undefined> = constObservable(localize('home.description', "Describe what you want built. An agent works on it in its own project, and you follow along."));
	override readonly maxWidth = 880;

	private readonly projects: AgentConsoleProjects;
	private list: WorkbenchList<IAgentConsoleProject> | undefined;
	private nameInput: InputBox | undefined;
	private width = 0;

	constructor(
		@IAgentConsoleEngineService private readonly engine: IAgentConsoleEngineService,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@IContextViewService private readonly contextViewService: IContextViewService,
		@ICommandService private readonly commandService: ICommandService,
		@INotificationService private readonly notificationService: INotificationService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IProductService private readonly productService: IProductService,
		@ISessionsManagementService private readonly sessionsManagementService: ISessionsManagementService,
	) {
		super();
		this.projects = instantiationService.createInstance(AgentConsoleProjects);
		const brandChanged = observableSignalFromEvent(this, Event.filter(configurationService.onDidChangeConfiguration, e => e.affectsConfiguration(AGENT_CONSOLE_BRAND_NAME_SETTING)));
		this.title = derived(this, reader => {
			brandChanged.read(reader);
			return getBrand(configurationService, productService).name;
		});
	}

	render(container: HTMLElement): void {
		const page = dom.append(container, $('.agent-console-page'));
		this.renderStart(dom.append(page, $('section.agent-console-section')));
		this.renderProjects(dom.append(page, $('section.agent-console-section')));
		this.renderAgents(dom.append(page, $('section.agent-console-section')));
		void this.engine.refresh();
	}

	private renderStart(section: HTMLElement): void {
		const card = dom.append(section, $('.agent-console-card.agent-console-start'));
		const heading = dom.append(card, $('.agent-console-start-heading'));
		const brandSlot = dom.append(heading, $('.agent-console-brand-slot'));
		const headingText = dom.append(heading, $('div'));
		const title = dom.append(headingText, $('h2', undefined, localize('start.title', "Start a project")));
		title.id = 'agent-console-start-title';
		card.setAttribute('aria-labelledby', title.id);
		dom.append(headingText, $('p.agent-console-muted', undefined, localize('start.subtitle', "Give it a name and say what it should do, in your own words.")));
		this._register(autorun(reader => {
			this.title.read(reader);
			dom.clearNode(brandSlot);
			renderBrandMark(brandSlot, getBrand(this.configurationService, this.productService));
		}));

		const nameField = dom.append(card, $('.agent-console-field'));
		dom.append(nameField, $('label', { for: 'agent-console-project-name' }, localize('start.name', "Project name")));
		const nameInput = this.nameInput = this._register(new InputBox(nameField, this.contextViewService, {
			placeholder: localize('start.namePlaceholder', "Clinic booking page"),
			inputBoxStyles: defaultInputBoxStyles,
		}));
		nameInput.inputElement.id = 'agent-console-project-name';

		const briefField = dom.append(card, $('.agent-console-field'));
		dom.append(briefField, $('label', { for: 'agent-console-project-brief' }, localize('start.brief', "What should the agent build?")));
		const briefInput = this._register(new InputBox(briefField, this.contextViewService, {
			placeholder: localize('start.briefPlaceholder', "A page where patients pick a service and a time, then pay a deposit."),
			flexibleHeight: true,
			flexibleMaxHeight: 160,
			inputBoxStyles: defaultInputBoxStyles,
		}));
		briefInput.inputElement.id = 'agent-console-project-brief';

		const footer = dom.append(card, $('.agent-console-start-footer'));
		const agentField = dom.append(footer, $('.agent-console-inline-field'));
		dom.append(agentField, $('label', undefined, localize('start.agent', "Agent")));
		const selectContainer = dom.append(agentField, $('.agent-console-select'));
		const select = this._register(new SelectBox([], 0, this.contextViewService, defaultSelectBoxStyles, { ariaLabel: localize('start.agentAria', "Agent that works on the project") }));
		select.render(selectContainer);
		const notice = dom.append(footer, $('.agent-console-muted.agent-console-notice'));
		const start = this._register(new Button(footer, { ...defaultButtonStyles, supportIcons: true }));
		start.label = localize('start.button', "Start project");

		let choices: IAgentChoice[] = [];
		let selectedAgent: string | undefined;
		this._register(select.onDidSelect(e => selectedAgent = choices[e.index]?.id));
		this._register(autorun(reader => {
			choices = this.projects.getAgentChoices(reader);
			const preferred = selectedAgent && choices.some(c => c.id === selectedAgent) ? selectedAgent : this.projects.getPreferredAgentId(reader);
			select.setOptions(choices.map(choice => ({ text: choice.name })), Math.max(0, choices.findIndex(c => c.id === preferred)));
			selectedAgent = preferred;
			const engineReachable = !!this.engine.status.read(reader);
			agentField.classList.toggle('hidden', choices.length === 0);
			notice.textContent = !engineReachable
				? localize('start.engineDown', "Waiting for the agent engine…")
				: choices.length === 0 ? localize('start.noAgents', "Connect an agent to start.") : '';
		}));

		const submit = async () => {
			const name = nameInput.value.trim();
			const brief = briefInput.value.trim();
			if (!name) {
				nameInput.showMessage({ content: localize('start.nameRequired', "Give the project a name.") });
				nameInput.focus();
				return;
			}
			if (!selectedAgent) {
				await this.commandService.executeCommand(SHOW_AGENTS_COMMAND_ID);
				return;
			}
			start.enabled = false;
			try {
				await this.projects.startProject(name, brief, selectedAgent);
				nameInput.value = '';
				briefInput.value = '';
			} catch (error) {
				this.notificationService.error(localize('start.failed', "Could not start the project: {0}", toErrorMessage(error)));
			} finally {
				start.enabled = true;
			}
		};
		this._register(start.onDidClick(() => submit()));
		this._register(dom.addStandardDisposableListener(nameInput.inputElement, dom.EventType.KEY_DOWN, e => {
			if (e.equals(KeyCode.Enter)) {
				e.preventDefault();
				briefInput.focus();
			}
		}));
	}

	private renderProjects(section: HTMLElement): void {
		const header = dom.append(section, $('.agent-console-section-header'));
		const title = dom.append(header, $('h3', undefined, localize('projects.title', "Projects")));
		const count = dom.append(header, $('span.agent-console-count'));
		const empty = dom.append(section, $('p.agent-console-empty', undefined, localize('projects.empty', "No projects yet. Start one above, and it shows here with what its agents are doing.")));
		const listContainer = dom.append(section, $('.agent-console-card.agent-console-list'));

		const sessionsChanged = observableSignalFromEvent(this, this.sessionsManagementService.onDidChangeSessions);
		const list = this.list = this._register(this.instantiationService.createInstance(
			WorkbenchList<IAgentConsoleProject>,
			'AgentConsoleProjects',
			listContainer,
			new ProjectDelegate(),
			[new ProjectRenderer(this.projects, sessionsChanged)],
			{
				accessibilityProvider: {
					getAriaLabel: project => localize('projects.aria', "{0}, {1}", project.name, getProjectActivityLabel(this.projects.getActivity(project))),
					getWidgetAriaLabel: () => title.textContent ?? '',
				},
				multipleSelectionSupport: false,
				openOnSingleClick: true,
			},
		));
		this._register(list.onDidOpen(async e => {
			if (e.element) {
				try {
					await this.projects.openProject(e.element);
				} catch (error) {
					this.notificationService.error(toErrorMessage(error));
				}
			}
		}));
		this._register(autorun(reader => {
			const projects = this.engine.projects.read(reader);
			count.textContent = projects.length ? String(projects.length) : '';
			empty.classList.toggle('hidden', projects.length > 0);
			listContainer.classList.toggle('hidden', projects.length === 0);
			list.splice(0, list.length, [...projects]);
			this.layoutList();
		}));
	}

	private renderAgents(section: HTMLElement): void {
		const header = dom.append(section, $('.agent-console-section-header'));
		dom.append(header, $('h3', undefined, localize('agents.title', "Agents")));
		const manage = this._register(new Button(header, { ...defaultButtonStyles, secondary: true, small: true }));
		manage.label = localize('agents.manage', "Manage agents");
		this._register(manage.onDidClick(() => this.commandService.executeCommand(SHOW_AGENTS_COMMAND_ID)));
		const row = dom.append(section, $('.agent-console-agent-pills'));
		this._register(autorun(reader => {
			const status = this.engine.status.read(reader);
			dom.clearNode(row);
			if (!status) {
				dom.append(row, $('span.agent-console-muted', undefined, localize('agents.unreachable', "The agent engine is not reachable. Is the launcher still running?")));
				return;
			}
			for (const agent of status.agents) {
				const connected = agent.keyKind === 'signIn' ? undefined : !!agent.configured;
				const pill = dom.append(row, $('.agent-console-pill'));
				dom.append(pill, renderIcon(getAgentIcon(agent.id)));
				dom.append(pill, $('span', undefined, agent.name));
				dom.append(pill, $('span.agent-console-pill-state', undefined, connected === undefined
					? localize('agents.signIn', "GitHub sign-in")
					: connected ? localize('agents.connected', "Connected") : localize('agents.notConnected', "Not connected")));
				pill.dataset.connected = String(connected ?? 'signIn');
			}
		}));
	}

	layout(width: number, _height: number): void {
		this.width = width;
		this.layoutList();
	}

	private layoutList(): void {
		if (this.list) {
			const rows = Math.min(this.list.length, MAX_VISIBLE_PROJECTS);
			this.list.layout(rows * PROJECT_ROW_HEIGHT, this.width ? Math.min(this.width, this.maxWidth) - 2 : undefined);
		}
	}

	override focus(): void {
		this.nameInput?.focus();
	}
}

//#endregion

//#region Agents

/**
 * Connect agents with a key. Keys go to the engine on this computer, which
 * gives them to the agent host; they are never shown again.
 */
export class AgentConsoleAgentsView extends AbstractCustomView {

	readonly title: IObservable<string> = constObservable(localize('agentsView.title', "Agents"));
	override readonly description: IObservable<string | undefined> = constObservable(localize('agentsView.description', "Paste a key to connect an agent. Keys stay on this computer and are only given to the agent that uses them."));
	override readonly maxWidth = 880;

	private readonly renderDisposables = this._register(new DisposableStore());
	private readonly replacing = new Set<string>();
	private readonly projects: AgentConsoleProjects;
	private container: HTMLElement | undefined;

	constructor(
		@IAgentConsoleEngineService private readonly engine: IAgentConsoleEngineService,
		@IContextViewService private readonly contextViewService: IContextViewService,
		@INotificationService private readonly notificationService: INotificationService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		this.projects = instantiationService.createInstance(AgentConsoleProjects);
	}

	render(container: HTMLElement): void {
		this.container = dom.append(container, $('.agent-console-page.agent-console-agents'));
		const defaultChanged = observableSignalFromEvent(this, Event.filter(this.configurationService.onDidChangeConfiguration, e => e.affectsConfiguration(AGENT_CONSOLE_DEFAULT_AGENT_SETTING)));
		this._register(autorun(reader => {
			defaultChanged.read(reader);
			this.renderAgents(this.engine.status.read(reader));
		}));
		void this.engine.refresh();
	}

	private renderAgents(status: { readonly agents: readonly IAgentConsoleAgent[] } | undefined): void {
		const container = this.container;
		if (!container) {
			return;
		}
		this.renderDisposables.clear();
		dom.clearNode(container);
		if (!status) {
			dom.append(container, $('p.agent-console-empty', undefined, localize('agentsView.unreachable', "The agent engine is not reachable. Start it again with ./scripts/agent-console.sh.")));
			return;
		}
		const defaultAgent = this.projects.getPreferredAgentId();
		for (const agent of status.agents) {
			this.renderAgent(container, agent, defaultAgent === agent.id);
		}
		if (this.engine.configuration?.demo) {
			this.renderDemoAgent(container, defaultAgent === DEMO_AGENT_ID);
		}
	}

	private renderAgent(container: HTMLElement, agent: IAgentConsoleAgent, isDefault: boolean): void {
		const card = dom.append(container, $('section.agent-console-card.agent-console-agent'));
		card.setAttribute('aria-label', agent.name);
		const connected = agent.keyKind === 'signIn' ? undefined : !!agent.configured;
		this.renderAgentHeader(card, agent.id, agent.name, agent.vendor, connected === undefined
			? localize('agentsView.signIn', "Uses GitHub sign-in")
			: connected ? localize('agentsView.connected', "Connected") : localize('agentsView.notConnected', "Not connected"), connected);

		const body = dom.append(card, $('.agent-console-agent-body'));
		if (agent.keyKind === 'signIn') {
			dom.append(body, $('p.agent-console-muted', undefined, localize('agentsView.copilotHelp', "Copilot works with your GitHub account. Choose it when you start a project, and sign in when asked.")));
		} else if (connected && !this.replacing.has(agent.id)) {
			dom.append(body, $('p.agent-console-muted', undefined, localize('agentsView.keySaved', "Key ending in {0} is saved.", agent.keyHint ?? '')));
			const actions = dom.append(body, $('.agent-console-actions'));
			const replace = this.renderDisposables.add(new Button(actions, { ...defaultButtonStyles, secondary: true }));
			replace.label = localize('agentsView.replace', "Replace key");
			this.renderDisposables.add(replace.onDidClick(() => {
				this.replacing.add(agent.id);
				this.renderAgents(this.engine.status.get());
			}));
			const remove = this.renderDisposables.add(new Button(actions, { ...defaultButtonStyles, secondary: true }));
			remove.label = localize('agentsView.disconnect', "Disconnect");
			this.renderDisposables.add(remove.onDidClick(async () => {
				remove.enabled = false;
				try {
					await this.engine.removeKey(agent.id);
				} catch (error) {
					this.notificationService.error(toErrorMessage(error));
					remove.enabled = true;
				}
			}));
		} else {
			this.renderKeyForm(body, agent);
		}

		if (connected !== false) {
			this.renderDefaultChoice(card, agent.id, isDefault);
		}
	}

	private renderAgentHeader(card: HTMLElement, id: string, name: string, vendor: string, state: string, connected: boolean | undefined): void {
		const header = dom.append(card, $('.agent-console-agent-header'));
		dom.append(header, renderIcon(getAgentIcon(id)));
		const text = dom.append(header, $('.agent-console-agent-title'));
		dom.append(text, $('h3', undefined, name));
		dom.append(text, $('span.agent-console-muted', undefined, vendor));
		const badge = dom.append(header, $('span.agent-console-badge', undefined, state));
		badge.dataset.connected = String(connected ?? 'signIn');
	}

	private renderKeyForm(body: HTMLElement, agent: IAgentConsoleAgent): void {
		const form = dom.append(body, $('.agent-console-key-form'));
		const inputId = `agent-console-key-${agent.id}`;
		dom.append(form, $('label.agent-console-visually-hidden', { for: inputId }, localize('agentsView.keyLabel', "{0} API key", agent.vendor)));
		const input = this.renderDisposables.add(new InputBox(form, this.contextViewService, {
			type: 'password',
			placeholder: agent.keyPrefix
				? localize('agentsView.keyPlaceholderPrefix', "Paste your {0} API key ({1}…)", agent.vendor, agent.keyPrefix)
				: localize('agentsView.keyPlaceholder', "Paste your {0} API key", agent.vendor),
			inputBoxStyles: defaultInputBoxStyles,
		}));
		input.inputElement.id = inputId;
		input.inputElement.autocomplete = 'off';
		const save = this.renderDisposables.add(new Button(form, { ...defaultButtonStyles }));
		save.label = localize('agentsView.connect', "Connect");
		const submit = async () => {
			const key = input.value.trim();
			if (!key) {
				input.showMessage({ content: localize('agentsView.keyRequired', "Paste a key first.") });
				input.focus();
				return;
			}
			save.enabled = false;
			try {
				await this.engine.saveKey(agent.id, key);
				this.replacing.delete(agent.id);
				this.notificationService.info(localize('agentsView.saved', "{0} is connected. New sessions can use it now.", agent.name));
			} catch (error) {
				input.showMessage({ content: toErrorMessage(error) });
				save.enabled = true;
			}
		};
		this.renderDisposables.add(save.onDidClick(() => submit()));
		this.renderDisposables.add(dom.addStandardDisposableListener(input.inputElement, dom.EventType.KEY_DOWN, e => {
			if (e.equals(KeyCode.Enter)) {
				e.preventDefault();
				void submit();
			}
		}));
	}

	private renderDemoAgent(container: HTMLElement, isDefault: boolean): void {
		const card = dom.append(container, $('section.agent-console-card.agent-console-agent'));
		const name = localize('demoAgent', "Demo agent");
		card.setAttribute('aria-label', name);
		this.renderAgentHeader(card, DEMO_AGENT_ID, name, localize('demoAgent.vendor', "Built in"), localize('agentsView.ready', "Ready"), true);
		const body = dom.append(card, $('.agent-console-agent-body'));
		dom.append(body, $('p.agent-console-muted', undefined, localize('demoAgent.help', "Answers with fixed test replies, to check that projects, sessions and changes work before you add a key. It does not build anything.")));
		this.renderDefaultChoice(card, DEMO_AGENT_ID, isDefault);
	}

	private renderDefaultChoice(card: HTMLElement, agentId: string, isDefault: boolean): void {
		const footer = dom.append(card, $('.agent-console-agent-footer'));
		if (isDefault) {
			dom.append(footer, renderIcon(Codicon.check));
			dom.append(footer, $('span', undefined, localize('agentsView.isDefault', "New projects use this agent")));
			return;
		}
		const makeDefault = this.renderDisposables.add(new Button(footer, { ...defaultButtonStyles, secondary: true, small: true }));
		makeDefault.label = localize('agentsView.makeDefault', "Use for new projects");
		this.renderDisposables.add(makeDefault.onDidClick(() => this.configurationService.updateValue(AGENT_CONSOLE_DEFAULT_AGENT_SETTING, agentId, ConfigurationTarget.USER)));
	}

	layout(): void { }
}

//#endregion
