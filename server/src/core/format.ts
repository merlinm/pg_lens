/* The formatter.
 *
 * It changes only whitespace and the case of unquoted words, and checks that
 * before returning anything: the formatted text must lex to the same tokens
 * as the original (words compared case-insensitively, comments with their
 * whitespace collapsed, everything else exactly).  Line breaks are kept,
 * except where a rule moves them: a trailing AND / OR starts the next line,
 * and queries written over several lines get a clause per line.
 *
 * It runs as a series of passes, each a list of edits tagged with the rule
 * that made them, so a disagreement can be traced to one rule:
 *
 *   and-or         a trailing AND / OR starts the next line instead
 *   case           keywords and built-in types upper case, true/false lower
 *   spacing        around commas, parentheses and operators; runs of spaces
 *   break          a clause per line in queries already split (or too long)
 *   indent         every line's indentation, from the statement's structure
 *   trailing       trailing whitespace
 *
 * Function bodies (CREATE FUNCTION ... AS $$, DO $$) are formatted as SQL or
 * PL/pgSQL.  Other dollar-quoted and quoted strings are never touched.
 */

import { lex, Token } from './lexer';
import { DocumentModel } from './document';
import { ParsedFragment } from './scope';
import { Node } from './ts';

export interface FormatOptions {
	/** spaces per indentation level */
	indent: number;
	/** a query on one line longer than this is split, a clause per line */
	width: number;
}

export const DEFAULT_OPTIONS: FormatOptions = { indent: 2, width: 80 };

/**
 * Options from configuration (.pglens.json "format", command-line flags):
 * each one a whole number in range, else the default.
 */
export function formatOptions(o: { indent?: unknown; width?: unknown } | undefined): FormatOptions {
	const num = (v: unknown, lo: number, hi: number, d: number) =>
		typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? v : d;
	return { indent: num(o?.indent, 1, 8, DEFAULT_OPTIONS.indent), width: num(o?.width, 40, 400, DEFAULT_OPTIONS.width) };
}

export interface Edit {
	start: number;
	end: number;
	text: string;
	rule: string;
}

export interface Pass {
	name: string;
	/** the text this pass started from */
	input: string;
	edits: Edit[];
}

export interface FormatResult {
	text: string;
	passes: Pass[];
	/** set when formatting was refused; text is then the input unchanged */
	error?: string;
}

/* ---------------------------------------------------------------------------
 * tokens, with function bodies expanded
 */

export interface FTok extends Token {
	/** a code body's opening or closing delimiter */
	role?: 'open' | 'close';
	lang?: string;
	/** a DO body: its block may wrap a script, unindented */
	wrapper?: boolean;
}

const word = (t: Token | undefined): string | undefined => (t && t.kind === 'word' ? t.name : undefined);

function significantAt(toks: Token[], i: number, dir: 1 | -1): number {
	let j = i + dir;
	while (j >= 0 && j < toks.length && toks[j].kind === 'comment') j += dir;
	return j;
}

/** the language of the code body in toks[i] (a dollar quote), or undefined if it isn't one */
function bodyLanguage(toks: Token[], i: number): string | undefined {
	const p = significantAt(toks, i, -1);
	const prev = word(toks[p]);
	let from = -1;
	if (prev === 'do') from = p;
	else if (prev === 'as') {
		for (let k = p - 1; k >= 0; k--) {
			const t = toks[k];
			if (t.text === ';' || t.kind === 'dollar') return undefined;
			if (word(t) === 'create') { from = k; break; }
		}
		if (from < 0) return undefined;
		let k = significantAt(toks, from, 1);
		if (word(toks[k]) === 'or') k = significantAt(toks, significantAt(toks, k, 1), 1);
		const what = word(toks[k]);
		if (what !== 'function' && what !== 'procedure') return undefined;
	} else return undefined;
	/* LANGUAGE x, before or after the body */
	let lang: string | undefined;
	for (let k = from; k < toks.length; k++) {
		const t = toks[k];
		if (k > i && t.text === ';') break;
		if (word(t) === 'language') {
			const n = toks[significantAt(toks, k, 1)];
			if (n) lang = (n.kind === 'string' ? n.text.slice(1, -1) : n.name ?? n.text).toLowerCase();
		}
	}
	lang = lang ?? 'plpgsql';
	return lang === 'plpgsql' || lang === 'sql' ? lang : undefined;
}

function expand(text: string, toks: Token[], out: FTok[]): void {
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i];
		const lang = t.kind === 'dollar' ? bodyLanguage(toks, i) : undefined;
		if (!lang) { out.push(t); continue; }
		const bs = t.bodyStart!;
		const be = t.bodyEnd!;
		const open: FTok = { kind: 'dollar', role: 'open', lang, text: text.slice(t.start, bs), start: t.start, end: bs };
		out.push(open);
		const inner = lex(text.slice(bs, be), bs, false);
		if (word(toks[significantAt(toks, i, -1)]) === 'do') {
			open.wrapper = true;
		}
		expand(text, inner, out);
		if (t.end > be) out.push({ kind: 'dollar', role: 'close', text: text.slice(be, t.end), start: be, end: t.end });
	}
}

export function formatTokens(text: string): FTok[] {
	const out: FTok[] = [];
	expand(text, lex(text, 0, true), out);
	return out;
}

/* ---------------------------------------------------------------------------
 * lines
 */

class Lines {
	readonly starts: number[] = [0];
	constructor(readonly text: string) {
		for (let i = 0; i < text.length; i++) if (text[i] === '\n') this.starts.push(i + 1);
	}
	get count(): number { return this.starts.length; }
	of(offset: number): number {
		let lo = 0, hi = this.starts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (this.starts[mid] <= offset) lo = mid; else hi = mid - 1;
		}
		return lo;
	}
	end(line: number): number {
		const next = this.starts[line + 1];
		if (next === undefined) return this.text.length;
		return this.text[next - 2] === '\r' ? next - 2 : next - 1;
	}
	/** the leading whitespace of a line */
	lead(line: number): string {
		const s = this.starts[line];
		let e = s;
		while (e < this.text.length && (this.text[e] === ' ' || this.text[e] === '\t')) e++;
		return this.text.slice(s, e);
	}
}

export function applyEdits(text: string, edits: Edit[]): string {
	const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
	let out = '';
	let at = 0;
	for (const e of sorted) {
		if (e.start < at) continue; // overlapping: the first wins
		out += text.slice(at, e.start) + e.text;
		at = e.end;
	}
	return out + text.slice(at);
}

/* ---------------------------------------------------------------------------
 * pass: a trailing AND / OR starts the next line
 */

function andOrPass(text: string): Edit[] {
	const toks = formatTokens(text);
	const lines = new Lines(text);
	const edits: Edit[] = [];
	for (let i = 1; i + 1 < toks.length; i++) {
		const w = word(toks[i]);
		if (w !== 'and' && w !== 'or') continue;
		const prev = toks[i - 1];
		const next = toks[i + 1];
		const line = lines.of(toks[i].start);
		if (lines.of(next.start) === line || next.kind === 'comment' || prev.kind === 'comment') continue;
		if (lines.of(prev.end) !== line) continue; // AND alone on its line: leave it
		const kw = toks[i].text;
		edits.push({ start: prev.end, end: toks[i].end, text: '', rule: 'and-or-leading' });
		edits.push({ start: next.start, end: next.start, text: kw + ' ', rule: 'and-or-leading' });
	}
	return edits;
}

