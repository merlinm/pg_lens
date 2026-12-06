/* Which files make up which database.
 *
 * Without configuration, every .sql file in the workspace is one project,
 * applied in path order.  With manifests (for example etc/*.files.conf: one
 * file path per line, in deploy order), each manifest is its own project,
 * with its own catalog: the files it lists, in the order it lists them.  A
 * file listed by several manifests (shared libraries) is in each of them.
 *
 * A file no manifest lists is scratch.  It resolves against the project
 * whose files sit closest to it in the tree, through a catalog of its own
 * on top of that project's, so its definitions help itself but never leak
 * into the project.
 */

import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { Catalog } from './catalog';
import { ForeignImport, Relation } from './model';
import { Features } from './features';

export interface WorkspaceConfig {
	/** manifest paths or patterns (a * in the last part), relative to the workspace root */
	manifests?: string[];
	/**
	 * Foreign servers, by the project each reaches, where the names differ
	 * (IMPORT FOREIGN SCHEMA ... FROM SERVER s: by default, the project named s).
	 */
	servers?: Record<string, string>;
	/**
	 * Tables a project gets from another where no IMPORT FOREIGN SCHEMA says
	 * so (built from variables, or done outside the code): for each project,
	 * the projects it imports from and the tables, as "name", "schema.name"
	 * or "schema.*".
	 */
	imports?: Record<string, Record<string, string[]>>;
	/** the formatter: spaces per indentation level (default 2), and the line width (default 80) */
	format?: { indent?: number; width?: number };
}

export interface FileSystem {
	read(file: string): string | undefined;
	exists(file: string): boolean;
	/** every .sql file under root */
	sqlFiles(root: string): string[];
	/** the files in a directory */
	list(dir: string): string[];
}

export class Project {
	readonly catalog = new Catalog();
	readonly features = new Features(this.catalog);
	/** uris, in deploy order; empty in whole-workspace mode */
	readonly files: string[];
	private members: Set<string>;

	constructor(readonly name: string, readonly manifest: string | undefined, files: string[]) {
		this.files = files;
		this.members = new Set(files);
		if (manifest) this.catalog.setOrder(files);
	}

	has(uri: string): boolean { return !this.manifest || this.members.has(uri); }
}

export function toUri(file: string): string { return pathToFileURL(file).toString(); }
export function toPath(uri: string): string { return fileURLToPath(uri); }

