/* Scope resolution over a tree-sitter tree: which names a query can see.
 *
 * A binding is anything a column can be qualified by: a table, view, CTE,
 * subquery or set-returning function in FROM (by alias or name), or the
 * target of INSERT/UPDATE/DELETE.  Bindings are collected from the node
 * outward, so inner queries see outer ones (correlation), and CTEs are
 * visible from the statement that defines them inward.
 *
 * Output columns of a query (for CTEs, subqueries, views and FOR-loop
 * records) come from its select list: aliases, plain column names, and *
 * expanded from the bindings.
 */

import { Catalog } from './catalog';
import { Column, Loc, Relation, RelationKind, functionColumns } from './model';
import { Node, ancestors, childrenOfType, field, firstChildOfType, identText, parse } from './ts';
import { Fragment } from './plpgsql';

export const PH = 'pglens__cursor';

export interface Binding {
	name: string;
	kind: RelationKind;
	columns: Column[];
	relation?: Relation;
	/** where the alias (or the name) is written */
	loc?: Loc;
	/** where what it refers to is defined */
	target?: Loc;
	/** for an alias: what it names in this query (FROM async.task_running t -> async.task_running) */
	source?: Loc;
	detail: string;
}

/** a fragment of the document, parsed; maps tree offsets back to the document */
export class ParsedFragment {
	readonly text: string;
	readonly prefixLen: number;
	readonly tree;
	private cut: { at: number; removed: number } | undefined;

	/** `source` is the document text from offset `base` on (usually the whole masked document) */
	constructor(readonly uri: string, source: string, readonly frag: Fragment,
		cursor?: { wordStart: number; offset: number }, base = 0) {
		let body = source.slice(frag.start - base, frag.end - base).split('');
		for (const m of frag.masks) {
			for (let k = 0; k < m.text.length; k++) {
				const p = m.start - frag.start + k;
				if (p >= 0 && p < body.length) body[p] = m.text[k];
			}
		}
		let s = body.join('');
		if (cursor) {
			const a = cursor.wordStart - frag.start;
			const b = cursor.offset - frag.start;
			s = s.slice(0, a) + PH + s.slice(b);
			this.cut = { at: a, removed: b - a };
		}
		const prefix = frag.kind === 'expr' ? 'SELECT ' : '';
		this.prefixLen = prefix.length;
		this.text = prefix + s;
		this.tree = parse(this.text);
	}

	toDoc(i: number): number {
		let j = i - this.prefixLen;
		if (this.cut) {
			if (j >= this.cut.at + PH.length) j -= PH.length - this.cut.removed;
			else if (j > this.cut.at) j = this.cut.at;
		}
		return this.frag.start + Math.max(0, j);
	}

	toText(docOffset: number): number {
		let j = docOffset - this.frag.start;
		if (this.cut && j >= this.cut.at + this.cut.removed) j += PH.length - this.cut.removed;
		return j + this.prefixLen;
	}

	loc(n: Node): Loc {
		return { uri: this.uri, start: this.toDoc(n.startIndex), end: this.toDoc(n.endIndex) };
	}

	/** the placeholder's identifier node */
	placeholder(): Node | undefined {
		const at = this.text.indexOf(PH);
		if (at < 0) return undefined;
		const n = this.tree.rootNode.descendantForIndex(at, at + PH.length);
		return n ?? undefined;
	}

	/** the first statement (or expression's SELECT) */
	statement(): Node | undefined {
		return firstChildOfType(this.tree.rootNode, 'statement');
	}
}

type Ctes = Map<string, Node>;

const QUERY_TYPES = new Set(['statement', 'subquery', 'create_query', 'set_operation', 'select', 'insert']);

export class Scope {
	private active = new Set<number>();
	/*
	 * Bindings and query columns, by node: the tree doesn't change during a
	 * Scope's life, and working out a subquery's or CTE's columns again for
	 * every name that sees it is most of the cost on large statements.
	 */
	private bindingMemo = new Map<string, Binding | undefined>();
	private columnMemo = new Map<string, Column[]>();
	private cteMemo = new Map<number, Ctes>();
	private kidsMemo = new Map<number, { kids: Node[]; selects: number[] }>();
	private scopeMemo = new Map<string, Binding[]>();

