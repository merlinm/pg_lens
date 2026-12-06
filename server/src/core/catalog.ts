/* The workspace catalog: every file's definitions, merged.
 *
 * Files are applied in path order, so a later definition of the same name
 * wins and ALTER TABLE additions land after their table.  Projects with an
 * explicit deploy order can supply one (setOrder).  Built-in objects come
 * from builtins.ts, standing in for pg_catalog.
 */

import { Column, FileIndex, ForeignImport, FunctionDef, Relation, TriggerDef, qualified } from './model';
import { indexFile } from './indexer';
import { BUILTIN_FUNCTIONS } from './builtins';

export type ViewResolver = (rel: Relation, catalog: Catalog) => Column[];

/* index fields that only say where something is */
const POSITIONS = new Set(['loc', 'locs', 'start', 'end', 'uri', 'body']);

export class Catalog {
	private files = new Map<string, FileIndex>();
	private order: string[] | undefined;
	private relations = new Map<string, Relation[]>();      // by bare name
	private functions = new Map<string, FunctionDef[]>();   // by bare name
	private triggers: TriggerDef[] = [];
	private dirty = true;
	private resolving = new Set<Relation>();
	/* provider sets, by their members; rebuilt with the catalog */
	private sets = new Map<string, Relation>();
	/* what each file defines, without positions: edits that move text but define nothing new don't count */
	private signatures = new Map<string, string>();
	private own = 0;
	/* tables another project's catalog supplies (IMPORT FOREIGN SCHEMA), applied before the files */
	private foreign: Relation[] = [];
	private foreignSig = '';
	viewResolver: ViewResolver | undefined;

	/**
	 * `parent`: a catalog this one sits on top of.  A scratch file gets its
	 * own catalog over its project's, so its definitions are visible to
	 * itself without becoming part of the project.
	 */
	constructor(readonly parent?: Catalog) {}

	has(uri: string): boolean { return this.files.has(uri); }

	uris(): string[] { return [...this.files.keys()]; }

	/**
	 * Bumped when what the catalog defines changes: not on every keystroke,
	 * since typing inside a function body defines nothing new.  Anything
	 * computed from the catalog alone (another file's diagnostics) stays
	 * valid while this stays the same.
	 */
	get generation(): number { return this.own + (this.parent?.generation ?? 0); }

	update(uri: string, text: string): void {
		const index = indexFile(uri, text);
		this.files.set(uri, index);
		this.dirty = true;
		const sig = JSON.stringify(index, (k, v) => (POSITIONS.has(k) ? undefined : v));
		if (this.signatures.get(uri) !== sig) {
			this.signatures.set(uri, sig);
			this.own++;
		}
	}

	remove(uri: string): void {
		this.files.delete(uri);
		this.signatures.delete(uri);
		this.dirty = true;
		this.own++;
	}

	/** an explicit file order (uris); files not listed follow, in path order */
	setOrder(uris: string[] | undefined): void {
		this.order = uris;
		this.dirty = true;
		this.own++;
	}

	fileCount(): number { return this.files.size; }

	/** every IMPORT FOREIGN SCHEMA in the catalog's files */
	foreignImports(): ForeignImport[] {
		return [...this.files.values()].flatMap(f => f.imports ?? []);
	}

	/** tables imported from other databases; a change bumps the generation */
	setForeign(relations: Relation[]): void {
		const sig = JSON.stringify(relations.map(r => [r.schema, r.name, r.columns.map(c => [c.name, c.type])]));
		if (sig === this.foreignSig) return;
		this.foreignSig = sig;
		this.foreign = relations;
		this.dirty = true;
		this.own++;
	}

	private orderedFiles(): FileIndex[] {
		const all = [...this.files.values()].sort((a, b) => a.uri.localeCompare(b.uri));
		if (!this.order) return all;
		const rank = new Map(this.order.map((u, k) => [u, k]));
		return all.sort((a, b) => (rank.get(a.uri) ?? Infinity) - (rank.get(b.uri) ?? Infinity) || a.uri.localeCompare(b.uri));
	}

