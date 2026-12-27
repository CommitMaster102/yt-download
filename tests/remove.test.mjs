// The last step after setup.test.mjs: removing must leave nothing behind.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { installedFolder } from './engine.mjs';
import { unpack } from './package.mjs';
import { WINDOWS } from './start.mjs';

test('removing leaves nothing behind', { skip: !(process.env.GITHUB_ACTIONS || process.env.ALLOW_SETUP_TEST) && 'it would remove your installed copy' }, async () => {
  const r = WINDOWS
    ? spawnSync('cmd', ['/d', '/s', '/c', `""${path.join(unpack(), 'setup.cmd')}""`], { input: '2\n\n\n\n\n', encoding: 'utf8', windowsVerbatimArguments: true, timeout: 100000 })
    : spawnSync('bash', [path.join(unpack(), 'setup.sh'), '--remove'], { encoding: 'utf8', timeout: 100000 });
  assert.match(r.stdout, /Removed/, r.stdout + r.stderr);
  assert.ok(!fs.existsSync(installedFolder()));
  await assert.rejects(fetch('http://127.0.0.1:47813/ping', { method: 'POST' }), 'something still listens');
  if (WINDOWS) assert.notEqual(spawnSync('reg', ['query', 'HKCU\\Software\\Classes\\ytdl']).status, 0);
});
