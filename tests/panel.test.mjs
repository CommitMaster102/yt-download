// The button and its panel, in a real Chrome. The helper is a stand in, so slow and broken answers can be tested too.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { found, launch, open, SCRIPT } from './browser.mjs';
import { until } from './start.mjs';

const [, VERSION] = SCRIPT().match(/@version\s+(\S+)/);
const WATCH = 'https://www.youtube.com/watch?v=';
const A = 'AAAAAAAAAAA'; const B = 'BBBBBBBBBBB';
// Every test has its own browser context, so they can run side by side
const TOGETHER = { concurrency: 4 };
let browser;
before(async () => { browser = await launch(); });
after(() => browser.close());

/** Opens a page, runs the test and checks that the page had no errors */
const on = (url, options, run) => async () => {
  const page = await open(browser, url, options);
  try { await run(page); assert.deepEqual(page.errors, []); } finally { await page.close(); }
};
const idIn = (url) => new URL(url).searchParams.get('v');
const youtube = (delay = {}) => async (where, q) => {
  if (where === '/jobs') return { ok: true, jobs: [] };
  if (where !== '/probe') return { ok: true, id: 1 };
  await sleep(delay[idIn(q.url)] ?? 20);
  return { ok: true, ms: 1, items: [found(idIn(q.url), 'Title ' + idIn(q.url)[0])] };
};
const probes = (page) => page.calls.filter((c) => c.where === '/probe');
// Each download that was started, also when many of them came in one request
const starts = (page) => page.calls.filter((c) => c.where === '/start').flatMap(({ params: { items, ...rest } }) => (items ? JSON.parse(items).map(([url, index, title]) => ({ ...rest, url, index, title })) : [rest]));
const shows = (page, text, limit) => until(async () => (await page.text()).includes(text), text, limit);

describe('on every page', TOGETHER, () => {
  test('does nothing on a page without a video', on('https://site.test/', { html: '<title>x</title><img src="a.png"><p>Hi</p>' }, async (page) => {
    await sleep(300);
    assert.equal(await page.root.count(), 0);
    assert.equal(page.calls.length, 0);
  }));
  test('the menu command opens the panel anywhere', on('https://site.test/', { html: '<title>x</title>', helper: youtube() }, async (page) => {
    await page.evaluate(() => window.__menu());
    assert.ok(await page.panel.isVisible());
  }));
  test('the panel says which version it is', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.click();
    await until(async () => /Download[\s|]*ver: \d+\.\d+\.\d+/.test(await page.text()), 'the version next to the title');
  }));
  test('a known embedded player shows the button', on('https://site.test/', { html: '<iframe src="https://player.vimeo.com/video/1" width=400 height=300></iframe>' }, async (page) => {
    await page.button.waitFor({ timeout: 5000 });
    assert.equal(page.calls.length, 0, 'nothing may be sent before a click');
  }));
  test('"Hide on this site" is respected', on('https://site.test/', { store: { hidden: ['site.test'] }, html: '<iframe src="https://player.vimeo.com/video/1"></iframe>' }, async (page) => {
    await sleep(400);
    assert.equal(await page.root.count(), 0);
  }));
});

describe('changing videos', TOGETHER, () => {
  test('a slow answer for the old video never replaces the new one', on(WATCH + A, { helper: youtube({ [A]: 900 }) }, async (page) => {
    await page.button.click();
    await page.other.click();
    await sleep(80);
    await page.move('/watch?v=' + B);
    await until(async () => !(await page.panel.isVisible()), 'the panel to close');
    await page.button.click();
    await page.other.click();
    await shows(page, 'Title B');
    await sleep(1000);
    const text = await page.text();
    assert.ok(text.includes('Title B') && !text.includes('Title A'), text);
  }));
  test('41 fast clicks end open and correct', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.waitFor();
    for (let i = 0; i < 41; i++) await page.button.click();
    await page.other.click();
    await shows(page, 'Title A');
  }));
  test('60 fast video changes keep one button, and it leaves on the home page', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.waitFor();
    for (let i = 0; i < 60; i++) await page.move('/watch?v=' + (i % 2 ? A : B));
    assert.equal(await page.root.count(), 1);
    await page.move('/');
    await until(async () => !(await page.root.isVisible()), 'the button to hide');
  }));
  test('an open panel sends nothing while idle', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.click();
    await sleep(400);
    const before = page.calls.length;
    await sleep(1200);
    assert.equal(page.calls.length, before);
  }));
});

describe('starting the helper', TOGETHER, () => {
  test('opening and downloading start it only once', async () => {
    let awake = false;
    const page = await open(browser, WATCH + A, {
      helper: async (where, q) => { if (!awake) throw new Error(); return youtube()(where, q); },
      onLaunch: () => setTimeout(() => { awake = true; }, 500),
    });
    try {
      await page.button.click();
      await page.go.click();
      await until(() => starts(page).length === 1, 'the download to start');
      assert.equal(page.launches, 1);
    } finally { await page.close(); }
  });
  test('explains what to do when the browser asks', on(WATCH + A, { helper: () => { throw new Error(); } }, async (page) => {
    await page.button.click();
    await page.other.click();
    await shows(page, 'Always allow');
  }));
  test('on Mac and Linux it never opens a link', on(WATCH + A, { mode: 'socket', helper: () => { throw new Error(); } }, async (page) => {
    await page.button.click();
    await page.other.click();
    await shows(page, 'Run setup.sh again');
    assert.equal(page.launches, 0);
  }));
  test('a click on the title of the only video changes nothing', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.click();
    await page.root.locator('.row').click({ force: true }); // without a check whether it can be clicked
    assert.ok(await page.go.isEnabled());
    await page.go.click();
    await until(() => starts(page).length === 1, 'the download to start');
  }));
  test('"Clear finished" shows only when something is finished', async () => {
    let state = '';
    const job = () => ({ id: 1, title: 'x', url: 'https://a.test/', index: '', format: 'best', style: 'small', state, error: '', how: '', part: 0, pace: 0, had: false, done: 5e6, total: 1e7, speed: 1e6, ms: { site: 0, start: 0, download: 1, convert: 0, total: 1 }, note: '', missing: '' });
    const page = await open(browser, WATCH + A, { helper: async (where, q) => (where === '/clear' ? ((state = ''), { ok: true }) : where === '/jobs' ? { ok: true, jobs: state ? [job()] : [] } : youtube()(where, q)) });
    const clear = page.root.getByText('Clear finished');
    try {
      for (const [now, shown] of [['', false], ['interrupted', false], ['done', true], ['error', true]]) {
        state = now;
        await page.button.click();
        await until(async () => await page.root.locator('.job').count() === (now ? 1 : 0), 'the list');
        await sleep(200);
        assert.equal(await clear.isVisible(), shown, now || 'nothing');
        // Without it, the line at the bottom has nothing to show on YouTube.
        assert.equal(await page.root.locator('.foot').isVisible(), shown);
        if (!shown) await page.button.click();
        else { await clear.click(); await until(async () => !(await clear.isVisible()), 'it to go away'); await page.button.click(); }
      }
    } finally { await page.close(); }
  });
  test('a double click downloads once', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.click();
    await page.go.dblclick();
    await sleep(300);
    assert.equal(starts(page).length, 1);
  }));
  test('a helper that dies is reported, and the button stops asking', async () => {
    let dead = false;
    const running = { id: 1, title: 'x', url: 'u', index: '', format: 'best', style: 'small', state: 'downloading', error: '', how: '', part: 0, pace: 0, had: false, done: 5e6, total: 1e7, speed: 1e6, ms: { site: 0, start: 0, download: 0, convert: 0, total: 0 } };
    const page = await open(browser, WATCH + A, { helper: async (where, q) => { if (dead) throw new Error(); return where === '/jobs' ? { ok: true, jobs: [running] } : youtube()(where, q); } });
    try {
      await page.button.click();
      await shows(page, '50% of 10 MB');
      dead = true;
      await shows(page, 'The helper stopped');
      const before = page.calls.length;
      await sleep(1000);
      assert.equal(page.calls.length, before);
    } finally { await page.close(); }
  });
});

