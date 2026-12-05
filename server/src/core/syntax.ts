/* Syntax errors from PostgreSQL's own parser (libpg_query).
 *
 * The real parser stops at the first error, so it's only ever given one
 * piece at a time: a statement from the splitter, or an SQL fragment the
 * PL/pgSQL reader cut out of a body.  One typo then costs one statement, not
 * the rest of the file.  It's exact where tree-sitter guesses: on a
 * production codebase it flagged no correct SQL in function bodies, where
 * tree-sitter flagged 16%.
 *
 * Completion and scope stay on tree-sitter, which tolerates unfinished code.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const pgQuery = require('libpg-query');

export interface SyntaxError {
	/** offset into the text checked */
	offset: number;
	message: string;
}

interface PgQueryError {
	message: string;
	cursorPosition?: number;
	context?: string | null;
}

/** an SQL statement (or several); undefined if it parses */
export function checkSql(text: string): SyntaxError | undefined {
	try {
		pgQuery.parseQuerySync(text);
		return undefined;
	} catch (e) {
		const err = e as PgQueryError;
		const pos = err.cursorPosition && err.cursorPosition > 0 ? err.cursorPosition - 1 : 0;
		return { offset: Math.min(pos, Math.max(0, text.length - 1)), message: err.message };
	}
}

/**
 * A whole CREATE FUNCTION or DO statement, through the PL/pgSQL compiler's
 * grammar.  Only syntax errors are reported: without a database it also
 * rejects record fields it can't see ("x.y is not a known variable").
 * The parser gives no offset, only "near line N" of the body, so the
 * offending token is looked for there.
 */
export function checkPlpgsql(text: string, bodyStart: number): SyntaxError | undefined {
	try {
		pgQuery.parsePlPgSQLSync(text);
		return undefined;
	} catch (e) {
		const err = e as PgQueryError;
		if (!/^syntax error/.test(err.message)) return undefined;
		const token = /at or near "([^"]*)"/.exec(err.message)?.[1];
		const line = Number(/near line (\d+)/.exec(err.context ?? '')?.[1] ?? '1');
		/* offset of the body line the error is near */
		let at = bodyStart;
		for (let l = 1; l < line && at >= 0; l++) at = text.indexOf('\n', at) + 1;
		if (at <= 0) at = bodyStart;
		if (token) {
			const re = new RegExp(`(^|[^A-Za-z0-9_])(${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?![A-Za-z0-9_])`, 'i');
			const near = re.exec(text.slice(at));
			if (near) return { offset: at + near.index + near[1].length, message: err.message };
			const anywhere = re.exec(text.slice(bodyStart));
			if (anywhere) return { offset: bodyStart + anywhere.index + anywhere[1].length, message: err.message };
		}
		return { offset: at, message: err.message };
	}
}
