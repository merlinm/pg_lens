/* PG Lens language server: purely syntactic, no database connection.
 *
 * On start it indexes the workspace into in-memory catalogs: one per
 * manifest if .pglens.json (or initializationOptions) names manifests, else
 * one for every .sql file (core/workspace.ts).  Open documents and
 * watched-file events keep them current.  Completion, go to definition,
 * hover and diagnostics are answered from those catalogs and the scope model
 * in core/.
 */
import {
	createConnection,
	TextDocuments,
	Diagnostic,
	DiagnosticSeverity,
	ProposedFeatures,
	InitializeParams,
	CompletionItem,
	CompletionItemKind,
	CompletionList,
	TextDocumentSyncKind,
	InitializeResult,
	DocumentDiagnosticReportKind,
	type DocumentDiagnosticReport,
	SemanticTokensBuilder,
	FileChangeType,
	DidChangeWatchedFilesNotification,
	Location,
	Hover,
	MarkupKind,
	SignatureHelp,
	TextEdit,
	DocumentFormattingParams,
	DocumentRangeFormattingParams,
	DocumentSymbol,
	SymbolKind,
	SymbolInformation,
	FoldingRange,
	FoldingRangeKind,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { fileURLToPath, pathToFileURL } from 'url';
import * as fs from 'fs';
import * as path from 'path';


import { DocumentModel } from './core/document';
import { Features, ItemKind, SemanticToken, TOKEN_MODIFIERS, TOKEN_TYPES } from './core/features';
import { Loc } from './core/model';
import { syntaxReady } from './core/syntax';
import { FormatOptions, format, formatOptions, lineHunks } from './core/format';
import { FileSystem, Workspace, WorkspaceConfig } from './core/workspace';
import { documentSymbols, foldingRanges, OutlineKind, OutlineSymbol } from './core/outline';
import { findReferences, ReferenceFile } from './core/references';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

const legend = { tokenTypes: [...TOKEN_TYPES], tokenModifiers: [...TOKEN_MODIFIERS] };

/** an error in a request handler, for the client's log */
function log(message: string): void {
	connection.console.error(message);
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'out', 'dist', 'build', 'target']);
const MAX_FILE_BYTES = 5 * 1024 * 1024;
let workspaceRoots: string[] = [];
/* clients without pull diagnostics (LSP 3.17) get them pushed */
let pullDiagnostics = false;
let refreshDiagnostics = false;

/* parsed documents, by uri and version */
const models = new Map<string, { version: number; model: DocumentModel }>();

function modelFor(doc: TextDocument): DocumentModel {
	const cached = models.get(doc.uri);
	if (cached && cached.version === doc.version) return cached.model;
	const model = new DocumentModel(doc.uri, doc.getText());
	models.set(doc.uri, { version: doc.version, model });
	return model;
}

const nodeFs: FileSystem = {
	read(file) {
		try {
			if (fs.statSync(file).size > MAX_FILE_BYTES) return undefined;
			return fs.readFileSync(file, 'utf8');
		} catch { return undefined; }
	},
	exists(file) { return fs.existsSync(file); },
	sqlFiles(root) { const out: string[] = []; scan(root, out); return out; },
	list(dir) { try { return fs.readdirSync(dir); } catch { return []; } },
};

const workspace = new Workspace(nodeFs);
/* manifests from the client (initializationOptions), if any */
let clientConfig: WorkspaceConfig = {};
/* the formatter's options, from the configuration */
let formatConfig: FormatOptions = formatOptions(undefined);
let canWatch = false;

/** what a document resolves against */
function featuresOf(doc: TextDocument): Features {
	return workspace.featuresFor(doc.uri, doc.getText()).features;
}

function scan(dir: string, out: string[]): void {
	let entries: fs.Dirent[];
	try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
	for (const e of entries) {
		if (e.isDirectory()) {
			if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) scan(path.join(dir, e.name), out);
		} else if (e.name.endsWith('.sql')) {
			out.push(path.join(dir, e.name));
		}
	}
}

/**
 * Configuration: .pglens.json at the workspace root (any editor), else the
 * client's initializationOptions, e.g.
 *   { "manifests": ["etc/*.files.conf"], "format": { "indent": 2, "width": 80 } }
 */
function readConfig(): WorkspaceConfig {
	for (const root of workspaceRoots) {
		const f = path.join(root, '.pglens.json');
		try {
			return JSON.parse(fs.readFileSync(f, 'utf8')) as WorkspaceConfig;
		} catch (e) {
			if (fs.existsSync(f)) connection.console.error(`PG Lens: can't read ${f}: ${e}`);
		}
	}
	return clientConfig;
}