/* ---------------------------------------------------------------------------
 * pass: case
 */

const RESERVED = new Set(('all analyse analyze and any array as asc asymmetric both case cast check collate column ' +
	'constraint create default deferrable desc distinct do else end except fetch for foreign from grant group ' +
	'having in initially intersect into lateral leading limit not null offset on only or order placing primary ' +
	'references returning select some symmetric table then to trailing union unique using variadic when where ' +
	'window with authorization binary collation concurrently cross freeze full ilike inner is isnull join left like ' +
	'natural notnull outer overlaps right similar tablesample verbose').split(' '));

/* PL/pgSQL statements and function headers: not parsed by tree-sitter */
const PLPGSQL_WORDS = new Set(('begin declare end if then elsif elseif else loop while foreach reverse exit continue ' +
	'return next query raise notice warning exception info others perform execute strict get diagnostics stacked ' +
	'open close cursor constant alias found sqlstate sqlerrm rowtype type assert commit rollback call no scroll ' +
	'move prior absolute relative forward backward slice row_count hint detail errcode by ' +
	'function procedure returns language replace setof out inout immutable stable volatile security definer ' +
	'invoker parallel safe unsafe restricted cost rows leakproof called input trigger').split(' '));

/* keywords that are written before a parenthesis without being function names */
const PAREN_KEYWORDS = new Set(('in exists any all some array row values using key check filter over cast extract ' +
	'substring trim position overlay unique references default as and or not when then else from join lateral if ' +
	'where select on conflict into table returns setof primary foreign exclude include partition by enum interval ' +
	'numeric decimal varchar char character timestamp time bit float grouping rollup cube sets window with ' +
	'recursive materialized distinct union except intersect return raise perform execute query coalesce nullif ' +
	'greatest least case is like ilike between').split(' '));

export const BUILTIN_TYPES = new Set(('text bigint int integer int2 int4 int8 smallint bool boolean date timestamptz ' +
	'timestamp time timetz numeric decimal jsonb json interval record void uuid bytea float4 float8 real double ' +
	'precision daterange tsrange tstzrange int4range int8range numrange bigserial serial smallserial oid regclass ' +
	'regproc regprocedure regtype varchar char character varying bit inet cidr macaddr money xml tsvector tsquery ' +
	'name refcursor trigger anyelement anyarray anyenum anynonarray citext hstore').split(' '));

/* reserved words that read as values; left as written */
const VALUE_WORDS = new Set(['current_date', 'current_time', 'current_timestamp', 'current_user', 'current_role',
	'current_catalog', 'current_schema', 'session_user', 'user', 'localtime', 'localtimestamp', 'system_user']);

/* PL/pgSQL's special variables, written like keywords */
const PL_SPECIAL = new Set(['found', 'sqlerrm', 'sqlstate']);

type WordClass = 'kw' | 'id';

/** keyword or identifier, from tree-sitter, for each word it parsed cleanly */
function classify(text: string): Map<number, WordClass> {
	const map = new Map<number, WordClass>();
	let model: DocumentModel;
	try { model = new DocumentModel('file:///format.sql', text); } catch { return map; }
	const frags = [];
	for (const st of model.split.statements) {
		const routines = model.routines.filter(r => r.statement === st);
		if (!routines.length) {
			const last = st.tokens[st.tokens.length - 1];
			frags.push({ start: st.start, end: last.end, kind: 'sql' as const, masks: [] });
		}
		for (const r of routines) frags.push(...model.fragmentsOf(r));
	}
	for (const f of frags) {
		let pf: ParsedFragment;
		try { pf = new ParsedFragment(model.uri, model.split.masked, f); } catch { continue; }
		const visit = (n: Node, inError: boolean): void => {
			const err = inError || n.type === 'ERROR';
			if (n.childCount === 0 || n.type.startsWith('keyword_')) {
				if (err || n.text.length === 0) return;
				const at = pf.toDoc(n.startIndex);
				if (at < f.start) return; // the SELECT added before an expression
				if (n.type.startsWith('keyword_')) map.set(at, 'kw');
				else if (n.type === 'identifier') map.set(at, 'id');
				return;
			}
			for (const c of n.children) visit(c, err);
		};
		visit(pf.tree.rootNode, false);
	}
	return map;
}

/** a word where a parameter or variable name is declared (name TYPE), not a type */
function declaredName(toks: Token[], i: number): boolean {
	const p = toks[significantAt(toks, i, -1)];
	const n = toks[significantAt(toks, i, 1)];
	const starts = !p || ['(', ',', ';'].includes(p.text) || ['declare', 'begin', 'in', 'out', 'inout', 'variadic'].includes(word(p) ?? '');
	return starts && !!n && (n.kind === 'word' || n.kind === 'qident');
}

function casePass(text: string): Edit[] {
	const toks = formatTokens(text);
	const cls = classify(text);
	const edits: Edit[] = [];
	const set = (t: Token, s: string, rule: string) => { if (s !== t.text) edits.push({ start: t.start, end: t.end, text: s, rule }); };
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i];
		const w = word(t);
		if (!w) continue;
		const prev = toks[significantAt(toks, i, -1)];
		const next = toks[significantAt(toks, i, 1)];
		if (prev?.text === '.' || next?.text === '.') continue;
		if (w === 'true' || w === 'false') { set(t, w, 'literal-case'); continue; }
		if (w === 'null') { set(t, 'NULL', 'literal-case'); continue; }
		if (word(prev) === 'language' && (w === 'sql' || w === 'plpgsql')) { set(t, w.toUpperCase(), 'language-case'); continue; }
		if (prev?.text === '%' && (w === 'type' || w === 'rowtype')) { set(t, w.toUpperCase(), 'type-case'); continue; }
		if (PL_SPECIAL.has(w) && word(prev) !== 'as') { set(t, w.toUpperCase(), 'keyword-case'); continue; }
		const call = next?.text === '(' && next.start === t.end;
		const c = cls.get(t.start);
		if (c === 'id' || VALUE_WORDS.has(w)) continue;
		/* reserved words can't be function names (except LEFT and RIGHT) */
		const reserved = RESERVED.has(w) && w !== 'left' && w !== 'right';
		if (call && !reserved && !PAREN_KEYWORDS.has(w) && !BUILTIN_TYPES.has(w)) continue;
		if (c === 'kw') { set(t, w.toUpperCase(), BUILTIN_TYPES.has(w) ? 'type-case' : 'keyword-case'); continue; }
		/* not parsed: PL/pgSQL, function headers, statements tree-sitter doesn't know */
		if (RESERVED.has(w) || PLPGSQL_WORDS.has(w)) set(t, w.toUpperCase(), 'keyword-case');
		else if (BUILTIN_TYPES.has(w) && !call && !declaredName(toks, i)) set(t, w.toUpperCase(), 'type-case');
	}
	return edits;
}

/* ---------------------------------------------------------------------------
 * pass: spacing within a line
 */

const SPACED_OPS = new Set(['=', ':=', '<>', '!=', '<', '>', '<=', '>=', '||', '=>']);
const TIGHT_OPS = new Set(['::']);
const JSON_OPS = new Set(['->', '->>', '#>', '#>>']);

