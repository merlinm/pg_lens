# PG Lens design (rough version)

PG Lens is a language server for PostgreSQL that never connects to a
database. The repository is the source of truth for the schema: the server
reads every `.sql` file in the workspace and answers from what they define.
That means it works on a fresh clone, in CI, and on a branch whose tables
don't exist anywhere yet, and it needs no credentials.

## Objectives

In order of importance:

1. **PL/pgSQL is a first-class citizen.** Most SQL in a database-heavy
   codebase lives inside function bodies, so the server understands blocks,
   variables, parameters, `FOR` loop records, `SELECT ... INTO` and
   `%ROWTYPE`, not just plain SQL.
2. **Scope resolution on unfinished code.** `WITH foo AS (...) SELECT f.|
   FROM foo f` completes to `foo`'s columns, while you type.
3. **The schema comes from the files**, applied in order, including DDL
   inside functions and `DO` blocks.
4. **psql scripts are normal input**: `\set`, `:var`, `:'var'`, `\gset` and
   dollar quoting don't break anything.

## Layout

All of it is in `server/src/core/`, with no editor or database dependency:

| File | Does |
|---|---|
| `lexer.ts` | Tolerant tokenizer: strings, `E''`, quoted identifiers, dollar quotes, nested comments, psql meta commands and variables. Offsets are document offsets. |
| `splitter.ts` | Splits a document into statements the way psql does, and masks psql syntax with same-length SQL so offsets never move. |
| `plpgsql.ts` | Function headers (all argument forms, `RETURNS TABLE`, `OUT`), and a recursive-descent reader for PL/pgSQL bodies that records variables with where they're visible, and the spans of embedded SQL and expressions. |
| `indexer.ts` | One file's definitions: tables, views, composite types, sequences, partitions, `LIKE`, `ALTER TABLE ADD COLUMN`, functions, and DDL inside function and `DO` bodies. Token based. |
| `catalog.ts` | Every file's index merged, in file order, with lazy column resolution for views and `CREATE TABLE ... AS`. Builds provider sets for names several schemas define. A catalog can sit on top of another (scratch files). |
| `workspace.ts` | Which files make up which database: one project per manifest, or the whole workspace. |
| `builtins.ts` | A placeholder for the `pg_catalog` snapshot (see below). |
| `scope.ts` | Scope over a tree-sitter tree: bindings visible at a node (FROM items, aliases, CTEs, subqueries, set-returning functions, UPDATE/INSERT/DELETE targets), and a query's output columns. |
| `document.ts` | One open document: its statements, routines (including functions nested in `DO` blocks), and what's in scope at an offset. |
| `syntax.ts` | Syntax errors from PostgreSQL's parser, per statement and per PL/pgSQL body. |
| `features.ts` | Completion, signature help, definition, hover and diagnostics, built on the above. |

`server.ts` is a thin LSP layer over `core/`. It caches each document's
diagnostics per document version and catalog generation; the generation
only moves when what a file defines changes, so typing inside a function
body leaves the other open documents' diagnostics cached.

## Three parsers, each where it's strong

Tree-sitter parses SQL statements well and tolerates errors, but its grammar
doesn't cover PL/pgSQL control flow, and it trips on some DDL (`CONSTRAINT`
clauses, `name OUT type` arguments). So:

- **Token-level readers** handle statement splitting, DDL, function headers
  and PL/pgSQL bodies. They never fail, and anything left open runs to the end
  of the input.
- **Tree-sitter** parses one SQL statement or expression at a time: a
  top-level statement, or a fragment cut out of a function body. It's used for
  completion, scope, definition and hover, which have to work on code that
  doesn't parse yet.
- **PostgreSQL's own parser** (libpg_query, PostgreSQL 18, as WebAssembly)
  reports syntax errors. It stops at the first error, so it's only given
  one piece at a time: each top-level
  statement, then each SQL statement in a body, then each PL/pgSQL body as a
  whole for control flow (`END IFF`). One typo costs one statement, and the
  rest of the file is still checked. On a production codebase of about 180
  files, tree-sitter still flags about 1% of the SQL in function bodies that
  is fine; the real parser flags none, and the six errors it reports across
  180 files are all real.

Fragments are parsed with small masks that keep offsets intact: `PERFORM`
becomes `SELECT `, a `SELECT ... INTO x` clause becomes spaces, `CREATE TEMP
TABLE x AS` becomes spaces, and expressions are parsed as `SELECT <expr>`.

