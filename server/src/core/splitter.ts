/* psql-aware statement splitting and masking.
 *
 * Statements end at ';' or at a psql backslash command (\g, \gset, ... send
 * the buffer; other commands sit between statements).  Masking replaces psql
 * syntax with same-length SQL a parser understands, so offsets never move:
 *   :var    -> _var          (an identifier)
 *   :'var'  -> 'var'         (a string)
 *   :"var"  -> "var"         (a quoted identifier)
 *   \cmd    -> spaces
 */

import { lex, Token } from './lexer';

export interface Statement {
	start: number;
	end: number;          // exclusive; includes the ';' when present
	tokens: Token[];      // significant tokens (no comments, no meta)
}

export interface SplitResult {
	/** the document with psql syntax masked, same length as the input */
	masked: string;
	statements: Statement[];
	tokens: Token[];
}

export function maskToken(t: Token): string {
	if (t.kind === 'meta') return t.text.replace(/[^\n]/g, ' ');
	if (t.kind === 'psqlvar') {
		const body = t.text.slice(1);
		if (body.startsWith('\'') || body.startsWith('"')) return body + ' ';
		return '_' + body;
	}
	return t.text;
}

export function split(text: string, psql = true): SplitResult {
	const tokens = lex(text, 0, psql);
	const chars = text.split('');
	for (const t of tokens) {
		if (t.kind === 'meta' || t.kind === 'psqlvar') {
			const m = maskToken(t);
			for (let k = 0; k < m.length; k++) chars[t.start + k] = m[k];
		}
	}
	const masked = chars.join('');

	const statements: Statement[] = [];
	let cur: Token[] = [];
	const flush = (end: number) => {
		if (cur.length > 0) statements.push({ start: cur[0].start, end, tokens: cur });
		cur = [];
	};
	for (const t of tokens) {
		if (t.kind === 'comment') continue;
		if (t.kind === 'meta') { flush(cur.length ? cur[cur.length - 1].end : t.start); continue; }
		if (t.kind === 'punct' && t.text === ';') { flush(t.end); continue; }
		cur.push(t);
	}
	flush(cur.length ? cur[cur.length - 1].end : text.length);
	return { masked, statements, tokens };
}

/** the statement containing offset, treating a statement's trailing gap as part of it */
export function statementAt(statements: Statement[], offset: number): Statement | undefined {
	let best: Statement | undefined;
	for (const s of statements) {
		if (s.start <= offset) best = s;
		else break;
	}
	if (!best) return undefined;
	/* past a terminating ';' the cursor is in the next (empty) statement */
	const last = best.tokens[best.tokens.length - 1];
	if (offset >= best.end && best.end > last.end) return undefined;
	return best;
}