function matcher(pattern: string): RegExp {
	return new RegExp('^' + pattern.split('*').map(p => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '$');
}

export class Workspace {
	projects: Project[] = [];
	private manifests = new Set<string>();
	private overlays = new Map<string, { catalog: Catalog; features: Features; project?: Project }>();
	private config: WorkspaceConfig = {};
	/* the generations of the projects each project imports from, as of its last import */
	private importedAt = new Map<string, string>();

	constructor(private fs: FileSystem) {}

	/** true when files come from manifests */
	get manifestMode(): boolean { return this.manifests.size > 0; }

	isManifest(uri: string): boolean { return this.manifests.has(uri); }

	/** (re)build everything; `read` supplies the text of open documents */
	load(roots: string[], config: WorkspaceConfig, open: (uri: string) => string | undefined = () => undefined): void {
		this.projects = [];
		this.manifests.clear();
		this.overlays.clear();
		this.importedAt.clear();
		this.config = config;
		const text = (uri: string) => open(uri) ?? this.fs.read(toPath(uri));

		for (const root of roots) {
			for (const pattern of config.manifests ?? []) {
				const full = path.resolve(root, pattern);
				const dir = path.dirname(full);
				const re = matcher(path.basename(full));
				const found = full.includes('*')
					? this.fs.list(dir).filter(f => re.test(f)).sort().map(f => path.join(dir, f))
					: (this.fs.exists(full) ? [full] : []);
				for (const m of found) this.addManifest(root, m, text);
			}
		}
		if (this.projects.length) { this.resolveImports(); return; }

		/* whole-workspace mode */
		const p = new Project('workspace', undefined, []);
		for (const root of roots) {
			for (const f of this.fs.sqlFiles(root)) {
				const uri = toUri(f);
				const t = text(uri);
				if (t !== undefined) p.catalog.update(uri, t);
			}
		}
		this.projects.push(p);
	}

	private addManifest(root: string, manifest: string, text: (uri: string) => string | undefined): void {
		const body = this.fs.read(manifest) ?? '';
		const files: string[] = [];
		for (const raw of body.split('\n')) {
			const line = raw.replace(/#.*$/, '').trim();
			if (!line) continue;
			/* paths are relative to the workspace root, or else to the manifest */
			let f = path.resolve(root, line);
			if (!this.fs.exists(f)) {
				const alt = path.resolve(path.dirname(manifest), line);
				if (this.fs.exists(alt)) f = alt;
			}
			files.push(toUri(f));
		}
		const name = path.basename(manifest).replace(/\.files\.conf$|\.conf$|\.txt$/, '');
		const p = new Project(name, toUri(manifest), files);
		for (const uri of files) {
			const t = text(uri);
			if (t !== undefined) p.catalog.update(uri, t);
		}
		this.projects.push(p);
		this.manifests.add(toUri(manifest));
	}

	projectsOf(uri: string): Project[] {
		return this.projects.filter(p => p.has(uri));
	}

	/** the project a scratch file is nearest: the most path segments shared with one of its files */
	nearestProject(uri: string): Project | undefined {
		const segs = toPath(uri).split(path.sep);
		let best: Project | undefined;
		let bestScore = -1;
		for (const p of this.projects) {
			let score = 0;
			for (const f of p.files) {
				const fs = toPath(f).split(path.sep);
				let k = 0;
				while (k < segs.length - 1 && k < fs.length - 1 && segs[k] === fs[k]) k++;
				score = Math.max(score, k);
			}
			if (score > bestScore) { best = p; bestScore = score; }
		}
		return best;
	}

	/** where a document's names resolve, and the project name to show */
	featuresFor(uri: string, text: string): { features: Features; project: string; scratch: boolean } {
		const own = this.projectsOf(uri);
		if (own.length) return { features: own[0].features, project: own.map(p => p.name).join(', '), scratch: false };
		let o = this.overlays.get(uri);
		if (!o) {
			const project = this.nearestProject(uri);
			const catalog = new Catalog(project?.catalog);
			o = { catalog, features: new Features(catalog), project };
			this.overlays.set(uri, o);
		}
		o.catalog.update(uri, text);
		return { features: o.features, project: o.project ? `scratch, over ${o.project.name}` : 'scratch', scratch: true };
	}

	update(uri: string, text: string): void {
		for (const p of this.projectsOf(uri)) p.catalog.update(uri, text);
		this.overlays.get(uri)?.catalog.update(uri, text);
		this.resolveImports();
	}

	remove(uri: string): void {
		for (const p of this.projectsOf(uri)) p.catalog.remove(uri);
		this.overlays.delete(uri);
		this.resolveImports();
	}

	/** the project a foreign server reaches */
	private serverProject(server: string): Project | undefined {
		const name = this.config.servers?.[server] ?? server;
		return this.projects.find(p => p.name === name);
	}

	/**
	 * Foreign tables: what each project imports from another, from its IMPORT
	 * FOREIGN SCHEMA statements and the configuration.  Redone for a project
	 * only when one it imports from defines something new.
	 */
	private resolveImports(): void {
		if (this.projects.length < 2) return;
		for (const p of this.projects) {
			const wanted: { from: Project; imp: ForeignImport }[] = [];
			for (const imp of p.catalog.foreignImports()) {
				const from = this.serverProject(imp.server);
				if (from && from !== p) wanted.push({ from, imp });
			}
			for (const [source, tables] of Object.entries(this.config.imports?.[p.name] ?? {})) {
				const from = this.projects.find(x => x.name === source);
				if (!from || from === p) continue;
				const bySchema = new Map<string, string[] | undefined>();
				for (const t of tables) {
					const [schema, name] = t.includes('.') ? t.split('.', 2) : ['public', t];
					if (name === '*') bySchema.set(schema, undefined);
					else if (!bySchema.has(schema) || bySchema.get(schema)) bySchema.set(schema, [...(bySchema.get(schema) ?? []), name]);
				}
				for (const [schema, limitTo] of bySchema) wanted.push({ from, imp: { remoteSchema: schema, limitTo, server: source, into: schema } });
			}
			const key = wanted.map(w => `${w.from.name}:${w.from.catalog.generation}:${JSON.stringify(w.imp)}`).join('|');
			if (this.importedAt.get(p.name) === key) continue;
			this.importedAt.set(p.name, key);
			const out: Relation[] = [];
			for (const { from, imp } of wanted) {
				const names = imp.limitTo ?? from.catalog.allRelations(imp.remoteSchema)
					.filter(r => r.kind !== 'type' && !imp.except?.includes(r.name)).map(r => r.name);
				for (const name of names) {
					const r = from.catalog.relation(name, imp.remoteSchema);
					if (!r || r.kind === 'type' || r.providers) continue;
					out.push({
						schema: imp.into === 'public' ? undefined : imp.into, name: r.name, kind: 'table',
						columns: r.columns.map(c => ({ ...c })), loc: r.loc, importedFrom: imp.server,
					});
				}
			}
			p.catalog.setForeign(out);
		}
	}

	closeScratch(uri: string): void {
		this.overlays.delete(uri);
	}
}
