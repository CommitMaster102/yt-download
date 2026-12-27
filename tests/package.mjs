// Builds the zip and unpacks it, as somebody who downloads it would.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, WINDOWS } from './start.mjs';

const PYTHON = process.env.PYTHON || (WINDOWS ? 'python' : 'python3');

/** The folder with the unpacked files. Its name has the characters that break careless scripts. */
export function unpack() {
  if (WINDOWS) execFileSync('cmd', ['/d', '/c', 'build.cmd'], { cwd: ROOT });
  else execFileSync('bash', ['build.sh'], { cwd: ROOT });
  const to = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ytdl-zip-')), 'New & (1)');
  execFileSync(PYTHON, ['-m', 'zipfile', '-e', path.join(ROOT, 'dist', 'yt-download.zip'), to]);
  return path.join(to, 'yt-download');
}
