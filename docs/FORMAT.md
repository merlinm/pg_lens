# Formatting

PG Lens formats SQL and PL/pgSQL, in the editor and on the command line:

```bash
pglens format file.sql...           # in place
pglens format --check file.sql...   # change nothing; exit 1 if a file would change
pglens format --diff file.sql...    # print the lines that would change
pglens format --indent 4 --width 100 file.sql...
```

`pglens` is `server/out/cli.js` (run it with node, or `npm link` for the
command). In an editor it's the LSP formatting requests: format document,
format selection, and format on save where the editor offers it (see
[EDITORS.md](EDITORS.md)).

## Options

Two, in `.pglens.json` at the workspace root:

```json
{ "format": { "indent": 2, "width": 80 } }
```

- `indent`: spaces per indentation level, 1 to 8 (default 2).
- `width`: the line width, 40 to 400 (default 80). A query or call longer
  than this is split.

The editor reads them from the workspace's `.pglens.json`. The command line
reads the nearest `.pglens.json` above each file, and `--indent` and
`--width` override it. A value out of range, or not a whole number, falls
back to the default.

The rules themselves are built in: one style, these two settings.

## What it can change

Only whitespace, and the case of unquoted words. Before it returns anything,
the result must lex to the same tokens as the original: words compared
case-insensitively, comments with their whitespace collapsed, and everything
else exactly. If it doesn't, nothing is changed and the reason is reported.
Strings, quoted identifiers and dollar-quoted strings are never touched.
Function bodies (`CREATE FUNCTION ... AS $$`, `DO $$`) are formatted as SQL
or PL/pgSQL.

Line breaks are kept, except in queries (below) and that a trailing AND / OR
moves to the start of the next line. Formatting twice changes nothing.

## Philosophy

The style is compact, and its shape comes from the statement's structure.
The rules below follow from a few ideas.

**A statement has a driver and dependent clauses.** The driver is the
keyword that says what the statement does, together with whatever completes
it: `SELECT`, `INSERT INTO t`, `UPDATE t SET`, `DELETE FROM t`, and within a
query `JOIN t ON`. The clauses that depend on it (FROM, WHERE, GROUP BY,
ORDER BY, RETURNING, ...) start their own lines, level with the driver. What
a clause contains is one level in. You can find any clause by scanning down
the left edge.

```sql
UPDATE widget w SET
  status = 'done',
  finished = now()
FROM widget_batch b
WHERE
  b.batch_id = w.batch_id
  AND b.closed
  AND w.status IS DISTINCT FROM 'done'
RETURNING w.widget_id;
```

**Compact.** Indentation is two spaces, never tabs. Lines stay within 80
columns. Nothing is stretched out for its own sake: no padding to line up
columns of `=` or `AS`, and one space between words.

**Short things stay on one line.** A query, a WHERE, a JOIN or a function
call written on one line stays there if it fits in 80 columns. Breaking
something short only spreads it out.

```sql
SELECT w.widget_id, b.label FROM widget w WHERE w.status = 'done';
```

