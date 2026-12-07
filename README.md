# PG Lens

**A PostgreSQL language server that reads your SQL, not your database.**

![PG Lens completing the columns of a temp table created earlier in the same function](docs/demo.gif)

PG Lens builds its picture of your schema by reading the `.sql` files in
your workspace: tables, views, types, functions, and the tables your
functions create as they run. It answers completion, go to definition,
hover, signature help and diagnostics from that, as you type, with no
database connection.

## Why

- **No connection, nothing to secure.** There are no credentials to
  configure and no server to keep running. It works on a laptop, on a plane,
  and on code for databases you can't or shouldn't reach, production among
  them.
- **It knows what doesn't exist yet.** A temp table created two lines up, a
  CTE, a column added by the migration you're writing: none of these are in
  any database while you're editing. They're in the code, so PG Lens sees
  them.
- **It works on half-written code.** A tolerant parser (tree-sitter) keeps
  completion going in unfinished statements. Syntax errors come from
  PostgreSQL's own parser, one statement at a time, so one mistake doesn't
  hide the rest of the file.
- **PL/pgSQL is a first-class citizen.** Parameters, `DECLARE` variables,
  record fields from `FOR` loops and `SELECT INTO`, `PERFORM`, `RETURN
  QUERY`, and functions inside `DO` blocks. In a trigger function, `NEW`
  and `OLD` are rows of the table `CREATE TRIGGER` attaches it to.
- **One catalog per database.** A project with several databases can list
  each one's files in a manifest, in deploy order. Each file then sees only
  what its own database defines, not everything in the repository.
- **It understands the adapter pattern.** When several schemas define the
  same name and `search_path` picks one at run time (`acme.v_invoice`,
  `globex.v_invoice`, ...), completion offers every column, each tagged with
  the schemas that provide it. A column no schema provides is flagged as a
  typo.

## What it does

- **Completion:** columns through aliases, CTEs, subqueries, views (resolved
  from their queries), function and aggregate results, composite types and
  `(expr).field`; variables and
  record fields; schema-qualified names; named arguments (`name => `).
- **Semantic highlighting:** names coloured by what they resolve to
  (tables, types, columns, functions, PL/pgSQL variables and parameters), so a name
  that resolves to nothing stands out.
- **Formatting**, in the editor (format document, format selection, format on
  save) and on the command line (`pglens format`). It changes only
  whitespace and the case of unquoted words, and checks that before saving
  anything. There is one style for now; see [docs/FORMAT.md](docs/FORMAT.md).
- **Signature help** for function and procedure calls, with overloads.
- **Go to definition and hover.** A column goes to where it's defined; an
  alias goes to what it names, and from there to its `CREATE`.
- **Find references**, across the project's files, by resolving each use the
  way go to definition does: two tables' `id` columns, or a column and a
  PL/pgSQL variable of the same name, are kept apart, and comments and
  strings don't count.
- **Outline and workspace symbols:** tables, views and types with their
  columns, and functions and procedures, with the temp tables a function
  creates under it; workspace symbols search every definition in the
  project by name.
- **Folding** of statements, parenthesized lists, PL/pgSQL blocks (`BEGIN`,
  `IF`, `LOOP`, `CASE`) and comments.
- **Diagnostics:**
  - syntax errors, from PostgreSQL's parser;
  - relations not defined anywhere in the workspace, as hints;
  - columns no provider of a multi-schema name has, as warnings.

See [docs/DESIGN.md](docs/DESIGN.md) for how it works and what's not done
yet.

## Install