**Completion on unfinished code** uses a placeholder identifier. The word
being typed is replaced with `pglens__cursor`, so `SELECT f. FROM foo f`
parses as `SELECT f.pglens__cursor FROM foo f`, a complete statement. Scope is
then resolved from the placeholder's node outward. This is what makes the
headline example work, and it needs no special-casing per clause.

## Projects and manifests

By default every `.sql` file in the workspace is one project, applied in path
order. A project can instead list its files in manifests: one path per line,
in deploy order, `#` comments allowed. Configure them in `.pglens.json` at the
workspace root, which works in any editor:

```json
{ "manifests": ["etc/*.files.conf"] }
```

or in the editor's `initializationOptions` for the server, with the same
shape. Then:

- **Each manifest is its own database**, with its own catalog. A processor
  query can't resolve an orchestrator-only table, and is told so.
- **Files apply in manifest order**, so `ALTER TABLE` and redefinitions land
  the way deploys apply them.
- **A file listed by several manifests**, such as a shared library, is in
  each of them. An open file resolves against the first of its projects.
- **A file no manifest lists is scratch.** It resolves against the project
  whose files sit nearest to it in the tree, through a catalog of its own on
  top of that project's. Its definitions help itself, but never leak into
  the project.
- **Hover names the project** a name resolved in, or `scratch, over
  processor`.
- **Changing a manifest or `.pglens.json` re-indexes everything**, where the
  editor reports file changes.
- **Foreign tables cross projects.** `IMPORT FOREIGN SCHEMA remote [LIMIT TO
  | EXCEPT (...)] FROM SERVER s INTO local` brings the named tables of the
  project called `s` (or the one `servers` maps it to) into this project's
  catalog, with their columns and their definitions' locations, so go to
  definition lands in the other database's files. Statements are found in
  code and inside string literals, adjacent literals joined, since dynamic
  SQL is where they usually are; a statement built from variables can't be
  read, and `imports` in the configuration covers it. An import is redone
  only when the project it reads from defines something new.

## Scope

Bindings are collected from the cursor's node outward, so inner queries see
outer ones (correlated subqueries), and the innermost binding of a name wins.
CTEs are visible from the statement that defines them inward. A CTE body
doesn't see its statement's FROM.

In function bodies, the variables come first: parameters (also as `$n`, and
as `function_name.param`), `DECLARE` variables per block, and `FOR` loop
variables for the loop's extent. A record variable gets its columns from:
- its `FOR r IN <query>` loop;
- the last `SELECT ... INTO r` before the cursor;
- or its declared type (a table, view or composite type, with or without
  `%ROWTYPE`).

Tables created earlier in the same function (`CREATE TEMP TABLE x AS ...`)
shadow the workspace catalog, so two functions can each have their own
`tmp_incoming`.

## Semantic highlighting

Semantic tokens use the same resolution, applied to every name in the file
instead of the one under the cursor: each statement is parsed once, and
each name is coloured by what it resolves to (schema, relation, type,
column, function, parameter, variable). Types are the workspace's own
(composites, enums, domains, ranges); built-in type names are keywords the
editor's syntax already colours. Names that resolve to nothing get no token,
so they keep the editor's own syntax colour; that's deliberate, as an
unresolved name isn't proof of an error. Definitions (`CREATE TABLE` names
and columns, aliases, CTEs, output column aliases, `DECLARE`d variables)
carry the `declaration` modifier. PL/pgSQL parameters and variables are found
from the body's tokens, so they're coloured in control flow and assignments
too, not just inside SQL.

Scope answers are memoized per statement (bindings per enclosing node,
subquery and CTE columns), which matters here: a large statement can have
hundreds of names that each see the same FROM.

## Provider sets (the adapter pattern)

Some code reads one unqualified name that several schemas define, and lets
`search_path` pick one at run time. A typical case: each vendor's schema
adapts a proprietary dataset to a standard shape through views
(`acme.v_invoice`, `globex.v_invoice`, ...), and generic code reads
`v_invoice` after `SET LOCAL search_path = public, <vendor>`. The views are
the contract; each schema is a provider.

The pattern is rare, but where it's used it's foundational. Static reading
can't know which provider a run will get, so PG Lens doesn't guess. Every
definition in the project is in scope, and the answer covers all of them:

- **Lookup.** An unqualified name resolves to `public`'s definition if there
  is one, since it's first on the path, or to the only one. Otherwise it
  resolves to a **provider set**: the union of every schema's definition,
  each column tagged with the schemas that provide it. A qualified name is
  always just that schema's definition.