function indexWorkspace(): void {
	const started = Date.now();
	models.clear();
	const config = readConfig();
	formatConfig = formatOptions(config.format);
	workspace.load(workspaceRoots, config, uri => documents.get(uri)?.getText());
	/* new catalogs count generations from scratch: nothing cached against the old ones holds */
	diagnosticCache.clear();
	tokenCache.clear();
	const summary = workspace.projects
		.map(p => `${p.name} (${p.manifest ? p.files.length : p.catalog.fileCount()} files)`).join(', ');
	/* the build time: after a rebuild, a restarted server shows a new one */
	let built = '';
	try { built = `, built ${fs.statSync(__filename).mtime.toISOString()}`; } catch { /* no stamp */ }
	connection.console.log(`PG Lens: indexed ${summary} in ${Date.now() - started} ms${built}`);
}

function isConfigFile(uri: string): boolean {
	return uri.endsWith('/.pglens.json') || workspace.isManifest(uri);
}

connection.onInitialize(async (params: InitializeParams) => {
	await syntaxReady;
	pullDiagnostics = !!params.capabilities.textDocument?.diagnostic;
	refreshDiagnostics = !!params.capabilities.workspace?.diagnostics?.refreshSupport;
	clientConfig = (params.initializationOptions ?? {}) as WorkspaceConfig;
	canWatch = !!params.capabilities.workspace?.didChangeWatchedFiles?.dynamicRegistration;
	workspaceRoots = (params.workspaceFolders ?? []).map(f => fileURLToPath(f.uri));
	if (!workspaceRoots.length && params.rootUri) workspaceRoots = [fileURLToPath(params.rootUri)];
	const result: InitializeResult = {
		capabilities: {
			textDocumentSync: TextDocumentSyncKind.Incremental,
			completionProvider: { triggerCharacters: ['.', ' ', '(', ','] },
			definitionProvider: true,
			hoverProvider: true,
			signatureHelpProvider: { triggerCharacters: ['(', ','], retriggerCharacters: [')'] },
			...(pullDiagnostics ? { diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false } } : {}),
			semanticTokensProvider: { legend, full: true },
			documentFormattingProvider: true,
			documentRangeFormattingProvider: true,
			documentSymbolProvider: true,
			workspaceSymbolProvider: true,
			foldingRangeProvider: true,
			referencesProvider: true,
		},
	};
	return result;
});

function refresh(): void {
	if (pullDiagnostics) {
		if (refreshDiagnostics) void connection.languages.diagnostics.refresh();
		return;
	}
	for (const doc of documents.all()) schedulePush(doc);
}

const pushTimers = new Map<string, NodeJS.Timeout>();

function schedulePush(doc: TextDocument): void {
	clearTimeout(pushTimers.get(doc.uri));
	pushTimers.set(doc.uri, setTimeout(() => {
		pushTimers.delete(doc.uri);
		const current = documents.get(doc.uri);
		if (current) void connection.sendDiagnostics({ uri: current.uri, diagnostics: diagnosticsFor(current) });
	}, 300));
}

connection.onInitialized(() => {
	indexWorkspace();
	refresh();
	/* SQL files, manifests and .pglens.json changing outside the editor */
	if (canWatch) {
		void connection.client.register(DidChangeWatchedFilesNotification.type, {
			watchers: [{ globPattern: '**/*.sql' }, { globPattern: '**/.pglens.json' }, { globPattern: '**/*.conf' }],
		});
	}
});

/* files changed outside the editor */
connection.onDidChangeWatchedFiles(change => {
	if (change.changes.some(c => isConfigFile(c.uri))) {
		indexWorkspace();
		refresh();
		return;
	}
	for (const c of change.changes) {
		if (documents.get(c.uri) || !c.uri.endsWith('.sql')) continue;
		const text = c.type === FileChangeType.Deleted ? undefined : nodeFs.read(fileURLToPath(c.uri));
		if (text === undefined) workspace.remove(c.uri);
		else workspace.update(c.uri, text);
	}
	refresh();
});

documents.onDidChangeContent(e => {
	workspace.update(e.document.uri, e.document.getText());
	if (!pullDiagnostics) schedulePush(e.document);
});

documents.onDidClose(e => {
	models.delete(e.document.uri);
	diagnosticCache.delete(e.document.uri);
	tokenCache.delete(e.document.uri);
	workspace.closeScratch(e.document.uri);
	/* fall back to what's on disk */
	const text = nodeFs.read(fileURLToPath(e.document.uri));
	if (text === undefined) workspace.remove(e.document.uri);
	else workspace.update(e.document.uri, text);
});

