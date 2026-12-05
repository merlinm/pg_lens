/* A tolerant PostgreSQL + psql lexer.
 *
 * Never throws: unterminated strings, quotes and comments run to the end of
 * the input.  Offsets are JS string indexes into the original text, so every
 * later stage can map results straight back to the document.
 */

export type TokenKind =
	| 'word'      // unquoted identifier or keyword
	| 'qident'    // "quoted identifier"
	| 'string'    // 'literal', E'..', B'..', X'..', U&'..'
	| 'dollar'    // $tag$ ... $tag$ (whole body)
	| 'number'
	| 'param'     // $1
	| 'psqlvar'   // :var, :'var', :"var"
	| 'meta'      // a psql backslash command, to the end of its line
	| 'op'        // operators, including :: and :=
	| 'punct'     // ( ) , ; [ ] .
	| 'comment';

export interface Token {
	kind: TokenKind;
	text: string;
	start: number;
	end: number;
	/** lowercased name for word / qident (quotes removed) */
	name?: string;
	/** dollar quotes: offset where the body starts and ends (exclusive) */
	bodyStart?: number;
	bodyEnd?: number;
}

const OP_CHARS = '+-*/<>=~!@#%^&|`?';

function isIdentStart(c: string): boolean {
	return /[A-Za-z_\u0080-￿]/.test(c);
}

function isIdentChar(c: string): boolean {
	return /[A-Za-z0-9_$\u0080-￿]/.test(c);
}

/**
 * Tokenize text.  `psql` enables backslash commands and :variables; leave it
 * off for function bodies, where a colon is just an operator.
 */
export function lex(text: string, base = 0, psql = true): Token[] {
	const out: Token[] = [];
	const n = text.length;
	let i = 0;
	/* a backslash command is only recognised where a statement could start */
	let lineStart = true;

	const push = (kind: TokenKind, s: number, e: number, extra: Partial<Token> = {}) => {
		out.push({ kind, text: text.slice(s, e), start: base + s, end: base + e, ...extra });
	};

	while (i < n) {
		const c = text[i];

		if (c === '\n') { lineStart = true; i++; continue; }
		if (c === ' ' || c === '\t' || c === '\r' || c === '\f') { i++; continue; }

		/* psql meta command: \foo ... to end of line */
		if (psql && c === '\\') {
			let e = text.indexOf('\n', i);
			if (e < 0) e = n;
			push('meta', i, e);
			i = e;
			continue;
		}
		lineStart = false;

		/* -- comment */
		if (c === '-' && text[i + 1] === '-') {
			let e = text.indexOf('\n', i);
			if (e < 0) e = n;
			push('comment', i, e);
			i = e;
			continue;
		}

		/* nested block comment */
		if (c === '/' && text[i + 1] === '*') {
			let depth = 1;
			let j = i + 2;
			while (j < n && depth > 0) {
				if (text[j] === '/' && text[j + 1] === '*') { depth++; j += 2; }
				else if (text[j] === '*' && text[j + 1] === '/') { depth--; j += 2; }
				else j++;
			}
			push('comment', i, j);
			i = j;
			continue;
		}

		/* string literals, with optional prefix */
		const prefix = /^(?:[EeBbXxNn]|[Uu]&)'/.exec(text.slice(i, i + 3));
		if (c === '\'' || prefix) {
			const escapes = prefix !== null && /^[Ee]/.test(prefix[0]);
			let j = i + (prefix ? prefix[0].length : 1);
			while (j < n) {
				if (escapes && text[j] === '\\') { j += 2; continue; }
				if (text[j] === '\'') {
					if (text[j + 1] === '\'') { j += 2; continue; }
					j++;
					break;
				}
				j++;
			}
			push('string', i, Math.min(j, n));
			i = Math.min(j, n);
			continue;
		}

		/* quoted identifier */
		if (c === '"' || (/[Uu]/.test(c) && text[i + 1] === '&' && text[i + 2] === '"')) {
			let j = i + (c === '"' ? 1 : 3);
			while (j < n) {
				if (text[j] === '"') {
					if (text[j + 1] === '"') { j += 2; continue; }
					j++;
					break;
				}
				j++;
			}
			const raw = text.slice(i, j);
			const inner = raw.replace(/^(?:[Uu]&)?"/, '').replace(/"$/, '').replace(/""/g, '"');
			push('qident', i, j, { name: inner });
			i = j;
			continue;
		}

		/* dollar quote or positional parameter */
		if (c === '$') {
			const tag = /^\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/.exec(text.slice(i, i + 64));
			if (tag) {
				const open = tag[0];
				const bodyStart = i + open.length;
				let close = text.indexOf(open, bodyStart);
				const bodyEnd = close < 0 ? n : close;
				const e = close < 0 ? n : close + open.length;
				push('dollar', i, e, { bodyStart: base + bodyStart, bodyEnd: base + bodyEnd });
				i = e;
				continue;
			}
			const p = /^\$\d+/.exec(text.slice(i, i + 12));
			if (p) {
				push('param', i, i + p[0].length);
				i += p[0].length;
				continue;
			}
		}

		/* psql variables */
		if (psql && c === ':' && text[i + 1] !== ':' && text[i + 1] !== '=') {
			const v = /^:(?:'[^']*'|"[^"]*"|[A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(i, i + 128));
			if (v && (i === 0 || text[i - 1] !== ':')) {
				push('psqlvar', i, i + v[0].length);
				i += v[0].length;
				continue;
			}
		}

		/* numbers */
		if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
			const m = /^(?:0[xX][0-9A-Fa-f_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*)?\.?\d[\d_]*(?:[eE][+-]?\d+)?\.?)/.exec(text.slice(i));
			const len = m && m[0].length > 0 ? m[0].length : 1;
			push('number', i, i + len);
			i += len;
			continue;
		}

		/* words */
		if (isIdentStart(c)) {
			let j = i + 1;
			while (j < n && isIdentChar(text[j])) j++;
			const w = text.slice(i, j);
			push('word', i, j, { name: w.toLowerCase() });
			i = j;
			continue;
		}

		/* :: and := before generic operators */
		if (c === ':' && (text[i + 1] === ':' || text[i + 1] === '=')) {
			push('op', i, i + 2);
			i += 2;
			continue;
		}

		if ('(),;[].'.includes(c)) {
			push('punct', i, i + 1);
			i++;
			continue;
		}

		if (OP_CHARS.includes(c) || c === ':') {
			let j = i + 1;
			while (j < n && OP_CHARS.includes(text[j])) {
				/* don't swallow the start of a comment */
				if ((text[j] === '-' && text[j + 1] === '-') || (text[j] === '/' && text[j + 1] === '*')) break;
				j++;
			}
			push('op', i, j);
			i = j;
			continue;
		}

		/* anything else: a one-character operator, so nothing is lost */
		push('op', i, i + 1);
		i++;
	}
	void lineStart;
	return out;
}

/** tokens other than comments */
export function significant(tokens: Token[]): Token[] {
	return tokens.filter(t => t.kind !== 'comment');
}

/** the name a word or quoted identifier refers to */
export function identName(t: Token | undefined): string | undefined {
	if (!t) return undefined;
	if (t.kind === 'word' || t.kind === 'qident') return t.name;
	return undefined;
}
