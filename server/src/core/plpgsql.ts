/* Function headers and PL/pgSQL bodies, read token by token.
 *
 * Tree-sitter's SQL grammar doesn't cover PL/pgSQL control flow, so bodies
 * are read here instead: a tolerant recursive descent that records the
 * variables in scope (with where they are visible) and the spans of embedded
 * SQL and expressions.  Those spans are later parsed with tree-sitter one at
 * a time.  Unfinished code is fine: anything left open runs to the end of
 * the body.
 */

import { lex, significant, identName, Token } from './lexer';
import { Arg, ArgMode, FunctionDef, Loc } from './model';

export interface Mask {
	start: number;
	end: number;
	text: string;   // same length as end - start
	/** 'create': hides CREATE ... AS for tree-sitter; the real parser doesn't need it */
	kind?: 'create';
}

export interface Fragment {
	start: number;
	end: number;
	/** sql: a statement; expr: an expression, parsed as SELECT <expr> */
	kind: 'sql' | 'expr';
	masks: Mask[];
	/** SELECT ... INTO a, b: the variables it assigns */
	into?: string[];
}

export interface PlVar {
	name: string;
	type?: string;
	/** trigger: NEW, OLD and TG_*, which a trigger function has without declaring them */
	kind: 'param' | 'declare' | 'for' | 'alias' | 'trigger';
	loc: Loc;
	visible: { start: number; end: number };
	/** FOR r IN <query> LOOP: the query, for r's columns */
	query?: Fragment;
}

export interface BodyAnalysis {
	vars: PlVar[];
	fragments: Fragment[];
}

const SQL_START = new Set([
	'select', 'with', 'insert', 'update', 'delete', 'merge', 'values', 'table',
	'create', 'alter', 'drop', 'truncate', 'lock', 'notify', 'listen', 'unlisten',
	'call', 'analyze', 'grant', 'revoke', 'comment', 'set', 'reset', 'refresh',
]);

const TYPE_FIRST_WORDS = new Set(['double', 'character', 'char', 'timestamp', 'time', 'bit', 'interval', 'national']);
const TYPE_SECOND_WORDS = new Set(['precision', 'varying', 'with', 'without', 'zone']);
const MODES = new Set(['in', 'out', 'inout', 'variadic']);

function spaces(t: string): string {
	return t.replace(/[^\n]/g, ' ');
}

function textOf(doc: string, toks: Token[]): string {
	if (toks.length === 0) return '';
	return doc.slice(toks[0].start, toks[toks.length - 1].end).replace(/\s+/g, ' ').trim();
}

/* ---------------------------------------------------------------------------
 * CREATE FUNCTION / PROCEDURE headers
 */

/** split tokens on commas at parenthesis depth 0 */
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