const KIND: Record<ItemKind, CompletionItemKind> = {
	column: CompletionItemKind.Field,
	table: CompletionItemKind.Class,
	view: CompletionItemKind.Interface,
	type: CompletionItemKind.Struct,
	cte: CompletionItemKind.Class,
	alias: CompletionItemKind.Reference,
	variable: CompletionItemKind.Variable,
	function: CompletionItemKind.Function,
	schema: CompletionItemKind.Module,
	parameter: CompletionItemKind.Property,
};

/*
 * Every list is marked incomplete, so the editor asks again as you type
 * rather than filtering the list it has.  What's valid changes with the
 * typing itself: after `l` it's every name in scope, after `l.` only l's
 * columns, and a client filtering the first list keeps qualified function
 * names (aws_lambda.invoke) that fuzzy-match "l.".  A request costs ~10 ms.
 */
connection.onCompletion((params): CompletionList => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return { isIncomplete: true, items: [] };
	try {
		const items = featuresOf(doc).complete(modelFor(doc), doc.offsetAt(params.position)).map((item, k): CompletionItem => ({
			label: item.label,
			kind: KIND[item.kind],
			detail: item.detail,
			insertText: item.insertText,
			...(item.labelDetail ? { labelDetails: { description: item.labelDetail } } : {}),
			/* parameters, then columns and variables, then the rest, in the order found */
			sortText: `${item.kind === 'parameter' ? 0 : item.kind === 'column' || item.kind === 'variable' ? 1 : 2}${String(k).padStart(5, '0')}`,
		}));
		return { isIncomplete: true, items };
	} catch (e) {
		log(`completion: ${(e as Error).stack}`);
		return { isIncomplete: true, items: [] };
	}
});

function toLocation(loc: Loc): Location | undefined {
	if (loc.uri.startsWith('builtin:')) return undefined;
	const open = documents.get(loc.uri);
	let text: string;
	if (open) text = open.getText();
	else {
		try { text = fs.readFileSync(fileURLToPath(loc.uri), 'utf8'); } catch { return undefined; }
	}
	const d = TextDocument.create(loc.uri, 'sql', 0, text);
	return Location.create(loc.uri, { start: d.positionAt(loc.start), end: d.positionAt(loc.end) });
}

/** toLocation for many locations at once: each file is read once */
function locator(): (loc: Loc) => Location | undefined {
	const docs = new Map<string, TextDocument | undefined>();
	return loc => {
		if (loc.uri.startsWith('builtin:')) return undefined;
		if (!docs.has(loc.uri)) {
			const text = textOf(loc.uri);
			docs.set(loc.uri, text === undefined ? undefined : TextDocument.create(loc.uri, 'sql', 0, text));
		}
		const d = docs.get(loc.uri);
		return d ? Location.create(loc.uri, { start: d.positionAt(loc.start), end: d.positionAt(loc.end) }) : undefined;
	};
}

connection.onDefinition(params => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return null;
	const r = featuresOf(doc).resolve(modelFor(doc), doc.offsetAt(params.position));
	/* a provider set: every provider, for the editor to offer */
	if (r?.locs?.length) return r.locs.map(toLocation).filter((l): l is Location => !!l);
	return r?.loc ? toLocation(r.loc) ?? null : null;
});

connection.onSignatureHelp((params): SignatureHelp | null => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return null;
	try {
		return featuresOf(doc).signatureHelp(modelFor(doc), doc.offsetAt(params.position)) ?? null;
	} catch (e) {
		log(`signature help: ${(e as Error).stack}`);
		return null;
	}
});

connection.onHover((params): Hover | null => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return null;
	const { features, project } = workspace.featuresFor(doc.uri, doc.getText());
	const r = features.resolve(modelFor(doc), doc.offsetAt(params.position));
	return r ? { contents: { kind: MarkupKind.Markdown, value: `${r.info}\n\n*${project}*` } } : null;
});

const SEVERITY = {
	error: DiagnosticSeverity.Error,
	warning: DiagnosticSeverity.Warning,
	information: DiagnosticSeverity.Information,
	hint: DiagnosticSeverity.Hint,
};

/*
 * Diagnostics, per document version and catalog generation.  Clients ask
 * again for every open document after each change anywhere (they depend on
 * other files), and most of those answers haven't changed.
 */
const diagnosticCache = new Map<string, { version: number; generation: number; items: Diagnostic[] }>();

