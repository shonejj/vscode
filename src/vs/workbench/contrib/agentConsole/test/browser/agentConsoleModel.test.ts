/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { StorageScope } from '../../../../../platform/storage/common/storage.js';
import { TestSecretStorageService } from '../../../../../platform/secrets/test/common/testSecretStorageService.js';
import { TestStorageService } from '../../../../test/common/workbenchTestServices.js';
import { AgentConsoleModel } from '../../browser/agentConsoleModel.js';

suite('AgentConsoleModel', () => {

	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	function createModel(storage = disposables.add(new TestStorageService()), secrets = new TestSecretStorageService()) {
		return { model: disposables.add(new AgentConsoleModel(storage, secrets)), storage, secrets };
	}

	test('a request becomes a task and tells the user to connect the agent when it has no key', () => {
		const { model } = createModel();
		const project = model.createProject('Clinic', 'A booking page', 'booking', 'claude-code');

		model.ask(project, 'Add a contact form');

		assert.deepStrictEqual(project.tasks.map(t => [t.title, t.done]), [['Add a contact form', false]]);
		assert.deepStrictEqual(project.messages.map(m => m.role), ['user', 'system']);
		assert.strictEqual(project.status, 'planning');
	});

	test('a connected agent picks up the request and the project starts building', async () => {
		const { model, secrets } = createModel();
		await model.connect('codex', 'sk-test');
		const project = model.createProject('Tracker', '', 'internal-tool', 'codex');

		model.ask(project, 'Show feedback in a table');

		assert.strictEqual(model.isConnected('codex'), true);
		assert.strictEqual(await secrets.get('agentConsole.agentKey.codex'), 'sk-test');
		assert.deepStrictEqual(project.messages.map(m => m.role), ['user', 'agent']);
		assert.strictEqual(project.status, 'building');
	});

	test('progress counts finished tasks', () => {
		const { model } = createModel();
		const project = model.createProject('Site', '', 'landing', 'claude-code');
		model.addTask(project, 'one');
		const two = model.addTask(project, 'two');
		model.addTask(project, 'three');
		model.addTask(project, 'four');

		model.toggleTask(project, two);

		assert.deepStrictEqual(model.progress(project), { done: 1, total: 4, percent: 25 });
	});

	test('projects, keys and activity survive a reload; keys stay out of storage', async () => {
		const { model, storage, secrets } = createModel();
		await model.connect('claude-code', 'sk-ant-secret');
		model.createProject('Kept', 'brief', 'web-app', 'claude-code');

		const reloaded = createModel(storage, secrets).model;
		await new Promise(resolve => setTimeout(resolve, 0));

		assert.deepStrictEqual(reloaded.projects.map(p => p.name), ['Kept']);
		assert.strictEqual(reloaded.isConnected('claude-code'), true);
		assert.ok(reloaded.activity.length >= 2);
		assert.ok(!storage.get('agentConsole.state', StorageScope.APPLICATION)?.includes('sk-ant-secret'));
	});

	test('deleting a project removes it and records it', () => {
		const { model } = createModel();
		const project = model.createProject('Gone', '', 'empty', 'pi');

		model.deleteProject(project.id);

		assert.strictEqual(model.projects.length, 0);
		assert.match(model.activity[0].text, /Gone/);
	});
});