	/** `local`: tables created earlier in the same function, which shadow the catalog */
	/**
	 * variables: the columns of a PL/pgSQL row or record variable, by name,
	 * for (v).field
	 */
	constructor(private catalog: Catalog, private pf: ParsedFragment, private local?: Map<string, Relation>,
		private variableColumns?: (name: string) => Column[] | undefined) {}

	/** a relation by name: a table created earlier in the function, or the catalog's (columns resolved) */
	lookup(name: string, schema?: string): Relation | undefined {
		const l = !schema ? this.local?.get(name) : undefined;
		if (l) {
			if (!l.resolved) {
				l.resolved = true;
				if (l.query) l.columns = viewColumns(l, this.catalog);
				const copied = (l.like ?? []).flatMap(o => this.catalog.relation(o.name, o.schema)?.columns ?? []);
				if (l.partitionOf) copied.push(...(this.catalog.relation(l.partitionOf.name, l.partitionOf.schema)?.columns ?? []));
				l.columns = [...copied, ...l.columns];
			}
			return l;
		}
		return this.catalog.relation(name, schema);
	}

	/** CTEs visible at a node: from every enclosing statement, inner first */
	ctesAt(n: Node): Ctes {
		const memo = this.cteMemo.get(n.id);
		if (memo) return memo;
		const parent = n.parent;
		const own = childrenOfType(n, 'cte');
		const outer = parent ? this.ctesAt(parent) : new Map<string, Node>();
		let out = outer;
		if (own.length) {
			out = new Map(outer);
			for (const cte of own) {
				const name = identText(cte.namedChildren[0]);
				if (name) out.set(name, cte);
			}
		}
		this.cteMemo.set(n.id, out);
		return out;
	}

	private cteColumns(cte: Node, ctes: Ctes): Column[] {
		const args = cte.childrenForFieldName('argument');
		if (args.length) return args.map(a => ({ name: identText(a)!, loc: this.pf.loc(a) }));
		const stmt = firstChildOfType(cte, 'statement');
		return stmt ? this.outputColumns(stmt, ctes) : [];
	}

	/**
	 * The children of a node that belong with `child`: where a node holds
	 * several SELECTs (UNION etc.), each SELECT and what follows it.
	 */
	private segment(a: Node, child: Node | undefined): Node[] {
		return this.segmentOf(a, child).nodes;
	}

	private segmentOf(a: Node, child: Node | undefined): { nodes: Node[]; start: number } {
		let k = this.kidsMemo.get(a.id);
		if (!k) {
			const kids = a.namedChildren;
			k = { kids, selects: kids.map((x, i) => (x.type === 'select' ? i : -1)).filter(i => i >= 0) };
			this.kidsMemo.set(a.id, k);
		}
		const { kids, selects } = k;
		if (selects.length < 2) return { nodes: kids, start: 0 };
		const idx = child ? kids.findIndex(x => x.id === child.id) : 0;
		let start = 0;
		for (const s of selects) if (s <= idx) start = s;
		const next = selects.find(s => s > start) ?? kids.length;
		return { nodes: kids.slice(start, next), start };
	}

	private bindingsIn(parent: Node, nodes: Node[], ctes: Ctes): Binding[] {
		const out: Binding[] = [];
		for (let k = 0; k < nodes.length; k++) {
			const n = nodes[k];
			if (n.type === 'from') out.push(...this.bindingsIn(n, n.namedChildren, ctes));
			else if (n.type === 'relation') {
				const b = this.relationBinding(n, ctes);
				if (b) out.push(b);
			} else if (n.type === 'join' || n.type === 'lateral_join' || n.type === 'cross_join' || n.type === 'lateral_cross_join') {
				const rels = childrenOfType(n, 'relation');
				if (rels.length) for (const r of rels) { const b = this.relationBinding(r, ctes); if (b) out.push(b); }
				else { const b = this.relationBinding(n, ctes); if (b) out.push(b); }
			} else if (n.type === 'object_reference' && ['from', 'insert', 'update', 'delete'].includes(parent.type)) {
				/* DELETE FROM t x / INSERT INTO t: the alias is the next identifier, or one the grammar leaves in an ERROR */
				const next = nodes[k + 1];
				const alias = next?.type === 'identifier'
					|| (next?.type === 'ERROR' && /^\s*[A-Za-z_]\w*\s*$/.test(next.text)) ? next : undefined;
				const b = this.referenceBinding(n, alias, ctes);
				if (b) out.push(b);
			}
		}
		return out;
	}

