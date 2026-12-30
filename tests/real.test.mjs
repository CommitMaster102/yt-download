// The same helper with the real yt-dlp and FFmpeg, against small videos made on the spot and served from this computer.
// Needs ffmpeg in PATH and TEST_ENGINE, the unpacked yt-dlp folder. After a normal setup it finds that one by itself.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { installedEngine } from './engine.mjs';
import { api, download, ended, job, KIND, ROOT, start, until, wait, WINDOWS } from './start.mjs';

const engine = process.env.TEST_ENGINE || installedEngine();
const site = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdl-site-'));
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: site, stdio: ['ignore', 'inherit', 'inherit'] });
const TYPES = { '.html': 'text/html', '.mp4': 'video/mp4', '.webm': 'video/webm', '.m3u8': 'application/vnd.apple.mpegurl', '.mpd': 'application/dash+xml', '.ts': 'video/mp2t', '.m4s': 'video/iso.segment', '.vtt': 'text/vtt', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
let web; let usual; let url; let h;
const SECRET = 'session-of-the-user';
const visits = []; // every request, and whether it had the login

const codecs = (file) => execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file], { encoding: 'utf8' }).split(/\s+/).filter(Boolean).map((c) => c.replace(',', '')).sort().join('+');
const probe = (file, ...what) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-of', 'json', ...what, file], { encoding: 'utf8' }));
const seconds = (file) => +probe(file, '-show_entries', 'format=duration').format.duration;
// In clock.* the picture gets brighter every second, so the first one tells the time in the original
const startOf = (file) => (execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-f', 'null', '-'], { encoding: 'utf8' }).match(/YAVG=([\d.]+)/)[1] - 16) / 10;
const near = (value, expected, what) => assert.ok(Math.abs(value - expected) < 0.12, `${what}: ${value} instead of ${expected}`);
// The folder of a download can still be there for a moment after it is done
// Files that were there before do not count, because the clock of a virtual machine can jump back
const known = new Set(); let last;
const newest = (dir) => {
  const all = fs.readdirSync(dir).filter((f) => !f.startsWith('.yt-download-')).map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  const fresh = all.find((f) => !known.has(f));
  for (const f of all) known.add(f);
  if (fresh || !last?.startsWith(dir)) last = fresh || all[0];
  return last;
};

describe('with the real yt-dlp and FFmpeg', { skip: !engine && 'yt-dlp was not found. Run the setup first, or set TEST_ENGINE' }, () => {
  before(async () => {
    fs.mkdirSync(path.join(site, 'dash')); fs.mkdirSync(path.join(site, 'hls'));
    ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=3:r=25', '-f', 'lavfi', '-i', 'sine=d=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', 'a.mp4');
    ff('-i', 'a.mp4', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus', 'only-vp9.webm');
    ff('-i', 'a.mp4', '-c', 'copy', '-g', '25', '-hls_time', '1', '-hls_playlist_type', 'vod', 'hls/v.m3u8');
    ff('-i', 'a.mp4', '-map', '0:v', '-map', '0:v', '-map', '0:a', '-map', '0:a', '-c:v:0', 'libx264', '-preset:v:0', 'ultrafast', '-c:v:1', 'libsvtav1', '-preset:v:1', '12',
      '-c:a:0', 'aac', '-c:a:1', 'libopus', '-strict', '-2', '-f', 'dash', '-seg_duration', '1', 'dash/v.mpd');
    fs.mkdirSync(path.join(site, 'clock'));
    ff('-f', 'lavfi', '-i', "color=black:s=320x180:r=25:d=20,geq=lum='16+10*T':cb=128:cr=128", '-f', 'lavfi', '-i', 'sine=d=20', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '100', '-c:a', 'aac', 'clock.mp4');
    ff('-i', 'clock.mp4', '-map', '0:v', '-map', '0:a', '-c:v', 'libsvtav1', '-preset', '12', '-g', '100', '-c:a', 'libopus', '-strict', '-2', '-f', 'dash', '-seg_duration', '4', 'clock/v.mpd');
    ff('-i', 'clock.mp4', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-g', '100', '-c:a', 'libopus', 'clock.webm');
    ff('-f', 'lavfi', '-i', 'testsrc2=s=320x180', '-frames:v', '1', 'cover.jpg');
    fs.writeFileSync(path.join(site, 'cover.webp'), 'not a picture');
    fs.writeFileSync(path.join(site, 'en.vtt'), 'WEBVTT\n\n00:00.000 --> 00:06.000\nFirst\n\n00:06.000 --> 00:12.000\nSecond\n\n00:12.000 --> 00:20.000\nThird\n');
    for (const [name, cover, subs] of [['full', 'cover.jpg', 'en.vtt'], ['bad-cover', 'cover.webp', 'en.vtt'], ['no-subs', 'cover.jpg', 'gone.vtt']]) {
      fs.writeFileSync(path.join(site, name + '.html'), `<title>${name}</title><video poster="${cover}" src="clock.mp4"><track kind="subtitles" srclang="en" label="English" src="${subs}"></video>`);
    }
    fs.writeFileSync(path.join(site, 'two.html'), '<title>Two clips</title><video src="a.mp4"></video><video src="only-vp9.webm"></video>');
    fs.writeFileSync(path.join(site, 'embeds.html'), '<title>Embeds</title><iframe src="https://www.youtube.com/embed/3swRW8rRp6E"></iframe><iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe>');
    // A site that writes the lines our helper reads into its title and the names of its formats, a title without an end, and a subtitle of spaces
    const orders = ['N|1|a<b', 'N|{"filename":"x.mp4"}', 'P|downloading|NaN|NaN|NaN', 'F|' + path.join(site, 'a.mp4')].map((l) => '&#10;' + l.replaceAll('"', '&quot;').replaceAll('<', '&lt;')).join('');
    for (const [name, title, video] of [['orders', 'Nice' + orders, 'a.mp4'], ['endless', 'Long '.repeat(400), 'a.mp4'], ['spaces', 'Spaces', 'clock.mp4']]) {
      fs.writeFileSync(path.join(site, name + '.html'), `<meta property="og:title" content="${title}"><video src="${video}">${name === 'spaces' ? '<track kind="subtitles" srclang="en" src="spaces.vtt">' : ''}</video>`);
    }
    fs.writeFileSync(path.join(site, 'spaces.vtt'), `WEBVTT\n\n00:00.000 --> 00:20.000\na${' '.repeat(200000)}b\n`);
    fs.writeFileSync(path.join(site, 'hls', 'odd.m3u8'), '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a|b",NAME="c<d|",DEFAULT=YES,URI="v.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="a|b"\nv.m3u8\n');
    const serve = (q, r) => {
      const known = (q.headers.cookie || '').includes(SECRET);
      visits.push({ host: q.headers.host, url: q.url, known });
      if (q.url.startsWith('/closed/') && !known) return r.writeHead(403).end();
      const file = path.join(site, path.normalize(new URL(q.url, 'http://x').pathname.replace(/^\/closed/, '')));
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return r.writeHead(404).end();
      const { size } = fs.statSync(file);
      const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || '');
      const [from, to] = m ? [+m[1], m[2] ? Math.min(+m[2], size - 1) : size - 1] : [0, size - 1];
      r.writeHead(m ? 206 : 200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'content-length': to - from + 1, 'accept-ranges': 'bytes', ...(m && { 'content-range': `bytes ${from}-${to}/${size}` }) });
      return q.method === 'HEAD' ? r.end() : fs.createReadStream(file, { start: from, end: to }).pipe(r);
    };
    web = http.createServer(serve);
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${web.address().port}/`;
    // FFmpeg gives a cookie only to a site without a port in its address, which every real one is
    usual = http.createServer(serve);
    await new Promise((r) => usual.listen(80, '127.0.0.1', r).on('error', () => { usual = null; r(); }));
    fs.writeFileSync(path.join(site, 'chapters.html'), `<title>x</title><script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'VideoObject', name: 'With chapters', contentUrl: url + 'clock.mp4', duration: 'PT20S',
      hasPart: [['Start', 0, 6], ['The "middle"; a=b', 6, 12], ['End', 12, 20]].map(([name, startOffset, endOffset]) => ({ '@type': 'Clip', name, startOffset, endOffset })) })}</script>`);
    h = await start({ engine });
  });
  after(async () => { await h?.stop(); web?.close(); usual?.close(); fs.rmSync(site, { recursive: true, force: true }); });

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
  test('a hostile site gives you its video, and nothing else', async () => {
    for (const [page, title] of [['orders.html', /^Nice N\|1\|a<b N\|.* F\|.*a\.mp4/], ['endless.html', /^Long Long .{290}$/], ['hls/odd.m3u8', /^odd$/]]) {
      for (const asked of [{ style: 'plays' }, { style: 'h265' }, { format: 'mp3' }, { from: '1', to: '2' }]) {
        const { id } = await api('/start', { url: url + page, format: 'best', ...asked });
        const j = await wait(id);
        assert.match(j.title, title);
        // yt-dlp itself cannot rename its file on Windows when a format has a "|" in its name. Then it is an error of this one video.
        if (WINDOWS && page === 'hls/odd.m3u8' && asked.style) { assert.match(j.error, /Unable to rename|WinError 123|No such file/i, `${JSON.stringify(asked)} ${j.state}`); continue; }
        assert.deepEqual([j.state, j.had], ['done', false], `${page} ${JSON.stringify(asked)}: ${j.error}`);
        const file = newest(asked.format ? h.music : h.videos);
        near(seconds(file), asked.to ? 1 : 3, page);
        assert.ok(!file.includes('[]'), `${file} names a codec that the site did not tell`);
      }
    }
    // Your folder can have an odd name too, and yt-dlp must not save next to it
    const odd = path.join(h.home, 'odd', WINDOWS ? "it's 100%% %(title)s & ñ" : 'What? "A|B" 100%% %(title)s & ñ ');
    fs.mkdirSync(odd, { recursive: true });
    fs.writeFileSync(path.join(h.dir, 'settings.txt'), `choose=1\nvideos=${odd}\n`);
    for (const asked of [{ style: 'plays' }, { style: 'h265' }, { from: '1', to: '2' }]) assert.equal((await wait((await api('/start', { url: url + 'orders.html', format: 'best', ...asked })).id)).error, '');
    fs.writeFileSync(path.join(h.dir, 'settings.txt'), '');
    await until(() => !fs.readdirSync(odd).some((f) => f.startsWith('.yt-download-')), 'the hidden folders to go');
    assert.deepEqual([fs.readdirSync(odd).length, fs.readdirSync(path.dirname(odd)).length], [3, 1]);
    const began = Date.now();
    assert.equal((await wait((await api('/start', { url: url + 'spaces.html', format: 'best', subs: 'en', from: '1', to: '3' })).id)).state, 'done');
    assert.ok(Date.now() - began < 20000, `${Date.now() - began} ms`);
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

  // Homebrew builds FFmpeg without DASH, so it cannot take a part from a site that has nothing else
  const DASH = /^\s*D\S*\s+dash\s/m.test(execFileSync('ffmpeg', ['-hide_banner', '-demuxers'], { encoding: 'utf8' }));
  const refused = async (page, asked, format = 'best', style = 'small') => assert.match((await wait((await api('/start', { url: url + page, format, style, ...asked })).id)).error, /^The part cannot be taken/);
  const take = async (page, asked, format = 'best', style = 'small') => {
    const { id, error } = await api('/start', { url: url + page, format, style, ...asked });
    const j = await wait(id ?? assert.fail(error));
    assert.equal(j.state, 'done', j.error);
    const dir = format === 'best' ? h.videos : h.music;
    const files = fs.readdirSync(dir).filter((f) => !f.startsWith('.yt-download-') && !f.endsWith('.srt')).map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return { j, file: files[0] };
  };
  for (const [name, page, style, expected] of [['a plain file', 'clock.mp4', 'plays', 'aac+h264'], ['the smaller file', 'clock/v.mpd', 'small', 'av1+opus'], ['H.265', 'clock.mp4', 'h265', 'aac+hevc'], ['AV1', 'clock.mp4', 'av1', 'av1+opus']]) {
    test(`a part starts and ends exactly where you want it: ${name}`, async () => {
      if (page.endsWith('.mpd') && !DASH) return refused(page, { from: '5.5', to: '9' }, 'best', style);
      const { file } = await take(page, { from: '5.5', to: '9' }, 'best', style); // the last full picture before that is at 4 seconds
      assert.match(path.basename(file), /0m05\.5s-0m09s.*\.mp4$/);
      near(startOf(file), 5.5, 'start');
      near(seconds(file), 3.5, 'length');
      assert.equal(codecs(file), expected);
    });
  }
  test('a site with nothing but one WebM file: the part starts at the last full picture before', async () => {
    const { file } = await take('clock.webm', { from: '5.5', to: '9' });
    assert.equal(path.extname(file), '.webm');
    near(startOf(file), 4, 'start');
  });
  for (const format of ['sound', 'mp3', 'm4a', 'wav']) {
    test(`a part of the sound: ${format}`, async () => {
      if (!DASH) await refused('clock/v.mpd', { from: '5.5', to: '9' }, format);
      for (const page of ['clock.mp4', ...(DASH ? ['clock/v.mpd'] : [])]) near(seconds((await take(page, { from: '5.5', to: '9', cover: '1' }, format)).file), 3.5, page);
    });
  }
  const chapters = (file) => probe(file, '-show_chapters').chapters.map((c) => [c.tags.title, Math.round(c.start_time), Math.round(c.end_time)]);
  test('chapters, also in a part and with a new codec', async () => {
    const all = [['Start', 0, 6], ['The "middle"; a=b', 6, 12], ['End', 12, 20]];
    assert.deepEqual(chapters((await take('chapters.html', { chapters: '1' })).file), all);
    assert.deepEqual(chapters((await take('chapters.html', { chapters: '1' }, 'best', 'av1')).file), all);
    assert.deepEqual(chapters((await take('chapters.html', { chapters: '1', from: '8', to: '14' })).file), [['The "middle"; a=b', 0, 4], ['End', 4, 6]]);
  });
  const lines = (file) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:s:0', '-f', 'srt', '-'], { encoding: 'utf8' }).replaceAll('\r', '').trim();
  const language = (file) => probe(file, '-select_streams', 's', '-show_entries', 'stream=codec_name:stream_tags=language').streams.map((x) => `${x.codec_name} ${x.tags.language}`).join();
  const EN = '1\n00:00:00,000 --> 00:00:06,000\nFirst\n\n2\n00:00:06,000 --> 00:00:12,000\nSecond\n\n3\n00:00:12,000 --> 00:00:20,000\nThird';
  const CUT = '1\n00:00:00,000 --> 00:00:04,000\nSecond\n\n2\n00:00:04,000 --> 00:00:06,000\nThird';
  test('subtitles inside the video, also in a part and with a new codec', async () => {
    for (const [asked, style, kind, expected] of [[{}, 'plays', 'mov_text eng', EN], [{}, 'av1', 'webvtt eng', EN], [{ from: '8', to: '14' }, 'plays', 'mov_text eng', CUT], [{ from: '8', to: '14' }, 'h265', 'mov_text eng', CUT]]) {
      const { j, file } = await take('full.html', { subs: 'en', chapters: '1', ...asked }, 'best', style);
      assert.deepEqual([language(file), lines(file), j.note], [kind, expected, ''], style);
    }
  });
  test('subtitles next to the video', async () => {
    for (const [asked, expected] of [[{}, EN], [{ from: '8', to: '14' }, CUT]]) {
      const { file } = await take('full.html', { subs: 'en', beside: '1', ...asked });
      assert.equal(fs.readFileSync(file.replace(/\.\w+$/, '.en.srt'), 'utf8').replaceAll('\r', '').trim(), expected);
      assert.equal(language(file), '');
    }
  });
  for (const format of ['sound', 'mp3', 'm4a', 'opus', 'flac', 'wav']) {
    test(`the cover: ${format}`, async () => {
      const { file } = await take('full.html', { cover: '1' }, format);
      const pictures = probe(file, '-show_entries', 'stream=codec_name,width:stream_disposition=attached_pic').streams.filter((x) => x.disposition.attached_pic);
      assert.deepEqual(pictures.map((x) => [x.codec_name, x.width]), format === 'wav' ? [] : [['mjpeg', 320]]);
    });
  }
  test('a picture that cannot be used, or subtitles that are gone, do not cost you the file', async () => {
    const music = await take('bad-cover.html', { cover: '1' }, 'mp3');
    assert.match(music.j.note, /Without a cover/);
    near(seconds(music.file), 20, 'length');
    const video = await take('no-subs.html', { subs: 'en' });
    assert.match(video.j.note, /Without subtitles/);
    near(seconds(video.file), 20, 'length');
  });
  describe('login', () => {
    const wants = (body) => api('/settings', body);
    const cookies = () => `# Netscape HTTP Cookie File\n127.0.0.1\tFALSE\t/\tFALSE\t0\tsid\t${SECRET}\n`;
    let file;
    before(async () => {
      file = path.join(h.home, 'cookies 100% \u00f1.txt');
      fs.writeFileSync(file, cookies());
      // The way Firefox keeps them
      const fox = path.join(h.home, ...(KIND === 'cs' ? ['Roaming', 'Mozilla', 'Firefox', 'Profiles'] : process.platform === 'darwin' ? ['Library', 'Application Support', 'Firefox', 'Profiles'] : ['.mozilla', 'firefox']), 'x.default');
      fs.mkdirSync(fox, { recursive: true });
      execFileSync(process.env.PYTHON || (WINDOWS ? 'python' : 'python3'), ['-c', `import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute('CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT, name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, isSecure INTEGER)')
c.execute("INSERT INTO moz_cookies VALUES (1, '', 'sid', ?, '127.0.0.1', '/', 4000000000, 0)", [sys.argv[2]])
c.execute('PRAGMA user_version = 15')
c.commit()`, path.join(fox, 'cookies.sqlite'), SECRET]);
    });
    after(() => wants({ login: '0' }));

    test('without it the video is closed', async () => {
      const j = await download(url + 'closed/clock.mp4');
      assert.match(j.error, /403/);
      await wants({ login: '1' });
      fs.appendFileSync(path.join(h.dir, 'settings.txt'), `cookies=${file}\n`); // as if it was chosen in the window
    });
    for (const from of ['file', 'firefox']) {
      for (const [name, page, format, more] of [['a file', 'clock.mp4', 'best', {}], ['many pieces', 'hls/v.m3u8', 'best', {}], ['a part', 'clock.mp4', 'best', { from: '4', to: '9' }], ['sound', 'clock.mp4', 'mp3', {}]]) {
        test(`${from}: ${name}`, async (t) => {
          if (name === 'a part' && !usual) { t.skip('port 80 is not free here'); return; }
          assert.equal((await wants({ from })).from, from);
          visits.length = 0;
          const address = `${name === 'a part' ? 'http://127.0.0.1/' : url}closed/${page}?${from}${format}`; // a new address each time, or it is remembered
          const j = await wait((await api('/start', { url: address, format, style: 'plays', ...more })).id);
          assert.equal(j.state, 'done', j.error);
          assert.equal(visits[0].known, false, 'the first try has to be without it');
          assert.ok(visits.some((v) => v.known));
          t.diagnostic(`${visits.length} requests, ${visits.filter((v) => v.known).length} with the login`);
          assert.ok(!JSON.stringify([j, await api('/probe', { url: address })]).includes(SECRET), 'it is in an answer');
        });
      }
    }
    test('an open video does not get it, and another site neither', async () => {
      visits.length = 0;
      assert.equal((await download(url + 'clock.webm')).state, 'done');
      assert.ok(visits.length && visits.every((v) => !v.known));
      const port = new URL(url).port;
      fs.writeFileSync(path.join(site, 'elsewhere.html'), `<title>Elsewhere</title><video src="http://localhost:${port}/a.mp4"></video>`);
      const j = await download(url + 'closed/elsewhere.html');
      assert.equal(j.state, 'done', j.error);
      const other = visits.filter((v) => v.host.startsWith('localhost'));
      assert.ok(other.length && other.every((v) => !v.known), JSON.stringify(other));
    });
    test('switched off, the site does not get it anymore, also for a video that was looked up with it', async () => {
      for (const page of ['a.mp4', 'hls/v.m3u8']) {
        await wants({ login: '1' });
        assert.equal((await api('/probe', { url: url + 'closed/' + page })).ok, true);
        await wants({ login: '0' });
        visits.length = 0;
        assert.match((await download(url + 'closed/' + page)).error, /403/);
        assert.ok(visits.length && visits.every((v) => !v.known), JSON.stringify(visits));
      }
      const cache = path.join(h.dir, 'cache');
      assert.ok(fs.readdirSync(cache, { recursive: true }).filter((f) => f.endsWith('.json')).every((f) => !fs.readFileSync(path.join(cache, f), 'utf8').includes(SECRET)), 'a saved answer still holds it');
    });
    test('your file is as it was, and nothing of it stays', async () => {
      assert.equal(fs.readFileSync(file, 'utf8'), cookies());
      for (const f of ['downloads.txt', 'settings.txt']) assert.ok(!fs.readFileSync(path.join(h.dir, f), 'utf8').includes(SECRET), f);
      assert.deepEqual(fs.readdirSync(path.join(h.dir, 'cache'), { recursive: true }).filter((f) => /login-|yt_dlp/.test(f)), []);
      assert.ok(!h.output.includes(SECRET));
    });
  });

  describe('interruptions', () => {
    // A site with about 4 MB/s, also when a video comes in many pieces, which can lose all of them. It counts what it sends.
    let road; let at; let sent; let open; const sockets = new Set();
    const up = () => new Promise((r) => { open = true; road.listen(at || 0, '127.0.0.1', () => { at = road.address().port; r(); }); });
    const down = () => new Promise((r) => { open = false; road.close(r); for (const s of sockets) s.destroy(); });
    const from = (page) => `http://127.0.0.1:${at}/${page}`;
    const hash = (file) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v?', '-map', '0:a', '-c', 'copy', '-f', 'streamhash', '-'], { encoding: 'utf8' }).trim();
    const begin = async (page, more = {}) => (await api('/start', { url: from(page), format: 'best', style: 'plays', ...more })).id;
    const result = (j) => { const dir = ['best'].includes(j.format) ? h.videos : h.music; return fs.readdirSync(dir).filter((f) => !f.startsWith('.')).map((f) => path.join(dir, f)); };
    const clear = async () => { for (const d of [h.videos, h.music]) for (const f of fs.readdirSync(d)) fs.rmSync(path.join(d, f), { recursive: true }); await api('/clear'); };
    before(async () => {
      fs.mkdirSync(path.join(site, 'long/hls'), { recursive: true }); fs.mkdirSync(path.join(site, 'long/dash'));
      ff('-f', 'lavfi', '-i', 'testsrc2=s=1280x720:d=30:r=25', '-f', 'lavfi', '-i', 'sine=d=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '5M', '-pix_fmt', 'yuv420p', '-g', '25', '-c:a', 'aac', '-b:a', '192k', 'long/v.mp4');
      ff('-i', 'long/v.mp4', '-c', 'copy', '-hls_time', '1', '-hls_playlist_type', 'vod', 'long/hls/v.m3u8');
      ff('-i', 'long/v.mp4', '-c', 'copy', '-f', 'dash', '-seg_duration', '1', 'long/dash/v.mpd');
      ff('-f', 'lavfi', '-i', 'sine=d=1800', '-c:a', 'libopus', '-b:a', '24k', 'long/talk.webm'); // half an hour, so that converting takes a moment
      road = http.createServer((q, r) => {
        const file = path.join(site, 'long', path.normalize(new URL(q.url, 'http://x').pathname));
        if (!fs.existsSync(file)) return r.writeHead(404).end();
        const all = fs.readFileSync(file);
        const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || '');
        const [a, b] = m ? [+m[1], m[2] ? Math.min(+m[2], all.length - 1) : all.length - 1] : [0, all.length - 1];
        if (a > b) return r.writeHead(416, { 'content-range': `bytes */${all.length}` }).end();
        r.writeHead(m ? 206 : 200, { 'content-length': b - a + 1, 'accept-ranges': 'bytes', ...(m && { 'content-range': `bytes ${a}-${b}/${all.length}` }) });
        if (q.method === 'HEAD') return r.end();
        const next = (i) => { if (!open || r.destroyed) return; const n = Math.min(/\.(ts|m4s)$/.test(file) ? 16384 : 65536, b + 1 - i); sent += n; r.write(all.subarray(i, i + n)); if (i + n > b) r.end(); else setTimeout(next, 10, i + n); };
        return next(a);
      });
      road.on('connection', (s) => { sockets.add(s); s.on('error', () => {}).on('close', () => sockets.delete(s)); });
      await up();
      await clear(); // one helper is enough, and it owns the port
    });
    after(async () => { if (open) await down(); });

    for (const [name, page, more] of [['a plain file', 'v.mp4', {}], ['many pieces', 'hls/v.m3u8', {}], ['picture and sound apart', 'dash/v.mpd', {}], ['a new codec', 'v.mp4', { style: 'h265' }], ['MP3', 'v.mp4', { format: 'mp3' }]]) {
      test(`closing the helper again and again changes nothing in the file: ${name}`, async (t) => {
        await clear();
        sent = 0;
        const first = await wait(await begin(page, more));
        assert.equal(first.state, 'done', first.error);
        const [usual, size] = [more.style ? '' : hash(result(first)[0]), sent];
        await clear();
        sent = 0;
        const id = await begin(page, more);
        const stops = []; let shown = 0;
        for (const point of [0.1, 'reading', 'starting', 0.6, 'converting']) {
          let j;
          do { await sleep(3); j = await job(id); } while (!ended(j) && (typeof point === 'string' ? j.state !== point : j.state !== 'downloading' || j.done < j.total * point));
          stops.push(j.state);
          await h.restart();
          const now = await job(id);
          if (!now) break; // it was done a moment earlier
          assert.equal(now.state, 'interrupted');
          await api('/continue', { id });
          // yt-dlp needs a moment until it has counted what is here, on a slow computer more than a second
          if (point === 0.6) for (const end = Date.now() + 5000; shown <= 0.5 && Date.now() < end && !ended(j = await job(id)); await sleep(50)) if (j.state === 'downloading') shown = j.done / j.total;
        }
        assert.ok(shown > 0.5 && shown <= 1, `it shows ${shown}, although 60% were here`);
        const last = await wait(id).catch(() => null); // null when it was done before the last stop
        if (last) assert.equal(last.state, 'done', last.error);
        t.diagnostic(`stopped while ${stops.join(', ')}, then it showed ${Math.round(shown * 100)}%, downloaded ${(sent / size).toFixed(2)} times the size`);
        assert.ok(stops.length === 5 && !stops.slice(0, 4).includes('done'), 'it ended too early to prove anything');
        const [file, ...others] = result(first);
        assert.match(probe(file, '-show_entries', 'format=format_name').format.format_name, more.format ? /mp3/ : /mp4/, 'the inside has to fit the name');
        assert.deepEqual(others, []);
        near(seconds(file), 30, 'length');
        if (usual) assert.equal(hash(file), usual);
        else assert.equal(codecs(file), 'aac+hevc');
        await until(() => ![h.videos, h.music].flatMap((d) => fs.readdirSync(d)).some((f) => f.startsWith('.')), 'the hidden folder to go');
        await clear();
      });
    }
    for (const [name, page, more, expected] of [['a new codec', 'v.mp4', { style: 'h265' }, 'aac+hevc'], ['MP3', 'talk.webm', { format: 'mp3' }, 'mp3'], ['a part', 'v.mp4', { from: '5', to: '25', style: 'av1' }, 'av1+opus']]) {
      test(`closing the helper while it converts leaves no half file: ${name}`, async (t) => {
        const id = await begin(page, more);
        let stops = 0;
        for (const pause of [0, 60, 250]) {
          let j;
          while ((j = await job(id)) && j.state !== 'converting' && !ended(j)) await sleep(3);
          await sleep(pause);
          j = await job(id);
          if (!j || ended(j)) break;
          stops++;
          sent = 0;
          await h.restart();
          if (!(await job(id))) break;
          await api('/continue', { id });
        }
        if (await job(id)) { const last = await wait(id); assert.equal(last.state, 'done', last.error); }
        t.diagnostic(`stopped ${stops} times while it converted, and downloaded ${(sent / 1e6).toFixed(1)} MB after the last one`);
        const [file, ...others] = result({ format: more.format || 'best' });
        assert.deepEqual([codecs(file), others], [expected, []]);
        near(seconds(file), more.to ? 20 : more.format ? 1800 : 30, 'length');
        assert.ok(stops > 0, 'it was never stopped');
        execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-']);
        await clear();
      });
    }
    for (const [name, page, more] of [['a plain file', 'v.mp4', {}], ['many pieces', 'hls/v.m3u8', {}], ['a part', 'v.mp4', { from: '5', to: '25' }]]) {
      test(`a lost connection is noticed, and it goes on when it is back: ${name}`, async (t) => {
        const id = await begin(page, more);
        for (let j; (j = await job(id)).state !== 'downloading' || j.done < 3e6; await sleep(20)) assert.ok(!ended(j), j.error);
        await down();
        const lost = Date.now();
        while ((await job(id)).state !== 'offline') { await sleep(50); assert.ok(Date.now() - lost < 40000 && !ended(await job(id)), (await job(id)).state); }
        t.diagnostic(`noticed after ${Date.now() - lost} ms`);
        await up();
        const last = await wait(id);
        assert.equal(last.state, 'done', last.error);
        near(seconds(result(last)[0]), more.to ? 20 : 30, 'length');
        execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', result(last)[0], '-f', 'null', '-']);
        await clear();
      });
    }
  });
  // It covers the screen for a few seconds, so on your own computer it runs only with WINDOW=1
  test('the window of Windows that chooses a folder or a file', { skip: KIND !== 'cs' || !WINDOWS || !(process.env.CI || process.env.WINDOW) }, async () => {
    const mine = path.join(h.home, 'Chosen \u00f1');
    fs.mkdirSync(mine);
    const file = path.join(mine, 'my cookies.txt');
    fs.writeFileSync(file, '# Netscape HTTP Cookie File\n');
    for (const [kind, title, folder, expected] of [['videos', 'Where to save videos', '', h.videos], ['videos', 'Where to save videos', mine, mine], ['cookies', 'Choose your cookies.txt', file, file]]) {
      assert.equal((await api('/settings', { pick: kind })).picking, kind);
      assert.match((await api('/settings', { pick: 'music' })).error, /already open/);
      const seen = await new Promise((done) => execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'tests', 'window.ps1'), '-Title', title, '-Folder', folder], (e, out, err) => done(out.trim() + err)));
      assert.match(seen, /^topmost True, in front (True|False), closed$/);
      let now;
      for (let i = 0; (now = await api('/settings')).picking && i < 100; i++) await sleep(50); // the file is read after the window is gone
      // Windows can give the folder for temporary files with a short name, such as RUNNER~1, and the window answers with the full one
      assert.deepEqual([now.picking, now.problem, fs.realpathSync.native(now[kind].path)], ['', '', fs.realpathSync.native(expected)]);
    }
  });
  test('nothing else stays in your folders', async () => {
    await until(() => ![h.videos, h.music].flatMap((d) => fs.readdirSync(d)).some((f) => f.startsWith('.yt-download-')), 'the hidden folders to go');
    assert.deepEqual([h.videos, h.music].flatMap((d) => fs.readdirSync(d)).filter((f) => !/\.(mp4|webm|mkv|srt|opus|mp3|m4a|flac|wav)$/.test(f)), []);
  });
});
