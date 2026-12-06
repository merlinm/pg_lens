/* The formatter.
 *
 *   npx tsc -p server && node server/out/test/format.test.js
 */

import { syntaxReady } from '../core/syntax';
import { equivalent, format, formatOptions } from '../core/format';

let pass = 0;
let fail = 0;
function check(ok: boolean, name: string, got: unknown): void {
	if (ok) pass++; else fail++;
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '\n     got: ' + JSON.stringify(got)}`);
}

/** format, and check it settles: formatting again changes nothing */
function fmt(text: string): string {
	const r = format(text);
	if (r.error) return 'ERROR ' + r.error;
	const again = format(r.text);
	if (again.text !== r.text) return 'NOT IDEMPOTENT\n' + r.text + '\n---\n' + again.text;
	return r.text;
}

function same(name: string, input: string, want: string): void {
	const got = fmt(input);
	check(got === want, name, got);
}

void syntaxReady.then(() => {
	same('keywords and built-in types upper case, identifiers and functions as written, true/false lower',
		`select id, type, key, replace(n, 'a', 'b'), now()::date, TRUE from w;`,
		`SELECT id, type, key, replace(n, 'a', 'b'), now()::DATE, true FROM w;`);

	same('a reserved word before a parenthesis is a keyword, not a function',
		`SELECT a FROM t GROUP BY a having(count(*) > 1);`,
		`SELECT a FROM t GROUP BY a HAVING(count(*) > 1);`);

	same('a select: clauses level, items indented, AND/OR leading',
		`SELECT
a,
b
FROM widget w
JOIN part p ON p.widget_id = w.id
WHERE
w.id = 1 AND
p.size > 2;`,
		`SELECT
  a,
  b
FROM widget w
JOIN part p ON p.widget_id = w.id
WHERE
  w.id = 1
  AND p.size > 2;`);

	same('a parenthesis alone after FROM stays level; its query is indented',
		`SELECT x
FROM
(
SELECT 1 AS x
) q;`,
		`SELECT x
FROM
(
  SELECT 1 AS x
) q;`);

	same('CASE: WHEN indented under CASE, THEN on its own line under WHEN, END level with CASE',
		`SELECT
  CASE
  WHEN a > 1
  AND b > 2
  THEN 'big'
  ELSE 'small'
  END AS size
FROM widget;`,
		`SELECT
  CASE
    WHEN a > 1
      AND b > 2
      THEN 'big'
    ELSE 'small'
  END AS size
FROM widget;`);

	same('a function: parameters indented, SQL body indented under $$',
		`CREATE OR REPLACE FUNCTION widget_size(
_id BIGINT,
size OUT INT) RETURNS INT AS
$$
SELECT size FROM widget
WHERE id = _id;
$$ LANGUAGE sql STABLE;`,
		`CREATE OR REPLACE FUNCTION widget_size(
  _id BIGINT,
  size OUT INT) RETURNS INT AS
$$
  SELECT size
  FROM widget
  WHERE id = _id;
$$ LANGUAGE SQL STABLE;`);

	same('PL/pgSQL: DECLARE and BEGIN level with the body, IF / THEN / END IF, loops',
		`CREATE FUNCTION f() RETURNS VOID AS
$$
declare
r record;
begin
if not found
then
return;
end if;
for r in
select * from widget
loop
perform g(r.id);
end loop;
exception when others then
raise notice 'failed';
end;
$$ LANGUAGE plpgsql;`,
		`CREATE FUNCTION f() RETURNS VOID AS
$$
DECLARE
  r RECORD;
BEGIN
  IF NOT FOUND
  THEN
    RETURN;
  END IF;
  FOR r IN
    SELECT * FROM widget
  LOOP
    PERFORM g(r.id);
  END LOOP;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'failed';
END;
$$ LANGUAGE PLPGSQL;`);

	same('CTEs: each level with WITH, their queries indented',
		`WITH a AS
(
SELECT 1 AS x
),
b AS
(
SELECT x FROM a
)
SELECT * FROM b;`,
		`WITH a AS
(
  SELECT 1 AS x
),
b AS
(
  SELECT x FROM a
)
SELECT * FROM b;`);

	same('spacing: after commas, around comparisons, none inside parentheses or around ::',
		`SELECT f( a,b ) , x  =  y, z :: TEXT, j ->> 'k' FROM t;`,
		`SELECT f(a, b), x = y, z::TEXT, j->>'k' FROM t;`);

	same('strings and quoted bodies are never touched, and keep their trailing spaces',
		"SELECT 'a  ,b   \n  c', $x$ select  1 , 2   \n$x$ FROM t;",
		"SELECT 'a  ,b   \n  c', $x$ select  1 , 2   \n$x$ FROM t;");

	same('comments go with the line after them; block comments move as a whole',
		`SELECT
      /* the first
       * column */
a
FROM t;`,
		`SELECT
  /* the first
   * column */
  a
FROM t;`);

	same('trailing whitespace goes', 'SELECT 1;   \n\nSELECT 2;\t\n', 'SELECT 1;\n\nSELECT 2;\n');

	same('a DO block wrapping a script, statements level with BEGIN, stays that way',
		`DO
$code$
BEGIN

CREATE FUNCTION g() RETURNS INT AS
$$
  SELECT 1;
$$ LANGUAGE SQL;

END;
$code$;`,
		`DO
$code$
BEGIN

CREATE FUNCTION g() RETURNS INT AS
$$
  SELECT 1;
$$ LANGUAGE SQL;

