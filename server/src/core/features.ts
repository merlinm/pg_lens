/* Completion, go to definition, hover and diagnostics, with no database. */

import { Catalog } from './catalog';
import { DocumentModel, Context } from './document';
import { identName, lex, significant } from './lexer';
import { Column, FunctionDef, Loc, Relation, functionColumns } from './model';
import { indexBody } from './indexer';
import { PlVar } from './plpgsql';
import { Binding, ParsedFragment, Scope, viewColumns } from './scope';
import { Node, ancestors, field, firstChildOfType, identText, walk } from './ts';
import { checkPlpgsql, checkSql } from './syntax';
import { Routine } from './document';

/** a column of REFERENCES t (a, b): the reference to t */
function referencedTable(column: Node): Node | undefined {
	let p = column.previousNamedSibling;
	while (p?.type === 'column') p = p.previousNamedSibling;
	return p?.type === 'object_reference' && p.previousNamedSibling?.type === 'keyword_references' ? p : undefined;
}

/** a column of a table constraint, UNIQUE (a, b) / PRIMARY KEY (a): the reference to the table created or altered */
function constrainedTable(column: Node): Node | undefined {
	if (column.parent?.type !== 'ordered_columns' || column.parent.parent?.type !== 'constraint') return undefined;
	const stmt = ancestors(column).find(a => a.type === 'create_table' || a.type === 'alter_table');
	return stmt ? firstChildOfType(stmt, 'object_reference') : undefined;
}

export type ItemKind = 'column' | 'table' | 'view' | 'type' | 'cte' | 'alias' | 'variable' | 'function' | 'schema' | 'parameter';

export interface Item {
	label: string;
	kind: ItemKind;
	detail?: string;
	/** text to insert, when it differs from the label */
	insertText?: string;
	/** shown beside the label: for a provider set's column, who provides it */
	labelDetail?: string;
}

/** a provider set's column: who provides it, against everyone who could */
function providedBy(c: Column, set: Relation | undefined): string | undefined {
	if (!c.providers || !set?.providers) return undefined;
	const all = set.providers.map(p => p.schema ?? 'public');
	if (c.providers.length === all.length) return `all ${all.length}`;
	return c.providers.join(', ');
}

function providerNote(c: Column, set: Relation | undefined): string {
	if (!c.providers || !set?.providers) return '';
	const all = set.providers.map(p => p.schema ?? 'public');
	return c.providers.length === all.length
		? `  \nprovided by all ${all.length}`
		: `  \nprovided by ${c.providers.join(', ')}`;
}

/** a provider set's columns, the ones every provider has first */
function commonFirst(cols: Column[], set: Relation | undefined): Column[] {
	if (!set?.providers) return cols;
	const n = set.providers.length;
	return [...cols.filter(c => c.providers?.length === n), ...cols.filter(c => c.providers?.length !== n)];
}

export interface Signature {
	label: string;
	/** each parameter's [start, end) within label */
	parameters: { label: [number, number]; documentation?: string }[];
	documentation?: string;
}

export interface SignatureHelp {
	signatures: Signature[];
	activeSignature: number;
	activeParameter: number;
}

/** an unclosed call around the cursor */
interface CallContext {
	schema?: string;
	name: string;
	/** which argument the cursor is in, from 0 */
	argIndex: number;
	/** name => value, or name := value: the name */
	namedArg?: string;
	/** names already passed by name */
	named: string[];
}

/* words followed by a parenthesis that aren't function calls */
const NOT_CALLS = new Set(['in', 'values', 'exists', 'any', 'all', 'some', 'array', 'over', 'filter', 'within', 'using',
	'on', 'as', 'table', 'select', 'where', 'and', 'or', 'not', 'case', 'when', 'then', 'else', 'from', 'join', 'into',
	'returning', 'by', 'with', 'is', 'like', 'ilike', 'between', 'distinct', 'lateral', 'row', 'set', 'conflict', 'do',
	'check', 'unique', 'key', 'references', 'if', 'elsif', 'while', 'return', 'raise', 'perform', 'execute', 'cast']);

/** a name, classified by what it resolves to */
export type TokenType = 'namespace' | 'class' | 'type' | 'function' | 'property' | 'parameter' | 'variable';
export const TOKEN_TYPES: TokenType[] = ['namespace', 'class', 'type', 'function', 'property', 'parameter', 'variable'];
export const TOKEN_MODIFIERS = ['declaration', 'defaultLibrary'] as const;

export interface SemanticToken {
	start: number;
	end: number;
	type: TokenType;
	/** where it's defined */
	declaration?: boolean;
	/** built in (pg_catalog), not from the workspace */
	builtin?: boolean;
}

const IDENT = /^(?:[A-Za-z_][A-Za-z0-9_$]*|"(?:[^"]|"")+")$/;

export interface Diagnostic {
	start: number;
	end: number;
	severity: 'error' | 'warning' | 'information' | 'hint';
	message: string;
}

const RELATION_KEYWORDS = new Set(['from', 'join', 'update', 'into', 'table', 'truncate']);
const CLAUSE_KEYWORDS = new Set(['select', 'from', 'where', 'join', 'on', 'group', 'order', 'having', 'set',
	'values', 'returning', 'using', 'limit', 'offset', 'window', 'when', 'then', 'else', 'into', 'update', 'table']);
const IGNORED_SCHEMAS = new Set(['pg_catalog', 'information_schema']);

export class Features {
	constructor(readonly catalog: Catalog) {
		catalog.viewResolver = viewColumns;
	}

	/* --- shared ----------------------------------------------------------- */

	private wordAt(text: string, offset: number): { start: number; end: number } {
		let s = offset;
		while (s > 0 && /[A-Za-z0-9_$]/.test(text[s - 1])) s--;
		let e = offset;
		while (e < text.length && /[A-Za-z0-9_$]/.test(text[e])) e++;
		return { start: s, end: e };
	}

