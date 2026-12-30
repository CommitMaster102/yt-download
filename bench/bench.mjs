// Speed and memory on THIS computer. Not part of the GitHub workflows, because their machines change speed from run to run.
//   npm run bench            measure and compare with your last saved run
//   npm run bench -- --save  also save this run (bench/results.json, not in git)
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';
import { found, launch, open, SCRIPT } from '../tests/browser.mjs';
import { installedEngine } from '../tests/engine.mjs';
import { api, BASE, download, KIND, ROOT, start, WINDOWS } from '../tests/start.mjs';

const results = {};
const add = (name, value, unit) => { results[name] = { value: +value.toFixed(value < 10 ? 2 : 0), unit }; process.stdout.write('.'); };
const median = (list) => list.sort((a, b) => a - b)[list.length >> 1];
const time = async (run) => { const t = performance.now(); await run(); return performance.now() - t; };
const repeat = async (times, run) => { const all = []; for (let i = 0; i < times; i++) all.push(await time(() => run(i))); return median(all); };
const memory = (pid) => (WINDOWS ? +execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: 'utf8' }) / 1048576
  : +execFileSync('ps', ['-o', 'rss=', '-p', pid], { encoding: 'utf8' }) / 1024);

// ---------- the button ----------
const script = SCRIPT();
add('button: size', script.length / 1024, 'KB');
add('button: read by the browser', await repeat(31, (i) => new vm.Script(`${script}\n//${i}`)), 'ms');
let browser;
try { browser = await launch(); } catch { console.log('\nChrome was not found, so the panel is not measured. Set CHROME to its path.'); }
if (browser) {
  const context = await browser.newContext();
  await context.route('**/*', (r) => r.fulfill({ contentType: 'text/html', body: `<title>x</title>${'<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">'.repeat(1500)}` }));
  const cost = async (run) => {
    const page = await context.newPage();
    await page.addInitScript(`window.GM_getValue=(k,d)=>d;window.GM_setValue=window.GM_registerMenuCommand=window.GM_xmlhttpRequest=()=>{};{const t=performance.now();${run ? script : ''};window.__cost=performance.now()-t}`);
    await page.goto('https://bench.test/');
    const value = await page.evaluate(() => window.__cost);
    await page.close();
    return value;
  };
  const costs = [];
  for (let i = 0; i < 15; i++) costs.push(await cost(true));
  add('button: cost on a page without video', median(costs), 'ms');
  const id = 'AAAAAAAAAAA';
  const page = await open(browser, 'https://www.youtube.com/watch?v=' + id, { helper: (where) => (where === '/jobs' ? { ok: true, jobs: [] } : { ok: true, ms: 1, items: [found(id, 'x')] }) });
  await page.button.waitFor();
  await page.evaluate((videoId) => { const f = { mimeType: 'video/mp4; codecs="avc1"', height: 1080, width: 1920, contentLength: '9' }; document.getElementById('movie_player').getPlayerResponse = () => ({ videoDetails: { videoId, lengthSeconds: '9' }, streamingData: { adaptiveFormats: Array(30).fill(f) } }); }, id);
  add('panel: click until all formats show', await page.evaluate(() => {
    const root = document.getElementById('yt-download-button').shadowRoot;
    const button = root.querySelector('.main');
    const all = [];
    for (let i = 0; i < 31; i++) { const t = performance.now(); button.click(); root.querySelector('.panel').getBoundingClientRect(); if (!/Best \(1080p\)/.test(root.querySelector('.chips').textContent)) return -1; all.push(performance.now() - t); button.click(); }
    return all.sort((a, b) => a - b)[15];
  }), 'ms');
  // After a change of video, in a script manager that keeps the button apart from the page
  add('panel: the same after a change of video', await page.evaluate((next) => {
    const root = document.getElementById('yt-download-button').shadowRoot, player = document.getElementById('movie_player');
    const response = player.getPlayerResponse();
    delete player.getPlayerResponse;
    response.videoDetails.videoId = next;
    history.pushState({}, '', '/watch?v=' + next);
    document.dispatchEvent(new CustomEvent('yt-navigate-finish', { detail: { response: { playerResponse: response } } }));
    const all = [];
    for (let i = 0; i < 31; i++) { const t = performance.now(); root.querySelector('.main').click(); root.querySelector('.panel').getBoundingClientRect(); if (!/Best \(1080p\)/.test(root.querySelector('.chips').textContent)) return -1; all.push(performance.now() - t); root.querySelector('.main').click(); }
    return all.sort((a, b) => a - b)[15];
  }, 'BBBBBBBBBBB'), 'ms');
  // Every tick, scroll and format draws the panel again, so this must not depend on the length of a playlist
  const items = Array.from({ length: 5000 }, (_, i) => ({ index: '0', info: { id, title: 'Video ' + i, url: 'https://www.youtube.com/watch?v=' + String(i).padStart(11, '0') }, formats: [] }));
  const long = await open(browser, 'https://www.youtube.com/playlist?list=PL1', { helper: (where, q) => (where === '/jobs' ? { ok: true, jobs: [] } : { ok: true, items: items.slice(q.from, +q.from + 1000), more: q.from < 4000 }) });
  await long.button.click();
  await long.root.getByText('5,000 videos').waitFor();
  add('panel: a tick in a list of 5,000 videos', await long.evaluate(() => {
    const root = document.getElementById('yt-download-button').shadowRoot, all = [];
    for (let i = 0; i < 31; i++) { const t = performance.now(); root.querySelector('.row input').click(); root.querySelector('.panel').getBoundingClientRect(); all.push(performance.now() - t); }
    return all.sort((a, b) => a - b)[15];
  }), 'ms');
  await browser.close();
}

