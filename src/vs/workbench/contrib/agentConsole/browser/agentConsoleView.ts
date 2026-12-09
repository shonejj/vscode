/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { fromNow } from '../../../../base/common/date.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { basename, isEqualOrParent, joinPath, relativePath } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ByteSize, IFileService, IFileStat } from '../../../../platform/files/common/files.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { AGENT_PROVIDERS, AgentConsoleModel, IConsoleProject, PLUGIN_CATALOG, ProjectStatus } from './agentConsoleModel.js';

const $ = dom.$;

type Page = 'home' | 'projects' | 'project' | 'agents' | 'files' | 'activity' | 'plugins' | 'settings';
type ProjectTab = 'progress' | 'files' | 'preview';

export const enum AgentConsoleSettings {
	BrandName = 'agentConsole.brand.name',
	BrandLogo = 'agentConsole.brand.logo',
	StartIn = 'agentConsole.startIn',
}

const TEMPLATES: readonly { id: string; label: string; description: string }[] = [
	{ id: 'web-app', label: localize('tpl.webApp', "Web app"), description: localize('tpl.webApp.d', "Pages, logins and data") },
	{ id: 'booking', label: localize('tpl.booking', "Booking page"), description: localize('tpl.booking.d', "Calendar and payments") },
	{ id: 'internal-tool', label: localize('tpl.internal', "Internal tool"), description: localize('tpl.internal.d', "Tables, forms and approvals") },
	{ id: 'landing', label: localize('tpl.landing', "Landing page"), description: localize('tpl.landing.d', "A marketing site") },
	{ id: 'empty', label: localize('tpl.empty', "Start empty"), description: localize('tpl.empty.d', "Just you and the agent") },
];

const STATUS_LABELS: Record<ProjectStatus, string> = {
	planning: localize('status.planning', "Planning"),
	building: localize('status.building', "Building"),
	review: localize('status.review', "In review"),
	done: localize('status.done', "Done"),
};

const STATUSES: readonly ProjectStatus[] = ['planning', 'building', 'review', 'done'];

function icon(codicon: ThemeIcon): HTMLElement {
	return $(`span${ThemeIcon.asCSSSelector(codicon)}`, { 'aria-hidden': 'true' });
}

function initials(name: string): string {
	return name.split(/\s+/).filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase() || '?';
}

/**
 * The business-facing app: a full-window console with a side menu, projects,
 * agent workspaces, a file manager and activity, drawn over the workbench.
 * The classic editor stays one click away as the developer view.
 */
export class AgentConsoleView extends Disposable {

	readonly element: HTMLElement;
	private readonly brand: HTMLElement;
	private readonly nav: HTMLElement;
	private readonly navFooter: HTMLElement;
	private readonly main: HTMLElement;
	private readonly renderStore = this._register(new DisposableStore());
	private readonly navStore = this._register(new DisposableStore());

	private page: Page = 'home';
	private projectId: string | undefined;
	private projectTab: ProjectTab = 'progress';
	private projectFilter: ProjectStatus | 'all' = 'all';
	private search = '';
	private draft = '';
	private homeDraft = '';
	private homeAgent: string;
	private homeTemplate = 'web-app';
	private connecting: string | undefined;
	private showNewProject = false;
	private filesCwd: URI | undefined;
	private filesSelected: URI | undefined;
	private renderToken = 0;
	private visible = true;