**One style or the other, never a mix.** Something either fits on one line
or gets one item per line. Conditions don't continue half on one line, half
on the next, and a call the formatter breaks gets one argument per line
(a call you've already split is yours, and left alone). When a query is
written over several lines, every clause gets its own line. Each part
decides for itself, so a short subquery can stay on one line inside a split
query.

```sql
SELECT
  w.widget_id,
  b.label
FROM widget w
JOIN widget_batch b ON b.batch_id = w.batch_id
WHERE w.status = 'done' AND b.closed
UNION ALL SELECT widget_id, NULL
FROM widget_archive;
```

**Connectives lead.** AND and OR start their lines, so you can read a
condition's logic down the left edge, and dropping or adding a condition
touches one line. `UNION ALL` starts its line and keeps its SELECT with it.

**Words show what they are.** Keywords and built-in types are upper case.
Names are left exactly as written. The case of a word tells you whether
it's SQL or yours.

**Some choices belong to the developer.** Where a line break carries
meaning the formatter can't see, it leaves the break alone. Split string
literals keep their places, and COALESCE keeps the breaks it was written
with. When a rule's result is worse than what's written more often than
it's better, the rule doesn't apply there.

**Formatting never changes the code.** Only whitespace and the case of
unquoted words change, and every result is checked against the original
before it's used. Formatting twice gives the same result as formatting
once. So it's safe to run on save, and a diff of a formatted file shows
only real changes.

## The style

There is one style for now (indentation shown at the default, two spaces):

- **Case:** keywords and built-in types upper case; identifiers and function
  names as written; `true` / `false` lower case, `NULL` upper case. Whether a
  word is a keyword comes from the parse, so a column named `type` or `key`
  stays as it is.
- **Spacing:** one space after a comma; one around `=`, `:=`, `<>`, `<=`,
  `||` and the other comparisons; none inside parentheses or around `::`,
  `->` and `->>`; no runs of spaces, and no trailing whitespace.
- **Statements:** clause keywords (SELECT, FROM, JOIN, WHERE, GROUP BY, ...)
  are level with the statement. What follows them is one level in, and AND /
  OR start their lines at that level. A line continuing an item is one more
  level in.
- **Parentheses:** contents one level in from the line the `(` is on; a `)`
  starting a line is level with that line. A `(` alone on a line (after FROM,
  CREATE TABLE, `WITH x AS`) is level with the line before it.
- **CASE:** WHEN and ELSE one level under CASE, a THEN on its own line one
  level under its WHEN, END level with CASE.
- **CTEs:** each level with WITH, its query one level in.
- **Functions:** parameters one level in; an SQL body one level in from
  `$$`; PL/pgSQL `DECLARE`, `BEGIN` and `END` level with `CREATE`, and
  statements one level under BEGIN, THEN, ELSE and LOOP.
- **Comments** on their own line take the indentation of the code after
  them. A block comment moves as a whole.
- **Line breaks in queries:** a statement's driver keeps what completes it
  (`UPDATE foo SET`, `INSERT INTO foo`, `JOIN foo ON`); dependent clauses
  each start a line. A query written on one line stays on one line if it
  fits the width (80 columns). A query already written over several lines,
  or one too long for the width, puts each clause on its own line: FROM,
  JOIN, WHERE, GROUP BY, ORDER BY, HAVING, WINDOW, UNION, RETURNING, ON
  CONFLICT. The SELECT after UNION [ALL] stays on its line. The conditions
  of a WHERE or HAVING stay on its line if written that way and they fit;
  otherwise they go one per line, AND / OR leading. It's one style or the
  other, never a mix. Each subquery decides for itself.
- **Long lines and function calls:** a line longer than the width breaks
  its outermost function call that is whole on the line, after the `(` and
  after each comma: arguments one per line, one level in, the `)` on the
  last. An argument still too long breaks its own outermost call. A call
  already split is left alone, and so is a query in parentheses (the query
  rules apply) and COALESCE (its breaks are the developer's choice). A
  one-argument call breaks only when it's the outermost and its argument is
  more than a word.
- **Split string literals** are left as written, moving only with the line
  before them.

Not done yet: breaking long expressions other than queries and calls, and
other styles.

## How it works

`server/src/core/format.ts` runs seven passes, each a list of edits tagged
with the rule that made it: AND / OR placement, case, spacing, line breaks
in queries, wrapping long lines at function calls, indentation and trailing
whitespace. Since a line break can change what fits, the result is
formatted again until it settles. Indentation follows a stack of open constructs
(statements, clauses, parentheses, CASE, PL/pgSQL blocks), driven by tokens
rather than the parse tree, so unfinished code still formats. Keywords are
told from identifiers with tree-sitter where it parses cleanly, and from
keyword lists elsewhere (PL/pgSQL, function headers).

The rule tags make it practical to compare the formatter with an existing
codebase: run it over every file and group the changed lines by rule. Each
group is either a rule to change or an inconsistency in the code.
