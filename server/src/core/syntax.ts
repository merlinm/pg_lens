/* Syntax errors from PostgreSQL's own parser (libpg_query).
 *
 * The real parser stops at the first error, so it's only ever given one
 * piece at a time: a statement from the splitter, or an SQL fragment the
 * PL/pgSQL reader cut out of a body.  One typo then costs one statement, not
 * the rest of the file.  It's exact where tree-sitter guesses: on a
 * production codebase it flagged no correct SQL in function bodies, where
 * tree-sitter flagged some.
 *
 * Completion and scope stay on tree-sitter, which tolerates unfinished code.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const pgQuery = require('libpg-query');

/*
 * The parser is WebAssembly, loaded once; the sync calls below need it
 * loaded first.  Until then nothing is reported, rather than every
 * statement failing: the server waits for this before it answers.
 */
let ready = false;
export const syntaxReady: Promise<void> = pgQuery.loadModule().then(() => { ready = true; });

export interface SyntaxError {
	/** offset into the text checked */
	offset: number;
	message: string;
}

interface PgQueryError {
	message: string;
	/** cursorPosition is 0-based */
	sqlDetails?: { cursorPosition?: number };
}

/** an SQL statement (or several); undefined if it parses */
export function checkSql(text: string): SyntaxError | undefined {
	if (!ready) return undefined;
	try {
		pgQuery.parseSync(text);
		return undefined;
	} catch (e) {
		const err = e as PgQueryError;
		const pos = err.sqlDetails?.cursorPosition ?? 0;
		return { offset: Math.min(pos, Math.max(0, text.length - 1)), message: err.message };
	}
}

/**
 * A whole CREATE FUNCTION or DO statement, through the PL/pgSQL compiler's
 * grammar.  Only syntax errors are reported: without a database it also
 * rejects record fields it can't see ("x.y is not a known variable").
 * The parser gives no offset or line, only the token it stopped at, so
 * the error goes on that token's first appearance in the body.
 */
export function checkPlpgsql(text: string, bodyStart: number): SyntaxError | undefined {
	if (!ready) return undefined;
	try {
		pgQuery.parsePlPgSQLSync(text);
		return undefined;
	} catch (e) {
		const err = e as PgQueryError;
		if (!/^syntax error/.test(err.message)) return undefined;
		const token = /at or near "([^"]*)"/.exec(err.message)?.[1];
		if (token) {
			const re = new RegExp(`(^|[^A-Za-z0-9_])(${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?![A-Za-z0-9_])`, 'i');
			const found = re.exec(text.slice(bodyStart));
			if (found) return { offset: bodyStart + found.index + found[1].length, message: err.message };
		}
		return { offset: bodyStart, message: err.message };
	}
}
