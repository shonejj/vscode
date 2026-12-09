/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Builds the console page into console/web/dist: node console/web/build.ts [--watch] */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

const here = import.meta.dirname;
const root = path.join(here, '..', '..');
const esbuild = createRequire(path.join(root, 'build', 'package.json'))('esbuild') as typeof import('esbuild');
const dist = path.join(here, 'dist');

fs.mkdirSync(dist, { recursive: true });
fs.copyFileSync(path.join(here, 'index.html'), path.join(dist, 'index.html'));

const options = {
	entryPoints: [{ in: path.join(here, 'src', 'main.ts'), out: 'app' }, { in: path.join(here, 'src', 'style.css'), out: 'app' }],
	outdir: dist,
	bundle: true,
	format: 'esm' as const,
	target: 'es2022',
	minify: true,
	sourcemap: true,
	legalComments: 'none' as const,
	logLevel: 'warning' as const,
};

if (process.argv.includes('--watch')) {
	const context = await esbuild.context(options);
	await context.watch();
	console.log('Watching console/web for changes…');
} else {
	await esbuild.build(options);
	console.log('Built console/web/dist');
}
