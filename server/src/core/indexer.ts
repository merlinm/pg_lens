/* Reading a file's definitions: tables, views, composite types, functions
 * and ALTER TABLE ... ADD COLUMN.  Token based, so a statement the grammar
 * can't parse still contributes what it defines.
 */

import { identName, lex, significant, Token } from './lexer';
import { split } from './splitter';
import { parseFunctionHeader } from './plpgsql';
import { Column, ColumnAddition, FileIndex, ForeignImport, FunctionDef, Relation, TriggerDef } from './model';

const TABLE_ELEMENT_KEYWORDS = new Set(['constraint', 'primary', 'unique', 'check', 'foreign', 'exclude', 'like']);
const COLUMN_STOP = new Set(['not', 'null', 'default', 'primary', 'unique', 'check', 'references', 'constraint',
	'generated', 'collate', 'compression', 'storage']);

function splitTopLevel(toks: Token[]): Token[][] {
	const out: Token[][] = [[]];
	let depth = 0;
	for (const t of toks) {
		if (t.text === '(' || t.text === '[') depth++;
		else if (t.text === ')' || t.text === ']') depth--;
		if (depth === 0 && t.text === ',') { out.push([]); continue; }
		out[out.length - 1].push(t);
	}
	return out.filter(a => a.length > 0);
}

function parenAt(toks: Token[], open: number): { inner: Token[]; close: number } {
	let depth = 0;
	for (let i = open; i < toks.length; i++) {
		if (toks[i].text === '(') depth++;
		else if (toks[i].text === ')') {
			depth--;
			if (depth === 0) return { inner: toks.slice(open + 1, i), close: i };
		}
	}
	return { inner: toks.slice(open + 1), close: toks.length };
}

function typeText(doc: string, toks: Token[]): string | undefined {
	let e = 0;
	let depth = 0;
	while (e < toks.length) {
		const t = toks[e];
		if (t.text === '(') depth++;
		else if (t.text === ')') depth--;
		if (depth === 0 && t.kind === 'word' && COLUMN_STOP.has(t.name!)) break;
		e++;
	}
	if (e === 0) return undefined;
	return doc.slice(toks[0].start, toks[e - 1].end).replace(/\s+/g, ' ').toLowerCase();
}

function columnFrom(doc: string, uri: string, el: Token[]): Column | undefined {
	const first = el[0];
	const name = identName(first);
	if (!name) return undefined;
	if (first.kind === 'word' && TABLE_ELEMENT_KEYWORDS.has(name)) return undefined;
	return { name, type: typeText(doc, el.slice(1)), loc: { uri, start: first.start, end: first.end } };
}

/** [schema.]name at index i; returns the index after it */
function objectName(toks: Token[], i: number): { schema?: string; name?: string; tok?: Token; next: number } {
	const a = toks[i];
	if (!identName(a)) return { next: i };
	if (toks[i + 1]?.text === '.' && identName(toks[i + 2])) {
		return { schema: identName(a), name: identName(toks[i + 2]), tok: toks[i + 2], next: i + 3 };
	}
	return { name: identName(a), tok: a, next: i + 1 };
}

function skipWords(toks: Token[], i: number, words: string[]): number {
	while (i < toks.length && words.includes(identName(toks[i]) ?? '')) i++;
	return i;
}

/** statements inside a function body: CREATE and ALTER that begin after ';', BEGIN, THEN, ELSE or LOOP */
export function bodyStatements(masked: string, start: number, end: number): { tokens: Token[]; end: number }[] {
	const toks = significant(lex(masked.slice(start, end), start, false));
	const out: { tokens: Token[]; end: number }[] = [];
	const openers = new Set(['begin', 'then', 'else', 'loop']);
	for (let i = 0; i < toks.length; i++) {
		const w = identName(toks[i]);
		if (w !== 'create' && w !== 'alter') continue;
		const prev = toks[i - 1];
		if (prev && prev.text !== ';' && !openers.has(identName(prev) ?? '')) continue;
		let j = i;
		let depth = 0;
		while (j < toks.length && !(depth === 0 && toks[j].text === ';')) {
			if (toks[j].text === '(') depth++;
			else if (toks[j].text === ')') depth--;
			j++;
		}
		out.push({ tokens: toks.slice(i, j), end: j < toks.length ? toks[j].start : end });
		i = j;
	}
	return out;
}

/** tables created inside one function body, up to offset `before` */
export function indexBody(uri: string, masked: string, start: number, end: number, before: number): Relation[] {
	const stmts = bodyStatements(masked, start, end).filter(s => s.tokens[0].start < before);
	return indexStatements(uri, masked, stmts).relations;
}

export function indexFile(uri: string, doc: string): FileIndex {
	const { statements, masked } = split(doc);
	const index = indexStatements(uri, masked, statements.map(st => ({ tokens: st.tokens, end: st.end })));
	const imports = foreignImports(doc);
	if (imports.length) index.imports = imports;
	return index;
}

