/* The flattened tree-sitter view used by semantic highlighting.
 *
 * Everything else (completion, definitions, diagnostics) lives in core/ and
 * needs no database; the old table_columns / function_args tables are gone.
 */

import * as types from './types';
import { parse } from '../core/ts';
import { Node } from '../core/ts';

export function flatten(doc: string): types.flattenedStmts {
	const out: types.flattenedStmts = [];
	dfsFlatten(parse(doc).rootNode, '', out);
	return out;
}

function dfsFlatten(node: Node, path: string, ret: types.flattenedStmts): void {
	const { startPosition, endPosition, type } = node;
	const coord = `${startPosition.row}:${startPosition.column} - ${endPosition.row}:${endPosition.column}`;
	if (type === 'column_definition' || type === 'function_argument' || type === 'object_reference') {
		path += `=${node.text.replace(/\n/g, '\\n')}`;
	}
	ret.push({ coords: coord, parsed: type, id: node.text.replace(/\n/g, '\\n'), path });
	path += `/${type}`;
	for (const child of node.children) dfsFlatten(child, path, ret);
}