function spacingPass(text: string): Edit[] {
	const toks = formatTokens(text);
	const edits: Edit[] = [];
	for (let i = 0; i + 1 < toks.length; i++) {
		const a = toks[i];
		const b = toks[i + 1];
		const gap = text.slice(a.end, b.start);
		if (gap.includes('\n')) continue;
		if (b.kind === 'comment' || a.kind === 'comment' || a.kind === 'meta' || b.kind === 'meta') continue;
		if (a.role || b.role) continue;
		let want: string | undefined;
		let rule = '';
		if (b.text === ',') { want = ''; rule = 'comma-space'; }
		else if (a.text === ',') { want = ' '; rule = 'comma-space'; }
		else if (a.text === '(' || a.text === '[') { if (gap.length) { want = ''; rule = 'paren-space'; } }
		else if (b.text === ')' || b.text === ']') { if (gap.length) { want = ''; rule = 'paren-space'; } }
		else if (TIGHT_OPS.has(a.text) || TIGHT_OPS.has(b.text)) { want = ''; rule = 'cast-space'; }
		else if (JSON_OPS.has(a.text) || JSON_OPS.has(b.text)) { want = ''; rule = 'json-op-space'; }
		else if ((SPACED_OPS.has(b.text) && b.kind === 'op') || (SPACED_OPS.has(a.text) && a.kind === 'op')) { want = ' '; rule = 'operator-space'; }
		if (want === undefined && gap.length > 0 && gap !== ' ') { want = ' '; rule = 'extra-space'; }
		if (want !== undefined && want !== gap) edits.push({ start: a.end, end: b.start, text: want, rule });
	}
	return edits;
}

/* ---------------------------------------------------------------------------
 * pass: indentation
 */

type Kind = 'top' | 'sqlbody' | 'plbody' | 'block' | 'decl' | 'handler' | 'if' | 'loop' | 'plcase'
	| 'stmt' | 'plstmt' | 'paren' | 'case';

interface Frame {
	kind: Kind;
	/** indentation of the line that opened it: closers go here */
	open: number;
	/** indentation of its items, clauses or statements */
	base: number;
	/** indentation of the line where the current item started */
	item: number;
	/** the next line starts a new item: after a comma or an opening parenthesis ('sep'), or a clause keyword */
	fresh?: 'sep' | 'clause';
	/** statement lists: the next token starts a statement */
	atStart?: boolean;
	phase?: 'cond' | 'body' | 'head' | 'when' | 'exc';
	head?: string;
	wrapper?: boolean;
	label?: boolean;
	/** WITH: still in the list of CTEs, before the main query */
	ctes?: boolean;
	/** CASE: the current WHEN or ELSE starts its line */
	whenOwnLine?: boolean;
	/** stmt: the clause keyword it is in */
	clause?: string;
	/** stmt after RETURN QUERY: a query on the next line is indented, and indents from there */
	deferBase?: boolean;
	rec?: QueryRec;
	/** stmt: the clause keyword token it is in, and an open BETWEEN (its AND isn't a condition) */
	clauseTok?: number;
	between?: boolean;
}

/* clauses naming relations: a parenthesis alone on the next line stays level with them */
const RELATION_CLAUSES = new Set(['from', 'join', 'left', 'right', 'full', 'inner', 'cross', 'natural', 'using', 'lateral']);
const QUERY_STARTS = new Set(['select', 'with', 'values', 'insert', 'update', 'delete', 'where', 'partition', 'order']);

const SQL_START = new Set(['select', 'with', 'insert', 'update', 'delete', 'merge', 'values', 'table', 'perform',
	'create', 'alter', 'drop', 'truncate', 'lock', 'notify', 'listen', 'unlisten', 'analyze', 'grant', 'revoke',
	'comment', 'set', 'reset', 'refresh', 'vacuum', 'copy', 'call', 'import', 'security']);
const DDL_HEADS = new Set(['create', 'alter', 'drop', 'grant', 'revoke', 'comment', 'do', 'import']);
const STATEMENT_LISTS = new Set<Kind>(['top', 'sqlbody', 'plbody', 'decl', 'handler']);

interface LineIndent { indent: number; rule: string }

/** a query's structure, for line breaking: token indexes */
interface QueryRec {
	frame: Frame;
	first: number;
	end: number;
	/** clause keywords at the query's own level, after its first token */
	clauses: number[];
	/** AND / OR joining the conditions of a WHERE or HAVING, with that keyword */
	conds: { at: number; clause: number }[];
}

class Indenter {
	private readonly lines: Lines;
	private readonly toks: FTok[];
	private readonly stack: Frame[] = [{ kind: 'top', open: 0, base: 0, item: 0, atStart: true }];
	private cur = 0;          // indentation of the current line
	private prevCode = 0;     // indentation of the last line that started with code
	private pending: { line: number; tok: Token }[] = [];
	private skipWord: string | undefined;
	/** the last line that started with code was only AND or OR */
	private andOrLine = false;
	readonly result = new Map<number, LineIndent>();
	/** lines inside a block comment that started a line: shifted with it */
	readonly shifts = new Map<number, number>();
	readonly queries: QueryRec[] = [];
	/** the token being processed */
	private ti = 0;

	constructor(private readonly text: string, private readonly opt: FormatOptions) {
		this.lines = new Lines(text);
		this.toks = formatTokens(text);
	}

	private get top(): Frame { return this.stack[this.stack.length - 1]; }
	private w(i: number): string | undefined { return word(this.toks[i]); }
	private nextSig(i: number): number { return significantAt(this.toks, i, 1); }
	private prevSig(i: number): number { return significantAt(this.toks, i, -1); }
	private push(f: Partial<Frame> & { kind: Kind }): Frame {
		const fr: Frame = { open: this.cur, base: this.cur, item: this.cur, ...f };
		if (fr.kind === 'stmt') {
			fr.rec = { frame: fr, first: this.ti, end: -1, clauses: [], conds: [] };
			this.queries.push(fr.rec);
		}
		this.stack.push(fr);
		return fr;
	}
	private pop(): void {
		if (this.stack.length <= 1) return;
		const f = this.stack.pop()!;
		if (f.rec) f.rec.end = this.ti - 1;
	}
	get tokens(): FTok[] { return this.toks; }
	private acceptsStatements(f: Frame): boolean {
		return STATEMENT_LISTS.has(f.kind) || ((f.kind === 'block' || f.kind === 'if' || f.kind === 'loop' || f.kind === 'plcase') && f.phase === 'body');
	}

