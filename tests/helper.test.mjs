// The rules both helpers must follow. Runs in seconds: yt-dlp and FFmpeg are stand ins, so no internet is used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { alive, api, BASE, download, ended, folder, job, KIND, PORT, start, until, wait, WINDOWS, zip } from './start.mjs';

// Mono on Linux, only used to try the Windows helper while developing, cannot end a whole family of programs
const KILLS_TREE = WINDOWS || KIND === 'py';
let n = 0;
const link = (options = {}) => `http://127.0.0.1/v?${new URLSearchParams({ id: `id${++n}`, ...options })}`;
const many = (count, make) => Promise.all(Array.from({ length: count }, (_, i) => make(i)));
const folders = (h) => fs.readdirSync(path.join(h.dir, 'cache'));
// Windows can hold a file for a moment after a download ended, and the helper goes on deleting until it is free
const gone = (h, left = 0) => until(() => leftovers(h).length === left, 'the hidden folders to go');
/** Another program holds this file, like an antivirus does. Returns when it does, with a promise for the end. */
const hold = async (file, seconds) => {
  fs.writeFileSync(file, 'x');
  const lock = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'None'); 'open'; Start-Sleep ${seconds}; $f.Close()`]);
  const free = new Promise((r) => lock.once('exit', r));
  await new Promise((r) => lock.stdout.once('data', r));
  return { free };
};
const leftovers = (h) => [h.videos, h.music].flatMap((d) => fs.readdirSync(d)).filter((f) => f.startsWith('.yt-download-'));

describe(`helper (${KIND})`, () => {
  let h;
  before(async () => { h = await start(); });
  after(() => h.stop());
  afterEach(async () => { await until(async () => (await api('/jobs')).jobs.every(ended), 'all downloads to end'); });

  test('the folder it was started from can be deleted while it runs', () => {
    fs.rmdirSync(h.from); // Windows refuses this when a program still works in there
    if (process.platform === 'linux') assert.equal(fs.readlinkSync(`/proc/${h.process.pid}/cwd`), fs.realpathSync(h.dir));
  });

  describe('who may talk to it', () => {
    test('refuses a missing or wrong key, and GET', async () => {
      assert.equal((await fetch(BASE + '/ping', { method: 'POST' })).status, 403);
      assert.equal((await fetch(BASE + '/ping', { method: 'POST', headers: { 'X-Key': 'wrong' } })).status, 403);
      assert.equal((await fetch(BASE + '/ping', { headers: { 'X-Key': 'test-key' } })).status, 403);
    });
    test('refuses other host names, so a website cannot pretend to be local', async () => {
      const status = await new Promise((r) => http.request({ port: PORT, host: '127.0.0.1', method: 'POST', path: '/ping', headers: { host: 'evil.com', 'x-key': 'test-key' } }, (x) => { x.resume(); r(x.statusCode); }).end());
      assert.equal(status, 403);
    });
    test('never lets another website read an answer', async () => {
      const r = await fetch(BASE + '/ping', { method: 'POST', headers: { 'X-Key': 'test-key', Origin: 'https://evil.com' } });
      assert.equal(r.headers.get('access-control-allow-origin'), null);
      assert.equal(r.headers.get('cross-origin-resource-policy'), 'same-origin');
    });
    test('survives 100 broken requests', async () => {
      await many(100, (i) => new Promise((done) => {
        const c = net.connect(PORT, '127.0.0.1', () => c.write(['garbage\r\n\r\n', 'POST /ping HTTP/1.1\r\nContent-Length: 999999999\r\n\r\n', 'POST / HTTP/1.1\r\nContent-Length: -5\r\n\r\n', 'x'.repeat(40000)][i % 4]));
        c.on('close', done).on('error', () => {}).resume();
      }));
      assert.equal((await api('/ping')).ok, true);
    });
    test('refuses links that are not web pages, and formats it does not know', async () => {
      for (const url of ['file:///etc/passwd', 'javascript:alert(1)', '--exec=calc', '', 'http://']) assert.equal((await api('/start', { url, format: 'best' })).ok, false, url);
      for (const format of ['', '--exec', '99999', '12', 'mp3 --exec x']) assert.equal((await api('/start', { url: link(), format })).ok, false, format);
    });
  });

  describe('looking up a video', () => {
    test('60 requests at once share one lookup', async () => {
      const url = link({ delay: 0.3 });
      const began = Date.now();
      const answers = await many(60, () => api('/probe', { url }));
      assert.ok(Date.now() - began < 8000, `waiting requests blocked each other for ${Date.now() - began} ms`);
      assert.ok(answers.every((a) => a.ok && a.items.length === 1));
      assert.equal(h.log().filter((l) => l.what === 'lookup' && l.url === url).length, 1);
    });
    test('a second look is answered from memory', async () => {
      const url = link();
      await api('/probe', { url });
      await api('/probe', { url });
      assert.equal(h.log().filter((l) => l.what === 'lookup' && l.url === url).length, 1);
    });
    test('a failed lookup is told, not remembered', async () => {
      const url = link({ fail: 'lookup' });
      assert.match((await api('/probe', { url })).error, /this lookup fails/);
      await api('/probe', { url });
      assert.equal(h.log().filter((l) => l.what === 'lookup' && l.url === url).length, 2);
    });
    test('titles in any language arrive unchanged', async () => {
      const title = '椎名もた "Young Girl A" 100% ñ 🎵 a|b \\ c';
      assert.equal((await api('/probe', { url: link({ title }) })).items[0].info.title, title);
    });
    test('remembers at most 20 videos', async () => {
      for (let i = 0; i < 5; i++) await many(6, () => api('/probe', { url: link() }));
      await until(() => folders(h).length <= 20, 'old lookups to be deleted');
    });
    test('does not delete a lookup that a download still needs', async () => {
      const { id } = await api('/start', { url: link({ delay: 0.5, seconds: 0.5 }), format: 'best' });
      for (let i = 0; i < 4; i++) await many(6, () => api('/probe', { url: link() }));
      assert.equal((await wait(id)).state, 'done');
      const { url } = await job(id);
      assert.equal(h.log().find((l) => l.what === 'download' && l.url === url).cached, true, 'the site was asked twice');
      await until(() => folders(h).length <= 20, 'old lookups to be deleted');
    });
  });

  describe('downloading', () => {
    test('200 clicks at once make one download', async () => {
      const url = link({ seconds: 3 });
      const ids = new Set((await many(200, () => api('/start', { url, format: 'best' }))).map((a) => a.id));
      assert.equal(ids.size, 1);
      assert.equal((await wait([...ids][0])).state, 'done');
    });
    test('progress only moves forward', async () => {
      const { id } = await api('/start', { url: link({ seconds: 1 }), format: 'best' });
      let last = 0; let steps = 0; let j;
      do { j = await job(id); assert.ok(j.done >= last, `${j.done} after ${last}`); if (j.done > last) steps++; last = j.done; await sleep(20); } while (!ended(j));
      assert.ok(steps > 3, `only ${steps} steps`);
    });
    test('runs 3 at a time', async () => {
      await gone(h); // one that is still being deleted counts too
      const ids = await many(7, async () => (await api('/start', { url: link({ seconds: 0.4 }), format: 'best' })).id);
      let most = 0;
      for (let jobs; (jobs = (await api('/jobs')).jobs.filter((j) => ids.includes(j.id))).some((j) => !ended(j)); await sleep(20)) most = Math.max(most, jobs.filter((j) => !ended(j) && j.state !== 'waiting').length);
      assert.equal(most, 3);
    });
    test('says when yt-dlp converts or joins', async () => {
      const { id } = await api('/start', { url: link({ joins: 0.6 }), format: 'mp3' });
      await until(async () => (await job(id)).state === 'converting', 'the state');
      assert.equal((await wait(id)).state, 'done');
    });
    test('awkward titles are saved', async () => {
      const j = await download(link({ title: '100% "loud" ñ 椎名 & $HOME `x` ;', id: 'awkward' }));
      assert.equal(j.state, 'done', j.error);
      assert.ok(fs.readdirSync(h.videos).some((f) => f.includes('椎名') && f.includes('100%')));
    });
    test('two different videos with the same name do not mix', async () => {
      const [a, b] = [link({ title: 'video', site: 'Generic' }), link({ title: 'video', site: 'Generic' })];
      for (const url of [a, b]) assert.equal((await download(url)).had, false);
      assert.equal(fs.readdirSync(h.videos).filter((f) => f.startsWith('video [')).length, 2);
      assert.equal((await download(a)).had, true, 'the same link again must be recognized');
    });
    test('a failed download gives the reason', async () => {
      const j = await download(link({ fail: 'download' }));
      assert.equal(j.state, 'error');
      assert.match(j.error, /this download fails/);
    });
    const expected = {
      'best small': ['res,fps,vcodec:av01,acodec:opus', '-S'], '1080 plays': ['res:1080,fps,vcodec:h264,acodec:aac', '-S'], '720 h265': ['res:720,fps,hdr:sdr,vcodec:h265,acodec:aac', '-S'],
      mp3: ['mp3', '--audio-format'], m4a: ['m4a', '--audio-format'], opus: ['opus', '--audio-format'], flac: ['flac', '--audio-format'], wav: ['wav', '--audio-format'], sound: ['ba[acodec=opus]/ba/b', '-f'],
    };
    for (const [name, [value, flag]] of Object.entries(expected)) {
      test(`asks yt-dlp for the right thing: ${name}`, async () => {
        const [format, style] = name.split(' ');
        const j = await download(link({ id: 'f' + n }), format, style);
        assert.equal(j.state, 'done', j.error);
        const { args } = h.log().find((l) => l.what === 'download' && l.url === j.url);
        assert.equal(args[args.indexOf(flag) + 1], value);
        assert.equal(args.includes('-x'), !style, 'only sound formats may drop the picture');
        assert.ok(args.includes('--ignore-config') && args[args.indexOf('-N') + 1] === '8');
      });
    }
  });

  describe('cancelling', () => {
    test('40 cancels at random moments: nothing changes afterwards and nothing is left', async () => {
      await many(40, async (i) => {
        const { id } = await api('/start', { url: link({ seconds: 0.5, delay: 0.1, child: KILLS_TREE && i % 2 ? 1 : '' }), format: 'best', style: i % 3 ? 'small' : 'h264' });
        await sleep(Math.random() * 2500);
        await api('/cancel', { id });
        const { state } = await job(id);
        await sleep(300);
        assert.equal((await job(id)).state, state);
        assert.ok(['done', 'cancelled'].includes(state), state);
      });
      await until(() => leftovers(h).length === 0, 'temporary folders to be deleted');
      await until(() => h.log().filter((l) => l.what === 'child').every((l) => !alive(l.pid)), 'programs started by yt-dlp to end');
      assert.equal((await download(link())).state, 'done', 'a download slot was lost');
    });
    test('files that another program holds for a while are deleted after it lets go', { skip: !WINDOWS }, async () => {
      await gone(h);
      const { id } = await api('/start', { url: link({ seconds: 5 }), format: 'best' });
      await until(async () => (await job(id)).state === 'downloading', 'the download to run');
      const { free } = await hold(path.join(h.videos, leftovers(h)[0], 'held'), 3);
      await api('/cancel', { id });
      await sleep(1800); // the helper tries for a second, and then less often
      assert.equal(leftovers(h).length, 1, 'the file was not held');
      await free;
      await until(() => leftovers(h).length === 0, 'the files to go');
    });
  });

  describe('converting', () => {
    test('copies the picture when the site has the codec', async () => {
      const j = await download(link({ id: 'c1', video: 'avc1', audio: 'aac' }), 'best', 'h264');
      assert.deepEqual([j.state, j.how], ['done', 'copy']);
      const { args } = h.log().find((l) => l.what === 'convert' && l.url === j.url);
      assert.equal(args[args.indexOf('-c:a') + 1], 'copy');
    });
    for (const [style, encoder, end] of [['h264', 'libx264', 'H264.mp4'], ['h265', 'libx265', 'H265.mp4'], ['av1', 'libsvtav1', 'AV1.webm']]) {
      test(`converts to ${style} without a graphics card`, async () => {
        const j = await download(link({ id: 'c' + style }), 'best', style);
        assert.deepEqual([j.state, j.how], ['done', 'cpu'], j.error);
        assert.equal(h.log().find((l) => l.what === 'convert' && l.url === j.url).encoder, encoder);
        assert.ok(fs.readdirSync(h.videos).some((f) => f.includes(`[c${style}]`) && f.endsWith(end)));
      });
    }
    test('an existing result is recognized before downloading', async () => {
      const j = await download(link({ id: 'ch264' }), 'best', 'h264');
      assert.deepEqual([j.state, j.had], ['done', true]);
    });
    test('a normal download does not wait for conversions', async () => {
      const slow = await many(4, async () => (await api('/start', { url: link({ id: 's' + n, seconds: 1.5 }), format: 'best', style: 'h264' })).id);
      await until(async () => (await job(slow[0])).state === 'converting' || (await job(slow[1])).state === 'converting', 'a conversion to start');
      assert.equal((await download(link())).state, 'done');
      assert.ok((await many(4, (i) => job(slow[i]))).some((j) => !ended(j)), 'the conversions ended too early to prove anything');
      await many(4, (i) => api('/cancel', { id: slow[i] }));
    });
  });

  // What the button can ask for besides the format
  const options = async (query, asked, format = 'best', style = 'small') => {
    const j = await wait((await api('/start', { url: link({ id: 'o' + n, ...query }), format, style, ...asked })).id);
    const mine = (what) => h.log().filter((l) => l.what === what && l.url === j.url).pop(); // not just the newest one, because a clock can jump back
    return { j, args: mine('download')?.args ?? [], convert: mine('convert') };
  };
  const given = (args, flag) => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));
  const file = (j, dir = h.videos) => fs.readdirSync(dir).filter((f) => f.includes(`[${new URL(j.url).searchParams.get('id')}]`)).sort();
  const made = (name) => JSON.parse(fs.readFileSync(path.join(h.videos, name), 'utf8'));
  const CHAPTERS = JSON.stringify([{ start_time: 0, end_time: 3, title: 'Start' }, { start_time: 3, end_time: 6.5, title: 'A=1; "b"' }, { start_time: 6.5, end_time: 10, title: 'Fin ñ' }]);

  describe('only a part', () => {
    test('is asked from yt-dlp, and the name says which part it is', async () => {
      const { j, args } = await options({}, { from: '4', to: '9.5' });
      assert.equal(j.state, 'done', j.error);
      assert.match(given(args, '--download-sections')[0], /^\*4(\.0)?-9\.5$/);
      assert.match(file(j).join(), /\] 0m04s-0m09\.5s 720p vp9\.mp4$/, 'only MP4 can start exactly there');
      assert.deepEqual([j.from, j.to], ['4', '9.5'], 'a retry needs them');
    });
    test('works for sound, to the end, and past an hour', async () => {
      const { j, args } = await options({}, { from: '4' }, 'opus');
      assert.match(given(args, '--download-sections')[0], /^\*4(\.0)?-inf$/);
      assert.match(file(j, h.music).join(), /\] 0m04s-end\.opus$/);
      assert.ok(args.includes('--no-embed-chapters') && given(args, '--downloader-args')[0].includes('-copypriorss:a 0'), 'the sound must start exactly there');
      assert.match(file((await options({}, { to: '3725' })).j).join(), /\] 0m00s-1h02m05s /);
    });
    test('shows how far it is', async () => {
      const { id } = await api('/start', { url: link({ seconds: 1.2 }), format: 'best', from: '2', to: '8' });
      const seen = new Set();
      for (let j; !ended(j = await job(id)); await sleep(20)) if (j.state === 'downloading' && j.total) seen.add(Math.round(j.done / j.total * 100));
      assert.ok(seen.size > 5, `only ${[...seen]}`);
    });
    test('a new codec can be asked for as well', async () => {
      const { j, convert } = await options({}, { from: '2', to: '8' }, 'best', 'av1');
      assert.equal(convert.encoder, 'libsvtav1');
      assert.match(file(j).join(), /0m02s-0m08s 720p AV1\.mp4$/);
    });
    test('two parts of one video are two files, and the same part is recognized', async () => {
      const url = link({ id: 'parts' });
      const take = async (from, to) => (await wait((await api('/start', { url, format: 'best', from, to })).id)).had;
      assert.deepEqual([await take(1, 2), await take(2, 3), await take(1, 2)], [false, false, true]);
    });
    test('YouTube is asked for small pieces, because it slows long requests down', async () => {
      const { id } = await api('/start', { url: 'https://www.youtube.com/watch?v=' + 'x'.repeat(11), format: 'best', from: '1', to: '2' });
      assert.equal((await wait(id)).state, 'done');
      assert.ok(given(h.log().find((l) => l.what === 'download' && l.url.includes('youtube')).args, '--downloader-args').includes('ffmpeg_i:-request_size 10000000'));
      assert.equal(h.log().filter((l) => l.what === 'asked for options').length, 1);
    });
    test('parts that make no sense are refused', async () => {
      for (const [from, to] of [['5', '5'], ['9', '2'], ['', '0'], ['-1', '3'], ['1;x', ''], ['1e3', '']]) assert.match((await api('/start', { url: link(), format: 'best', from, to })).error || '', /after its start/, `${from} to ${to}`);
      assert.match((await options({}, { from: '11' })).j.error, /after the end of the video/);
    });
  });

  describe('chapters', () => {
    test('yt-dlp puts them into a whole video, only when wanted', async () => {
      assert.ok((await options({ chapters: CHAPTERS }, { chapters: '1' })).args.includes('--embed-chapters'));
      assert.ok(!(await options({ chapters: CHAPTERS }, {})).args.some((a) => /chapters/.test(a)));
      assert.ok(!(await options({ chapters: CHAPTERS }, { chapters: '1' }, 'mp3')).args.includes('--embed-chapters'));
    });
    test('they move with a part', async () => {
      const { j, args, convert } = await options({ chapters: CHAPTERS }, { chapters: '1', from: '4', to: '9' });
      assert.ok(!args.includes('--embed-chapters'));
      assert.deepEqual(made(file(j)[0]).others, [';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=2500\ntitle=A\\=1\\; "b"\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=2500\nEND=5000\ntitle=Fin ñ\n']);
      assert.equal(given(convert.args, '-map_chapters')[0], '1');
    });
    test('a video without chapters is no problem', async () => {
      const { j, convert } = await options({}, { chapters: '1', from: '4', to: '9' });
      assert.equal(j.state, 'done', j.error);
      assert.ok(!convert.args.includes('-map_chapters'));
    });
  });

  describe('subtitles', () => {
    const langs = (args) => (given(args, '--sub-langs')[0] || '').split(',');
    test('are found by language: people first, any kind of the language, and automatic ones last', async () => {
      const query = { subs: 'pt-BR,en,es', auto: 'ab,en,en-orig,fr' };
      for (const [asked, expected] of [['en', 'en'], ['a-en', 'en-orig'], ['pt', 'pt-BR'], ['en-GB,es', 'en,es'], ['a-pt', 'pt-BR']]) assert.equal(langs((await options(query, { subs: asked })).args).join(), expected, asked);
      assert.equal(langs((await options({ auto: 'fr' }, { subs: 'fr' })).args).join(), 'fr', 'other sites do not mark the spoken language');
    });
    test('a language that the video does not have is told', async () => {
      const { j, args } = await options({ subs: 'en', auto: 'ab,fr,en-orig' }, { subs: 'en,fr,de' });
      assert.deepEqual([j.state, j.missing], ['done', 'fr,de'], 'French here is only a translation by a machine');
      assert.equal(langs(args).join(), 'en');
      const none = await options({}, { subs: 'en' });
      assert.deepEqual([none.j.state, none.j.missing, none.args.includes('--write-subs')], ['done', 'en', false]);
    });
    test('go inside, or beside as .srt', async () => {
      const inside = await options({ subs: 'en' }, { subs: 'en' });
      assert.ok(inside.args.includes('--embed-subs') && given(inside.args, '--convert-subs')[0] === 'vtt');
      assert.deepEqual([inside.j.done, inside.j.total], [1000000, 1000000], 'the size is the one of the video, without the small files');
      const beside = await options({ subs: 'en' }, { subs: 'en', beside: '1' });
      assert.ok(!beside.args.includes('--embed-subs'));
      const [srt, video] = file(beside.j);
      assert.equal(srt, video.replace(/webm$/, 'en.srt'));
      assert.match(beside.j.state, /done/);
    });
    test('are not asked for with sound, or when nobody wants them', async () => {
      assert.ok(!(await options({ subs: 'en' }, { subs: 'en' }, 'mp3')).args.includes('--write-subs'));
      assert.ok(!(await options({ subs: 'en' }, {})).args.some((a) => /-subs/.test(a)));
    });
    test('survive a new codec', async () => {
      const { j, convert } = await options({ subs: 'en,pt-BR' }, { subs: 'en,pt-BR' }, 'best', 'h264');
      assert.deepEqual([given(convert.args, '-c:s')[0], given(convert.args, '-metadata:s:s:0')[0], given(convert.args, '-metadata:s:s:1')[0]], ['mov_text', 'language=eng', 'language=por']);
      assert.equal(made(file(j)[0]).others.length, 2);
      assert.equal(given((await options({ subs: 'en' }, { subs: 'en' }, 'best', 'av1')).convert.args, '-c:s')[0], 'webvtt');
    });
    test('move with a part', async () => {
      const cut = '1\n00:00:00,000 --> 00:00:02,000\nen one\n\n2\n00:00:02,000 --> 00:00:06,500\nen two\nmore\n\n3\n00:00:07,000 --> 00:00:07,500\nlast\n';
      const inside = await options({ subs: 'en', chapters: CHAPTERS }, { subs: 'en', chapters: '1', from: '2', to: '9.5' });
      assert.equal(made(file(inside.j)[0]).others[0], cut);
      assert.equal(given(inside.convert.args, '-map_chapters')[0], '2');
      const beside = await options({ subs: 'en' }, { subs: 'en', beside: '1', from: '2', to: '9.5' });
      const [srt, video] = file(beside.j);
      assert.equal(srt, video.replace(/mp4$/, 'en.srt'));
      assert.equal(fs.readFileSync(path.join(h.videos, srt), 'utf8'), cut);
    });
    test('a video that you have is made again with them', async () => {
      const url = link({ id: 'again', subs: 'en' });
      const had = async (more) => (await wait((await api('/start', { url, format: 'best', ...more })).id)).had;
      assert.deepEqual([await had(), await had(), await had({ subs: 'en' })], [false, true, false]);
    });
    test('a site that refuses them does not cost you the video', async () => {
      for (const style of ['small', 'h264']) {
        const { j } = await options({ subs: 'en', fail: 'subs' }, { subs: 'en' }, 'best', style);
        assert.equal(j.state, 'done', j.error);
        assert.match(j.note, /Without subtitles/);
      }
    });
  });

  describe('covers', () => {
    test('go into music, only when wanted', async () => {
      for (const format of ['sound', 'mp3', 'm4a', 'opus', 'flac']) assert.ok((await options({}, { cover: '1' }, format)).args.includes('--embed-thumbnail'), format);
      assert.ok(!(await options({}, {}, 'mp3')).args.includes('--embed-thumbnail'));
    });
    test('are left out where the file cannot hold one', async () => {
      for (const format of ['wav', 'best']) {
        const { j, args } = await options({}, { cover: '1' }, format);
        assert.equal(j.state, 'done', j.error);
        assert.ok(!args.includes('--embed-thumbnail'), format);
      }
    });
    test('a broken picture does not cost you the music', async () => {
      const { j } = await options({ fail: 'cover' }, { cover: '1' }, 'mp3');
      assert.deepEqual([j.state, file(j, h.music).length], ['done', 1], j.error);
      assert.match(j.note, /Without a cover/);
    });
    test('music that you already have is not touched', async () => {
      for (const format of ['sound', 'flac']) {
        const url = link({ id: 'mine' + format });
        const { id } = await api('/start', { url, format, cover: '1' });
        await wait(id);
        const mine = path.join(h.music, fs.readdirSync(h.music).find((f) => f.includes('mine' + format)));
        fs.writeFileSync(mine, 'mine');
        assert.equal((await wait((await api('/start', { url, format, cover: '1' })).id)).had, true);
        assert.equal(fs.readFileSync(mine, 'utf8'), 'mine');
      }
    });
  });

  test('a file manager that it starts gets nothing of its temporary folder', { skip: KIND !== 'py' || process.platform !== 'linux' }, async () => {
    // It lives longer than the helper, and gives this folder to every program that you start from it
    const bin = path.join(h.dir, 'bin'); const seen = path.join(h.home, 'seen');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'dbus-send'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'xdg-open'), `#!/bin/sh\nprintf '%s|%s' "$1" "$TMPDIR" > '${seen}.new'; mv '${seen}.new' '${seen}'\n`, { mode: 0o755 });
    const { id } = await download(link());
    assert.equal((await api('/show', { id })).ok, true);
    await until(() => fs.existsSync(seen), 'the file manager');
    assert.equal(fs.readFileSync(seen, 'utf8'), `${h.videos}|${process.env.TMPDIR || ''}`);
  });
  test('a second helper ends by itself', async () => {
    const second = h.launch();
    assert.equal(await new Promise((r) => second.on('exit', r)), 0);
    assert.equal((await api('/ping')).ok, true);
  });
  test('Clear removes only finished downloads', async () => {
    const { id } = await api('/start', { url: link({ seconds: 0.5 }), format: 'best' });
    await api('/clear');
    assert.deepEqual((await api('/jobs')).jobs.map((j) => j.id), [id]);
  });
  test('it never printed an error', () => assert.equal(h.output, ''));
});