	private referenceBinding(ref: Node, aliasNode: Node | undefined, ctes: Ctes): Binding | undefined {
		const schema = identText(field(ref, 'schema'));
		const name = identText(field(ref, 'name'));
		if (!name) return undefined;
		const alias = identText(aliasNode);
		const loc = this.pf.loc(aliasNode ?? ref);
		const source = aliasNode ? this.pf.loc(ref) : undefined;
		if (!schema && ctes.has(name)) {
			const cte = ctes.get(name)!;
			return {
				name: alias ?? name, kind: 'cte', columns: this.cteColumns(cte, ctes), loc, source,
				target: this.pf.loc(cte.namedChildren[0]), detail: `CTE ${name}`,
			};
		}
		const rel = this.lookup(name, schema);
		if (rel) {
			return {
				name: alias ?? name, kind: rel.kind, columns: rel.columns, relation: rel, loc, source, target: rel.loc,
				detail: `${rel.importedFrom ? `foreign table (from ${rel.importedFrom})` : rel.kind} ${rel.schema ? rel.schema + '.' : ''}${rel.name}`
					+ (rel.providers ? `, provided by ${rel.providers.map(p => p.schema ?? 'public').join(', ')}` : ''),
			};
		}
		const fn = this.catalog.functionsNamed(name, schema)[0];
		if (fn) {
			const cols = functionColumns(fn);
			return {
				name: alias ?? name, kind: 'function',
				columns: cols.length ? cols : (this.catalog.typeColumns(fn.returns?.replace(/^setof /, '')) ?? (alias ? [{ name: alias }] : [])),
				loc, source, target: fn.loc, detail: `function ${fn.name}`,
			};
		}
		return { name: alias ?? name, kind: 'table', columns: [], loc, source, detail: `${name} (not found in workspace)` };
	}

	private relationBinding(rel: Node, ctes: Ctes): Binding | undefined {
		const key = `${rel.id}:${ctes.size}`;
		if (this.bindingMemo.has(key)) return this.bindingMemo.get(key);
		const b = this.relationBinding1(rel, ctes);
		if (!this.active.size) this.bindingMemo.set(key, b);
		return b;
	}

	private relationBinding1(rel: Node, ctes: Ctes): Binding | undefined {
		const b = this.relationBinding0(rel, ctes);
		/* AS alias(a, b, ...): the column list names (or renames) the columns */
		const list = firstChildOfType(rel, 'list');
		if (b && list) {
			const names = childrenOfType(list, 'column').map(c => c.namedChildren[0]).filter(Boolean);
			if (names.length) {
				const cols: Column[] = names.map((n, k) => ({ ...(b.columns[k] ?? {}), name: identText(n)!, loc: this.pf.loc(n) }));
				return { ...b, columns: cols.concat(b.columns.slice(cols.length)) };
			}
		}
		return b;
	}

