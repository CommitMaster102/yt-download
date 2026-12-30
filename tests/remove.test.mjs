// The last step after setup.test.mjs: removing must leave nothing behind.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { installedFolder } from './engine.mjs';
import { unpack } from './package.mjs';
import { WINDOWS } from './start.mjs';

test('removing leaves nothing behind', { skip: !(process.env.GITHUB_ACTIONS || process.env.ALLOW_SETUP_TEST) && 'it would remove your installed copy' }, async () => {
  // A download that was not finished
  const half = path.join(os.homedir(), process.platform === 'darwin' ? 'Movies' : 'Videos', '.yt-download-0123456789abcdef');
  fs.mkdirSync(half, { recursive: true });
  fs.writeFileSync(path.join(half, 'x.mp4.part'), 'x');
  fs.appendFileSync(path.join(installedFolder(), 'downloads.txt'), JSON.stringify({ id: 900, url: 'https://example.com/', index: '', format: 'best', style: 'small', title: 'x', temp: half, source: '', stopped: 0 }) + '\n');
  const r = WINDOWS
    ? spawnSync('cmd', ['/d', '/s', '/c', `""${path.join(unpack(), 'setup.cmd')}""`], { input: '2\n\n\n\n\n', encoding: 'utf8', windowsVerbatimArguments: true, timeout: 100000 })
    : spawnSync('bash', [path.join(unpack(), 'setup.sh'), '--remove'], { encoding: 'utf8', timeout: 100000 });
  assert.match(r.stdout, /Removed/, r.stdout + r.stderr);
  assert.ok(!fs.existsSync(installedFolder()));
  assert.ok(!fs.existsSync(half), 'an unfinished download is still there');
  await assert.rejects(fetch('http://127.0.0.1:47813/ping', { method: 'POST' }), 'something still listens');
  if (WINDOWS) assert.notEqual(spawnSync('reg', ['query', 'HKCU\\Software\\Classes\\ytdl']).status, 0);
});