	run(): void {
		const n = this.toks.length;
		for (let i = 0; i < n; i++) {
			const t = this.toks[i];
			this.ti = i;
			const line = this.lines.of(t.start);
			const prev = this.toks[i - 1];
			const first = !prev || this.lines.of(prev.end) < line || (prev.end === this.lines.starts[line]);
			const prevOnLine = prev && this.lines.of(prev.start) === line;
			if (t.kind === 'comment') {
				if (first) this.pending.push({ line, tok: t });
				continue;
			}
			if (t.kind === 'meta') {
				this.pending = [];
				while (this.stack.length > 1) this.pop();
				this.top.atStart = true;
				continue;
			}
			const leadComment = !first && prevOnLine && this.pending.length > 0 && this.pending[this.pending.length - 1].line === line
				&& this.toks.slice(0, i).reverse().findIndex(x => x.kind !== 'comment') >= 0
				&& this.lines.of(this.toks[this.prevCodeIndex(i)]?.end ?? -1) < line;
			const closerInner = (first || leadComment) ? this.closerInner(t, i) : undefined;
			this.pops(t, i);
			if (first || leadComment) {
				const li = this.indentFor(t, i);
				this.cur = li.indent;
				if (first) this.result.set(line, li);
				for (const p of this.pending) {
					const ind = p.line === line ? li.indent : (closerInner ?? li.indent);
					this.result.set(p.line, { indent: ind, rule: 'comment' });
					this.shiftComment(p.tok, ind);
				}
				this.pending = [];
				this.prevCode = li.indent;
				const nt = this.toks[i + 1];
				this.andOrLine = (this.w(i) === 'and' || this.w(i) === 'or') && (!nt || this.lines.of(nt.start) > line);
				const f = this.top;
				if ((f.kind === 'stmt' || f.kind === 'paren') && (li.rule === 'clause' || li.rule === 'item' || li.rule === 'and-or')) f.item = li.indent;
			}
			this.consume(t, i);
		}
		for (const f of this.stack) if (f.rec && f.rec.end < 0) f.rec.end = n - 1;
	}

	private prevCodeIndex(i: number): number {
		let j = i - 1;
		while (j >= 0 && this.toks[j].kind === 'comment') j--;
		return j;
	}

	private shiftComment(tok: Token, indent: number): void {
		const l0 = this.lines.of(tok.start);
		const l1 = this.lines.of(tok.end);
		if (l1 === l0) return;
		const delta = indent - this.lines.lead(l0).length;
		for (let l = l0 + 1; l <= l1; l++) this.shifts.set(l, delta);
	}

	/** for comments just before a closer: where they go */
	private closerInner(t: FTok, i: number): number | undefined {
		const w = this.w(i);
		if (t.role === 'close' || w === 'end') {
			for (let k = this.stack.length - 1; k >= 0; k--) {
				const f = this.stack[k];
				if (f.kind === 'case') return f.open + this.opt.indent;
				if (f.kind === 'block' || f.kind === 'if' || f.kind === 'loop' || f.kind === 'plcase' || f.kind === 'handler'
					|| f.kind === 'sqlbody' || f.kind === 'plbody') return f.base;
			}
		}
		if (t.text === ')') return this.prevCode;
		return undefined;
	}

	/** frames a closer ends implicitly (unfinished statements) */
	private pops(t: FTok, i: number): void {
		const w = this.w(i);
		const has = (k: Kind, phase?: string) => this.stack.some(f => f.kind === k && (!phase || f.phase === phase));
		if (t.text === ')' || t.text === ']') {
			if (has('paren')) while (this.top.kind !== 'paren') this.pop();
		} else if (t.role === 'close') {
			if (has('sqlbody') || has('plbody')) while (this.top.kind !== 'sqlbody' && this.top.kind !== 'plbody') this.pop();
		} else if (w === 'end') {
			while (this.top.kind === 'stmt' || this.top.kind === 'plstmt' || this.top.kind === 'paren') this.pop();
			if (this.top.kind === 'handler') this.pop();
		} else if (w === 'else' || w === 'elsif' || w === 'elseif') {
			if (has('if') || has('plcase') || has('case')) while (this.top.kind === 'stmt' || this.top.kind === 'plstmt') this.pop();
		} else if (w === 'then') {
			if (has('if', 'cond') || has('plcase') || has('case') || has('block', 'exc')) while (this.top.kind === 'stmt' || this.top.kind === 'plstmt') this.pop();
		} else if (w === 'loop') {
			if (has('loop', 'head')) while (this.top.kind === 'stmt' || this.top.kind === 'plstmt') this.pop();
		} else if (w === 'when') {
			if (this.top.kind === 'handler' && this.top.atStart) this.pop();
		}
	}

	/** the token is the first thing on its line */
	private startsLine(i: number): boolean {
		const t = this.toks[i];
		const l = this.lines.of(t.start);
		return this.lines.starts[l] + this.lines.lead(l).length === t.start;
	}

	private lineOnlyParen(i: number): boolean {
		const t = this.toks[i];
		if (t.text !== '(') return false;
		const line = this.lines.of(t.start);
		const n = this.toks[i + 1];
		if (!n) return true;
		if (this.lines.of(n.start) > line) return true;
		if (n.kind === 'comment') {
			const nn = this.toks[i + 2];
			return !nn || this.lines.of(nn.start) > this.lines.of(n.end);
		}
		return false;
	}

	private isClause(f: Frame, i: number): boolean {
		if (f.kind !== 'stmt') return false;
		const w = this.w(i);
		if (!w) return false;
		const next = this.w(this.nextSig(i));
		const nextTok = this.toks[this.nextSig(i)];
		const prev = this.w(this.prevSig(i));
		if (DDL_HEADS.has(f.head ?? '')) return w === 'where';
		switch (w) {
			case 'select': case 'where': case 'having': case 'limit': case 'offset': case 'window':
			case 'returning': case 'union': case 'intersect': case 'except': case 'join':
				return true;
			case 'from': return prev !== 'distinct';
			case 'values': return f.head === 'insert' || f.head === 'with' || f.head === 'select';
			case 'group': case 'order': case 'partition': return next === 'by';
			case 'inner': case 'cross': case 'natural': case 'full': case 'left': case 'right':
				return nextTok?.text !== '(' && (next === 'join' || next === 'outer');
			case 'into': return f.head === 'select' || f.head === 'perform';
			case 'set': return f.head === 'update';
			case 'using': return f.head === 'delete';
			case 'on': return next === 'conflict';
			case 'fetch': return next === 'first' || next === 'next';
			case 'for': return next === 'update' || next === 'share' || next === 'no' || next === 'key';
			case 'insert': case 'update': case 'delete': return f.head === 'with';
		}
		return false;
	}