// ---------- the helper ----------
const wake = async () => { const h = await start(); await h.stop(); };
await wake(); // builds what it needs once
const plain = await start();
add('helper: one request', await repeat(300, () => api('/ping')), 'ms');
for (let i = 0; i < 40; i++) await api('/probe', { url: `http://127.0.0.1/v?id=${i}` });
add('helper: the same video again', await repeat(50, () => api('/probe', { url: 'http://127.0.0.1/v?id=39' })), 'ms');
add('helper: memory after 40 videos', memory(plain.process.pid), 'MB');
for (let i = 0; i < 10; i++) await api('/start', { format: 'best', items: JSON.stringify(Array.from({ length: 500 }, (_, n) => [`http://127.0.0.1/v?id=${i}_${n}&seconds=60`, '', 'x'])) });
add('helper: the list of 5,000 downloads', await repeat(50, () => api('/jobs')), 'ms'); // the panel asks for it 4 times a second
await api('/cancel', { id: 'all' });
await plain.stop();
const wakes = [];
for (let i = 0; i < 7; i++) {
  const h = await start();
  await h.stop();
  const t = performance.now();
  const p = h.launch();
  for (;;) { try { await fetch(BASE + '/ping', { method: 'POST' }); break; } catch { await sleep(2); } }
  wakes.push(performance.now() - t);
  p.kill('SIGKILL');
  await new Promise((r) => p.on('exit', r));
}
add('helper: waking up', median(wakes), 'ms');

// ---------- with the real yt-dlp ----------
const engine = process.env.TEST_ENGINE || installedEngine();
if (!engine || spawnSync('ffmpeg', ['-version']).error) console.log('\nThe real yt-dlp or ffmpeg was not found, so real downloads are not measured. Run the setup first.');
else {
  const exe = path.join(engine, fs.readdirSync(engine).find((f) => /^yt-dlp/.test(f)));
  add('yt-dlp: starting', await repeat(5, () => execFileSync(exe, ['--version'])), 'ms');
  // A 15 MB video in 60 pieces, from a server that gives each connection 1.5 MB/s after 40 ms
  const piece = Buffer.alloc(250000, 0x47);
  const web = http.createServer((q, r) => setTimeout(() => {
    if (q.url.includes('.m3u8')) return r.end(`#EXTM3U\n#EXT-X-TARGETDURATION:2\n${Array.from({ length: 60 }, (_, i) => `#EXTINF:2,\n/${i}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`);
    let sent = 0;
    const next = () => { r.write(piece.subarray(sent, sent += 25000)); sent < piece.length ? setTimeout(next, 25000 / 1500) : r.end(); };
    return q.method === 'HEAD' ? r.end() : next();
  }, 40));
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${web.address().port}/v.m3u8`;
  const h = await start({ engine });
  add('lookup: first time', await time(() => api('/probe', { url })), 'ms');
  add('lookup: from memory', await repeat(20, () => api('/probe', { url })), 'ms');
  let j;
  add('download: 15 MB in 60 pieces', await time(async () => { j = await download(url, 'best', 'small'); }) / 1000, 's');
  if (j.state === 'done') add('download: time spent by this tool', j.ms.start, 'ms');
  else console.log('\nThe test download failed:', j.error);
  await h.stop();
  web.close();
}

// ---------- the table ----------
const file = path.join(ROOT, 'bench', 'results.json');
let old = {};
try { old = JSON.parse(fs.readFileSync(file, 'utf8')).results; } catch { /* first run */ }
console.log(`\n\n${os.cpus()[0].model.trim()}, ${process.platform}, helper ${KIND}\n`);
for (const [name, { value, unit }] of Object.entries(results)) {
  const change = old[name]?.value ? (value / old[name].value - 1) * 100 : 0;
  console.log(`${name.padEnd(38)} ${String(value).padStart(8)} ${unit.padEnd(3)} ${old[name] ? `${change > 0 ? '+' : ''}${change.toFixed(0)}%${change > 25 ? '  slower or bigger than before' : ''}` : ''}`);
}
if (process.argv.includes('--save')) { fs.writeFileSync(file, JSON.stringify({ date: new Date().toISOString(), results }, null, 1)); console.log('\nSaved. The next run compares with this one.'); }
process.exit(0);