function diagnosticsFor(doc: TextDocument): Diagnostic[] {
	const features = featuresOf(doc);
	const generation = features.catalog.generation;
	const hit = diagnosticCache.get(doc.uri);
	if (hit && hit.version === doc.version && hit.generation === generation) return hit.items;
	const items = computeDiagnostics(doc, features);
	diagnosticCache.set(doc.uri, { version: doc.version, generation, items });
	return items;
}

function computeDiagnostics(doc: TextDocument, features: Features): Diagnostic[] {
	const items: Diagnostic[] = [];
	try {
		for (const d of features.diagnostics(modelFor(doc))) {
			items.push({
				severity: SEVERITY[d.severity],
				range: { start: doc.positionAt(d.start), end: doc.positionAt(d.end) },
				message: d.message,
				source: 'pg_lens',
			});
		}
	} catch (e) {
		log(`diagnostics: ${(e as Error).stack}`);
	}
	return items;
}

connection.languages.diagnostics.on(params => {
	const doc = documents.get(params.textDocument.uri);
	return { kind: DocumentDiagnosticReportKind.Full, items: doc ? diagnosticsFor(doc) : [] } satisfies DocumentDiagnosticReport;
});

/* Semantic tokens, per document version and catalog generation, like diagnostics. */
const tokenCache = new Map<string, { version: number; generation: number; tokens: SemanticToken[] }>();

connection.languages.semanticTokens.on(params => {
	const builder = new SemanticTokensBuilder();
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return builder.build();
	try {
		const features = featuresOf(doc);
		const generation = features.catalog.generation;
		let hit = tokenCache.get(doc.uri);
		if (!hit || hit.version !== doc.version || hit.generation !== generation) {
			hit = { version: doc.version, generation, tokens: features.semanticTokens(modelFor(doc)) };
			tokenCache.set(doc.uri, hit);
		}
		for (const t of hit.tokens) {
			const p = doc.positionAt(t.start);
			const mods = (t.declaration ? 1 : 0) | (t.builtin ? 2 : 0);
			builder.push(p.line, p.character, t.end - t.start, TOKEN_TYPES.indexOf(t.type), mods);
		}
	} catch (e) {
		log(`semantic tokens: ${(e as Error).stack}`);
	}
	return builder.build();
});

/*
 * Formatting: the whole document is formatted, and only changed lines are
 * sent back, as line hunks; a range keeps the hunks that touch its lines.
 */
function formatEdits(doc: TextDocument, range?: { start: number; end: number }): TextEdit[] {
	try {
		const text = doc.getText();
		const r = format(text, formatConfig);
		if (r.error) {
			void connection.window.showWarningMessage(`PG Lens didn't format ${path.basename(doc.uri)}: ${r.error}`);
			return [];
		}
		const old = text.split('\n');
		const last = old.length - 1;
		return lineHunks(text, r.text)
			.filter(h => !range || (h.start <= range.end && Math.max(h.end - 1, h.start) >= range.start))
			.map(h => {
				if (h.end <= last) {
					return TextEdit.replace({ start: { line: h.start, character: 0 }, end: { line: h.end, character: 0 } },
						h.lines.map(l => l + '\n').join(''));
				}
				/* the hunk reaches the last line, which has no line end */
				if (!h.lines.length && h.start > 0) {
					return TextEdit.replace({ start: { line: h.start - 1, character: old[h.start - 1].length }, end: { line: last, character: old[last].length } }, '');
				}
				return TextEdit.replace({ start: { line: h.start, character: 0 }, end: { line: last, character: old[last].length } }, h.lines.join('\n'));
			});
	} catch (e) {
		log(`formatting: ${(e as Error).stack}`);
		return [];
	}
}

connection.onDocumentFormatting((params: DocumentFormattingParams): TextEdit[] => {
	const doc = documents.get(params.textDocument.uri);
	return doc ? formatEdits(doc) : [];
});

connection.onDocumentRangeFormatting((params: DocumentRangeFormattingParams): TextEdit[] => {
	const doc = documents.get(params.textDocument.uri);
	return doc ? formatEdits(doc, { start: params.range.start.line, end: params.range.end.line }) : [];
});

/* --- outline, folding, workspace symbols, references --------------------- */

const SYMBOL_KIND: Record<OutlineKind, SymbolKind> = {
	table: SymbolKind.Class,
	view: SymbolKind.Interface,
	type: SymbolKind.Struct,
	enum: SymbolKind.Enum,
	function: SymbolKind.Function,
	procedure: SymbolKind.Method,
	aggregate: SymbolKind.Function,
	column: SymbolKind.Field,
};