/**
 * The text of a file with string literals opened up: each literal becomes
 * its contents, adjacent literals join (as PostgreSQL joins them across a
 * newline), and dollar-quoted bodies are read the same way, recursively.
 * Dynamic SQL is written as strings, so this is where its statements are.
 */
function flatText(text: string, psql: boolean): string {
	const out: string[] = [];
	for (const t of lex(text, 0, psql)) {
		if (t.kind === 'comment') continue;
		if (t.kind === 'dollar') out.push(flatText(text.slice(t.bodyStart!, t.bodyEnd!), false));
		else if (t.kind === 'string') {
			const q = t.text.indexOf("'");
			out.push(t.text.slice(q + 1, t.text.endsWith("'") ? -1 : undefined).replace(/''/g, "'").replace(/\\(.)/g, '$1'));
		} else out.push(t.text);
	}
	return out.join(' ');
}

const IDENT_RE = '("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)';
const IMPORT_RE = new RegExp(
	`\\bimport\\s+foreign\\s+schema\\s+${IDENT_RE}\\s+(?:(limit\\s+to|except)\\s*\\(([^)]*)\\)\\s*)?`
	+ `from\\s+server\\s+${IDENT_RE}\\s+into\\s+${IDENT_RE}`, 'gi');

function unquote(name: string): string {
	return name.startsWith('"') ? name.slice(1, -1).replace(/""/g, '"') : name.toLowerCase();
}

export function foreignImports(doc: string): ForeignImport[] {
	if (!/import/i.test(doc)) return [];
	const flat = flatText(doc, true);
	const out: ForeignImport[] = [];
	for (const m of flat.matchAll(IMPORT_RE)) {
		const list = m[3]?.split(',').map(x => x.trim()).filter(Boolean).map(unquote);
		const mode = m[2]?.toLowerCase().replace(/\s+/g, ' ');
		out.push({
			remoteSchema: unquote(m[1]), server: unquote(m[4]), into: unquote(m[5]),
			limitTo: mode === 'limit to' ? list : undefined, except: mode === 'except' ? list : undefined,
		});
	}
	return out;
}