	private build(): void {
		if (!this.dirty) return;
		this.relations.clear();
		this.functions.clear();
		this.triggers = [];
		this.sets.clear();
		const byQualified = new Map<string, Relation>();
		for (const r of this.foreign) byQualified.set(qualified(r.schema ?? 'public', r.name), { ...r, columns: [...r.columns] });
		for (const f of this.orderedFiles()) {
			for (const r of f.relations) {
				/* copy, so additions and lazy view columns don't touch the file index */
				const copy: Relation = { ...r, columns: [...r.columns], resolved: r.resolved };
				byQualified.set(qualified(r.schema ?? 'public', r.name), copy);
			}
			for (const fn of f.functions) {
				const list = this.functions.get(fn.name) ?? [];
				list.push(fn);
				this.functions.set(fn.name, list);
			}
			if (f.triggers) this.triggers.push(...f.triggers);
			for (const a of f.additions) {
				const target = byQualified.get(qualified(a.schema ?? 'public', a.table))
					?? [...byQualified.values()].find(r => r.name === a.table && (!a.schema || r.schema === a.schema));
				if (target && !target.columns.some(c => c.name === a.column.name)) target.columns.push(a.column);
			}
		}
		/* an aggregate with a FINALFUNC returns what that returns */
		for (const list of this.functions.values()) {
			for (const fn of list) {
				if (!fn.finalfunc) continue;
				const ff = this.functions.get(fn.finalfunc.name)?.find(f => !fn.finalfunc!.schema || f.schema === fn.finalfunc!.schema);
				if (ff?.returns) { fn.returns = ff.returns; fn.setof = ff.setof; }
			}
		}
		for (const r of byQualified.values()) {
			const find = (o: { schema?: string; name: string }) => byQualified.get(qualified(o.schema ?? 'public', o.name))
				?? [...byQualified.values()].find(x => x.name === o.name && (!o.schema || x.schema === o.schema));
			if (r.partitionOf) {
				const parent = find(r.partitionOf);
				if (parent) r.columns = parent.columns;
			}
			if (r.like) {
				const copied = r.like.flatMap(o => find(o)?.columns ?? []);
				r.columns = [...copied, ...r.columns];
			}
		}
		for (const r of byQualified.values()) {
			const list = this.relations.get(r.name) ?? [];
			list.push(r);
			this.relations.set(r.name, list);
		}
		this.dirty = false;
	}

	/**
	 * A table, view or composite type.  Unqualified: public's if there is
	 * one (it's first on the search path), else the one schema that defines
	 * it, else every schema that does, as a provider set.
	 */
	relation(name: string, schema?: string): Relation | undefined {
		this.build();
		if (!schema) {
			const all = this.candidates(name);
			const r = all.find(x => !x.schema || x.schema === 'public') ?? (all.length === 1 ? all[0] : undefined);
			if (r) {
				if (r.query && !r.resolved) this.resolve(r);
				return r;
			}
			return all.length ? this.providerSet(name, all) : undefined;
		}
		const list = this.relations.get(name);
		if (!list) return this.parent?.relation(name, schema);
		const r = schema
			? list.find(x => (x.schema ?? 'public') === schema)
			: list.find(x => !x.schema || x.schema === 'public') ?? list[0];
		if (r && r.query && !r.resolved) this.resolve(r);
		return r ?? this.parent?.relation(name, schema);
	}

	/** every definition of a name, any schema; this catalog's shadow its parent's */
	candidates(name: string): Relation[] {
		this.build();
		const own = this.relations.get(name) ?? [];
		if (!this.parent) return own;
		const seen = new Set(own.map(r => qualified(r.schema ?? 'public', r.name)));
		return [...own, ...this.parent.candidates(name).filter(r => !seen.has(qualified(r.schema ?? 'public', r.name)))];
	}

	/** relations whose definition is in a file */
	relationsIn(uri: string): Relation[] {
		this.build();
		const out: Relation[] = [];
		for (const list of this.relations.values()) for (const r of list) if (r.loc?.uri === uri) out.push(r);
		return out;
	}

