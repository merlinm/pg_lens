/* One open document: its statements, functions and DO blocks, and what is in
 * scope at a given offset.
 */

import { identName } from './lexer';
import { split, SplitResult, statementAt, Statement } from './splitter';
import { analyzeBody, BodyAnalysis, createAsMask, Fragment, parseFunctionHeader, PlVar } from './plpgsql';
import { FunctionDef } from './model';
import { bodyStatements } from './indexer';

export interface Routine {
	def: FunctionDef;
	statement: Statement;
	/** the CREATE FUNCTION or DO statement that defines it (nested ones are inside another body) */
	source: { start: number; end: number };
	analysis?: BodyAnalysis;
}

export interface Context {
	/** the SQL or expression around the offset, if any */
	fragment?: Fragment;
	/** variables visible at the offset, innermost first, one per name */
	vars: PlVar[];
	routine?: Routine;
	statement?: Statement;
}

export class DocumentModel {
	readonly split: SplitResult;
	readonly routines: Routine[] = [];

	constructor(readonly uri: string, readonly text: string) {
		this.split = split(text);
		for (const st of this.split.statements) {
			const head = identName(st.tokens[0]);
			if (head === 'create') {
				const def = parseFunctionHeader(this.split.masked, uri, st.tokens);
				if (def && def.body && (def.language === 'plpgsql' || def.language === 'sql' || def.language === undefined)) {
					/* a function without LANGUAGE yet is probably PL/pgSQL being written */
					if (!def.language) def.language = 'plpgsql';
					const r = { def, statement: st, source: { start: st.start, end: st.end } };
					this.routines.push(r);
					this.nested(r);
				}
			} else if (head === 'do') {
				const body = st.tokens.find(t => t.kind === 'dollar' || t.kind === 'string');
				const langAt = st.tokens.findIndex(t => identName(t) === 'language');
				const language = langAt >= 0 ? identName(st.tokens[langAt + 1]) : 'plpgsql';
				if (body && language === 'plpgsql') {
					const start = body.kind === 'dollar' ? body.bodyStart! : body.start + 1;
					const end = body.kind === 'dollar' ? body.bodyEnd! : body.end - 1;
					this.routines.push({
						def: {
							name: 'do', kind: 'function', args: [], setof: false, language,
							loc: { uri, start: st.tokens[0].start, end: st.tokens[0].end }, body: { start, end },
						},
						statement: st,
						source: { start: st.start, end: st.end },
					});
					this.nested(this.routines[this.routines.length - 1]);
				}
			}
		}
	}

	/** functions created inside a body (the DO $code$ ... CREATE FUNCTION pattern), recursively */
	private nested(outer: Routine): void {
		const b = outer.def.body!;
		for (const s of bodyStatements(this.split.masked, b.start, b.end)) {
			const def = parseFunctionHeader(this.split.masked, this.uri, s.tokens);
			if (!def?.body || !(def.language === 'plpgsql' || def.language === 'sql' || def.language === undefined)) continue;
			if (!def.language) def.language = 'plpgsql';
			const r: Routine = { def, statement: outer.statement, source: { start: s.tokens[0].start, end: s.end } };
			this.routines.push(r);
			this.nested(r);
		}
	}

	private analysis(r: Routine): BodyAnalysis {
		if (!r.analysis) r.analysis = analyzeBody(this.split.masked, this.uri, r.def);
		return r.analysis;
	}

	/** the SQL statements and expressions in a routine's body */
	fragmentsOf(r: Routine): Fragment[] {
		return this.analysis(r).fragments;
	}

	/** the innermost routine whose body contains offset */
	routineAt(offset: number): Routine | undefined {
		let best: Routine | undefined;
		for (const r of this.routines) {
			const b = r.def.body;
			if (b && b.start <= offset && offset <= b.end && (!best || b.end - b.start < best.def.body!.end - best.def.body!.start)) best = r;
		}
		return best;
	}

	contextAt(offset: number): Context {
		const routine = this.routineAt(offset);
		if (routine) {
			const a = this.analysis(routine);
			/* the innermost (shortest) fragment containing the offset */
			let fragment: Fragment | undefined;
			for (const f of a.fragments) {
				if (f.start <= offset && offset <= f.end && (!fragment || f.end - f.start < fragment.end - fragment.start)) fragment = f;
			}
			const visible = a.vars
				.filter(v => v.visible.start <= offset && offset <= v.visible.end)
				.sort((x, y) => y.visible.start - x.visible.start);
			const seen = new Set<string>();
			const vars = visible.filter(v => (seen.has(v.name) ? false : (seen.add(v.name), true)));
			return { fragment, vars, routine, statement: routine.statement };
		}
		const statement = statementAt(this.split.statements, offset);
		if (!statement) return { vars: [] };
		const last = statement.tokens[statement.tokens.length - 1];
		const end = Math.max(offset, last.end);
		const masks = createAsMask(this.split.masked, statement.tokens);
		return { fragment: { start: statement.start, end, kind: 'sql', masks }, vars: [], statement };
	}

	/**
	 * every SQL fragment in the document: top-level statements and those in
	 * bodies, and with expressions, PL/pgSQL expressions too (DECLARE
	 * defaults, the right of :=, conditions)
	 */
	allFragments(expressions = false): { fragment: Fragment; routine?: Routine }[] {
		const out: { fragment: Fragment; routine?: Routine }[] = [];
		for (const st of this.split.statements) {
			const routines = this.routines.filter(r => r.statement === st);
			if (routines.length) {
				for (const routine of routines) {
					for (const f of this.analysis(routine).fragments) if (expressions || f.kind === 'sql') out.push({ fragment: f, routine });
				}
				continue;
			}
			const last = st.tokens[st.tokens.length - 1];
			out.push({ fragment: { start: st.start, end: last.end, kind: 'sql', masks: createAsMask(this.split.masked, st.tokens) } });
		}
		return out;
	}

	/** the last SELECT ... INTO before offset that assigns a variable */
	assignmentOf(routine: Routine, name: string, offset: number): Fragment | undefined {
		let best: Fragment | undefined;
		for (const f of this.analysis(routine).fragments) {
			if (f.into?.length === 1 && f.into[0] === name && f.start < offset && (!best || f.start > best.start)) best = f;
		}
		return best;
	}

	/** every parameter and variable a routine declares */
	variables(routine: Routine): PlVar[] {
		return this.analysis(routine).vars;
	}

	varsAt(routine: Routine, offset: number): PlVar[] {
		return this.analysis(routine).vars.filter(v => v.visible.start <= offset && offset <= v.visible.end);
	}
}