describe('formats', TOGETHER, () => {
  const adaptiveFormats = [['video/webm; codecs="av01.0.12M.08"', 2160, 490e6], ['video/mp4; codecs="avc1.640028"', 1080, 210e6], ['audio/webm; codecs="opus"', 0, 5e6], ['audio/webm; codecs="opus"', 0, 99e6, true]]
    .map(([mimeType, height, size, isDrc]) => ({ mimeType, contentLength: String(size), ...(height && { height, width: height * 16 / 9, fps: 25 }), ...(isDrc && { isDrc }) }));
  const response = (videoId) => ({ videoDetails: { videoId, lengthSeconds: '333' }, streamingData: { adaptiveFormats } });
  const player = (page, id) => page.evaluate((r) => { document.getElementById('movie_player').getPlayerResponse = () => r; }, response(id));

  test('come from YouTube\'s own player, before any answer', on(WATCH + A, { helper: youtube({ [A]: 3000 }) }, async (page) => {
    await player(page, A);
    await page.button.click();
    const text = await page.text();
    assert.ok(text.includes('Best (4K)') && text.includes('495 MB'), text);
    assert.ok(!text.includes('Checking'), text);
  }));
  test('come from the page text when the script is kept apart', on(WATCH + A, { helper: youtube({ [A]: 3000 }) }, async (page) => {
    await page.evaluate((t) => { const s = document.createElement('script'); s.type = 'text/plain'; s.append(t); document.body.append(s); }, `var ytInitialPlayerResponse = ${JSON.stringify(response(A))};var meta = 1;`);
    await page.button.click();
    assert.match(await page.text(), /Best \(4K\)/);
  }));
  // Script managers such as OrangeMonkey keep scripts apart from the page, and the page text only knows the first video
  test('come from YouTube\'s announcement after a change of video', on(WATCH + A, { helper: youtube({ [B]: 3000 }) }, async (page) => {
    await page.button.waitFor();
    await page.move('/watch?v=' + B);
    await page.evaluate((r) => document.dispatchEvent(new CustomEvent('yt-navigate-finish', { detail: { response: { playerResponse: r } } })), response(B));
    await page.button.click();
    const text = await page.text();
    assert.ok(text.includes('Best (4K)') && text.includes('495 MB'), text);
    assert.equal(probes(page).length, 0);
  }));
  test('are not looked up until you ask, and the helper is not started', on(WATCH + A, { helper: () => { throw new Error(); } }, async (page) => {
    await page.button.hover();
    await page.button.click();
    assert.match(await page.text(), /Best \| 1080p \| 720p/);
    await sleep(1000);
    assert.equal(probes(page).length, 0);
    assert.equal(page.launches, 0);
    assert.ok(await page.go.isEnabled());
  }));
  test('only the usual ones show until you want the others', on(WATCH + A, { helper: youtube({ [A]: 700 }) }, async (page) => {
    await page.button.click();
    assert.deepEqual(await page.root.locator('.chips .chip').allInnerTexts(), ['Best', '1080p', '720p', 'Original', 'M4A', 'MP3', 'Smaller file', 'Plays everywhere']);
    await page.other.click();
    assert.ok((await page.text()).includes('FLAC'), 'the others show before the site answers');
    await shows(page, 'Loading every format');
    await shows(page, 'Best (4K)');
    assert.ok((await page.text()).includes('1080p | 101 MB'));
    await page.other.click();
    await page.other.click();
    assert.equal(probes(page).length, 1, 'one lookup is enough');
  }));
  test('a remembered choice from the others is always visible', on(WATCH + A, { helper: youtube(), store: { format: 'flac' } }, async (page) => {
    await page.button.click();
    assert.equal(await page.chip('FLAC').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.chip('WAV').count(), 0);
  }));
  test('of the previous video are never shown', on(WATCH + A, { helper: youtube({ [A]: 3000 }) }, async (page) => {
    await player(page, B);
    await page.button.click();
    assert.doesNotMatch(await page.text(), /4K/);
  }));
  test('the text says what you give up', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.click();
    await page.other.click();
    await shows(page, 'Best (4K)');
    const trade = page.root.locator('.trade');
    for (const [chips, expected] of [[['Best', 'H.264'], /no H.264 at this size.*converts the VP9/], [['1080p'], /already has H.264/], [['H.265'], /converts the H.264 version/], [['Smaller'], /AV1 \+ Opus/], [['MP3'], /loses a little quality/], [['Original'], /Opus sound, copied/]]) {
      for (const c of chips) await page.chip(c).first().click();
      assert.match(await trade.innerText(), expected, chips.join());
    }
  }));
  test('the choice is sent and remembered', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.click();
    await page.other.click();
    await shows(page, 'Best (4K)');
    await page.chip('720p').click();
    await page.chip('Plays').click();
    await page.go.click();
    await until(() => starts(page).length, 'the download');
    const { format, style, url } = starts(page)[0];
    assert.deepEqual([format, style, url], ['720', 'plays', WATCH + A]);
    assert.deepEqual(await page.evaluate(() => [window.__saved.format, window.__saved.style]), ['720', 'plays']);
  }));
});

// What the player of YouTube's page knows
const caption = (vssId, name, kind) => ({ vssId, languageCode: vssId.split('.')[1], name: { simpleText: name }, ...(kind && { kind }) });
const plays = (page, captions = [], id = A) => page.evaluate(([videoId, captionTracks]) => {
  const f = (mimeType, height, size) => ({ mimeType, height, width: height * 16 / 9, fps: 25, contentLength: String(size) });
  document.getElementById('movie_player').getPlayerResponse = () => ({ videoDetails: { videoId, lengthSeconds: '200' }, captions: { playerCaptionsTracklistRenderer: { captionTracks } },
    streamingData: { adaptiveFormats: [f('video/mp4; codecs="avc1.640028"', 1080, 200e6), { mimeType: 'audio/mp4; codecs="mp4a.40.2"', contentLength: '4000000' }] } });
}, [id, captions]);
const sent = async (page) => { const before = starts(page).length; await page.go.click(); await until(() => starts(page).length > before, 'the download'); await until(() => page.go.isEnabled(), 'the button'); return starts(page).at(-1); };
const only = (o, ...keys) => Object.fromEntries(Object.entries(o).filter(([k]) => keys.includes(k)));
const NEW = ['from', 'to', 'subs', 'beside', 'cover', 'chapters'];

describe('settings', TOGETHER, () => {
  test('open inside the panel, and Back or Escape goes to the video again', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.click();
    for (const leave of [() => page.back.click(), () => page.keyboard.press('Escape')]) {
      await page.gear.click();
      assert.match(await page.text(), /^Settings \| Cover in music files/);
      assert.ok(!(await page.go.isVisible()));
      await leave();
      assert.ok(await page.go.isVisible());
    }
    await page.gear.click();
    await page.button.click();
    await page.button.click();
    assert.ok(await page.go.isVisible(), 'the panel must open with the video, not with the settings');
  }));
  test('are saved, and only what is on goes along', on(WATCH + A, { helper: youtube() }, async (page) => {
    await plays(page);
    await page.button.click();
    assert.deepEqual(only(await sent(page), ...NEW), { chapters: '1' });
    await page.chip('MP3').click();
    assert.deepEqual(only(await sent(page), ...NEW), { cover: '1' });
    await page.gear.click();
    for (const [text, name] of [['Cover', 'cover'], ['Chapters', 'chapters']]) {
      await page.option(text).click();
      assert.equal(await page.evaluate((k) => window.__saved[k], name), false);
    }
    await page.back.click();
    assert.deepEqual(only(await sent(page), ...NEW), {});
    await page.chip('Best').click();
    assert.deepEqual(only(await sent(page), ...NEW), {});
  }));
  test('fit into a low window, with the video and the button always in sight', on(WATCH + A, { store: { subs: true }, helper: async (where, q) => (where === '/jobs' ? { ok: true, jobs: [1, 2, 3].map((id) => ({ id, title: 'Job ' + id, url: 'u', state: 'error', error: 'x '.repeat(80), ms: {} })) } : youtube()(where, q)) }, async (page) => {
    await page.setViewportSize({ width: 800, height: 520 });
    await plays(page, Array.from({ length: 30 }, (_, i) => caption(`.x${i}`, `Language ${i}`)));
    await page.button.click();
    await shows(page, 'Job 3');
    await page.slice.click();
    const box = await page.panel.boundingBox();
    for (const what of [page.root.locator('.name').first(), page.go, page.times.first()]) {
      const b = await what.boundingBox();
      assert.ok(b.height > 10 && b.y >= box.y && b.y + b.height <= box.y + box.height, JSON.stringify([b, box]));
    }
  }));
});

describe('where to save', TOGETHER, () => {
  const music = { path: 'C:\\Music', gone: false }; const videos = { path: 'C:\\Videos', gone: false };
  // `picked` is what the folder window gives after it was asked for 3 times
  const folders = (state = {}, picked = {}) => {
    let left = 0;
    return async (where, q) => {
      if (where !== '/settings') return youtube()(where, q);
      if (q.choose) state = { ...state, choose: q.choose === '1' };
      if (q.pick) left = 4;
      if (left && !--left) state = { ...state, ...picked };
      return { ok: true, choose: false, music, videos, ...state, picking: left ? 'videos' : '' };
    };
  };

  test('is off at the start, and looking at the settings does not start the helper', on(WATCH + A, { helper: () => { throw new Error(); } }, async (page) => {
    await page.button.click();
    await page.gear.click();
    assert.equal(await page.option('Choose where to save').locator('input').isChecked(), false);
    assert.equal(await page.root.locator('.where').first().isVisible(), false);
    await sleep(900);
    assert.equal(page.launches, 0);
    assert.doesNotMatch(await page.text(), /helper/);
  }));
  test('shows both folders, and the helper opens the window to choose one', on(WATCH + A, { helper: folders({}, { videos: { path: 'D:\\Clips', gone: false } }) }, async (page) => {
    await page.button.click();
    await page.gear.click();
    await page.option('Choose where to save').click();
    await shows(page, 'C:\\Music');
    await page.root.locator('.where .chip').nth(1).click();
    await shows(page, 'Choose the folder in the window that opened');
    assert.ok(await page.root.locator('.where .chip').first().isDisabled(), 'one window is enough');
    assert.equal(await page.evaluate(() => window.__saved.settings.picking), '', 'or the buttons stay off when the page is closed now');
    await shows(page, 'D:\\Clips');
    assert.doesNotMatch(await page.text(), /window that opened/);
    assert.ok(await page.root.locator('.where .chip').first().isEnabled());
    assert.deepEqual(page.calls.filter((c) => c.where === '/settings').map((c) => c.params).filter((p) => Object.keys(p).length), [{ choose: '1' }, { pick: 'videos' }]);
    assert.equal(await page.evaluate(() => window.__saved.settings.videos.path), 'D:\\Clips', 'it has to show at once the next time');
  }));
  test('a folder that is gone is told', on(WATCH + A, { store: { settings: { choose: true, music, videos } }, helper: folders({ choose: true, music: { path: 'E:\\Songs', gone: true } }) }, async (page) => {
    await page.button.click();
    await page.gear.click();
    await shows(page, 'E:\\Songs');
    assert.match(await page.text(), /E:\\Songs \| This folder is gone/);
    assert.equal((await page.text()).match(/is gone/g).length, 1);
  }));
  test('a folder that cannot be used is told', on(WATCH + A, { store: { settings: { choose: true, music, videos } }, helper: folders({ choose: true }, { problem: 'This folder cannot be used' }) }, async (page) => {
    await page.button.click();
    await page.gear.click();
    await page.root.locator('.where .chip').first().click();
    await shows(page, 'This folder cannot be used');
    assert.ok(await page.root.locator('.where .chip').first().isEnabled());
    await page.option('Choose where to save').click();
    await until(async () => !/cannot be used|Asking/.test(await page.text()), 'the old problem to go');
  }));
  test('a click counts more than an answer that comes after it', async () => {
    let slow = true;
    await on(WATCH + A, { helper: async (where, q) => {
      if (where !== '/settings') return youtube()(where, q);
      if (slow) { slow = false; await sleep(900); return { ok: true, choose: false, music, videos, picking: '', problem: '' }; }
      return { ok: true, choose: true, music, videos, picking: '', problem: '' };
    } }, async (page) => {
      await page.button.click();
      await page.gear.click();
      await until(() => !slow, 'the first question');
      const box = page.option('Choose where to save').locator('input');
      await page.option('Choose where to save').click();
      await shows(page, music.path);
      await sleep(1000);
      assert.equal(await box.isChecked(), true);
    })();
  });
  test('a problem is told, and the switch goes back', on(WATCH + A, { helper: async (where, q) => (where === '/settings' ? { ok: false, error: 'It broke' } : youtube()(where, q)) }, async (page) => {
    await page.button.click();
    await page.gear.click();
    await page.option('Choose where to save').click();
    await shows(page, 'It broke');
    assert.equal(await page.option('Choose where to save').locator('input').isChecked(), false);
  }));
  test('a failed download because of it does not offer a new yt-dlp', async () => {
    const lost = { id: 1, title: 'x', url: 'u', state: 'error', error: 'The folder E:\\Songs is gone. Connect its drive', ms: {} };
    await on(WATCH + A, { helper: async (where, q) => (where === '/jobs' ? { ok: true, jobs: [lost] } : youtube()(where, q)) }, async (page) => {
      await page.button.click();
      await shows(page, 'is gone');
      assert.doesNotMatch(await page.text(), /Update yt-dlp/);
    })();
  });
});

