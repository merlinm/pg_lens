/* Tests for the offline core: no database, no editor.
 *
 *   npx tsc -p server && node server/out/test/core.test.js
 *
 * In each case '|' marks the cursor.
 */

import { Catalog } from '../core/catalog';
import { DocumentModel } from '../core/document';
import { Features } from '../core/features';
import { syntaxReady } from '../core/syntax';

const SCHEMA = `
CREATE TABLE app.account (
  account_id BIGINT PRIMARY KEY,
  name TEXT NOT NULL,
  created TIMESTAMPTZ DEFAULT now(),
  CONSTRAINT account_name UNIQUE (name)
);

CREATE TABLE app.payment (
  payment_id BIGSERIAL PRIMARY KEY,
  account_id BIGINT REFERENCES app.account,
  amount NUMERIC(12,2)
);

ALTER TABLE app.payment ADD COLUMN IF NOT EXISTS memo TEXT;

CREATE TYPE app.totals_t AS (account_id BIGINT, total NUMERIC);

CREATE VIEW app.v_balance AS
  SELECT a.account_id, a.name, sum(p.amount) AS balance
  FROM app.account a JOIN app.payment p ON p.account_id = a.account_id
  GROUP BY 1, 2;

CREATE OR REPLACE FUNCTION app.payments_for(
  _account_id BIGINT,
  payment_id OUT BIGINT,
  amount OUT NUMERIC) RETURNS SETOF RECORD AS
$$
  SELECT payment_id, amount FROM app.payment WHERE account_id = _account_id;
$$ LANGUAGE SQL;

CREATE OR REPLACE FUNCTION app.charge(
  _account_id BIGINT,
  _amount NUMERIC,
  _memo TEXT DEFAULT NULL) RETURNS BIGINT AS
$$ SELECT 1::BIGINT $$ LANGUAGE SQL;

CREATE OR REPLACE FUNCTION app.charge(_account_id BIGINT) RETURNS BIGINT AS
$$ SELECT 1::BIGINT $$ LANGUAGE SQL;

CREATE OR REPLACE PROCEDURE app.settle(_account_id BIGINT, _settled OUT BOOL) AS
$$ BEGIN _settled := true; END; $$ LANGUAGE plpgsql;
`;

interface Case {
	name: string;
	text: string;
	expect?: string[];       // labels that must be offered
	reject?: string[];       // labels that must not be
	exactly?: string[];      // the full set of labels
}