	private relationBinding0(rel: Node, ctes: Ctes): Binding | undefined {
		const aliasNode = field(rel, 'alias') ?? undefined;
		const alias = identText(aliasNode);
		const src = rel.namedChildren.find(c => c.type === 'object_reference' || c.type === 'subquery' || c.type === 'invocation');
		if (!src) return undefined;
		if (src.type === 'object_reference') return this.referenceBinding(src, aliasNode, ctes);
		if (src.type === 'subquery') {
			/* FROM (SELECT ...) with no alias (PostgreSQL 16): its columns, under no name */
			if (!alias) return { name: '', kind: 'subquery', columns: this.outputColumns(src, ctes), loc: this.pf.loc(src), target: this.pf.loc(src), detail: 'subquery' };
			return { name: alias, kind: 'subquery', columns: this.outputColumns(src, ctes), loc: this.pf.loc(aliasNode!), source: this.pf.loc(src), target: this.pf.loc(src), detail: 'subquery' };
		}
		/* function in FROM */
		const ref = firstChildOfType(src, 'object_reference');
		const name = identText(field(ref ?? src, 'name'));
		if (!name) return undefined;
		const fn = this.catalog.functionsNamed(name, identText(ref ? field(ref, 'schema') : null))[0];
		let columns: Column[] = fn ? functionColumns(fn) : [];
		if (!columns.length && fn) columns = this.catalog.typeColumns(fn.returns?.replace(/^setof /, '')) ?? [];
		/* a scalar set-returning function's column takes the alias */
		if (!columns.length) columns = [{ name: alias ?? name }];
		return {
			name: alias ?? name, kind: 'function', columns, loc: this.pf.loc(aliasNode ?? src),
			source: aliasNode ? this.pf.loc(src) : undefined, target: fn?.loc, detail: `function ${name}`,
		};
	}

	/** columns a query produces */
	outputColumns(q: Node, ctes: Ctes): Column[] {
		const key = `${q.id}:${ctes.size}`;
		const memo = this.columnMemo.get(key);
		if (memo) return memo;
		if (this.active.has(q.id)) return [];
		const cols = this.outputColumns0(q, ctes);
		/* not while a recursive CTE is being worked out: its answer is partial */
		if (!this.active.size) this.columnMemo.set(key, cols);
		return cols;
	}

	private outputColumns0(q: Node, ctes: Ctes): Column[] {
		this.active.add(q.id);
		try {
			const local: Ctes = new Map(ctes);
			for (const cte of childrenOfType(q, 'cte')) {
				const name = identText(cte.namedChildren[0]);
				if (name) local.set(name, cte);
			}
			let host = q;
			const setop = firstChildOfType(q, 'set_operation');
			if (setop) host = setop;
			const sel = firstChildOfType(host, 'select');
			if (!sel) {
				const inner = host.namedChildren.find(c => QUERY_TYPES.has(c.type));
				return inner ? this.outputColumns(inner, local) : [];
			}
			const bindings = this.bindingsIn(host, this.segment(host, sel), local);
			const se = firstChildOfType(sel, 'select_expression');
			const out: Column[] = [];
			for (const term of se ? childrenOfType(se, 'term') : []) {
				const alias = field(term, 'alias');
				const value = field(term, 'value');
				if (alias) { out.push({ name: identText(alias)!, loc: this.pf.loc(alias) }); continue; }
				if (!value) continue;
				if (value.type === 'field') {
					const nm = identText(field(value, 'name'));
					if (!nm) continue;
					const qual = identText(field(firstChildOfType(value, 'object_reference') ?? value, 'name'));
					const from = firstChildOfType(value, 'object_reference') ? bindings.find(b => b.name === qual) : bindings.find(b => b.columns.some(c => c.name === nm));
					const src = from?.columns.find(c => c.name === nm);
					out.push({ name: nm, type: src?.type, loc: src?.loc ?? this.pf.loc(value) });
				} else if (value.type === 'all_fields') {
					const ref = firstChildOfType(value, 'object_reference');
					if (ref) {
						const b = bindings.find(x => x.name === identText(field(ref, 'name')));
						if (b) out.push(...b.columns);
					} else {
						for (const b of bindings) out.push(...b.columns);
					}
				} else if (value.type === 'invocation' || value.type === 'window_function') {
					const call = value.type === 'invocation' ? value : firstChildOfType(value, 'invocation');
					const ref = call ? firstChildOfType(call, 'object_reference') : undefined;
					const nm = identText(ref ? field(ref, 'name') : null);
					if (nm) out.push({ name: nm, loc: this.pf.loc(value) });
				} else if (value.type === 'field_selection') {
					/* (expr).name is a column called name; (expr).* is all of them */
					const nameNode = field(value, 'name');
					const cols = this.expressionColumns(field(value, 'expression'));
					if (nameNode?.type === 'identifier') {
						const nm = identText(nameNode)!;
						const src = cols?.find(c => c.name === nm);
						out.push({ name: nm, type: src?.type, loc: src?.loc ?? this.pf.loc(nameNode) });
					} else if (cols) out.push(...cols);
				}
			}
			return out;
		} finally {
			this.active.delete(q.id);
		}
	}