// Homebrew builds FFmpeg without DASH. The ones for Windows and of the Linux systems have it.
test('a part with an FFmpeg that cannot read DASH', { skip: KIND === 'cs' && 'only for Mac and Linux' }, async () => {
  const h = await start({ noDash: true });
  const formats = async (asked, url = link()) => { assert.equal((await wait((await api('/start', { url, format: 'best', ...asked })).id)).error, ''); const { args } = h.log().filter((l) => l.what === 'download').at(-1); return args[args.indexOf('-f') + 1]; };
  const part = { from: '1', to: '3' };
  try {
    assert.equal(await formats({}), 'bv*+ba/b', 'yt-dlp itself can read DASH');
    assert.equal(await formats(part), 'bv*[protocol!*=dash]+ba[protocol!*=dash]/b[protocol!*=dash]/bv*+ba/b');
    assert.equal(await formats({ ...part, format: 'm4a' }), 'ba[ext=m4a][protocol!*=dash]/ba[protocol!*=dash]/b[protocol!*=dash]/ba[ext=m4a]/ba/b');
    assert.equal(await formats(part, 'https://www.youtube.com/watch?v=' + 'y'.repeat(11)), 'bv*+ba/b', 'the links of YouTube go to FFmpeg directly');
    const only = await api('/start', { url: link({ fail: 'download', says: 'ffmpeg exited with code 183' }), format: 'best', ...part });
    assert.match((await wait(only.id)).error, /^The part cannot be taken.*Download the whole video/);
  } finally { await h.stop(); }
});

