// The rules both helpers must follow. Runs in seconds: yt-dlp and FFmpeg are stand ins, so no internet is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { alive, api, BASE, download, ended, job, KIND, PORT, start, until, wait, WINDOWS } from './start.mjs';

// Mono on Linux, only used to try the Windows helper while developing, cannot end a whole family of programs
const KILLS_TREE = WINDOWS || KIND === 'py';
let n = 0;
const link = (options = {}) => `http://127.0.0.1/v?${new URLSearchParams({ id: `id${++n}`, ...options })}`;
const many = (count, make) => Promise.all(Array.from({ length: count }, (_, i) => make(i)));
const folders = (h) => fs.readdirSync(path.join(h.dir, 'cache'));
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
      const last = h.log().filter((l) => l.what === 'download').pop();
      assert.equal(last.cached, true, 'the site was asked twice');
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
      const ids = await many(7, async () => (await api('/start', { url: link({ seconds: 0.4 }), format: 'best' })).id);
      let most = 0;
      for (let jobs; (jobs = (await api('/jobs')).jobs.filter((j) => ids.includes(j.id))).some((j) => !ended(j)); await sleep(20)) most = Math.max(most, jobs.filter((j) => !ended(j) && j.state !== 'waiting').length);
      assert.equal(most, 3);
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
        const { args } = h.log().filter((l) => l.what === 'download').pop();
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
  });

  describe('converting', () => {
    test('copies the picture when the site has the codec', async () => {
      const j = await download(link({ id: 'c1', video: 'avc1', audio: 'aac' }), 'best', 'h264');
      assert.deepEqual([j.state, j.how], ['done', 'copy']);
      const { args } = h.log().filter((l) => l.what === 'convert').pop();
      assert.equal(args[args.indexOf('-c:a') + 1], 'copy');
    });
    for (const [style, encoder, end] of [['h264', 'libx264', 'H264.mp4'], ['h265', 'libx265', 'H265.mp4'], ['av1', 'libsvtav1', 'AV1.webm']]) {
      test(`converts to ${style} without a graphics card`, async () => {
        const j = await download(link({ id: 'c' + style }), 'best', style);
        assert.deepEqual([j.state, j.how], ['done', 'cpu'], j.error);
        assert.equal(h.log().filter((l) => l.what === 'convert').pop().encoder, encoder);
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
    for (const url of ['http://127.0.0.1/a', 'http://localhost/a', 'http://192.168.1.1/a', 'http://10.0.0.1/a', 'http://172.16.0.1/a', 'http://169.254.169.254/a', 'http://[::1]/a', 'http://router/a', 'http://nas.local/a', 'http://2130706433/a', 'http://0x7f000001/a']) {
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