describe('updates', TOGETHER, () => {
  /** A helper that knows new versions. `now` is its state, and a test may change it. */
  const updates = (now) => async (where, q) => {
    if (where === '/ping') { if (now.away) throw new Error(); return { ok: true, version: now.version || VERSION }; }
    if (where !== '/update') return youtube()(where, q);
    if (now.away) { now.away--; throw new Error(); }
    if (['all', 'yt-dlp'].includes(q.do)) now.steps = [...now.plan];
    if (now.steps?.length) return { ok: true, version: VERSION, tool: now.tool, engine: now.engine, problem: '', step: now.steps.shift() };
    if (now.steps) { now.steps = null; Object.assign(now, now.after); if (now.away) throw new Error(); }
    return { ok: true, version: VERSION, tool: '', engine: '', step: '', problem: '', page: q.do === 'page' ? 'http://127.0.0.1:47813/setup/abc/#update' : '', ...now };
  };
  const asks = (page) => page.calls.filter((c) => c.where === '/update').map((c) => c.params.do);
  const tabs = (page) => page.evaluate(() => window.__tabs);
  const NEXT = '99.0.0';

  test('what is new shows in one line, also the next time before the helper is awake', async () => {
    const store = {};
    await on(WATCH + A, { store, helper: updates({ tool: NEXT, engine: '2099.01.01' }) }, async (page) => {
      await page.button.click();
      await shows(page, `New: YT Download ${NEXT} and yt-dlp 2099.01.01`);
      assert.equal(await page.news.locator('button').innerText(), 'Update');
      await page.button.click();
      await page.button.click();
      await until(() => asks(page).length === 2, 'the second question');
      assert.deepEqual(asks(page), ['look', 'look'], 'once each time that the panel opens');
      Object.assign(store, await page.evaluate(() => window.__saved));
    })();
    await on(WATCH + A, { store, helper: () => { throw new Error(); } }, async (page) => {
      await page.button.click();
      assert.match(await page.text(), /New: YT Download 99\.0\.0/);
      assert.equal(page.launches, 0, 'looking at it must not start the helper');
    })();
  });
  test('only one of them can be new, and this version is not', on(WATCH + A, { store: { fresh: { tool: VERSION, engine: '2099.01.01' } }, helper: () => { throw new Error(); } }, async (page) => {
    await page.button.click();
    assert.match(await page.news.innerText(), /^New: yt-dlp 2099\.01\.01\s*Update$/);
  }));
  test('a helper from before 3.5.0 is not asked, because it would install a new yt-dlp each time', on(WATCH + A, { helper: async (where, q) => (where === '/ping' ? { ok: true, version: '3.4.0' } : youtube()(where, q)) }, async (page) => {
    await page.button.click();
    await until(() => page.calls.some((c) => c.where === '/jobs'), 'the list of downloads');
    await sleep(300);
    assert.deepEqual(asks(page), []);
  }));
  test('nothing is asked and nothing shows when it is switched off', on(WATCH + A, { store: { fresh: { tool: NEXT, engine: '' } }, helper: updates({ tool: NEXT }) }, async (page) => {
    await page.button.click();
    await shows(page, NEXT);
    await page.gear.click();
    await page.option('Look for new versions').click();
    await page.back.click();
    assert.ok(!(await page.news.isVisible()));
    const before = asks(page).length;
    await page.button.click();
    await page.button.click();
    await page.go.click();
    await sleep(500);
    assert.equal(asks(page).length, before);
    assert.ok(!(await page.news.isVisible()));
  }));
  test('when it is switched off, a new helper is still told, without asking GitHub', on(WATCH + A, { store: { updates: false }, helper: updates({ version: NEXT }) }, async (page) => {
    await page.button.click();
    await shows(page, 'YT Download 99.0.0 is here');
    assert.deepEqual(asks(page), ['state']);
  }));
  test('a second click while it runs changes nothing', async () => {
    const now = { tool: NEXT, plan: Array(8).fill('Building the new version'), after: { tool: '' } };
    await on(WATCH + A, { helper: updates(now) }, async (page) => {
      await page.button.click();
      await page.news.locator('button').click();
      await shows(page, 'Building the new version');
      await page.gear.click();
      await page.root.locator('.prefs .where .chip', { hasText: 'Update' }).click();
      await shows(page, 'Everything is up to date');
      assert.equal(asks(page).filter((what) => what === 'all').length, 1);
    })();
  });
  test('one click shows each step, survives the start of the new helper, and opens the page that replaces the button', async () => {
    const now = { tool: NEXT, engine: '', plan: ['Downloading YT Download 99.0.0', 'Waiting for 1 download to finish', 'Starting the new version'], after: { away: 6, version: NEXT, tool: '' } };
    const waiting = { id: 1, title: 'In the queue', url: 'u', state: 'waiting', error: '', ms: {} };
    const helper = updates(now);
    await on(WATCH + A, { helper: async (where, q) => { if (where !== '/jobs') return helper(where, q); if (now.away) throw new Error(); return { ok: true, jobs: [waiting] }; } }, async (page) => {
      await page.button.click();
      await page.news.locator('button').click();
      for (const step of now.plan) await shows(page, step);
      assert.equal(await page.news.locator('button').count(), 0, 'one click is enough');
      await until(async () => (await tabs(page)).length, 'the page');
      assert.deepEqual(await tabs(page), [['http://127.0.0.1:47813/setup/abc/#update', true]]);
      await shows(page, 'YT Download 99.0.0 is here. Your script manager asks once before it replaces this button.');
      assert.doesNotMatch(await page.text(), /stopped|Continue/, 'a short break is not the end of the downloads');
      assert.equal(page.launches, 0);
      await page.news.locator('button').click(); // the tab was closed too early
      await until(async () => (await tabs(page)).length === 2, 'the page again');
    })();
  });
  test('a tab from before the update only has to be loaded again', on(WATCH + A, { store: { version: NEXT }, helper: updates({ version: NEXT }) }, async (page) => {
    await page.button.click();
    await shows(page, 'YT Download 99.0.0 is ready. Reload this page to use it.');
    await page.news.locator('button').click();
    await until(async () => !(await page.panel.isVisible()), 'the page to load again');
  }));
  test('a browser that still has the old button gets the page, although another one has the new button', on(WATCH + A, { helper: updates({ version: NEXT, button: 'yes' }) }, async (page) => {
    await page.button.click();
    await shows(page, 'YT Download 99.0.0 is here. Your script manager asks once');
  }));
  test('the page also opens when the helper has closed in the meantime', async () => {
    const now = { version: NEXT }; const helper = updates(now);
    const page = await open(browser, WATCH + A, { helper: async (where, q) => { if (now.asleep) throw new Error(); return helper(where, q); }, onLaunch: () => { now.asleep = false; } });
    try {
      await page.button.click();
      await shows(page, 'is here. Your script manager');
      now.asleep = true;
      await sleep(5100);
      await page.news.locator('button').click();
      await until(async () => (await tabs(page)).length === 1, 'the page');
      assert.equal(page.launches, 1);
    } finally { await page.close(); }
  });
  test('the setup page remembers which button this browser has', on('http://127.0.0.1:47813/setup/abc/', { store: { version: '1.0.0' }, html: '<title>x</title>' }, async (page) => {
    await until(() => page.calls.length, 'the hello');
    assert.deepEqual([page.calls[0].where, await page.evaluate(() => window.__saved.version)], ['/ping', VERSION]);
  }));
  test('a helper that is older than the button is not called up to date', on(WATCH + A, { helper: async (where, q) => (where === '/ping' ? { ok: true, version: '3.4.0' } : youtube()(where, q)) }, async (page) => {
    await page.button.click();
    await page.gear.click();
    await page.root.locator('.prefs .where .chip', { hasText: 'Update' }).click();
    await shows(page, 'The helper is older than this button. Run the setup file again.');
    assert.deepEqual(asks(page), []);
  }));
  test('a problem is told, and you can try again', async () => {
    const now = { tool: NEXT, plan: ['Downloading YT Download 99.0.0'], after: { problem: 'GitHub could not be reached' } };
    await on(WATCH + A, { helper: updates(now) }, async (page) => {
      await page.button.click();
      await page.news.locator('button').click();
      await shows(page, 'GitHub could not be reached');
      assert.equal((await tabs(page)).length, 0);
      await page.button.click();
      await page.button.click();
      await until(() => asks(page).filter((what) => what === 'look').length === 2, 'the second question');
      await sleep(100);
      assert.match(await page.news.innerText(), /^New: YT Download/, 'the old problem has to go');
      Object.assign(now, { after: { problem: 'It broke' } });
      await page.news.locator('button').click();
      await shows(page, 'It broke');
      Object.assign(now, { problem: '', after: { tool: '' } });
      await page.news.locator('button', { hasText: 'Try again' }).click();
      await shows(page, 'Everything is up to date');
      assert.equal(await page.news.locator('button').count(), 0);
    })();
  });
  test('the settings can look for one at any time, and start the helper for it', async () => {
    const now = { away: 1, plan: ['Looking for new versions'], after: {} };
    const helper = updates(now);
    let awake = false;
    const page = await open(browser, WATCH + A, { store: { updates: false }, helper: async (where, q) => { if (!awake) throw new Error(); now.away = 0; return helper(where, q); }, onLaunch: () => { awake = true; } });
    try {
      await page.button.click();
      await page.gear.click();
      assert.match(await page.text(), new RegExp(`This is version ${VERSION}`));
      await page.root.locator('.prefs .where .chip', { hasText: 'Update' }).click();
      await shows(page, 'Everything is up to date');
      assert.ok(await page.go.isVisible(), 'the steps show next to the video');
      assert.equal(page.launches, 1);
    } finally { await page.close(); }
  });
  test('an update that another tab started shows here too, but opens no second page', on(WATCH + A, { helper: updates({ steps: ['Building the new version', 'Building the new version', 'Building the new version'], after: { version: NEXT } }) }, async (page) => {
    await page.button.click();
    await shows(page, 'Building the new version');
    await shows(page, 'is here. Your script manager');
    assert.deepEqual(await tabs(page), []);
  }));
  test('a failed download can get a new yt-dlp, and then runs again', async () => {
    const failed = { id: 1, title: 'x', url: 'http://a.test/', index: '', format: 'mp3', state: 'error', error: 'HTTP Error 403: Forbidden', ms: {} };
    const now = { plan: ['Downloading yt-dlp 2099.01.01'], after: {} };
    const helper = updates(now);
    await on(WATCH + A, { store: { updates: false }, helper: async (where, q) => (where === '/jobs' ? { ok: true, jobs: [failed] } : helper(where, q)) }, async (page) => {
      await page.button.click();
      const more = page.root.locator('.job .link', { hasText: 'Update yt-dlp and retry' });
      await more.click();
      await shows(page, 'Downloading yt-dlp 2099.01.01');
      await until(() => starts(page).length === 1, 'the download');
      assert.deepEqual([asks(page)[0], starts(page)[0].format], ['yt-dlp', 'mp3']);
      Object.assign(now, { after: { problem: 'It did not match its checksum' } });
      await until(() => more.isEnabled(), 'the button');
      await more.click();
      await shows(page, 'It did not match its checksum');
      assert.equal(starts(page).length, 1, 'without a new one it would only fail again');
    })();
  });
});