	constructor(
		container: HTMLElement,
		private readonly model: AgentConsoleModel,
		private readonly openDeveloperView: (resource?: URI, command?: string) => void,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IFileService private readonly fileService: IFileService,
		@IWorkspaceContextService private readonly contextService: IWorkspaceContextService,
		@ICommandService private readonly commandService: ICommandService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
		@INotificationService private readonly notificationService: INotificationService,
		@IProductService private readonly productService: IProductService,
	) {
		super();
		this.homeAgent = model.defaultAgent;

		this.element = dom.append(container, $('.agent-console'));
		const sidebar = dom.append(this.element, $('nav.ac-sidebar', { 'aria-label': localize('mainMenu', "Main menu") }));
		this.brand = dom.append(sidebar, $('.ac-brand'));
		this.nav = dom.append(sidebar, $('.ac-nav'));
		this.navFooter = dom.append(sidebar, $('.ac-nav-footer'));
		this.main = dom.append(this.element, $('main.ac-main'));

		this._register(this.model.onDidChange(() => this.render()));
		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(AgentConsoleSettings.BrandName) || e.affectsConfiguration(AgentConsoleSettings.BrandLogo)) {
				this.render();
			}
		}));
		this._register(this.contextService.onDidChangeWorkspaceFolders(() => this.render()));
		this.render();
	}

	/** Draws the console again, e.g. once the workbench underneath exists. */
	refresh(): void {
		if (this.visible) {
			this.render();
		}
	}

	get brandName(): string {
		return this.configurationService.getValue<string>(AgentConsoleSettings.BrandName)?.trim() || this.productService.nameLong;
	}

	setVisible(visible: boolean): void {
		this.visible = visible;
		this.element.classList.toggle('hidden', !visible);
		this.element.parentElement?.classList.toggle('agent-console-visible', visible);
		this.updateInert();
		if (visible) {
			this.render();
		}
	}

	/**
	 * Keeps keyboard and screen readers out of the workbench underneath.
	 * Floating widgets (quick input, dialogs, notifications) are not part of
	 * the grid, so they stay usable over the console. The grid can be created
	 * after the console, so this runs again on every render.
	 */
	private updateInert(): void {
		const parent = this.element.parentElement;
		if (!parent) {
			return;
		}
		for (const child of Array.from(parent.children)) {
			if (child.classList.contains('monaco-grid-view')) {
				child.toggleAttribute('inert', this.visible);
			}
		}
	}

	private go(page: Page, projectId?: string): void {
		if (page !== this.page || projectId !== this.projectId) {
			this.filesCwd = undefined;
			this.filesSelected = undefined;
		}
		this.page = page;
		this.projectId = projectId;
		this.showNewProject = false;
		this.render();
		this.main.scrollTop = 0;
	}

	// --- Shell

	private render(): void {
		this.updateInert();
		this.renderBrand();
		this.renderNav();
		this.renderStore.clear();
		dom.clearNode(this.main);
		const token = ++this.renderToken;
		switch (this.page) {
			case 'home': this.renderHome(); break;
			case 'projects': this.renderProjects(); break;
			case 'project': this.renderProject(token); break;
			case 'agents': this.renderAgents(); break;
			case 'files': this.renderFiles(token); break;
			case 'activity': this.renderActivity(); break;
			case 'plugins': this.renderPlugins(); break;
			case 'settings': this.renderSettings(); break;
		}
		if (this.showNewProject) {
			this.renderNewProjectDialog();
		}
	}

	private renderBrand(): void {
		dom.clearNode(this.brand);
		const logo = this.configurationService.getValue<string>(AgentConsoleSettings.BrandLogo)?.trim();
		if (logo) {
			dom.append(this.brand, $('img.ac-logo-img', { src: logo, alt: '' }));
		} else {
			dom.append(this.brand, $('.ac-logo', undefined, initials(this.brandName)));
		}
		dom.append(this.brand, $('.ac-brand-name', undefined, this.brandName));
	}

	private renderNav(): void {
		this.navStore.clear();
		dom.clearNode(this.nav);
		dom.clearNode(this.navFooter);

		const newProject = dom.append(this.nav, $('button.ac-btn.primary.ac-new', undefined, icon(Codicon.add), localize('newProject', "New project")));
		this.navStore.add(dom.addDisposableListener(newProject, dom.EventType.CLICK, () => { this.showNewProject = true; this.render(); }));

		const items: { page: Page; label: string; codicon: ThemeIcon; count?: number }[] = [
			{ page: 'home', label: localize('nav.home', "Home"), codicon: Codicon.home },
			{ page: 'projects', label: localize('nav.projects', "Projects"), codicon: Codicon.folderLibrary, count: this.model.projects.length },
			{ page: 'agents', label: localize('nav.agents', "Agents"), codicon: Codicon.hubot, count: this.model.connectedCount },
			{ page: 'files', label: localize('nav.files', "Files"), codicon: Codicon.files },
			{ page: 'activity', label: localize('nav.activity', "Activity"), codicon: Codicon.pulse },
			{ page: 'plugins', label: localize('nav.plugins', "Plugins & Skills"), codicon: Codicon.extensions },
			{ page: 'settings', label: localize('nav.settings', "Settings"), codicon: Codicon.settingsGear },
		];
		for (const item of items) {
			const active = this.page === item.page || (item.page === 'projects' && this.page === 'project');
			const button = dom.append(this.nav, $('button.ac-nav-item', { 'aria-current': active ? 'page' : undefined }, icon(item.codicon), $('span.ac-nav-label', undefined, item.label)));
			button.classList.toggle('active', active);
			if (item.count) {
				dom.append(button, $('span.ac-count', undefined, String(item.count)));
			}
			this.navStore.add(dom.addDisposableListener(button, dom.EventType.CLICK, () => this.go(item.page)));
		}

		const agentsCard = dom.append(this.navFooter, $('.ac-agents-card'));
		const connected = this.model.connectedCount;
		dom.append(agentsCard, $('.ac-agents-card-title', undefined, connected === 0
			? localize('noAgents', "No agents connected")
			: connected === 1 ? localize('oneAgent', "1 agent connected") : localize('agentsConnected', "{0} agents connected", connected)));
		dom.append(agentsCard, $('.ac-agents-card-sub', undefined, localize('defaultAgent', "Default: {0}", this.model.agent(this.model.defaultAgent).name)));

		const dev = dom.append(this.navFooter, $('button.ac-nav-item.ac-dev', { title: localize('devViewTitle', "Switch to the code editor for technical users") }, icon(Codicon.code), $('span.ac-nav-label', undefined, localize('devView', "Developer view"))));
		this.navStore.add(dom.addDisposableListener(dev, dom.EventType.CLICK, () => this.openDeveloperView()));
	}

	// --- Small building blocks

	private button(parent: HTMLElement, label: string, onClick: () => void, options?: { primary?: boolean; codicon?: ThemeIcon; title?: string; danger?: boolean; quiet?: boolean }): HTMLButtonElement {
		const classes = ['button.ac-btn', options?.primary ? 'primary' : '', options?.danger ? 'danger' : '', options?.quiet ? 'quiet' : ''].filter(Boolean).join('.');
		const button = dom.append(parent, $<HTMLButtonElement>(classes, { title: options?.title, type: 'button' }));
		if (options?.codicon) {
			dom.append(button, icon(options.codicon));
		}
		if (label) {
			dom.append(button, $('span', undefined, label));
		} else if (options?.title) {
			button.setAttribute('aria-label', options.title);
		}
		this.renderStore.add(dom.addDisposableListener(button, dom.EventType.CLICK, e => { e.stopPropagation(); onClick(); }));
		return button;
	}

	private header(title: string, subtitle?: string): HTMLElement {
		const header = dom.append(this.main, $('header.ac-page-header'));
		const text = dom.append(header, $('.ac-page-title'));
		dom.append(text, $('h1', undefined, title));
		if (subtitle) {
			dom.append(text, $('p', undefined, subtitle));
		}
		return dom.append(header, $('.ac-page-actions'));
	}

	private statusChip(status: ProjectStatus): HTMLElement {
		return $(`span.ac-chip.status-${status}`, undefined, STATUS_LABELS[status]);
	}

	private progressBar(parent: HTMLElement, percent: number): void {
		const bar = dom.append(parent, $('.ac-progress', { role: 'progressbar', 'aria-valuenow': String(percent), 'aria-valuemin': '0', 'aria-valuemax': '100' }));
		const fill = dom.append(bar, $('.ac-progress-fill'));
		fill.style.width = `${percent}%`;
	}

	private agentSelect(parent: HTMLElement, value: string, onChange: (agentId: string) => void, label: string): HTMLSelectElement {
		const select = dom.append(parent, $<HTMLSelectElement>('select.ac-select', { 'aria-label': label }));
		for (const agent of AGENT_PROVIDERS) {
			const option = dom.append(select, $<HTMLOptionElement>('option', { value: agent.id }, this.model.isConnected(agent.id)
				? agent.name
				: localize('agentNotConnected', "{0} (not connected)", agent.name)));
			option.selected = agent.id === value;
		}
		this.renderStore.add(dom.addDisposableListener(select, dom.EventType.CHANGE, () => onChange(select.value)));
		return select;
	}

	private emptyState(parent: HTMLElement, codicon: ThemeIcon, title: string, body: string): HTMLElement {
		const empty = dom.append(parent, $('.ac-empty'));
		dom.append(empty, $('.ac-empty-icon', undefined, icon(codicon)));
		dom.append(empty, $('h3', undefined, title));
		dom.append(empty, $('p', undefined, body));
		return empty;
	}

	private projectCard(parent: HTMLElement, project: IConsoleProject): void {
		const progress = this.model.progress(project);
		const card = dom.append(parent, $('button.ac-card.ac-project-card', { type: 'button' }));
		const top = dom.append(card, $('.ac-project-card-top'));
		dom.append(top, $('.ac-project-avatar', undefined, initials(project.name)));
		dom.append(top, this.statusChip(project.status));
		dom.append(card, $('h3', undefined, project.name));
		dom.append(card, $('p.ac-muted.ac-clamp', undefined, project.brief || localize('noBrief', "No brief yet")));
		this.progressBar(card, progress.percent);
		const meta = dom.append(card, $('.ac-project-meta'));
		dom.append(meta, $('span', undefined, localize('tasksDone', "{0} of {1} tasks", progress.done, progress.total)));
		dom.append(meta, $('span', undefined, `${this.model.agent(project.agentId).name} · ${fromNow(project.updatedAt, true)}`));
		this.renderStore.add(dom.addDisposableListener(card, dom.EventType.CLICK, () => this.go('project', project.id)));
	}

	private activityList(parent: HTMLElement, limit: number): void {
		const activity = this.model.activity.slice(0, limit);
		if (!activity.length) {
			dom.append(parent, $('p.ac-muted', undefined, localize('noActivity', "Nothing yet. Activity from your projects and agents shows up here.")));
			return;
		}
		const list = dom.append(parent, $('ul.ac-activity'));
		for (const entry of activity) {
			const codicon = entry.kind === 'project' ? Codicon.folderLibrary : entry.kind === 'task' ? Codicon.checkAll : entry.kind === 'message' ? Codicon.sparkle : entry.kind === 'agent' ? Codicon.hubot : Codicon.extensions;
			const item = dom.append(list, $('li'));
			dom.append(item, $(`.ac-activity-icon.kind-${entry.kind}`, undefined, icon(codicon)));
			const text = dom.append(item, $('.ac-activity-text'));
			dom.append(text, $('span', undefined, entry.text));
			dom.append(text, $('span.ac-muted.ac-small', undefined, fromNow(entry.at, true)));
			const project = this.model.project(entry.projectId);
			if (project) {
				item.classList.add('clickable');
				this.renderStore.add(dom.addDisposableListener(item, dom.EventType.CLICK, () => this.go('project', project.id)));
			}
		}
	}

	// --- Home

	private renderHome(): void {
		const projects = this.model.projects;
		this.header(localize('home.title', "Welcome back"), localize('home.subtitle', "Describe what you want to build. Your agents do the work while you follow progress here."));

		const compose = dom.append(this.main, $('section.ac-card.ac-compose'));
		dom.append(compose, $('label.ac-label', { for: 'ac-home-brief' }, localize('home.ask', "What should we build?")));
		const brief = dom.append(compose, $<HTMLTextAreaElement>('textarea#ac-home-brief.ac-textarea', { rows: '3', placeholder: localize('home.placeholder', "e.g. A booking page for our clinic where patients pick a service and a time, and pay a deposit") }));
		brief.value = this.homeDraft;
		this.renderStore.add(dom.addDisposableListener(brief, dom.EventType.INPUT, () => this.homeDraft = brief.value));
		const row = dom.append(compose, $('.ac-compose-row'));
		const templates = dom.append(row, $('.ac-chips'));
		for (const template of TEMPLATES) {
			const chip = dom.append(templates, $('button.ac-chip-button', { type: 'button', 'aria-pressed': String(this.homeTemplate === template.id) }, template.label));
			this.renderStore.add(dom.addDisposableListener(chip, dom.EventType.CLICK, () => { this.homeTemplate = template.id; this.render(); }));
		}
		const actions = dom.append(row, $('.ac-compose-actions'));
		this.agentSelect(actions, this.homeAgent, id => this.homeAgent = id, localize('home.agent', "Agent"));
		this.button(actions, localize('home.start', "Start project"), () => this.startFromBrief(), { primary: true, codicon: Codicon.rocket });

		const totalTasks = projects.reduce((n, p) => n + p.tasks.length, 0);
		const doneTasks = projects.reduce((n, p) => n + p.tasks.filter(t => t.done).length, 0);
		const stats = dom.append(this.main, $('section.ac-stats'));
		const stat = (label: string, value: string, codicon: ThemeIcon, page: Page) => {
			const tile = dom.append(stats, $('button.ac-card.ac-stat', { type: 'button' }));
			dom.append(tile, $('.ac-stat-icon', undefined, icon(codicon)));
			dom.append(tile, $('.ac-stat-value', undefined, value));
			dom.append(tile, $('.ac-stat-label', undefined, label));
			this.renderStore.add(dom.addDisposableListener(tile, dom.EventType.CLICK, () => this.go(page)));
		};
		stat(localize('stat.projects', "Projects"), String(projects.length), Codicon.folderLibrary, 'projects');
		stat(localize('stat.active', "In progress"), String(projects.filter(p => p.status === 'building' || p.status === 'review').length), Codicon.rocket, 'activity');
		stat(localize('stat.tasks', "Tasks done"), `${doneTasks}/${totalTasks}`, Codicon.checkAll, 'activity');
		stat(localize('stat.agents', "Agents connected"), String(this.model.connectedCount), Codicon.hubot, 'agents');

		const columns = dom.append(this.main, $('.ac-columns'));
		const recent = dom.append(columns, $('section.ac-section'));
		const recentHead = dom.append(recent, $('.ac-section-head'));
		dom.append(recentHead, $('h2', undefined, localize('recentProjects', "Recent projects")));
		if (projects.length) {
			this.button(recentHead, localize('viewAll', "View all"), () => this.go('projects'), { quiet: true });
			const grid = dom.append(recent, $('.ac-grid'));
			for (const project of projects.slice(0, 4)) {
				this.projectCard(grid, project);
			}
		} else {
			const empty = this.emptyState(recent, Codicon.rocket, localize('noProjects', "No projects yet"), localize('noProjects.body', "Describe your first app above, or start from a template."));
			this.button(empty, localize('newProject', "New project"), () => { this.showNewProject = true; this.render(); }, { primary: true, codicon: Codicon.add });
		}
		const activity = dom.append(columns, $('section.ac-section.ac-card.ac-side'));
		dom.append(activity, $('h2', undefined, localize('latestActivity', "Latest activity")));
		this.activityList(activity, 6);
	}

	private async startFromBrief(): Promise<void> {
		const brief = this.homeDraft.trim();
		if (!brief) {
			this.notificationService.info(localize('briefNeeded', "Describe what you want to build first."));
			return;
		}
		const name = brief.split(/\s+/).slice(0, 6).join(' ').replace(/[.,;:!?]+$/, '');
		const project = await this.createProject(name.charAt(0).toUpperCase() + name.slice(1), brief, this.homeTemplate, this.homeAgent);
		this.model.ask(project, brief);
		this.homeDraft = '';
		this.go('project', project.id);
	}

	// --- New project

	private renderNewProjectDialog(): void {
		const backdrop = dom.append(this.main, $('.ac-backdrop'));
		const dialog = dom.append(backdrop, $('.ac-dialog', { role: 'dialog', 'aria-modal': 'true', 'aria-label': localize('newProject', "New project") }));
		const head = dom.append(dialog, $('.ac-dialog-head'));
		dom.append(head, $('h2', undefined, localize('newProject', "New project")));
		this.button(head, '', () => { this.showNewProject = false; this.render(); }, { codicon: Codicon.close, title: localize('close', "Close"), quiet: true });

		dom.append(dialog, $('label.ac-label', { for: 'ac-np-name' }, localize('np.name', "Project name")));
		const name = dom.append(dialog, $<HTMLInputElement>('input#ac-np-name.ac-input', { placeholder: localize('np.namePlaceholder', "e.g. Customer feedback tracker") }));
		dom.append(dialog, $('label.ac-label', { for: 'ac-np-brief' }, localize('np.brief', "What should it do?")));
		const brief = dom.append(dialog, $<HTMLTextAreaElement>('textarea#ac-np-brief.ac-textarea', { rows: '3', placeholder: localize('np.briefPlaceholder', "Describe it in plain words. You can refine it later in the project chat.") }));

		dom.append(dialog, $('.ac-label', undefined, localize('np.template', "Start from")));
		let template = this.homeTemplate;
		const templates = dom.append(dialog, $('.ac-template-grid'));
		const templateButtons: HTMLElement[] = [];
		for (const t of TEMPLATES) {
			const button = dom.append(templates, $('button.ac-template', { type: 'button', 'aria-pressed': String(t.id === template) }, $('strong', undefined, t.label), $('span.ac-muted', undefined, t.description)));
			templateButtons.push(button);
			this.renderStore.add(dom.addDisposableListener(button, dom.EventType.CLICK, () => {
				template = t.id;
				templateButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(TEMPLATES[i].id === template)));
			}));
		}

		dom.append(dialog, $('.ac-label', undefined, localize('np.agent', "Agent")));
		let agentId = this.model.defaultAgent;
		this.agentSelect(dialog, agentId, id => agentId = id, localize('np.agent', "Agent"));
		const preloaded = PLUGIN_CATALOG.filter(p => this.model.plugin(p.id).preload).map(p => p.name);
		if (preloaded.length) {
			dom.append(dialog, $('p.ac-note', undefined, localize('np.preloaded', "Preloaded for new projects: {0}", preloaded.join(', '))));
		}

		const footer = dom.append(dialog, $('.ac-dialog-foot'));
		this.button(footer, localize('cancel', "Cancel"), () => { this.showNewProject = false; this.render(); });
		this.button(footer, localize('np.create', "Create project"), async () => {
			const projectName = name.value.trim();
			if (!projectName) {
				name.focus();
				return;
			}
			const project = await this.createProject(projectName, brief.value.trim(), template, agentId);
			if (brief.value.trim()) {
				this.model.ask(project, brief.value.trim());
			}
			this.go('project', project.id);
		}, { primary: true });
		name.focus();
	}

	private async createProject(name: string, brief: string, template: string, agentId: string): Promise<IConsoleProject> {
		return this.model.createProject(name, brief, template, agentId, (await this.createProjectFolder(name, brief))?.toString());
	}

	/** Each project gets its own folder in the workspace, when there is one. */
	private async createProjectFolder(name: string, brief: string): Promise<URI | undefined> {
		const root = this.contextService.getWorkspace().folders[0]?.uri;
		if (!root) {
			return undefined;
		}
		const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';
		try {
			let folder = joinPath(root, slug);
			for (let i = 2; await this.fileService.exists(folder); i++) {
				folder = joinPath(root, `${slug}-${i}`);
			}
			await this.fileService.createFolder(folder);
			await this.fileService.writeFile(joinPath(folder, 'README.md'), VSBuffer.fromString(`# ${name}\n\n${brief}\n`));
			return folder;
		} catch (error) {
			this.notificationService.warn(localize('folderFailed', "The project was created, but its folder could not be made: {0}", String(error)));
			return undefined;
		}
	}

	// --- Projects

	private renderProjects(): void {
		const actions = this.header(localize('projects.title', "Projects"), localize('projects.subtitle', "Everything your team is building, with live progress."));
		this.button(actions, localize('newProject', "New project"), () => { this.showNewProject = true; this.render(); }, { primary: true, codicon: Codicon.add });

		const toolbar = dom.append(this.main, $('.ac-toolbar'));
		const searchBox = dom.append(toolbar, $('label.ac-search', undefined, icon(Codicon.search)));
		const search = dom.append(searchBox, $<HTMLInputElement>('input', { placeholder: localize('projects.search', "Search projects"), 'aria-label': localize('projects.search', "Search projects") }));
		search.value = this.search;
		const chips = dom.append(toolbar, $('.ac-chips'));
		for (const status of ['all', ...STATUSES] as const) {
			const chip = dom.append(chips, $('button.ac-chip-button', { type: 'button', 'aria-pressed': String(this.projectFilter === status) }, status === 'all' ? localize('filter.all', "All") : STATUS_LABELS[status]));
			this.renderStore.add(dom.addDisposableListener(chip, dom.EventType.CLICK, () => { this.projectFilter = status; this.render(); }));
		}

		const grid = dom.append(this.main, $('.ac-grid.ac-grid-wide'));
		const fill = () => {
			dom.clearNode(grid);
			const query = this.search.toLowerCase();
			const projects = this.model.projects.filter(p => (this.projectFilter === 'all' || p.status === this.projectFilter) && (!query || `${p.name} ${p.brief}`.toLowerCase().includes(query)));
			if (!projects.length) {
				this.emptyState(grid, Codicon.folderLibrary, this.model.projects.length ? localize('noMatch', "No matching projects") : localize('noProjects', "No projects yet"), localize('projects.emptyBody', "Create a project and tell its agent what to build."));
			}
			for (const project of projects) {
				this.projectCard(grid, project);
			}
		};
		this.renderStore.add(dom.addDisposableListener(search, dom.EventType.INPUT, () => { this.search = search.value; fill(); }));
		fill();
	}

	// --- Project workspace

	private renderProject(token: number): void {
		const project = this.model.project(this.projectId);
		if (!project) {
			this.go('projects');
			return;
		}

		const crumbs = dom.append(this.main, $('.ac-crumbs'));
		this.button(crumbs, localize('projects.title', "Projects"), () => this.go('projects'), { quiet: true, codicon: Codicon.arrowLeft });
		dom.append(crumbs, $('span.ac-muted', undefined, '/'));
		dom.append(crumbs, $('span', undefined, project.name));

		const actions = this.header(project.name, project.brief || undefined);
		this.agentSelect(actions, project.agentId, id => this.model.setAgent(project, id), localize('project.agent', "Agent for this project"));
		this.button(actions, '', async () => {
			const value = await this.quickInputService.input({ value: project.name, prompt: localize('rename', "Rename project") });
			if (value?.trim()) {
				project.name = value.trim();
				this.model.setStatus(project, project.status);
			}
		}, { codicon: Codicon.edit, title: localize('rename', "Rename project") });
		this.button(actions, localize('openCode', "Open code"), () => this.openDeveloperView(project.folder ? URI.parse(project.folder) : undefined), { codicon: Codicon.code, title: localize('openCodeTitle', "Open this project in the developer view") });
		this.button(actions, '', () => this.confirmDelete(project), { codicon: Codicon.trash, title: localize('delete', "Delete project"), danger: true });

		const steps = dom.append(this.main, $('ol.ac-steps', { 'aria-label': localize('status', "Status") }));
		const current = STATUSES.indexOf(project.status);
		STATUSES.forEach((status, index) => {
			const step = dom.append(steps, $('li'));
			const button = dom.append(step, $('button.ac-step', { type: 'button', 'aria-current': index === current ? 'step' : undefined }, $('span.ac-step-dot', undefined, index < current ? icon(Codicon.check) : String(index + 1)), $('span', undefined, STATUS_LABELS[status])));
			button.classList.toggle('done', index < current);
			button.classList.toggle('current', index === current);
			this.renderStore.add(dom.addDisposableListener(button, dom.EventType.CLICK, () => this.model.setStatus(project, status)));
		});

		const workspace = dom.append(this.main, $('.ac-workspace'));
		this.renderChat(dom.append(workspace, $('section.ac-card.ac-chat', { 'aria-label': localize('chat', "Agent chat") })), project);

		const side = dom.append(workspace, $('section.ac-card.ac-panel'));
		const tabs = dom.append(side, $('.ac-tabs', { role: 'tablist' }));
		const tabDefs: { id: ProjectTab; label: string; codicon: ThemeIcon }[] = [
			{ id: 'progress', label: localize('tab.progress', "Progress"), codicon: Codicon.checkAll },
			{ id: 'files', label: localize('tab.files', "Files"), codicon: Codicon.files },
			{ id: 'preview', label: localize('tab.preview', "Preview"), codicon: Codicon.eye },
		];
		for (const tab of tabDefs) {
			const button = dom.append(tabs, $('button.ac-tab', { role: 'tab', type: 'button', 'aria-selected': String(this.projectTab === tab.id) }, icon(tab.codicon), $('span', undefined, tab.label)));
			this.renderStore.add(dom.addDisposableListener(button, dom.EventType.CLICK, () => { this.projectTab = tab.id; this.filesCwd = undefined; this.filesSelected = undefined; this.render(); }));
		}
		const body = dom.append(side, $('.ac-panel-body', { role: 'tabpanel' }));
		if (this.projectTab === 'progress') {
			this.renderProgress(body, project);
		} else if (this.projectTab === 'files') {
			const root = project.folder ? URI.parse(project.folder) : this.contextService.getWorkspace().folders[0]?.uri;
			this.renderFileManager(body, root, token, true);
		} else {
			this.renderPreview(body, project);
		}
	}

	private renderChat(container: HTMLElement, project: IConsoleProject): void {
		const agent = this.model.agent(project.agentId);
		const head = dom.append(container, $('.ac-chat-head'));
		dom.append(head, $('.ac-agent-badge', undefined, initials(agent.name)));
		const title = dom.append(head, $('div'));
		dom.append(title, $('strong', undefined, agent.name));
		dom.append(title, $('div.ac-muted.ac-small', undefined, this.model.isConnected(agent.id) ? localize('connected', "Connected") : localize('notConnected', "Not connected")));
		if (!this.model.isConnected(agent.id)) {
			this.button(head, localize('connect', "Connect"), () => { this.connecting = agent.id; this.go('agents'); }, { codicon: Codicon.plug });
		}

		const messages = dom.append(container, $('.ac-messages', { 'aria-live': 'polite' }));
		if (!project.messages.length) {
			const empty = this.emptyState(messages, Codicon.sparkle, localize('chat.emptyTitle', "Tell {0} what to build", agent.name), localize('chat.emptyBody', "Write as you would to a colleague. Each request becomes a task you can follow in Progress."));
			const suggestions = dom.append(empty, $('.ac-chips.center'));
			for (const suggestion of [localize('sug.1', "Add a contact form that emails us"), localize('sug.2', "Make it look good on phones"), localize('sug.3', "Add a page that lists all bookings")]) {
				const chip = dom.append(suggestions, $('button.ac-chip-button', { type: 'button' }, suggestion));
				this.renderStore.add(dom.addDisposableListener(chip, dom.EventType.CLICK, () => this.model.ask(project, suggestion)));
			}
		}
		for (const message of project.messages) {
			const bubble = dom.append(messages, $(`.ac-message.${message.role}`));
			dom.append(bubble, $('.ac-message-text', undefined, message.text));
			dom.append(bubble, $('.ac-message-time', undefined, fromNow(message.at, true)));
		}

		const composer = dom.append(container, $('.ac-composer'));
		const input = dom.append(composer, $<HTMLTextAreaElement>('textarea.ac-textarea', { rows: '2', placeholder: localize('chat.placeholder', "Ask {0} to build or change something...", agent.name), 'aria-label': localize('chat.input', "Message the agent") }));
		input.value = this.draft;
		const send = () => {
			const text = input.value.trim();
			if (text) {
				this.draft = '';
				this.model.ask(project, text);
			}
		};
		this.renderStore.add(dom.addDisposableListener(input, dom.EventType.INPUT, () => this.draft = input.value));
		this.renderStore.add(dom.addDisposableListener(input, dom.EventType.KEY_DOWN, (e: KeyboardEvent) => {
			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				send();
			}
		}));
		this.button(composer, '', send, { primary: true, codicon: Codicon.send, title: localize('send', "Send") });
		messages.scrollTop = messages.scrollHeight;
	}

	private renderProgress(container: HTMLElement, project: IConsoleProject): void {
		const progress = this.model.progress(project);
		const summary = dom.append(container, $('.ac-progress-summary'));
		dom.append(summary, $('.ac-big', undefined, `${progress.percent}%`));
		dom.append(summary, $('span.ac-muted', undefined, localize('tasksDone', "{0} of {1} tasks", progress.done, progress.total)));
		this.progressBar(container, progress.percent);

		const list = dom.append(container, $('ul.ac-tasks'));
		if (!project.tasks.length) {
			dom.append(list, $('li.ac-muted', undefined, localize('noTasks', "No tasks yet. Requests you send to the agent appear here.")));
		}
		for (const task of project.tasks) {
			const item = dom.append(list, $('li'));
			const label = dom.append(item, $('label.ac-task'));
			const checkbox = dom.append(label, $<HTMLInputElement>('input', { type: 'checkbox' }));
			checkbox.checked = task.done;
			dom.append(label, $('span.ac-task-title', undefined, task.title));
			dom.append(item, $('span.ac-muted.ac-small', undefined, fromNow(task.createdAt, true)));
			item.classList.toggle('done', task.done);
			this.renderStore.add(dom.addDisposableListener(checkbox, dom.EventType.CHANGE, () => this.model.toggleTask(project, task)));
		}

		const add = dom.append(container, $('.ac-add-task'));
		const input = dom.append(add, $<HTMLInputElement>('input.ac-input', { placeholder: localize('addTask', "Add a task"), 'aria-label': localize('addTask', "Add a task") }));
		const submit = () => {
			if (input.value.trim()) {
				this.model.addTask(project, input.value.trim());
			}
		};
		this.renderStore.add(dom.addDisposableListener(input, dom.EventType.KEY_DOWN, (e: KeyboardEvent) => { if (e.key === 'Enter') { submit(); } }));
		this.button(add, localize('add', "Add"), submit, { codicon: Codicon.add });
	}

	private renderPreview(container: HTMLElement, project: IConsoleProject): void {
		const empty = this.emptyState(container, Codicon.eye, localize('preview.title', "Live preview"), localize('preview.body', "When the agent starts your app, a live preview of it shows up here."));
		if (project.folder) {
			const index = joinPath(URI.parse(project.folder), 'index.html');
			this.fileService.exists(index).then(exists => {
				if (exists) {
					this.button(empty, localize('preview.open', "Open index.html"), () => this.openDeveloperView(index), { codicon: Codicon.linkExternal });
				}
			});
		}
	}

	private confirmDelete(project: IConsoleProject): void {
		this.notificationService.prompt(Severity.Warning, localize('delete.confirm', "Delete the project \"{0}\"? Its files stay in the workspace.", project.name), [{
			label: localize('delete', "Delete project"),
			run: () => { this.model.deleteProject(project.id); this.go('projects'); }
		}, {
			label: localize('cancel', "Cancel"),
			run: () => { }
		}]);
	}

	// --- Agents

	private renderAgents(): void {
		this.header(localize('agents.title', "Agents"), localize('agents.subtitle', "Connect the AI agents your projects can use. Paste a key once; it's kept in secure storage on this device."));
		const grid = dom.append(this.main, $('.ac-grid.ac-grid-wide'));
		for (const agent of AGENT_PROVIDERS) {
			const connected = this.model.isConnected(agent.id);
			const isDefault = this.model.defaultAgent === agent.id;
			const card = dom.append(grid, $('section.ac-card.ac-agent-card'));
			card.classList.toggle('is-default', isDefault);
			const top = dom.append(card, $('.ac-agent-top'));
			dom.append(top, $('.ac-agent-badge', undefined, initials(agent.name)));
			const title = dom.append(top, $('div'));
			dom.append(title, $('h3', undefined, agent.name));
			dom.append(title, $('div.ac-muted.ac-small', undefined, agent.vendor));
			dom.append(top, $(`span.ac-chip.${connected ? 'status-done' : 'status-planning'}`, undefined, connected ? localize('connected', "Connected") : localize('notConnected', "Not connected")));
			dom.append(card, $('p.ac-muted', undefined, agent.description));

			if (this.connecting === agent.id) {
				const form = dom.append(card, $('.ac-form'));
				let endpoint: HTMLInputElement | undefined;
				if (agent.needsEndpoint) {
					endpoint = dom.append(form, $<HTMLInputElement>('input.ac-input', { placeholder: 'https://', 'aria-label': localize('endpoint', "Server address") }));
					endpoint.value = this.model.endpoint(agent.id);
				}
				const key = dom.append(form, $<HTMLInputElement>('input.ac-input', { type: 'password', placeholder: agent.keyPlaceholder, 'aria-label': localize('apiKey', "API key for {0}", agent.name), autocomplete: 'off' }));
				const row = dom.append(form, $('.ac-row'));
				this.button(row, localize('cancel', "Cancel"), () => { this.connecting = undefined; this.render(); });
				this.button(row, localize('saveKey', "Save key"), async () => {
					if (!key.value.trim()) {
						key.focus();
						return;
					}
					this.connecting = undefined;
					await this.model.connect(agent.id, key.value.trim(), endpoint?.value.trim());
				}, { primary: true, codicon: Codicon.key });
				key.focus();
			} else {
				const row = dom.append(card, $('.ac-row'));
				if (connected) {
					this.button(row, localize('replaceKey', "Replace key"), () => { this.connecting = agent.id; this.render(); }, { codicon: Codicon.key });
					this.button(row, localize('disconnect', "Disconnect"), () => this.model.disconnect(agent.id), { quiet: true });
				} else {
					this.button(row, localize('connect', "Connect"), () => { this.connecting = agent.id; this.render(); }, { primary: true, codicon: Codicon.plug });
				}
				if (isDefault) {
					dom.append(row, $('span.ac-chip.status-building', undefined, localize('default', "Default")));
				} else {
					this.button(row, localize('makeDefault', "Make default"), () => this.model.setDefaultAgent(agent.id), { quiet: true });
				}
			}
		}
	}

	// --- Files

	private renderFiles(token: number): void {
		this.header(localize('files.title', "Files"), localize('files.subtitle', "Everything in your workspace. Click a file to preview it."));
		const card = dom.append(this.main, $('section.ac-card.ac-files-page'));
		this.renderFileManager(card, this.contextService.getWorkspace().folders[0]?.uri, token, false);
	}

	private renderFileManager(container: HTMLElement, root: URI | undefined, token: number, compact: boolean): void {
		if (!root) {
			this.emptyState(container, Codicon.folder, localize('files.none', "No workspace folder"), localize('files.noneBody', "Open a folder to see and manage its files here."));
			return;
		}
		if (!this.filesCwd || !isEqualOrParent(this.filesCwd, root)) {
			this.filesCwd = root;
			this.filesSelected = undefined;
		}
		const cwd = this.filesCwd;

		const toolbar = dom.append(container, $('.ac-file-toolbar'));
		const crumbs = dom.append(toolbar, $('.ac-file-crumbs'));
		const segments = [root, ...(relativePath(root, cwd)?.split('/').filter(Boolean) ?? []).map((_, i, all) => joinPath(root, ...all.slice(0, i + 1)))];
		segments.forEach((segment, i) => {
			if (i > 0) {
				dom.append(crumbs, icon(Codicon.chevronRight));
			}
			this.button(crumbs, i === 0 ? basename(root) || localize('workspace', "Workspace") : basename(segment), () => { this.filesCwd = segment; this.filesSelected = undefined; this.render(); }, { quiet: true });
		});
		const tools = dom.append(toolbar, $('.ac-row'));
		this.button(tools, compact ? '' : localize('newFolder', "New folder"), () => this.createEntry(cwd, true), { codicon: Codicon.newFolder, title: localize('newFolder', "New folder") });
		this.button(tools, compact ? '' : localize('newFile', "New file"), () => this.createEntry(cwd, false), { codicon: Codicon.newFile, title: localize('newFile', "New file") });
		this.button(tools, '', () => this.render(), { codicon: Codicon.refresh, title: localize('refresh', "Refresh") });

		const layout = dom.append(container, $('.ac-file-layout'));
		layout.classList.toggle('compact', compact);
		const listHost = dom.append(layout, $('.ac-file-list'));
		const preview = dom.append(layout, $('.ac-file-preview'));
		dom.append(listHost, $('p.ac-muted', undefined, localize('loading', "Loading...")));

		this.fileService.resolve(cwd, { resolveMetadata: true }).then(stat => {
			if (token !== this.renderToken) {
				return;
			}
			dom.clearNode(listHost);
			const children = [...(stat.children ?? [])].sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
			if (!children.length) {
				dom.append(listHost, $('p.ac-muted.ac-pad', undefined, localize('files.emptyFolder', "This folder is empty.")));
			}
			const table = dom.append(listHost, $('table.ac-table'));
			const head = dom.append(dom.append(table, $('thead')), $('tr'));
			dom.append(head, $('th', { scope: 'col' }, localize('col.name', "Name")));
			if (!compact) {
				dom.append(head, $('th', { scope: 'col' }, localize('col.modified', "Modified")));
				dom.append(head, $('th.num', { scope: 'col' }, localize('col.size', "Size")));
			}
			const body = dom.append(table, $('tbody'));
			for (const child of children) {
				this.fileRow(body, child, compact);
			}
		}, error => {
			if (token === this.renderToken) {
				dom.clearNode(listHost);
				dom.append(listHost, $('p.ac-muted.ac-pad', undefined, localize('files.error', "Couldn't read this folder: {0}", String(error))));
			}
		});

		this.renderFilePreview(preview, token);
	}

	private fileRow(body: HTMLElement, child: IFileStat, compact: boolean): void {
		const row = dom.append(body, $('tr'));
		row.classList.toggle('selected', !!this.filesSelected && child.resource.toString() === this.filesSelected.toString());
		const nameCell = dom.append(row, $('td'));
		const open = dom.append(nameCell, $('button.ac-file-name', { type: 'button' }, icon(child.isDirectory ? Codicon.folder : Codicon.file), $('span', undefined, child.name)));
		open.classList.toggle('folder', child.isDirectory);
		if (!compact) {
			dom.append(row, $('td.ac-muted', undefined, child.mtime ? fromNow(child.mtime, true) : ''));
			dom.append(row, $('td.num.ac-muted', undefined, child.isDirectory ? '' : ByteSize.formatSize(child.size ?? 0)));
		}
		this.renderStore.add(dom.addDisposableListener(open, dom.EventType.CLICK, () => {
			if (child.isDirectory) {
				this.filesCwd = child.resource;
				this.filesSelected = undefined;
			} else {
				this.filesSelected = child.resource;
			}
			this.render();
		}));
		this.renderStore.add(dom.addDisposableListener(open, dom.EventType.DBLCLICK, () => {
			if (!child.isDirectory) {
				this.openDeveloperView(child.resource);
			}
		}));
	}

	private renderFilePreview(container: HTMLElement, token: number): void {
		const selected = this.filesSelected;
		if (!selected) {
			container.classList.add('empty');
			dom.append(container, $('p.ac-muted', undefined, localize('files.pick', "Select a file to preview it.")));
			return;
		}
		const head = dom.append(container, $('.ac-file-preview-head'));
		dom.append(head, $('strong', undefined, basename(selected)));
		this.button(head, localize('edit', "Edit"), () => this.openDeveloperView(selected), { codicon: Codicon.edit, title: localize('editTitle', "Edit in the developer view") });
		const pre = dom.append(container, $('pre.ac-pre'));
		this.fileService.readFile(selected, { length: 64 * 1024 }).then(content => {
			if (token === this.renderToken) {
				const text = content.value.toString();
				pre.textContent = looksBinary(text) ? localize('binary', "This file can't be previewed.") : text;
			}
		}, () => {
			if (token === this.renderToken) {
				pre.textContent = localize('unreadable', "This file can't be previewed.");
			}
		});
	}

	private async createEntry(parent: URI, folder: boolean): Promise<void> {
		const name = await this.quickInputService.input({ prompt: folder ? localize('newFolderPrompt', "Name of the new folder") : localize('newFilePrompt', "Name of the new file") });
		if (!name?.trim()) {
			return;
		}
		const target = joinPath(parent, name.trim());
		try {
			if (folder) {
				await this.fileService.createFolder(target);
			} else {
				await this.fileService.createFile(target);
				this.filesSelected = target;
			}
			this.render();
		} catch (error) {
			this.notificationService.warn(String(error));
		}
	}

	// --- Activity

	private renderActivity(): void {
		this.header(localize('activity.title', "Activity"), localize('activity.subtitle', "Follow every project and agent in one place."));
		const projects = this.model.projects;
		const card = dom.append(this.main, $('section.ac-card'));
		dom.append(card, $('h2', undefined, localize('progressByProject', "Progress by project")));
		if (!projects.length) {
			dom.append(card, $('p.ac-muted', undefined, localize('noProjects', "No projects yet")));
		} else {
			const wrap = dom.append(card, $('.ac-table-wrap'));
			const table = dom.append(wrap, $('table.ac-table'));
			const head = dom.append(dom.append(table, $('thead')), $('tr'));
			for (const label of [localize('col.project', "Project"), localize('col.status', "Status"), localize('col.agent', "Agent"), localize('col.progress', "Progress"), localize('col.updated', "Updated")]) {
				dom.append(head, $('th', { scope: 'col' }, label));
			}
			const body = dom.append(table, $('tbody'));
			for (const project of projects) {
				const progress = this.model.progress(project);
				const row = dom.append(body, $('tr.clickable'));
				dom.append(row, $('th', { scope: 'row' }, project.name));
				dom.append(dom.append(row, $('td')), this.statusChip(project.status));
				dom.append(row, $('td', undefined, this.model.agent(project.agentId).name));
				const cell = dom.append(row, $('td.ac-progress-cell'));
				this.progressBar(cell, progress.percent);
				dom.append(cell, $('span.ac-muted.ac-small', undefined, localize('tasksDone', "{0} of {1} tasks", progress.done, progress.total)));
				dom.append(row, $('td.ac-muted', undefined, fromNow(project.updatedAt, true)));
				this.renderStore.add(dom.addDisposableListener(row, dom.EventType.CLICK, () => this.go('project', project.id)));
			}
		}
		const feed = dom.append(this.main, $('section.ac-card'));
		dom.append(feed, $('h2', undefined, localize('timeline', "Timeline")));
		this.activityList(feed, 50);
	}

	// --- Plugins & Skills

	private renderPlugins(): void {
		const actions = this.header(localize('plugins.title', "Plugins & Skills"), localize('plugins.subtitle', "Give your agents ready-made abilities. Preloaded ones are added to every new project."));
		this.button(actions, localize('plugins.marketplace', "Full marketplace"), () => this.openDeveloperView(undefined, 'workbench.view.extensions'), { codicon: Codicon.linkExternal, title: localize('plugins.marketplaceTitle', "Browse all extensions in the developer view") });
		const kinds: Record<string, string> = { skill: localize('kind.skill', "Skill"), plugin: localize('kind.plugin', "Plugin"), connector: localize('kind.connector', "Connector") };
		const grid = dom.append(this.main, $('.ac-grid.ac-grid-wide'));
		for (const item of PLUGIN_CATALOG) {
			const state = this.model.plugin(item.id);
			const card = dom.append(grid, $('section.ac-card.ac-plugin-card'));
			const top = dom.append(card, $('.ac-agent-top'));
			dom.append(top, $(`.ac-agent-badge.kind-${item.kind}`, undefined, initials(item.name)));
			const title = dom.append(top, $('div'));
			dom.append(title, $('h3', undefined, item.name));
			dom.append(title, $('div.ac-muted.ac-small', undefined, kinds[item.kind]));
			if (state.preload) {
				dom.append(top, $('span.ac-chip.status-building', undefined, localize('preloaded', "Preloaded")));
			}
			dom.append(card, $('p.ac-muted', undefined, item.description));
			const row = dom.append(card, $('.ac-row'));
			if (state.installed) {
				this.button(row, localize('added', "Added"), () => this.model.setPlugin(item.id, false, false), { codicon: Codicon.check, title: localize('remove', "Remove") });
				this.button(row, state.preload ? localize('unpreload', "Don't preload") : localize('preload', "Preload for new projects"), () => this.model.setPlugin(item.id, true, !state.preload), { quiet: true });
			} else {
				this.button(row, localize('addPlugin', "Add"), () => this.model.setPlugin(item.id, true, false), { primary: true, codicon: Codicon.add });
			}
		}
	}

	// --- Settings

	private renderSettings(): void {
		this.header(localize('settings.title', "Settings"), localize('settings.subtitle', "Make the console your own."));

		const brand = dom.append(this.main, $('section.ac-card.ac-settings'));
		dom.append(brand, $('h2', undefined, localize('settings.brand', "Brand")));
		dom.append(brand, $('label.ac-label', { for: 'ac-brand-name' }, localize('settings.name', "Name shown in the menu")));
		const name = dom.append(brand, $<HTMLInputElement>('input#ac-brand-name.ac-input'));
		name.value = this.brandName;
		dom.append(brand, $('label.ac-label', { for: 'ac-brand-logo' }, localize('settings.logo', "Logo image address (leave empty to use initials)")));
		const logo = dom.append(brand, $<HTMLInputElement>('input#ac-brand-logo.ac-input', { placeholder: 'https://example.com/logo.svg' }));
		logo.value = this.configurationService.getValue<string>(AgentConsoleSettings.BrandLogo) ?? '';
		const row = dom.append(brand, $('.ac-row'));
		this.button(row, localize('save', "Save"), async () => {
			await this.configurationService.updateValue(AgentConsoleSettings.BrandName, name.value.trim(), ConfigurationTarget.USER);
			await this.configurationService.updateValue(AgentConsoleSettings.BrandLogo, logo.value.trim(), ConfigurationTarget.USER);
			this.notificationService.info(localize('saved', "Saved."));
		}, { primary: true });

		const start = dom.append(this.main, $('section.ac-card.ac-settings'));
		dom.append(start, $('h2', undefined, localize('settings.start', "When the app opens")));
		const startIn = this.configurationService.getValue<string>(AgentConsoleSettings.StartIn);
		const choices = dom.append(start, $('.ac-template-grid'));
		for (const [value, label, description] of [
			['console', localize('start.console', "Console"), localize('start.consoleD', "Projects, agents and progress (recommended)")],
			['developer', localize('start.developer', "Developer view"), localize('start.developerD', "The code editor, for technical users")],
		] as const) {
			const button = dom.append(choices, $('button.ac-template', { type: 'button', 'aria-pressed': String(startIn === value) }, $('strong', undefined, label), $('span.ac-muted', undefined, description)));
			this.renderStore.add(dom.addDisposableListener(button, dom.EventType.CLICK, async () => {
				await this.configurationService.updateValue(AgentConsoleSettings.StartIn, value, ConfigurationTarget.USER);
				this.render();
			}));
		}

		const appearance = dom.append(this.main, $('section.ac-card.ac-settings'));
		dom.append(appearance, $('h2', undefined, localize('settings.appearance', "Appearance")));
		dom.append(appearance, $('p.ac-muted', undefined, localize('settings.appearanceD', "Colours follow the selected theme.")));
		this.button(dom.append(appearance, $('.ac-row')), localize('settings.theme', "Change theme"), () => this.commandService.executeCommand('workbench.action.selectTheme'), { codicon: Codicon.symbolColor });
	}
}

/** A file whose first kilobyte holds control characters below tab is treated as binary. */
function looksBinary(text: string): boolean {
	const end = Math.min(text.length, 1024);
	for (let i = 0; i < end; i++) {
		if (text.charCodeAt(i) < 9) {
			return true;
		}
	}
	return false;
}
