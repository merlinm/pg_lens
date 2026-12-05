/* Renders frames.json (from record.js) to docs/demo.gif: each frame as an
 * editor-like HTML page, screenshotted by headless Chrome, then assembled
 * with ffmpeg.  Needs Google Chrome and ffmpeg.
 *
 *   node docs/demo/render.js
 */
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const W = 900;
const H = 560;
const { file, frames } = JSON.parse(fs.readFileSync(path.join(__dirname, 'frames.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pglens-demo-'));

const KEYWORDS = new Set(('create or replace function returns setof record as language begin end temp table select from where ' +
	'group by update set return query and or not null out declare if then else loop for in perform insert into values ' +
	'join left on order limit is distinct case when').split(' '));
const TYPES = new Set('date bigint numeric text integer int boolean void plpgsql'.split(' '));

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/* just enough highlighting to read like an editor */
function highlight(line) {
	if (/^\s*--/.test(line)) return `<span class=c>${esc(line)}</span>`;
	return line.replace(/('[^']*'?)|(\$\$)|([A-Za-z_][\w]*)|(\d+)|([^'$A-Za-z_\d]+)/g, (m, str, dollar, word, num, other) => {
		if (str) return `<span class=s>${esc(str)}</span>`;
		if (dollar) return `<span class=d>${esc(dollar)}</span>`;
		if (num) return `<span class=n>${num}</span>`;
		if (other) return esc(other);
		const w = word.toLowerCase();
		if (KEYWORDS.has(w)) return `<span class=k>${esc(word)}</span>`;
		if (TYPES.has(w)) return `<span class=t>${esc(word)}</span>`;
		return esc(word);
	});
}

function page(f) {
	const rows = f.lines.map((l, k) => {
		let text = highlight(l);
		if (k === f.cursor.line) text = highlight(l.slice(0, f.cursor.col)) + '<span class=cur></span>' + highlight(l.slice(f.cursor.col));
		return `<div class="row${k === f.cursor.line ? ' active' : ''}"><span class=ln>${k + 1}</span><span class=code>${text || ' '}</span></div>`;
	}).join('');
	let popup = '';
	if (f.popup && f.popup.items.length) {
		const col = f.cursor.col - f.popup.prefix.length;
		popup = `<div class=popup style="top:calc(${f.cursor.line + 1} * var(--lh) + 8px); left:calc(${col} * 1ch + var(--gut))">` +
			f.popup.items.map((i, k) => `<div class="item${k === 0 ? ' sel' : ''}"><span class=icon>◆</span>` +
				`<span class=label><b>${esc(f.popup.prefix)}</b>${esc(i.label.slice(f.popup.prefix.length))}</span>` +
				`<span class=detail>${esc(i.detail || '')}</span></div>`).join('') + '</div>';
	}
	return `<!doctype html><meta charset=utf-8><style>
	:root { --lh: 21px; --gut: 56px; }
	body { margin: 0; width: ${W}px; height: ${H}px; background: #1e2127; font: 14px/var(--lh) Menlo, monospace; color: #abb2bf; overflow: hidden; }
	.bar { height: 34px; background: #16181d; display: flex; align-items: flex-end; font: 13px -apple-system, Helvetica, sans-serif; }
	.tab { background: #1e2127; color: #d7dae0; padding: 8px 16px; margin-left: 10px; border-radius: 6px 6px 0 0; }
	.tab small { color: #7f848e; margin-left: 10px; }
	.editor { position: relative; padding-top: 8px; }
	.row { height: var(--lh); white-space: pre; }
	.row.active { background: #2c313a; }
	.ln { display: inline-block; width: calc(var(--gut) - 16px); padding-right: 16px; text-align: right; color: #4b5263; }
	.code { display: inline-block; }
	.k { color: #c678dd; } .t { color: #e5c07b; } .s { color: #98c379; } .n { color: #d19a66; } .d { color: #e06c75; } .c { color: #7f848e; font-style: italic; }
	.cur { display: inline-block; width: 2px; height: 17px; margin: 0 -1px; vertical-align: -3px; background: #528bff; }
	.popup { position: absolute; background: #21252b; border: 1px solid #3a3f4b; border-radius: 4px; box-shadow: 0 6px 18px rgba(0,0,0,.45); min-width: 330px; padding: 3px 0; }
	.item { display: flex; gap: 10px; padding: 1px 10px; }
	.item.sel { background: #2c4a7a; }
	.icon { color: #61afef; font-size: 10px; }
	.label { color: #d7dae0; } .label b { color: #61afef; font-weight: normal; }
	.detail { margin-left: auto; padding-left: 24px; color: #7f848e; }
	.caption { position: absolute; left: 0; right: 0; bottom: 0; height: 46px; background: #16181d; color: #d7dae0; font: 15px -apple-system, Helvetica, sans-serif;
		display: flex; align-items: center; justify-content: center; gap: 8px; }
	.caption em { color: #e5c07b; font-style: normal; font-family: Menlo, monospace; font-size: 14px; }
	</style>
	<div class=bar><div class=tab>${esc(file)}<small>PG Lens · no database connection</small></div></div>
	<div class=editor>${rows}${popup}</div>
	<div class=caption><em>tmp_totals</em> only exists while the function runs. PG Lens reads its columns from the code.</div>`;
}

/* each distinct frame once; the concat list repeats them for their durations */
const list = [];
frames.forEach((f, k) => {
	const html = path.join(tmp, `f${String(k).padStart(3, '0')}.html`);
	const png = html.replace(/html$/, 'png');
	fs.writeFileSync(html, page(f));
	cp.execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
		`--window-size=${W},${H}`, `--screenshot=${png}`, 'file://' + html], { stdio: 'ignore' });
	list.push(`file '${png}'`, `duration ${(f.ms / 1000).toFixed(3)}`);
	process.stdout.write(`\rframe ${k + 1}/${frames.length}`);
});
list.push(list[list.length - 2]);              // the concat demuxer drops the last duration otherwise
fs.writeFileSync(path.join(tmp, 'list.txt'), list.join('\n') + '\n');

const out = path.join(__dirname, '..', 'demo.gif');
cp.execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(tmp, 'list.txt'),
	'-vf', 'fps=20,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none', '-loop', '0', out], { stdio: 'inherit' });
console.log(`\n${out}: ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
fs.rmSync(tmp, { recursive: true });