	private indentFor(t: FTok, i: number): LineIndent {
		const f = this.top;
		const ind = this.opt.indent;
		const w = this.w(i);
		if (t.role === 'close') return { indent: f.open, rule: 'body-delimiter' };
		if (t.role === 'open') return { indent: f.open, rule: 'body-delimiter' };
		if (t.text === ')' || t.text === ']') return { indent: f.kind === 'paren' ? f.open : this.prevCode, rule: 'paren-close' };
		if (this.lineOnlyParen(i) && (!f.fresh || (f.fresh === 'clause' && RELATION_CLAUSES.has(f.clause ?? ''))) && !this.acceptsStatements(f)) {
			return { indent: this.prevCode, rule: 'paren-alone' };
		}
		const closer = w === 'end' || w === 'then' || w === 'else' || w === 'elsif' || w === 'loop' || w === 'when';
		if (this.andOrLine && !closer && !this.acceptsStatements(f)) return { indent: this.prevCode, rule: 'after-and-or' };
		/*
		 * a string literal continuing the one before it is placed as written,
		 * moving only with the line before it
		 */
		const ps = this.prevSig(i);
		if (t.kind === 'string' && this.toks[ps]?.kind === 'string') {
			const pl = this.lines.of(this.toks[ps].start);
			const r = this.result.get(pl);
			const shift = r ? r.indent - this.lines.lead(pl).length : 0;
			return { indent: Math.max(0, this.lines.lead(this.lines.of(t.start)).length + shift), rule: 'string-continuation' };
		}
		switch (f.kind) {
			case 'top': return { indent: 0, rule: 'statement' };
			case 'sqlbody': return { indent: f.base, rule: 'statement' };
			case 'plbody': return { indent: f.base, rule: 'block' };
			case 'decl':
				if (w === 'begin') return { indent: f.open, rule: 'block' };
				return f.atStart ? { indent: f.base, rule: 'declare' } : { indent: f.base + ind, rule: 'continuation' };
			case 'handler':
				return f.atStart ? { indent: f.base, rule: 'pl-statement' } : { indent: f.base + ind, rule: 'continuation' };
			case 'block':
				if (f.phase === 'exc') {
					if (w === 'when' || w === 'then') return { indent: f.open + ind, rule: 'pl-exception' };
					if (w === 'end') return { indent: f.open, rule: 'pl-end' };
					return { indent: f.open + 2 * ind, rule: 'continuation' };
				}
				if (w === 'end') return { indent: f.open, rule: 'pl-end' };
				if (w === 'exception' && f.atStart) return { indent: f.open, rule: 'pl-exception' };
				return { indent: f.base, rule: f.wrapper ? 'wrapper-block' : 'pl-statement' };
			case 'if':
				if (f.phase === 'cond') return w === 'then' ? { indent: f.open, rule: 'pl-then' } : { indent: f.open + ind, rule: 'pl-condition' };
				if (w === 'end') return { indent: f.open, rule: 'pl-end' };
				if (f.atStart && (w === 'else' || w === 'elsif' || w === 'elseif')) return { indent: f.open, rule: 'pl-else' };
				return { indent: f.base, rule: 'pl-statement' };
			case 'loop':
				if (f.phase === 'head') return w === 'loop' ? { indent: f.open, rule: 'pl-loop' } : { indent: f.open + ind, rule: 'pl-loop-head' };
				if (w === 'end') return { indent: f.open, rule: 'pl-end' };
				return { indent: f.base, rule: 'pl-statement' };
			case 'plcase':
				if (w === 'end') return { indent: f.open, rule: 'pl-end' };
				if (w === 'when' || w === 'else') return { indent: f.open + ind, rule: 'pl-case' };
				if (f.phase === 'body') return { indent: f.base, rule: 'pl-statement' };
				return { indent: f.open + 2 * ind, rule: 'continuation' };
			case 'stmt':
				if (f.atStart && f.deferBase && this.startsLine(i) && w !== 'return' && w !== 'query') return { indent: f.base + ind, rule: 'continuation' };
				if (f.atStart || this.isClause(f, i)) return { indent: f.base, rule: 'clause' };
				if (f.ctes && f.fresh === 'sep') return { indent: f.base, rule: 'cte' };
				if (w === 'and' || w === 'or') return { indent: f.base + ind, rule: 'and-or' };
				if (f.fresh) return { indent: f.base + ind, rule: 'item' };
				return { indent: f.item + ind, rule: 'continuation' };
			case 'plstmt':
				return { indent: f.base + ind, rule: 'continuation' };
			case 'paren':
				if (w === 'and' || w === 'or') return { indent: f.base, rule: 'and-or' };
				if (f.fresh) return { indent: f.base, rule: 'item' };
				return { indent: f.item + ind, rule: 'continuation' };
			case 'case':
				if (w === 'when' || w === 'else') return { indent: f.open + ind, rule: 'case-when' };
				if (w === 'then') return { indent: f.item + ind, rule: 'case-then' };
				if (w === 'end') return { indent: f.open, rule: 'case-end' };
				return { indent: f.item + ind, rule: 'continuation' };
		}
	}

	private startStatement(f: Frame, t: FTok, i: number): void {
		const w = this.w(i);
		const ind = this.opt.indent;
		const nextTok = this.toks[this.nextSig(i)];
		if (f.kind === 'top' || f.kind === 'sqlbody') {
			const s = this.push({ kind: 'stmt', head: w ?? t.text, ctes: w === 'with', clause: w });
			if (this.isClause({ ...s, head: 'select' }, i) && w !== 'with') s.fresh = 'clause';
			return;
		}
		if (w === '<<') return;
		switch (w) {
			case 'declare': this.push({ kind: 'decl', base: this.cur + ind, atStart: true }); return;
			case 'begin': {
				/* a DO block written as a script wrapper, its statements level with BEGIN, stays that way */
				const wrapper = f.kind === 'plbody' && !!f.wrapper && this.levelWithBegin(i);
				this.push({ kind: 'block', phase: 'body', atStart: true, wrapper, base: wrapper ? this.cur : this.cur + ind });
				return;
			}
			case 'if': this.push({ kind: 'if', phase: 'cond' }); return;
			case 'for': case 'while': case 'foreach': this.push({ kind: 'loop', phase: 'head' }); return;
			case 'loop': this.push({ kind: 'loop', phase: 'body', base: this.cur + ind, atStart: true }); return;
			case 'case': this.push({ kind: 'plcase', phase: 'head' }); return;
			case 'return':
				if (this.w(this.nextSig(i)) === 'query') { this.push({ kind: 'stmt', head: 'select', atStart: true, deferBase: true }); return; }
				/* RETURN x FROM ...: a query */
				this.push({ kind: 'stmt', head: 'select' });
				return;
		}
		/* x := y FROM ...: a query too */
		if (nextTok?.text === ':=') { this.push({ kind: 'stmt', head: 'select' }); return; }
		if (w && SQL_START.has(w) && !(nextTok && [':=', '=', '.', '['].includes(nextTok.text))) {
			const s = this.push({ kind: 'stmt', head: w === 'perform' ? 'select' : w, ctes: w === 'with', clause: w });
			if (w === 'select' || w === 'perform' || w === 'values') s.fresh = 'clause';
			return;
		}
		this.push({ kind: 'plstmt' });
	}

	/** a query that starts here, inside another statement */
	private query(w: string): void {
		const s = this.push({ kind: 'stmt', head: w === 'with' ? 'with' : 'select', ctes: w === 'with', clause: w });
		if (w !== 'with') s.fresh = 'clause';
	}

	/** the statement after BEGIN starts a line, at BEGIN's column as written */
	private levelWithBegin(i: number): boolean {
		const n = this.nextSig(i);
		const t = this.toks[n];
		if (!t) return false;
		const l0 = this.lines.of(this.toks[i].start);
		const l1 = this.lines.of(t.start);
		if (l1 === l0 || this.lines.starts[l1] + this.lines.lead(l1).length !== t.start) return false;
		return this.lines.lead(l1).length === this.lines.lead(l0).length;
	}