function indexStatements(uri: string, masked: string, initial: { tokens: Token[]; end: number }[]): FileIndex {
	const relations: Relation[] = [];
	const functions: FunctionDef[] = [];
	const additions: ColumnAddition[] = [];
	const triggers: TriggerDef[] = [];

	const queue = [...initial];
	for (let q = 0; q < queue.length; q++) {
		const st = queue[q];
		const s = st.tokens;
		if (s.length === 0) continue;
		/* DO blocks: schema set up conditionally (bootstraps, upgrades) */
		if (identName(s[0]) === 'do') {
			const body = s.find(t => t.kind === 'dollar' || t.kind === 'string');
			if (body?.kind === 'dollar') queue.push(...bodyStatements(masked, body.bodyStart!, body.bodyEnd!));
			else if (body) queue.push(...bodyStatements(masked, body.start + 1, body.end - 1));
			continue;
		}
		if (identName(s[0]) === 'create') {
			/* CREATE [OR REPLACE] [CONSTRAINT] TRIGGER name ... ON table ... EXECUTE FUNCTION|PROCEDURE f(...) */
			const ti = skipWords(s, 1, ['or', 'replace', 'constraint']);
			if (identName(s[ti]) === 'trigger') {
				const on = s.findIndex((t, k) => k > ti + 1 && identName(t) === 'on');
				const ex = s.findIndex((t, k) => k > on && identName(t) === 'execute');
				const kw = identName(s[ex + 1]);
				if (on > 0 && ex > 0 && (kw === 'function' || kw === 'procedure')) {
					const table = objectName(s, on + 1);
					const fn = objectName(s, ex + 2);
					if (table.name && fn.name) triggers.push({ table: { schema: table.schema, name: table.name }, function: { schema: fn.schema, name: fn.name } });
				}
				continue;
			}
			const fn = parseFunctionHeader(masked, uri, s);
			if (fn) {
				functions.push(fn);
				/* tables a function creates (temp tables, upgrade steps) are tables too */
				if (fn.body) queue.push(...bodyStatements(masked, fn.body.start, fn.body.end));
				continue;
			}
			if (identName(s[1]) === 'sequence' || (identName(s[2]) === 'sequence')) {
				const at = s.findIndex(t => identName(t) === 'sequence');
				let i = at + 1;
				if (identName(s[i]) === 'if' && identName(s[i + 1]) === 'not' && identName(s[i + 2]) === 'exists') i += 3;
				const on = objectName(s, i);
				if (on.name) {
					relations.push({
						schema: on.schema, name: on.name, kind: 'table', loc: { uri, start: on.tok!.start, end: on.tok!.end },
						columns: [{ name: 'last_value', type: 'bigint' }, { name: 'log_cnt', type: 'bigint' }, { name: 'is_called', type: 'boolean' }],
					});
				}
				continue;
			}

			let i = skipWords(s, 1, ['or', 'replace', 'temp', 'temporary', 'unlogged', 'global', 'local', 'recursive', 'foreign']);
			let kind = identName(s[i]);
			if (kind === 'materialized') { i++; kind = 'view'; }
			if (kind !== 'table' && kind !== 'view' && kind !== 'type' && kind !== 'domain') continue;
			i++;
			if (identName(s[i]) === 'if' && identName(s[i + 1]) === 'not' && identName(s[i + 2]) === 'exists') i += 3;
			const on = objectName(s, i);
			if (!on.name) continue;
			i = on.next;
			const loc = { uri, start: on.tok!.start, end: on.tok!.end };

			if (kind === 'table') {
				if (identName(s[i]) === 'partition' && identName(s[i + 1]) === 'of') {
					const parent = objectName(s, i + 2);
					if (parent.name) relations.push({ schema: on.schema, name: on.name, kind: 'table', columns: [], loc, partitionOf: { schema: parent.schema, name: parent.name } });
					continue;
				}
				const rel: Relation = { schema: on.schema, name: on.name, kind: 'table', columns: [], loc };
				if (s[i]?.text === '(') {
					const { inner, close } = parenAt(s, i);
					for (const el of splitTopLevel(inner)) {
						if (identName(el[0]) === 'like') {
							const src = objectName(el, 1);
							if (src.name) (rel.like ??= []).push({ schema: src.schema, name: src.name });
							continue;
						}
						const c = columnFrom(masked, uri, el);
						if (c) {
							rel.columns.push(c);
							/* serial columns own a sequence */
							if (c.type && /^(small|big)?serial$/.test(c.type)) {
								relations.push({
									schema: on.schema, name: `${on.name}_${c.name}_seq`, kind: 'table', loc: c.loc,
									columns: [{ name: 'last_value', type: 'bigint' }, { name: 'log_cnt', type: 'bigint' }, { name: 'is_called', type: 'boolean' }],
								});
							}
						}
					}
					i = close + 1;
				}
				/* CREATE TABLE ... AS query: columns from the query, like a view */
				const asAt = s.findIndex((t, k) => k >= i && identName(t) === 'as');
				if (rel.columns.length === 0 && asAt >= 0 && s[asAt + 1]) {
					rel.kind = 'view';
					rel.query = { uri, start: s[asAt + 1].start, end: st.end, text: masked.slice(s[asAt + 1].start, s[s.length - 1].end) };
				}
				relations.push(rel);
			} else if (kind === 'domain') {
				relations.push({ schema: on.schema, name: on.name, kind: 'type', columns: [], loc, typeKind: 'domain' });
			} else if (kind === 'type') {
				/* enums, ranges and base types: names only */
				if (identName(s[i]) !== 'as' || s[i + 1]?.text !== '(') {
					const as = identName(s[i]) === 'as' ? identName(s[i + 1]) : undefined;
					const typeKind = as === 'enum' ? 'enum' : as === 'range' ? 'range' : 'base';
					relations.push({ schema: on.schema, name: on.name, kind: 'type', columns: [], loc, typeKind });
					continue;
				}
				const rel: Relation = { schema: on.schema, name: on.name, kind: 'type', columns: [], loc };
				const { inner } = parenAt(s, i + 1);
				for (const el of splitTopLevel(inner)) {
					const c = columnFrom(masked, uri, el);
					if (c) rel.columns.push(c);
				}
				relations.push(rel);
			} else {
				const rel: Relation = { schema: on.schema, name: on.name, kind: 'view', columns: [], loc };
				if (s[i]?.text === '(') {
					const { inner, close } = parenAt(s, i);
					for (const el of splitTopLevel(inner)) {
						const n = identName(el[0]);
						if (n) rel.columns.push({ name: n, loc: { uri, start: el[0].start, end: el[0].end } });
					}
					i = close + 1;
				}
				while (i < s.length && identName(s[i]) !== 'as') i++;
				if (s[i + 1]) {
					rel.query = { uri, start: s[i + 1].start, end: st.end, text: masked.slice(s[i + 1].start, s[s.length - 1].end) };
				}
				if (rel.columns.length) rel.resolved = true;
				relations.push(rel);
			}
			continue;
		}

		if (identName(s[0]) === 'alter' && identName(s[1]) === 'table') {
			let i = 2;
			if (identName(s[i]) === 'if' && identName(s[i + 1]) === 'exists') i += 2;
			if (identName(s[i]) === 'only') i++;
			const on = objectName(s, i);
			if (!on.name) continue;
			const actions = splitTopLevel(s.slice(on.next));
			for (let a of actions) {
				if (identName(a[0]) !== 'add') continue;
				let k = 1;
				if (identName(a[k]) === 'column') k++;
				if (identName(a[k]) === 'if' && identName(a[k + 1]) === 'not' && identName(a[k + 2]) === 'exists') k += 3;
				a = a.slice(k);
				const c = columnFrom(masked, uri, a);
				if (c) additions.push({ schema: on.schema, table: on.name, column: c });
			}
		}
	}
	return triggers.length ? { uri, relations, functions, additions, triggers } : { uri, relations, functions, additions };
}
