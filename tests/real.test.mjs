// The same helper with the real yt-dlp and FFmpeg, against small videos made on the spot and served from this computer.
// Needs ffmpeg in PATH and TEST_ENGINE, the unpacked yt-dlp folder. After a normal setup it finds that one by itself.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { installedEngine } from './engine.mjs';
import { api, download, start } from './start.mjs';

const engine = process.env.TEST_ENGINE || installedEngine();
const site = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdl-site-'));
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: site, stdio: ['ignore', 'inherit', 'inherit'] });
const TYPES = { '.html': 'text/html', '.mp4': 'video/mp4', '.webm': 'video/webm', '.m3u8': 'application/vnd.apple.mpegurl', '.mpd': 'application/dash+xml', '.ts': 'video/mp2t', '.m4s': 'video/iso.segment' };
let web; let url; let h;

const codecs = (file) => execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file], { encoding: 'utf8' }).split(/\s+/).filter(Boolean).map((c) => c.replace(',', '')).sort().join('+');
const newest = (dir) => fs.readdirSync(dir).map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

describe('with the real yt-dlp and FFmpeg', { skip: !engine && 'yt-dlp was not found. Run the setup first, or set TEST_ENGINE' }, () => {
  before(async () => {
    fs.mkdirSync(path.join(site, 'dash')); fs.mkdirSync(path.join(site, 'hls'));
    ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=3:r=25', '-f', 'lavfi', '-i', 'sine=d=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', 'a.mp4');
    ff('-i', 'a.mp4', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus', 'only-vp9.webm');
    ff('-i', 'a.mp4', '-c', 'copy', '-g', '25', '-hls_time', '1', '-hls_playlist_type', 'vod', 'hls/v.m3u8');
    ff('-i', 'a.mp4', '-map', '0:v', '-map', '0:v', '-map', '0:a', '-map', '0:a', '-c:v:0', 'libx264', '-preset:v:0', 'ultrafast', '-c:v:1', 'libsvtav1', '-preset:v:1', '12',
      '-c:a:0', 'aac', '-c:a:1', 'libopus', '-strict', '-2', '-f', 'dash', '-seg_duration', '1', 'dash/v.mpd');
    fs.writeFileSync(path.join(site, 'two.html'), '<title>Two clips</title><video src="a.mp4"></video><video src="only-vp9.webm"></video>');
    fs.writeFileSync(path.join(site, 'embeds.html'), '<title>Embeds</title><iframe src="https://www.youtube.com/embed/3swRW8rRp6E"></iframe><iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe>');
    web = http.createServer((q, r) => {
      const file = path.join(site, path.normalize(new URL(q.url, 'http://x').pathname));
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return r.writeHead(404).end();
      const { size } = fs.statSync(file);
      const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || '');
      const [from, to] = m ? [+m[1], m[2] ? Math.min(+m[2], size - 1) : size - 1] : [0, size - 1];
      r.writeHead(m ? 206 : 200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'content-length': to - from + 1, 'accept-ranges': 'bytes', ...(m && { 'content-range': `bytes ${from}-${to}/${size}` }) });
      return q.method === 'HEAD' ? r.end() : fs.createReadStream(file, { start: from, end: to }).pipe(r);
    });
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${web.address().port}/`;
    h = await start({ engine });
  });
  after(async () => { await h?.stop(); web?.close(); fs.rmSync(site, { recursive: true, force: true }); });

  test('finds every video on a page', async () => {
    const { items, error } = await api('/probe', { url: url + 'two.html' });
    assert.equal(items?.length, 2, error);
  });
  test('lists embedded players without opening them', async () => {
    const { items, error } = await api('/probe', { url: url + 'embeds.html' });
    assert.deepEqual(items?.map((i) => i.info.id), ['3swRW8rRp6E', 'dQw4w9WgXcQ'], error);
  });
  test('knows the formats of a page with several codecs', async () => {
    const { items } = await api('/probe', { url: url + 'dash/v.mpd' });
    const names = items[0].formats.map((f) => (f.vcodec !== 'none' ? f.vcodec : f.acodec).slice(0, 4)).sort();
    assert.deepEqual(names, ['av01', 'avc1', 'mp4a', 'opus']);
  });
  test('downloads a video made of many pieces', async () => {
    const j = await download(url + 'hls/v.m3u8', 'best', 'plays');
    assert.equal(j.state, 'done', j.error);
    assert.equal(codecs(newest(h.videos)), 'aac+h264');
  });
  for (const [style, expected, end] of [['small', 'av1+opus', '.webm'], ['plays', 'aac+h264', '.mp4'], ['h264', 'aac+h264', '.mp4'], ['av1', 'av1+opus', '.webm']]) {
    test(`takes the right version without converting: ${style}`, async () => {
      const j = await download(url + 'dash/v.mpd', 'best', style);
      assert.equal(j.state, 'done', j.error);
      assert.ok(['', 'copy'].includes(j.how), j.how);
      assert.equal(codecs(newest(h.videos)), expected);
      assert.equal(path.extname(newest(h.videos)), end);
    });
  }
  for (const [style, expected] of [['h264', 'aac+h264'], ['h265', 'aac+hevc'], ['av1', 'av1+opus']]) {
    test(`converts when the site does not have it: ${style}`, async (t) => {
      const j = await download(url + 'only-vp9.webm', 'best', style);
      assert.equal(j.state, 'done', j.error);
      t.diagnostic(`converted on the ${j.how === 'gpu' ? 'graphics card' : 'processor'} in ${j.ms.convert} ms`);
      assert.ok(['cpu', 'gpu'].includes(j.how));
      assert.equal(codecs(newest(h.videos)), expected);
    });
  }
  for (const [format, expected] of [['sound', 'opus'], ['opus', 'opus'], ['m4a', 'aac'], ['mp3', 'mp3'], ['flac', 'flac'], ['wav', 'pcm_s16le']]) {
    test(`only sound: ${format}`, async () => {
      const j = await download(url + 'only-vp9.webm', format);
      assert.equal(j.state, 'done', j.error);
      if (!j.had) assert.equal(codecs(newest(h.music)), expected);
    });
  }
});
