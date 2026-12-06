/* Manifests: which files make up which database.
 *
 *   npx tsc -p server && node server/out/test/workspace.test.js
 */

import * as path from 'path';
import { DocumentModel } from '../core/document';
import { FileSystem, Workspace, toUri } from '../core/workspace';

const ROOT = '/repo';

/* an in-memory tree */
const FILES: Record<string, string> = {
	'etc/processor.files.conf': '# processor\nlib/shared.sql\nsrc/processor/z_tables.sql\nsrc/processor/a_alter.sql\nsrc/processor/fdw.sql\n',
	'etc/orchestrator.files.conf': 'lib/shared.sql\nsrc/orchestrator/orch.sql\n',
	'lib/shared.sql': 'CREATE TABLE deploy.database (name TEXT, host TEXT);',
	/* listed before a_alter.sql, though it sorts after it */
	'src/processor/z_tables.sql': 'CREATE TABLE lease (lease_id BIGINT, rent NUMERIC);',
	'src/processor/a_alter.sql': 'ALTER TABLE lease ADD COLUMN deposit NUMERIC;',
	'src/orchestrator/orch.sql': 'CREATE TABLE job (job_id BIGINT, state TEXT);\nCREATE TABLE secret (k TEXT);',
	/* dynamic SQL, built from adjacent string literals */
	'src/processor/fdw.sql': `DO $$ BEGIN
  EXECUTE 'IMPORT FOREIGN SCHEMA public'
    '  LIMIT TO (job)'
    '  FROM SERVER orchestrator INTO public';
END $$;
SELECT j. FROM job j;`,
	/* scratch: in the tree, in no manifest */
	'src/processor/scratch.sql': 'CREATE TEMP TABLE tmp_stats AS SELECT lease_id, rent * 12 AS annual FROM lease;\nSELECT s. FROM tmp_stats s;',
	'src/orchestrator/notes.sql': 'SELECT j. FROM job j;',
};

const memFs: FileSystem = {
	read: f => FILES[path.relative(ROOT, f)],
	exists: f => path.relative(ROOT, f) in FILES,
	sqlFiles: root => Object.keys(FILES).filter(f => f.endsWith('.sql')).map(f => path.join(root, f)),
	list: dir => Object.keys(FILES)
		.filter(f => path.dirname(path.join(ROOT, f)) === dir)
		.map(f => path.basename(f)),
};

