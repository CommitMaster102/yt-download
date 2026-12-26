// The button and its panel, in a real Chrome. The helper is a stand in, so slow and broken answers can be tested too.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { found, launch, open } from './browser.mjs';
import { until } from './start.mjs';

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
const starts = (page) => page.calls.filter((c) => c.where === '/start').map((c) => c.params);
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
    await sleep(80);
    await page.move('/watch?v=' + B);
    await until(async () => !(await page.panel.isVisible()), 'the panel to close');
    await page.button.click();
    await shows(page, 'Title B');
    await sleep(1000);
    const text = await page.text();
    assert.ok(text.includes('Title B') && !text.includes('Title A'), text);
  }));
  test('41 fast clicks end open and correct', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.waitFor();
    for (let i = 0; i < 41; i++) await page.button.click();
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
    await shows(page, 'Title A');
    await sleep(200);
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
    await shows(page, 'Always allow');
  }));
  test('on Mac and Linux it never opens a link', on(WATCH + A, { mode: 'socket', helper: () => { throw new Error(); } }, async (page) => {
    await page.button.click();
    await shows(page, 'Run setup.sh again');
    assert.equal(page.launches, 0);
  }));
  test('a double click downloads once', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.click();
    await shows(page, 'Title A');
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
  test('of the previous video are never shown', on(WATCH + A, { helper: youtube({ [A]: 3000 }) }, async (page) => {
    await player(page, B);
    await page.button.click();
    assert.doesNotMatch(await page.text(), /4K/);
  }));
  test('the text says what you give up', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.click();
    await shows(page, 'Best (4K)');
    const trade = page.root.locator('.trade');
    for (const [chips, expected] of [[['Best', 'H.264'], /no H.264 at this size.*converts the VP9/], [['1080p'], /already has H.264/], [['H.265'], /converts the H.264 version/], [['Smaller'], /AV1 \+ Opus/], [['MP3'], /loses a little quality/], [['Original'], /Opus sound, copied/]]) {
      for (const c of chips) await page.chip(c).first().click();
      assert.match(await trade.innerText(), expected, chips.join());
    }
  }));
  test('the choice is sent and remembered', on(WATCH + A, { helper: youtube() }, async (page) => {
    await page.button.click();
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
  test('private lists are not offered', on(`${WATCH}${A}&list=WL&index=1`, { helper: youtube() }, async (page) => {
    await page.button.click();
    await shows(page, 'Title A');
    assert.ok(!(await page.link.isVisible()));
  }));
});

test('the script never writes HTML, which YouTube forbids', on(WATCH + A, { helper: youtube() }, async (page) => {
  await page.button.click(); // the page's own rule turns any HTML writing into an error
  await shows(page, 'Title A');
}));
