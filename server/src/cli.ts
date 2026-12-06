#!/usr/bin/env node
/* pglens: the formatter on the command line.
 *
 *   pglens format [--check] [--diff] file.sql...
 *
 * Formats files in place.  --check changes nothing and exits 1 if any file
 * would change (for CI or a pre-commit hook); --diff prints the changed
 * lines instead of writing.
 */

import * as fs from 'fs';
import { syntaxReady } from './core/syntax';
import { changedLines, format } from './core/format';

function usage(): never {
	console.error('usage: pglens format [--check] [--diff] file.sql...');
	process.exit(2);
}

async function main(argv: string[]): Promise<number> {
	const [cmd, ...rest] = argv;
	if (cmd !== 'format') usage();
	const check = rest.includes('--check');
	const diff = rest.includes('--diff');
	const files = rest.filter(a => !a.startsWith('--'));
	if (!files.length) usage();
	await syntaxReady;
	let status = 0;
	for (const f of files) {
		let text: string;
		try { text = fs.readFileSync(f, 'utf8'); } catch (e) {
			console.error(`${f}: ${(e as Error).message}`);
			status = 2;
			continue;
		}
		const r = format(text);
		if (r.error) {
			console.error(`${f}: ${r.error}`);
			status = 2;
			continue;
		}
		if (r.text === text) continue;
		const lines = changedLines(text, r.text);
		if (check) {
			console.log(`${f}: ${lines.length} line${lines.length === 1 ? '' : 's'} would change`);
			status = Math.max(status, 1);
		} else if (diff) {
			for (const c of lines) console.log(`${f}:${c.line + 1}\n- ${c.before}\n+ ${c.after}`);
		} else {
			fs.writeFileSync(f, r.text);
			console.log(`${f}: ${lines.length} line${lines.length === 1 ? '' : 's'} changed`);
		}
	}
	return status;
}

main(process.argv.slice(2)).then(code => process.exit(code), e => { console.error(e); process.exit(2); });
