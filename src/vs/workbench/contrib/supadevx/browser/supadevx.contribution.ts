/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/supadevx.css';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';

/**
 * SupaDevX: a calmer, web-app style workbench for people who build with AI
 * rather than live in an editor. These are only defaults: users can still
 * change any of them in Settings.
 */
Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).registerDefaultConfigurations([{
	preventExperimentOverride: true,
	overrides: {
		// Less chrome around the editor
		'editor.minimap.enabled': false,
		'breadcrumbs.enabled': false,
		'editor.stickyScroll.enabled': false,
		'editor.overviewRulerBorder': false,
		'editor.hideCursorInOverviewRuler': true,
		'editor.renderLineHighlight': 'gutter',
		'workbench.tips.enabled': false,

		// Roomier, document-like editing
		'editor.fontSize': 14,
		'editor.lineHeight': 22,
		'editor.padding.top': 16,
		'editor.wordWrap': 'on',
		'workbench.tree.indent': 14,

		// Feels like a web app: smooth motion, nothing to save by hand
		'editor.smoothScrolling': true,
		'workbench.list.smoothScrolling': true,
		'editor.cursorBlinking': 'smooth',
		'editor.cursorSmoothCaretAnimation': 'on',
		'files.autoSave': 'afterDelay',
	}
}]);