	/** the names before `a.b.<here>`, outermost first */
	private qualifiers(text: string, wordStart: number): string[] {
		const out: string[] = [];
		let i = wordStart;
		for (;;) {
			let j = i;
			while (j > 0 && /\s/.test(text[j - 1])) j--;
			if (text[j - 1] !== '.') break;
			j--;
			while (j > 0 && /\s/.test(text[j - 1])) j--;
			let k = j;
			if (text[k - 1] === '"') {
				k--;
				while (k > 0 && text[k - 1] !== '"') k--;
				k--;
				out.unshift(text.slice(k + 1, j - 1));
			} else {
				while (k > 0 && /[A-Za-z0-9_$]/.test(text[k - 1])) k--;
				if (k === j) break;
				out.unshift(text.slice(k, j).toLowerCase());
			}
			i = k;
		}
		return out;
	}

	/** is the offset where a relation name goes (after FROM, JOIN, UPDATE, ...)? */
	private relationPosition(text: string, fragStart: number, wordStart: number): boolean {
		const toks = significant(lex(text.slice(fragStart, wordStart), fragStart, false));
		/* step back over a qualifier: FROM schema.<here> */
		let k = toks.length - 1;
		if (toks[k]?.text === '.') k -= 2;
		const prev = toks[k];
		if (!prev) return false;
		if (prev.kind === 'word' && RELATION_KEYWORDS.has(prev.name!)) {
			/* INSERT INTO / SELECT ... INTO / MERGE INTO all take relations; UPDATE in ON CONFLICT doesn't */
			if (prev.name === 'update' && identName(toks[k - 1]) === 'do') return false;
			return true;
		}
		if (prev.text !== ',') return false;
		/* FROM a, <here>: the nearest clause keyword at this depth */
		let depth = 0;
		for (let j = k - 1; j >= 0; j--) {
			const t = toks[j];
			if (t.text === ')') depth++;
			else if (t.text === '(') { if (depth === 0) return false; depth--; }
			else if (depth === 0 && t.kind === 'word' && CLAUSE_KEYWORDS.has(t.name!)) return t.name === 'from';
		}
		return false;
	}

	/** a scope's view of the variables in reach: a variable's columns by name */
	private variableColumns(model: DocumentModel, ctx: Context, offset: number): ((name: string) => Column[] | undefined) | undefined {
		if (!ctx.vars.length) return undefined;
		return name => {
			const v = ctx.vars.find(x => x.name === name);
			return v ? this.varColumns(model, v, ctx, offset) : undefined;
		};
	}

	/**
	 * NEW and OLD in a trigger function: the columns of the table it's
	 * attached to, or of each (first definition of a name wins)
	 */
	private triggerRows(routine: Routine | undefined): { tables: Relation[]; columns: Column[] } {
		const tables = routine ? this.catalog.triggerTables({ schema: routine.def.schema, name: routine.def.name }) : [];
		const columns: Column[] = [];
		for (const t of tables) for (const c of t.columns) if (!columns.some(x => x.name === c.name)) columns.push(c);
		return { tables, columns };
	}

	private varColumns(model: DocumentModel, v: PlVar, ctx?: Context, offset?: number): Column[] {
		if (v.kind === 'trigger') return v.name === 'new' || v.name === 'old' ? this.triggerRows(ctx?.routine).columns : [];
		let query = v.query;
		/* a record filled by SELECT ... INTO r: that query's columns */
		if (!query && ctx?.routine && offset !== undefined && (v.type === 'record' || !this.catalog.typeColumns(v.type))) {
			query = model.assignmentOf(ctx.routine, v.name, offset);
		}
		if (query) {
			const pf = new ParsedFragment(model.uri, model.split.masked, { ...query, kind: 'sql' });
			const local = ctx ? this.localTables(model, { ...ctx, fragment: query }) : undefined;
			return new Scope(this.catalog, pf, local).fragmentColumns();
		}
		return this.catalog.typeColumns(v.type) ?? [];
	}

	/** routine_name.param: parameters qualified by their function's name */
	private qualifiedParams(ctx: Context, q: string): PlVar[] {
		if (!ctx.routine || ctx.routine.def.name !== q) return [];
		return ctx.vars.filter(v => v.kind === 'param' && !v.name.startsWith('$'));
	}

	private parsed(model: DocumentModel, ctx: Context, cursor?: { wordStart: number; offset: number }) {
		if (!ctx.fragment) return undefined;
		const pf = new ParsedFragment(model.uri, model.split.masked, ctx.fragment, cursor);
		return { pf, scope: new Scope(this.catalog, pf, this.localTables(model, ctx), this.variableColumns(model, ctx, ctx.fragment.start)) };
	}

	/** temp tables (and others) created earlier in the routine the fragment is in */
	private localTables(model: DocumentModel, ctx: Context): Map<string, Relation> | undefined {
		const body = ctx.routine?.def.body;
		if (!body || !ctx.fragment) return undefined;
		const rels = indexBody(model.uri, model.split.masked, body.start, body.end, ctx.fragment.start);
		const out = new Map<string, Relation>();
		for (const r of rels) if (!r.schema) out.set(r.name, r);
		return out;
	}

	/* --- calls ------------------------------------------------------------- */

	/** the innermost unclosed function call before offset, from tokens: works on unfinished code */
	private callAt(model: DocumentModel, offset: number): CallContext | undefined {
		const text = model.split.masked;
		const ctx = model.contextAt(offset);
		const from = ctx.fragment?.start ?? ctx.routine?.def.body?.start ?? Math.max(0, offset - 4000);
		const toks = significant(lex(text.slice(from, offset), from, false));
		interface Frame { name?: string; schema?: string; commas: number; argStart: number; named: string[] }
		const stack: Frame[] = [];
		for (let i = 0; i < toks.length; i++) {
			const t = toks[i];
			const top = stack[stack.length - 1];
			if (t.text === '(') {
				const n = identName(toks[i - 1]);
				const callable = n !== undefined && !(toks[i - 1].kind === 'word' && NOT_CALLS.has(n));
				const schema = callable && toks[i - 2]?.text === '.' ? identName(toks[i - 3]) : undefined;
				stack.push({ name: callable ? n : undefined, schema, commas: 0, argStart: i + 1, named: [] });
			} else if (t.text === ')') {
				stack.pop();
			} else if (top && t.text === ',') {
				top.commas++;
				top.argStart = i + 1;
			} else if (top && (t.text === '=>' || t.text === ':=') && i === top.argStart + 1 && identName(toks[i - 1])) {
				top.named.push(identName(toks[i - 1])!);
			}
		}
		/* the innermost call; a grouping parenthesis inside it doesn't count */
		for (let k = stack.length - 1; k >= 0; k--) {
			const f = stack[k];
			if (!f.name) continue;
			const head = toks.slice(f.argStart);
			const named = head.length >= 2 && (head[1].text === '=>' || head[1].text === ':=') ? identName(head[0]) : undefined;
			const done = named ? f.named.slice(0, -1) : f.named;
			return { schema: f.schema, name: f.name, argIndex: f.commas, namedArg: named, named: done };
		}
		return undefined;
	}

