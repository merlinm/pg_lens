# Using PG Lens in your editor

PG Lens is a standard language server (LSP) that runs on node over stdio.
Any editor with an LSP client can use it. Each one needs the same three
things:

1. **The command:** `node /path/to/pg_lens/server/out/server.js --stdio`
2. **Which files:** SQL (`.sql`), or your editor's PostgreSQL syntax.
3. **Optionally, manifests:** which files make up which database, in deploy
   order (see [DESIGN.md](DESIGN.md#projects-and-manifests)).

Sublime Text has been tested. The other sections follow each editor's
documented setup, but haven't been tried yet; corrections welcome.

## Build the server first

```bash
git clone --recurse-submodules https://github.com/merlinm/pg_lens.git
cd pg_lens
npm install
npm run compile
```

The grammar is a git submodule and compiles from source on install, so
you'll need a C compiler; see the [README](../README.md#install). After
pulling changes, run `git submodule update --init` and `npm install` if the
grammar moved, then `npm run compile`, then restart the server from your
editor.
The server logs its build time when it starts, which shows whether a
restart picked up the new build.

**Use the same node** to run the server as the one that ran `npm install`.
The server loads tree-sitter, a native module built for that node's version,
and another version fails to load it. An absolute path is safest: editors
started from a dock or launcher often don't see version managers like nvm.
Find yours with:

```bash
which node
```

## Manifests

Without configuration, every `.sql` file in the workspace is one database,
applied in path order. To split the workspace into databases, put a
`.pglens.json` at the workspace root:

```json
{ "manifests": ["etc/*.files.conf"] }
```

That works in every editor. If you'd rather not add a file to the repository,
pass the same object as the server's **initialization options**; each section
below shows where. `.pglens.json` takes precedence when both are present.

To check it took effect, look at the server's log: it should list one
project per manifest, for example
`indexed orchestrator (23 files), processor (43 files)`, not
`indexed workspace (...)`.

## Sublime Text

Needs the [LSP](https://packagecontrol.io/packages/LSP) package (tested with
2.16).

**The server.** Preferences → Package Settings → LSP → Settings, right-hand
pane:

```jsonc
{
  "clients": {
    "pg_lens": {
      "enabled": true,
      "command": [
        "/absolute/path/to/node",
        "/path/to/pg_lens/server/out/server.js",
        "--stdio"
      ],
      // source.pgsql: the "PostgreSQL Syntax Highlighting" package
      "selector": "source.pgsql | source.sql"
    }
  }
}
```

The command is an argument list, not a shell command: a redirect like
`2>/tmp/err` is passed to the server as an argument. Use **LSP: Toggle Log
Panel** to see the server's output.

**Manifests, per project.** To keep them out of the repository, put them in
a Sublime project file at the repository root, for example
`myrepo.sublime-project`, and open it with Project → Open Project:

```jsonc
{
  "folders": [{ "path": "." }],
  "settings": {
    "LSP": {
      "pg_lens": {
        "initializationOptions": { "manifests": ["etc/*.files.conf"] }
      }
    }
  }
}
```

To keep project files out of git without changing the repository's
`.gitignore`, add `*.sublime-project` and `*.sublime-workspace` to
`.git/info/exclude`.

**Go to definition.** Out of the box, F12 and Ctrl+click run Sublime's own
Goto Definition, which searches Sublime's symbol index, not the language
server. It can land in unrelated files: anything with a matching symbol name,
even minified JavaScript. Bind them to LSP instead.

In Settings → Key Bindings, add LSP's suggested F12 binding. The `context`
limits it to files whose server supports definitions:

```jsonc
{
  "keys": ["f12"],
  "command": "lsp_symbol_definition",
  "args": {"side_by_side": false, "force_group": true, "fallback": false, "group": -1},
  "context": [
    {"key": "lsp.session_with_capability", "operand": "definitionProvider"},
    {"key": "auto_complete_visible", "operand": false}
  ]
}
```

In Settings → Mouse Bindings, for Ctrl+click. Mouse bindings can't take a
`context`, so `fallback` keeps Sublime's own Goto Definition in files with no
language server:

```jsonc
[
  {
    "button": "button1",
    "count": 1,
    "modifiers": ["ctrl"],
    "press_command": "drag_select",
    "command": "lsp_symbol_definition",
    "args": {"side_by_side": false, "force_group": true, "fallback": true, "group": -1}
  }
]
```

**Highlighting.** PG Lens colours names by what they resolve to: schemas,
tables and views (and the aliases and CTEs that name them), types defined in
the workspace (composites, enums, domains), columns, functions, and PL/pgSQL
parameters and variables. A name it can't resolve
keeps your syntax package's colour, so an unexpectedly plain name is worth a
second look. It's off by default in Sublime's LSP package; turn it on in
Preferences → Package Settings → LSP → Settings:

```jsonc
{ "semantic_highlighting": true }
```

Each kind gets a standard scope that most colour schemes already colour,
plus `meta.semantic-token.<kind>.lsp` (and `.declaration` where a name is
defined) for schemes that want to be specific. To pick the scopes yourself,
add `semantic_tokens` to the `pg_lens` client, for example:

```jsonc
"semantic_tokens": {
  "class": "entity.name.class.lsp",      // tables, views, aliases, CTEs
  "property": "variable.other.member.lsp" // columns
}
```

The kinds are `namespace`, `class`, `type`, `function`, `property`,
`parameter` and `variable`, with the modifiers `declaration` and `defaultLibrary` (built-in
functions). **LSP: Show Scope Name** shows what a name got.

**Formatting.** **LSP: Format File** and **LSP: Format Selection** use PG
Lens. To format on save, add this to Preferences → Package Settings → LSP →
Settings:

```jsonc
{ "lsp_format_on_save": true }
```

## VS Code

The repository is a VS Code extension (`client/`) that starts the server
for you.

**From source**, for development: open the pg_lens folder in VS Code and press
F5. A second VS Code window opens with the extension loaded.

**Installed**, as a `.vsix`:

```bash
cd /path/to/pg_lens
npx @vscode/vsce package
```

Then run **Extensions: Install from VSIX...** and pick the file.

**Settings** (`settings.json`, user or workspace):

```jsonc
{
  // the node that ran npm install; VS Code's own runtime can't load the server's native module
  "pgLens.nodePath": "/absolute/path/to/node",
  // or use .pglens.json at the workspace root
  "pgLens.manifests": ["etc/*.files.conf"]
}
```

Restart the server after changing them: **Developer: Reload Window**.

## Neovim

Neovim 0.11 and later have the configuration built in. In `init.lua`:

```lua
vim.lsp.config('pg_lens', {
  cmd = { '/absolute/path/to/node', '/path/to/pg_lens/server/out/server.js', '--stdio' },
  filetypes = { 'sql' },
  root_markers = { '.pglens.json', '.git' },
  -- optional; .pglens.json takes precedence
  init_options = { manifests = { 'etc/*.files.conf' } },
})
vim.lsp.enable('pg_lens')
```

`root_markers` decides the workspace root, which is where `.pglens.json` and
manifest paths are looked up. Go to definition is `gd` if your config maps it
(`vim.lsp.buf.definition()`), hover is `K`, and completion needs a completion
plugin or `vim.lsp.completion.enable()`.

On Neovim 0.10 and earlier, use the same `cmd`, `filetypes` and
`init_options` with `vim.lsp.start()` in a `FileType sql` autocommand.

## Emacs

With Eglot (built in since Emacs 29):

```elisp
(with-eval-after-load 'eglot
  (add-to-list 'eglot-server-programs
               '(sql-mode . ("/absolute/path/to/node"
                             "/path/to/pg_lens/server/out/server.js" "--stdio"
                             ;; optional; .pglens.json takes precedence
                             :initializationOptions (:manifests ["etc/*.files.conf"])))))
```

Then `M-x eglot` in an SQL buffer, or add `eglot-ensure` to `sql-mode-hook`.
The workspace root is the project Emacs finds (`project.el`), usually the
git repository. Go to definition is `M-.`.

## Helix

In `~/.config/helix/languages.toml`, or `.helix/languages.toml` in the
repository:

```toml
[language-server.pg_lens]
command = "/absolute/path/to/node"
args = ["/path/to/pg_lens/server/out/server.js", "--stdio"]
# sent as initialization options; .pglens.json takes precedence
config = { manifests = ["etc/*.files.conf"] }

[[language]]
name = "sql"
language-servers = ["pg_lens"]
```

Check it with `hx --health sql`. Go to definition is `gd`.

## JetBrains IDEs

IntelliJ IDEA, DataGrip, PyCharm and the rest run third-party language servers
through the [LSP4IJ](https://plugins.jetbrains.com/plugin/23257-lsp4ij)
plugin:

1. Install LSP4IJ from the plugin marketplace.
2. Settings → Languages & Frameworks → Language Servers → **+**.
3. **Server:** name it `pg_lens`; command
   `/absolute/path/to/node /path/to/pg_lens/server/out/server.js --stdio`.
4. **Mappings:** a file name pattern `*.sql`, with language id `sql`.
5. **Configuration**, optional: initialization options
   `{ "manifests": ["etc/*.files.conf"] }`, or use `.pglens.json`.

The IDE's own SQL support stays active alongside it, so you may see two
sets of completions and inspections. That can be tuned in the IDE's SQL
settings.

## Zed

Zed only runs language servers that an extension registers, so PG Lens
needs a small Zed extension: a `extension.toml` declaring the language server
for SQL, and a few lines of Rust that return the command above. Nobody has
written one yet. Zed's extension documentation covers the steps under
"Language Server".

## Other editors

Any LSP client will do. Give it the command, SQL files, and if you like,
initialization options of `{ "manifests": [...] }`. The server supports:
- completion (lists are marked incomplete, so clients ask again as you
  type), go to definition (several locations for names defined in several
  schemas), and hover;
- semantic tokens: `namespace`, `class`, `type`, `function`, `property`,
  `parameter` and `variable`, with the modifiers `declaration` and
  `defaultLibrary`;
- signature help for function and procedure calls (on `(` and `,`), with
  `name =>` completion for named arguments;
- diagnostics both ways: pulled if the client supports it (LSP 3.17),
  otherwise pushed;
- formatting of a document or a range (see [FORMAT.md](FORMAT.md)).
