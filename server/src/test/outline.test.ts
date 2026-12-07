/* Tests for the outline, folding and find references.
 *
 *   npx tsc -p server && node server/out/test/outline.test.js
 */

import { Catalog } from '../core/catalog';
import { DocumentModel } from '../core/document';
import { Features } from '../core/features';
import { documentSymbols, foldingRanges } from '../core/outline';
import { findReferences, ReferenceFile } from '../core/references';
import { syntaxReady } from '../core/syntax';

let pass = 0;
let fail = 0;
function check(ok: boolean, name: string, got: unknown): void {
	if (ok) pass++; else fail++;
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '\n     got: ' + JSON.stringify(got)}`);
}

const lineOf = (text: string, offset: number) => text.slice(0, offset).split('\n').length;

const SCHEMA = `CREATE TYPE app.state_t AS ENUM ('open', 'closed');

CREATE TABLE app.account (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  state app.state_t
);

CREATE TABLE app.payment (
  id BIGSERIAL PRIMARY KEY,
  account_id BIGINT REFERENCES app.account (id),
  amount NUMERIC
);

CREATE INDEX payment_account_idx ON app.payment (account_id) WHERE amount > 0;

CREATE VIEW app.v_open AS
  SELECT a.id, a.name FROM app.account a WHERE a.state = 'open';
`;

const CODE = `/* id here is in a comment */
CREATE OR REPLACE FUNCTION app.close(_account_id BIGINT) RETURNS INT AS
$$
DECLARE
  id INT := 0;
BEGIN
  CREATE TEMP TABLE tmp_closed (id BIGINT);
  IF EXISTS (SELECT 1 FROM app.account a WHERE a.id = _account_id) THEN
    UPDATE app.account SET state = 'closed' WHERE app.account.id = _account_id;
    FOR i IN 1..2 LOOP
      id := id + 1;
    END LOOP;
  END IF;
  RAISE NOTICE 'closed id %', _account_id;
  RETURN (SELECT count(*) FROM app.payment p WHERE p.id > 0 AND p.account_id = _account_id);
END;
$$ LANGUAGE plpgsql;

-- a run of
-- line comments
SELECT p.id, a.id
FROM app.payment p
JOIN app.account a ON a.id = p.account_id;