	/** what a call takes: functions their input arguments, procedures OUT ones too */
	private callableArgs(f: { kind: string; args: { mode: string }[] }) {
		return f.args.filter(a => a.mode !== 'table' && (f.kind === 'procedure' || a.mode !== 'out')) as FunctionDef['args'];
	}

	signatureHelp(model: DocumentModel, offset: number): SignatureHelp | undefined {
		const call = this.callAt(model, offset);
		if (!call) return undefined;
		const fns = this.catalog.functionsNamed(call.name, call.schema);
		if (!fns.length) return undefined;
		const signatures: Signature[] = [];
		let activeSignature = -1;
		let activeParameter = 0;
		fns.forEach((f, k) => {
			const args = this.callableArgs(f);
			const head = `${f.schema ? f.schema + '.' : ''}${f.name}(`;
			let label = head;
			const parameters: Signature['parameters'] = [];
			args.forEach((a, j) => {
				if (j) label += ', ';
				const p = `${a.name ? a.name + ' ' : ''}${a.mode !== 'in' && a.mode !== 'table' ? a.mode.toUpperCase() + ' ' : ''}${a.type}${a.hasDefault ? ' DEFAULT …' : ''}`;
				parameters.push({ label: [label.length, label.length + p.length] });
				label += p;
			});
			label += ')' + (f.returns ? ` → ${f.setof && !/^setof /.test(f.returns) && f.returns !== 'table' ? 'SETOF ' : ''}${f.returns}` : '');
			const byName = call.namedArg ? args.findIndex(a => a.name === call.namedArg) : -1;
			const param = byName >= 0 ? byName : call.argIndex;
			const fits = byName >= 0 || param < args.length || args.some(a => a.mode === 'variadic');
			if (fits && activeSignature < 0) {
				activeSignature = k;
				activeParameter = Math.min(param, Math.max(0, args.length - 1));
			}
			signatures.push({ label, parameters, documentation: `${f.kind}${f.loc.uri.startsWith('builtin:') ? ', built in' : ''}` });
		});
		return { signatures, activeSignature: Math.max(0, activeSignature), activeParameter };
	}

	/* --- completion -------------------------------------------------------- */

	complete(model: DocumentModel, offset: number): Item[] {
		const text = model.split.masked;
		const word = this.wordAt(text, offset);
		const quals = this.qualifiers(text, word.start);
		const ctx = model.contextAt(offset);
		const p = this.parsed(model, ctx, { wordStart: word.start, offset });
		const node = p?.pf.placeholder();
		const bindings: Binding[] = node && p ? p.scope.bindingsAt(node) : [];
		const items: Item[] = [];

		/* (expr).<here>: the columns of what expr returns */
		const sel = node?.parent;
		if (!quals.length && sel?.type === 'field_selection' && p) {
			const cols = p.scope.expressionColumns(field(sel, 'expression'));
			if (cols) return dedupe(cols.map(c => this.columnItem(c, '(…)')));
		}

		if (quals.length) {
			const q = quals[quals.length - 1];
			const b = bindings.find(x => x.name === q);
			if (b) return dedupe(commonFirst(b.columns, b.relation).map(c => this.columnItem(c, b.name, b.relation)));
			const v = ctx.vars.find(x => x.name === q);
			if (v) return dedupe(this.varColumns(model, v, ctx, offset).map(c => this.columnItem(c, v.name)));
			const params = this.qualifiedParams(ctx, q);
			if (params.length) return params.map(p => ({ label: p.name, kind: 'variable' as const, detail: `parameter ${p.type ?? ''}`.trim() }));
			/* schema.<here> */
			const inRelation = ctx.fragment ? this.relationPosition(text, ctx.fragment.start, word.start) : false;
			for (const r of this.catalog.allRelations(q)) {
				if (inRelation && r.kind === 'type') continue;
				items.push({ label: r.name, kind: r.kind === 'view' ? 'view' : r.kind === 'type' ? 'type' : 'table', detail: `${r.kind} ${q}.${r.name}` });
			}
			for (const f of this.catalog.allFunctions(q)) {
				if (inRelation && !f.setof) continue;
				items.push({ label: f.name, kind: 'function', detail: this.signature(f) });
			}
			/* a composite column: alias.col.<here> */
			if (!items.length && quals.length >= 2) {
				const owner = bindings.find(x => x.name === quals[quals.length - 2]);
				const col = owner?.columns.find(c => c.name === q);
				const cols = this.catalog.typeColumns(col?.type);
				if (cols) return dedupe(cols.map(c => this.columnItem(c, q)));
			}
			return dedupe(items);
		}

		if (ctx.fragment && this.relationPosition(text, ctx.fragment.start, word.start)) {
			const ctes = node && p ? p.scope.ctesAt(node) : new Map<string, Node>();
			for (const name of ctes.keys()) items.push({ label: name, kind: 'cte', detail: 'CTE' });
			for (const r of this.catalog.allRelations()) {
				if (r.kind === 'type') continue;
				items.push({ label: r.schema ? `${r.schema}.${r.name}` : r.name, kind: r.kind === 'view' ? 'view' : 'table', detail: r.kind });
			}
			for (const s of this.catalog.schemas()) items.push({ label: s, kind: 'schema', detail: 'schema' });
			return dedupe(items);
		}

		/* inside a call: its parameters, for named notation (name => value) */
		const call = this.callAt(model, offset);
		if (call && !call.namedArg) {
			const f = this.catalog.functionsNamed(call.name, call.schema)[0];
			for (const a of f ? this.callableArgs(f) : []) {
				if (!a.name || call.named.includes(a.name)) continue;
				items.push({ label: `${a.name} =>`, insertText: `${a.name} => `, kind: 'parameter', detail: `${a.type}${a.hasDefault ? ' DEFAULT …' : ''}` });
			}
		}
		for (const b of bindings) {
			for (const c of commonFirst(b.columns, b.relation)) items.push(this.columnItem(c, b.name, b.relation));
		}
		for (const b of bindings) if (b.name) items.push({ label: b.name, kind: 'alias', detail: b.detail });
		for (const v of ctx.vars) {
			if (v.name.startsWith('$')) continue;
			items.push({ label: v.name, kind: 'variable', detail: `${v.kind} ${v.type ?? ''}`.trim() });
		}
		for (const f of this.catalog.allFunctions()) {
			items.push({ label: f.schema ? `${f.schema}.${f.name}` : f.name, kind: 'function', detail: this.signature(f) });
		}
		return dedupe(items);
	}