connection.onDocumentSymbol((params): DocumentSymbol[] => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return [];
	try {
		const convert = (s: OutlineSymbol): DocumentSymbol => ({
			name: s.name,
			detail: s.detail,
			kind: SYMBOL_KIND[s.kind],
			range: { start: doc.positionAt(s.start), end: doc.positionAt(s.end) },
			selectionRange: { start: doc.positionAt(s.nameStart), end: doc.positionAt(s.nameEnd) },
			children: s.children.map(convert),
		});
		return documentSymbols(doc.uri, doc.getText()).map(convert);
	} catch (e) {
		log(`document symbols: ${(e as Error).stack}`);
		return [];
	}
});

connection.onFoldingRanges((params): FoldingRange[] => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return [];
	try {
		const out: FoldingRange[] = [];
		const seen = new Set<string>();
		for (const f of foldingRanges(doc.getText())) {
			const startLine = doc.positionAt(f.start).line;
			let endLine = doc.positionAt(f.end).line;
			/* a block's closing line (END, a lone `)`) stays visible */
			if (!f.kind) {
				const last = doc.getText({ start: { line: endLine, character: 0 }, end: doc.positionAt(f.end) }).trim();
				if (/^(\)|end\b)/i.test(last)) endLine--;
			}
			/* a statement that is all one parenthesized list folds the same lines twice: once is enough */
			const k = `${startLine}:${endLine}`;
			if (endLine > startLine && !seen.has(k)) {
				seen.add(k);
				out.push({ startLine, endLine, ...(f.kind ? { kind: FoldingRangeKind.Comment } : {}) });
			}
		}
		return out;
	} catch (e) {
		log(`folding ranges: ${(e as Error).stack}`);
		return [];
	}
});

/* every definition in the workspace whose name contains the query, any case */
connection.onWorkspaceSymbol((params): SymbolInformation[] => {
	try {
		const query = params.query.toLowerCase();
		const toLoc = locator();
		const out: SymbolInformation[] = [];
		const seen = new Set<string>();
		const put = (name: string, kind: SymbolKind, loc: Loc | undefined, container?: string) => {
			if (!loc || out.length >= 500) return;
			const k = `${loc.uri}#${loc.start}`;
			if (seen.has(k) || !name.toLowerCase().includes(query)) return;
			seen.add(k);
			const l = toLoc(loc);
			if (l) out.push({ name, kind, location: l, ...(container ? { containerName: container } : {}) });
		};
		for (const p of workspace.projects) {
			for (const r of p.catalog.allRelations()) {
				if (r.providers || r.importedFrom) continue;
				const kind: OutlineKind = r.kind === 'view' ? 'view' : r.kind === 'type' ? (r.typeKind === 'enum' ? 'enum' : 'type') : 'table';
				put(r.name, SYMBOL_KIND[kind], r.loc, r.schema);
			}
			for (const f of p.catalog.allFunctions()) put(f.name, SYMBOL_KIND[f.kind], f.loc, f.schema);
		}
		return out;
	} catch (e) {
		log(`workspace symbols: ${(e as Error).stack}`);
		return [];
	}
});

function textOf(uri: string): string | undefined {
	const open = documents.get(uri);
	if (open) return open.getText();
	try { return fs.readFileSync(fileURLToPath(uri), 'utf8'); } catch { return undefined; }
}

connection.onReferences((params): Location[] => {
	const doc = documents.get(params.textDocument.uri);
	if (!doc) return [];
	try {
		const at: ReferenceFile = { uri: doc.uri, text: doc.getText(), features: featuresOf(doc), model: modelFor(doc) };
		/* the files of the document's projects (or, for scratch work, of the project it sits over) */
		const own = workspace.projectsOf(doc.uri);
		const projects = own.length ? own : [workspace.nearestProject(doc.uri)].filter(p => !!p);
		const uris = new Set<string>([doc.uri]);
		for (const p of projects) for (const u of p!.catalog.uris()) uris.add(u);
		const files: ReferenceFile[] = [];
		for (const uri of uris) {
			if (uri === doc.uri) { files.push(at); continue; }
			const text = textOf(uri);
			if (text === undefined) continue;
			const open = documents.get(uri);
			files.push({ uri, text, features: workspace.featuresFor(uri, text).features, model: open ? modelFor(open) : undefined });
		}
		return findReferences(at, doc.offsetAt(params.position), files, params.context.includeDeclaration)
			.map(locator()).filter((l): l is Location => !!l);
	} catch (e) {
		log(`references: ${(e as Error).stack}`);
		return [];
	}
});

documents.listen(connection);
connection.listen();
