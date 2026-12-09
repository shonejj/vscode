/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { autorun } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../../workbench/common/contributions.js';
import { ICustomViewService } from '../../../../workbench/contrib/sessions/browser/customView.js';
import { SessionsNavigationMenu } from '../../../../workbench/contrib/sessions/browser/views/sessionsListCommon.js';
import { toErrorMessage } from '../../../../base/common/errorMessage.js';
import { AgentConsoleEngineService, IAgentConsoleEngineService } from './agentConsoleEngine.js';
import { AGENT_CONSOLE_DEFAULT_AGENT_SETTING, AgentConsoleProjects } from './agentConsoleProjects.js';
import { AGENT_CONSOLE_BRAND_LOGO_SETTING, AGENT_CONSOLE_BRAND_NAME_SETTING, AgentConsoleAgentsView, AgentConsoleHomeView, SHOW_AGENTS_COMMAND_ID } from './agentConsoleViews.js';

const HOME_VIEW_ID = 'agentConsole.home';
const AGENTS_VIEW_ID = 'agentConsole.agents';
const SHOW_HOME_COMMAND_ID = 'agentConsole.showHome';
const NEW_PROJECT_COMMAND_ID = 'agentConsole.newProject';
const OPEN_DEVELOPER_VIEW_COMMAND_ID = 'agentConsole.openDeveloperView';
const HOME_SHOWN_STORAGE_KEY = 'agentConsole.homeShown';

const AgentConsoleHomeMenu = new MenuId('AgentConsoleHome');

/** Whether this window was served by the Agent Console launcher. */
const AgentConsoleEnabledContext = new RawContextKey<boolean>('agentConsole.enabled', false);
/** The console page shown in place of the sessions, if any. */
const AgentConsolePageContext = new RawContextKey<string>('agentConsole.page', '');

const category = localize2('agentConsole.category', "Agent Console");

Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).registerConfiguration({
	id: 'agentConsole',
	title: localize('agentConsole.settings', "Agent Console"),
	type: 'object',
	properties: {
		[AGENT_CONSOLE_BRAND_NAME_SETTING]: {
			type: 'string',
			default: '',
			description: localize('agentConsole.brandName', "Name shown on the console's home page. Leave empty to use the product name."),
		},
		[AGENT_CONSOLE_BRAND_LOGO_SETTING]: {
			type: 'string',
			default: '',
			description: localize('agentConsole.brandLogo', "Address of a logo image (https or a data URL) shown next to the name. Leave empty to show the name's initials."),
		},
		[AGENT_CONSOLE_DEFAULT_AGENT_SETTING]: {
			type: 'string',
			default: '',
			description: localize('agentConsole.defaultAgent', "Agent that new projects use, such as `claude`, `codex` or `copilot`. Leave empty to use the first connected agent."),
		},
	},
});

registerSingleton(IAgentConsoleEngineService, AgentConsoleEngineService, InstantiationType.Delayed);

/**
 * Adds the console's pages to the Agents window when the launcher served it:
 * Home and Agents in the sidebar, above the sessions, which list each
 * project's agent sessions.
 */
class AgentConsoleContribution extends Disposable {

	static readonly ID = 'sessions.contrib.agentConsole';

	constructor(
		@IAgentConsoleEngineService engine: IAgentConsoleEngineService,
		@ICustomViewService customViewService: ICustomViewService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IStorageService storageService: IStorageService,
	) {
		super();
		if (!engine.configuration) {
			return;
		}
		AgentConsoleEnabledContext.bindTo(contextKeyService).set(true);

		this._register(customViewService.registerCustomView({
			id: HOME_VIEW_ID,
			ctor: new SyncDescriptor(AgentConsoleHomeView),
			actions: { style: 'buttonBar', menuId: AgentConsoleHomeMenu },
		}, { restore: true }));
		this._register(customViewService.registerCustomView({
			id: AGENTS_VIEW_ID,
			ctor: new SyncDescriptor(AgentConsoleAgentsView),
		}, { restore: true }));

		const page = AgentConsolePageContext.bindTo(contextKeyService);
		this._register(autorun(reader => {
			const id = customViewService.activeCustomView.read(reader)?.id;
			page.set(id === HOME_VIEW_ID ? 'home' : id === AGENTS_VIEW_ID ? 'agents' : '');
		}));

		void engine.refresh();

		// Business users land on Home the first time; later starts restore where they were.
		if (!storageService.getBoolean(HOME_SHOWN_STORAGE_KEY, StorageScope.APPLICATION, false)) {
			storageService.store(HOME_SHOWN_STORAGE_KEY, true, StorageScope.APPLICATION, StorageTarget.MACHINE);
			customViewService.showCustomView(HOME_VIEW_ID);
		}
	}
}