	private columnItem(c: Column, owner: string, set?: Relation): Item {
		const by = providedBy(c, set);
		return {
			label: c.name, kind: 'column', labelDetail: by,
			detail: `${owner ? owner + '.' : ''}${c.name}${c.type ? ' ' + c.type : ''}${by ? ` (${by})` : ''}`,
		};
	}

	/** where a relation is defined: each provider's, for a provider set */
	private relationLocs(r: Relation): { loc?: Loc; locs?: Loc[] } {
		if (!r.providers) return { loc: r.loc };
		const locs = r.providers.map(p => p.loc).filter((l): l is Loc => !!l);
		return { loc: locs[0], locs };
	}

	private relationInfo(r: Relation): string {
		const by = r.providers ? `  \nprovided by ${r.providers.map(p => p.schema ?? 'public').join(', ')}` : '';
		const kind = r.importedFrom ? `foreign table (from ${r.importedFrom})` : r.kind;
		return `${kind} ${r.schema ? r.schema + '.' : ''}${r.name}${by}  \n${commonFirst(r.columns, r).map(c => c.name).join(', ')}`;
	}

	private columnAnswer(owner: string, c: Column, b: { detail: string; relation?: Relation }) {
		return {
			loc: c.loc, locs: c.locs && c.locs.length > 1 ? c.locs : undefined,
			info: `column ${owner ? owner + '.' : ''}${c.name}${c.type ? ': ' + c.type : ''}  \n${b.detail}${providerNote(c, b.relation)}`,
		};
	}

	private signature(f: { schema?: string; name: string; args: { name?: string; type: string; mode: string }[]; returns?: string }): string {
		const args = f.args.filter(a => a.mode !== 'table').map(a => `${a.name ? a.name + ' ' : ''}${a.mode !== 'in' ? a.mode.toUpperCase() + ' ' : ''}${a.type}`);
		return `${f.schema ? f.schema + '.' : ''}${f.name}(${args.join(', ')})${f.returns ? ' → ' + f.returns : ''}`;
	}

	/* --- definition and hover ---------------------------------------------- */

	/** what the identifier at offset refers to */
	/** what's at offset: where it's defined (locs when there are several) and what to say about it */
	resolve(model: DocumentModel, offset: number): { loc?: Loc; locs?: Loc[]; info: string } | undefined {
		const text = model.split.masked;
		const word = this.wordAt(text, offset);
		if (word.start === word.end) return undefined;
		const name = text.slice(word.start, word.end).toLowerCase();
		const quals = this.qualifiers(text, word.start);
		const ctx = model.contextAt(offset);
		const p = this.parsed(model, ctx);
		let node: Node | undefined;
		if (p) {
			const at = p.pf.toText(word.start);
			node = p.pf.tree.rootNode.descendantForIndex(at, at + (word.end - word.start)) ?? undefined;
		}
		const bindings = node && p ? p.scope.bindingsAt(node) : [];
		let after = word.end;
		while (/\s/.test(text[after] ?? '')) after++;
		const isCall = text[after] === '(';

		/* REFERENCES t (a, b): a column of t; UNIQUE (a, b): a column of the table */
		const ref = node?.parent?.type === 'column' ? referencedTable(node.parent) ?? constrainedTable(node.parent) : undefined;
		if (ref) {
			const r = this.catalog.relation(identText(field(ref, 'name')) ?? '', identText(field(ref, 'schema')));
			const c = r?.columns.find(x => x.name === name);
			if (r && c) return { loc: c.loc, info: `column ${r.name}.${c.name}${c.type ? ': ' + c.type : ''}` };
			return undefined;
		}

		/* CREATE INDEX ... ON t (a, lower(b)) WHERE c: a column of t */
		const index = node?.parent?.type === 'field' ? ancestors(node).find(a => a.type === 'create_index') : undefined;
		if (index) {
			const on = firstChildOfType(index, 'object_reference');
			const r = on ? this.catalog.relation(identText(field(on, 'name')) ?? '', identText(field(on, 'schema'))) : undefined;
			const c = r?.columns.find(x => x.name === name);
			if (r && c) return { loc: c.loc, info: `column ${r.name}.${c.name}${c.type ? ': ' + c.type : ''}` };
		}

		/* (expr).name */
		const sel = node?.parent;
		if (p && node && sel?.type === 'field_selection' && field(sel, 'name')?.id === node.id) {
			const c = p.scope.expressionColumns(field(sel, 'expression'))?.find(x => x.name === name);
			if (c) return { loc: c.loc, info: `field ${c.name}${c.type ? ': ' + c.type : ''}` };
		}

		if (quals.length) {
			const q = quals[quals.length - 1];
			const b = bindings.find(x => x.name === q);
			if (b) {
				const c = b.columns.find(x => x.name === name);
				if (c) return this.columnAnswer(b.name, c, b);
			}
			const v = ctx.vars.find(x => x.name === q);
			if (v) {
				const c = this.varColumns(model, v, ctx, offset).find(x => x.name === name);
				if (c) return { loc: c.loc, info: `field ${v.name}.${c.name}${c.type ? ': ' + c.type : ''}` };
			}
			const param = this.qualifiedParams(ctx, q).find(x => x.name === name);
			if (param) return { loc: param.loc, info: `parameter ${param.name}${param.type ? ': ' + param.type : ''}` };
			const f = this.catalog.functionsNamed(name, q)[0];
			if (f && isCall) return { loc: f.loc, info: this.signature(f) };
			const r = this.catalog.relation(name, q);
			if (r) return { ...this.relationLocs(r), info: this.relationInfo(r) };
			if (f) return { loc: f.loc, info: this.signature(f) };
			return undefined;
		}

		if (isCall) {
			const f = this.catalog.functionsNamed(name)[0];
			if (f) return { loc: f.loc, info: this.signature(f) };
		}
		const v = ctx.vars.find(x => x.name === name);
		if (v?.kind === 'trigger' && (v.name === 'new' || v.name === 'old')) {
			/* NEW / OLD: the row of the table the trigger is on */
			const { tables } = this.triggerRows(ctx.routine);
			const on = tables.map(t => (t.schema ? t.schema + '.' : '') + t.name);
			return {
				loc: tables.length === 1 ? tables[0].loc : undefined, locs: tables.length > 1 ? tables.map(t => t.loc!).filter(Boolean) : undefined,
				info: `trigger row ${v.name.toUpperCase()}: ${on.length ? on.join(', ') : 'the trigger\'s table (not attached in the workspace)'}`,
			};
		}
		if (v?.kind === 'trigger') return { info: `trigger variable ${v.name.toUpperCase()}${v.type ? ': ' + v.type : ''}` };
		if (v) return { loc: v.loc, info: `${v.kind === 'param' ? 'parameter' : 'variable'} ${v.name}${v.type ? ': ' + v.type : ''}` };

		/*
		 * An alias steps one level out each time: a use of t goes to the alias,
		 * the alias to what it names in FROM (async.task_running), and that to
		 * its CREATE.
		 */
		const b = bindings.find(x => x.name === name);
		if (b) {
			const onAlias = b.loc && b.loc.start <= word.start && word.end <= b.loc.end;
			const loc = onAlias || !b.loc ? (b.source ?? b.target) : b.loc;
			/* a provider set named in FROM: each provider */
			if (!loc && b.relation?.providers) return { ...this.relationLocs(b.relation), info: this.relationInfo(b.relation) };
			return { loc: loc ?? b.target, info: `${b.detail}  \n${commonFirst(b.columns, b.relation).map(c => c.name).join(', ')}` };
		}
		for (const x of bindings) {
			const c = x.columns.find(y => y.name === name);
			if (c) return this.columnAnswer(x.name, c, x);
		}
		if (node && p) {
			const cte = p.scope.ctesAt(node).get(name);
			if (cte) return { loc: p.pf.loc(cte.namedChildren[0]), info: `CTE ${name}` };
		}
		const r = this.catalog.relation(name);
		if (r) return { ...this.relationLocs(r), info: this.relationInfo(r) };
		const f = this.catalog.functionsNamed(name)[0];
		if (f) return { loc: f.loc, info: this.signature(f) };
		return undefined;
	}