const CASES: Case[] = [
	{
		name: 'CTE alias: columns of the CTE',
		text: `WITH foo AS (SELECT account_id, name AS label FROM app.account) SELECT f.| FROM foo f`,
		exactly: ['account_id', 'label'],
	},
	{
		name: 'CTE alias with a partial word typed',
		text: `WITH foo AS (SELECT account_id, name AS label FROM app.account) SELECT f.la| FROM foo f`,
		exactly: ['account_id', 'label'],
	},
	{
		name: 'CTE with a column list',
		text: `WITH c(x, y) AS (SELECT 1, 2) SELECT c.| FROM c`,
		exactly: ['x', 'y'],
	},
	{
		name: 'table alias',
		text: `SELECT * FROM app.payment p WHERE p.|`,
		exactly: ['payment_id', 'account_id', 'amount', 'memo'],
	},
	{
		name: 'DELETE alias',
		text: `DELETE FROM app.payment p WHERE p.|`,
		exactly: ['payment_id', 'account_id', 'amount', 'memo'],
	},
	{
		name: 'DELETE ... USING: both aliases',
		text: `DELETE FROM app.payment p USING app.account a WHERE p.account_id = a.|`,
		exactly: ['account_id', 'name', 'created'],
	},
	{
		name: 'a column definition list names the columns',
		text: `SELECT d.| FROM app.account t CROSS JOIN LATERAL jsonb_to_record(t.name::jsonb) AS d(a int, b text)`,
		exactly: ['a', 'b'],
	},
	{
		name: 'ALTER TABLE ADD COLUMN reaches the table',
		text: `SELECT p.| FROM app.payment p`,
		expect: ['memo'],
	},
	{
		name: 'view columns, resolved from its query',
		text: `SELECT b.| FROM app.v_balance b`,
		exactly: ['account_id', 'name', 'balance'],
	},
	{
		name: 'subquery alias',
		text: `SELECT s.| FROM (SELECT account_id AS id, count(*) AS n FROM app.payment GROUP BY 1) s`,
		exactly: ['id', 'n'],
	},
	{
		name: 'correlated subquery sees the outer alias',
		text: `SELECT (SELECT max(p.amount) FROM app.payment p WHERE p.account_id = a.|) FROM app.account a`,
		expect: ['account_id', 'name'],
	},
	{
		name: 'set-returning function with OUT parameters',
		text: `SELECT x.| FROM app.payments_for(1) x`,
		exactly: ['payment_id', 'amount'],
	},
	{
		name: 'built-in set-returning function',
		text: `SELECT j.| FROM jsonb_each('{}') j`,
		exactly: ['key', 'value'],
	},
	{
		name: 'unqualified: columns of everything in FROM, and aliases',
		text: `SELECT | FROM app.account a JOIN app.payment p USING (account_id)`,
		expect: ['name', 'amount', 'a', 'p'],
	},
	{
		name: 'relation position: tables, views, schemas, CTEs',
		text: `WITH recent AS (SELECT 1) SELECT * FROM |`,
		expect: ['recent', 'app.account', 'app.v_balance', 'app'],
		reject: ['app.totals_t'],
	},
	{
		name: 'schema-qualified relation position',
		text: `SELECT * FROM app.|`,
		expect: ['account', 'payment', 'v_balance', 'payments_for'],
		reject: ['totals_t'],
	},
	{
		name: 'second item in a FROM list',
		text: `SELECT * FROM app.account a, |`,
		expect: ['app.payment'],
	},
	{
		name: 'UPDATE target and FROM',
		text: `UPDATE app.account a SET name = p.| FROM app.payment p WHERE p.account_id = a.account_id`,
		expect: ['amount', 'memo'],
	},
	{
		name: 'psql variables and meta commands do not get in the way',
		text: `\\set acct 1\nSELECT a.| FROM app.account a WHERE a.account_id = :acct \\gset`,
		expect: ['account_id', 'name'],
	},
	{
		name: 'PL/pgSQL: FOR record loop over a query',
		text: `CREATE FUNCTION app.f() RETURNS VOID AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT a.account_id, a.name AS who FROM app.account a LOOP
    RAISE NOTICE '%', r.|;
  END LOOP;
END;
$$ LANGUAGE plpgsql;`,
		exactly: ['account_id', 'who'],
	},
	{
		name: 'PL/pgSQL: %ROWTYPE variable',
		text: `CREATE FUNCTION app.f() RETURNS VOID AS $$
DECLARE
  acct app.account%ROWTYPE;
BEGIN
  IF acct.| IS NULL THEN RETURN; END IF;
END;
$$ LANGUAGE plpgsql;`,
		expect: ['account_id', 'name', 'created'],
	},
	{
		name: 'PL/pgSQL: composite type parameter',
		text: `CREATE FUNCTION app.f(t app.totals_t) RETURNS VOID AS $$
BEGIN
  PERFORM 1 FROM app.account a WHERE a.account_id = t.|;
END;
$$ LANGUAGE plpgsql;`,
		exactly: ['account_id', 'total'],
	},
	{
		name: 'PL/pgSQL: variables and parameters in scope, nested block',
		text: `CREATE FUNCTION app.f(_id BIGINT, _n OUT INT) AS $$
DECLARE
  _outer TEXT;
BEGIN
  DECLARE
    _inner INT;
  BEGIN
    _n := |
  END;
END;
$$ LANGUAGE plpgsql;`,
		expect: ['_id', '_n', '_outer', '_inner'],
	},
	{
		name: 'PL/pgSQL: an inner block variable is gone after its END',
		text: `CREATE FUNCTION app.f() RETURNS VOID AS $$
DECLARE
  _outer TEXT;
BEGIN
  DECLARE
    _inner INT;
  BEGIN
    NULL;
  END;
  _outer := |
END;
$$ LANGUAGE plpgsql;`,
		expect: ['_outer'],
		reject: ['_inner'],
	},
	{
		name: 'PL/pgSQL: SELECT ... INTO, alias completion inside',
		text: `CREATE FUNCTION app.f() RETURNS VOID AS $$
DECLARE
  _total NUMERIC;
BEGIN
  SELECT sum(p.|) INTO _total FROM app.payment p;
END;
$$ LANGUAGE plpgsql;`,
		expect: ['amount'],
	},
	{
		name: 'PL/pgSQL: RETURN QUERY with a CTE',
		text: `CREATE FUNCTION app.f() RETURNS SETOF app.account AS $$
BEGIN
  RETURN QUERY WITH big AS (SELECT * FROM app.account) SELECT b.| FROM big b;
END;
$$ LANGUAGE plpgsql;`,
		expect: ['account_id', 'name', 'created'],
	},
	{
		name: 'PL/pgSQL: unfinished function, no END yet',
		text: `CREATE FUNCTION app.f() RETURNS VOID AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT * FROM app.payment LOOP
    IF r.|`,
		expect: ['payment_id', 'amount', 'memo'],
	},
	{
		name: 'an unterminated statement, mid-typing, just before END',
		text: `CREATE FUNCTION app.f() RETURNS VOID AS $$
BEGIN
  CREATE TEMP TABLE tmp_t AS SELECT account_id, sum(amount) AS total FROM app.payment GROUP BY 1;
  PERFORM 1 FROM tmp_t t WHERE t.|
END;
$$ LANGUAGE plpgsql;`,
		exactly: ['account_id', 'total'],
	},
	{
		name: 'an unterminated statement before ELSE',
		text: `CREATE FUNCTION app.f(x INT) RETURNS VOID AS $$
BEGIN
  IF x > 0 THEN
    PERFORM 1 FROM app.account a WHERE a.|
  ELSE
    NULL;
  END IF;
END;
$$ LANGUAGE plpgsql;`,
		expect: ['account_id', 'name'],
	},
];