registerWorkbenchContribution2(AgentConsoleContribution.ID, AgentConsoleContribution, WorkbenchPhase.BlockRestore);

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: SHOW_HOME_COMMAND_ID,
			title: localize2('agentConsole.home', "Home"),
			category,
			icon: Codicon.home,
			f1: true,
			precondition: AgentConsoleEnabledContext,
			toggled: AgentConsolePageContext.isEqualTo('home'),
			menu: [{ id: SessionsNavigationMenu, group: 'navigation', order: 1, when: AgentConsoleEnabledContext }],
		});
	}
	run(accessor: ServicesAccessor): void {
		accessor.get(ICustomViewService).showCustomView(HOME_VIEW_ID);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: SHOW_AGENTS_COMMAND_ID,
			title: localize2('agentConsole.agents', "Agents"),
			category,
			icon: Codicon.key,
			f1: true,
			precondition: AgentConsoleEnabledContext,
			toggled: AgentConsolePageContext.isEqualTo('agents'),
			menu: [{ id: SessionsNavigationMenu, group: 'navigation', order: 2, when: AgentConsoleEnabledContext }],
		});
	}
	run(accessor: ServicesAccessor): void {
		accessor.get(ICustomViewService).showCustomView(AGENTS_VIEW_ID);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: NEW_PROJECT_COMMAND_ID,
			title: localize2('agentConsole.newProject', "New Project"),
			category,
			icon: Codicon.newFolder,
			f1: true,
			precondition: AgentConsoleEnabledContext,
			menu: [{ id: AgentConsoleHomeMenu, group: 'navigation', order: 2 }],
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const quickInputService = accessor.get(IQuickInputService);
		const notificationService = accessor.get(INotificationService);
		const projects = accessor.get(IInstantiationService).createInstance(AgentConsoleProjects);
		const name = await quickInputService.input({
			title: localize('newProject.title', "New Project"),
			prompt: localize('newProject.namePrompt', "Name the project"),
			placeHolder: localize('newProject.namePlaceholder', "Clinic booking page"),
			validateInput: async value => value.trim() ? undefined : localize('newProject.nameRequired', "Give the project a name."),
		});
		if (!name) {
			return;
		}
		const brief = await quickInputService.input({
			title: localize('newProject.title', "New Project"),
			prompt: localize('newProject.briefPrompt', "What should the agent build? You can also say it in the chat."),
			placeHolder: localize('newProject.briefPlaceholder', "A page where patients pick a service and a time"),
		});
		if (brief === undefined) {
			return;
		}
		try {
			await projects.startProject(name.trim(), brief.trim(), projects.getPreferredAgentId());
		} catch (error) {
			notificationService.error(localize('newProject.failed', "Could not start the project: {0}", toErrorMessage(error)));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: OPEN_DEVELOPER_VIEW_COMMAND_ID,
			title: localize2('agentConsole.developerView', "Developer View"),
			category,
			icon: Codicon.code,
			f1: true,
			precondition: AgentConsoleEnabledContext,
			menu: [
				{ id: SessionsNavigationMenu, group: 'navigation', order: 3, when: AgentConsoleEnabledContext },
				{ id: AgentConsoleHomeMenu, group: 'navigation', order: 1 },
			],
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const url = accessor.get(IProductService).agentConsole?.developerViewUrl;
		if (!url) {
			accessor.get(INotificationService).info(localize('developerView.off', "The developer view is turned off. Start the console without --no-developer-view to use it."));
			return;
		}
		await accessor.get(IOpenerService).open(URI.parse(url), { openExternal: true });
	}
});
