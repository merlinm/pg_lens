/* The shape of one document: its outline (document symbols) and the
 * regions an editor can fold.  Both come from the document alone: the file
 * index for what it defines, and the lexer for its blocks.
 */

import { indexFile } from './indexer';
import { identName, lex, Token } from './lexer';
import { Column, FunctionDef, qualified, Relation } from './model';
import { split, statementAt } from './splitter';

export type OutlineKind = 'table' | 'view' | 'type' | 'enum' | 'function' | 'procedure' | 'aggregate' | 'column';

export interface OutlineSymbol {
	name: string;
	detail?: string;
	kind: OutlineKind;
	/** the whole definition */
	start: number;
	end: number;
	/** the name */
	nameStart: number;
	nameEnd: number;
	children: OutlineSymbol[];
}

/**
 * What a document defines, in order: tables, views and types with their
 * columns, and functions and procedures, with the tables a function creates
 * (temp tables) under it.
 */
export function documentSymbols(uri: string, text: string): OutlineSymbol[] {
	const { statements } = split(text);
	const index = indexFile(uri, text);
	/* the statement holding a name; inside a function body, the statement in the body */
	const extent = (at: number, end: number) => {
		let list = statements;
		let base = 0;
		for (;;) {
			const st = statementAt(list, at - base);
			if (!st || st.start > at - base || at - base >= st.end) return { start: at, end };
			const body = st.tokens.find(t => t.kind === 'dollar' && t.bodyStart !== undefined && t.bodyStart <= at - base && at - base < t.bodyEnd!);
			if (!body) return { start: st.start + base, end: st.end + base };
			const inner = base + body.bodyStart!;
			list = split(text.slice(inner, base + body.bodyEnd!), false).statements;
			base = inner;
		}
	};
	const named = (loc: { start: number; end: number } | undefined, name: string) =>
		!!loc && text.slice(loc.start, loc.end).replace(/"/g, '').toLowerCase() === name.toLowerCase();

	const column = (c: Column): OutlineSymbol => ({
		name: c.name, detail: c.type, kind: 'column',
		start: c.loc!.start, end: c.loc!.end, nameStart: c.loc!.start, nameEnd: c.loc!.end, children: [],
	});
	const relation = (r: Relation): OutlineSymbol => {
		const { start, end } = extent(r.loc!.start, r.loc!.end);
		const kind: OutlineKind = r.kind === 'view' ? 'view' : r.kind === 'type' ? (r.typeKind === 'enum' ? 'enum' : 'type') : 'table';
		return {
			name: qualified(r.schema, r.name), detail: r.typeKind ?? (r.kind === 'view' ? 'view' : undefined), kind,
			start, end, nameStart: r.loc!.start, nameEnd: r.loc!.end,
			children: r.columns.filter(c => c.loc?.uri === uri).map(column),
		};
	};
	const routine = (f: FunctionDef): OutlineSymbol => {
		const { start, end } = extent(f.loc.start, f.loc.end);
		const args = f.args.filter(a => a.mode !== 'out' && a.mode !== 'table').map(a => a.type).join(', ');
		return {
			name: qualified(f.schema, f.name),
			detail: `(${args})${f.returns ? ' → ' + (f.setof ? 'SETOF ' : '') + f.returns : ''}`,
			kind: f.kind, start, end, nameStart: f.loc.start, nameEnd: f.loc.end, children: [],
		};
	};

	const top: OutlineSymbol[] = [];
	/* a sequence made for a serial column is named after it but located at the column: not a definition here */
	for (const r of index.relations) if (named(r.loc, r.name)) top.push(relation(r));
	for (const f of index.functions) if (named(f.loc, f.name)) top.push(routine(f));
	top.sort((a, b) => a.start - b.start);

	/* a symbol inside a routine's definition (a temp table it creates) goes under it */
	const out: OutlineSymbol[] = [];
	for (const s of top) {
		const owner = out.find(o => (o.kind === 'function' || o.kind === 'procedure') && o.start <= s.start && s.end <= o.end && o !== s);
		if (owner && s.kind !== 'function' && s.kind !== 'procedure') owner.children.push(s);
		else out.push(s);
	}
	return out;
}

export interface Fold {
	start: number;
	end: number;
	kind?: 'comment';
}

/**
 * Regions to fold, as offsets: statements over several lines, parentheses
 * over several lines (column lists, subqueries, argument lists), PL/pgSQL
 * blocks (BEGIN, IF, LOOP, CASE, each to its END) inside function bodies
 * and DO blocks, and comments over several lines.
 */
export function foldingRanges(text: string): Fold[] {
	const { statements, tokens } = split(text);
	const folds: Fold[] = [];
	const newlineBetween = (a: number, b: number) => text.indexOf('\n', a) !== -1 && text.indexOf('\n', a) < b;

	for (const st of statements) {
		const first = st.tokens[0];
		const last = st.tokens[st.tokens.length - 1];
		if (first && last && newlineBetween(first.start, last.start)) folds.push({ start: first.start, end: last.end });
	}

	/* comments: a block comment over several lines, or a run of line comments */
	let run: Token[] = [];
	const endRun = () => {
		if (run.length > 1) folds.push({ start: run[0].start, end: run[run.length - 1].end, kind: 'comment' });
		run = [];
	};
	for (const t of tokens) {
		if (t.kind !== 'comment') { endRun(); continue; }
		if (t.text.startsWith('/*')) {
			endRun();
			if (t.text.includes('\n')) folds.push({ start: t.start, end: t.end, kind: 'comment' });
			continue;
		}
		const prev = run[run.length - 1];
		/* a line comment continues the run when only a newline and indentation separate them */
		if (prev && /^[ \t]*\r?\n[ \t]*$/.test(text.slice(prev.end, t.start))) run.push(t);
		else { endRun(); run = [t]; }
	}
	endRun();

	blocks(text, tokens, folds, newlineBetween);
	return folds;
}

/** parentheses and PL/pgSQL blocks in a run of tokens, and inside its dollar-quoted bodies */
function blocks(text: string, tokens: Token[], folds: Fold[], newlineBetween: (a: number, b: number) => boolean): void {
	const parens: Token[] = [];
	const opened: Token[] = [];
	const significant = tokens.filter(t => t.kind !== 'comment' && t.kind !== 'meta');
	for (let i = 0; i < significant.length; i++) {
		const t = significant[i];
		if (t.kind === 'dollar' && t.bodyStart !== undefined) {
			blocks(text, lex(text.slice(t.bodyStart, t.bodyEnd), t.bodyStart, false), folds, newlineBetween);
			continue;
		}
		if (t.text === '(') { parens.push(t); continue; }
		if (t.text === ')') {
			const open = parens.pop();
			if (open && newlineBetween(open.start, t.start)) folds.push({ start: open.start, end: t.end });
			continue;
		}
		const w = identName(t);
		if (t.kind !== 'word' || !w) continue;
		const prev = identName(significant[i - 1]);
		const next = identName(significant[i + 1]);
		if (w === 'end') {
			/* END, END IF, END LOOP, END CASE close the innermost block */
			const open = opened.pop();
			if (open && newlineBetween(open.start, t.start)) folds.push({ start: open.start, end: t.end });
			if (next === 'if' || next === 'loop' || next === 'case') i++;
			continue;
		}
		/* BEGIN; and BEGIN TRANSACTION start a transaction, not a block */
		if (w === 'begin' && (significant[i + 1]?.text === ';' || next === 'transaction' || next === 'work' || next === 'isolation')) continue;
		if (w === 'begin' || w === 'case' || w === 'loop') opened.push(t);
		/* IF opens a block; IF [NOT] EXISTS name in DDL doesn't (IF [NOT] EXISTS (subquery) does) */
		else if (w === 'if' && prev !== 'end') {
			const e = next === 'exists' ? i + 2 : next === 'not' && identName(significant[i + 2]) === 'exists' ? i + 3 : -1;
			if (e === -1 || significant[e]?.text === '(') opened.push(t);
		}
	}
}