describe('login', TOGETHER, () => {
  const state = { ok: true, choose: false, music: { path: 'M' }, videos: { path: 'V' }, picking: '', problem: '', login: false, from: '', browsers: ['Firefox'], cookies: { path: '', gone: false } };
  const keeps = (now, picked) => async (where, q) => {
    if (where !== '/settings') return youtube()(where, q);
    if (q.login) now.login = q.login === '1';
    if (q.from) now.from = q.from;
    if (q.pick) Object.assign(now, picked);
    return { ...now };
  };
  const source = (page, name) => page.root.locator('.prefs .set .chip', { hasText: name });

  test('is off at the start, and says what can happen', on(WATCH + A, { helper: keeps({ ...state }) }, async (page) => {
    await page.button.click();
    await page.gear.click();
    assert.equal(await page.option('Videos that need a login').locator('input').isChecked(), false);
    assert.match(await page.text(), /YouTube can block an account that is used this way/);
    assert.ok(!(await source(page, 'Firefox').isVisible()));
  }));
  test('comes from a browser of the helper, or from a file', on(WATCH + A, { helper: keeps({ ...state }, { from: 'file', cookies: { path: 'C:\\my\\cookies.txt', gone: false } }) }, async (page) => {
    const sentNow = () => page.calls.filter((c) => c.where === '/settings').map((c) => c.params).filter((p) => Object.keys(p).length);
    await page.button.click();
    await page.gear.click();
    await page.option('Videos that need a login').click();
    await shows(page, 'Choose where the login comes from');
    await source(page, 'Firefox').click();
    await until(async () => await source(page, 'Firefox').getAttribute('aria-pressed') === 'true', 'the choice');
    assert.doesNotMatch(await page.text(), /Choose \|?$/);
    await source(page, 'cookies.txt').click();
    await shows(page, 'C:\\my\\cookies.txt');
    await source(page, 'Firefox').click();
    await until(async () => !(await page.text()).includes('C:\\my'), 'the file to go');
    await source(page, 'cookies.txt').click();
    await shows(page, 'C:\\my\\cookies.txt');
    assert.deepEqual(sentNow(), [{ login: '1' }, { from: 'firefox' }, { pick: 'cookies' }, { from: 'firefox' }, { from: 'file' }], 'a file that was chosen is not asked for again');
    await page.option('Videos that need a login').click();
    await until(async () => !(await source(page, 'Firefox').isVisible()), 'the choices to go');
    assert.equal(await page.evaluate(() => window.__saved.settings.login), false);
  }));
  test('a file that is gone or wrong is told', on(WATCH + A, { helper: keeps({ ...state, login: true, from: 'file', cookies: { path: 'E:\\cookies.txt', gone: true } }, { problem: 'This is not a cookies.txt file' }) }, async (page) => {
    await page.button.click();
    await page.gear.click();
    await shows(page, 'This file is gone');
    await page.root.locator('.where .chip[aria-label*=login]').click();
    await shows(page, 'This is not a cookies.txt file');
  }));
  test('after the settings a page that needs it is asked again', async () => {
    const now = { ...state };
    const helper = keeps(now);
    let asleep = false;
    await on('https://site.test/', { html: '<title>x</title>', helper: async (where, q) => { if (asleep) throw new Error(); return (where === '/probe' && !now.from ? { ok: false, error: 'Private video. You can allow your login for such videos in the settings' } : helper(where, q)); } }, async (page) => {
      await page.evaluate(() => window.__menu());
      await shows(page, 'Private video');
      await page.gear.click();
      await page.option('Videos that need a login').click();
      await source(page, 'Firefox').click();
      await until(() => now.from, 'the choice');
      await page.back.click();
      await until(() => page.go.isEnabled(), 'the video');
      assert.doesNotMatch(await page.text(), /Private video/);
      assert.equal(probes(page).length, 2);
      now.from = '';
      await page.evaluate(() => window.__menu());
      await shows(page, 'Private video');
      await page.gear.click();
      asleep = true;
      await sleep(5100);
      await page.mouse.click(5, 5); // outside of the panel, which closes all of it
      await sleep(1000);
      assert.equal(page.launches, 0, 'closing the panel must not start the helper');
    })();
  });
  test('a video that failed because of it does not offer a new yt-dlp', async () => {
    const jobs = ['x: Private video. You can allow your login for such videos in the settings', 'With your login: x'].map((error, i) => ({ id: i + 1, title: 'x', url: 'u', state: 'error', error, ms: {} }));
    await on(WATCH + A, { helper: async (where, q) => (where === '/jobs' ? { ok: true, jobs } : youtube()(where, q)) }, async (page) => {
      await page.button.click();
      await shows(page, 'With your login');
      assert.doesNotMatch(await page.text(), /Update yt-dlp/);
    })();
  });
});