interface DefCase {
	name: string;
	text: string;            // '|' on the identifier
	target: string;          // text expected at the definition
	file?: 'schema' | 'same';
}

const DEF_CASES: DefCase[] = [
	{ name: 'column through an alias goes to the table column', text: `SELECT p.am|ount FROM app.payment p`, target: 'amount', file: 'schema' },
	{ name: 'column through a CTE goes to the CTE select list', text: `WITH foo AS (SELECT name AS label FROM app.account) SELECT f.lab|el FROM foo f`, target: 'label', file: 'same' },
	{ name: 'relation name goes to CREATE TABLE', text: `SELECT * FROM app.acc|ount`, target: 'account', file: 'schema' },
	{ name: 'a use of an alias goes to the alias', text: `SELECT p|.amount FROM app.payment p`, target: 'p', file: 'same' },
	{ name: 'the alias goes to the table it names, in FROM', text: `SELECT p.amount FROM app.payment p|`, target: 'app.payment', file: 'same' },
	{ name: 'a CTE alias goes to the CTE name in FROM', text: `WITH foo AS (SELECT 1 AS x) SELECT f.x FROM foo f|`, target: 'foo', file: 'same' },
	{ name: 'function call goes to CREATE FUNCTION', text: `SELECT * FROM app.payments_f|or(1)`, target: 'payments_for', file: 'schema' },
	{
		name: 'variable goes to its declaration', file: 'same', target: '_total',
		text: `CREATE FUNCTION app.f() RETURNS VOID AS $$
DECLARE
  _total NUMERIC;
BEGIN
  _total := 1;
  RAISE NOTICE '%', _to|tal;
END;
$$ LANGUAGE plpgsql;`,
	},
];

