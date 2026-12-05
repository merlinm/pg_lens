/* Built-in functions, standing in for pg_catalog.
 *
 * A placeholder: the real version is a snapshot generated once per
 * PostgreSQL major version from pg_proc (and pg_type, pg_operator, pg_cast),
 * shipped as data, e.g.
 *
 *   SELECT p.proname, pg_get_function_arguments(p.oid),
 *          pg_get_function_result(p.oid), p.proretset
 *   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 *   WHERE n.nspname = 'pg_catalog';
 *
 * Only a few set-returning functions are listed here, to show that a
 * function in FROM gets its columns.
 */

import { Arg, FunctionDef } from './model';

const LOC = { uri: 'builtin:pg_catalog', start: 0, end: 0 };

function fn(name: string, args: string[], out: [string, string][], returns: string, setof: boolean): FunctionDef {
	const a: Arg[] = args.map(t => ({ type: t, mode: 'in', hasDefault: false }));
	for (const [n, t] of out) a.push({ name: n, type: t, mode: 'out', hasDefault: false });
	return { schema: 'pg_catalog', name, kind: 'function', args: a, returns, setof, language: 'internal', loc: LOC };
}

export const BUILTIN_FUNCTIONS: FunctionDef[] = [
	fn('jsonb_each', ['jsonb'], [['key', 'text'], ['value', 'jsonb']], 'setof record', true),
	fn('jsonb_each_text', ['jsonb'], [['key', 'text'], ['value', 'text']], 'setof record', true),
	fn('json_each', ['json'], [['key', 'text'], ['value', 'json']], 'setof record', true),
	fn('jsonb_array_elements', ['jsonb'], [['value', 'jsonb']], 'setof jsonb', true),
	fn('jsonb_array_elements_text', ['jsonb'], [['value', 'text']], 'setof text', true),
	fn('unnest', ['anyarray'], [], 'setof anyelement', true),
	fn('generate_series', ['bigint', 'bigint'], [], 'setof bigint', true),
	fn('regexp_matches', ['text', 'text'], [], 'setof text[]', true),
	fn('now', [], [], 'timestamptz', false),
	fn('coalesce', ['anyelement'], [], 'anyelement', false),
	fn('format', ['text', 'variadic any'], [], 'text', false),
	fn('jsonb_build_object', ['variadic any'], [], 'jsonb', false),
	fn('array_agg', ['anyelement'], [], 'anyarray', false),
	fn('string_agg', ['text', 'text'], [], 'text', false),
	fn('count', ['any'], [], 'bigint', false),
];