describe('graphics card', () => {
  for (const [card, how] of [['works', 'gpu'], ['breaks', 'cpu']]) {
    test(`a card that ${card} ends on the ${how}`, async () => {
      const h = await start({ card });
      try {
        const j = await download(link(), 'best', 'h264');
        assert.deepEqual([j.state, j.how], ['done', how], j.error);
        await download(link(), '720', 'h264');
        assert.equal(h.log().filter((l) => l.what === 'card test').length, 1, 'the card must be tested only once');
      } finally { await h.stop(); }
    });
  }
});

test('the real helper refuses links to this computer and the home network', async () => {
  const h = await start({ local: false });
  try {
    for (const url of ['http://127.0.0.1/a', 'http://localhost/a', 'http://192.168.1.1/a', 'http://10.0.0.1/a', 'http://172.16.0.1/a', 'http://169.254.169.254/a', 'http://[::1]/a', 'http://router/a', 'http://nas.local/a', 'http://2130706433/a', 'http://0x7f000001/a',
      'http://localhost./a', 'http://a.localhost/a', 'http://a.localhost./a', 'http://nas.local./a', 'http://127.0.0.1./a', 'http://0177.0.0.1/a', 'http://127.1/a', 'http://100.100.1.1/a', 'http://[::ffff:127.0.0.1]/a', 'http://user@127.0.0.1/a', 'http://0/a']) {
      assert.match((await api('/probe', { url })).error || '', /not allowed|not a web link/, url);
    }
    assert.equal(h.log().length, 0, 'yt-dlp was started');
  } finally { await h.stop(); }
});

test('it closes when idle, but not during a download', async () => {
  const h = await start({ idle: 1 });
  const { id } = await api('/start', { url: link({ seconds: 2.5 }), format: 'best' });
  await sleep(2200);
  assert.equal(h.process.exitCode, null, 'it closed during a download');
  assert.equal((await wait(id)).state, 'done');
  const code = await Promise.race([h.exited, sleep(6000, 'still running')]);
  assert.equal(code, 0);
  assert.ok(!fs.existsSync(path.join(h.dir, 'cache')), 'what a site said can hold a login, so it must not stay');
});

describe('where to save', () => {
  let h;
  before(async () => { h = await start(); });
  after(() => h.stop());
  const pick = async (folder, kind = 'music') => {
    fs.writeFileSync(path.join(h.home, 'pick'), folder);
    let now = await api('/settings', { pick: kind });
    if (now.ok) assert.equal(now.picking, kind, 'it must not wait for the window');
    while (now.picking) { await sleep(20); now = await api('/settings'); }
    return now;
  };
  const save = async (format) => (await download(link({ id: 'w' + n }), format)).error;
  const saved = (dir) => fs.readdirSync(dir).filter((f) => f.includes(`[w${n - 1}]`)).length;

  test('starts with the Music and Videos folders of the system', async () => {
    assert.deepEqual(await api('/settings'), { ok: true, choose: false, picking: '', problem: '', music: { path: h.music, gone: false }, videos: { path: h.videos, gone: false }, login: false, from: '', browsers: [], cookies: { path: '', gone: false } });
    assert.equal((await api('/settings', { choose: '1' })).choose, true);
    await save('mp3');
    assert.equal(saved(h.music), 1, 'switching it on changes nothing until you choose a folder');
  });
  test('uses the folder you pick, only for its kind, and remembers it', async () => {
    const mine = path.join(h.home, 'My songs 100% ñ');
    fs.mkdirSync(mine);
    const answer = await pick(mine);
    assert.deepEqual([answer.music, answer.videos.path], [{ path: mine, gone: false }, h.videos]);
    assert.equal(fs.readFileSync(path.join(h.home, 'picked'), 'utf8'), `Where to save music|${h.music}\n`, 'the window opens in the folder that is used now');
    await save('mp3');
    assert.equal(saved(mine), 1);
    await save('best');
    assert.equal(saved(h.videos), 1);
    await until(() => !fs.readdirSync(mine).some((f) => f.startsWith('.')), 'everything else to go');
    await h.restart();
    assert.equal((await api('/settings')).music.path, mine);
  });
  test('closing the window changes nothing', async () => {
    const before = await api('/settings');
    assert.deepEqual(await pick(''), before);
  });
  test('a folder that is gone is told, and nothing is saved elsewhere', async () => {
    const stick = path.join(h.home, 'stick');
    fs.mkdirSync(stick);
    await pick(stick, 'videos');
    fs.rmdirSync(stick);
    assert.deepEqual((await api('/settings')).videos, { path: stick, gone: true });
    const error = await save('best');
    assert.match(error, /^The folder .*stick is gone/);
    assert.equal(fs.existsSync(stick), false, 'it must not be made again');
    assert.equal(saved(h.videos), 0);
  });
  test('a folder can have any name that the system allows', async () => {
    const names = ["a & b 'c' (1) ^!;,=+[x]", '100% %s %(title)s ñ 椎名 😀', '~', '-rf', ...(WINDOWS ? [] : ['100%% of it', 'What? "A|B" <c>: *', ' back\\slash. '])];
    for (const name of names) {
      const mine = path.join(h.home, 'odd', name);
      fs.mkdirSync(mine, { recursive: true });
      assert.equal((await pick(mine)).problem, '', name);
      assert.equal((await pick(mine, 'videos')).problem, '', name);
      for (const asked of [{ format: 'mp3' }, { style: 'h264' }, { subs: 'en', beside: '1' }, { from: '1', to: '3' }]) assert.equal((await wait((await api('/start', { url: link({ subs: 'en' }), format: 'best', ...asked })).id)).error, '', name);
      await until(() => !fs.readdirSync(mine).some((f) => f.startsWith('.yt-')), 'the hidden folder to go'); // right after a download is done
      assert.equal(fs.readdirSync(mine).length, 5, `${name}: ${fs.readdirSync(mine)}`);
    }
    assert.deepEqual(fs.readdirSync(path.join(h.home, 'odd')).sort(), names.sort(), 'it made another folder');
    await until(() => !folders(h).some((f) => f.startsWith('.yt-')), 'the links to go');
  });
  test('switching it off goes back to the usual folders', async () => {
    assert.equal((await api('/settings', { choose: '0' })).choose, false);
    await save('best');
    assert.equal(saved(h.videos), 1);
  });
  test('refuses folders it cannot use', async () => {
    assert.match((await pick(path.join(h.home, 'nowhere'))).problem, /cannot be used/);
    const trap = path.join(h.home, '$HOME');
    fs.mkdirSync(trap);
    assert.match((await pick(trap)).problem, /name that cannot be used/, 'yt-dlp would save in another folder');
    assert.match((await pick(h.music, '../etc')).error, /Unknown folder/);
  });
});

