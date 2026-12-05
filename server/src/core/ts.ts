/* tree-sitter, for one SQL statement or expression at a time */

import Parser = require('tree-sitter');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const SQL = require('@maximjov/tree-sitter-sql');

export type Node = Parser.SyntaxNode;

const parser = new Parser();
parser.setLanguage(SQL);

export function parse(text: string): Parser.Tree {
	return parser.parse(text, undefined, { bufferSize: Math.max(1024, text.length * 2 + 16) });
}

export function ancestors(n: Node | null): Node[] {
	const out: Node[] = [];
	for (let p = n?.parent ?? null; p; p = p.parent) out.push(p);
	return out;
}

export function childrenOfType(n: Node, type: string): Node[] {
	return n.namedChildren.filter(c => c.type === type);
}

export function firstChildOfType(n: Node, type: string): Node | undefined {
	return n.namedChildren.find(c => c.type === type);
}

export function field(n: Node, name: string): Node | null {
	return n.childForFieldName(name);
}

/** an identifier node's name: unquoted lowercased, quoted as written */
export function identText(n: Node | null | undefined): string | undefined {
	if (!n) return undefined;
	const t = n.text;
	if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) return t.slice(1, -1).replace(/""/g, '"');
	return t.toLowerCase();
}

export function hasError(n: Node): boolean {
	return n.hasError;
}

export function walk(n: Node, visit: (n: Node) => void): void {
	visit(n);
	for (const c of n.namedChildren) walk(c, visit);
}