	/* --- semantic tokens -------------------------------------------------- */

	/**
	 * Names coloured by what they resolve to: schemas, relations (tables,
	 * views, CTEs and the aliases that name them), columns, functions, and
	 * PL/pgSQL parameters and variables.  A name that resolves to nothing
	 * gets no token, so the editor's own syntax colouring shows through:
	 * an uncoloured name is one PG Lens doesn't know.
	 */
	semanticTokens(model: DocumentModel): SemanticToken[] {
		const source = model.text;
		const out = new Map<number, SemanticToken>();
		const put = (start: number, end: number, type: TokenType, extra: Partial<SemanticToken> = {}, override = true) => {
			const had = out.get(start);
			/* a definition stays one */
			if (end <= start || (had && (!override || had.declaration))) return;
			if (!IDENT.test(source.slice(start, end))) return;
			out.set(start, { start, end, type, ...extra });
		};
		/* a definition's name, which may be schema-qualified */
		const named = (loc: Loc | undefined, type: TokenType, extra: Partial<SemanticToken> = {}) => {
			if (!loc || loc.uri !== model.uri) return;
			/* schema.name where the location covers only the name */
			const before = /([A-Za-z_][A-Za-z0-9_$]*|"(?:[^"]|"")+")\s*\.\s*$/.exec(source.slice(Math.max(0, loc.start - 80), loc.start));
			if (before) put(loc.start - before[0].length, loc.start - before[0].length + before[1].length, 'namespace');
			const t = source.slice(loc.start, loc.end);
			const dot = /^([A-Za-z_]\w*)\s*\.\s*/.exec(t);
			if (dot) {
				put(loc.start, loc.start + dot[1].length, 'namespace');
				put(loc.start + dot[0].length, loc.end, type, extra);
			} else put(loc.start, loc.end, type, extra);
		};
		const schemas = new Set(this.catalog.schemas());
		const isBuiltin = (f: FunctionDef | undefined) => !!f && f.loc.uri.startsWith('builtin:');

		/* what this file defines */
		for (const r of this.catalog.relationsIn(model.uri)) {
			named(r.loc, r.kind === 'type' ? 'type' : 'class', { declaration: true });
			for (const c of r.columns) named(c.loc, 'property', { declaration: true });
		}
		for (const f of this.catalog.allFunctions()) {
			if (f.loc.uri !== model.uri) continue;
			named(f.loc, 'function', { declaration: true });
			for (const a of f.args) named(a.loc, 'parameter', { declaration: true });
		}

		/* PL/pgSQL parameters and variables, wherever they're used in a body; inner routines last, so they win */
		const routines = [...model.routines].sort((a, b) => (b.def.body!.end - b.def.body!.start) - (a.def.body!.end - a.def.body!.start));
		for (const r of routines) {
			const vars = model.variables(r);
			if (!vars.length) continue;
			const byName = new Map<string, PlVar[]>();
			for (const v of vars) byName.set(v.name, [...(byName.get(v.name) ?? []), v]);
			const b = r.def.body!;
			const toks = significant(lex(model.split.masked.slice(b.start, b.end), b.start, false));
			for (let k = 0; k < toks.length; k++) {
				const t = toks[k];
				if (t.kind !== 'word' && t.kind !== 'qident') continue;
				const prev = toks[k - 1];
				if (prev?.text === '.') {
					/* record.field */
					const owner = identName(toks[k - 2]);
					if (owner && byName.get(owner)?.some(v => v.visible.start <= t.start && t.start <= v.visible.end)) put(t.start, t.end, 'property');
					continue;
				}
				const name = identName(t);
				const v = name ? byName.get(name)?.filter(x => x.loc.start === t.start || (x.visible.start <= t.start && t.start <= x.visible.end))
					.sort((x, y) => y.visible.start - x.visible.start)[0] : undefined;
				if (!v) continue;
				put(t.start, t.end, v.kind === 'param' ? 'parameter' : 'variable', { declaration: v.loc.start === t.start });
			}
		}

