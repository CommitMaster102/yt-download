// Builds a test copy of the helper in a new folder and starts it. The installed one is never touched:
// the copy has its own port, key and home folder.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const WINDOWS = process.platform === 'win32';
export const KIND = process.env.HELPER || (WINDOWS ? 'cs' : 'py'); // HELPER=cs on Linux uses Mono
export const PORT = 47913;
export const KEY = 'test-key';
const PYTHON = process.env.PYTHON || (WINDOWS ? 'python' : 'python3');
const FAKE = path.join(ROOT, 'tests', 'fake', 'fake.py');
const all = [];

function compile(source, target, define) {
  const csc = ['Framework64', 'Framework'].map((f) => path.join(process.env.SystemRoot || '', 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find((f) => WINDOWS && fs.existsSync(f));
  if (csc) execFileSync(csc, ['/nologo', `/out:${target}`, ...(define ? [`/define:${define}`] : []), '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll', source]);
  else execFileSync('mcs', ['-langversion:5', `-out:${target}`, ...(define ? [`-d:${define}`] : []), '-r:System.IO.Compression.FileSystem', '-r:System.Web.Extensions', source]);
}

/** Packs files into a zip: { 'name/in/the.zip': 'file on the disk' } */
export function zip(target, files) {
  execFileSync(PYTHON, ['-c', 'import json, sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z:\n    for name, file in json.loads(sys.argv[2]).items(): z.write(file, name)', target, JSON.stringify(files)]);
  return target;
}

function swap(text, from, to) {
  if (text.split(from).length !== 2) throw new Error(`The tests expect exactly one "${from}" in the helper`);
  return text.replace(from, () => to);
}

/** A new folder that is deleted when the tests end */
export function folder(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  all.push(dir);
  return dir;
}
const shared = folder('ytdl-build-');

function programs() {
  // The stand ins for yt-dlp, ffmpeg and ffprobe, made once
  const bin = path.join(shared, 'bin');
  if (fs.existsSync(bin)) return bin;
  fs.mkdirSync(bin);
  if (WINDOWS) {
    compile(path.join(ROOT, 'tests', 'fake', 'stub.cs'), path.join(shared, 'stub.exe'));
    for (const n of ['yt-dlp', 'ffmpeg', 'ffprobe', 'deno']) fs.copyFileSync(path.join(shared, 'stub.exe'), path.join(bin, n + '.exe'));
  } else for (const n of ['yt-dlp', 'ffmpeg', 'ffprobe', 'deno', 'zenity', 'osascript']) fs.writeFileSync(path.join(bin, n), `#!/bin/sh\nexec "${PYTHON}" "${FAKE}" ${n} "$@"\n`, { mode: 0o755 });
  return bin;
}

/** options: engine (folder with the real yt-dlp), local (allow links to this computer), idle (seconds), card, noDash (an FFmpeg like the one of Homebrew), args, github (an address that stands in for GitHub) */
export async function start(options = {}) {
  const o = { local: true, idle: 0, card: '', args: [], ...options };
  // An awkward name on purpose: spaces, % and accents must all work
  const dir = folder('ytdl 100% ñ ');
  const home = path.join(dir, 'home');
  for (const f of ['Music', 'Videos', 'Movies']) fs.mkdirSync(path.join(home, f), { recursive: true });
  const engine = path.join(dir, 'engine-000000000000');
  const engineFile = WINDOWS ? 'yt-dlp.exe' : process.platform === 'darwin' && KIND === 'py' ? 'yt-dlp_macos' : `yt-dlp_linux${process.arch === 'arm64' && KIND === 'py' ? '_aarch64' : ''}`;
  // Not cpSync: on Windows it writes to the wrong folder when a name has accents
  if (o.engine) await fs.promises.cp(o.engine, engine, { recursive: true, verbatimSymlinks: true });
  else {
    fs.mkdirSync(engine);
    fs.copyFileSync(path.join(programs(), 'yt-dlp' + (WINDOWS ? '.exe' : '')), path.join(engine, engineFile));
  }
  fs.writeFileSync(path.join(dir, 'engine.txt'), 'engine-000000000000');
  fs.writeFileSync(path.join(dir, 'key.txt'), KEY);
  for (const f of ['button.js', 'setup.html']) fs.copyFileSync(path.join(ROOT, 'button', f), path.join(dir, f));

  let source = fs.readFileSync(path.join(ROOT, 'helper', `helper.${KIND}`), 'utf8').replace(/\r\n/g, '\n');
  let command;
  // Without a stand in, no test may ask the real GitHub
  source = swap(swap(source, KIND === 'py' ? "'https://github.com/'" : '"https://github.com/"', JSON.stringify(o.github || 'http://127.0.0.1:9/')), KIND === 'py' ? "'https://api.github.com/repos/'" : '"https://api.github.com/repos/"', JSON.stringify((o.github || 'http://127.0.0.1:9/') + 'repos/'));
  if (KIND === 'py') {
    source = swap(source, '\nPORT = 47813\n', `\nPORT = ${PORT}\n`);
    if (o.local) source = swap(source, '\nALLOW_LOCAL = False\n', '\nALLOW_LOCAL = True\n');
    if (o.listLimit) source = swap(source, 'LIST_LIMIT = 60', `LIST_LIMIT = ${o.listLimit}`);
    if (o.idle) source = swap(swap(source, 'IDLE_LIMIT = 300', `IDLE_LIMIT = ${o.idle}`), 'await asyncio.sleep(15)', 'await asyncio.sleep(0.2)');
    fs.writeFileSync(path.join(dir, 'helper.py'), source);
    command = [PYTHON, path.join(dir, 'helper.py')];
  } else {
    source = swap(source, 'const int Port = 47813;', `const int Port = ${PORT};`);
    if (!o.local) source = source.replace('#if !TEST', '#if TEST');
    if (o.listLimit) source = swap(source, 'ListLimit = TimeSpan.FromSeconds(60)', `ListLimit = TimeSpan.FromSeconds(${o.listLimit})`);
    if (o.idle) source = swap(swap(source, 'IdleLimit = TimeSpan.FromMinutes(5)', `IdleLimit = TimeSpan.FromSeconds(${o.idle})`), 'null, 15000, 15000', 'null, 200, 200');
    const id = `helper-${o.local}-${o.idle}-${o.listLimit}-${(o.github || '').replace(/\W+/g, '')}`;
    const built = path.join(shared, id + '.exe');
    if (!fs.existsSync(built)) {
      fs.writeFileSync(path.join(shared, id + '.cs'), source);
      compile(path.join(shared, id + '.cs'), built, 'TEST');
    }
    fs.copyFileSync(built, path.join(dir, 'helper.exe'));
    command = [...(WINDOWS ? [] : ['mono']), path.join(dir, 'helper.exe')];
  }

  const log = path.join(dir, 'log');
  fs.mkdirSync(log);
  const env = { ...process.env, HOME: home, FAKE_LOG: log, FAKE_CARD: o.card, FAKE_NO_DASH: o.noDash ? '1' : '', FAKE_SCRIPT: FAKE, FAKE_PYTHON: PYTHON, XDG_CONFIG_HOME: path.join(home, '.config'), LOCALAPPDATA: path.join(home, 'Local'), APPDATA: path.join(home, 'Roaming') };
  if (!o.engine) {
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
    env[key] = programs() + path.delimiter + env[key];
  }
  const from = path.join(home, 'from'); // the setup starts it from the unpacked zip, not from its own folder
  const launch = (args = o.args) => {
    fs.mkdirSync(from, { recursive: true });
    const [program, ...line] = [...h.launcher, ...command, ...args];
    return spawn(program, line, { cwd: from, env, stdio: ['ignore', 'pipe', 'pipe'] });
  };
  // Where browsers keep their profiles on this system
  const at = KIND === 'cs' ? 0 : process.platform === 'darwin' ? 1 : 2;
  const place = [home, path.join(home, 'Library', 'Application Support'), path.join(home, '.config')][at];
  const browsers = Object.fromEntries(Object.entries({
    Brave: ['Local/BraveSoftware/Brave-Browser/User Data', 'BraveSoftware/Brave-Browser', 'BraveSoftware/Brave-Browser'],
    Chrome: ['Local/Google/Chrome/User Data', 'Google/Chrome', 'google-chrome'],
    Edge: ['Local/Microsoft/Edge/User Data', 'Microsoft Edge', 'microsoft-edge'],
    Vivaldi: ['Local/Vivaldi/User Data', 'Vivaldi', 'vivaldi'],
    Opera: ['Roaming/Opera Software/Opera Stable', 'com.operasoftware.Opera', 'opera'],
    'Opera GX': ['Roaming/Opera Software/Opera GX Stable', 'com.operasoftware.OperaGX', 'opera-gx'],
    Chromium: ['Local/Chromium/User Data', 'Chromium', 'chromium'],
  }).map(([name, where]) => [name, path.join(place, where[at])]));
  const h = { dir, home, from, source, launcher: [], version: source.match(/V(?:ERSION|ersion) = ['"]([\d.]+)/)[1], engineFile, browsers, launch, videos: path.join(home, process.platform === 'darwin' ? 'Movies' : 'Videos'), music: path.join(home, 'Music'), output: '' };
  const awake = async (answers = true) => {
    h.process = launch();
    h.exited = new Promise((r) => h.process.on('exit', r));
    for (const s of ['stdout', 'stderr']) h.process[s].on('data', (d) => { h.output += d; });
    for (let i = 0; ; i++) {
      try { const { ok, status } = await api('/ping'); if (ok || (!answers && status)) break; } catch { /* not awake yet */ }
      if (i > 200 || h.process.exitCode !== null) throw new Error(`The helper did not start (code ${h.process.exitCode}): ${h.output}`);
      await sleep(50);
    }
  };
  h.log = () => fs.readdirSync(log).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(fs.readFileSync(path.join(log, f), 'utf8')));
  h.stop = async () => { h.process.kill('SIGKILL'); await h.exited; if (WINDOWS && h.renewed) execFileSync('powershell', ['-NoProfile', '-Command', `Get-NetTCPConnection -State Listen -LocalPort ${PORT} -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-Process -Id $_.OwningProcess; Stop-Process -Force -InputObject $p; $p.WaitForExit() }; exit 0`]); };
  h.restart = async (between = () => {}, answers = true) => { await h.stop(); await between(); await awake(answers); };
  await awake();
  return h;
}

export const BASE = `http://127.0.0.1:${PORT}`;
export async function api(where, body = {}, headers = {}) {
  const r = await fetch(BASE + where, { method: 'POST', headers: { 'X-Key': KEY, ...headers }, body: new URLSearchParams(body) });
  return r.status === 200 ? r.json() : { ok: false, status: r.status };
}
export const job = async (id) => (await api('/jobs')).jobs.find((j) => j.id === id);
export const ended = (j) => ['done', 'error', 'cancelled', 'interrupted'].includes(j.state);
export async function wait(id, limit = 60000) {
  for (const end = Date.now() + limit; Date.now() < end; await sleep(25)) {
    const j = await job(id);
    if (ended(j)) return j;
  }
  throw new Error('A download never ended');
}
export async function download(url, format = 'best', style = '', index = '') {
  const { id, error } = await api('/start', { url, format, style, index });
  if (!id) throw new Error(error);
  return wait(id);
}
export async function until(check, what, limit = 10000) {
  for (const end = Date.now() + limit; Date.now() < end; await sleep(50)) if (await check()) return;
  throw new Error('Waited too long for: ' + what);
}
export function alive(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  // Linux keeps the number of an ended program until its parent asks for it
  try { return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return process.platform !== 'linux'; }
}

process.on('exit', () => { for (const d of all) try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* the system clears its temp folder */ } });