	/** every binding visible at a node, innermost first, one per name */
	bindingsAt(n: Node): Binding[] {
		const ctes = this.ctesAt(n);
		const out: Binding[] = [];
		let child: Node = n;
		for (const a of ancestors(n)) {
			/* a CTE body doesn't see the FROM of the statement it belongs to */
			if (child.type !== 'cte') {
				const seg = this.segmentOf(a, child);
				const key = `${a.id}:${seg.start}:${ctes.size}`;
				let found = this.scopeMemo.get(key);
				if (!found) {
					found = this.bindingsIn(a, seg.nodes, ctes);
					if (!this.active.size) this.scopeMemo.set(key, found);
				}
				out.push(...found);
			}
			child = a;
		}
		const seen = new Set<string>();
		return out.filter(b => (seen.has(b.name) ? false : (seen.add(b.name), true)));
	}

	/**
	 * The columns of a composite-valued expression, for (expr).field: a
	 * function or aggregate returning a row type, a cast to one, a composite
	 * column, or another field selection.
	 */
	expressionColumns(e: Node | null | undefined): Column[] | undefined {
		if (!e) return undefined;
		switch (e.type) {
			case 'parenthesized_expression':
			case 'term':
				return this.expressionColumns(e.namedChildren[0]);
			case 'window_function':
				return this.expressionColumns(firstChildOfType(e, 'invocation'));
			case 'invocation': {
				const ref = firstChildOfType(e, 'object_reference');
				const name = identText(ref ? field(ref, 'name') : null);
				if (!name) return undefined;
				const f = this.catalog.functionsNamed(name, identText(ref ? field(ref, 'schema') : null))[0];
				if (!f) return undefined;
				const cols = functionColumns(f);
				return cols.length ? cols : this.catalog.typeColumns(f.returns?.replace(/^setof /, ''));
			}
			case 'cast': {
				const type = e.namedChildren[e.namedChildren.length - 1];
				return type ? this.catalog.typeColumns(type.text.toLowerCase()) : undefined;
			}
			case 'field': {
				const name = identText(field(e, 'name'));
				const ref = firstChildOfType(e, 'object_reference');
				const q = identText(ref ? field(ref, 'name') : null);
				const bindings = this.bindingsAt(e);
				const owner = q ? bindings.find(b => b.name === q) : bindings.find(b => b.columns.some(c => c.name === name));
				/* (v): a row variable's own columns */
				if (!q && !owner && name) return this.variableColumns?.(name);
				/* v.col: a composite column of a row variable */
				if (q && !owner && name) return this.catalog.typeColumns(this.variableColumns?.(q)?.find(c => c.name === name)?.type);
				return this.catalog.typeColumns(owner?.columns.find(c => c.name === name)?.type);
			}
			case 'field_selection': {
				const name = identText(field(e, 'name'));
				const inner = this.expressionColumns(field(e, 'expression'));
				return this.catalog.typeColumns(inner?.find(c => c.name === name)?.type);
			}
		}
		return undefined;
	}

	/** output columns of the fragment's whole statement */
	fragmentColumns(): Column[] {
		const st = this.pf.statement();
		return st ? this.outputColumns(st, new Map()) : [];
	}
}

/** columns of a view's query, for the catalog's lazy resolution */
export function viewColumns(rel: Relation, catalog: Catalog): Column[] {
	if (!rel.query) return rel.columns;
	const pf = new ParsedFragment(rel.query.uri, rel.query.text,
		{ start: rel.query.start, end: rel.query.start + rel.query.text.length, kind: 'sql', masks: [] },
		undefined, rel.query.start);
	return new Scope(catalog, pf).fragmentColumns();
}
