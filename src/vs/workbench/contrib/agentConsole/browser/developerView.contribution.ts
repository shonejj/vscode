/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { Registry } from '../../../../platform/registry/common/platform.js';

/**
 * Calmer defaults for the developer view, the classic workbench that Agent
 * Console opens for technical users. They are only defaults: anyone can change
 * them in Settings.
 */
Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).registerDefaultConfigurations([{
	preventExperimentOverride: true,
	overrides: {
		'editor.minimap.enabled': false,
		'breadcrumbs.enabled': false,
		'editor.stickyScroll.enabled': false,
		'editor.overviewRulerBorder': false,
		'editor.hideCursorInOverviewRuler': true,
		'editor.renderLineHighlight': 'gutter',
		'workbench.tips.enabled': false,
		'editor.padding.top': 12,
		'editor.wordWrap': 'on',
		'editor.smoothScrolling': true,
		'workbench.list.smoothScrolling': true,
		'editor.cursorSmoothCaretAnimation': 'on',
		'files.autoSave': 'afterDelay',
	}
}]);
