// Installs the tool for real on this computer, so it runs only on GitHub's machines (or with ALLOW_SETUP_TEST=1).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { installedFolder } from './engine.mjs';
import { unpack } from './package.mjs';
import { ROOT, until, WINDOWS } from './start.mjs';

const allowed = process.env.GITHUB_ACTIONS || process.env.ALLOW_SETUP_TEST;
const dir = installedFolder();
const BASE = 'http://127.0.0.1:47813';
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8').trim();
const ask = async (where, body = '') => (await fetch(BASE + where, { method: 'POST', headers: { 'X-Key': read('key.txt') }, body, signal: AbortSignal.timeout(120000) })).json();

let unpacked;
function setup(answers, ...args) {
  unpacked ||= unpack();
  const r = WINDOWS
    ? spawnSync('cmd', ['/d', '/s', '/c', `""${path.join(unpacked, 'setup.cmd')}""`], { input: answers, encoding: 'utf8', windowsVerbatimArguments: true, timeout: 400000 })
    : spawnSync('bash', [path.join(unpacked, 'setup.sh'), ...args], { encoding: 'utf8', timeout: 400000 });
  return { ...r, text: `${r.stdout}\n${r.stderr}` };
}
// The setup starts the helper and ends at once, so the helper may need a moment
const awake = () => until(async () => { try { return (await ask('/ping')).ok; } catch { return false; } }, 'the helper to answer', 20000);
const stop = () => (WINDOWS ? spawnSync('taskkill', ['/F', '/IM', 'YTDownload.exe']) : spawnSync('pkill', ['-9', '-f', path.join(dir, 'helper.py')]));

describe('setup', { skip: !allowed && 'it would change your installed copy' }, () => {
  test('installs everything', () => {
    const r = setup('\n\n');
    assert.match(r.text, /Done\. Finish in/, r.text);
    assert.match(r.text, /Found \w+ in |No script manager in |could not be checked/, r.text);
    for (const f of ['key.txt', 'engine.txt', 'button.js', WINDOWS ? 'YTDownload.exe' : 'helper.py']) assert.ok(fs.existsSync(path.join(dir, f)), f);
  });
  test('the helper answers and can run yt-dlp', async () => {
    await awake();
    const { error } = await ask('/probe', new URLSearchParams({ url: 'https://example.com/' }));
    assert.match(error, /Unsupported URL|No video|example/i, error);
  });
  test('every permission and program is fine', { skip: WINDOWS }, async () => {
    const { ok, ...rest } = await ask('/check');
    assert.deepEqual([ok, Object.values(rest).filter(Boolean)], [true, []], JSON.stringify(rest));
  });
  test('it wakes up when the browser needs it', async (t) => {
    stop();
    await sleep(1500);
    const began = performance.now();
    if (WINDOWS) {
      await assert.rejects(fetch(BASE + '/ping', { method: 'POST' }), 'the old one is still running');
      execFileSync('powershell', ['-NoProfile', '-Command', 'Start-Process ytdl:start']); // what the browser does
      for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/ping', { method: 'POST' }); break; } catch { await sleep(50); } }
    }
    assert.equal((await ask('/ping')).ok, true);
    t.diagnostic(`awake after ${Math.round(performance.now() - began)} ms`);
  });
  test('an update keeps the key and removes the old yt-dlp', async () => {
    const key = read('key.txt');
    const old = read('engine.txt');
    const r = setup('1\n\n\n', '--update');
    assert.match(r.text, /Done\. Finish in/, r.text);
    assert.equal(read('key.txt'), key);
    assert.notEqual(read('engine.txt'), old);
    await awake();
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('engine-')), [read('engine.txt')]);
  });
  test('a key that a full disk or lost power damaged is replaced', () => {
    fs.writeFileSync(path.join(dir, 'key.txt'), '\0'.repeat(64));
    const r = setup('1\n\n\n', '--update');
    assert.match(r.text, /Done\. Finish in/, r.text);
    assert.match(read('key.txt'), /^[0-9a-f]{64}$/);
  });
  // On Windows no system program is involved, so tests/helper.test.mjs shows everything there
  test('the Update button works under launchd and systemd', { skip: WINDOWS }, async () => {
    const file = path.join(dir, 'helper.py');
    const real = fs.readFileSync(file, 'utf8');
    const [, version] = real.match(/VERSION = '(.+?)'/);
    const zip = fs.readFileSync(path.join(ROOT, 'dist', 'yt-download.zip'));
    const web = http.createServer((q, r) => {
      const tool = q.url.startsWith('/repos/CommitMaster102/');
      r.end(q.url.endsWith('.zip') ? zip : JSON.stringify({ tag_name: tool ? 'v' + version : '2000.01.01', assets: [{ name: 'yt-download.zip', digest: 'sha256:' + createHash('sha256').update(zip).digest('hex') }] }));
    });
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    const hub = `http://127.0.0.1:${web.address().port}/`;
    try {
      // An older version of the same helper, which takes this one for the newest
      fs.writeFileSync(file, real.replace(`VERSION = '${version}'`, "VERSION = '0.0.1'").replace("'https://github.com/'", `'${hub}'`).replace("'https://api.github.com/repos/'", `'${hub}repos/'`));
      stop();
      await sleep(1500);
      assert.equal((await ask('/ping')).version, '0.0.1');
      await ask('/update', 'do=all');
      let now;
      await until(async () => { now = await ask('/update', 'do=state').catch(() => now); return !now.step; }, 'the end of the update', 90000);
      assert.deepEqual([now.version, now.problem], [version, '']);
      assert.equal(fs.readFileSync(file, 'utf8'), real);
      stop();
      await sleep(1500);
      assert.equal((await ask('/ping')).version, version, 'it does not wake up anymore');
    } finally { web.close(); fs.writeFileSync(file, real); }
  });
});