describe('subtitles', TOGETHER, () => {
  const TRACKS = [caption('.ar', 'Arabic'), caption('.en', 'English'), caption('a.en', 'English (auto-generated)', 'asr'), caption('.pt-BR', 'Portuguese (Brazil)'), caption('.es', 'Spanish')];
  const chosen = async (page) => page.root.locator('.group', { hasText: 'Subtitles' }).locator('.chip[aria-pressed=true]').allInnerTexts();

  test('are off at the start', on(WATCH + A, { helper: youtube() }, async (page) => {
    await plays(page, TRACKS);
    await page.button.click();
    assert.doesNotMatch(await page.text(), /Subtitles|Arabic/);
  }));
  test('the languages of the page show at once, and your choice is sent and remembered', on(WATCH + A, { store: { subs: true, langs: ['en'] }, helper: youtube() }, async (page) => {
    await plays(page, TRACKS);
    await page.button.click();
    assert.match(await page.text(), /Subtitles \| English \|.*Arabic/, 'yours come first');
    assert.equal(probes(page).length, 0);
    assert.deepEqual(await chosen(page), ['English']);
    assert.equal((await sent(page)).subs, 'en');
    await page.chip('Portuguese').click();
    await page.chip('auto-generated').click();
    await page.chip('English').first().click();
    assert.deepEqual([(await sent(page)).subs, await page.evaluate(() => window.__saved.langs)], ['pt-BR,a-en', ['pt-BR', 'a-en']]);
    await page.chip('MP3').click();
    assert.doesNotMatch(await page.text(), /Subtitles/);
    assert.equal((await sent(page)).subs, undefined);
  }));
  test('automatic ones are taken only when nobody made better ones', on(WATCH + A, { store: { subs: true, langs: ['en-GB'] }, helper: youtube() }, async (page) => {
    await plays(page, [caption('a.en', 'English (auto-generated)', 'asr')]);
    await page.button.click();
    assert.equal((await sent(page)).subs, 'a-en');
    await page.chip('auto-generated').click();
    assert.equal((await sent(page)).subs, undefined, 'switched off');
    await page.chip('auto-generated').click();
    assert.deepEqual(await page.evaluate(() => window.__saved.langs), ['en'], 'the next video may have better ones');
  }));
  test('.srt files next to the video are a setting', on(WATCH + A, { store: { subs: true, langs: ['es'] }, helper: youtube() }, async (page) => {
    await plays(page, TRACKS);
    await page.button.click();
    await page.gear.click();
    await page.root.locator('.prefs .chip', { hasText: '.srt' }).click();
    await page.back.click();
    assert.deepEqual(only(await sent(page), ...NEW), { chapters: '1', subs: 'es', beside: '1' });
  }));
  test('many languages stay behind one button', on(WATCH + A, { store: { subs: true, langs: ['x29'] }, helper: youtube() }, async (page) => {
    await plays(page, Array.from({ length: 30 }, (_, i) => caption(`.x${i}`, `Language ${i}`)));
    await page.button.click();
    assert.match(await page.text(), /Subtitles \| Language 29 \| .*24 more/);
    await page.chip('24 more').click();
    assert.match(await page.text(), /Language 28/);
  }));
  test('a video without any says so', on(WATCH + A, { store: { subs: true }, helper: youtube() }, async (page) => {
    await plays(page);
    await page.button.click();
    assert.match(await page.text(), /This video has no subtitles/);
    assert.equal((await sent(page)).subs, undefined);
  }));
  test('are unknown before the page tells, so your languages are asked for', on(WATCH + A, { store: { subs: true, langs: ['de', 'en'] }, helper: async (where, q) => (where === '/probe' ? { ok: true, items: [{ ...found(A, 'x'), subs: ['fr', 'en'], auto: ['de-orig'] }] } : youtube()(where, q)) }, async (page) => {
    await page.button.click();
    assert.match(await page.text(), /Subtitles, if the video has them \| German \| English/);
    assert.equal((await sent(page)).subs, 'de,en');
    await page.other.click(); // now the site is asked
    await shows(page, 'German (automatic)');
    assert.equal((await sent(page)).subs, 'a-de,en');
  }));
  test('what a video did not have is told by name', async () => {
    const done = (more) => ({ id: 1, title: 'x', url: 'u', state: 'done', error: '', missing: '', note: '', ms: { site: 0, start: 0, download: 0, convert: 0, total: 0 }, ...more });
    await on(WATCH + A, { helper: async (where, q) => (where === '/jobs' ? { ok: true, jobs: [done({ missing: 'de,fr' }), done({ id: 2, note: 'Without a cover' })] } : youtube()(where, q)) }, async (page) => {
      await page.button.click();
      await shows(page, 'No subtitles in German, French');
      await shows(page, 'this tool 0.0 s. Without a cover');
    })();
  });
});

describe('only a part', TOGETHER, () => {
  const at = (page, time) => page.evaluate((t) => { const v = document.querySelector('video') || document.getElementById('movie_player').appendChild(document.createElement('video')); Object.defineProperty(v, 'currentTime', { value: t, configurable: true }); }, time);
  const [NOW_START, NOW_END] = [0, 1];
  const now = (page, which) => page.root.locator('.cut .take').nth(which).click();

  test('takes the current time, shows the new size, and is sent', on(WATCH + A, { helper: youtube() }, async (page) => {
    await plays(page);
    await page.button.click();
    assert.match(await page.text(), /Best \(1080p\) \| 204 MB/);
    await page.slice.click();
    await at(page, 65.4);
    await now(page, NOW_START);
    await at(page, 129.2);
    await now(page, NOW_END);
    assert.deepEqual([await page.times.first().inputValue(), await page.times.last().inputValue()], ['1:05', '2:10'], 'nothing of what you saw may be missing');
    assert.match(await page.text(), /Best \(1080p\) \| 66 MB/);
    assert.equal(await page.go.innerText(), 'Download this part');
    assert.deepEqual(only(await sent(page), 'from', 'to'), { from: '65', to: '130' });
    await page.slice.click();
    assert.deepEqual(only(await sent(page), 'from', 'to'), {}, 'the whole video again');
  }));
  test('a click in the video, to look for the end, does not close it', on(WATCH + A, { helper: youtube() }, async (page) => {
    await plays(page);
    await page.button.click();
    await page.slice.click();
    await at(page, 65);
    await now(page, NOW_START);
    await page.mouse.click(100, 500);
    await at(page, 130);
    await now(page, NOW_END);
    assert.deepEqual(only(await sent(page), 'from', 'to'), { from: '65', to: '130' });
    await page.slice.click();
    await page.mouse.click(100, 500);
    assert.equal(await page.panel.isVisible(), false, 'without a part it closes as usual');
  }));
  test('one end is enough', on(WATCH + A, { helper: youtube() }, async (page) => {
    await plays(page);
    await page.button.click();
    await page.slice.click();
    for (const [a, b, expected] of [['1:05', '', { from: '65' }], ['', '0:30', { to: '30' }], ['90.5', '3:20', { from: '90.5' }], ['', '', {}], ['0:10', '1:00:00', { from: '10' }]]) {
      await page.times.first().fill(a);
      await page.times.last().fill(b);
      assert.deepEqual(only(await sent(page), 'from', 'to'), expected, `${a} to ${b}`);
    }
  }));
  test('says what is wrong with a time', on(WATCH + A, { helper: youtube() }, async (page) => {
    await plays(page);
    await page.button.click();
    await page.slice.click();
    for (const [a, b, expected] of [['x', '', /Write a time like 1:05/], ['1:2:3:4', '', /Write a time/], ['1:00', '0:30', /after the start/], ['', '0:00', /after the start/], ['3:20', '', /ends at 3:20/]]) {
      await page.times.first().fill(a);
      await page.times.last().fill(b);
      assert.match(await page.text(), expected, `${a} to ${b}`);
      assert.ok(await page.go.isDisabled());
    }
  }));
  test('the time of an ad is not taken', on(WATCH + A, { helper: youtube() }, async (page) => {
    await plays(page);
    await at(page, 7);
    await page.evaluate(() => document.getElementById('movie_player').classList.add('ad-showing'));
    await page.button.click();
    await page.slice.click();
    await now(page, NOW_START);
    assert.match(await page.text(), /An ad is playing/);
    assert.equal(await page.times.first().inputValue(), '');
  }));
  test('in a queue only the video that plays has a current time', on(`${WATCH}${A}&list=RDx&index=1`, { helper: youtube() }, async (page) => {
    await page.evaluate(([a, b]) => { for (const [i, v] of [a, b].entries()) document.body.append(Object.assign(document.createElement('a'), { href: `/watch?v=${v}&list=RDx&index=${i + 1}`, textContent: '3:05' })); }, [A, B]);
    await at(page, 65.4);
    await page.button.click();
    await page.link.click();
    await page.root.locator('.row input').nth(1).uncheck();
    await page.slice.click();
    await now(page, NOW_START);
    assert.equal(await page.times.first().inputValue(), '1:05');
    await page.root.locator('.row input').nth(1).check();
    await page.root.locator('.row input').nth(0).uncheck();
    await now(page, NOW_START);
    assert.match(await page.text(), /does not play here/);
  }));
  test('the page does not hear what you type', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.evaluate(() => { window.__heard = []; for (const t of ['keydown', 'keypress', 'keyup']) document.addEventListener(t, () => window.__heard.push(t)); });
    await page.button.click();
    await page.slice.click();
    await page.keyboard.type('1:05');
    assert.deepEqual([await page.times.first().inputValue(), await page.evaluate(() => window.__heard)], ['1:05', []]);
  }));
  test('the next video starts whole', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.click();
    await page.slice.click();
    await page.times.first().fill('0:10');
    await page.move('/watch?v=' + B);
    await until(async () => !(await page.panel.isVisible()), 'the panel to close');
    await page.button.click();
    assert.equal(await page.times.first().isVisible(), false);
    assert.deepEqual(only(await sent(page), 'from', 'to'), {});
  }));
  test('a retry asks for exactly the same', async () => {
    const asked = { url: 'u', index: '2', format: '720', style: 'plays', title: 'x', from: '5', to: '9', subs: 'en', beside: '1', cover: '', chapters: '1' };
    await on(WATCH + A, { helper: async (where, q) => (where === '/jobs' ? { ok: true, jobs: [{ ...asked, id: 1, state: 'error', error: 'broken', ms: {} }] } : youtube()(where, q)) }, async (page) => {
      await page.button.click();
      await shows(page, 'broken');
      await page.root.locator('.job .link', { hasText: /^Retry$/ }).click();
      await until(() => starts(page).length, 'the retry');
      assert.deepEqual(starts(page)[0], asked);
    })();
  });
});

describe('other sites', TOGETHER, () => {
  const PAGE = 'https://site.test/news';
  const html = '<title>News</title><video src="https://cdn.test/small.mp4" style="width:400px;height:300px"></video>';
  const site = (answer) => async (where) => (where === '/jobs' ? { ok: true, jobs: [] } : where === '/probe' ? answer() : { ok: true, id: 1 });
  const better = () => ({ ok: true, ms: 1, items: [{ ...found('x', 'The report'), info: { id: 'x', title: 'The report', webpage_url: PAGE, extractor_key: 'Site' } }] });

  test('the options show at once, and a download asks the site for the best link first', on(PAGE, { html, helper: site(better) }, async (page) => {
    await page.evaluate(() => window.__menu());
    assert.match(await page.text(), /News.*Best \| 1080p/);
    await sleep(500);
    assert.equal(probes(page).length, 0);
    await page.go.click();
    await until(() => starts(page).length === 1, 'the download');
    assert.deepEqual([probes(page).length, starts(page)[0].url, starts(page)[0].title], [1, PAGE, 'The report']);
  }));
  test('a part that starts after the end is refused, also when only the site knows the length', on(PAGE, { html, helper: site(() => ({ ok: true, items: [found('x', 'The report')] })) }, async (page) => {
    await page.evaluate(() => window.__menu());
    await page.slice.click();
    await page.times.first().fill('9:00');
    await page.go.click();
    await shows(page, 'This video ends at 5:33');
    assert.equal(starts(page).length, 0);
  }));
  test('the link in the page is used when the site cannot be read', on(PAGE, { html, helper: site(() => ({ ok: false, error: 'Unsupported' })) }, async (page) => {
    await page.evaluate(() => window.__menu());
    await page.go.click();
    await until(() => starts(page).length === 1, 'the download');
    assert.equal(starts(page)[0].url, 'https://cdn.test/small.mp4');
  }));
  test('a page that shows no video has the options too, until the site says there is none', on(PAGE, { html: '<title>News</title>', helper: async (where) => { await sleep(500); return site(() => ({ ok: false, error: 'No video found on this page' }))(where); } }, async (page) => {
    await page.evaluate(() => window.__menu());
    assert.match(await page.text(), /News.*Looking for videos.*Best \| 1080p/);
    await shows(page, 'No video found on this page');
    assert.ok(!(await page.go.isVisible()));
  }));
});