/** tokens between the '(' at index open and its matching ')' */
function parenContents(toks: Token[], open: number): { inner: Token[]; close: number } {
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

function parseArg(doc: string, uri: string, toks: Token[], tableMode: boolean): Arg | undefined {
	let mode: ArgMode = tableMode ? 'table' : 'in';
	let rest = toks;
	const defaultAt = rest.findIndex(t => identName(t) === 'default' || t.text === '=');
	const hasDefault = defaultAt >= 0;
	if (hasDefault) rest = rest.slice(0, defaultAt);

	if (!tableMode && rest.length && rest[0].kind === 'word' && MODES.has(rest[0].name!)) {
		mode = rest[0].name as ArgMode;
		rest = rest.slice(1);
	}
	let name: Token | undefined;
	const first = rest[0];
	const second = rest[1];
	const looksLikeType = first?.kind === 'word' && TYPE_FIRST_WORDS.has(first.name!)
		&& second?.kind === 'word' && TYPE_SECOND_WORDS.has(second.name!);
	if (rest.length >= 2 && (first.kind === 'word' || first.kind === 'qident')
		&& second.text !== '.' && second.text !== '(' && second.text !== '[' && second.text !== '%'
		&& !looksLikeType) {
		name = first;
		rest = rest.slice(1);
		/* argname argmode argtype */
		if (!tableMode && rest.length >= 2 && rest[0].kind === 'word' && MODES.has(rest[0].name!)) {
			mode = rest[0].name as ArgMode;
			rest = rest.slice(1);
		}
	}
	if (rest.length === 0) return undefined;
	return {
		name: name?.name,
		type: textOf(doc, rest).toLowerCase(),
		mode,
		hasDefault,
		loc: name ? { uri, start: name.start, end: name.end } : undefined,
	};
}

/**
 * Read a CREATE [OR REPLACE] FUNCTION/PROCEDURE statement's tokens (lexed
 * from the whole document).  Returns undefined for anything else.
 */
export function parseFunctionHeader(doc: string, uri: string, toks: Token[]): FunctionDef | undefined {
	const s = significant(toks);
	let i = 0;
	if (identName(s[i]) !== 'create') return undefined;
	i++;
	if (identName(s[i]) === 'or' && identName(s[i + 1]) === 'replace') i += 2;
	const kw = identName(s[i]);
	if (kw !== 'function' && kw !== 'procedure' && kw !== 'aggregate') return undefined;
	i++;

	let schema: string | undefined;
	let nameTok = s[i];
	if (!identName(nameTok)) return undefined;
	if (s[i + 1]?.text === '.' && identName(s[i + 2])) {
		schema = identName(nameTok);
		nameTok = s[i + 2];
		i += 3;
	} else {
		i += 1;
	}

	const args: Arg[] = [];
	if (s[i]?.text === '(') {
		const { inner, close } = parenContents(s, i);
		for (const a of splitTopLevel(inner)) {
			const arg = parseArg(doc, uri, a, false);
			if (arg) args.push(arg);
		}
		i = close + 1;
	}

	/* CREATE AGGREGATE name (args) (SFUNC = ..., STYPE = type, FINALFUNC = f, ...) */
	if (kw === 'aggregate') {
		let returns: string | undefined;
		let finalfunc: { schema?: string; name: string } | undefined;
		if (s[i]?.text === '(') {
			const { inner } = parenContents(s, i);
			for (const opt of splitTopLevel(inner)) {
				const key = identName(opt[0]);
				if (opt[1]?.text !== '=') continue;
				const value = opt.slice(2);
				if (key === 'stype') returns = textOf(doc, value).toLowerCase();
				else if (key === 'finalfunc') {
					const names = value.filter(t => identName(t)).map(t => identName(t)!);
					if (names.length) finalfunc = { schema: names.length > 1 ? names[0] : undefined, name: names[names.length - 1] };
				}
			}
		}
		return {
			schema, name: identName(nameTok)!, kind: 'aggregate', args, returns, setof: false,
			loc: { uri, start: nameTok.start, end: nameTok.end }, finalfunc,
		};
	}

	let returns: string | undefined;
	let setof = false;
	let language: string | undefined;
	let body: { start: number; end: number } | undefined;
	while (i < s.length) {
		const w = identName(s[i]);
		if (w === 'returns') {
			i++;
			if (identName(s[i]) === 'table' && s[i + 1]?.text === '(') {
				const { inner, close } = parenContents(s, i + 1);
				for (const a of splitTopLevel(inner)) {
					const arg = parseArg(doc, uri, a, true);
					if (arg) args.push(arg);
				}
				returns = 'table';
				setof = true;
				i = close + 1;
				continue;
			}
			if (identName(s[i]) === 'setof') { setof = true; i++; }
			const start = i;
			while (i < s.length && !['as', 'language', 'immutable', 'stable', 'volatile', 'strict',
				'security', 'parallel', 'cost', 'rows', 'set', 'called', 'leakproof', 'not', 'window', 'begin', 'return', 'transform', 'support']
				.includes(identName(s[i]) ?? '')) i++;
			returns = textOf(doc, s.slice(start, i)).toLowerCase();
			continue;
		}
		if (w === 'language') { language = identName(s[i + 1]) ?? s[i + 1]?.text.replace(/'/g, '').toLowerCase(); i += 2; continue; }
		if (w === 'as') {
			const b = s[i + 1];
			if (b?.kind === 'dollar') body = { start: b.bodyStart!, end: b.bodyEnd! };
			else if (b?.kind === 'string') body = { start: b.start + 1, end: Math.max(b.start + 1, b.end - 1) };
			i += 2;
			continue;
		}
		i++;
	}

	return {
		schema,
		name: identName(nameTok)!,
		kind: kw,
		args,
		returns,
		setof,
		language,
		loc: { uri, start: nameTok.start, end: nameTok.end },
		body,
	};
}

/**
 * CREATE [TEMP] TABLE x AS <query>, CREATE VIEW x AS <query>: everything up
 * to the query, masked, so the query parses on its own.
 */
export function createAsMask(doc: string, toks: Token[]): Mask[] {
	if (identName(toks[0]) !== 'create') return [];
	let depth = 0;
	for (let k = 1; k < toks.length; k++) {
		const t = toks[k];
		if (t.text === '(') depth++;
		else if (t.text === ')') depth--;
		else if (depth === 0 && identName(t) === 'as') {
			const lead = identName(toks[k + 1]);
			if (lead !== 'select' && lead !== 'with' && lead !== 'values' && lead !== 'table') return [];
			const start = toks[0].start;
			const end = t.end;
			return [{ start, end, text: spaces(doc.slice(start, end)), kind: 'create' }];
		}
		if (depth === 0 && (identName(t) === 'function' || identName(t) === 'procedure')) return [];
	}
	return [];
}

/* ---------------------------------------------------------------------------
 * PL/pgSQL bodies
 */

/* words that close or divide a PL/pgSQL block */
const BLOCK_WORDS = new Set(['end', 'else', 'elsif', 'elseif', 'exception']);

class BodyReader {
	private t: Token[];
	private i = 0;
	readonly vars: PlVar[] = [];
	readonly fragments: Fragment[] = [];

	constructor(private doc: string, private uri: string, private bodyEnd: number, bodyStart: number) {
		this.t = significant(lex(doc.slice(bodyStart, bodyEnd), bodyStart, false));
	}

	private w(k = 0): string | undefined { return identName(this.t[this.i + k]); }
	private tok(k = 0): Token | undefined { return this.t[this.i + k]; }
	private eof(): boolean { return this.i >= this.t.length; }
	private endOffset(): number { return this.eof() ? this.bodyEnd : this.t[this.i].end; }

	/**
	 * Advance to the first token at depth 0 for which stop() holds (or EOF);
	 * parentheses and CASE ... END are nested.
	 */
	private scan(stop: () => boolean): { first: number; last: number } {
		const first = this.i;
		let depth = 0;
		let caseDepth = 0;
		while (!this.eof()) {
			const t = this.t[this.i];
			if (depth === 0 && caseDepth === 0 && stop()) break;
			if (t.text === '(' || t.text === '[') depth++;
			else if (t.text === ')' || t.text === ']') depth = Math.max(0, depth - 1);
			else if (t.name === 'case' && t.kind === 'word') caseDepth++;
			else if (t.name === 'end' && t.kind === 'word' && caseDepth > 0) caseDepth--;
			this.i++;
		}
		return { first, last: this.i };
	}

	private fragment(first: number, last: number, kind: 'sql' | 'expr', masks: Mask[] = []): Fragment | undefined {
		if (first >= this.t.length && kind === 'expr') {
			/* an empty expression being typed at the end of the body */
			const at = this.t.length ? this.t[this.t.length - 1].end : this.bodyEnd;
			const f = { start: at, end: this.bodyEnd, kind, masks };
			this.fragments.push(f);
			return f;
		}
		if (first >= this.t.length) return undefined;
		const start = this.t[first].start;
		const end = last < this.t.length ? this.t[last].start : this.bodyEnd;
		const f: Fragment = { start, end, kind, masks };
		this.fragments.push(f);
		return f;
	}

	private semicolon(): void {
		if (this.tok()?.text === ';') this.i++;
	}

	/** SELECT ... INTO [STRICT] a, b ... : the INTO clause, masked out */
	private intoMask(first: number, last: number, into: string[] = []): Mask[] {
		const toks = this.t.slice(first, last);
		const lead = identName(toks[0]);
		if (lead !== 'select' && lead !== 'with' && lead !== 'insert' && lead !== 'update' && lead !== 'delete') return [];
		let depth = 0;
		for (let k = 0; k < toks.length; k++) {
			const t = toks[k];
			if (t.text === '(') depth++;
			else if (t.text === ')') depth--;
			if (depth !== 0 || identName(t) !== 'into') continue;
			const prev = identName(toks[k - 1]);
			if (prev === 'insert' || prev === 'merge') continue;
			let e = k + 1;
			if (identName(toks[e]) === 'strict') e++;
			while (e < toks.length && identName(toks[e])) {
				into.push(identName(toks[e])!);
				e++;
				while (toks[e]?.text === '.' && identName(toks[e + 1])) e += 2;
				if (toks[e]?.text === ',' && identName(toks[e + 1])) { e++; continue; }
				break;
			}
			const start = t.start;
			const end = toks[e - 1].end;
			return [{ start, end, text: spaces(this.doc.slice(start, end)) }];
		}
		return [];
	}

	private isEnd(next?: string): boolean {
		if (this.w() !== 'end') return false;
		const after = this.w(1);
		if (next === undefined) return after !== 'if' && after !== 'loop' && after !== 'case';
		return after === next;
	}

	/** statements until stop() at a statement start */
	statements(stop: () => boolean): void {
		while (!this.eof() && !stop()) {
			const before = this.i;
			this.statement();
			if (this.i === before) this.i++;   // never stall
		}
	}

	/** the body: an optional label and DECLARE, then BEGIN ... END */
	body(): void {
		this.statements(() => false);
	}

	private label(): void {
		if (this.tok()?.text === '<<') {
			this.i++;
			while (!this.eof() && this.tok()!.text !== '>>') this.i++;
			this.i++;
		}
	}

	private block(): void {
		const blockStart = this.tok()!.start;
		const declared: PlVar[] = [];
		if (this.w() === 'declare') {
			this.i++;
			while (!this.eof() && this.w() !== 'begin') {
				const v = this.declaration();
				if (v) declared.push(v);
			}
		}
		if (this.w() !== 'begin') {
			for (const v of declared) v.visible = { start: v.visible.start, end: this.bodyEnd };
			return;
		}
		this.i++;
		this.statements(() => this.isEnd() || this.w() === 'exception');
		if (this.w() === 'exception') {
			this.i++;
			while (!this.eof() && !this.isEnd()) {
				if (this.w() === 'when') {
					this.i++;
					this.scan(() => this.w() === 'then');
					this.i++;
					this.statements(() => this.w() === 'when' || this.isEnd());
				} else this.i++;
			}
		}
		let blockEnd = this.bodyEnd;
		if (this.w() === 'end') {
			this.i++;
			if (this.tok() && this.tok()!.text !== ';' && identName(this.tok())) this.i++;   // label
			blockEnd = this.endOffset();
			this.semicolon();
		}
		void blockStart;
		for (const v of declared) v.visible = { start: v.visible.start, end: blockEnd };
	}

	private declaration(): PlVar | undefined {
		const nameTok = this.tok()!;
		const name = identName(nameTok);
		this.i++;
		if (!name) { this.scan(() => this.tok()!.text === ';'); this.semicolon(); return undefined; }
		if (this.w() === 'alias' && this.w(1) === 'for') {
			this.scan(() => this.tok()!.text === ';');
			this.semicolon();
			return this.pushVar(name, nameTok, 'alias', undefined);
		}
		if (this.w() === 'constant') this.i++;
		const typeStart = this.i;
		const { last } = this.scan(() => {
			const w = this.w();
			const t = this.tok()!;
			return t.text === ';' || t.text === ':=' || t.text === '=' || w === 'default' || w === 'collate'
				|| (w === 'not' && this.w(1) === 'null') || w === 'begin';
		});
		const type = textOf(this.doc, this.t.slice(typeStart, last)).toLowerCase();
		if (this.tok()?.text === ':=' || this.tok()?.text === '=' || this.w() === 'default') {
			this.i++;
			const e = this.scan(() => this.tok()!.text === ';' || this.w() === 'begin');
			this.fragment(e.first, e.last, 'expr');
		} else if (this.w() !== 'begin') {
			this.scan(() => this.tok()!.text === ';' || this.w() === 'begin');
		}
		this.semicolon();
		return this.pushVar(name, nameTok, 'declare', type || undefined);
	}

	private pushVar(name: string, at: Token, kind: PlVar['kind'], type?: string, query?: Fragment): PlVar {
		const v: PlVar = {
			name, type, kind, query,
			loc: { uri: this.uri, start: at.start, end: at.end },
			visible: { start: at.end, end: this.bodyEnd },
		};
		this.vars.push(v);
		return v;
	}

	/*
	 * Ends a statement: its semicolon, or, while it's still being typed and
	 * has none yet, the keyword that closes or divides the block around it.
	 * Outside parentheses and CASE, none of these can be part of SQL, so
	 * `SELECT ... WHERE t.` followed by END; still parses as a statement.
	 */
	private toSemicolon(kind: 'sql' | 'expr', masks: Mask[] = []): void {
		const r = this.scan(() => this.tok()!.text === ';' || (this.tok()!.kind === 'word' && BLOCK_WORDS.has(this.w()!)));
		const into: string[] = [];
		if (kind === 'sql') masks = masks.concat(this.intoMask(r.first, r.last, into), createAsMask(this.doc, this.t.slice(r.first, r.last)));
		const f = this.fragment(r.first, r.last, kind, masks);
		if (f && into.length) f.into = into;
		this.semicolon();
	}

	private loopBody(vars: PlVar[]): void {
		/* at LOOP */
		const loopStart = this.tok()?.start ?? this.bodyEnd;
		if (this.w() === 'loop') this.i++;
		this.statements(() => this.isEnd('loop'));
		let loopEnd = this.bodyEnd;
		if (this.isEnd('loop')) {
			this.i += 2;
			if (this.tok() && this.tok()!.text !== ';' && identName(this.tok())) this.i++;
			loopEnd = this.endOffset();
			this.semicolon();
		}
		for (const v of vars) v.visible = { start: loopStart, end: loopEnd };
	}

	private statement(): void {
		this.label();
		const w = this.w();
		const t = this.tok();
		if (!t) return;

		if (w === 'declare' || w === 'begin') { this.block(); return; }

		if (w === 'if') {
			this.i++;
			let r = this.scan(() => this.w() === 'then');
			this.fragment(r.first, r.last, 'expr');
			this.i++;
			for (;;) {
				this.statements(() => ['elsif', 'elseif', 'else'].includes(this.w() ?? '') || this.isEnd('if'));
				if (this.w() === 'elsif' || this.w() === 'elseif') {
					this.i++;
					r = this.scan(() => this.w() === 'then');
					this.fragment(r.first, r.last, 'expr');
					this.i++;
					continue;
				}
				if (this.w() === 'else') { this.i++; continue; }
				break;
			}
			if (this.isEnd('if')) { this.i += 2; this.semicolon(); }
			return;
		}

		if (w === 'case') {
			this.i++;
			if (this.w() !== 'when') {
				const r = this.scan(() => this.w() === 'when');
				this.fragment(r.first, r.last, 'expr');
			}
			while (!this.eof() && !this.isEnd('case')) {
				if (this.w() === 'when') {
					this.i++;
					const r = this.scan(() => this.w() === 'then');
					this.fragment(r.first, r.last, 'expr');
					this.i++;
					this.statements(() => this.w() === 'when' || this.w() === 'else' || this.isEnd('case'));
				} else if (this.w() === 'else') {
					this.i++;
					this.statements(() => this.isEnd('case'));
				} else this.i++;
			}
			if (this.isEnd('case')) { this.i += 2; this.semicolon(); }
			return;
		}

		if (w === 'loop') { this.loopBody([]); return; }

		if (w === 'while') {
			this.i++;
			const r = this.scan(() => this.w() === 'loop');
			this.fragment(r.first, r.last, 'expr');
			this.loopBody([]);
			return;
		}

		if (w === 'for' || w === 'foreach') {
			this.i++;
			const targets: Token[] = [];
			while (!this.eof() && this.w() !== 'in' && this.w() !== 'slice') {
				if (identName(this.tok())) targets.push(this.tok()!);
				this.i++;
			}
			if (this.w() === 'slice') this.i += 2;
			if (this.w() === 'in') this.i++;
			if (this.w() === 'reverse') this.i++;
			if (this.w() === 'array') this.i++;
			const lead = this.w();
			const r = this.scan(() => this.w() === 'loop');
			let query: Fragment | undefined;
			if (lead === 'execute') {
				this.fragment(r.first + 1, r.last, 'expr');
			} else if (lead && SQL_START.has(lead)) {
				query = this.fragment(r.first, r.last, 'sql');
			} else {
				this.fragment(r.first, r.last, 'expr');
			}
			const vars = targets.map(tk => this.pushVar(identName(tk)!, tk, 'for',
				query ? (targets.length === 1 ? 'record' : undefined) : (w === 'for' ? 'integer' : undefined),
				targets.length === 1 ? query : undefined));
			this.loopBody(vars);
			return;
		}

		if (w === 'return') {
			this.i++;
			if (this.w() === 'query') {
				this.i++;
				if (this.w() === 'execute') { this.i++; this.toSemicolon('expr'); }
				else this.toSemicolon('sql');
				return;
			}
			if (this.w() === 'next') this.i++;
			this.toSemicolon('expr');
			return;
		}

		if (w === 'perform') {
			/* PERFORM is SELECT with the result discarded; same length */
			this.toSemicolon('sql', [{ start: t.start, end: t.end, text: 'SELECT ' }]);
			return;
		}

		if (w === 'execute' || w === 'raise' || w === 'assert' || w === 'exit' || w === 'continue'
			|| w === 'get' || w === 'open' || w === 'fetch' || w === 'move' || w === 'close' || w === 'null'
			|| w === 'commit' || w === 'rollback') {
			this.i++;
			/* RAISE level 'format', args: complete inside the args */
			if (w === 'raise') {
				while (!this.eof() && ['debug', 'log', 'info', 'notice', 'warning', 'exception'].includes(this.w() ?? '')) this.i++;
				if (this.tok()?.kind === 'string') { this.i++; if (this.tok()?.text === ',') this.i++; }
			}
			if (w === 'exit' || w === 'continue') {
				if (this.tok() && this.w() !== 'when' && this.tok()!.text !== ';') this.i++;   // label
				if (this.w() === 'when') this.i++;
			}
			this.toSemicolon('expr');
			return;
		}

		if (w && SQL_START.has(w) && !(this.t[this.i + 1]?.text === ':=')) {
			this.toSemicolon('sql');
			return;
		}

		/* assignment: target := expr */
		const r = this.scan(() => this.tok()!.text === ':=' || this.tok()!.text === '=' || this.tok()!.text === ';');
		if (this.tok()?.text === ':=' || this.tok()?.text === '=') {
			this.i++;
			this.toSemicolon('expr');
			return;
		}
		this.fragment(r.first, r.last, 'expr');
		this.semicolon();
	}
}

const TRIGGER_VARS: [string, string | undefined][] = [
	['new', undefined], ['old', undefined], ['tg_name', 'name'], ['tg_when', 'text'], ['tg_level', 'text'],
	['tg_op', 'text'], ['tg_relid', 'oid'], ['tg_relname', 'name'], ['tg_table_name', 'name'],
	['tg_table_schema', 'name'], ['tg_nargs', 'integer'], ['tg_argv', 'text[]'],
];

export function analyzeBody(doc: string, uri: string, f: FunctionDef): BodyAnalysis {
	const params: PlVar[] = [];
	if (f.body) {
		f.args.forEach((a, k) => {
			const visible = { start: f.body!.start, end: f.body!.end };
			if (a.name) params.push({ name: a.name, type: a.type, kind: 'param', loc: a.loc!, visible });
			if (a.mode !== 'out' && a.mode !== 'table') {
				params.push({ name: `$${k + 1}`, type: a.type, kind: 'param', loc: a.loc ?? f.loc, visible });
			}
		});
	}
	if (!f.body) return { vars: params, fragments: [] };

	/* a trigger function's own variables: NEW and OLD are rows of the table it's attached to */
	if (f.returns?.toLowerCase() === 'trigger') {
		const visible = { start: f.body.start, end: f.body.end };
		for (const [name, type] of TRIGGER_VARS) params.push({ name, type, kind: 'trigger', loc: f.loc, visible });
	}

	if (f.language === 'sql') {
		const toks = significant(lex(doc.slice(f.body.start, f.body.end), f.body.start, false));
		const fragments: Fragment[] = [];
		let first = 0;
		for (let k = 0; k <= toks.length; k++) {
			if (k === toks.length || toks[k].text === ';') {
				if (k > first) fragments.push({ start: toks[first].start, end: k < toks.length ? toks[k].start : f.body.end, kind: 'sql', masks: [] });
				first = k + 1;
			}
		}
		return { vars: params, fragments };
	}

	const r = new BodyReader(doc, uri, f.body.end, f.body.start);
	r.body();
	return { vars: params.concat(r.vars), fragments: r.fragments };
}