- **Completion** offers every column, the ones all providers have first,
  with the providers beside each (`all 8`, or `acme, globex`).
- **Hover** names the providers that have the column.
- **Go to definition** offers each provider, or each that has the column.
- **A column no provider has** is a warning at the use: a typo, almost
  surely, since every provider's columns are known. For `alias.column`,
  that's certain. A bare column is flagged only when nothing else in reach
  has it, every relation in reach is known, and it isn't a variable or an
  output alias. A column only some providers have is not flagged at the
  use: code often runs only for the providers that have it.
- **Discrepancies between providers** are information-level notes. They're
  facts about the files, not verdicts; whether one is harmless or serious
  depends on the situation, which only the developer knows.
  - At a definition: a view that lacks columns most of its fellow providers
    have. That's an adapter that's behind, or a different thing that shares
    the name. It's said where it can be fixed, renamed or accepted. Only
    views count: raw tables that share a name, like each vendor's own
    `customer`, aren't a contract.

An outlier, such as a reporting schema's own `v_invoice`, shows up as one
provider among the rest, labelled. Whether to accept it, rename it, or narrow a caller's
`search_path` is the developer's call.

Not yet: reading a static `SET search_path` or a function's `SET` clause to
narrow the set where the code states it, and comparing column types across
providers.

## Measured on a real codebase

These are rough-version numbers, on a production codebase of 179 files and
6.7 MB of SQL, mostly PL/pgSQL, split into three databases by manifests:

- **Indexing:** about 0.35 s, finding 456 relations and 3,172 functions.
- **Diagnostics:** about 2.4 s for every file, covering 3,558 routines. That's
  6 syntax errors, all real, and no false ones.
- **Semantic tokens:** at most about 0.16 s for the largest file (100 KB),
  about 1.1 s for all 73 manifest files; cached per document version.
- **False hints:** 27 "not defined in the workspace" hints, nearly all for
  a schema the workspace really doesn't define.
- **Completion benchmark:** take every `alias.member` reference inside a
  function body, delete everything after the dot, and ask for completions.
  The original member is offered **1,006 of 1,204 times (84%)**, up from
  917 before provider sets and 952 before the grammar fixes below.
- **Provider discrepancies:** real ones, in adapter views that had fallen
  behind their siblings (a missing column, or an unaliased source column
  where the others use the standard name).

Most of the misses are:
- **Grammar gaps**, fewer now: the fork at
  [merlinm/tree-sitter-sql](https://github.com/merlinm/tree-sitter-sql) adds
  PostgreSQL's `DISTINCT ON`, `ON CONFLICT` targets, named arguments,
  `DELETE` aliases and `USING`, `(expr).field`, `extract`/`substring`/`trim`
  with `FROM`, `WITH ORDINALITY`, column definition lists, row locking,
  `AT TIME ZONE`, `HAVING` without `GROUP BY`, and an empty select list.
  What's left is rarer: `XMLSERIALIZE`, `JSON_TABLE`/`XMLTABLE` `COLUMNS`,
  and a few operator and parameter shapes.
- **Dynamic SQL** (`EXECUTE format(...)`): out of reach by design.

## Not done yet

- **The `pg_catalog` snapshot.** Built-in functions, types, operators and
  casts, extracted once per PostgreSQL major version and shipped as data.
  It's needed for types of expressions and for signature help on built-ins. `builtins.ts`
  lists a handful of set-returning functions to show where it fits.
- **Other kinds of project layout**, such as a migrations folder ordered by
  file name, which needs no manifest but isn't path order either.
- **Types of expressions**, so `SELECT x + 1 AS y` knows `y`'s type. That
  depends on the snapshot.
- **`NEW`/`OLD` in trigger functions**, which need to know the trigger's
  table.
- **Incremental work.** Each request re-parses its fragment, and an edited
  document's diagnostics re-read every routine in it (about 70 ms for a
  3,200-line file). Caching per routine would be the next step.
- **Tests.** `core.test.ts` (50 cases: completion, definitions, signature
  help, syntax and other diagnostics, PL/pgSQL scope, partial code),
  `providers.test.ts` (provider sets) and `workspace.test.ts` (manifests).
  They should grow with every bug found on real code.

## Running the tests

```bash
npm run compile && node server/out/test/core.test.js && node server/out/test/providers.test.js && node server/out/test/workspace.test.js
```