describe('queues and playlists', TOGETHER, () => {
  const song = (i) => `song${i}`.padEnd(11, '_');
  const MIX = 'RD0NOGslZO9o4'; const LIST = 'PLnormal';
  // Same structure as YouTube: two links for each song, and only one of them has the title
  const queue = (page, list, from, to) => page.evaluate(({ songs, list, from }) => {
    for (const [k, v] of songs.entries()) {
      const href = `/watch?v=${v}&list=${list}&index=${from + k}&pp=8AUB`;
      const a = Object.assign(document.createElement('a'), { href });
      a.append(Object.assign(document.createElement('h4'), { textContent: ` Song ${from + k} ` }));
      document.body.append(Object.assign(document.createElement('a'), { href, textContent: ' 3:05 ' }), a);
    }
    document.body.append(Object.assign(document.createElement('a'), { href: '/watch?v=otherother_&list=RDother&index=3' }));
  }, { songs: Array.from({ length: to - from + 1 }, (_, k) => song(from + k)), list, from });
  const helper = (length, delay = 20) => async (where, q) => {
    if (where !== '/probe' || q.list !== '1') return youtube()(where, q);
    await sleep(delay);
    const songs = Array.from({ length }, (_, i) => song(i + 1));
    return { ok: true, ms: 1, items: [...songs, songs[0]].map((id) => ({ index: '0', info: { id, title: 'List ' + id, url: WATCH + id, ie_key: 'Youtube', extractor_key: 'Youtube' }, formats: [] })) };
  };
  const openQueue = async (page) => { await page.button.click(); await page.link.click(); await page.parts.first().waitFor(); };

  test('a mix can be taken before, after or whole, without asking the site', on(`${WATCH}${song(6)}&list=${MIX}&index=6`, { helper: helper(25) }, async (page) => {
    await queue(page, MIX, 1, 25);
    await openQueue(page);
    assert.deepEqual(await page.parts.allInnerTexts(), ['Before this one (5)', 'This one and after (20)', 'All (25)']);
    assert.equal(await page.go.innerText(), 'Download 20');
    await page.parts.nth(2).click();
    assert.equal(await page.go.innerText(), 'Download 25');
    await page.parts.nth(0).click();
    await page.go.click();
    await until(() => starts(page).length === 5, '5 downloads');
    assert.deepEqual(starts(page).map((s) => idIn(s.url)), [1, 2, 3, 4, 5].map(song));
    assert.equal(probes(page).filter((c) => c.params.list === '1').length, 0);
  }));
  test('a normal playlist shows the page first, then everything, and keeps your choice', on(`${WATCH}${song(6)}&list=${LIST}&index=6`, { helper: helper(60, 500) }, async (page) => {
    await queue(page, LIST, 1, 20);
    await openQueue(page);
    assert.equal(await page.parts.nth(2).innerText(), 'All (20)');
    await page.parts.nth(0).click();
    await until(async () => (await page.parts.nth(2).innerText()) === 'All (60)', 'the whole playlist');
    assert.equal(await page.go.innerText(), 'Download 5');
  }));
  test('far into a long playlist it trusts the page', on(`${WATCH}${song(350)}&list=${LIST}&index=350`, { helper: helper(30) }, async (page) => {
    await queue(page, LIST, 300, 400);
    await openQueue(page);
    await sleep(300);
    assert.deepEqual(await page.parts.allInnerTexts(), ['Before this one (50)', 'This one and after (51)', 'All (101)']);
  }));
  test('the first song has nothing before it', on(`${WATCH}${song(1)}&list=${MIX}&index=1`, { helper: helper(25), store: { queue: 'before' } }, async (page) => {
    await queue(page, MIX, 1, 25);
    await openQueue(page);
    assert.ok(await page.parts.nth(0).isDisabled());
    assert.equal(await page.go.innerText(), 'Download 25');
  }));
  test('a long queue in a low window leaves room for the button', on(`${WATCH}${song(6)}&list=${MIX}&index=6`, { helper: helper(25) }, async (page) => {
    await page.setViewportSize({ width: 800, height: 520 });
    await queue(page, MIX, 1, 25);
    await openQueue(page);
    const [box, list, go] = await Promise.all([page.panel, page.root.locator('.list'), page.go].map((x) => x.boundingBox()));
    assert.ok(list.height >= 100 && go.y + go.height <= box.y + box.height, JSON.stringify([box, list, go]));
  }));
  test('private lists are not offered', on(`${WATCH}${A}&list=WL&index=1`, { helper: youtube() }, async (page) => {
    await page.button.click();
    await shows(page, 'Song');
    assert.ok(!(await page.link.isVisible()));
  }));
});

describe('interruptions', TOGETHER, () => {
  const base = { index: '', format: 'best', style: 'small', error: '', how: '', part: 0, pace: 0, had: false, done: 0, total: 0, speed: 0, note: '', missing: '', resumed: false, ms: { site: 0, start: 0, download: 0, convert: 0, total: 0 } };
  const job = (id, state, more) => ({ ...base, id, title: 'Job ' + id, url: `https://site.test/${id}`, state, ...more });
  // Answers like the real one: it knows how many there are of each kind
  const helper = (list, seen = () => {}) => async (where, q) => {
    seen(where, q);
    if (where !== '/jobs') return youtube()(where, q);
    const counts = {};
    for (const j of list()) { const kind = ['interrupted', 'error', 'waiting', 'done', 'cancelled'].includes(j.state) ? j.state : 'running'; counts[kind] = (counts[kind] || 0) + 1; }
    return { ok: true, counts, jobs: list().slice(0, 50) };
  };
  const calls = (page, where) => page.calls.filter((c) => c.where === where).map((c) => c.params);

  test('an interrupted download shows what is here, with Continue and Cancel', async () => {
    const jobs = [job(1, 'interrupted', { done: 210e6 }), job(2, 'interrupted'), job(3, 'interrupted', { error: 'The folder is gone' }), job(4, 'cancelled')];
    const page = await open(browser, WATCH + A, { helper: helper(() => jobs) });
    try {
      await page.button.click();
      await shows(page, 'Interrupted. 210 MB are already here');
      await shows(page, 'Interrupted before it started');
      await shows(page, 'The folder is gone');
      assert.ok(!(await page.text()).includes('Update yt-dlp'), await page.text());
      const card = (id) => page.root.locator('.job', { hasText: 'Job ' + id });
      await card(1).getByText('Continue', { exact: true }).click();
      await until(() => calls(page, '/continue').length === 1, 'Continue');
      await card(2).getByText('Cancel', { exact: true }).click();
      await until(() => calls(page, '/cancel').length === 1, 'Cancel');
      assert.deepEqual([calls(page, '/continue'), calls(page, '/cancel')], [[{ id: '1' }], [{ id: '2' }]]);
      assert.equal(await card(4).getByText('Cancel', { exact: true }).isVisible(), false);
      await page.root.getByText('Continue all').click();
      await until(() => calls(page, '/continue').length === 2, 'Continue all');
      assert.deepEqual(calls(page, '/continue')[1], { id: 'all' });
      const asked = calls(page, '/jobs').length;
      await sleep(1200);
      assert.equal(calls(page, '/jobs').length, asked, 'nothing runs, so nothing has to be asked');
      assert.deepEqual(page.errors, []);
    } finally { await page.close(); }
  });
  test('without a connection it says so and goes on asking', async () => {
    let state = 'offline';
    const page = await open(browser, WATCH + A, { helper: helper(() => [job(1, state, { done: 5e6, total: 1e7 })]) });
    try {
      await page.button.click();
      await shows(page, 'No connection to site.test. It goes on by itself when the connection is back');
      state = 'downloading';
      await shows(page, '50% of 10 MB');
    } finally { await page.close(); }
  });
  test('after the helper was closed, Continue starts it and the download goes on', async () => {
    let awake = true; let state = 'downloading';
    const page = await open(browser, WATCH + A, {
      onLaunch: () => { awake = true; state = 'interrupted'; },
      helper: async (where, q) => {
        if (!awake) throw new Error();
        return helper(() => [job(1, state, { done: 5e6, total: 1e7 })], (at) => { if (at === '/continue') state = 'downloading'; })(where, q);
      },
    });
    try {
      await page.button.click();
      await shows(page, '50% of 10 MB');
      awake = false;
      await shows(page, 'The helper stopped. Click Continue to go on.');
      await shows(page, 'Interrupted. 5.0 MB are already here');
      assert.equal(page.launches, 0);
      await page.root.getByText('Continue', { exact: true }).click();
      await shows(page, '50% of 10 MB');
      assert.equal(page.launches, 1);
      assert.ok(!(await page.text()).includes('The helper stopped'));
    } finally { await page.close(); }
  });
  test('opening the panel starts the helper only when downloads were left', async () => {
    for (const [undone, mode] of [[true, 'link'], [false, 'link'], [true, 'socket']]) {
      let awake = false;
      if (mode === 'socket') setTimeout(() => { awake = true; }, 2500); // the system starts it there, and that can take a moment
      const page = await open(browser, WATCH + A, { mode, store: { undone }, onLaunch: () => { awake = true; }, helper: async (where, q) => { if (!awake) throw new Error(); return helper(() => [job(1, 'interrupted', { done: 5e6 })])(where, q); } });
      try {
        await page.evaluate((r) => { document.getElementById('movie_player').getPlayerResponse = () => r; }, { videoDetails: { videoId: A, lengthSeconds: '333' }, streamingData: { adaptiveFormats: [{ mimeType: 'video/mp4; codecs="avc1"', height: 1080, width: 1920, contentLength: '9' }] } });
        await page.button.click();
        if (undone) await shows(page, 'Interrupted. 5.0 MB are already here'); else await sleep(1500);
        assert.equal(page.launches, undone && mode === 'link' ? 1 : 0);
      } finally { await page.close(); }
    }
  });
  test('it remembers that downloads are left, and forgets it when they are done', async () => {
    let jobs = [job(1, 'downloading', { done: 5e6, total: 1e7 })];
    const page = await open(browser, WATCH + A, { helper: helper(() => jobs) });
    try {
      await page.button.click();
      await until(() => page.evaluate(() => window.__saved.undone === true), 'the note');
      jobs = [job(1, 'done', { total: 1e7, resumed: true, ms: { ...base.ms, download: 1000 } })];
      await until(() => page.evaluate(() => window.__saved.undone === false), 'the note to go');
      assert.equal(await page.evaluate(() => window.__saved.speed), undefined, 'a part of a download says nothing about the speed');
    } finally { await page.close(); }
  });
  test('thousands of downloads are one line with numbers, and Cancel all asks once more', async () => {
    const jobs = [...[1, 2, 3].map((id) => job(id, 'downloading', { done: 5e6, total: 1e7 })), ...Array.from({ length: 4990 }, (_, i) => job(i + 4, 'waiting'))];
    const page = await open(browser, WATCH + A, { helper: async (where, q) => ({ ...await helper(() => jobs)(where, q), ...(where === '/jobs' && { counts: { running: 3, waiting: 4990, error: 2, done: 1005, interrupted: 0, cancelled: 0 } }) }) });
    try {
      await page.button.click();
      await shows(page, '3 running, 4,990 waiting, 2 failed, 1,005 done');
      assert.equal(await page.root.locator('.job').count(), 50);
      assert.equal(await page.root.getByText('Continue all').isVisible(), false);
      await page.root.getByText('Cancel all').click();
      assert.equal(calls(page, '/cancel').length, 0);
      await page.root.getByText('Cancel 4,993 downloads?').click();
      await until(() => calls(page, '/cancel').length === 1, 'Cancel all');
      assert.deepEqual(calls(page, '/cancel'), [{ id: 'all' }]);
      await shows(page, 'Cancel all');
    } finally { await page.close(); }
  });
  test('the list keeps the order of the helper', async () => {
    let jobs = [job(2, 'downloading'), job(1, 'error', { error: 'x' }), job(3, 'waiting')];
    const page = await open(browser, WATCH + A, { helper: helper(() => jobs) });
    const names = () => page.root.locator('.job .name').allInnerTexts();
    try {
      await page.button.click();
      await until(async () => (await names()).join() === 'Job 2,Job 1,Job 3', 'the first order');
      jobs = [job(3, 'downloading'), job(4, 'downloading'), job(1, 'error', { error: 'x' }), job(2, 'done')];
      await until(async () => (await names()).join() === 'Job 3,Job 4,Job 1,Job 2', 'the second order');
      assert.deepEqual(page.errors, []);
    } finally { await page.close(); }
  });
});