function run(): void {
	const catalog = new Catalog();
	catalog.update('file:///schema.sql', SCHEMA);
	const features = new Features(catalog);
	let pass = 0;
	let fail = 0;
	const report = (ok: boolean, name: string, got: string) => {
		if (ok) pass++; else fail++;
		console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '\n     got: ' + got}`);
	};

	for (const c of CASES) {
		const offset = c.text.indexOf('|');
		const text = c.text.slice(0, offset) + c.text.slice(offset + 1);
		const model = new DocumentModel('file:///case.sql', text);
		let labels: string[];
		try {
			labels = features.complete(model, offset).map(i => i.label);
		} catch (e) {
			report(false, c.name, String((e as Error).stack));
			continue;
		}
		const set = new Set(labels);
		let ok = true;
		if (c.expect) ok = ok && c.expect.every(l => set.has(l));
		if (c.reject) ok = ok && c.reject.every(l => !set.has(l));
		if (c.exactly) ok = ok && labels.length === c.exactly.length && c.exactly.every(l => set.has(l));
		report(ok, c.name, JSON.stringify(labels.slice(0, 30)));
	}

	for (const c of DEF_CASES) {
		const offset = c.text.indexOf('|');
		const text = c.text.slice(0, offset) + c.text.slice(offset + 1);
		const model = new DocumentModel('file:///case.sql', text);
		const r = features.resolve(model, offset);
		const loc = r?.loc;
		const src = loc?.uri === 'file:///schema.sql' ? SCHEMA : text;
		const got = loc ? `${loc.uri} ${JSON.stringify(src.slice(loc.start, loc.end))}` : 'nothing';
		const ok = !!loc && src.slice(loc.start, loc.end).toLowerCase() === c.target
			&& loc.uri === (c.file === 'schema' ? 'file:///schema.sql' : 'file:///case.sql');
		report(ok, `definition: ${c.name}`, got);
	}

	{
		const text = `SELECT * FROM app.acount;\nSELECT * FROM app.account;\nWITH x AS (SELECT 1) SELECT * FROM x;`;
		const d = new Features(catalog).diagnostics(new DocumentModel('file:///case.sql', text));
		const hints = d.filter(x => x.severity === 'hint').map(x => text.slice(x.start, x.end));
		report(hints.length === 1 && hints[0] === 'app.acount', 'diagnostics: only the misspelled relation is flagged', JSON.stringify(d));
	}

	/* syntax errors: PostgreSQL's parser, one statement at a time */
	const syntax = (text: string) => new Features(catalog).diagnostics(new DocumentModel('file:///case.sql', text))
		.filter(x => x.severity === 'error').map(x => `${text.slice(x.start, x.end)}: ${x.message}`);
	const SYNTAX: { name: string; text: string; expect: string[] }[] = [
		{
			name: 'a typo at top level',
			text: `SELECT * fro foo WHERE f.x = y;`,
			expect: ['fro: syntax error at or near "fro"'],
		},
		{
			name: 'the same typo inside a DO block',
			text: `DO $$\nBEGIN\n  PERFORM 1;\n  SELECT * fro foo WHERE f.x = y;\nEND;\n$$;`,
			expect: ['fro: syntax error at or near "fro"'],
		},
		{
			name: 'one error per statement, the rest of the file still checked',
			text: `SELECT * fro a;\nSELECT 1;\nSELECT * FROM b WHER x;\n`,
			expect: ['fro: syntax error at or near "fro"', 'x: syntax error at or near "x"'],
		},
		{
			name: 'PL/pgSQL control flow: END IFF',
			text: `CREATE FUNCTION f() RETURNS VOID AS $$\nBEGIN\n  IF true THEN\n    NULL;\n  END IFF;\nEND;\n$$ LANGUAGE plpgsql;`,
			expect: ['IFF: PL/pgSQL: syntax error at or near "IFF"'],
		},
		{
			name: 'correct code is quiet: materialized view, psql variables, SELECT INTO, PERFORM, record fields',
			text: `\\set acct 1
CREATE MATERIALIZED VIEW mv AS SELECT 1 AS x WITH NO DATA;
SELECT * FROM app.account WHERE account_id = :acct AND name = :'nm';
CREATE FUNCTION f(s app.totals_t) RETURNS VOID AS $$
DECLARE r RECORD; n INT;
BEGIN
  SELECT INTO r * FROM app.account;
  SELECT count(*) INTO STRICT n FROM app.payment WHERE account_id = r.account_id;
  PERFORM pg_sleep(0);
  s.total := 1;
  CREATE TEMP TABLE t AS SELECT 1 AS a WITH NO DATA;
  FOR r IN SELECT * FROM app.payment LOOP
    RAISE NOTICE '%', r.amount;
  END LOOP;
  RETURN QUERY SELECT 1;
EXCEPTION WHEN others THEN NULL;
END;
$$ LANGUAGE plpgsql;`,
			expect: [],
		},
	];
	for (const c of SYNTAX) {
		const got = syntax(c.text);
		report(JSON.stringify(got) === JSON.stringify(c.expect), `syntax: ${c.name}`, JSON.stringify(got));
	}

	/* signature help: which function, which overload, which argument */
	const SIGS: { name: string; text: string; expect?: string; param?: string; none?: boolean }[] = [
		{ name: 'CALL, nothing typed yet', text: `CALL app.settle(|`, expect: 'app.settle(_account_id bigint, _settled OUT bool)', param: '_account_id bigint' },
		{ name: 'second argument of a function', text: `SELECT app.charge(1, |`, expect: 'app.charge(_account_id bigint, _amount numeric, _memo text DEFAULT …) → bigint', param: '_amount numeric' },
		{ name: 'nested call: the inner one', text: `SELECT app.charge(app.payments_for(|`, expect: 'app.payments_for(_account_id bigint) → SETOF record', param: '_account_id bigint' },
		{ name: 'a grouping parenthesis stays in the call', text: `SELECT app.charge(1, (2 + |`, param: '_amount numeric' },
		{ name: 'past a closed inner call', text: `SELECT app.charge(abs(1), |`, param: '_amount numeric' },
		{ name: 'named notation picks the parameter', text: `SELECT app.charge(1, 2, _memo => |`, param: '_memo text DEFAULT …' },
		{ name: 'in a PL/pgSQL body', text: `DO $$\nBEGIN\n  PERFORM app.charge(1, |\nEND;\n$$;`, param: '_amount numeric' },
		{ name: 'not a call: IN list', text: `SELECT 1 WHERE 1 IN (|`, none: true },
	];
	for (const c of SIGS) {
		const offset = c.text.indexOf('|');
		const text = c.text.slice(0, offset) + c.text.slice(offset + 1);
		const h = features.signatureHelp(new DocumentModel('file:///case.sql', text), offset);
		const sig = h?.signatures[h.activeSignature];
		const p = sig?.parameters[h!.activeParameter];
		const param = sig && p ? sig.label.slice(p.label[0], p.label[1]) : undefined;
		const ok = c.none ? !h : !!sig && (!c.expect || sig.label === c.expect) && (!c.param || param === c.param);
		report(ok, `signature: ${c.name}`, JSON.stringify({ label: sig?.label, param, n: h?.signatures.length }));
	}
	{
		const text = `SELECT app.charge(1, `;
		const h = features.signatureHelp(new DocumentModel('file:///case.sql', text), text.length);
		report(h?.signatures.length === 2 && h.signatures[h.activeSignature].parameters.length === 3,
			'signature: both overloads listed; the one that fits is active', JSON.stringify(h));
	}
	{
		const text = `SELECT app.charge(_amount => 2, `;
		const labels = features.complete(new DocumentModel('file:///case.sql', text), text.length).map(i => i.label);
		const ok = labels[0] === '_account_id =>' && labels.includes('_memo =>') && !labels.includes('_amount =>');
		report(ok, 'completion: named arguments, minus ones already given', JSON.stringify(labels.slice(0, 5)));
	}

	{
		/* semantic tokens: each name by what it resolves to; unknown names get none */
		const text = `CREATE FUNCTION app.f(_id BIGINT) RETURNS NUMERIC AS $$
DECLARE
  _total NUMERIC;
  r RECORD;
BEGIN
  WITH recent AS (SELECT p.amount FROM app.payment p WHERE p.account_id = _id)
  SELECT sum(amount) AS total INTO _total FROM recent;
  FOR r IN SELECT a.name FROM app.account a LOOP
    _total := _total + r.name + nosuch.col;
  END LOOP;
  RETURN _total;
END $$ LANGUAGE plpgsql;`;
		const model = new DocumentModel('file:///tokens.sql', text);
		const local = new Catalog(catalog);
		local.update('file:///tokens.sql', text);
		const toks = new Features(local).semanticTokens(model);
		const at = (needle: string, nth = 0) => {
			let k = -1;
			for (let i = 0; i <= nth; i++) k = text.indexOf(needle, k + 1);
			const t = toks.find(x => x.start === k);
			return t ? t.type + (t.declaration ? ' decl' : '') : 'none';
		};
		const expect: [string, number, string][] = [
			['f(', 0, 'function decl'], ['_id BIGINT', 0, 'parameter decl'], ['_total NUMERIC', 0, 'variable decl'],
			['recent', 0, 'class decl'], ['app.payment', 0, 'namespace'], ['payment p', 0, 'class'], ['p WHERE', 0, 'class decl'],
			['p.amount', 0, 'class'], ['amount FROM', 0, 'property'], ['account_id =', 0, 'property'], ['_id)', 0, 'parameter'],
			['total INTO', 0, 'property decl'], ['_total FROM', 0, 'variable'], ['recent;', 0, 'class'],
			['r IN', 0, 'variable decl'], ['name FROM', 0, 'property'], ['name +', 0, 'property'],
			['nosuch', 0, 'none'], ['col;', 0, 'none'],
		];
		const wrong = expect.map(([n, k, want]) => [n, want, at(n, k)]).filter(([, want, got]) => want !== got);
		report(!wrong.length, 'semantic tokens: names coloured by what they resolve to', JSON.stringify(wrong));
		const sorted = toks.every((t, i) => i === 0 || toks[i - 1].end <= t.start);
		report(sorted, 'semantic tokens: in order, not overlapping', '');
	}

	{
		/* CREATE AGGREGATE, and (expr).field on what it returns */
		const lib = `CREATE TYPE app.span_t AS (covered DATEMULTIRANGE, overlapped BOOL);
CREATE FUNCTION app.span_step(s app.span_t, r DATERANGE) RETURNS app.span_t AS $$ SELECT s $$ LANGUAGE sql;
CREATE AGGREGATE app.span_check(DATERANGE) (SFUNC = app.span_step, STYPE = app.span_t);
CREATE FUNCTION app.span_final(s app.span_t) RETURNS BOOL AS $$ SELECT s.overlapped $$ LANGUAGE sql;
CREATE AGGREGATE app.any_overlap(DATERANGE) (SFUNC = app.span_step, STYPE = app.span_t, FINALFUNC = app.span_final);`;
		const local = new Catalog(catalog);
		local.update('file:///agg.sql', lib);
		const f = new Features(local);
		const agg = local.functionsNamed('span_check')[0];
		report(agg?.kind === 'aggregate' && agg.returns === 'app.span_t' && agg.args.length === 1,
			'aggregate: indexed with STYPE as its result', JSON.stringify(agg));
		report(local.functionsNamed('any_overlap')[0]?.returns === 'bool',
			'aggregate: a FINALFUNC decides its result', JSON.stringify(local.functionsNamed('any_overlap')[0]));

		const q = `SELECT q.overlapped FROM (SELECT (span_check(r) OVER (ORDER BY a)).overlapped FROM t) q`;
		const m = new DocumentModel('file:///q.sql', q);
		const k = q.indexOf(').overlapped') + 2;
		const hover = f.resolve(m, k + 1);
		report(hover?.info === 'field overlapped: bool' && hover.loc?.uri === 'file:///agg.sql',
			'field selection: (aggregate(...) OVER (...)).field resolves', JSON.stringify(hover));
		const toks = f.semanticTokens(m);
		const typeAt = (i: number) => toks.find(x => x.start === i)?.type;
		report(typeAt(q.indexOf('span_check')) === 'function' && typeAt(k) === 'property' && typeAt(q.indexOf('overlapped')) === 'property',
			'field selection: tokens for the aggregate, its field, and the subquery column it makes', JSON.stringify(toks.map(x => q.slice(x.start, x.end) + ':' + x.type)));
		const cut = `SELECT (span_check(r) OVER ()).`;
		const labels = f.complete(new DocumentModel('file:///q.sql', cut), cut.length).map(i => i.label);
		report(JSON.stringify(labels) === '["covered","overlapped"]', 'field selection: completion after ).', JSON.stringify(labels));
	}

	{
		/* types: enums, domains and composites, wherever they're named */
		const text = `CREATE TYPE app.flag_t AS ENUM ('a', 'b');
CREATE DOMAIN app.cents AS BIGINT;
CREATE TYPE app.pair_t AS (x INT, y INT);
CREATE TABLE app.thing (id BIGINT, flags app.flag_t[], price app.cents);
CREATE FUNCTION app.g(_p app.pair_t) RETURNS app.flag_t AS $$
DECLARE
  _f app.flag_t;
BEGIN
  SELECT CASE WHEN true THEN 'a' END::app.flag_t[] INTO _f;
  RETURN _f;
END $$ LANGUAGE plpgsql;`;
		const local = new Catalog(catalog);
		local.update('file:///types.sql', text);
		report(local.relation('flag_t', 'app')?.typeKind === 'enum' && local.relation('cents', 'app')?.typeKind === 'domain'
			&& local.typeColumns('app.flag_t') === undefined && local.typeColumns('app.pair_t')?.length === 2,
			'types: enums and domains are indexed, with no columns', '');
		const toks = new Features(local).semanticTokens(new DocumentModel('file:///types.sql', text));
		const types = toks.filter(t => t.type === 'type').map(t => text.slice(t.start, t.end) + (t.declaration ? '*' : ''));
		const want = ['flag_t*', 'cents*', 'pair_t*', 'flag_t', 'cents', 'pair_t', 'flag_t', 'flag_t', 'flag_t'];
		report(JSON.stringify(types) === JSON.stringify(want), 'types: definitions, column and argument types, RETURNS, DECLARE, casts', JSON.stringify(types));
	}

	{
		/* CREATE INDEX names the table's columns; CREATE FOREIGN TABLE is a table */
		const text = `CREATE FOREIGN TABLE app.remote (rid BIGINT, label TEXT) SERVER other;
CREATE INDEX ix ON app.payment (account_id, lower(memo)) INCLUDE (amount) WHERE amount > 0;
SELECT r.label FROM app.remote r;`;
		const local = new Catalog(catalog);
		local.update('file:///idx.sql', text);
		report(JSON.stringify(local.relation('remote', 'app')?.columns.map(c => c.name)) === '["rid","label"]',
			'foreign table: indexed with its columns', JSON.stringify(local.relation('remote', 'app')));
		const toks = new Features(local).semanticTokens(new DocumentModel('file:///idx.sql', text));
		const at = (needle: string) => toks.find(t => t.start === text.indexOf(needle))?.type ?? 'none';
		const got = ['ix ON', 'account_id,', 'memo))', 'amount) WHERE', 'amount >', 'label FROM'].map(n => `${n}:${at(n)}`);
		report(JSON.stringify(got) === JSON.stringify(['ix ON:none', 'account_id,:property', 'memo)):property', 'amount) WHERE:property', 'amount >:property', 'label FROM:property']),
			'index: columns, expressions, INCLUDE and WHERE are the table\'s columns', JSON.stringify(got));
	}

	{
		/* UNIQUE (a, b) / PRIMARY KEY (a): columns of the table created or altered */
		const text = `CREATE TABLE app.widget_load (wid INT, posted DATE, UNIQUE (wid, posted));
CREATE TABLE app.widget_copy (LIKE app.widget_load);
ALTER TABLE app.widget_copy ADD UNIQUE(wid, posted, nosuch);
ALTER TABLE app.widget_copy ADD CONSTRAINT widget_pk PRIMARY KEY (wid);`;
		const local = new Catalog(catalog);
		local.update('file:///uq.sql', text);
		const f = new Features(local);
		const model = new DocumentModel('file:///uq.sql', text);
		const toks = f.semanticTokens(model);
		const at = (o: number) => toks.find(t => t.start === o)?.type ?? 'none';
		const got = [at(text.indexOf('wid, posted))')), at(text.indexOf('wid, posted, nosuch')), at(text.indexOf('nosuch')), at(text.indexOf('wid);'))];
		report(JSON.stringify(got) === JSON.stringify(['property', 'property', 'none', 'property']),
			'UNIQUE / PRIMARY KEY: columns of the table, in CREATE and ALTER TABLE (unnamed too)', JSON.stringify(got));
		const r = f.resolve(model, text.indexOf('posted, nosuch') + 1);
		report(!!r && r.info.startsWith('column widget_copy.posted'), 'ALTER TABLE ADD UNIQUE: hover finds the column', JSON.stringify(r));
	}

	{
		/* trigger functions: NEW / OLD are rows of the table CREATE TRIGGER puts them on */
		const text = `CREATE TABLE app.widget_lease (lease_id INT, ended DATE);
CREATE FUNCTION app.widget_lease_events() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND new.ended IS DISTINCT FROM old.ended THEN
    PERFORM 1 WHERE new.lease_id > 0 AND new.endd IS NULL;
  END IF;
  RETURN new;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER widget_lease_events AFTER UPDATE ON app.widget_lease
  FOR EACH ROW EXECUTE FUNCTION app.widget_lease_events();
CREATE FUNCTION app.widget_generic() RETURNS TRIGGER AS $$
BEGIN
  PERFORM 1 WHERE new.anything IS NULL;
  RETURN new;
END;
$$ LANGUAGE plpgsql;`;
		const local = new Catalog(catalog);
		local.update('file:///trig.sql', text);
		const f = new Features(local);
		const model = new DocumentModel('file:///trig.sql', text);
		const toks = f.semanticTokens(model);
		const at = (needle: string) => toks.find(t => t.start === text.indexOf(needle))?.type ?? 'none';
		const got = ['TG_OP', 'new.ended', 'ended IS DISTINCT', 'lease_id > 0'].map(n => `${n}:${at(n)}`);
		report(JSON.stringify(got) === JSON.stringify(['TG_OP:variable', 'new.ended:variable', 'ended IS DISTINCT:property', 'lease_id > 0:property']),
			'trigger function: NEW / OLD columns and TG_ variables are coloured', JSON.stringify(got));
		const hover = f.resolve(model, text.indexOf('new.ended') + 1);
		report(!!hover && hover.info === 'trigger row NEW: app.widget_lease' && hover.loc?.start === text.indexOf('widget_lease ('),
			'trigger function: NEW goes to the table it is attached to', JSON.stringify(hover));
		const cut = text.slice(0, text.indexOf('lease_id > 0'));
		const labels = new Features(local).complete(new DocumentModel('file:///trig.sql', cut + text.slice(text.indexOf('lease_id > 0'))), cut.length).map(i => i.label);
		report(labels.includes('lease_id') && labels.includes('ended'), 'trigger function: completion after NEW. offers the table\'s columns', JSON.stringify(labels));
		const warn = f.diagnostics(model).filter(d => /which (NEW|OLD)/.test(d.message)).map(d => text.slice(d.start, d.end));
		report(JSON.stringify(warn) === '["endd"]', 'trigger function: NEW.typo is a warning when attached, quiet when not', JSON.stringify(warn));
	}

	{
		/* (v).col.field: a row variable, its composite column, that type's field */
		const text = `CREATE TYPE app.widget_args_t AS (flow_args JSONB, node TEXT);
CREATE TABLE app.widget_tracker (task_id INT, args app.widget_args_t);
CREATE PROCEDURE app.widget_check() AS $$
DECLARE
  w app.widget_tracker;
BEGIN
  SELECT INTO w * FROM app.widget_tracker;
  PERFORM 1 WHERE (w).args.flow_args->>'x' = 'y';
END;
$$ LANGUAGE plpgsql;`;
		const local = new Catalog(catalog);
		local.update('file:///rowvar.sql', text);
		const f = new Features(local);
		const model = new DocumentModel('file:///rowvar.sql', text);
		const toks = f.semanticTokens(model);
		const at = (needle: string) => toks.find(t => t.start === text.indexOf(needle))?.type ?? 'none';
		const got = ['args.flow_args', 'flow_args->>'].map(n => `${n}:${at(n)}`);
		report(JSON.stringify(got) === JSON.stringify(['args.flow_args:property', 'flow_args->>:property']),
			'(row variable).column.field: the column and the field are coloured', JSON.stringify(got));
		const r = f.resolve(model, text.indexOf('flow_args->>') + 1);
		report(!!r && r.info.startsWith('field flow_args'), '(row variable).column.field: hover finds the field', JSON.stringify(r));
	}

	{
		/* a whole-row alias passed to a function, and a table as RETURNS [SETOF] */
		const text = `CREATE TABLE app.widget_row (wid INT);
CREATE FUNCTION app.widget_fn(r app.widget_row) RETURNS INT AS $$ SELECT 1 $$ LANGUAGE sql;
CREATE FUNCTION app.widget_all() RETURNS SETOF app.widget_row AS $$ SELECT * FROM app.widget_row $$ LANGUAGE sql;
CREATE FUNCTION app.widget_one() RETURNS widget_row AS $$ SELECT * FROM app.widget_row $$ LANGUAGE sql;
SELECT app.widget_fn(w) FROM app.widget_row w;`;
		const local = new Catalog(catalog);
		local.update('file:///row.sql', text);
		const toks = new Features(local).semanticTokens(new DocumentModel('file:///row.sql', text));
		const at = (o: number) => toks.find(t => t.start === o)?.type ?? 'none';
		const got = [at(text.indexOf('w) FROM')), at(text.indexOf('widget_row AS $$ SELECT * FROM app.widget_row $$ LANGUAGE sql;\nCREATE')), at(text.indexOf('widget_row AS $$', text.indexOf('widget_one')))];
		report(JSON.stringify(got) === JSON.stringify(['class', 'class', 'class']),
			'a whole-row alias as an argument, and RETURNS [SETOF] table, are coloured as relations', JSON.stringify(got));
	}

	{
		/* FROM (SELECT ...) with no alias (PostgreSQL 16): its columns resolve bare */
		const text = `CREATE TABLE app.widget_event (created DATE, kinds TEXT[]);
SELECT created AS at, kind FROM (SELECT created, unnest(kinds) kind FROM app.widget_event);`;
		const local = new Catalog(catalog);
		local.update('file:///noalias.sql', text);
		const f = new Features(local);
		const model = new DocumentModel('file:///noalias.sql', text);
		const toks = f.semanticTokens(model);
		const at = (needle: string) => toks.find(t => t.start === text.indexOf(needle))?.type ?? 'none';
		const got = ['created AS', 'kind FROM'].map(n => `${n}:${at(n)}`);
		report(JSON.stringify(got) === JSON.stringify(['created AS:property', 'kind FROM:property']),
			'unaliased subquery in FROM: its output columns resolve', JSON.stringify(got));
		const r = f.resolve(model, text.indexOf('created AS') + 1);
		report(!!r && r.info.startsWith('column created'), 'unaliased subquery: hover names the column, with no owner', JSON.stringify(r));
	}

	{
		/* PL/pgSQL expressions are coloured too: a DECLARE default, the right of := */
		const text = `CREATE TABLE app.widget_control (widget_kind TEXT);
CREATE FUNCTION app.widget_args(_a JSONB) RETURNS JSONB AS $$ SELECT _a $$ LANGUAGE sql;
CREATE PROCEDURE app.widget_run(_a JSONB) AS $$
DECLARE
  _kind TEXT DEFAULT (SELECT widget_kind FROM app.widget_control);
  _b JSONB;
BEGIN
  _b := app.widget_args(_a);
END;
$$ LANGUAGE plpgsql;`;
		const local = new Catalog(catalog);
		local.update('file:///expr.sql', text);
		const toks = new Features(local).semanticTokens(new DocumentModel('file:///expr.sql', text));
		const at = (needle: string) => toks.find(t => t.start === text.lastIndexOf(needle))?.type ?? 'none';
		const got = ['widget_kind FROM', 'widget_control);', 'widget_args(_a);'].map(n => `${n}:${at(n)}`);
		report(JSON.stringify(got) === JSON.stringify(['widget_kind FROM:property', 'widget_control);:class', 'widget_args(_a);:function']),
			'PL/pgSQL expressions: names in DECLARE defaults and assignments are coloured', JSON.stringify(got));
	}

	{
		/* REFERENCES t (a, b) names t's columns; quoted names are identifiers */
		const text = `CREATE TABLE app.parent_load ("LoadID" TEXT, posted DATE);
CREATE TABLE app.child_load (
  "LoadID" TEXT,
  posted DATE,
  parent_ref TEXT REFERENCES app.parent_load ("LoadID"),
  FOREIGN KEY ("LoadID", posted) REFERENCES app.parent_load ("LoadID", posted, nosuch)
);
SELECT "LoadID" FROM app.child_load;`;
		const local = new Catalog(catalog);
		local.update('file:///fk.sql', text);
		const f = new Features(local);
		const model = new DocumentModel('file:///fk.sql', text);
		const toks = f.semanticTokens(model);
		const nth = (needle: string, k: number) => { let i = -1; for (let j = 0; j <= k; j++) i = text.indexOf(needle, i + 1); return i; };
		const at = (needle: string, k = 0) => toks.find(t => t.start === nth(needle, k))?.type ?? 'none';
		const got = [at('"LoadID")', 0), at('"LoadID", posted, nosuch'), at('posted, nosuch'), at('nosuch'), at('"LoadID" FROM')];
		report(JSON.stringify(got) === JSON.stringify(['property', 'property', 'property', 'none', 'property']),
			'REFERENCES: columns of the referenced table; a missing one stays plain', JSON.stringify(got));
		const r = f.resolve(model, nth('posted, nosuch', 0) + 1);
		report(!!r && r.info.startsWith('column parent_load.posted') && !!r.loc && r.loc.start < text.indexOf('child_load'),
			'REFERENCES: definition goes to the referenced table\'s column', JSON.stringify(r));
	}

	{
		/* CALL, and a table as a variable's or argument's type */
		const text = `CREATE PROCEDURE app.p(_a app.account) AS $$
DECLARE
  r app.payment;
BEGIN
  CALL app.p(_a);
END $$ LANGUAGE plpgsql;`;
		const local = new Catalog(catalog);
		local.update('file:///call.sql', text);
		const toks = new Features(local).semanticTokens(new DocumentModel('file:///call.sql', text));
		const kinds = toks.map(t => text.slice(t.start, t.end) + ':' + t.type);
		const want = ['app:namespace', 'p:function', '_a:parameter', 'app:namespace', 'account:class', 'r:variable', 'app:namespace', 'payment:class',
			'app:namespace', 'p:function', '_a:parameter'];
		report(JSON.stringify(kinds) === JSON.stringify(want), 'CALL, and tables as variable and argument types', JSON.stringify(kinds));
	}

	console.log(`${pass} of ${pass + fail} passed`);
	process.exit(fail ? 1 : 0);
}

syntaxReady.then(run);
