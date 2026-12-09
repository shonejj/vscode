/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { SessionStatus } from '../../../../../workbench/services/sessions/common/session.js';
import { getProjectActivity, ProjectActivity } from '../../browser/agentConsoleProjects.js';

suite('Agent Console - project activity', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('shows the most urgent status of the project\'s sessions', () => {
		assert.deepStrictEqual([
			getProjectActivity([]),
			getProjectActivity([SessionStatus.Untitled]),
			getProjectActivity([SessionStatus.Completed]),
			getProjectActivity([SessionStatus.Completed, SessionStatus.Error]),
			getProjectActivity([SessionStatus.Error, SessionStatus.InProgress]),
			getProjectActivity([SessionStatus.InProgress, SessionStatus.NeedsInput, SessionStatus.Completed]),
		], [
			ProjectActivity.NotStarted,
			ProjectActivity.NotStarted,
			ProjectActivity.Done,
			ProjectActivity.Failed,
			ProjectActivity.Working,
			ProjectActivity.NeedsInput,
		]);
	});
});