describe('long playlists', TOGETHER, () => {
  const LONG = 'https://www.youtube.com/playlist?list=PL1';
  const id = (i) => 'v' + String(i).padStart(10, '0');
  // The site gives 100 videos every `pause` ms
  const helper = (count, pause, cut = '', url = (i) => WATCH + id(i)) => {
    let began = 0;
    const entry = (i) => ({ index: '0', info: { id: id(i), title: 'Video ' + i, url: url(i), ie_key: 'Youtube', extractor_key: 'Youtube', playlist_count: 5000 }, formats: [] });
    return async (where, q) => {
      if (where === '/jobs') return { ok: true, counts: {}, jobs: [] };
      if (where !== '/probe') return { ok: true, id: 1 };
      const from = +q.from;
      if (q.list === '0') return { ok: true, ms: 1, more: false, cut: '', items: Array.from({ length: 50 }, (_, i) => entry(i + 1)) };
      began ||= Date.now();
      let known;
      while ((known = Math.min(count, 100 * Math.floor((Date.now() - began) / pause + 1))) <= from && known < count) await sleep(5);
      const items = Array.from({ length: Math.min(1000, known - from) }, (_, i) => entry(from + i + 1));
      const more = from + items.length < count;
      return { ok: true, ms: 1, more, cut: more ? '' : cut, items };
    };
  };
  const go = async (page, text, limit) => { await until(async () => (await page.go.innerText()) === text, text, limit); };
  const boxes = (page) => page.root.locator('.row:visible input');
  const scrollTo = (page, y) => page.root.locator('.list').evaluate((s, to) => { s.scrollTop = to < 0 ? s.scrollHeight : to; }, y);

  test('5,000 videos: the first ones show at once, all of them arrive, and the panel never freezes', on(LONG, { helper: helper(5000, 40) }, async (page) => {
    await page.evaluate(() => { let last = performance.now(); window.__gap = 0; setInterval(() => { const now = performance.now(); window.__gap = Math.max(window.__gap, now - last); last = now; }, 1); });
    await page.button.click();
    await until(async () => /^Reading the playlist: \d00 of 5,000$/m.test(await page.panel.innerText()), 'the first ones');
    assert.ok(await page.root.getByText('Video 1', { exact: true }).isVisible());
    await go(page, 'Download 5,000');
    assert.ok(!(await page.text()).includes('Reading'));
    for (const y of [100000, 200000, 5000, -1]) { await scrollTo(page, y); await sleep(50); }
    assert.ok(await page.root.getByText('Video 5000', { exact: true }).isVisible());
    assert.ok(await page.root.locator('.row').count() <= 21);
    await boxes(page).last().click();
    await go(page, 'Download 4,999');
    await scrollTo(page, 0);
    await sleep(100);
    await scrollTo(page, -1);
    await sleep(100);
    assert.equal(await boxes(page).last().isChecked(), false, 'a row that was out of sight forgot its tick');
    const gap = await page.evaluate(() => window.__gap);
    assert.ok(gap < 400, `the page stood still for ${gap} ms`);
  }));
  test('5,000 downloads start with one click, in their order', on(LONG, { helper: helper(5000, 1) }, async (page) => {
    await page.button.click();
    await go(page, 'Download 5,000');
    await page.go.click();
    await until(() => starts(page).length === 5000, 'the downloads');
    assert.deepEqual(starts(page).map((s) => s.title), Array.from({ length: 5000 }, (_, i) => 'Video ' + (i + 1)));
    const requests = page.calls.filter((c) => c.where === '/start');
    assert.ok(requests.length < 30 && requests.every((c) => new URLSearchParams(c.params).toString().length < 65536), `${requests.length} requests`);
  }));
  test('Download does not wait for the rest, also when the panel is closed', on(LONG, { helper: helper(1000, 200) }, async (page) => {
    await page.button.click();
    await until(async () => /^Download \d+ and the rest$/.test(await page.go.innerText()), 'the button');
    await boxes(page).nth(1).click();
    await page.go.click();
    await until(() => starts(page).length > 90, 'the first downloads');
    assert.ok(starts(page).length < 600);
    await page.button.click(); // closes it
    await until(() => starts(page).length === 999, 'the rest', 5000);
    assert.deepEqual(starts(page).map((s) => s.title), Array.from({ length: 1000 }, (_, i) => 'Video ' + (i + 1)).filter((t) => t !== 'Video 2'));
  }));
  test('what you choose while it is read counts for the rest too', on(LONG, { helper: helper(1000, 150) }, async (page) => {
    await page.button.click();
    await until(async () => /and the rest$/.test(await page.go.innerText()), 'the button');
    await boxes(page).nth(0).click();
    await go(page, 'Download 999');
    await page.link.click(); // Select all
    await go(page, 'Download 1,000');
  }));
  test('single videos of a list that is still read stay single', on(LONG, { helper: helper(1000, 150) }, async (page) => {
    await page.button.click();
    await until(async () => /and the rest$/.test(await page.go.innerText()), 'the button');
    await page.link.click(); // Select none
    await boxes(page).nth(2).click();
    await until(async () => !(await page.text()).includes('Reading'), 'the end', 5000);
    await page.go.click();
    await until(() => starts(page).length > 0, 'the download');
    assert.deepEqual(starts(page).map((s) => s.title), ['Video 3']);
  }));
  test('the keyboard and the place in the list stay when more arrive', on(LONG, { helper: helper(1000, 150) }, async (page) => {
    await page.button.click();
    await boxes(page).nth(3).focus();
    await scrollTo(page, 200);
    await until(async () => !(await page.text()).includes('Reading'), 'the end', 5000);
    assert.equal(await page.root.locator('.list').evaluate((s) => s.scrollTop), 200);
    await page.keyboard.press('Space');
    await go(page, 'Download 999');
  }));
  test('a playlist that breaks off says how far it came', on(LONG, { helper: helper(300, 20, 'The site stopped answering') }, async (page) => {
    await page.button.click();
    await shows(page, 'Only the first 300 videos could be read. The site stopped answering');
    await go(page, 'Download 300');
  }));
  test('the current video far down in a playlist: your page shows it until the list reaches it', on(`${WATCH}${id(700)}&list=PL1&index=700`, { helper: helper(1000, 150) }, async (page) => {
    await page.evaluate((list) => {
      for (const [n, v] of list) {
        const a = Object.assign(document.createElement('a'), { href: `/watch?v=${v}&list=PL1&index=${n}` });
        a.append(Object.assign(document.createElement('h4'), { textContent: 'Video ' + n }));
        document.body.append(a);
      }
    }, Array.from({ length: 20 }, (_, i) => [690 + i, id(690 + i)]));
    await page.button.click();
    await page.link.click();
    await page.parts.first().waitFor();
    assert.deepEqual(await page.parts.allInnerTexts(), ['Before this one (10)', 'This one and after (10)', 'All (20)']);
    await go(page, 'Download 10 and the rest');
    await page.go.click();
    await until(() => starts(page).length === 10, 'what is known');
    await until(async () => (await page.parts.allInnerTexts()).join() === 'Before this one (699),This one and after (301),All (1,000)', 'the whole playlist', 5000);
    assert.ok(await page.root.getByText('Video 700', { exact: true }).isVisible(), 'the current video is out of sight');
    await until(() => starts(page).length === 301, 'the rest');
    assert.deepEqual(starts(page).map((s) => s.title), Array.from({ length: 301 }, (_, i) => 'Video ' + (i + 700)));
  }));
  test('a playlist of another site shows 50 at once, and the rest follows', async () => {
    const answer = helper(230, 100, '', (i) => 'https://site.test/play?id=' + i);
    const page = await open(browser, 'https://site.test/list', { html: '<title>x</title>', helper: async (where, q) => { if (q.list === '1') await sleep(400); return answer(where, q); } });
    try {
      await page.evaluate(() => window.__menu());
      await until(async () => (await page.text()).includes('50 videos'), 'the first 50');
      await until(async () => (await page.text()).includes('230 videos'), 'the rest', 3000);
      assert.deepEqual(probes(page).slice(0, 2).map((c) => [c.params.list, c.params.from]), [['0', '0'], ['1', '50']]);
      assert.deepEqual(page.errors, []);
    } finally { await page.close(); }
  });
});

