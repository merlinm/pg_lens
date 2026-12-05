/* Provider sets: one unqualified name that several schemas define (an
 * adapter pattern; search_path picks one at run time).
 *
 *   npx tsc -p server && node server/out/test/providers.test.js
 *
 * In each case '|' marks the cursor.
 */

import { Catalog } from '../core/catalog';
import { DocumentModel } from '../core/document';
import { Features } from '../core/features';

/* a and b provide c1, c2, c3; c provides c1, c4, c5 */
const SCHEMA = `
CREATE TABLE a.order_raw (c1 INT, c2 TEXT, c3 DATE);
CREATE TABLE b.order_raw (c1 INT, c2 TEXT, c3 DATE);
CREATE VIEW a.v_order AS SELECT c1, c2, c3 FROM a.order_raw;
CREATE VIEW b.v_order AS SELECT c1, c2, c3 FROM b.order_raw;
CREATE VIEW c.v_order AS SELECT 1 AS c1, 'x'::TEXT AS c4, now() AS c5;

CREATE TABLE public.account (id INT, name TEXT);
CREATE TABLE a.account (id INT, other TEXT);
`;
const SCHEMA_URI = 'file:///schema.sql';

const catalog = new Catalog();
catalog.update(SCHEMA_URI, SCHEMA);
const features = new Features(catalog);

let pass = 0;
let fail = 0;
function check(ok: boolean, name: string, got: unknown): void {
	if (ok) pass++; else fail++;
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '\n     got: ' + JSON.stringify(got)}`);
}

function at(marked: string): { model: DocumentModel; offset: number; text: string } {
	const offset = marked.indexOf('|');
	const text = marked.slice(0, offset) + marked.slice(offset + 1);
	return { model: new DocumentModel('file:///case.sql', text), offset, text };
}

/* completion: the union, the common columns first, each saying who provides it */
{
	const { model, offset } = at(`SELECT l.| FROM v_order l`);
	const items = features.complete(model, offset);
	const got = items.map(i => `${i.label}:${i.labelDetail}`);
	check(JSON.stringify(got) === JSON.stringify(['c1:all 3', 'c2:a, b', 'c3:a, b', 'c4:c', 'c5:c']),
		'completion offers every column, tagged with its providers, common ones first', got);
}

/* a qualified name is just that schema's view */
{
	const { model, offset } = at(`SELECT l.| FROM c.v_order l`);
	const got = features.complete(model, offset).map(i => i.label);
	check(JSON.stringify(got) === '["c1","c4","c5"]', 'a qualified name is one provider, not the set', got);
}

/* public is first on the search path, so it wins outright */
{
	const { model, offset } = at(`SELECT x.| FROM account x`);
	const got = features.complete(model, offset).map(i => i.label);
	check(JSON.stringify(got) === '["id","name"]', 'public shadows the other schemas: no provider set', got);
}

/* definition: each provider of the column, or of the relation */
{
	const { model, offset } = at(`SELECT l.c|2 FROM v_order l`);
	const r = features.resolve(model, offset);
	const got = (r?.locs ?? []).map(l => SCHEMA.slice(Math.max(0, SCHEMA.lastIndexOf('\n', l.start)), l.end).trim());
	/* a view's column is defined where its query takes it from: here, each schema's table */
	check(got.length === 2 && got.every(g => g.endsWith('c2')) && got[0].startsWith('CREATE TABLE a.') && got[1].startsWith('CREATE TABLE b.'),
		'definition of a column goes to the providers that have it', got);
}
{
	const { model, offset } = at(`SELECT l.c1 FROM v_or|der l`);
	const r = features.resolve(model, offset);
	const got = (r?.locs ?? []).map(l => SCHEMA.slice(l.start - 2, l.end));
	check(JSON.stringify(got) === '["a.v_order","b.v_order","c.v_order"]', 'definition of the name goes to every provider', got);
}

/* hover says who doesn't provide it */
{
	const { model, offset } = at(`SELECT l.c|4 FROM v_order l`);
	const info = features.resolve(model, offset)?.info ?? '';
	check(info.endsWith('provided by c'), 'hover names the providers that have it', info);
}

/* use site: quiet for any column some provider has; a warning for one none has */
{
	const warn = (marked: string) => {
		const { model, text } = at(marked);
		return features.diagnostics(model).filter(d => d.severity !== 'error' && d.severity !== 'hint').map(d => `${text.slice(d.start, d.end)}: ${d.message}`);
	};
	let got = warn(`SELECT l.c1, l.c4, c5 FROM v_order l|`);
	check(got.length === 0, 'columns some provider has are quiet, even if others lack them', got);
	got = warn(`SELECT l.c1, l.c2x FROM v_order l|`);
	check(JSON.stringify(got) === '["c2x: c2x: no provider of v_order has this column"]', 'alias.column that no provider has: a typo', got);
	got = warn(`SELECT c1 FROM v_order WHERE lower(cx) > 1|`);
	check(JSON.stringify(got) === '["cx: cx: no provider of v_order has this column"]', 'a bare column, when the set is all the statement reads', got);
	got = warn(`SELECT c1, cx FROM v_order JOIN other ON true|`);
	check(got.length === 0, 'a bare column, with a relation from outside the workspace in reach: quiet', got);
	got = warn(`SELECT c1 FROM v_order l JOIN account x ON x.id = l.c1 WHERE name = 'a' AND cx = 1|`);
	check(JSON.stringify(got) === '["cx: cx: no provider of v_order has this column"]', 'a bare column nothing in reach has, everything known: a typo', got);
	got = warn(`SELECT c1 + 1 AS total FROM v_order ORDER BY total|`);
	check(got.length === 0, 'an output alias is not a column', got);
	got = warn(`DO $$\nDECLARE _cx INT;\nBEGIN\n  PERFORM c1 FROM v_order WHERE c1 = _cx;\nEND;\n$$;|`);
	check(got.length === 0, 'a variable is not a column', got);
}

/* definition site: a provider lacking what most others have */
{
	const d = features.diagnostics(new DocumentModel(SCHEMA_URI, SCHEMA)).filter(x => x.severity === 'information');
	const got = d.map(x => `${SCHEMA.slice(x.start - 2, x.end)}: ${x.message}`);
	check(got.length === 1 && got[0].startsWith('c.v_order: c.v_order lacks c2, c3, which most of the 3 providers'),
		'the outlier provider is noted where it is defined; the majority is quiet', got);
}

/* DISTINCT ON: the grammar reads ON (a) * FROM ... as a product unless it's blanked */
{
	const c = new Catalog();
	c.update('file:///d.sql', 'CREATE VIEW d.v AS SELECT DISTINCT ON (a, (b)) * FROM (SELECT 1 AS a, 2 AS b) q;');
	const got = new Features(c).columnsOf('v', 'd');
	check(JSON.stringify(got) === '["a","b"]', 'a view over SELECT DISTINCT ON (...) * has its columns', got);
}

console.log(`${pass} of ${pass + fail} passed`);
process.exit(fail ? 1 : 0);
