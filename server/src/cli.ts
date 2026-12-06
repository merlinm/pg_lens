#!/usr/bin/env node
/* pglens: the formatter on the command line.
 *
 *   pglens format [--check] [--diff] [--indent N] [--width N] file.sql...
 *
 * Formats files in place.  --check changes nothing and exits 1 if any file
 * would change (for CI or a pre-commit hook); --diff prints the changed
 * lines instead of writing.  Indent and width come from the nearest
 * .pglens.json above each file ("format": { "indent": 2, "width": 80 }),
 * and the flags override it.
 */

import * as fs from 'fs';
import * as path from 'path';
import { syntaxReady } from './core/syntax';
import { FormatOptions, format, formatOptions, lineHunks } from './core/format';

const USAGE = 'usage: pglens format [--check] [--diff] [--indent N] [--width N] file.sql...';

function usage(message?: string): never {
	if (message) console.error(`pglens: ${message}`);
	console.error(USAGE);
	process.exit(2);
}

type FormatConfig = { indent?: unknown; width?: unknown };

/** the "format" section of the nearest .pglens.json at or above dir */
const configs = new Map<string, FormatConfig | undefined>();
function configFor(dir: string): FormatConfig | undefined {
	if (configs.has(dir)) return configs.get(dir);
	const f = path.join(dir, '.pglens.json');
	let found: FormatConfig | undefined;
	if (fs.existsSync(f)) {
		try { found = JSON.parse(fs.readFileSync(f, 'utf8')).format ?? {}; } catch (e) {
			console.error(`${f}: ${(e as Error).message}`);
			found = {};
		}
	} else {
		const up = path.dirname(dir);
		found = up !== dir ? configFor(up) : undefined;
	}
	configs.set(dir, found);
	return found;
}

async function main(argv: string[]): Promise<number> {
	const [cmd, ...rest] = argv;
	if (cmd !== 'format') usage();
	let check = false, diff = false;
	const flags: { indent?: number; width?: number } = {};
	const files: string[] = [];
	for (let k = 0; k < rest.length; k++) {
		const a = rest[k];
		const m = /^--(indent|width)(?:=(.*))?$/.exec(a);
		if (m) {
			const key = m[1] as 'indent' | 'width';
			const v = m[2] ?? rest[++k];
			const n = Number(v);
			if (v === undefined || !Number.isInteger(n)) usage(`--${key} needs a whole number`);
			if (formatOptions({ [key]: n })[key] !== n) usage(key === 'indent' ? '--indent is 1 to 8' : '--width is 40 to 400');
			flags[key] = n;
		} else if (a === '--check') check = true;
		else if (a === '--diff') diff = true;
		else if (a.startsWith('--')) usage(`unknown option ${a}`);
		else files.push(a);
	}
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
		const opt: FormatOptions = formatOptions({ ...configFor(path.dirname(path.resolve(f))), ...flags });
		const r = format(text, opt);
		if (r.error) {
			console.error(`${f}: ${r.error}`);
			status = 2;
			continue;
		}
		if (r.text === text) continue;
		const hunks = lineHunks(text, r.text);
		const old = text.split('\n');
		const count = hunks.reduce((s, h) => s + Math.max(h.end - h.start, h.lines.length), 0);
		const what = `${count} line${count === 1 ? '' : 's'}`;
		if (check) {
			console.log(`${f}: ${what} would change`);
			status = Math.max(status, 1);
		} else if (diff) {
			for (const h of hunks) {
				console.log(`${f}:${h.start + 1}`);
				for (const l of old.slice(h.start, h.end)) console.log('- ' + l);
				for (const l of h.lines) console.log('+ ' + l);
			}
		} else {
			fs.writeFileSync(f, r.text);
			console.log(`${f}: ${what} changed`);
		}
	}
	return status;
}

main(process.argv.slice(2)).then(code => process.exit(code), e => { console.error(e); process.exit(2); });