test('the script never writes HTML, which YouTube forbids', on(WATCH + A, { helper: youtube() }, async (page) => {
  await page.button.click(); // the page's own rule turns any HTML writing into an error
  await page.other.click();
  await shows(page, 'Title A');
}));

describe('attacks', TOGETHER, () => {
  // A helper with one download that changes at once, like the real one
  const helper = (state, count = 1) => {
    const jobs = Array.from({ length: count }, (_, i) => ({ id: i + 1, title: 'Job ' + (i + 1), url: 'https://site.test/v', format: 'best', state, error: '', done: 9e6, total: 1e8, part: 0, ms: { total: 0, site: 0, download: 0, convert: 0 } }));
    return async (where, q) => {
      const to = { '/continue': 'downloading', '/cancel': 'cancelled' }[where];
      if (to) for (const j of jobs) if (q.id === 'all' || +q.id === j.id) j.state = to;
      const kind = (j) => (j.state === 'downloading' ? 'running' : j.state);
      if (where === '/jobs') return { ok: true, counts: jobs.reduce((all, j) => ({ ...all, [kind(j)]: (all[kind(j)] || 0) + 1 }), {}), jobs };
      return youtube()(where, q);
    };
  };
  // A double click takes about 0.2 seconds, and in that time a button can become another one
  const doubleClick = async (page, where) => {
    const b = await where.boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    for (const clickCount of [1, 2]) { await page.mouse.down({ clickCount }); await page.mouse.up({ clickCount }); await sleep(200); }
  };
  const asked = (page, ...where) => page.calls.filter((c) => where.includes(c.where)).map((c) => c.where);

  for (const [state, name, wanted] of [['interrupted', 'Continue', '/continue'], ['downloading', 'Cancel', '/cancel']]) {
    test(`a double click on ${name} counts once`, on(WATCH + A, { helper: helper(state) }, async (page) => {
      await page.button.click();
      await shows(page, 'Job 1');
      await doubleClick(page, page.root.locator('.job .link:visible', { hasText: name }).first());
      assert.deepEqual(asked(page, '/continue', '/cancel', '/start'), [wanted]);
    }));
  }
  test('a double click on Cancel all does not answer its own question', on(WATCH + A, { helper: helper('downloading', 6) }, async (page) => {
    await page.button.click();
    await shows(page, 'Cancel all');
    await doubleClick(page, page.root.locator('.sum').getByText('Cancel all'));
    assert.deepEqual(asked(page, '/cancel'), []);
    await page.root.locator('.sum').getByText('Cancel 6 downloads?').click();
    await until(() => asked(page, '/cancel').length === 1, 'the answer');
  }));
  test('one title or link that is far too long does not stop a playlist', async () => {
    const entry = (i, more) => ({ index: '0', info: { id: 'v' + i, title: 'Video ' + i, url: 'https://site.test/v' + i, extractor_key: 'Site', ...more }, formats: [] });
    const page = await open(browser, 'https://site.test/list', { html: '<title>x</title>', helper: async (where, q) => {
      if (where === '/jobs') return { ok: true, jobs: [] };
      if (where === '/start' && new URLSearchParams(q).toString().length > 65536) throw new Error('the helper reads no more than that');
      return where === '/probe' ? { ok: true, items: [entry(1), entry(2, { title: 'ñ'.repeat(70000) }), entry(3, { url: 'https://site.test/' + 'x'.repeat(70000) }), entry(4), entry(5, { url: 'https://site.test/' + '\u690e'.repeat(7900) }), entry(6)] } : { ok: true, id: 1 };
    } });
    try {
      await page.evaluate(() => window.__menu());
      await shows(page, '6 videos');
      await page.link.click();
      await page.go.click();
      await until(() => starts(page).some((s) => s.title === 'Video 6'), 'the last one');
      assert.deepEqual(starts(page).map((s) => [s.title.length, !!s.url]), [[7, true], [300, true], [7, false], [7, true], [7, false], [7, true]]);
    } finally { await page.close(); }
  });
  test('the whole panel is on the screen in a narrow window, wherever its button is', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.evaluate(() => document.querySelector('#end').append(Object.assign(document.createElement('div'), { style: 'width:170px;flex:none' })));
    for (const width of [900, 480, 360, 250]) {
      await page.setViewportSize({ width, height: 600 });
      if (width === 900) await page.button.click(); // and the others while it is open
      await sleep(50);
      const b = await page.panel.boundingBox();
      assert.ok(b.x >= 0 && b.x + b.width <= width, `${width}: ${JSON.stringify(b)}`);
    }
    await page.button.click();
    await page.button.click();
    const b = await page.panel.boundingBox();
    assert.ok(b.x >= 0 && b.x + b.width <= 250, JSON.stringify(b));
  }));
  test('in a very low window, or a page at 200%, the panel can be scrolled to the button', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.setViewportSize({ width: 600, height: 260 });
    await page.button.click();
    const seen = async () => { const [p, b] = [await page.panel.boundingBox(), await page.go.boundingBox()]; return b.y >= p.y && b.y + b.height <= Math.min(260, p.y + p.height); };
    assert.equal(await seen(), false, 'this window is not low enough for the test');
    const p = await page.panel.boundingBox();
    await page.mouse.move(p.x + 100, p.y + 15);
    await page.mouse.wheel(0, 500);
    await until(seen, 'the button to be in sight');
  }));
  test('damaged or older saved values do not break the button', async () => {
    for (const value of [null, 'x', 7, [], {}]) {
      const store = Object.fromEntries(['format', 'style', 'queue', 'speed', 'hidden', 'langs', 'settings', 'fresh', 'undone', 'version'].map((k) => [k, value]));
      const page = await open(browser, WATCH + A, { store: { ...store, subs: true }, helper: youtube() });
      try {
        await page.button.click();
        assert.match(await page.text(), /Best.*Subtitles/, JSON.stringify(value));
        await page.go.click();
        await until(() => starts(page).length === 1, 'the download');
        assert.deepEqual([starts(page)[0].format, starts(page)[0].style], ['best', 'small']);
        await page.gear.click();
        await shows(page, 'Choose where to save');
        assert.deepEqual(page.errors, [], JSON.stringify(value));
      } finally { await page.close(); }
      const other = await open(browser, 'https://site.test/', { store, html: '<iframe src="https://player.vimeo.com/video/1" width=400 height=300></iframe>' });
      try { await other.button.waitFor({ timeout: 2000 }); assert.deepEqual(other.errors, []); } finally { await other.close(); }
    }
  });
  test('the video that you see is the one you get, also when the page moves on by itself', on('https://site.test/v/one', { html: '<title>One</title><video src="https://cdn.test/one.mp4" style="width:400px;height:300px"></video>', helper: async (where, q) => (where === '/jobs' ? { ok: true, jobs: [] } : where === '/probe' ? { ok: true, items: [{ ...found('x', 'From ' + q.url), info: { id: 'x', title: 'From ' + q.url, webpage_url: q.url, extractor_key: 'Site' } }] } : { ok: true, id: 1 }) }, async (page) => {
    await page.evaluate(() => window.__menu());
    await page.move('/v/two');
    await page.go.click();
    await until(() => starts(page).length === 1, 'the download');
    assert.equal(starts(page)[0].url, 'https://site.test/v/one');
  }));
  test('data of YouTube that is not as expected does not stop the panel', on(WATCH + A, { store: { subs: true }, helper: youtube() }, async (page) => {
    await page.evaluate((id) => {
      document.getElementById('movie_player').getPlayerResponse = () => ({ videoDetails: { videoId: id, lengthSeconds: 'x' }, streamingData: { adaptiveFormats: [{}, { mimeType: 'video/mp4; codecs="avc1"', height: 'x' }, { mimeType: 'video/mp4; codecs="avc1"', height: 720, width: 1280 }] },
        captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en' }, { languageCode: 'es', name: {} }, {}, { vssId: '.<b>x</b>', languageCode: 'q', name: { simpleText: '<img src=x onerror=alert(1)>' } }] } } });
    }, A);
    await page.button.click();
    assert.match(await page.text(), /Best.*Subtitles/);
    await page.go.click();
    await until(() => starts(page).length === 1, 'the download');
  }));
});