describe('interruptions', () => {
  let h; let port;
  before(async () => {
    h = await start({ idle: 2 });
    port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const free = s.address().port; s.close(() => r(free)); }); });
  });
  after(() => h.stop());
  // What the last test downloaded has to be gone first. A folder that Windows still holds when the helper is closed stays for 7 days.
  beforeEach(async () => gone(h, (await api('/jobs')).jobs.filter((j) => j.state === 'interrupted').length));
  const begin = async (query = {}, asked = {}, address = '127.0.0.1') => (await api('/start', { url: link(query).replace('127.0.0.1', address), format: 'best', ...asked })).id;
  const half = (id) => until(async () => { const j = await job(id); return j.state === 'downloading' && j.done > 300000; }, 'the download to be in the middle');
  const mine = (what, url) => h.log().filter((l) => l.what === what && l.url === url);
  const wentOn = (url) => mine('went on', url).some((l) => l.step > 5); // some run, because the clock of a computer can jump back
  const list = () => (fs.existsSync(path.join(h.dir, 'downloads.txt')) ? fs.readFileSync(path.join(h.dir, 'downloads.txt'), 'utf8') : '');
  const saved = (j, dir = h.videos) => fs.readdirSync(dir).filter((f) => f.includes(`[${new URL(j.url).searchParams.get('id')}]`));
  const temp = () => path.join(h.videos, leftovers(h)[0]);

  test('a download whose helper was closed waits for Continue, and goes on from its files', async () => {
    const asked = { style: 'plays', chapters: '1', subs: 'en', beside: '1', title: 'My "title" ñ 椎名' };
    const id = await begin({ seconds: 2, title: 'A "b" ñ 椎名 | c', subs: 'en' }, asked);
    await half(id);
    await h.restart();
    const j = await job(id);
    assert.deepEqual([j.state, j.title, j.done > 0], ['interrupted', 'A "b" ñ 椎名 | c', true], 'it says how much is there');
    for (const k of ['style', 'chapters', 'subs', 'beside']) assert.equal(j[k], asked[k], k);
    await sleep(400);
    assert.equal(mine('download', j.url).length, 1, 'nothing may start by itself');
    assert.equal(leftovers(h).length, 1);
    await api('/continue', { id });
    const last = await wait(id);
    assert.deepEqual([last.state, last.resumed], ['done', true], last.error);
    assert.ok(wentOn(j.url), 'it started from zero');
    assert.equal(saved(j).length, 2);
    await gone(h);
    await h.restart();
    assert.deepEqual((await api('/jobs')).jobs, [], 'what is done must not come back');
  });
  test('every download of the queue comes back in its order, and Continue works for all', async () => {
    const ids = [];
    for (let i = 0; i < 7; i++) ids.push(await begin({ seconds: 0.6 }));
    await half(ids[0]);
    await h.restart();
    const { jobs } = await api('/jobs');
    assert.deepEqual(jobs.map((j) => [j.id, j.state]), ids.map((id) => [id, 'interrupted']));
    await api('/continue', { id: 'all' });
    for (const id of ids) assert.equal((await wait(id)).state, 'done');
    assert.equal(await begin(), ids[6] + 1, 'a new one must not get the number of an old one');
    await until(async () => (await api('/jobs')).jobs.every(ended), 'the last one');
  });
  test('Cancel deletes the files of an interrupted download, for one and for all', async () => {
    const ids = [await begin({ seconds: 2 }), await begin({ seconds: 2 }), await begin({ seconds: 2 }), await begin({ seconds: 2 })];
    await half(ids[2]);
    await h.restart();
    await gone(h, 3);
    await api('/cancel', { id: ids[0] });
    assert.equal((await job(ids[0])).state, 'cancelled');
    await gone(h, 2);
    await api('/cancel', { id: 'all' });
    await gone(h);
    await h.restart();
    assert.deepEqual((await api('/jobs')).jobs, []);
  });
  test('the same download again goes on with the interrupted one', async () => {
    const url = link({ seconds: 1 });
    const { id } = await api('/start', { url, format: 'best' });
    await half(id);
    await h.restart();
    assert.equal((await api('/start', { url, format: 'best' })).id, id);
    assert.equal((await wait(id)).state, 'done');
    assert.ok(wentOn(url));
  });
  test('a lost connection is waited for, also by the rest of the queue', async () => {
    let site = http.createServer((q, r) => r.end()).listen(port, '127.0.0.1');
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await begin({ seconds: 2, fail: 'offline' }, {}, `127.0.0.1:${port}`));
    await half(ids[2]);
    await new Promise((r) => { site.close(r); site.closeAllConnections(); });
    await until(async () => (await job(ids[0])).state === 'offline', 'the lost connection to be noticed', 20000);
    await sleep(1500);
    const states = (await many(5, (i) => job(ids[i]))).map((j) => j.state);
    assert.deepEqual(states, ['offline', 'offline', 'offline', 'waiting', 'waiting'], 'the queue must not be used up');
    assert.ok((await job(ids[0])).done > 300000, 'what is here still counts');
    site = http.createServer((q, r) => r.end()).listen(port, '127.0.0.1');
    for (const id of ids) assert.equal((await wait(id)).state, 'done');
    assert.ok(wentOn((await job(ids[0])).url));
    assert.equal(mine('download', (await job(ids[0])).url).length, 2);
    site.close();
  });
  test('a lookup without a connection waits too, and Cancel ends the waiting', async () => {
    const id = await begin({ fail: 'offline' }, {}, `127.0.0.1:${port}`);
    await until(async () => (await job(id)).state === 'offline', 'the lost connection to be noticed');
    await api('/cancel', { id });
    await sleep(400);
    assert.equal((await job(id)).state, 'cancelled');
    assert.equal((await download(link())).state, 'done', 'a download slot was lost');
  });
  test('a part that FFmpeg ends early is not called done', async () => {
    const id = await begin({ fail: 'offline' }, { from: '1', to: '9' }, `127.0.0.1:${port}`);
    const site = http.createServer((q, r) => r.end()).listen(port, '127.0.0.1');
    await until(async () => (await job(id)).state !== 'offline', 'the lookup');
    const other = await begin({ fail: 'offline', seconds: 2 }, { from: '1', to: '9' }, `127.0.0.1:${port}`);
    await until(async () => (await job(other)).state === 'downloading', 'the download');
    await new Promise((r) => { site.close(r); site.closeAllConnections(); });
    await until(async () => (await job(other)).state === 'offline', 'the short file to be noticed');
    await api('/cancel', { id: 'all' });
    await until(() => leftovers(h).length === 0, 'the files to go');
  });
  test('links that stopped working are replaced once, and the download goes on', async () => {
    const j = await download(link({ seconds: 1, fail: 'expired' }));
    assert.equal(j.state, 'done', j.error);
    assert.equal(mine('lookup', j.url).length, 2);
    assert.ok(wentOn(j.url));
  });
  test('a piece that the site does not have is left out and told, as the last way', async () => {
    const j = await download(link({ seconds: 0.5, fail: 'hole' }));
    assert.equal(j.state, 'done', j.error);
    assert.match(j.note, /not have every piece/);
    assert.equal(mine('download', j.url).length, 3);
  });
  test('another file of the site is not mixed with the half that is here', async () => {
    const id = await begin({ seconds: 1 });
    await half(id);
    const { url } = await job(id);
    await h.restart(() => fs.writeFileSync(path.join(h.dir, 'log', 'format-' + new URL(url).searchParams.get('id')), '2'));
    await api('/continue', { id });
    assert.equal((await wait(id)).state, 'done');
    assert.equal(mine('went on', url).filter((l) => l.step === 1).length, 2, 'it has to start over');
  });
  test('when it cannot go on from its files, it starts over once', async () => {
    const id = await begin({ seconds: 1, fail: 'stale' });
    await half(id);
    await h.restart();
    await api('/continue', { id });
    const j = await wait(id);
    assert.equal(j.state, 'done', j.error);
    assert.deepEqual(mine('went on', j.url).map((l) => l.step > 1).sort(), [false, false, true]);
  });
  test('files that may be only half there are not used', async () => {
    for (const [format, before, kept] of [
      ['mp3', ['a.webm', 'a.mp3', 'a.webp', 'a.jpg'], ['a.webm']],
      ['best', ['a.f1.mp4', 'a.f2.m4a', 'a.temp.webp', 'a.en.vtt', 'b.mp4', 'b.webm', 'made.txt'], ['a.f1.mp4', 'a.f2.m4a', 'b.webm']],
      ['best', ['a.mp4.part'], ['a.mp4.part']], // it comes in one, so what is there is right
      // Pieces are always joined again. The note of yt-dlp can be wrong, or missing.
      ['best', ['a.mp4.part', 'a.mp4.ytdl', 'a.mp4.part-Frag4.part', 'a.mp4.part-Frag5'], ['a.mp4.part-Frag4.part', 'a.mp4.part-Frag5']],
      ['best', ['a.mp4.part', 'a.mp4.part-Frag5'], ['a.mp4.part-Frag5']],
      ['best', ['a.f1.mp4', 'a.f1.mp4.part-Frag5', 'a.f2.m4a.part-Frag1', 'a.f2.m4a.part'], ['a.f1.mp4', 'a.f2.m4a.part-Frag1']], // the first one is complete
    ]) {
      await gone(h);
      const id = await begin({ seconds: 1 }, { format });
      await half(id);
      const { url } = await job(id);
      await h.stop();
      const dir = [h.videos, h.music].flatMap((d) => fs.readdirSync(d).filter((f) => f.startsWith('.yt-')).map((f) => path.join(d, f)))[0];
      for (const f of before) fs.writeFileSync(path.join(dir, f), 'x');
      await h.restart();
      await api('/continue', { id });
      assert.equal((await wait(id)).state, 'done');
      assert.deepEqual(mine('download', url).find((l) => l.files.length).files.filter((f) => !/^half/.test(f)), kept.sort(), before.join());
    }
  });
  test('a list with a broken end still works', async () => {
    const id = await begin({ seconds: 1 });
    await half(id);
    await h.restart(() => fs.appendFileSync(path.join(h.dir, 'downloads.txt'), '\nnull\n{}\n{"id":"x"}\n{"id":999,"url":"http'));
    assert.deepEqual((await api('/jobs')).jobs.map((j) => j.id), [id]);
    await api('/cancel', { id: 'all' });
  });
  test('an antivirus that has its files open does not stop the start', { skip: !WINDOWS }, async () => {
    const id = await begin({ seconds: 3 });
    await half(id);
    await api('/settings', { choose: '1' });
    let lock; let began;
    await h.restart(async () => {
      const open = ['downloads.txt', 'settings.txt'].map((f) => `[IO.File]::Open('${path.join(h.dir, f)}', 'Open', 'Read', 'None')`).join('; ');
      lock = spawn('powershell', ['-NoProfile', '-Command', `$f = ${open}; 'open'; Start-Sleep 2; $f | ForEach-Object { $_.Close() }`]);
      await new Promise((r) => lock.stdout.once('data', r));
      began = Date.now();
    });
    assert.ok(Date.now() - began > 1500, 'the files were not locked');
    assert.equal((await job(id)).state, 'interrupted');
    assert.equal((await api('/settings', { choose: '0' })).choose, false);
    await api('/cancel', { id });
  });
  test('it closes when idle although downloads wait for Continue, and shows them again', async () => {
    const id = await begin({ seconds: 1.5 });
    await half(id);
    await h.restart();
    assert.equal(await Promise.race([h.exited, sleep(8000, 'still running')]), 0);
    await h.restart();
    assert.equal((await job(id)).state, 'interrupted');
    await api('/cancel', { id });
  });
  test('leftovers are removed after 7 days, not before', async () => {
    const DAY = 86400;
    const [old, young] = [await begin({ seconds: 2 }), await begin({ seconds: 2 })];
    await half(old); await half(young);
    const chosen = path.join(h.home, 'Chosen');
    const [lost, recent, other] = ['.yt-download-0123456789abcdef', '.yt-download-1123456789abcdef', '.yt-download-notes'].map((f) => path.join(chosen, f));
    await h.restart(() => {
      const age = (id, days) => fs.appendFileSync(path.join(h.dir, 'downloads.txt'), '\n' + list().trim().split('\n').reverse().find((l) => l.startsWith(`{"id":${id},`)).replace(/"stopped":\d+/, `"stopped":${Math.round(Date.now() / 1000 - days * DAY)}`));
      age(old, 7.1); age(young, 6.9);
      for (const f of [lost, recent, other]) { fs.mkdirSync(path.join(f, 'source'), { recursive: true }); fs.writeFileSync(path.join(f, 'x.part'), 'x'); }
      const past = new Date(Date.now() - 8 * DAY * 1000);
      for (const f of [lost, recent, other]) for (const x of [path.join(f, 'x.part'), path.join(f, 'source'), f]) if (f !== recent || !x.endsWith('.part')) fs.utimesSync(x, past, past);
      fs.writeFileSync(path.join(h.dir, 'settings.txt'), `choose=\nmusic=${chosen}\n`);
    });
    await until(async () => (await api('/jobs')).jobs.length === 1, 'the old one to go');
    assert.equal((await job(young)).state, 'interrupted');
    await until(() => !fs.existsSync(lost), 'the lost folder to go');
    assert.ok(fs.existsSync(recent) && fs.existsSync(other), 'only old ones with our name');
    await gone(h, 1);
    await h.restart();
    assert.deepEqual((await api('/jobs')).jobs.map((j) => j.id), [young]);
  });
  for (const pieces of ['known', 'unknown']) {
    test(`a video in many pieces shows the right size, also after Continue: size ${pieces}`, async () => {
      const id = await begin({ seconds: 2, pieces });
      const shares = []; const sizes = [];
      const watch = async (end) => {
        for (let j; !ended(j = await job(id)) && !(end && j.done >= end); await sleep(20)) if (j.state === 'downloading') { shares.push(j.done / j.total); sizes.push(j.total / 1e6); }
      };
      await watch(5e5);
      await h.restart();
      const before = shares.at(-1);
      const { done } = await job(id);
      assert.ok(done >= 4e5 && done <= 8e5, `${done} are here`);
      await api('/continue', { id });
      shares.length = 0;
      await watch();
      assert.ok(shares[0] >= before - 0.11, `it went from ${before} to ${shares[0]}`);
      assert.ok(sizes.every((s) => (pieces === 'known' ? s === 1 : s > 0.15 && s < 1.5)), sizes.join());
      const j = await job(id);
      assert.deepEqual([j.state, j.total], ['done', 1e6], j.error);
    });
  }
  test('the setup can delete everything that is not done', async () => {
    await gone(h, 1);
    await h.stop();
    if (WINDOWS) await hold(path.join(h.videos, leftovers(h)[0], 'held'), 3); // nobody tries again later, so it has to wait
    assert.equal(await new Promise((r) => h.launch(['--clean']).on('exit', r)), 0);
    assert.deepEqual([leftovers(h), fs.existsSync(path.join(h.home, 'Chosen', '.yt-download-notes'))], [[], true]);
  });
});

