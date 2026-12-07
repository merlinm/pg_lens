/* Find references: every place a name resolves to the same definition.
 *
 * The definition is what go to definition finds at the cursor (or, on a
 * definition itself, that definition).  Candidates are the identifiers in
 * the project's files spelled like it; each is resolved the same way, in its
 * own file and scope, and kept when it lands on the same definition.  So
 * two tables' `id` columns, or a column and a variable of the same name, are
 * never mixed up, and only identifiers are looked at: not comments, not
 * string literals (dynamic SQL isn't searched).
 */

import { DocumentModel } from './document';
import { Features } from './features';
import { indexFile } from './indexer';
import { lex, Token } from './lexer';
import { Loc } from './model';

export interface ReferenceFile {
	uri: string;
	text: string;
	features: Features;
	/** a parsed model of the text, if one is at hand (open documents) */
	model?: DocumentModel;
}

const key = (l: Loc) => `${l.uri}#${l.start}`;

/** every definition's name in a file: relations, columns, routines and their arguments */
function definitions(uri: string, text: string): Loc[] {
	const index = indexFile(uri, text);
	const out: Loc[] = [];
	const put = (l?: Loc) => { if (l && l.uri === uri) out.push(l); };
	for (const r of index.relations) {
		put(r.loc);
		for (const c of r.columns) put(c.loc);
	}
	for (const f of index.functions) {
		put(f.loc);
		for (const a of f.args) put(a.loc);
	}
	return out;
}

/** identifiers, unquoted and quoted, here and in dollar-quoted bodies */
function identifiers(text: string, tokens: Token[], out: Token[] = []): Token[] {
	for (const t of tokens) {
		if (t.kind === 'word' || t.kind === 'qident') out.push(t);
		else if (t.kind === 'dollar' && t.bodyStart !== undefined) {
			identifiers(text, lex(text.slice(t.bodyStart, t.bodyEnd), t.bodyStart, false), out);
		}
	}
	return out;
}

export function findReferences(
	at: ReferenceFile, offset: number, files: ReferenceFile[], includeDeclaration: boolean,
): Loc[] {
	const model = at.model ?? new DocumentModel(at.uri, at.text);
	const word = identifiers(model.split.masked, model.split.tokens).find(t => t.start <= offset && offset <= t.end);
	if (!word?.name) return [];
	const name = word.name;

	const targets = new Set<string>();
	const declarations: Loc[] = [];
	const def = definitions(at.uri, at.text).find(l => l.start <= offset && offset <= l.end);
	if (def) {
		targets.add(key(def));
		declarations.push(def);
	} else {
		const r = at.features.resolve(model, offset);
		for (const l of [r?.loc, ...(r?.locs ?? [])]) {
			if (!l) continue;
			targets.add(key(l));
			declarations.push(l);
		}
		/* a name that resolves to nothing may itself be a declaration the index doesn't hold (a PL/pgSQL variable): its uses resolve to it */
		if (!targets.size) {
			const self = { uri: at.uri, start: word.start, end: word.end };
			targets.add(key(self));
			declarations.push(self);
		}
	}

	const out: Loc[] = [];
	const seen = new Set<string>();
	const add = (l: Loc) => {
		const k = key(l);
		if (!seen.has(k)) { seen.add(k); out.push(l); }
	};
	const spelled = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
	for (const f of files) {
		if (!spelled.test(f.text)) continue;
		const m = f.model ?? new DocumentModel(f.uri, f.text);
		const defined = new Set(definitions(f.uri, f.text).map(l => l.start));
		for (const t of identifiers(m.split.masked, m.split.tokens)) {
			if (t.name !== name) continue;
			const loc = { uri: f.uri, start: t.start, end: t.end };
			if (targets.has(key(loc))) {
				if (includeDeclaration) add(loc);
				continue;
			}
			/* a definition of something else with this name (another table's column) */
			if (defined.has(t.start)) continue;
			const r = f.features.resolve(m, t.start);
			if (!r) continue;
			if ((r.loc && targets.has(key(r.loc))) || r.locs?.some(l => targets.has(key(l)))) add(loc);
		}
	}
	if (includeDeclaration) for (const d of declarations) if (!d.uri.startsWith('builtin:')) add(d);
	return out;
}
