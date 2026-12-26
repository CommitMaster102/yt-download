// Finds the yt-dlp that the setup installed on this computer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function installedFolder() {
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || '', 'YT Download');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'YT Download');
  return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'yt-download');
}

export function installedEngine() {
  try { return path.join(installedFolder(), fs.readFileSync(path.join(installedFolder(), 'engine.txt'), 'utf8').trim()); } catch { return ''; }
}