END;
$code$;`);

	same('a parameter named like a type is not upper cased',
		`CREATE FUNCTION f(name text, OUT date date) AS $$ BEGIN END; $$ LANGUAGE sql;`,
		`CREATE FUNCTION f(name TEXT, OUT date DATE) AS $$ BEGIN END; $$ LANGUAGE SQL;`);

	same('a query already split: a clause per line, SELECT joins UNION ALL, conditions that fit stay on one line',
		`SELECT
  a,
  b
FROM foo UNION ALL


SELECT c FROM bar WHERE x != y AND z BETWEEN 1 AND 2 having(true);`,
		`SELECT
  a,
  b
FROM foo
UNION ALL SELECT c
FROM bar
WHERE x != y AND z BETWEEN 1 AND 2
HAVING(true);`);

	same('conditions partly split go one per line',
		`SELECT a
FROM t
WHERE x = 1 AND y = 2
  AND z = 3;`,
		`SELECT a
FROM t
WHERE
  x = 1
  AND y = 2
  AND z = 3;`);

	same('conditions too long for the width go one per line',
		`SELECT a
FROM t
WHERE widget_identifier > 100 AND widget_description IS NOT NULL AND widget_active;`,
		`SELECT a
FROM t
WHERE
  widget_identifier > 100
  AND widget_description IS NOT NULL
  AND widget_active;`);

	same('a string literal continuing another is placed as written',
		`DO $$
BEGIN
      RAISE NOTICE 'one '
               'two';
END;
$$;`,
		`DO $$
BEGIN
  RAISE NOTICE 'one '
           'two';
END;
$$;`);

	same('a query on one line that fits is left alone', `SELECT a FROM t WHERE x = 1 AND y = 2;`, `SELECT a FROM t WHERE x = 1 AND y = 2;`);

	same('a subquery on one line is left alone inside a split query',
		`SELECT a
FROM t WHERE EXISTS (SELECT 1 FROM u WHERE u.a = t.a AND u.b = 1);`,
		`SELECT a
FROM t
WHERE EXISTS (SELECT 1 FROM u WHERE u.a = t.a AND u.b = 1);`);

	same('a short subquery in a long line is left alone: the query is measured, not the line',
		`DO $$
BEGIN
  IF (SELECT split_part(version, '.', 1)::INT FROM widget_control) < 2 AND widget_flag THEN
    RETURN;
  END IF;
END;
$$;`,
		`DO $$
BEGIN
  IF (SELECT split_part(version, '.', 1)::INT FROM widget_control) < 2 AND widget_flag THEN
    RETURN;
  END IF;
END;
$$;`);

	same('a long line breaks its outermost call, one argument per line, then nested calls still too long',
		`SELECT a FROM t WHERE x = widget_lookup(widget_identifier, coalesce(widget_description_text, 'none'), 7);`,
		`SELECT a
FROM t
WHERE x = widget_lookup(
  widget_identifier,
  coalesce(widget_description_text, 'none'),
  7);`);

	same('a call with one argument breaks after its parenthesis before a call inside it',
		`SELECT widget_pretty(coalesce(widget_processed_at, now()) - widget_consumed_at) AS widget_run_time;`,
		`SELECT widget_pretty(
  coalesce(widget_processed_at, now()) - widget_consumed_at) AS widget_run_time;`);

	same('COALESCE in a long line is left as written',
		`SELECT coalesce(count(*) FILTER (WHERE widget_severity = 'LOW' AND widget_open), 0) AS low_value;`,
		`SELECT coalesce(count(*) FILTER (WHERE widget_severity = 'LOW' AND widget_open), 0) AS low_value;`);

	same('a long line with a call already split is left alone',
		`SELECT widget_lookup(
  widget_identifier, widget_description_text_that_is_long, widget_other_thing_also_long);`,
		`SELECT widget_lookup(
  widget_identifier, widget_description_text_that_is_long, widget_other_thing_also_long);`);

	same('a query on one line too long for the width is split',
		`SELECT widget_identifier, widget_description FROM widget_catalog WHERE widget_identifier > 100 AND active ORDER BY 1;`,
		`SELECT widget_identifier, widget_description
FROM widget_catalog
WHERE widget_identifier > 100 AND active
ORDER BY 1;`);

	/* options: indent and width, from .pglens.json or the command line */
	{
		const q = `SELECT widget_identifier, widget_description FROM widget_catalog WHERE widget_identifier > 100;`;
		const wide = format(q, formatOptions({ width: 120 })).text;
		check(wide === q, 'width 120: a 96-column query stays on one line', wide);
		const body = `CREATE FUNCTION f() RETURNS INT AS $$\nBEGIN\nRETURN 1;\nEND;\n$$ LANGUAGE plpgsql;`;
		const four = format(body, formatOptions({ indent: 4 })).text;
		check(four.includes('\n    RETURN 1;\n'), 'indent 4: four spaces a level', four);
		const bad = formatOptions({ indent: 0, width: 'wide' });
		check(bad.indent === 2 && bad.width === 80, 'options out of range or not whole numbers fall back to the defaults', bad);
	}

	/* the check: only whitespace and the case of unquoted words may change */
	check(equivalent('SELECT a - -1;', 'select A - -1;') === undefined, 'case and spacing are equivalent', null);
	check(equivalent('SELECT a - -1;', 'SELECT a--1;') !== undefined, 'joining - - into a comment is caught', null);
	check(equivalent(`SELECT 'A';`, `SELECT 'a';`) !== undefined, 'a changed string is caught', null);
	check(equivalent(`SELECT "A";`, `SELECT "a";`) !== undefined, 'a changed quoted identifier is caught', null);

	const unfinished = `SELECT a,\n  FROM (SELECT\nWHERE`;
	check(!format(unfinished).error, 'unfinished code formats without refusing', format(unfinished).error);

	console.log(`${pass} of ${pass + fail} passed`);
	process.exit(fail ? 1 : 0);
});