	private consume(t: FTok, i: number): void {
		const w = this.w(i);
		const ind = this.opt.indent;
		if (this.skipWord) {
			const s = this.skipWord;
			this.skipWord = undefined;
			if (w === s) return;
		}
		let f = this.top;
		if (t.role === 'open') {
			const createIndent = f.open;
			if (t.lang === 'sql') this.push({ kind: 'sqlbody', open: createIndent, base: createIndent + ind, atStart: true });
			else this.push({ kind: 'plbody', open: createIndent, base: createIndent, atStart: true, wrapper: t.wrapper });
			return;
		}
		if (t.role === 'close') {
			if (f.kind === 'sqlbody' || f.kind === 'plbody') this.pop();
			this.top.fresh = undefined;
			return;
		}
		if (t.text === ';') {
			while (!this.acceptsStatements(this.top) && this.stack.length > 1) this.pop();
			this.top.atStart = true;
			return;
		}
		if (t.text === ')' || t.text === ']') {
			if (f.kind === 'paren') this.pop();
			this.top.fresh = undefined;
			return;
		}

		/* statement lists */
		if (this.acceptsStatements(f) && f.atStart) {
			if (f.label) { if (t.text === '>>') f.label = false; return; }
			if (t.text === '<<') { f.label = true; return; }
			if (f.kind === 'if' && (w === 'else' || w === 'elsif' || w === 'elseif' || w === 'end')) {
				if (w === 'end') { this.pop(); this.skipWord = 'if'; }
				else if (w === 'else') { f.atStart = true; }
				else { f.phase = 'cond'; f.atStart = false; }
				return;
			}
			if (f.kind === 'loop' && w === 'end') { this.pop(); this.skipWord = 'loop'; return; }
			if (f.kind === 'block' && w === 'end') { this.pop(); return; }
			if (f.kind === 'block' && w === 'exception') { f.phase = 'exc'; f.atStart = false; return; }
			if (f.kind === 'plcase' && (w === 'when' || w === 'else' || w === 'end')) {
				if (w === 'end') { this.pop(); this.skipWord = 'case'; }
				else if (w === 'when') { f.phase = 'when'; f.atStart = false; }
				else { f.phase = 'body'; f.atStart = true; }
				return;
			}
			if (f.kind === 'decl' && w === 'begin') {
				this.pop();
				f = this.top;
				f.atStart = false;
				this.startStatement(f, t, i);
				return;
			}
			f.atStart = false;
			this.startStatement(f, t, i);
			return;
		}

		if (t.text === '(' || t.text === '[') {
			const q = this.w(this.nextSig(i));
			this.push({ kind: 'paren', base: this.cur + ind, fresh: 'sep' });
			if (t.text === '(' && QUERY_STARTS.has(q ?? '')) {
				const s = this.push({ kind: 'stmt', head: 'select', open: this.cur + ind, base: this.cur + ind, item: this.cur + ind, atStart: true });
				s.rec!.first = this.nextSig(i);
			}
			return;
		}
		if (t.text === ',') {
			if (f.kind === 'stmt' || f.kind === 'paren') f.fresh = 'sep';
			return;
		}
		switch (f.kind) {
			case 'block':
				if (f.phase === 'exc') {
					if (w === 'then') this.push({ kind: 'handler', open: f.open, base: this.cur + ind, atStart: true });
					else if (w === 'end') this.pop();
					return;
				}
				break;
			case 'if':
				if (f.phase === 'cond' && w === 'then') { f.phase = 'body'; f.base = f.open + ind; f.atStart = true; return; }
				break;
			case 'loop':
				if (f.phase === 'head') {
					if (w === 'loop') { f.phase = 'body'; f.base = f.open + ind; f.atStart = true; return; }
					if (w === 'select' || w === 'with') { this.query(w); return; }
				}
				break;
			case 'plcase':
				if (f.phase === 'head' && w === 'when') { f.phase = 'when'; return; }
				if (f.phase === 'when' && w === 'then') { f.phase = 'body'; f.base = f.open + 2 * ind; f.atStart = true; return; }
				break;
			case 'case':
				if (w === 'when' || w === 'else') { f.item = this.cur; f.whenOwnLine = this.startsLine(i); return; }
				if (w === 'end') { this.pop(); this.top.fresh = undefined; return; }
				break;
			case 'stmt':
				if (f.atStart) {
					if (w === 'return' || w === 'query') return;
					f.atStart = false;
					if (f.deferBase && this.startsLine(i)) { f.base = this.cur; f.open = this.cur; f.item = this.cur; }
					f.head = w === 'perform' ? 'select' : w;
					if (w === 'with') f.ctes = true;
					else { f.fresh = 'clause'; f.clause = w; }
					return;
				}
				if (w && DDL_HEADS.has(f.head ?? '') && (w === 'select' || w === 'with' || w === 'values') && this.w(this.prevSig(i)) === 'as') {
					this.query(w);
					return;
				}
				if (this.isClause(f, i)) {
					if (f.ctes && (w === 'select' || w === 'insert' || w === 'update' || w === 'delete' || w === 'values')) {
						f.ctes = false;
						f.head = w;
					}
					f.fresh = 'clause';
					f.clause = w;
					f.clauseTok = i;
					f.between = false;
					f.rec?.clauses.push(i);
					f.item = this.cur;
					return;
				}
				if (w === 'between') f.between = true;
				else if ((w === 'and' || w === 'or') && (f.clause === 'where' || f.clause === 'having') && f.clauseTok !== undefined) {
					if (w === 'and' && f.between) f.between = false;
					else f.rec?.conds.push({ at: i, clause: f.clauseTok });
				}
				break;
		}
		if (w === 'case') { this.push({ kind: 'case' }); return; }
		if (f.kind === 'stmt' || f.kind === 'paren') {
			/* the words of a multi-word clause keyword (GROUP BY, LEFT JOIN) keep it fresh */
			const pw = this.w(this.prevSig(i));
			const multi = f.fresh === 'clause' && ((w === 'by' && (pw === 'group' || pw === 'order'))
				|| (w === 'join' || w === 'outer') || (w === 'all' && (pw === 'union' || pw === 'intersect' || pw === 'except'))
				|| (w === 'distinct' && pw === 'select') || (w === 'conflict' && pw === 'on'));
			if (!multi) f.fresh = undefined;
		}
	}
}

/* ---------------------------------------------------------------------------
 * pass: line breaks in queries
 *
 * A query already written over several lines (one of its clause keywords
 * starts a line), or on one line and itself longer than the width, gets a clause per
 * line: FROM, JOIN, WHERE, GROUP BY, ORDER BY, HAVING, WINDOW, UNION,
 * RETURNING and ON CONFLICT each start a line, and a SELECT after UNION
 * [ALL] joins its line.  A query on one line that fits is left alone.
 *
 * The conditions of a WHERE or HAVING joined by AND / OR are either all on
 * the keyword's line, if they are written that way and fit the width, or
 * one per line: nothing in between.
 */

const BREAK_CLAUSES = new Set(['from', 'where', 'group', 'order', 'having', 'window', 'union', 'intersect', 'except',
	'returning', 'on', 'join', 'left', 'right', 'full', 'inner', 'cross', 'natural', 'for']);
const JOIN_WORDS = new Set(['left', 'right', 'full', 'inner', 'cross', 'natural', 'outer']);
const QUERY_HEADS = new Set(['select', 'insert', 'update', 'delete', 'with', 'values']);