		/* SQL: what each name resolves to in its statement or expression */
		for (const { fragment, routine } of model.allFragments(true)) {
			const ctx: Context = { fragment, vars: [], routine };
			const local = this.localTables(model, ctx);
			const pf = new ParsedFragment(model.uri, model.split.masked, fragment);
			/* the variables in reach, looked up only when (v).field needs them */
			let vctx: Context | undefined;
			const scope = new Scope(this.catalog, pf, local, routine ? name => {
				vctx ??= model.contextAt(fragment.start);
				const v = vctx.vars.find(x => x.name === name);
				return v ? this.varColumns(model, v, vctx, fragment.start) : undefined;
			} : undefined);
			const span = (n: Node | null | undefined, type: TokenType, extra: Partial<SemanticToken> = {}, override = true) => {
				if (!n) return;
				const l = pf.loc(n);
				put(l.start, l.end, type, extra, override);
			};
			/* names under one parent see the same bindings (unless it holds several SELECTs) */
			const bindingCache = new Map<number, Binding[]>();
			const bindingsAt = (n: Node): Binding[] => {
				const parent = n.parent;
				if (!parent || parent.namedChildren.filter(c => c.type === 'select').length > 1) return scope.bindingsAt(n);
				let b = bindingCache.get(parent.id);
				if (!b) bindingCache.set(parent.id, b = scope.bindingsAt(n));
				return b;
			};
			const relationNamed = (name: string, schema?: string) => scope.lookup(name, schema);

			walk(pf.tree.rootNode, n => {
				switch (n.type) {
					case 'object_reference': {
						const parent = n.parent;
						if (!parent || parent.type === 'field') return;
						const schemaNode = field(n, 'schema');
						const nameNode = field(n, 'name');
						const schema = identText(schemaNode);
						const name = identText(nameNode);
						if (!name) return;
						if (schema && schemas.has(schema)) span(schemaNode, 'namespace');
						if (parent.type === 'invocation') {
							const f = this.catalog.functionsNamed(name, schema)[0];
							if (f) span(nameNode, 'function', { builtin: isBuiltin(f) });
							return;
						}
						if (!schema && scope.ctesAt(n).has(name)) { span(nameNode, 'class'); return; }
						const r = relationNamed(name, schema);
						if (r) span(nameNode, r.kind === 'type' ? 'type' : 'class');
						return;
					}
					case 'field': {
						const nameNode = field(n, 'name');
						const name = identText(nameNode);
						if (!name) return;
						const qual = n.namedChildren.find(c => c.type === 'object_reference');
						const bindings = bindingsAt(n);
						if (!qual) {
							/* a variable of the same name was coloured already */
							if (bindings.some(b => b.columns.some(c => c.name === name))) span(nameNode, 'property', {}, false);
							/* a relation's whole row, by its alias or name: f(p, t) (a column of that name would win) */
							else if (bindings.some(b => b.name === name)) span(nameNode, 'class', {}, false);
							return;
						}
						const qs = identText(field(qual, 'schema'));
						const qn = identText(field(qual, 'name'));
						if (!qn) return;
						if (!qs) {
							const b = bindings.find(x => x.name === qn);
							if (b) {
								span(field(qual, 'name'), 'class');
								if (b.columns.some(c => c.name === name)) span(nameNode, 'property');
							}
							return;
						}
						/* schema.table.column */
						const r = relationNamed(qn, qs);
						if (!r) return;
						span(field(qual, 'schema'), 'namespace');
						span(field(qual, 'name'), 'class');
						if (r.columns.some(c => c.name === name)) span(nameNode, 'property');
						return;
					}
					case 'create_index': {
						/* index columns, expressions and the partial-index WHERE name the indexed table's columns */
						const ref = firstChildOfType(n, 'object_reference');
						const r = ref ? relationNamed(identText(field(ref, 'name')) ?? '', identText(field(ref, 'schema'))) : undefined;
						if (!r) return;
						const has = (name: string | undefined) => !!name && r.columns.some(c => c.name === name);
						walk(n, x => {
							if (x.type !== 'field' || x.namedChildren.some(c => c.type === 'object_reference')) return;
							const col = field(x, 'column') ?? field(x, 'name');
							if (col?.type === 'identifier' && has(identText(col))) span(col, 'property');
						});
						return;
					}
					case 'field_selection': {
						const nameNode = field(n, 'name');
						const name = identText(nameNode);
						if (name && scope.expressionColumns(field(n, 'expression'))?.some(c => c.name === name)) span(nameNode, 'property');
						return;
					}
					case 'relation':
					case 'lateral_cross_join':
						span(field(n, 'alias'), 'class', { declaration: true });
						return;
					case 'term':
						span(field(n, 'alias'), 'property', { declaration: true });
						return;
					case 'cte':
						span(n.namedChildren[0], 'class', { declaration: true });
						return;
					case 'column': {
						const id = n.namedChildren.find(c => c.type === 'identifier');
						/* REFERENCES t (a, b) and UNIQUE (a, b): only names that are columns of the table */
						const ref = referencedTable(n) ?? constrainedTable(n);
						if (ref) {
							const r = relationNamed(identText(field(ref, 'name')) ?? '', identText(field(ref, 'schema')));
							if (r && r.columns.some(c => c.name === identText(id))) span(id, 'property');
							return;
						}
						/* INSERT INTO t (a, b) and AS t (a, b) */
						const list = n.parent;
						const declares = !!list?.parent && ['relation', 'lateral_cross_join'].includes(list.parent.type);
						span(id, 'property', { declaration: declares });
						return;
					}
				}
			});
		}
		/*
		 * Workspace types wherever else they're named: column and argument
		 * types, RETURNS, DECLARE, casts the grammar missed.  Only where
		 * nothing else claimed the name.
		 */
		const typeOf = new Map<string, boolean>();
		const isType = (name: string, schema?: string) => {
			const key = `${schema ?? ''}.${name}`;
			let t = typeOf.get(key);
			if (t === undefined) typeOf.set(key, t = this.catalog.relation(name, schema)?.kind === 'type');
			return t;
		};
		/* a table or view as a type (a row variable, a row argument): only right after a declared name */
		const isRowType = (name: string, schema?: string) => {
			const r = this.catalog.relation(name, schema);
			return !!r && r.kind !== 'type' && !r.providers;
		};
		const scan = (start: number, end: number) => {
			const toks = significant(lex(model.split.masked.slice(start, end), start, false));
			for (let k = 0; k < toks.length; k++) {
				const t = toks[k];
				if (t.kind === 'dollar' && t.bodyStart !== undefined) { scan(t.bodyStart, t.bodyEnd!); continue; }
				if (t.kind !== 'word' && t.kind !== 'qident') continue;
				if (toks[k - 1]?.text === '.') continue;
				const prev = toks[k - 1] ? out.get(toks[k - 1].start) : undefined;
				const pw = identName(toks[k - 1]), ppw = identName(toks[k - 2]);
				/* a row type: right after a declared name, or RETURNS [SETOF] */
				const afterDecl = (!!prev?.declaration && (prev.type === 'variable' || prev.type === 'parameter' || prev.type === 'property'))
					|| pw === 'returns' || (pw === 'setof' && ppw === 'returns');
				const name = identName(t)!;
				const next = toks[k + 1];
				if (next?.text === '.' && toks[k + 2] && (toks[k + 2].kind === 'word' || toks[k + 2].kind === 'qident')) {
					const inner = toks[k + 2];
					const iname = identName(inner)!;
					const kind: TokenType | undefined = isType(iname, name) ? 'type' : afterDecl && isRowType(iname, name) ? 'class' : undefined;
					if (kind) {
						put(t.start, t.end, 'namespace', {}, false);
						put(inner.start, inner.end, kind, {}, false);
					}
					continue;
				}
				if (isType(name)) put(t.start, t.end, 'type', {}, false);
				else if (afterDecl && isRowType(name)) put(t.start, t.end, 'class', {}, false);
			}
		};
		scan(0, model.split.masked.length);
		return [...out.values()].sort((a, b) => a.start - b.start);
	}

	/* --- diagnostics ------------------------------------------------------- */

	/** a syntax error at offset: underline the word (or character) there */
	private syntaxError(text: string, offset: number, message: string): Diagnostic {
		const w = this.wordAt(text, offset);
		const start = w.end > offset ? Math.min(w.start, offset) : offset;
		const end = w.end > offset ? w.end : Math.min(text.length, offset + 1);
		return { start, end: Math.max(end, start + 1), severity: 'error', message };
	}

	/**
	 * Syntax errors from PostgreSQL's own parser, one piece at a time: each
	 * top-level statement, each SQL statement in a body, then each PL/pgSQL
	 * body as a whole (for control flow), unless its SQL already failed.
	 */
	private syntaxDiagnostics(model: DocumentModel): Diagnostic[] {
		const text = model.split.masked;
		const out: Diagnostic[] = [];
		for (const st of model.split.statements) {
			const err = checkSql(text.slice(st.start, st.end));
			if (err) out.push(this.syntaxError(text, st.start + err.offset, err.message));
		}
		const failed = new Set<Routine>();
		for (const { fragment, routine } of model.allFragments()) {
			if (!routine) continue;
			const chars = text.slice(fragment.start, fragment.end).split('');
			for (const m of fragment.masks) {
				if (m.kind === 'create') continue;
				for (let k = 0; k < m.text.length; k++) {
					const p = m.start - fragment.start + k;
					if (p >= 0 && p < chars.length) chars[p] = m.text[k];
				}
			}
			const err = checkSql(chars.join(''));
			if (err) {
				out.push(this.syntaxError(text, fragment.start + err.offset, err.message));
				failed.add(routine);
			}
		}
		for (const r of model.routines) {
			if (r.def.language !== 'plpgsql' || failed.has(r) || !r.def.body) continue;
			const src = text.slice(r.source.start, r.source.end);
			const err = checkPlpgsql(src, r.def.body.start - r.source.start);
			if (err) out.push(this.syntaxError(text, r.source.start + err.offset, `PL/pgSQL: ${err.message}`));
		}
		return out;
	}

	diagnostics(model: DocumentModel): Diagnostic[] {
		const out: Diagnostic[] = this.syntaxDiagnostics(model);
		for (const { fragment } of model.allFragments()) {
			const lead = identName(significant(lex(model.split.masked.slice(fragment.start, Math.min(fragment.end, fragment.start + 200)), 0, false))[0]);
			if (!['select', 'with', 'insert', 'update', 'delete'].includes(lead ?? '') && !fragment.masks.length) continue;
			const pf = new ParsedFragment(model.uri, model.split.masked, fragment);
			const scope = new Scope(this.catalog, pf);
			const root = pf.tree.rootNode;

			/* provider sets read here, by the name they're read through (alias or name); and how many relations */
			const sets = new Map<string, Relation>();

			/* relations that aren't defined anywhere in the workspace */
			walk(root, n => {
				if (n.type !== 'object_reference') return;
				const parent = n.parent;
				if (!parent || !['relation', 'from', 'insert'].includes(parent.type)) return;
				const schema = identText(field(n, 'schema'));
				const name = identText(field(n, 'name'));
				if (name && !schema && parent.type === 'relation') {
					const set = this.catalog.relation(name);
					if (set?.providers) sets.set(identText(field(parent, 'alias')) ?? name, set);
				}
				if (!name || (schema && IGNORED_SCHEMAS.has(schema)) || name.startsWith('pg_')) return;
				if (!schema && scope.ctesAt(n).has(name)) return;
				if (this.catalog.relation(name, schema) || this.catalog.functionsNamed(name, schema).length) return;
				/* EXTRACT(x FROM y), SUBSTRING(x FROM n), ... are not relations */
				if (ancestors(n).some(a => a.type === 'ERROR' || a.type === 'invocation')) return;
				const l = pf.loc(n);
				/* x IS DISTINCT FROM y: the grammar reads a FROM clause */
				const before = model.split.masked.slice(Math.max(0, l.start - 400), l.start);
				if (/distinct\s+from\s*$/i.test(before)) return;
				/* FROM f() AS d(col type, ...): a column definition list */
				if (/\bas\s+[A-Za-z_]\w*\s*\([^()]*$/i.test(before)) return;
				out.push({ start: l.start, end: l.end, severity: 'hint', message: `${schema ? schema + '.' : ''}${name} is not defined in the workspace` });
			});

			/*
			 * A column that no provider of a set has: a typo, most likely, since
			 * every provider's columns are known.  Only where the reference is
			 * surely to the set: alias.column, or a bare column in a statement
			 * that reads nothing else.  Scope is worked out only for those.
			 */
			if (sets.size) walk(root, n => {
				if (n.type !== 'field') return;
				const nameNode = field(n, 'name');
				const name = identText(nameNode);
				if (!name || !nameNode) return;
				const qual = n.namedChildren.find(c => c.type === 'object_reference');
				const q = qual ? identText(field(qual, 'name')) : undefined;
				if (qual && identText(field(qual, 'schema'))) return;
				if (q && !sets.has(q)) return;
				if (q && sets.get(q)!.columns.some(c => c.name === name)) return;
				if (!q && [...sets.values()].some(x => x.columns.some(c => c.name === name))) return;
				if (ancestors(n).some(a => a.type === 'ERROR')) return;
				const l = pf.loc(nameNode);
				const bindings = scope.bindingsAt(n);
				let set: Relation | undefined;
				if (q) {
					/* the alias must really reach the set here, not an inner alias of the same name */
					set = bindings.find(x => x.name === q)?.relation;
					if (set !== sets.get(q)) return;
				} else {
					/*
					 * A bare name: only when nothing in reach has it and everything
					 * in reach is known (no relation from outside the workspace,
					 * nothing with unresolved columns), and it's no variable or
					 * output alias (ORDER BY total).
					 */
					set = bindings.find(x => x.relation?.providers)?.relation;
					if (!set || bindings.some(x => !x.columns.length || x.columns.some(c => c.name === name))) return;
					if (model.contextAt(l.start).vars.some(v => v.name === name)) return;
					if (new RegExp(`\\bas\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(pf.text)) return;
				}
				out.push({ start: l.start, end: l.end, severity: 'warning', message: `${name}: no provider of ${set!.name} has this column` });
			});
		}
		out.push(...this.providerDiagnostics(model));
		out.push(...this.triggerDiagnostics(model));
		return out;
	}

	/**
	 * NEW.x / OLD.x in a trigger function attached somewhere in the
	 * workspace, where no table it's attached to has x.  Quiet when it's
	 * attached nowhere: the table isn't known.
	 */
	private triggerDiagnostics(model: DocumentModel): Diagnostic[] {
		const out: Diagnostic[] = [];
		for (const r of model.routines) {
			if (r.def.returns?.toLowerCase() !== 'trigger' || !r.def.body) continue;
			const { tables, columns } = this.triggerRows(r);
			if (!tables.length) continue;
			const names = tables.map(t => t.name).join(', ');
			const toks = significant(lex(model.split.masked.slice(r.def.body.start, r.def.body.end), r.def.body.start, false));
			for (let k = 0; k + 2 < toks.length; k++) {
				const row = identName(toks[k]);
				if ((row !== 'new' && row !== 'old') || toks[k + 1].text !== '.' || toks[k - 1]?.text === '.') continue;
				const col = toks[k + 2];
				const name = identName(col);
				if (!name || columns.some(c => c.name === name)) continue;
				out.push({ start: col.start, end: col.end, severity: 'warning', message: `${name}: not a column of ${names}, which ${row.toUpperCase()} is a row of` });
			}
		}
		return out;
	}

	/**
	 * A provider here that lacks columns most of its fellow providers have:
	 * maybe an adapter that's behind, maybe a different thing that shares
	 * the name.  Said where it's defined, so it can be fixed, renamed or
	 * accepted there.
	 */
	private providerDiagnostics(model: DocumentModel): Diagnostic[] {
		const out: Diagnostic[] = [];
		for (const r of this.catalog.relationsIn(model.uri)) {
			/* views: the adapters.  Raw tables sharing a name (each PMS's own customer) are no contract */
			if (!r.loc || r.kind !== 'view') continue;
			const set = this.catalog.relation(r.name);
			if (!set?.providers || set.providers.length < 3 || !set.providers.includes(r)) continue;
			const me = r.schema ?? 'public';
			const n = set.providers.length;
			const lacks = set.columns.filter(c => c.providers && !c.providers.includes(me) && c.providers.length > n / 2);
			if (!lacks.length) continue;
			const names = lacks.map(c => c.name);
			const list = names.length > 8 ? `${names.slice(0, 8).join(', ')} and ${names.length - 8} more` : names.join(', ');
			out.push({
				start: r.loc.start, end: r.loc.end, severity: 'information',
				message: `${me}.${r.name} lacks ${list}, which most of the ${n} providers of ${r.name} have (${set.providers.map(p => p.schema ?? 'public').join(', ')})`,
			});
		}
		return out;
	}

	/** a relation's columns, resolving a view if needed (for tests and tools) */
	columnsOf(name: string, schema?: string): string[] {
		const r = this.catalog.relation(name, schema);
		return r ? r.columns.map(c => c.name) : [];
	}

	functionColumnsOf(name: string): string[] {
		const f = this.catalog.functionsNamed(name)[0];
		return f ? functionColumns(f).map(c => c.name) : [];
	}
}

/* a column name that is a name: not an unaliased expression from a half-parsed statement */
const NAME = /^(?:[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|"(?:[^"]|"")+")$/;

function dedupe(items: Item[]): Item[] {
	const seen = new Set<string>();
	return items.filter(i => {
		if (i.kind === 'column' && !NAME.test(i.label)) return false;
		const k = `${i.kind}:${i.label}`;
		if (seen.has(k)) return false;
		seen.add(k);
		return true;
	});
}
