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

/** The brand logo, when one is set: the brand name is already the page title. */
function renderBrandLogo(container: HTMLElement, brand: { name: string; logo: string | undefined }): void {
	if (brand.logo) {
		const img = dom.append(container, $<HTMLImageElement>('img.agent-console-brand-logo'));
		img.src = brand.logo;
		img.alt = brand.name;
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
			template.detail.textContent = sessions.length === 0
				? localize('projectDetailNone', "No sessions yet, created {0}", fromNow(updated, true))
				: sessions.length === 1
					? localize('projectDetailOne', "1 session, updated {0}", fromNow(updated, true))
					: localize('projectDetailMany', "{0} sessions, updated {1}", sessions.length, fromNow(updated, true));
			template.detail.title = project.path;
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
	override readonly maxWidth = 880;

	private readonly projects: AgentConsoleProjects;
	private readonly brandChanged: IObservable<void>;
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
		const brandChanged = this.brandChanged = observableSignalFromEvent(this, Event.filter(configurationService.onDidChangeConfiguration, e => e.affectsConfiguration(AGENT_CONSOLE_BRAND_NAME_SETTING) || e.affectsConfiguration(AGENT_CONSOLE_BRAND_LOGO_SETTING)));
		this.title = derived(this, reader => {
			brandChanged.read(reader);
			return getBrand(configurationService, productService).name;
		});
	}

	render(container: HTMLElement): void {
		const page = dom.append(container, $('.agent-console-page'));
		const logoSlot = dom.append(page, $('.agent-console-brand'));
		this._register(autorun(reader => {
			this.brandChanged.read(reader);
			dom.clearNode(logoSlot);
			renderBrandLogo(logoSlot, getBrand(this.configurationService, this.productService));
			logoSlot.classList.toggle('hidden', !logoSlot.firstChild);
		}));
		this.renderStart(dom.append(page, $('section.agent-console-section')));
		this.renderProjects(dom.append(page, $('section.agent-console-section')));
		this.renderAgents(dom.append(page, $('section.agent-console-section')));
		void this.engine.refresh();
	}

	private renderStart(section: HTMLElement): void {
		const card = dom.append(section, $('.agent-console-card.agent-console-start'));
		const heading = dom.append(card, $('.agent-console-start-heading'));
		const title = dom.append(heading, $('h2', undefined, localize('start.title', "Start a project")));
		title.id = 'agent-console-start-title';
		card.setAttribute('aria-labelledby', title.id);
		dom.append(heading, $('p.agent-console-muted', undefined, localize('start.subtitle', "Name it and describe what it should do, in your own words. The agent works in its own project folder and you follow along.")));

		const nameField = dom.append(card, $('.agent-console-field'));
		dom.append(nameField, $('label', { for: 'agent-console-project-name' }, localize('start.name', "Project name")));
		const nameInput = this.nameInput = this._register(new InputBox(nameField, this.contextViewService, {
			placeholder: localize('start.namePlaceholder', "Clinic booking page"),
			inputBoxStyles: defaultInputBoxStyles,
		}));
		nameInput.inputElement.id = 'agent-console-project-name';

		const briefField = dom.append(card, $('.agent-console-field.agent-console-brief'));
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
		const empty = dom.append(section, $('p.agent-console-empty', undefined, localize('projects.empty', "Your projects appear here, with what their agents are doing: working, waiting for you, or done.")));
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
		const row = dom.append(section, $('.agent-console-agents-summary'));
		const text = dom.append(row, $('p'));
		const manage = this._register(new Button(row, { ...defaultButtonStyles, secondary: true }));
		this._register(manage.onDidClick(() => this.commandService.executeCommand(SHOW_AGENTS_COMMAND_ID)));
		this._register(autorun(reader => {
			const status = this.engine.status.read(reader);
			if (!status) {
				text.textContent = localize('agents.unreachable', "The agent engine is not responding. Check that Agent Console is still running.");
				manage.element.classList.add('hidden');
				return;
			}
			manage.element.classList.remove('hidden');
			const connected = status.agents.filter(agent => agent.keyKind !== 'signIn' && agent.configured).map(agent => agent.name);
			const signIn = status.agents.filter(agent => agent.keyKind === 'signIn').map(agent => agent.name);
			if (connected.length) {
				text.textContent = signIn.length
					? localize('agents.connectedWithSignIn', "Connected with your key: {0}. {1} works with your GitHub account.", connected.join(', '), signIn.join(', '))
					: localize('agents.connected', "Connected with your key: {0}.", connected.join(', '));
				manage.label = localize('agents.manage', "Manage agents");
			} else {
				text.textContent = localize('agents.none', "No agent has a key yet. Add your Anthropic or OpenAI API key to use Claude Code or Codex, or use GitHub Copilot with your GitHub account.");
				manage.label = localize('agents.connect', "Connect an agent");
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
		// One list, like a settings page: each agent is a row of it.
		const list = dom.append(container, $('.agent-console-card.agent-console-agent-list'));
		for (const agent of status.agents) {
			this.renderAgent(list, agent, defaultAgent === agent.id);
		}
		if (this.engine.configuration?.demo) {
			this.renderDemoAgent(list, defaultAgent === DEMO_AGENT_ID);
		}
	}

	private renderAgent(container: HTMLElement, agent: IAgentConsoleAgent, isDefault: boolean): void {
		const card = dom.append(container, $('section.agent-console-agent'));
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
		const card = dom.append(container, $('section.agent-console-agent'));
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
