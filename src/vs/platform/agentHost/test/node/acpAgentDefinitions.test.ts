/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { readAcpAgentDefinitions } from '../../node/acp/acpAgentDefinitions.js';

suite('readAcpAgentDefinitions', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	function read(value: string | undefined): { agents: ReturnType<typeof readAcpAgentDefinitions>; warnings: string[] } {
		const warnings: string[] = [];
		const agents = readAcpAgentDefinitions(value, message => warnings.push(message));
		return { agents, warnings };
	}

	test('reads agents with defaults for optional fields', () => {
		const { agents, warnings } = read(JSON.stringify([
			{ id: 'hermes', displayName: 'Hermes', command: 'hermes', args: ['acp'], env: { OPENROUTER_API_KEY: 'k', IGNORED: 1 } },
			{ id: 'pi', command: 'pi-acp' },
		]));
		assert.deepStrictEqual({ agents, warnings }, {
			agents: [
				{ id: 'hermes', displayName: 'Hermes', description: undefined, command: 'hermes', args: ['acp'], env: { OPENROUTER_API_KEY: 'k' } },
				{ id: 'pi', displayName: 'pi', description: undefined, command: 'pi-acp', args: [], env: {} },
			],
			warnings: [],
		});
	});

	test('skips built-in ids, repeated ids and malformed entries', () => {
		const { agents, warnings } = read(JSON.stringify([
			{ id: 'claude', command: 'x' },
			{ id: 'goose', command: 'goose', args: ['acp'] },
			{ id: 'goose', command: 'other' },
			{ id: 'Bad Id', command: 'x' },
			{ id: 'nocommand' },
		]));
		assert.deepStrictEqual({ ids: agents.map(a => a.id), warnings: warnings.length }, { ids: ['goose'], warnings: 4 });
	});

	test('reports values that are not a JSON array', () => {
		assert.deepStrictEqual(read(undefined), { agents: [], warnings: [] });
		assert.deepStrictEqual(read('{').agents, []);
		assert.strictEqual(read('{').warnings.length, 1);
		assert.strictEqual(read('{"id":"x"}').warnings.length, 1);
	});
});