let pass = 0;
let fail = 0;
function check(ok: boolean, name: string, got: unknown): void {
	if (ok) pass++; else fail++;
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : '\n     got: ' + JSON.stringify(got)}`);
}

function complete(ws: Workspace, file: string, before: string): string[] {
	const uri = toUri(path.join(ROOT, file));
	const text = FILES[file];
	const offset = text.indexOf(before) + before.length;
	const { features } = ws.featuresFor(uri, text);
	return features.complete(new DocumentModel(uri, text), offset).map(i => i.label);
}

const ws = new Workspace(memFs);
ws.load([ROOT], { manifests: ['etc/*.files.conf'] });

/* IMPORT FOREIGN SCHEMA: the orchestrator's table, in the processor */
{
	const job = ws.projects.find(p => p.name === 'processor')!.catalog.relation('job');
	check(job?.importedFrom === 'orchestrator' && JSON.stringify(job.columns.map(c => c.name)) === '["job_id","state"]'
		&& job.loc?.uri.endsWith('/src/orchestrator/orch.sql') === true,
		'an imported foreign table has the remote columns and goes to the remote definition', job);
	check(!ws.projects.find(p => p.name === 'processor')!.catalog.relation('secret'), 'LIMIT TO: nothing else is imported', null);
	const labels = complete(ws, 'src/processor/fdw.sql', 'SELECT j.');
	check(JSON.stringify(labels) === '["job_id","state"]', 'completion through an imported table', labels);

	/* the remote table changes: the import follows */
	FILES['src/orchestrator/orch.sql'] = 'CREATE TABLE job (job_id BIGINT, state TEXT, owner TEXT);\nCREATE TABLE secret (k TEXT);';
	ws.update(toUri(path.join(ROOT, 'src/orchestrator/orch.sql')), FILES['src/orchestrator/orch.sql']);
	const after = ws.projects.find(p => p.name === 'processor')!.catalog.relation('job')?.columns.map(c => c.name);
	check(JSON.stringify(after) === '["job_id","state","owner"]', 'an edit to the remote table reaches the import', after);
	FILES['src/orchestrator/orch.sql'] = 'CREATE TABLE job (job_id BIGINT, state TEXT);\nCREATE TABLE secret (k TEXT);';
	ws.update(toUri(path.join(ROOT, 'src/orchestrator/orch.sql')), FILES['src/orchestrator/orch.sql']);
}

/* configuration: imports no statement says, and servers named differently */
{
	const cfg = new Workspace(memFs);
	cfg.load([ROOT], { manifests: ['etc/*.files.conf'], imports: { orchestrator: { processor: ['lease'] } } });
	const lease = cfg.projects.find(p => p.name === 'orchestrator')!.catalog.relation('lease');
	check(lease?.importedFrom === 'processor' && lease.columns.length === 3, 'imports from the configuration', lease);

	FILES['src/processor/fdw.sql'] = FILES['src/processor/fdw.sql'].replace('SERVER orchestrator', 'SERVER orch_link');
	const renamed = new Workspace(memFs);
	renamed.load([ROOT], { manifests: ['etc/*.files.conf'] });
	check(!renamed.projects.find(p => p.name === 'processor')!.catalog.relation('job'), 'an unknown server imports nothing', null);
	renamed.load([ROOT], { manifests: ['etc/*.files.conf'], servers: { orch_link: 'orchestrator' } });
	check(!!renamed.projects.find(p => p.name === 'processor')!.catalog.relation('job'), 'servers maps a server to its project', null);
}

check(JSON.stringify(ws.projects.map(p => p.name)) === '["orchestrator","processor"]',
	'one project per manifest', ws.projects.map(p => p.name));

const processor = ws.projects.find(p => p.name === 'processor')!;
const orchestrator = ws.projects.find(p => p.name === 'orchestrator')!;

check(!!processor.catalog.relation('lease') && !orchestrator.catalog.relation('lease'),
	'a processor table is not in the orchestrator', null);
check(!!processor.catalog.relation('database', 'deploy') && !!orchestrator.catalog.relation('database', 'deploy'),
	'a shared file is in both', null);

const lease = processor.catalog.relation('lease')?.columns.map(c => c.name);
check(JSON.stringify(lease) === '["lease_id","rent","deposit"]',
	'manifest order, not path order: the ALTER listed later applies', lease);

check(!processor.catalog.relation('tmp_stats'),
	'a scratch file adds nothing to the project', null);

const scratch = complete(ws, 'src/processor/scratch.sql', 'SELECT s.');
check(JSON.stringify(scratch) === '["lease_id","annual"]',
	'a scratch file sees its own tables, over the nearest project', scratch);

const notes = complete(ws, 'src/orchestrator/notes.sql', 'SELECT j.');
check(JSON.stringify(notes) === '["job_id","state"]',
	'a scratch file next to orchestrator files resolves against the orchestrator', notes);

const where = ws.featuresFor(toUri(path.join(ROOT, 'src/processor/scratch.sql')), FILES['src/processor/scratch.sql']);
check(where.scratch && where.project === 'scratch, over processor', 'scratch files say where they resolve', where.project);

/* without manifests: everything, in path order */
const all = new Workspace(memFs);
all.load([ROOT], {});
check(all.projects.length === 1 && !!all.projects[0].catalog.relation('job') && !!all.projects[0].catalog.relation('tmp_stats'),
	'no manifests: the whole workspace is one project', all.projects.map(p => p.name));

console.log(`${pass} of ${pass + fail} passed`);
process.exit(fail ? 1 : 0);
