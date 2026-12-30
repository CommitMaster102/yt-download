// Quick checks of the files themselves.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { unpack } from './package.mjs';
import { ROOT, WINDOWS } from './start.mjs';

const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const PYTHON = process.env.PYTHON || (WINDOWS ? 'python' : 'python3');

test('the zip holds the tool, unchanged, and nothing else', () => {
  const dir = unpack();
  const files = fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => f.replaceAll(path.sep, '/')).sort();
  assert.deepEqual(files, ['LICENSE', 'button/button.js', 'button/setup.html', 'helper/helper.cs', 'helper/helper.py', 'setup.cmd', 'setup.sh', 'setup/windows.ps1']);
  for (const f of files) {
    const text = fs.readFileSync(path.join(dir, f), 'latin1');
    assert.equal(text, fs.readFileSync(path.join(ROOT, f), 'latin1'), `${f} is not the one in this folder`);
    assert.ok(!/[^\x00-\x7f]/.test(text), `${f}: old Windows tools break on anything but plain letters`);
    assert.equal(/\r\n/.test(text), f.endsWith('.cmd'), `${f} has the wrong line ends`);
  }
});
test('build.cmd packs the same files as build.sh', () => {
  const [sh, cmd] = ['build.sh', 'build.cmd'].map((f) => read(f).match(/yt-download\.zip \S+ (LICENSE[\w. ]+?)\s*(\n|\|\|)/)[1]);
  assert.equal(cmd, sh);
});
test('the script header names the GitHub account', () => {
  // Script managers show this name, and a changed one installs a second button instead of an update
  assert.equal(read('button', 'button.js').match(/@namespace\s+(\S+)/)[1], 'CommitMaster102');
});
test('the button and both helpers have the same version', () => {
  const versions = [read('button', 'button.js').match(/@version\s+(\S+)/)[1], read('button', 'button.js').match(/VERSION = '(.+?)'/)[1], read('helper', 'helper.cs').match(/Version = "(.+?)"/)[1], read('helper', 'helper.py').match(/VERSION = '(.+?)'/)[1]];
  assert.equal(new Set(versions).size, 1, versions.join());
});
test('the button stays small and has no syntax errors', () => {
  const source = read('button', 'button.js');
  new vm.Script(source);
  assert.ok(source.length < 82000, `${source.length} bytes`); // `npm run bench` shows what it costs: about half a millisecond
});
test('the button loads nothing from other servers and never runs text as code', () => {
  const source = read('button', 'button.js').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(source.match(/\beval\(|new Function|innerHTML|document\.write|import\(/), null);
  const hosts = new Set([...source.matchAll(/https?:\/\/([\w.]+)/g)].map((m) => m[1]));
  assert.deepEqual([...hosts].sort(), ['127.0.0.1', 'i.ytimg.com', 'www.w3.org', 'www.youtube.com']);
});
test('the Python helper works on the version that comes with a Mac', () => {
  execFileSync(PYTHON, ['-c', 'import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read(), feature_version=(3, 8))', path.join(ROOT, 'helper', 'helper.py')]);
});
test('no keys or personal folders are in the repo', () => {
  const files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n').map((f) => f.replace(/^"|"$/g, ''));
  for (const f of files.filter((x) => fs.existsSync(path.join(ROOT, x)) && x !== 'package-lock.json')) {
    assert.doesNotMatch(read(f), /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])|C:\\Users\\\w|\/Users\/\w|\/home\/(?!linuxbrew)\w/, f);
  }
});
test('the shell scripts have no syntax errors', { skip: WINDOWS }, () => {
  for (const f of ['setup.sh', 'build.sh']) execFileSync('bash', ['-n', path.join(ROOT, f)]);
});
test('they pass shellcheck', { skip: spawnSync('shellcheck', ['--version']).error && 'shellcheck is not installed' }, () => {
  const r = spawnSync('shellcheck', ['-S', 'warning', path.join(ROOT, 'setup.sh'), path.join(ROOT, 'build.sh')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout);
});
