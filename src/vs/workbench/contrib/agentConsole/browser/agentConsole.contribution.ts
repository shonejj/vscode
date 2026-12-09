/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/agentConsole.css';
import './media/developerView.css';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../nls.js';
import { MenuId, MenuRegistry } from '../../../../platform/actions/common/actions.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService } from '../../../services/layout/browser/layoutService.js';
import { ILifecycleService, LifecyclePhase } from '../../../services/lifecycle/common/lifecycle.js';
import { IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { AgentConsoleModel } from './agentConsoleModel.js';
import { AgentConsoleSettings, AgentConsoleView } from './agentConsoleView.js';

const SHOW_CONSOLE_COMMAND = 'agentConsole.show';
const SHOW_DEVELOPER_VIEW_COMMAND = 'agentConsole.showDeveloperView';

const configurationRegistry = Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration);

configurationRegistry.registerConfiguration({
	id: 'agentConsole',
	title: localize('agentConsoleConfigurationTitle', "Agent Console"),
	type: 'object',
	properties: {
		[AgentConsoleSettings.BrandName]: {
			type: 'string',
			default: '',
			description: localize('brandName', "Name shown in the console's menu and header. Leave empty to use the product name."),
		},
		[AgentConsoleSettings.BrandLogo]: {
			type: 'string',
			default: '',
			description: localize('brandLogo', "Address of a logo image shown next to the name. Leave empty to show the name's initials."),
		},
		[AgentConsoleSettings.StartIn]: {
			type: 'string',
			enum: ['console', 'developer'],
			enumDescriptions: [
				localize('startIn.console', "Open the console: projects, agents and progress."),
				localize('startIn.developer', "Open the developer view: the code editor."),
			],
			default: 'console',
			description: localize('startIn', "Which view opens when the app starts."),
		},
	}
});

/**
 * Calmer defaults for the developer view. These are only defaults: users can
 * still change any of them in Settings.
 */
configurationRegistry.registerDefaultConfigurations([{
	preventExperimentOverride: true,
	overrides: {
		'editor.minimap.enabled': false,
		'breadcrumbs.enabled': false,
		'editor.stickyScroll.enabled': false,
		'editor.overviewRulerBorder': false,
		'editor.hideCursorInOverviewRuler': true,
		'editor.renderLineHighlight': 'gutter',
		'workbench.tips.enabled': false,
		'editor.fontSize': 14,
		'editor.lineHeight': 22,
		'editor.padding.top': 16,
		'editor.wordWrap': 'on',
		'workbench.tree.indent': 14,
		'editor.smoothScrolling': true,
		'workbench.list.smoothScrolling': true,
		'editor.cursorBlinking': 'smooth',
		'editor.cursorSmoothCaretAnimation': 'on',
		'files.autoSave': 'afterDelay',
	}
}]);

/**
 * Shows the console over the workbench, and switches between it and the
 * developer view (the classic workbench).
 */
class AgentConsoleContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.agentConsole';

	private readonly view: AgentConsoleView;
	private readonly backEntry = this._register(new MutableDisposable<IStatusbarEntryAccessor>());

	constructor(
		@IInstantiationService instantiationService: IInstantiationService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
		@IStatusbarService private readonly statusbarService: IStatusbarService,
		@IConfigurationService configurationService: IConfigurationService,
		@IEditorService private readonly editorService: IEditorService,
		@ICommandService private readonly commandService: ICommandService,
		@IFileService private readonly fileService: IFileService,
		@ILifecycleService lifecycleService: ILifecycleService,
	) {
		super();

		const model = this._register(instantiationService.createInstance(AgentConsoleModel));
		this.view = this._register(instantiationService.createInstance(AgentConsoleView, layoutService.mainContainer, model, (resource?: URI, command?: string) => this.showDeveloperView(resource, command)));

		this._register(CommandsRegistry.registerCommand(SHOW_CONSOLE_COMMAND, () => this.showConsole()));
		this._register(CommandsRegistry.registerCommand(SHOW_DEVELOPER_VIEW_COMMAND, () => this.showDeveloperView()));

		if (configurationService.getValue<string>(AgentConsoleSettings.StartIn) === 'developer') {
			this.showDeveloperView();
		} else {
			this.showConsole();
			// The workbench grid is created after this runs: shield it once it exists.
			lifecycleService.when(LifecyclePhase.Restored).then(() => this.view.refresh());
		}
	}

	private showConsole(): void {
		this.backEntry.clear();
		this.view.setVisible(true);
	}

	private async showDeveloperView(resource?: URI, command?: string): Promise<void> {
		this.view.setVisible(false);
		this.backEntry.value = this.statusbarService.addEntry({
			name: localize('backToConsole', "Back to console"),
			text: `$(home) ${localize('backToConsoleShort', "Back to {0}", this.view.brandName)}`,
			ariaLabel: localize('backToConsole', "Back to console"),
			tooltip: localize('backToConsoleTooltip', "Return to projects, agents and progress"),
			command: SHOW_CONSOLE_COMMAND,
			kind: 'prominent',
		}, 'status.agentConsole.back', StatusbarAlignment.LEFT, Number.MAX_VALUE);

		if (command) {
			await this.commandService.executeCommand(command);
		} else if (resource) {
			const stat = await this.fileService.stat(resource).catch(() => undefined);
			if (stat?.isDirectory) {
				await this.commandService.executeCommand('revealInExplorer', resource);
			} else {
				await this.editorService.openEditor({ resource });
			}
		}
		this.layoutService.focus();
	}
}

registerWorkbenchContribution2(AgentConsoleContribution.ID, AgentConsoleContribution, WorkbenchPhase.BlockRestore);

for (const [id, title] of [
	[SHOW_CONSOLE_COMMAND, localize2('showConsole', "Open Console")],
	[SHOW_DEVELOPER_VIEW_COMMAND, localize2('showDeveloperView', "Open Developer View")],
] as const) {
	MenuRegistry.appendMenuItem(MenuId.CommandPalette, { command: { id, title, category: localize2('agentConsoleCategory', "Agent Console") } });
}
