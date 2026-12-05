/* Records the demo: drives the real server over LSP, typing a line into
 * workspace/close_month.sql one character at a time, and saves what
 * completion returns at each step to frames.json for render.js.
 *
 *   node docs/demo/record.js && node docs/demo/render.js
 *
 * Run from the repository root after `npx tsc -p server`.
 */
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const rpc = require('../../server/node_modules/vscode-jsonrpc/node');

const root = path.join(__dirname, 'workspace');
const file = path.join(root, 'close_month.sql');
const uri = 'file://' + file;

/* the edit: type, pause on the popup, narrow it, accept, finish the line */
const SCRIPT = [
	{ type: '  RETURN QUERY SELECT * FROM tmp_totals t WHERE t.' },
	{ hold: 1800 },
	{ type: 'to' },
	{ hold: 700 },
	{ accept: 'total' },
	{ type: ' > 0;' },
	{ hold: 2500 },
];
const TYPE_MS = 70;

(async () => {
	const proc = cp.spawn(process.execPath, [path.join(__dirname, '../../server/out/server.js'), '--stdio']);
	const c = rpc.createMessageConnection(new rpc.StreamMessageReader(proc.stdout), new rpc.StreamMessageWriter(proc.stdin));
	c.onRequest('client/registerCapability', () => null);
	c.listen();
	await c.sendRequest('initialize', {
		processId: process.pid, rootUri: 'file://' + root,
		workspaceFolders: [{ uri: 'file://' + root, name: 'demo' }], capabilities: {},
	});
	c.sendNotification('initialized', {});

	const lines = fs.readFileSync(file, 'utf8').replace(/\n$/, '').split('\n');
	const L = lines.indexOf('END;') - 1;          // the empty line before END;
	let version = 1;
	c.sendNotification('textDocument/didOpen', { textDocument: { uri, languageId: 'sql', version, text: lines.join('\n') } });

	const frames = [];
	let line = '';
	let popup;                                     // { start, items } while open
	const snap = (ms) => frames.push({
		lines: lines.map((l, k) => (k === L ? line : l)), cursor: { line: L, col: line.length }, ms,
		popup: popup && { items: popup.items.filter(i => i.label.startsWith(line.slice(popup.start))), prefix: line.slice(popup.start) },
	});
	const complete = async () => {
		const r = await c.sendRequest('textDocument/completion', { textDocument: { uri }, position: { line: L, character: line.length } });
		return (r.items || r).map(i => ({ label: i.label, detail: i.detail }));
	};

	snap(900);
	for (const step of SCRIPT) {
		if (step.hold) { frames[frames.length - 1].ms += step.hold; continue; }
		if (step.accept) {
			line = line.slice(0, popup.start) + step.accept;
			c.sendNotification('textDocument/didChange', { textDocument: { uri, version: ++version }, contentChanges: [{ text: lines.map((l, k) => (k === L ? line : l)).join('\n') }] });
			popup = undefined;
			snap(400);
			continue;
		}
		for (const ch of step.type) {
			line += ch;
			c.sendNotification('textDocument/didChange', { textDocument: { uri, version: ++version }, contentChanges: [{ text: lines.map((l, k) => (k === L ? line : l)).join('\n') }] });
			if (ch === '.') popup = { start: line.length, items: await complete() };
			else if (!/\w/.test(ch)) popup = undefined;
			snap(TYPE_MS);
		}
	}
	fs.writeFileSync(path.join(__dirname, 'frames.json'), JSON.stringify({ file: 'close_month.sql', frames }, null, 1));
	const shown = frames.find(f => f.popup)?.popup.items.map(i => i.label);
	console.log(`${frames.length} frames; the popup offered: ${JSON.stringify(shown)}`);
	proc.kill();
	process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