BEGIN;
DROP TABLE IF EXISTS app.scratch;
COMMIT;
`;

function run(): void {
	const catalog = new Catalog();
	const schemaUri = 'file:///schema.sql';
	const codeUri = 'file:///code.sql';
	catalog.update(schemaUri, SCHEMA);
	catalog.update(codeUri, CODE);
	const features = new Features(catalog);

	/* --- outline ------------------------------------------------------------ */
	{
		const syms = documentSymbols(schemaUri, SCHEMA);
		const shape = syms.map(s => `${s.kind} ${s.name}${s.children.length ? ' (' + s.children.map(c => c.name).join(', ') + ')' : ''}`);
		check(JSON.stringify(shape) === JSON.stringify([
			'enum app.state_t',
			'table app.account (id, name, state)',
			'table app.payment (id, account_id, amount)',
			'view app.v_open',
		]), 'outline: tables with their columns, an enum, a view; no sequences for serial columns', shape);
		const account = syms[1];
		check(SCHEMA.slice(account.nameStart, account.nameEnd) === 'account' && SCHEMA.slice(account.start, account.end).startsWith('CREATE TABLE app.account')
			&& SCHEMA.slice(account.start, account.end).endsWith(');'),
		'outline: a symbol covers its statement, and its name is selected', SCHEMA.slice(account.start, account.end));

		const code = documentSymbols(codeUri, CODE);
		const shapeCode = code.map(s => `${s.kind} ${s.name} ${s.detail} [${s.children.map(c => c.kind + ' ' + c.name).join(', ')}]`);
		check(JSON.stringify(shapeCode) === JSON.stringify(['function app.close (bigint) → int [table tmp_closed]']),
			'outline: a function, with the temp table it creates under it', shapeCode);
	}

	/* --- folding ------------------------------------------------------------ */
	{
		const folds = foldingRanges(CODE).map(f => `${lineOf(CODE, f.start)}-${lineOf(CODE, f.end)}${f.kind ? ' ' + f.kind : ''}`).sort();
		const want = [
			'2-17',          /* the CREATE FUNCTION statement */
			'6-16',          /* BEGIN ... END */
			'8-13',          /* IF EXISTS (...) ... END IF */
			'10-12',         /* LOOP ... END LOOP */
			'19-20 comment', /* the run of line comments */
			'21-23',         /* the SELECT */
		].sort();
		check(JSON.stringify(folds) === JSON.stringify(want),
			'folding: statements, BEGIN / IF / LOOP blocks, comment runs; not BEGIN; or IF EXISTS', folds);
		const parens = foldingRanges('CREATE TABLE t (\n  a INT,\n  b INT\n);').filter(f => !f.kind);
		check(parens.length === 2, 'folding: a parenthesized list over several lines', parens);
	}

	/* --- references --------------------------------------------------------- */
	const files: ReferenceFile[] = [
		{ uri: schemaUri, text: SCHEMA, features },
		{ uri: codeUri, text: CODE, features },
	];
	const refs = (uri: string, text: string, before: string, declaration = true) => {
		const at = files.find(f => f.uri === uri)!;
		return findReferences({ ...at, model: new DocumentModel(uri, text) }, text.indexOf(before) + before.length, files, declaration)
			.map(l => `${l.uri === schemaUri ? 'schema' : 'code'}:${lineOf(l.uri === schemaUri ? SCHEMA : CODE, l.start)}`);
	};
	{
		/* account.id: the column, REFERENCES (id), a.id in the view, the function and the query; not payment.id, the variable, the temp table's column, the comment or the string */
		const got = refs(schemaUri, SCHEMA, 'CREATE TABLE app.account (\n  ');
		const want = ['schema:4', 'schema:11', 'schema:18', 'code:8', 'code:9', 'code:21', 'code:23'];
		check(JSON.stringify(got.slice().sort()) === JSON.stringify(want.slice().sort()),
			'references: one table\'s id column, through aliases and qualified names, and nothing else named id', got);

		const fromUse = refs(codeUri, CODE, 'JOIN app.account a ON a.');
		check(JSON.stringify(fromUse.slice().sort()) === JSON.stringify(want.slice().sort()),
			'references: the same set starting from a use', fromUse);

		const noDecl = refs(schemaUri, SCHEMA, 'CREATE TABLE app.account (\n  ', false);
		check(!noDecl.includes('schema:4') && noDecl.length === want.length - 1, 'references: without the declaration', noDecl);
	}
	{
		const got = refs(schemaUri, SCHEMA, 'CREATE TABLE app.payment (\n  id BIGSERIAL PRIMARY KEY,\n  ');
		check(JSON.stringify(got.slice().sort()) === JSON.stringify(['code:15', 'code:23', 'schema:11', 'schema:15'].sort()),
			'references: a column named in CREATE INDEX and in a query', got);
	}
	{
		const got = refs(codeUri, CODE, 'DECLARE\n  ');
		check(JSON.stringify(got.slice().sort()) === JSON.stringify(['code:11', 'code:11', 'code:5'].sort()),
			'references: a PL/pgSQL variable, not the columns of the same name', got);
	}
	{
		const got = refs(codeUri, CODE, 'FROM app.payment p\nJOIN app.');
		check(got.filter(x => x.startsWith('schema')).length === 3 && got.includes('code:8') && got.includes('code:9') && got.includes('code:23'),
			'references: a table, wherever it is named', got);
	}

	console.log(`${pass} of ${pass + fail} passed`);
	process.exit(fail ? 1 : 0);
}

syntaxReady.then(run);