describe('long playlists', () => {
  let h;
  before(async () => { h = await start({ listLimit: 2 }); });
  after(() => h.stop());
  const read = async (url) => {
    const all = []; const steps = []; const began = Date.now(); let answer;
    do { answer = await api('/probe', { url, list: '1', from: String(all.length) }); all.push(...answer.items ?? []); steps.push([Date.now() - began, answer.items?.length]); } while (answer.more);
    return { all: all.map((i) => i.info.id), steps, answer };
  };
  const list = (count, make = (i) => [`http://127.0.0.1/v?id=q${++n}_${i}&seconds=0.2`, '', `Song ${i}`]) => JSON.stringify(Array.from({ length: count }, (_, i) => make(i)));
  const counts = async () => (await api('/jobs')).counts;

  test('the first videos come at once, the rest follows in order', async () => {
    const { all, steps, answer } = await read(link({ list: 1050, pause: 0.15 }));
    assert.deepEqual(all, Array.from({ length: 1050 }, (_, i) => `v${i + 1}`));
    assert.ok(steps.length > 4 && steps[0][0] < steps.at(-1)[0] / 2, JSON.stringify(steps));
    assert.equal(answer.cut, '');
  });
  test('the answer never takes longer than 25 seconds, and one of 5,000 comes in small ones', async () => {
    const { all, steps } = await read(link({ list: 5000 }));
    assert.equal(all.length, 5000);
    assert.ok(steps.every(([, size]) => size <= 1000), JSON.stringify(steps));
  });
  test('a mix never ends, so it stays at 25', async () => {
    assert.equal((await read(`http://127.0.0.1/v?id=mix${++n}&list=RDx`)).all.length, 25);
  });
  test('a playlist that breaks off gives what it has and says why, and is read again the next time', async () => {
    const url = link({ list: 1000, fail: 'list' });
    const { all, answer } = await read(url);
    assert.equal(all.length, 200);
    assert.match(answer.cut, /this page fails/);
    await read(url);
    assert.equal(h.log().filter((l) => l.what === 'lookup' && l.url === url).length, 2);
  });
  test('a feed that never ends is not read any further when the panel is closed', async () => {
    const url = link({ list: 'endless', pause: 0.1 });
    const { items, more } = await api('/probe', { url, list: '1', from: '0' });
    assert.ok(more && items.length >= 100);
    await sleep(4500);
    assert.ok((await api('/probe', { url, list: '1', from: '0' })).more);
    assert.equal(h.log().filter((l) => l.what === 'lookup' && l.url === url).length, 2, 'it was still reading');
  });
  test('a button of an older version gets all of it at once', async () => {
    assert.equal((await api('/probe', { url: link({ list: 1200 }), list: '1' })).items.length, 1000);
    assert.equal((await api('/probe', { url: link({ n: 3 }) })).items.length, 3);
  });
  test('2,000 downloads start in their order, 3 at a time, and the list stays small', async () => {
    const began = Date.now();
    for (let i = 0; i < 4; i++) assert.equal((await api('/start', { format: 'best', chapters: '1', items: list(500) })).ok, true);
    assert.ok(Date.now() - began < 8000, `${Date.now() - began} ms`);
    let most = 0; let last = 0;
    for (const end = Date.now() + 3000; Date.now() < end; await sleep(20)) {
      const { jobs, counts: c } = await api('/jobs');
      const going = jobs.filter((j) => !ended(j) && j.state !== 'waiting');
      assert.equal(c.running, going.length);
      assert.ok(jobs.length <= 300, `${jobs.length} in one answer`);
      assert.equal(c.running + c.waiting + c.done, 2000);
      most = Math.max(most, going.length);
      for (const j of going) assert.ok(j.id > last - 20, 'the order');
      last = Math.max(last, ...going.map((j) => j.id));
    }
    assert.equal(most, 3);
    const { jobs } = await api('/jobs');
    assert.equal(jobs.find((j) => j.state === 'waiting').chapters, '1');
    assert.deepEqual(jobs.filter((j) => j.state === 'waiting').map((j) => j.id), Array.from({ length: 50 }, (_, i) => jobs.find((j) => j.state === 'waiting').id + i));
  });
  test('they survive a restart too, and Cancel all ends them at once', async () => {
    const { waiting, running } = await counts();
    assert.ok(waiting > 1500);
    await h.restart();
    // One that was done just before stays for 7 days when Windows still held it, because the helper that would delete it is closed
    const known = fs.readFileSync(path.join(h.dir, 'downloads.txt'), 'utf8');
    for (const f of leftovers(h)) if (!known.includes(f)) fs.rmSync(path.join(h.videos, f), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    const now = await counts();
    assert.ok(now.interrupted <= waiting + running && now.interrupted > waiting - 50 && now.waiting === 0, JSON.stringify(now));
    await api('/continue', { id: 'all' });
    await until(async () => (await counts()).running === 3, 'three to run');
    const began = Date.now();
    await api('/cancel', { id: 'all' });
    assert.ok(Date.now() - began < 5000, `${Date.now() - began} ms`);
    await until(async () => { const c = await counts(); return !c.running && !c.waiting && !c.interrupted; }, 'all of them to end');
    assert.ok((await counts()).cancelled <= 3, 'thousands of lines that say nothing');
    await until(() => leftovers(h).length === 0, 'the files to go');
    await h.restart();
    assert.deepEqual((await api('/jobs')).jobs, []);
  });
  test('the same video twice, or a list twice, is downloaded once', async () => {
    const items = list(5, (i) => [`http://127.0.0.1/v?id=twice${i % 4}&seconds=1`, '', 'x']);
    await api('/start', { format: 'best', items });
    await api('/start', { format: 'best', items });
    const { jobs } = await api('/jobs');
    assert.equal(jobs.length, 4);
    await until(async () => (await api('/jobs')).jobs.every(ended), 'all downloads to end');
  });
  test('a bad link is told and does not stop the others', async () => {
    await api('/clear');
    assert.equal((await api('/start', { format: 'best', items: JSON.stringify([['nothing', '', 'Bad'], [link(), '', 'Good'], [null, null, null]]) })).ok, true);
    await until(async () => (await api('/jobs')).jobs.every(ended), 'all downloads to end');
    assert.deepEqual((await api('/jobs')).jobs.map((j) => [j.title, j.state]), [['', 'error'], ['Bad', 'error'], ['Video', 'done']]);
    for (const items of ['x', '[1]', '[["a"]]']) assert.equal((await api('/start', { format: 'best', items })).ok, false, items);
    for (const where of ['/cancel', '/continue', '/show']) for (const id of ['', 'x', '0']) assert.equal((await api(where, { id })).error, 'That download is not in the list anymore');
  });
  test('downloads that wait for FFmpeg do not pile up', async () => {
    await api('/clear');
    await gone(h);
    await api('/start', { format: 'best', style: 'h264', items: list(20, (i) => [`http://127.0.0.1/v?id=pile${i}&seconds=0.1&converts=30`, '', 'x']) });
    await until(async () => (await api('/jobs')).jobs.filter((j) => j.state === 'converting').length >= 8, 'the conversions', 20000);
    await sleep(1500);
    const { running, waiting } = await counts(); // 8, and up to 2 more that were already on their way
    assert.ok(running <= 10 && waiting >= 10 && leftovers(h).length === running, JSON.stringify([running, waiting]));
    assert.equal((await download(link())).state, 'done', 'one that needs no FFmpeg goes past them');
    await api('/cancel', { id: 'all' });
    await until(() => leftovers(h).length === 0, 'the files to go');
  });
  test('the list keeps 300 that ended, the failed ones longest, and still counts the others', async () => {
    await api('/clear');
    for (let i = 0; i < 2; i++) await download(link());
    await api('/start', { format: 'best', items: JSON.stringify([['bad', '', 'x']]) });
    const slow = (await api('/start', { format: 'best', items: list(320, (i) => [link({ seconds: 5 }), '', 'x']) })).id;
    for (let i = 3; i < 320; i++) await api('/cancel', { id: slow + i });
    for (let i = 0; i < 3; i++) await api('/cancel', { id: slow + i });
    await until(async () => (await counts()).running === 0, 'all of them to end');
    await download(link());
    const { jobs, counts: c } = await api('/jobs');
    assert.deepEqual([c.done, c.error, c.cancelled], [3, 1, 298]);
    assert.deepEqual([jobs.filter((j) => j.state === 'error').length, jobs.filter((j) => j.state === 'done').length], [1, 1]);
    await api('/clear');
    assert.equal((await counts()).done, 0);
  });
  test('it never printed an error', () => assert.equal(h.output, ''));
});

describe('updates', () => {
  const NEW = '99.0.0'; const ENGINE = '2099.01.01';
  const zips = folder('ytdl-github-');
  const sum = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const file = (name, text) => { const f = path.join(zips, name); fs.writeFileSync(f, text); return f; };
  let h; let hub; let web; let good; let engineZip; let asked;

  // Stands in for GitHub: the newest releases, and the files in them. `hub` says what it answers.
  before(async () => {
    web = http.createServer(async (q, r) => {
      asked.push(q.url);
      const tool = `/CommitMaster102/yt-download/releases/download/v${hub.tool}/yt-download.zip`;
      const engine = '/yt-dlp/yt-dlp/releases/latest/download/';
      if (hub.down) return q.destroy();
      if (hub.says && q.url.startsWith('/repos/')) return r.end(hub.says);
      if (q.url === '/repos/CommitMaster102/yt-download/releases/latest') return r.end(JSON.stringify({ tag_name: 'v' + hub.tool, assets: [{ name: 'other.zip', digest: 'sha256:0' }, { name: 'yt-download.zip', digest: 'sha256:' + (hub.sum || sum(hub.zip)) }] }));
      if (q.url === '/repos/yt-dlp/yt-dlp/releases/latest') return r.end(JSON.stringify({ tag_name: hub.engine, assets: [] }));
      if (q.url === engine + 'SHA2-256SUMS') return r.end(`${'0'.repeat(63)}1  yt-dlp\n${hub.engineSum || sum(engineZip)}  ${path.basename(engineZip)}\n`);
      if (q.url.endsWith('.zip')) await sleep(200); // or a test does not see this step
      if (q.url === engine + path.basename(engineZip)) return r.end(fs.readFileSync(engineZip));
      if (q.url !== tool) return r.writeHead(404).end();
      const all = fs.readFileSync(hub.zip);
      r.writeHead(200, { 'content-length': all.length });
      if (!hub.stall) return r.end(all);
      r.write(all.subarray(0, 1000)); // and nothing more
    });
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
  });
  after(() => { web.closeAllConnections(); web.close(); });
  beforeEach(async () => {
    asked = [];
    h = await start({ github: `http://127.0.0.1:${web.address().port}/` });
    engineZip = zip(path.join(zips, h.engineFile.replace(/^yt-dlp\.exe$/, 'yt-dlp_win') + '.zip'), { [h.engineFile]: path.join(h.dir, 'engine-000000000000', h.engineFile) });
    good = release(NEW, NEW);
    hub = { tool: NEW, engine: ENGINE, zip: good };
  });
  afterEach(() => h.stop());

  /** The zip of a release, made of the helper that is tested here */
  function release(name, version, change = (text) => text) {
    const source = change((KIND === 'cs' ? '#define TEST\n' : '') + h.source.replace(/(V(?:ERSION|ersion) = ['"])[\d.]+/, `$1${version}`));
    return zip(path.join(zips, name + '.zip'), Object.fromEntries([[`helper/helper.${KIND}`, file('helper', source)], ['button/button.js', file('button', `// ==UserScript==\n// @version ${version}\nconst KEY = '__KEY__';`)],
      ['button/setup.html', file('page', 'new page')], ['button/more.txt', file('more', 'x')], ['setup/windows.ps1', file('setup', 'x')], ['../evil.txt', file('evil', 'x')]].map(([to, from]) => ['yt-download/' + to, from])));
  }
  const news = (what = 'state') => api('/update', { do: what });
  /** Runs an update to its end and gives every step that it showed */
  async function update(what = 'all') {
    const steps = [];
    let now = await news(what);
    for (const end = Date.now() + 60000; now.step; await sleep(30)) {
      if (steps.at(-1) !== now.step) steps.push(now.step);
      try { now = await news(); } catch { /* the new one starts */ }
      if (Date.now() > end) throw new Error('The update never ended: ' + now.step);
      h.renewed ||= now.version !== h.version; // on Windows it is another process now
    }
    return { ...now, steps };
  }
  const inside = () => fs.readdirSync(h.dir).filter((f) => !['log', 'home', 'cache', 'settings.txt', 'downloads.txt', 'pair.txt'].includes(f)).sort();
  const pointer = () => fs.readFileSync(path.join(h.dir, 'engine.txt'), 'utf8');
  const button = () => fs.readFileSync(path.join(h.dir, 'button.js'), 'utf8');
  const program = KIND === 'cs' ? 'helper.exe' : 'helper.py';

  test('GitHub is asked once a day, and only when a button wants to know', async () => {
    await download(link());
    assert.deepEqual(asked, []);
    const first = await news('look');
    assert.deepEqual([first.tool, first.engine, first.step], [NEW, ENGINE, '']);
    assert.equal(asked.length, 2);
    await news('look');
    await h.restart();
    assert.deepEqual([(await news('look')).tool, asked.length], [NEW, 2], 'also after a restart');
    const settings = path.join(h.dir, 'settings.txt');
    const daysAgo = (days) => fs.writeFileSync(settings, fs.readFileSync(settings, 'utf8').replace(/checked=\d+/, `checked=${Math.round(Date.now() / 1000 - days * 86400)}`));
    daysAgo(0.9);
    await news('look');
    assert.equal(asked.length, 2);
    daysAgo(1.1);
    fs.writeFileSync(path.join(h.home, 'version'), ENGINE);
    assert.deepEqual([(await news('look')).engine, asked.length], ['', 4], 'this yt-dlp is the newest one');
  });
  test('without GitHub there is no news and no error, and it does not ask again and again', async () => {
    hub.down = true;
    for (let i = 0; i < 3; i++) assert.deepEqual(await news('look'), { ok: true, version: h.version, tool: '', engine: '', step: '', problem: '', page: '' });
    assert.ok(asked.length < 4, asked.join());
  });
  test('a new version takes over without cutting off a download, and goes on with the queue', async () => {
    const key = fs.readFileSync(path.join(h.dir, 'key.txt'), 'utf8');
    const stopped = (await api('/start', { url: link({ seconds: 3 }), format: 'best' })).id;
    await until(async () => (await job(stopped)).done > 100000, 'the first download');
    await h.restart(); // now one waits for Continue, and it still has to wait after the update
    await api('/settings', { choose: '1' });
    const urls = Array.from({ length: 5 }, () => link({ seconds: 2.5 }));
    await api('/start', { format: 'best', items: JSON.stringify(urls.map((u) => [u, '', 'x'])) });
    await until(async () => (await api('/jobs')).jobs.filter((j) => j.state === 'downloading').length === 3, '3 downloads');
    const { version, steps, problem, tool, engine } = await update();
    assert.deepEqual([version, problem, tool, engine], [NEW, '', '', '']);
    const text = steps.join(' | ');
    assert.match(text, new RegExp(`^Looking for new versions \\| Downloading yt-dlp ${ENGINE} \\| Downloading YT Download ${NEW} \\| (Building|Trying) the new version \\| (Waiting for [321] downloads? to finish( \\| |$))+(Starting the new version)?$`), text);
    await until(() => urls.every((u) => fs.readdirSync(h.videos).some((f) => f.includes(`[${new URL(u).searchParams.get('id')}]`))), 'the queue');
    for (const u of urls) assert.deepEqual(h.log().filter((l) => l.what === 'went on' && l.url === u).map((l) => l.step), [1], 'each ran once and from its start to its end');
    await until(async () => (await api('/jobs')).jobs.filter((j) => j.state === 'done').length === 2, 'the last 2');
    const { jobs } = await api('/jobs');
    assert.deepEqual(jobs.map((j) => [j.id, j.state]).slice(0, 1), [[stopped, 'interrupted']]);
    assert.deepEqual(jobs.slice(1).map((j) => j.url).sort(), urls.slice(3).sort(), 'the 2 that had not started must not hold up the update');
    assert.ok(button().includes(`@version ${NEW}`) && fs.readFileSync(path.join(h.dir, 'setup.html'), 'utf8') === 'new page');
    assert.equal(fs.readFileSync(path.join(h.dir, 'key.txt'), 'utf8'), key);
    assert.equal((await api('/settings')).choose, true);
    assert.ok(!fs.existsSync(path.join(h.dir, '..', 'evil.txt')));
    await update(); // the second time there is nothing to do
    assert.notEqual(pointer(), 'engine-000000000000');
    await h.stop(); // so that Windows lets go of the old program
    await h.restart();
    assert.deepEqual(inside().filter((f) => !['button.js', 'setup.html', 'key.txt', 'engine.txt', 'more.txt', 'helper.cs', program, pointer()].includes(f)), [], 'nothing else may stay');
  });
  test('does not wait for a download without a connection, and that one still goes on by itself', async () => {
    fs.writeFileSync(path.join(h.home, 'version'), ENGINE);
    const url = link({ fail: 'offline' }).replace('127.0.0.1', '127.0.0.1:9');
    const { id } = await api('/start', { url, format: 'best' });
    await until(async () => (await job(id)).state === 'offline', 'the lost connection');
    assert.equal((await update()).version, NEW);
    await until(async () => (await job(id)).state === 'offline', 'the next try');
  });
  test('a playlist that a panel still reads is read to its end first', async () => {
    fs.writeFileSync(path.join(h.home, 'version'), ENGINE);
    const url = link({ list: 1500, pause: 0.4 });
    const got = [];
    const more = async () => { const a = await api('/probe', { url, list: 1, from: got.length }); assert.equal(a.ok, true, a.error); got.push(...a.items); return a.more; };
    await more();
    const end = update();
    while (await more()) await sleep(100);
    assert.equal(got.length, 1500);
    const { version, steps } = await end;
    assert.deepEqual([version, steps.includes('Waiting for the site to answer')], [NEW, true], steps.join(' | '));
  });
  test('nothing is downloaded when both are up to date, and an older release never replaces a newer one', async () => {
    fs.writeFileSync(path.join(h.home, 'version'), ENGINE);
    const before = fs.readFileSync(path.join(h.dir, program));
    for (const tool of [h.version, '1.0.0', '3.4.99']) {
      hub = { tool, engine: ENGINE, zip: good };
      const now = await update();
      assert.deepEqual([now.version, now.tool, now.problem], [h.version, '', ''], tool);
    }
    assert.ok(!asked.some((u) => /releases\/(latest\/)?download\//.test(u)), asked.join());
    assert.deepEqual(fs.readFileSync(path.join(h.dir, program)), before);
  });
  for (const [name, change, problem] of [
    ['a wrong checksum', () => ({ sum: 'f'.repeat(64) }), /new version did not match its checksum/],
    ['no checksum', () => ({ sum: ' ' }), /did not match its checksum/],
    ['an older version behind a newer number', () => ({ zip: release('old', '3.0.0') }), /does not work here/],
    ['a helper that cannot start', () => ({ zip: release('broken', NEW, (text) => text + '\n}}} (') }), /does not work here/],
    ['a file that is not a zip', () => ({ zip: file('no.zip', 'x') }), /./],
    ['a yt-dlp with a wrong checksum', () => ({ engineSum: 'f'.repeat(64), tool: '1.0.0' }), /yt-dlp.* did not match its checksum/],
    ['no internet', () => ({ down: true }), /^GitHub could not be reached, so the update did not finish/],
    ['half an answer', () => ({ says: JSON.stringify({ tag_name: 'v' + NEW, body: 'x'.repeat(5000), assets: [] }).slice(0, 4000) }), /^GitHub did not say which version is the newest$/],
    ['the login page of a hotel', () => ({ says: '<html>Welcome' }), /^GitHub did not say which version is the newest$/],
    ['an answer without files', () => ({ says: '{"tag_name":"v99.0.0"}' }), /^GitHub did not say which version is the newest$/],
  ]) {
    test(`${name} changes nothing, says why, and the next try works`, async () => {
      const before = [inside(), button(), fs.readFileSync(path.join(h.dir, program))];
      Object.assign(hub, change());
      if (!hub.engineSum) fs.writeFileSync(path.join(h.home, 'version'), ENGINE);
      const now = await update();
      assert.match(now.problem, problem);
      assert.equal(now.version, h.version);
      assert.deepEqual([inside(), button(), fs.readFileSync(path.join(h.dir, program))], before);
      assert.equal((await download(link())).state, 'done', 'it has to work as before');
      hub = { tool: NEW, engine: ENGINE, zip: good };
      assert.deepEqual([(await update()).version, (await news()).problem], [NEW, '']);
    });
  }
  test('a stop halfway leaves the old version working, and the next try works', async () => {
    fs.writeFileSync(path.join(h.home, 'version'), ENGINE);
    hub.stall = true;
    await news('all');
    await until(async () => /^Downloading YT/.test((await news()).step) && inside().some((f) => f.startsWith('update-')), 'the download of the new version');
    await h.restart(() => {
      // The same moment as when only a part of the files was already replaced
      fs.writeFileSync(path.join(h.dir, 'button.js'), 'half');
      fs.writeFileSync(path.join(h.dir, 'download-012345678901' + (KIND === 'cs' ? '.zip' : '')), 'x');
    });
    const now = await news();
    assert.deepEqual([now.version, now.step, now.problem], [h.version, '', '']);
    assert.deepEqual(inside().filter((f) => /^(update|download)-/.test(f)), [], 'the half files stay');
    assert.equal((await download(link())).state, 'done');
    hub.stall = false;
    assert.equal((await update()).version, NEW);
    assert.ok(button().includes(`@version ${NEW}`));
  });
  test('a stop at any moment while it replaces its files can be repaired with Update', async () => {
    fs.writeFileSync(path.join(h.home, 'version'), ENGINE);
    const old = Object.fromEntries(['button.js', 'setup.html', program].map((f) => [f, fs.readFileSync(path.join(h.dir, f))]));
    const seen = [];
    for (let i = 0; i < (+process.env.STOPS || 4); i++) {
      await news('all');
      // The new files wait in their own folder. Now they are moved, the program last.
      const ready = () => fs.readdirSync(h.dir).some((f) => f.startsWith('update-') && fs.existsSync(path.join(h.dir, f, KIND === 'cs' ? 'new.exe' : 'setup.html')));
      while (!ready()) await sleep(1);
      await sleep(Math.random() * (KIND === 'cs' ? 400 : 60)); // about as long as it takes to try and to move them
      h.renewed = true; // it can be the new process already
      await h.restart();
      const now = await news();
      seen.push(`${now.version === h.version ? 'old' : 'new'} helper with ${button().includes(NEW) ? 'new' : 'old'} button`);
      assert.deepEqual([now.step, now.problem], ['', '']);
      assert.equal((await download(link())).state, 'done');
      assert.equal((await update()).version, NEW, seen.at(-1));
      assert.ok(button().includes(`@version ${NEW}`));
      await h.restart(() => { for (const [f, text] of Object.entries(old)) fs.writeFileSync(path.join(h.dir, f), text); });
      assert.equal((await news()).version, h.version);
    }
    if (process.env.STOPS) console.log(seen.join('\n'));
  });
  test('waits for an antivirus that still has a file open', { skip: !WINDOWS }, async () => {
    fs.writeFileSync(path.join(h.home, 'version'), ENGINE);
    const lock = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${path.join(h.dir, 'button.js')}', 'Open', 'Read', 'None'); 'open'; Start-Sleep 3; $f.Close()`]);
    await new Promise((r) => lock.stdout.once('data', r));
    const began = Date.now();
    const { version, problem } = await update();
    assert.deepEqual([version, problem], [NEW, '']);
    assert.ok(Date.now() - began > 2000, 'the file was not locked');
  });
  test('only yt-dlp, and many clicks at once make one update', async () => {
    assert.equal((await news('look')).engine, ENGINE);
    await many(20, () => news('yt-dlp'));
    const { version, problem, engine } = await update('state');
    assert.deepEqual([version, problem, engine], [h.version, '', ''], 'the new one is no news anymore');
    assert.notEqual(pointer(), 'engine-000000000000');
    assert.equal(asked.filter((u) => u.endsWith('.zip')).length, 1);
  });
  test('a yt-dlp that is gone or damaged comes back with Update', async () => {
    const damages = [() => fs.rmSync(path.join(h.dir, pointer().trim(), h.engineFile)), () => fs.writeFileSync(path.join(h.dir, 'engine.txt'), ''), () => fs.writeFileSync(path.join(h.dir, 'engine.txt'), '\0\0\0\0'), () => fs.rmSync(path.join(h.dir, 'engine.txt'))];
    for (const damage of damages) {
      damage();
      assert.equal((await download(link())).state, 'error');
      const now = await update('yt-dlp');
      assert.equal(now.problem, '', String(damage));
      const j = await download(link());
      assert.equal(j.state, 'done', j.error);
    }
  });
  test('an older button still gets its new yt-dlp', async () => {
    assert.equal((await api('/update')).ok, true);
    assert.notEqual(pointer(), 'engine-000000000000');
    hub.engineSum = 'f'.repeat(64);
    assert.match((await api('/update')).error, /did not match its checksum/);
  });
  test('gives the page that replaces the button', async () => {
    const { page } = await news('page');
    assert.match(page, new RegExp(`^http://127\\.0\\.0\\.1:${PORT}/setup/[0-9a-f]{32}/#update$`));
    const address = page.replace('#update', '');
    assert.match(await (await fetch(address + 'YT-Download-Button.user.js')).text(), /const KEY = 'test-key'/);
    const seen = async () => (await (await fetch(address + 'status')).json()).button;
    assert.equal(await seen(), 'no', 'another browser can have the new one already');
    await api('/ping', { version: h.version });
    assert.equal(await seen(), 'yes');
    assert.equal((await news()).page, '', 'the address is only for the one who asked for the page');
  });
  test('it never printed an error', () => assert.equal(h.output, ''));
});

test('the helper does not close during an update', async () => {
  const web = http.createServer(() => {}); // takes the question and never answers
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  const h = await start({ idle: 1, github: `http://127.0.0.1:${web.address().port}/` });
  try {
    await api('/update', { do: 'all' });
    await sleep(3000);
    assert.equal(h.process.exitCode, null);
  } finally { await h.stop(); web.closeAllConnections(); web.close(); }
});

describe('login', () => {
  const SECRET = 'session-of-the-user';
  const COOKIES = `# Netscape HTTP Cookie File\n.127.0.0.1\tTRUE\t/\tFALSE\t0\tsid\t${SECRET}\n`;
  let h; let mine; const answers = [];
  const ask = async (where, body) => { const a = await api(where, body); answers.push(JSON.stringify(a)); return a; };
  const runs = (url) => h.log().filter((l) => l.url === url && ['lookup', 'download'].includes(l.what)).map((l) => [l.what, l.login]).sort((a, b) => b[0].localeCompare(a[0]) || a[1].length - b[1].length);
  const get = async (query, asked = {}) => { const url = link({ id: 'l' + n, ...query }); const { id } = await ask('/start', { url, format: 'best', ...asked }); return { url, id, j: await wait(id) }; };
  const pick = async (file) => {
    fs.writeFileSync(path.join(h.home, 'pick'), file);
    let now = await ask('/settings', { pick: 'cookies' });
    while (now.picking) { await sleep(20); now = await ask('/settings'); }
    return now;
  };
  const copies = () => fs.readdirSync(path.join(h.dir, 'cache'), { recursive: true }).filter((f) => /login/.test(f));
  before(async () => {
    h = await start();
    mine = path.join(h.home, 'my cookies 100% ñ.txt');
    fs.writeFileSync(mine, COOKIES);
  });
  after(() => h.stop());

  test('is off at the start, and a video that needs one says what you can do', async () => {
    const now = await ask('/settings');
    assert.deepEqual([now.login, now.from, now.cookies], [false, '', { path: '', gone: false }]);
    const { j, url } = await get({ fail: 'login' });
    assert.equal(j.state, 'error');
    assert.match(j.error, /Private video\. Sign in if you've been granted access to this video\. You can allow your login for such videos in the settings$/);
    assert.deepEqual(runs(url), [['lookup', '']], 'the site must not be asked again');
    // yt-dlp gives no advice for a video that is only for members, and the word can also be in a link
    const said = async (says) => (await get({ fail: 'lookup', says })).j.error;
    assert.equal(await said('Join this channel to get access to members-only content.'), '[test] Join this channel to get access to members-only content. You can allow your login for such videos in the settings');
    for (const says of ['HTTP Error 403: Forbidden', 'Unsupported URL: https://members.test/private']) assert.equal(await said(says), '[test] ' + says);
    const lost = "Unable to download webpage: Failed to resolve 'login.test'";
    assert.equal((await ask('/probe', { url: link({ fail: 'lookup', says: lost }) })).error, '[test] ' + lost);
  });
  test('the advice of yt-dlp for its own command line is not shown', async () => {
    const { j } = await get({ fail: 'download', says: 'Requested format is not available. Use --list-formats for a list of available formats' });
    assert.equal(j.error, '[test] Requested format is not available');
  });
  test('needs a choice, and only a real cookies.txt is taken', async () => {
    assert.equal((await ask('/settings', { login: '1' })).login, true);
    const { j, url } = await get({ fail: 'login' });
    assert.match(j.error, /Private video\. .* To try it with your login, choose where that comes from in the settings$/);
    assert.equal(runs(url).length, 1);
    const other = path.join(h.home, 'other.txt');
    for (const text of ['', '[{"name":"sid"}]', 'x\n' + COOKIES]) {
      fs.writeFileSync(other, text);
      assert.match((await pick(other)).problem, /not a cookies\.txt file/, text);
    }
    assert.match((await pick(path.join(h.home, 'nowhere.txt'))).problem, /./);
    fs.writeFileSync(other, '\ufeff' + COOKIES); // Windows programs like to write such a mark at the start, and yt-dlp does not mind
    assert.equal((await pick(other)).problem, '');
    fs.writeFileSync(path.join(h.dir, 'settings.txt'), 'login=1\n');
    assert.deepEqual((await pick('')).cookies, { path: '', gone: false }, 'closing the window changes nothing');
    assert.match((await ask('/settings', { from: 'netscape --exec x' })).error, /cannot be read/);
    const now = await pick(mine);
    assert.deepEqual([now.from, now.cookies, now.problem], ['file', { path: mine, gone: false }, '']);
    assert.match(fs.readFileSync(path.join(h.home, 'picked'), 'utf8'), /^Choose your cookies\.txt\|/);
  });
  test('is used only for a video that fails without it', async () => {
    const plain = await get({});
    assert.equal(plain.j.state, 'done');
    assert.deepEqual(runs(plain.url), [['lookup', ''], ['download', '']]);
    for (const fail of ['lookup', 'download']) {
      const broken = await get({ fail });
      assert.equal(broken.j.state, 'error');
      assert.ok(runs(broken.url).every((r) => r[1] === ''), 'another problem is no reason to use it');
    }
    const closed = await get({ fail: 'login' });
    assert.equal(closed.j.state, 'done', closed.j.error);
    assert.deepEqual(runs(closed.url), [['lookup', ''], ['lookup', COOKIES], ['download', COOKIES]]);
  });
  test('your file never changes, and no copy of it stays', async () => {
    await many(6, () => get({ fail: 'login', seconds: 0.4 }));
    const { id } = await ask('/start', { url: link({ fail: 'login', seconds: 5 }), format: 'best' });
    await until(async () => (await job(id)).state === 'downloading', 'a download with the login');
    assert.equal(copies().length, 1);
    await ask('/cancel', { id });
    await until(() => copies().length === 0, 'the copy to be deleted');
    const pointer = path.join(h.dir, 'engine.txt'); const engine = fs.readFileSync(pointer);
    const url = link({ fail: 'login' });
    await ask('/probe', { url });
    fs.writeFileSync(pointer, 'engine-ffffffffffff');
    assert.match((await wait((await ask('/start', { url, format: 'best' })).id)).error, /could not start/);
    fs.writeFileSync(pointer, engine);
    assert.deepEqual(copies(), [], 'also when yt-dlp could not start');
    fs.chmodSync(mine, 0o444); // some people do this, because yt-dlp alone changes the file
    try {
      const { j } = await get({ fail: 'login' });
      assert.deepEqual([j.state, copies()], ['done', []], j.error);
    } finally { fs.chmodSync(mine, 0o644); for (const f of copies()) fs.chmodSync(path.join(h.dir, 'cache', f), 0o644); }
    assert.equal(fs.readFileSync(mine, 'utf8'), COOKIES);
    assert.ok(h.log().filter((l) => l.what === 'lookup').every((l) => path.relative(l.tmp, path.join(h.dir, 'cache')) === ''), 'yt-dlp copies the login of a browser to its folder for temporary files');
  });
  test('a video that does not work with it either says so', async () => {
    const { j, url } = await get({ fail: 'login', id: 'closed' });
    assert.match(j.error, /^With your login: .*Private video\. Sign in if you've been granted access to this video$/);
    assert.equal(runs(url).length, 2);
  });
  test('works for the lookup of the panel, and after a restart', async () => {
    const url = link({ fail: 'login', seconds: 2 });
    assert.equal((await ask('/probe', { url })).items.length, 1);
    const { id } = await ask('/start', { url, format: 'best' });
    await until(async () => (await job(id)).done > 100000, 'half of it');
    await h.restart();
    assert.deepEqual(copies(), []);
    await ask('/continue', { id });
    assert.equal((await wait(id)).state, 'done');
  });
  test('a file that is gone is told', async () => {
    fs.renameSync(mine, mine + '.old');
    assert.equal((await ask('/settings')).cookies.gone, true);
    assert.match((await get({ fail: 'login' })).j.error, /^With your login: The file .* is gone/);
    fs.renameSync(mine + '.old', mine);
  });
  test('comes from a browser that yt-dlp can read here', async () => {
    assert.match((await ask('/settings', { from: 'firefox' })).error, /cannot be read/, 'there is none yet');
    const fox = path.join(h.home, KIND === 'cs' ? 'Roaming/Mozilla/Firefox/Profiles' : process.platform === 'darwin' ? 'Library/Application Support/Firefox/Profiles' : '.mozilla/firefox');
    fs.mkdirSync(fox, { recursive: true });
    fs.mkdirSync(h.browsers.Brave, { recursive: true });
    const now = await ask('/settings', { from: 'firefox' });
    // Windows locks the login of the others with a key that only they can use
    assert.deepEqual([now.from, now.browsers], ['firefox', KIND === 'cs' ? ['Firefox'] : ['Firefox', 'Brave']]);
    const { j, url } = await get({ fail: 'login' });
    assert.equal(j.state, 'done', j.error);
    assert.deepEqual(runs(url), [['lookup', ''], ['lookup', 'firefox'], ['download', 'firefox']]);
  });
  test('off means off, and it remembers what you chose', async () => {
    const known = link({ fail: 'login' });
    assert.equal((await ask('/probe', { url: known })).ok, true);
    const off = await ask('/settings', { login: '0' });
    assert.deepEqual([off.login, off.from, off.cookies.path], [false, 'firefox', mine]);
    const { j, url } = await get({ fail: 'login' });
    assert.deepEqual([j.state, runs(url).length], ['error', 1]);
    assert.equal((await wait((await ask('/start', { url: known, format: 'best' })).id)).state, 'error', 'also for a video that it already looked up');
    assert.deepEqual(runs(known), [['lookup', ''], ['lookup', ''], ['lookup', 'firefox']]);
  });
  test('is in no answer and no file of the helper', async () => {
    await ask('/jobs');
    assert.ok(answers.length > 20 && answers.every((a) => !a.includes(SECRET)));
    for (const f of ['downloads.txt', 'settings.txt']) assert.ok(!fs.readFileSync(path.join(h.dir, f), 'utf8').includes(SECRET), f);
    assert.equal(h.output, '');
  });
});

test('the setup page needs its secret address', async () => {
  const h = await start({ args: KIND === 'cs' ? ['--setup', '--print'] : [] });
  try {
    let secret = '0123456789abcdef0123456789abcdef';
    if (KIND === 'py') fs.writeFileSync(path.join(h.dir, 'pair.txt'), secret);
    else { await until(() => h.output.includes('/setup/'), 'the address'); [, secret] = h.output.match(/\/setup\/(\w+)\//); }
    assert.equal((await fetch(`${BASE}/setup/${'0'.repeat(32)}/YT-Download-Button.user.js`)).status, 403);
    assert.equal((await fetch(`${BASE}/setup/`)).status, 403);
    const script = await (await fetch(`${BASE}/setup/${secret}/YT-Download-Button.user.js`)).text();
    assert.ok(script.startsWith('// ==UserScript==') && script.includes("const KEY = 'test-key'") && !/__(KEY|MODE)__/.test(script));
    assert.match(await (await fetch(`${BASE}/setup/${secret}/`)).text(), /YT Download setup/);
    if (KIND === 'py') {
      fs.utimesSync(path.join(h.dir, 'pair.txt'), new Date(), new Date(Date.now() - 16 * 60000));
      assert.equal((await fetch(`${BASE}/setup/${secret}/`)).status, 403, 'the address must stop working after 15 minutes');
    }
  } finally { await h.stop(); }
});

describe('finding the script manager', () => {
  const ORANGE = 'ekmeppjgajofkpiofbebgcbohbmfldaf'; const TAMPER = 'dhdgffkkebhmkfjojejmpbldmpobfkfo';
  const secret = '0123456789abcdef0123456789abcdef';
  let h; let status;
  const ask = (args) => new Promise((done) => { let text = ''; const p = h.launch(args); p.stdout.setEncoding('utf8').on('data', (d) => { text += d; }); p.on('close', () => done(text.trim())); });
  before(async () => {
    h = await start({ args: KIND === 'cs' ? ['--setup', '--print'] : [] });
    let address = secret;
    if (KIND === 'py') fs.writeFileSync(path.join(h.dir, 'pair.txt'), secret);
    else { await until(() => h.output.includes('/setup/'), 'the address'); [, address] = h.output.match(/\/setup\/(\w+)\//); }
    status = async () => (await fetch(`${BASE}/setup/${address}/status`)).json();
  });
  after(() => h.stop());
  const add = (browser, profile, id, version = '1.0_0') => fs.mkdirSync(path.join(h.browsers[browser], profile, 'Extensions', id, version), { recursive: true });

  test('without a browser it says that it cannot know', async () => {
    const { browsers, managers } = await status();
    assert.deepEqual([browsers, managers], [[], []]);
    assert.match(await ask(['--managers']), /could not be checked/);
  });
  test('browsers without one', async () => {
    add('Brave', 'Default', 'aaaabbbbccccddddaaaabbbbccccdddd');
    add('Brave', 'Default', ORANGE, ''); // an empty folder can stay behind after removing it
    add('Edge', 'Default', 'aaaabbbbccccddddaaaabbbbccccdddd');
    const { browsers, managers } = await status();
    assert.deepEqual([browsers, managers], [['Brave', 'Edge'], []]);
    assert.match(await ask(['--managers']), /No script manager in Brave, Edge yet/);
  });
  test('names every browser and profile that has one, while the page is open', async () => {
    add('Brave', 'Profile 2', ORANGE);
    add('Brave', 'Default', TAMPER);
    add('Edge', 'Default', 'iikmkjmpaadaobahmlepeloendndfphd'); // the one from Edge's own store
    const { managers } = await status();
    assert.deepEqual(managers.map((m) => Object.values(m).join()), ['Brave,Tampermonkey,Default', 'Brave,OrangeMonkey,Profile 2', 'Edge,Tampermonkey,Default']);
    assert.equal(await ask(['--managers']), 'Found Tampermonkey in Brave (Default), OrangeMonkey in Brave (Profile 2), Tampermonkey in Edge (Default)');
  });
  test('knows the other browsers, also an old Opera without profile folders', async () => {
    for (const b of ['Chrome', 'Vivaldi', 'Opera GX', 'Chromium']) add(b, 'Default', ORANGE);
    add('Opera', '', ORANGE);
    const { browsers, managers } = await status();
    assert.deepEqual(browsers, ['Brave', 'Chrome', 'Edge', 'Vivaldi', 'Opera', 'Opera GX', 'Chromium']);
    for (const b of ['Chrome', 'Vivaldi', 'Opera', 'Opera GX', 'Chromium']) assert.deepEqual(managers.filter((m) => m.browser === b).map((m) => m.name + m.profile), ['OrangeMonkeyDefault'], b);
  });
  test('knows an old button from the new one', async () => {
    const { version } = await api('/ping'); // the test itself sends no version, like an old button
    assert.equal((await status()).button, 'old');
    await api('/ping', { version });
    assert.equal((await status()).button, 'yes');
    await api('/ping', { version: '1.0.0' });
    assert.equal((await status()).button, 'yes', 'an old tab must not undo it');
  });
});

describe('attacks', () => {
  let h;
  const list = () => path.join(h.dir, 'downloads.txt');
  const settings = () => path.join(h.dir, 'settings.txt');
  afterEach(() => h.stop());

  test('a title cannot give the helper orders, and one download never ends the others', async () => {
    h = await start();
    const other = (await api('/start', { url: link({ seconds: 3 }), format: 'best' })).id;
    await until(async () => (await job(other)).state === 'downloading', 'another download');
    const secret = path.join(h.home, 'secret.txt');
    fs.writeFileSync(secret, 'secret');
    fs.writeFileSync(path.join(h.videos, 'mine.mp4'), 'mine');
    for (const evil of ['N|1|a<b', 'N|1|mine.mp4', 'P|downloading|NaN|NaN|NaN', `F|${secret}`, 'H|[{]', 'T|1']) {
      const title = `A${evil === 'T|1' ? '\r' : '\n'}${evil}`;
      for (const asked of [{}, { style: 'h264' }, { format: 'mp3' }, { from: '1', to: '3', chapters: '1' }]) {
        const { id } = await api('/start', { url: link({ title }), format: 'best', ...asked });
        const j = await wait(id);
        assert.deepEqual([j.state, j.had, j.title], ['done', false, title.replace(/[\r\n]/, ' ')], `${evil} ${JSON.stringify(asked)}: ${j.error}`);
        assert.ok(Number.isFinite(j.done) && j.done === j.total, evil);
      }
    }
    assert.equal((await wait(other)).state, 'done');
    assert.deepEqual([fs.readFileSync(secret, 'utf8'), fs.readFileSync(path.join(h.videos, 'mine.mp4'), 'utf8'), h.output], ['secret', 'mine', '']);
  });
  test('a line that cannot be read ends only its own download', async () => {
    h = await start();
    const other = (await api('/start', { url: link({ seconds: 2 }), format: 'best' })).id;
    for (const line of ['N|{', 'N|[]']) {
      const j = await download(link({ line }));
      assert.equal(j.state, 'error', line);
      assert.notEqual(j.error, '');
    }
    assert.equal((await wait(other)).state, 'done');
    await gone(h);
    assert.equal(h.output, '');
  });
  test('a site can name its formats as it likes', async () => {
    h = await start();
    for (const name of ['a|b', 'a|b<c>|', '|']) {
      const url = link();
      fs.writeFileSync(path.join(h.dir, 'log', 'format-' + new URL(url).searchParams.get('id')), name);
      const j = await download(url);
      assert.equal(j.state, 'done', `${name}: ${j.error}`);
      assert.equal((await download(url)).had, true, 'the file is recognized');
    }
  });
  test('a title that is far too long still becomes a file', async () => {
    h = await start();
    for (const asked of [{ pieces: 'known' }, { id: 'y'.repeat(40) }]) {
      const j = await download(link({ title: 'x'.repeat(5000), ...asked }));
      assert.deepEqual([j.state, j.title.length], ['done', 300], j.error);
    }
    // Windows allows 259 letters for a file with its folder, and it must not say so after an hour of downloading
    const deep = path.join(h.home, 'd'.repeat(200 - h.home.length));
    fs.mkdirSync(deep);
    fs.writeFileSync(path.join(h.dir, 'settings.txt'), `choose=1\nvideos=${deep}\n`);
    const url = link();
    const j = await download(url);
    assert.equal(j.state, WINDOWS ? 'error' : 'done');
    if (WINDOWS) assert.match(j.error, /^The folder .* is so deep .* in the settings$/);
    assert.deepEqual(h.log().filter((l) => l.what === 'download' && l.url === url).length, WINDOWS ? 0 : 1);
  });
  test('a piece that an antivirus has open does not end the helper', { skip: !WINDOWS }, async () => {
    h = await start();
    const { id } = await api('/start', { url: link({ seconds: 3, pieces: 'known' }), format: 'best' });
    let piece;
    await until(async () => { const [t] = leftovers(h); piece = t && fs.readdirSync(path.join(h.videos, t)).find((f) => /part-Frag2$/.test(f)); piece &&= path.join(h.videos, t, piece); return piece; }, 'a piece');
    const lock = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${piece}', 'Open', 'Read', 'Read'); 'open'; Start-Sleep 5; $f.Close()`]);
    await new Promise((r) => lock.stdout.once('data', r));
    assert.equal((await wait(id)).state, 'done');
    assert.equal(h.process.exitCode, null);
  });
  test('damaged settings do not stop anything, and can be set again', async () => {
    h = await start({ idle: 60 });
    for (const damage of [Buffer.from([0xff, 0xfe, 0x3d, 0xc3, 0x28, 0x0a]), Buffer.alloc(80), Buffer.from('=\n==\nchoose\nmusic=\ncookies="a|b"\nfrom=file\nchecked=NaN\n\r\r\n'), Buffer.from('choose=\u00ff', 'latin1')]) {
      fs.writeFileSync(settings(), damage);
      await h.restart();
      await sleep(700); // it also looks for old leftovers
      assert.equal((await download(link())).state, 'done', damage.toString('latin1'));
      assert.equal((await api('/settings', { choose: '1' })).choose, true);
      assert.equal((await api('/settings', { choose: '0' })).choose, false);
      fs.writeFileSync(path.join(h.home, 'pick'), '');
      assert.equal((await api('/settings', { pick: 'cookies' })).ok, true);
      await until(async () => !(await api('/settings')).picking, 'the window');
      assert.equal((await api('/settings')).problem, '');
    }
    assert.equal(h.output, '');
  });
  test('a damaged list costs only its damaged lines', async () => {
    h = await start();
    const { id } = await api('/start', { url: link({ seconds: 3 }), format: 'best' });
    await until(async () => (await job(id)).done > 100000, 'half of it');
    await h.stop();
    const good = fs.readFileSync(list(), 'utf8').trim().split('\n').at(-1);
    const bad = [];
    for (const [from, to] of [['"from":""', '"from":"abc"'], ['"from":""', '"from":{}'], ['"stopped":0', '"stopped":"x"'], ['"stopped":0', '"stopped":{}'], ['"stopped":0', '"stopped":NaN'], ['"stopped":0', '"stopped":1e999'], ['"temp":', '"temp":5,"x":'],
      ['"temp":', '"temp":[],"x":'], ['"url":', '"url":7,"x":'], ['"url":', '"url":null,"x":'], [`{"id":${id}`, '{"id":1e999'], [`{"id":${id}`, '{"id":99999999999999'], [`{"id":${id}`, '{"id":[1]'], [`{"id":${id}`, '[{"id":1}]{"id":4'], ['"format":"best"', '"format":[]']]) {
      assert.ok(good.includes(from), from);
      bad.push(good.replace(`"id":${id}`, `"id":${100 + bad.length}`).replace(from.replace(`"id":${id}`, `"id":${100 + bad.length}`), to));
    }
    for (let i = 1; i < good.length; i += 7) bad.push(good.slice(0, i), good.slice(i), good.slice(0, i) + '\0\0' + good.slice(i));
    fs.writeFileSync(list(), Buffer.concat([Buffer.from([...bad, good].join('\n') + '\n'), Buffer.from([0xff, 0xfe, 0x0a]), Buffer.alloc(200)]));
    await h.restart();
    const { jobs } = await api('/jobs');
    assert.ok(jobs.some((j) => j.id === id && j.state === 'interrupted'), 'the good one is gone');
    assert.ok(jobs.every((j) => j.url.startsWith('http://127.0.0.1/')), 'a download without a link came back');
    await api('/cancel', { id: 'all' });
    await gone(h);
    assert.equal(h.output, '');
    assert.equal((await download(link())).state, 'done');
    await h.restart();
    assert.deepEqual((await api('/jobs')).jobs, []);
  });
  test('a full disk at the start does not cost you the list', async () => {
    h = await start();
    const { id } = await api('/start', { url: link({ seconds: 3, title: 'x'.repeat(290) }), format: 'best' });
    await until(async () => (await job(id)).done > 100000, 'half of it');
    const waiting = [];
    for (let i = 0; i < 9; i++) waiting.push((await api('/start', { url: link({ seconds: 3 }), format: 'best', title: 'y'.repeat(200) })).id);
    // Nothing new can be written next to the list. Linux can also be told to break off in the middle of a file, like a full disk.
    await h.stop();
    if (KIND === 'cs') fs.mkdirSync(list() + '.new'); else h.launcher = ['sh', '-c', 'ulimit -f 1; exec "$@"', 'sh'];
    await h.restart();
    const all = [id, ...waiting].sort((a, b) => a - b);
    assert.deepEqual((await api('/jobs')).jobs.map((j) => j.id).sort((a, b) => a - b), all);
    await h.stop();
    if (KIND === 'cs') fs.rmdirSync(list() + '.new'); else h.launcher = [];
    await h.restart();
    assert.deepEqual((await api('/jobs')).jobs.map((j) => j.id).sort((a, b) => a - b), all, 'the next start still has to know all of them');
    await api('/cancel', { id: 'all' });
  });
  test('half a line, from a disk that was full, does not damage the next one', async () => {
    h = await start();
    const ids = [];
    for (let i = 0; i < 2; i++) ids.push((await api('/start', { url: link({ seconds: 5 }), format: 'best' })).id);
    await until(async () => (await job(ids[1])).done > 100000, 'both to run');
    fs.appendFileSync(list(), '\n{"id":1,"url":"htt');
    await api('/cancel', { id: ids[0] });
    await h.restart();
    assert.deepEqual((await api('/jobs')).jobs.map((j) => j.id), [ids[1]], 'the cancelled one came back');
    await api('/cancel', { id: 'all' });
  });
  test('settings that another program keeps open do not end the helper', { skip: !WINDOWS }, async () => {
    h = await start({ idle: 60 });
    await api('/settings', { choose: '1' });
    await h.restart(async () => {
      const lock = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${settings()}', 'Open', 'Read', 'None'); 'open'; Start-Sleep 8; $f.Close()`]);
      await new Promise((r) => lock.stdout.once('data', r));
    });
    await sleep(7000); // it looks for old leftovers now, and needs the settings for that
    assert.equal(h.process.exitCode, null, h.output);
    assert.equal((await download(link())).state, 'done');
    const moment = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${settings()}', 'Open', 'Read', 'None'); 'open'; Start-Sleep 1; $f.Close()`]);
    await new Promise((r) => moment.stdout.once('data', r));
    assert.equal((await api('/settings')).choose, true, 'a moment is waited for');
  });
  test('something else under the name of a video is told as that', async () => {
    h = await start();
    for (const [asked, error] of [[{ style: 'h264' }, 'The file that arrived cannot be read. Maybe the disk is full, or the site sent something else'], [{ from: '1', to: '3' }, 'The part that arrived cannot be read. Maybe the disk is full, or this site only gives whole videos']]) {
      const j = await wait((await api('/start', { url: link({ fail: 'other file' }), format: 'best', ...asked })).id);
      assert.deepEqual([j.state, j.error], ['error', error]);
    }
    assert.match((await download(link({ video: '' }), 'best', 'h264')).error, /no picture to convert/);
    await gone(h);
    assert.deepEqual([fs.readdirSync(h.videos), h.output], [[], '']);
  });
  test('an empty key opens the door to nobody', async () => {
    h = await start();
    for (const key of ['', '\n', '\0\0\0\0']) {
      await h.restart(() => fs.writeFileSync(path.join(h.dir, 'key.txt'), key), false);
      for (const headers of [{}, { 'X-Key': '' }, { 'X-Key': key.trim().replace(/\0/g, '') }]) assert.equal((await fetch(BASE + '/jobs', { method: 'POST', headers })).status, 403, JSON.stringify([key, headers]));
    }
  });
  test('subtitles made of spaces do not hold up the helper', async () => {
    h = await start();
    const { id } = await api('/start', { url: link({ subs: 'en', spaces: 300000 }), format: 'best', subs: 'en', from: '1', to: '9' });
    let slowest = 0;
    await until(async () => { const began = Date.now(); const j = await job(id); slowest = Math.max(slowest, Date.now() - began); return ended(j); }, 'the download', 15000);
    assert.equal((await job(id)).state, 'done');
    assert.ok(slowest < 1500, `it did not answer for ${slowest} ms`);
  });
});