	/** the union of several schemas' definitions of one name, each column tagged with its providers */
	private providerSet(name: string, providers: Relation[]): Relation {
		const key = providers.map(p => qualified(p.schema ?? 'public', p.name)).join(',');
		const cached = this.sets.get(key);
		if (cached) return cached;
		const columns = new Map<string, Column>();
		for (const p of providers) {
			if (p.query && !p.resolved) this.resolve(p);
			for (const c of p.columns) {
				let m = columns.get(c.name);
				if (!m) columns.set(c.name, m = { name: c.name, type: c.type, loc: c.loc, providers: [], locs: [] });
				m.providers!.push(p.schema ?? 'public');
				if (c.loc) m.locs!.push(c.loc);
				m.type ??= c.type;
			}
		}
		const kinds = new Set(providers.map(p => p.kind));
		const set: Relation = {
			name, kind: kinds.size === 1 ? providers[0].kind : 'view', columns: [...columns.values()], providers, resolved: true,
		};
		/* a set is only as current as its views: don't keep one built mid-resolution */
		/* an overlay's parent changes under it, so only a root catalog keeps them */
		if (!this.resolving.size && !this.parent) this.sets.set(key, set);
		return set;
	}

	private resolve(r: Relation): void {
		if (!this.viewResolver || this.resolving.has(r)) return;
		this.resolving.add(r);
		try {
			r.columns = this.viewResolver(r, this);
			r.resolved = true;
		} finally {
			this.resolving.delete(r);
		}
	}

	allRelations(schema?: string): Relation[] {
		this.build();
		const out: Relation[] = [];
		for (const list of this.relations.values()) {
			for (const r of list) if (!schema || (r.schema ?? 'public') === schema) out.push(r);
		}
		if (this.parent) {
			const own = new Set(out.map(r => qualified(r.schema ?? 'public', r.name)));
			for (const r of this.parent.allRelations(schema)) if (!own.has(qualified(r.schema ?? 'public', r.name))) out.push(r);
		}
		return out;
	}

	schemas(): string[] {
		this.build();
		const s = new Set<string>();
		for (const list of this.relations.values()) for (const r of list) if (r.schema) s.add(r.schema);
		for (const list of this.functions.values()) for (const f of list) if (f.schema) s.add(f.schema);
		for (const x of this.parent?.schemas() ?? []) s.add(x);
		return [...s].sort();
	}

	functionsNamed(name: string, schema?: string): FunctionDef[] {
		this.build();
		const own = (this.functions.get(name) ?? []).filter(f => !schema || (f.schema ?? 'public') === schema);
		if (own.length) return own;
		if (this.parent) return this.parent.functionsNamed(name, schema);
		if (schema) return [];
		return BUILTIN_FUNCTIONS.filter(f => f.name === name);
	}

	/**
	 * The tables a trigger function is attached to (CREATE TRIGGER ... ON t
	 * ... EXECUTE FUNCTION f), one each.  Empty when it's attached nowhere in
	 * the workspace (by dynamic SQL, say).
	 */
	triggerTables(fn: { schema?: string; name: string }): Relation[] {
		this.build();
		const out: Relation[] = [];
		const all = this.parent ? [...this.triggers, ...this.parent.allTriggers()] : this.triggers;
		for (const t of all) {
			/* an unqualified name on either side may reach the other through search_path */
			if (t.function.name !== fn.name || (t.function.schema && fn.schema && t.function.schema !== fn.schema)) continue;
			const r = this.relation(t.table.name, t.table.schema);
			if (r && !out.includes(r)) out.push(r);
		}
		return out;
	}

	private allTriggers(): TriggerDef[] {
		this.build();
		return this.parent ? [...this.triggers, ...this.parent.allTriggers()] : this.triggers;
	}

	allFunctions(schema?: string): FunctionDef[] {
		this.build();
		const out: FunctionDef[] = [];
		for (const list of this.functions.values()) {
			for (const f of list) if (!schema || (f.schema ?? 'public') === schema) out.push(f);
		}
		if (this.parent) out.push(...this.parent.allFunctions(schema));
		return out;
	}

	/**
	 * Columns of a type name used for a variable or argument: a table, view
	 * or composite type (with or without %rowtype).
	 */
	typeColumns(type: string | undefined): Column[] | undefined {
		if (!type) return undefined;
		const t = type.replace(/%rowtype$/, '').replace(/\[\]$/, '').trim();
		if (/%type$/.test(t)) return undefined;
		const parts = t.split('.').map(p => p.replace(/^"|"$/g, ''));
		const rel = parts.length === 2 ? this.relation(parts[1], parts[0]) : this.relation(parts[0]);
		return rel?.typeKind ? undefined : rel?.columns;
	}
}