function breakPass(text: string, opt: FormatOptions): Edit[] {
	const ind = new Indenter(text, opt);
	ind.run();
	const toks = ind.tokens;
	const lines = new Lines(text);
	const edits: Edit[] = [];
	const lineOf = (k: number) => lines.of(toks[k].start);
	const startsLine = (k: number) => {
		const l = lineOf(k);
		return lines.starts[l] + lines.lead(l).length === toks[k].start;
	};
	const breakBefore = (k: number, rule: string) => {
		const p = toks[k - 1];
		if (p && !startsLine(k)) edits.push({ start: p.end, end: toks[k].start, text: '\n', rule });
	};
	for (const q of ind.queries) {
		if (!QUERY_HEADS.has(q.frame.head ?? '') || q.first < 0 || q.first >= toks.length) continue;
		const end = q.end >= q.first ? q.end : q.first;
		const breaks = q.clauses.filter(k => {
			const w = word(toks[k])!;
			if (!BREAK_CLAUSES.has(w)) return false;
			const pw = word(toks[significantAt(toks, k, -1)]);
			if (w === 'join' && JOIN_WORDS.has(pw ?? '')) return false;
			if (w === 'from' && pw === 'delete') return false;
			return true;
		});
		const l0 = lineOf(q.first);
		let rule: string;
		if (breaks.some(startsLine) || q.conds.some(c => startsLine(c.at))) rule = 'break-clause';
		else if (l0 === lines.of(toks[end].end) && breaks.length
			&& (startsLine(q.first) ? q.frame.base : 0) + toks[end].end - toks[q.first].start > opt.width) rule = 'break-long';
		else continue;
		for (const k of breaks) breakBefore(k, rule);
		/* UNION ALL SELECT */
		for (const k of q.clauses) {
			const w = word(toks[k]);
			if (w !== 'union' && w !== 'intersect' && w !== 'except') continue;
			let j = k + 1;
			if (word(toks[j]) === 'all' || word(toks[j]) === 'distinct') j++;
			if (word(toks[j]) === 'select' && lineOf(j) !== lines.of(toks[j - 1].end)) {
				edits.push({ start: toks[j - 1].end, end: toks[j].start, text: ' ', rule: 'union-select' });
			}
		}
		/* WHERE and HAVING conditions, one per line */
		const byClause = new Map<number, number[]>();
		for (const c of q.conds) {
			if (!byClause.has(c.clause)) byClause.set(c.clause, []);
			byClause.get(c.clause)!.push(c.at);
		}
		for (const [w, conds] of byClause) {
			/* the clause runs to the next clause keyword of the query, or its end */
			const next = q.clauses.find(k => k > w);
			let last = next !== undefined ? next - 1 : end;
			while (last > w && toks[last].kind === 'comment') last--;
			if (word(toks[last]) === undefined && toks[last].text === ';') last--;
			const span = text.slice(toks[w].start, toks[last].end);
			/* what follows on the line counts too, unless it's the next clause (which moves) */
			const rest = next !== undefined && lineOf(next) === lineOf(last) ? 0 : lines.end(lineOf(last)) - toks[last].end;
			if (!span.includes('\n') && q.frame.base + span.length + rest <= opt.width) continue;
			const n = toks[w + 1];
			if (n && n.kind !== 'comment' && lines.of(n.start) === lineOf(w)) edits.push({ start: toks[w].end, end: n.start, text: '\n', rule: 'break-conditions' });
			for (const c of conds) breakBefore(c, 'break-conditions');
		}
	}
	return edits;
}

/* ---------------------------------------------------------------------------
 * pass: long lines, by their function calls
 *
 * A line longer than the width (at the indentation it will get) breaks its
 * outermost function call that is whole on the line: after the `(` and
 * after each comma at its level, so the arguments go one per line, one
 * level in, with the `)` on the last.  An argument line still too long
 * breaks its own outermost call the same way.  A call already split, or
 * with no arguments, is left alone; so are queries in parentheses (the
 * query rules apply to those), and COALESCE, which is the developer's
 * choice.  A call with one argument breaks only if it is the outermost one
 * and the argument is more than one word.
 */

const NOT_CALLS = new Set(['exists', 'values', 'filter', 'over', 'key', 'if', 'elsif', 'while', 'return', 'raise',
	'perform', 'query', 'execute']);

/* calls whose line breaks are the developer's choice */
const LEFT_AS_WRITTEN = new Set(['coalesce']);

function wrapPass(text: string, opt: FormatOptions): Edit[] {
	const ind = new Indenter(text, opt);
	ind.run();
	const toks = ind.tokens;
	const lines = new Lines(text);
	const edits: Edit[] = [];
	const lineOf = (k: number) => lines.of(toks[k].start);

	/* matching parentheses */
	const match = new Map<number, number>();
	const open: number[] = [];
	toks.forEach((t, k) => {
		if (t.text === '(') open.push(k);
		else if (t.text === ')' && open.length) match.set(open.pop()!, k);
	});

	/* a call: a name right before `(`, whole between from and to, with its commas */
	const call = (p: number, outer: boolean): number[] | undefined => {
		const n = toks[p - 1];
		const c = match.get(p);
		if (!n || c === undefined || n.end !== toks[p].start) return undefined;
		if (n.kind !== 'word' && n.kind !== 'qident') return undefined;
		if (n.kind === 'word' && (RESERVED.has(n.name!) && n.name !== 'left' && n.name !== 'right' || NOT_CALLS.has(n.name!))) return undefined;
		if (QUERY_STARTS.has(word(toks[significantAt(toks, p, 1)]) ?? '')) return undefined;
		const commas: number[] = [];
		let depth = 0;
		for (let k = p + 1; k < c; k++) {
			const t = toks[k].text;
			if (t === '(' || t === '[') depth++;
			else if (t === ')' || t === ']') depth--;
			else if (t === ',' && depth === 0) commas.push(k);
		}
		/* one argument: only the outermost call, and only if the argument is more than a word */
		if (!commas.length && (!outer || c <= p + 2)) return undefined;
		return commas;
	};
	const breakAfter = (k: number) => {
		const n = toks[k + 1];
		if (!n || n.kind === 'comment' || lines.of(n.start) !== lineOf(k)) return;
		edits.push({ start: toks[k].end, end: n.start, text: '\n', rule: 'wrap-call' });
	};

	/*
	 * break the outermost call in tokens from..to (one line) if a line of
	 * col + the text from..to (plus tail characters after it) is too long
	 */
	const wrap = (from: number, to: number, col: number, tail: number, outer: boolean) => {
		if (col + toks[to].end - toks[from].start + tail <= opt.width) return;
		for (let p = from; p <= to; p++) {
			if (toks[p].text !== '(') continue;
			const c = match.get(p)!;
			if (c === undefined || c > to) continue;
			/* a query in parentheses has its own rules, and COALESCE is left as written: skip over them */
			if (QUERY_STARTS.has(word(toks[significantAt(toks, p, 1)]) ?? '') || LEFT_AS_WRITTEN.has(word(toks[p - 1]) ?? '')) { p = c; continue; }
			const commas = call(p, outer);
			if (!commas) continue;
			breakAfter(p);
			for (const k of commas) breakAfter(k);
			/* each argument on its own line, one level in */
			const inner = col + opt.indent;
			const starts = [p + 1, ...commas.map(k => k + 1)];
			starts.forEach((a, i) => {
				const final = i + 1 === starts.length;
				const stop = final ? c : commas[i];
				/* after an argument: its comma, or for the last the `)` and the rest of the line */
				const after = final ? toks[to].end - toks[c].start + tail : 1;
				if (a < stop) wrap(a, stop - 1, inner, after, false);
			});
			return;
		}
	};

	let k0 = 0;
	for (let l = 0; l < lines.count; l++) {
		const lead = lines.lead(l);
		const s = lines.starts[l] + lead.length;
		const e = lines.end(l);
		while (k0 < toks.length && toks[k0].start < s) k0++;
		if (s >= e) continue;
		const indent = ind.result.get(l)?.indent ?? lead.length;
		if (indent + e - s <= opt.width) continue;
		/* the code tokens wholly on this line */
		let from = -1, to = -1;
		for (let k = k0; k < toks.length; k++) {
			if (toks[k].end > e) break;
			if (toks[k].role || toks[k].kind === 'comment') continue;
			if (from < 0) from = k;
			to = k;
		}
		if (from < 0) continue;
		const rest = e - toks[to].end;
		wrap(from, to, indent + (toks[from].start - s), rest, true);
	}
	return edits;
}