PG Lens runs on [Node.js](https://nodejs.org/) (developed on Node 24).
Build it from source:

```bash
git clone --recurse-submodules https://github.com/merlinm/pg_lens.git
cd pg_lens
npm install
npm run compile
```

The SQL grammar is a git submodule (`tree-sitter-sql/`, from
[merlinm/tree-sitter-sql](https://github.com/merlinm/tree-sitter-sql)), so
grammar fixes and the code that relies on them are versioned together. If
you cloned without `--recurse-submodules`, fetch it with
`git submodule update --init`, and run that again after pulling changes
that move it.

`npm install` also installs the client's and the server's dependencies, and
builds the grammar from source: it generates the parser with
[tree-sitter-cli](https://www.npmjs.com/package/tree-sitter-cli) (fetched by
`npx`) and compiles it, so it needs a C compiler (on macOS, the Xcode
command line tools). The server is then `server/out/server.js`, started with
`--stdio`.

Then set up your editor: [docs/EDITORS.md](docs/EDITORS.md) covers Sublime
Text, VS Code, Neovim, Emacs, Helix, JetBrains IDEs and Zed.

**Run the server with the same node that ran `npm install`.** The parser is a
native module built for that node's version, and another version can't load
it. Give your editor an absolute path (`which node`), since editors started
from a dock or launcher often don't see version managers like nvm.

## Configuration

None is needed: by default, every `.sql` file in the workspace is one
database, applied in path order.

If your workspace holds several databases, or files must apply in a
particular order, list them in **manifests**. A manifest is a text file with
one SQL file path per line, in deploy order. Paths are relative to the
workspace root (or else to the manifest), and `#` starts a comment:

```
# etc/orders.files.conf
lib/shared.sql
src/orders/schema.sql
src/orders/functions.sql
```

Then point PG Lens at them in `.pglens.json` at the workspace root. A `*` in
the last part of a path matches several manifests:

```json
{ "manifests": ["etc/*.files.conf"] }
```

Each manifest becomes its own project, with its own catalog. A file listed
in several (a shared library) is in each of them. A `.sql` file no manifest
lists is treated as scratch work: it sees the project whose files sit
nearest to it, and its own definitions never leak into that project.

**Foreign tables.** A project that imports another's tables with
`IMPORT FOREIGN SCHEMA ... FROM SERVER s` gets them, with their real columns,
from the project named `s`. PG Lens reads these statements in code and in
the string literals dynamic SQL is built from. Where a server's name isn't
the project's, map it with `servers`. Where no readable statement exists
(the statement is built from variables, or the import is done outside the
code), list the tables with `imports`:

```json
{
  "manifests": ["etc/*.files.conf"],
  "servers": { "orders_link": "orders" },
  "imports": { "billing": { "orders": ["customer", "sales.*"] } }
}
```

The same object can be passed as the server's **initialization options**
instead, if you'd rather not add a file to the repository; `.pglens.json`
takes precedence. Each editor's section of [docs/EDITORS.md](docs/EDITORS.md)
shows where. In VS Code, use the `pgLens.manifests` setting.

| Where | Setting | Meaning |
| --- | --- | --- |
| `.pglens.json` or initialization options | `manifests` | Manifest paths or patterns, relative to the workspace root. |
| `.pglens.json` or initialization options | `servers` | Foreign server name → the project it reaches, where they differ. |
| `.pglens.json` or initialization options | `imports` | Project → { source project → tables (`name`, `schema.name`, `schema.*`) } it imports where no statement says so. |
| `.pglens.json` or initialization options | `format` | `{ "indent": 2, "width": 80 }`: spaces per indentation level (1 to 8) and line width (40 to 400) for the formatter. |
| VS Code | `pgLens.manifests` | The same, from VS Code settings. |
| VS Code | `pgLens.nodePath` | The node that runs the server: the one that ran `npm install`. |

The server's log shows what it found. With manifests, it lists one project
each, for example `indexed orders (12 files), billing (30 files)`.

## Development

```bash
npm run compile
node server/out/test/core.test.js
node server/out/test/providers.test.js
node server/out/test/workspace.test.js
node server/out/test/format.test.js
node server/out/test/outline.test.js
```

The demo above is recorded from the real server: `docs/demo/record.js`
types into `docs/demo/workspace/` over LSP and saves what completion
returns, then `docs/demo/render.js` draws the frames (Chrome and ffmpeg
needed).

## Credits

Parsing uses the tree-sitter SQL grammar by
[@DerekStride](https://github.com/DerekStride/tree-sitter-sql), by way of
[maximjov/tree-sitter-sql](https://github.com/maximjov/tree-sitter-sql), as
forked at [merlinm/tree-sitter-sql](https://github.com/merlinm/tree-sitter-sql), and
PostgreSQL's own parser through
[libpg-query](https://www.npmjs.com/package/libpg-query).
