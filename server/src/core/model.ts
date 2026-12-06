/* What the workspace scan knows: relations, composite types and functions,
 * each with the location it was defined at.
 */

export interface Loc {
	uri: string;
	start: number;
	end: number;
}

export interface Column {
	name: string;
	type?: string;
	loc?: Loc;
	/** a column of a provider set: the schemas that provide it, and where each defines it */
	providers?: string[];
	locs?: Loc[];
}

export type RelationKind = 'table' | 'view' | 'type' | 'cte' | 'subquery' | 'function' | 'values';

export interface Relation {
	schema?: string;
	name: string;
	kind: RelationKind;
	columns: Column[];
	loc?: Loc;
	/** views: the defining query, resolved lazily once every table is known */
	query?: { uri: string; start: number; end: number; text: string };
	/** CREATE TABLE ... PARTITION OF: columns come from the parent */
	partitionOf?: { schema?: string; name: string };
	/** CREATE TABLE x (LIKE y, ...): y's columns come first */
	like?: { schema?: string; name: string }[];
	resolved?: boolean;
	/**
	 * A provider set: one unqualified name that several schemas define, none
	 * of them public (an adapter pattern; search_path picks one at run
	 * time).  The relation is their union; each column says who provides it.
	 */
	providers?: Relation[];
	/** a foreign table brought in by IMPORT FOREIGN SCHEMA: the server it came through */
	importedFrom?: string;
	/** a type that isn't a composite: it has no columns */
	typeKind?: 'enum' | 'domain' | 'range' | 'base';
}

export type ArgMode = 'in' | 'out' | 'inout' | 'variadic' | 'table';

export interface Arg {
	name?: string;
	type: string;
	mode: ArgMode;
	hasDefault: boolean;
	loc?: Loc;
}

export interface FunctionDef {
	schema?: string;
	name: string;
	kind: 'function' | 'procedure' | 'aggregate';
	args: Arg[];
	returns?: string;
	setof: boolean;
	language?: string;
	loc: Loc;
	/** an aggregate's FINALFUNC, whose return type is the aggregate's (resolved by the catalog) */
	finalfunc?: { schema?: string; name: string };
	/** body offsets in the document (inside the quotes) */
	body?: { start: number; end: number };
}

/** an ALTER TABLE ... ADD COLUMN, applied after every file is read */
export interface ColumnAddition {
	schema?: string;
	table: string;
	column: Column;
}

/**
 * IMPORT FOREIGN SCHEMA remote [LIMIT TO (...) | EXCEPT (...)] FROM SERVER s
 * INTO local: tables of another database, made local.  Found in code and in
 * the strings dynamic SQL is built from.
 */
export interface ForeignImport {
	remoteSchema: string;
	/** LIMIT TO: only these; EXCEPT: all but these; neither: all */
	limitTo?: string[];
	except?: string[];
	server: string;
	into: string;
}

export interface FileIndex {
	uri: string;
	relations: Relation[];
	functions: FunctionDef[];
	additions: ColumnAddition[];
	imports?: ForeignImport[];
	triggers?: TriggerDef[];
}

/** CREATE TRIGGER ... ON table ... EXECUTE FUNCTION function(): NEW and OLD in it are rows of the table */
export interface TriggerDef {
	table: { schema?: string; name: string };
	function: { schema?: string; name: string };
}

export function qualified(schema: string | undefined, name: string): string {
	return schema ? `${schema}.${name}` : name;
}

/** columns a function returns as a row: OUT/INOUT/TABLE arguments */
export function functionColumns(f: FunctionDef): Column[] {
	return f.args
		.filter(a => (a.mode === 'out' || a.mode === 'inout' || a.mode === 'table') && a.name)
		.map(a => ({ name: a.name!, type: a.type, loc: a.loc }));
}