function indentPass(text: string, opt: FormatOptions): Edit[] {
	const ind = new Indenter(text, opt);
	ind.run();
	const lines = new Lines(text);
	const edits: Edit[] = [];
	for (let l = 0; l < lines.count; l++) {
		const lead = lines.lead(l);
		const s = lines.starts[l];
		const blank = s + lead.length >= lines.end(l);
		if (blank) continue;
		const r = ind.result.get(l);
		if (r) {
			const want = ' '.repeat(Math.max(0, r.indent));
			if (want !== lead) edits.push({ start: s, end: s + lead.length, text: want, rule: r.rule });
			continue;
		}
		const d = ind.shifts.get(l);
		if (d) {
			const want = ' '.repeat(Math.max(0, lead.replace(/\t/g, ' ').length + d));
			if (want !== lead) edits.push({ start: s, end: s + lead.length, text: want, rule: 'comment' });
		}
	}
	return edits;
}

/* ---------------------------------------------------------------------------
 * pass: trailing whitespace
 */

function trailingPass(text: string): Edit[] {
	const toks = formatTokens(text);
	const lines = new Lines(text);
	/* line ends inside a string or a quoted body are part of its value */
	const keep = new Set<number>();
	for (const t of toks) {
		if (t.kind === 'string' || t.kind === 'qident' || (t.kind === 'dollar' && !t.role)) {
			const a = lines.of(t.start), b = lines.of(t.end);
			for (let l = a; l < b; l++) keep.add(l);
		}
	}
	const edits: Edit[] = [];
	for (let l = 0; l < lines.count; l++) {
		if (keep.has(l)) continue;
		const e = lines.end(l);
		let s = e;
		while (s > lines.starts[l] && (text[s - 1] === ' ' || text[s - 1] === '\t')) s--;
		if (s < e) edits.push({ start: s, end: e, text: '', rule: 'trailing-space' });
	}
	return edits;
}

/* ---------------------------------------------------------------------------
 * the check
 */

/** where two texts differ in more than whitespace and the case of unquoted words; undefined if they don't */
export function equivalent(a: string, b: string): string | undefined {
	const x = formatTokens(a);
	const y = formatTokens(b);
	const norm = (t: FTok) => {
		if (t.kind === 'word') return 'w:' + t.name;
		if (t.kind === 'comment') return 'c:' + t.text.replace(/\s+/g, ' ').trim();
		return t.kind + ':' + (t.role ?? '') + ':' + t.text;
	};
	const n = Math.max(x.length, y.length);
	for (let i = 0; i < n; i++) {
		if (!x[i] || !y[i] || norm(x[i]) !== norm(y[i])) {
			const line = x[i] ? a.slice(0, x[i].start).split('\n').length : a.split('\n').length;
			return `line ${line}: ${x[i] ? JSON.stringify(x[i].text) : 'end of text'} became ${y[i] ? JSON.stringify(y[i].text) : 'end of text'}`;
		}
	}
	return undefined;
}

export interface Hunk {
	/** lines [start, end) of the old text ... */
	start: number;
	end: number;
	/** ... become these */
	lines: string[];
}

/** the line hunks that turn a into b (Myers' diff over lines) */
export function lineHunks(a: string, b: string): Hunk[] {
	const A = a.split('\n');
	const B = b.split('\n');
	/* common head and tail first: formatting changes are local */
	let h = 0;
	while (h < A.length && h < B.length && A[h] === B[h]) h++;
	let t = 0;
	while (t < A.length - h && t < B.length - h && A[A.length - 1 - t] === B[B.length - 1 - t]) t++;
	const X = A.slice(h, A.length - t);
	const Y = B.slice(h, B.length - t);
	const n = X.length, m = Y.length, max = n + m;
	const v = new Int32Array(2 * max + 2);
	const trace: Int32Array[] = [];
	let found = max === 0;
	for (let d = 0; d <= max && !found; d++) {
		trace.push(v.slice());
		for (let k = -d; k <= d; k += 2) {
			let x = (k === -d || (k !== d && v[max + k - 1] < v[max + k + 1])) ? v[max + k + 1] : v[max + k - 1] + 1;
			let y = x - k;
			while (x < n && y < m && X[x] === Y[y]) { x++; y++; }
			v[max + k] = x;
			if (x >= n && y >= m) { found = true; break; }
		}
	}
	/* walk back: which lines of X and Y are kept */
	const keepX = new Uint8Array(n), keepY = new Uint8Array(m);
	let x = n, y = m;
	for (let d = trace.length - 1; d >= 0 && (x > 0 || y > 0); d--) {
		const vv = trace[d];
		const k = x - y;
		const prevK = (k === -d || (k !== d && vv[max + k - 1] < vv[max + k + 1])) ? k + 1 : k - 1;
		const px = vv[max + prevK];
		const py = px - prevK;
		while (x > px && y > py) { x--; y--; keepX[x] = 1; keepY[y] = 1; }
		if (d > 0) { x = px; y = py; }
	}
	const out: Hunk[] = [];
	let i = 0, j = 0;
	while (i < n || j < m) {
		if (i < n && j < m && keepX[i] && keepY[j]) { i++; j++; continue; }
		const s = i, sj = j;
		while (i < n && !keepX[i]) i++;
		while (j < m && !keepY[j]) j++;
		out.push({ start: h + s, end: h + i, lines: Y.slice(sj, j) });
	}
	return out;
}

/** the lines that differ between a text and its formatted version (same number of lines), without line ends */
export function changedLines(before: string, after: string): { line: number; before: string; after: string }[] {
	const a = before.split('\n');
	const b = after.split('\n');
	const out = [];
	for (let i = 0; i < a.length; i++) {
		const x = a[i].replace(/\r$/, '');
		const y = (b[i] ?? '').replace(/\r$/, '');
		if (x !== y) out.push({ line: i, before: x, after: y });
	}
	return out;
}

export function format(text: string, opt: FormatOptions = DEFAULT_OPTIONS, settle = true): FormatResult {
	const passes: Pass[] = [];
	let cur = text;
	const run = (name: string, f: (s: string) => Edit[]) => {
		const edits = f(cur);
		passes.push({ name, input: cur, edits });
		cur = applyEdits(cur, edits);
	};
	try {
		run('and-or', andOrPass);
		run('case', casePass);
		run('spacing', spacingPass);
		run('break', s => breakPass(s, opt));
		run('wrap', s => wrapPass(s, opt));
		run('indent', s => indentPass(s, opt));
		run('trailing', trailingPass);
	} catch (e) {
		return { text, passes: [], error: `formatter failed: ${(e as Error).message}` };
	}
	/*
	 * a line break can change what fits (a wrapped call inside a WHERE), so
	 * format the result again until it settles: formatting is idempotent
	 */
	for (let i = 0; settle && i < 3; i++) {
		const again = format(cur, opt, false);
		if (again.error || again.text === cur) break;
		cur = again.text;
	}
	const diff = equivalent(text, cur);
	if (diff) return { text, passes, error: `refused, the result would change the code: ${diff}` };
	return { text: cur, passes };
}
