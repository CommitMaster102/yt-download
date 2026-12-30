// The last page of the setup: it must always say what to do next.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { launch } from './browser.mjs';
import { ROOT, until } from './start.mjs';

const html = fs.readFileSync(path.join(ROOT, 'button', 'setup.html'), 'utf8');
const ORANGE = { browser: 'Brave', name: 'OrangeMonkey', profile: 'Default' };
const AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
let browser;
before(async () => { browser = await launch(); });
after(() => browser.close());

/** state is what the helper answers, and the test may change it at any time */
const on = (state, { brave = true, agent = '', brand = 'Chromium', hash = '' } = {}, run) => async () => {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'], userAgent: `${AGENT} ${agent}`.trim() });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(([isBrave, name]) => {
    if (isBrave) navigator.brave = {};
    Object.defineProperty(navigator, 'userAgentData', { value: { brands: [{ brand: name }] } });
  }, [brave, brand]);
  await page.route('**/*', (r) => {
    const { pathname } = new URL(r.request().url());
    if (pathname.endsWith('/status')) return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ browsers: ['Brave'], ...state }) });
    if (pathname.endsWith('.user.js')) return r.fulfill({ contentType: 'text/plain', body: 'the script' });
    return r.fulfill({ contentType: 'text/html', body: html });
  });
  await page.goto('http://127.0.0.1:47813/setup/x/' + hash);
  const sees = (text) => until(async () => (await page.locator('main').innerText()).includes(text), text);
  const hidden = async (text) => assert.ok(!(await page.locator('main').innerText()).includes(text), `it still says "${text}"`);
  // A click on the link opens the script manager, which a test browser does not have
  const install = () => page.evaluate(() => { const a = document.getElementById('install'); a.addEventListener('click', (e) => e.preventDefault()); a.click(); });
  try { await run({ page, sees, hidden, install }); assert.deepEqual(errors, []); } finally { await context.close(); }
};

describe('setup page', { concurrency: 4 }, () => {
  const fresh = { button: 'no', managers: [] };
  test('without a script manager it first helps to get one, then goes on by itself', on(fresh, {}, async ({ page, sees, hidden }) => {
    await sees('First, get OrangeMonkey');
    await hidden('One last step');
    assert.match(await page.locator('#get').getAttribute('href'), /^https:\/\/chromewebstore\.google\.com\/detail\/orangemonkey\/ekmeppjgajofkpiofbebgcbohbmfldaf$/);
    fresh.managers = [ORANGE];
    await sees('Found OrangeMonkey in Brave (Default).');
    await hidden('First, get OrangeMonkey');
  }));
  test('"I already have one" skips that step', on({ button: 'no', managers: [] }, {}, async ({ page, sees }) => {
    await sees('First, get OrangeMonkey');
    await page.locator('#have').click();
    await sees('One last step');
    await new Promise((r) => setTimeout(r, 1300)); // the next check must not bring it back
    await sees('One last step');
  }));
  for (const [name, browsers, options] of [['when no browser was found', [], {}], ['in a browser it does not know', ['Brave'], { brave: false }], ['when Chrome could also be Vivaldi', ['Chrome', 'Vivaldi'], { brave: false, brand: 'Google Chrome' }]]) {
    test(`never claims that something is missing ${name}`, on({ button: 'no', browsers, managers: [] }, options, async ({ sees, hidden }) => {
      await sees('Add to OrangeMonkey');
      await hidden('First, get OrangeMonkey');
    }));
  }
  test('uses the name of the one you have', on({ button: 'no', managers: [{ browser: 'Brave', name: 'Tampermonkey', profile: 'Profile 1' }] }, {}, async ({ sees, hidden }) => {
    await sees('Add to Tampermonkey');
    await hidden('OrangeMonkey');
  }));
  for (const [name, options, address] of [['Chrome', { brand: 'Google Chrome' }, 'chrome'], ['Edge', { agent: 'Edg/159.0.0.0' }, 'edge'], ['Opera', { agent: 'OPR/140.0.0.0' }, 'opera'], ['Vivaldi', { brand: 'Vivaldi' }, 'vivaldi']]) {
    test(`knows ${name}, and does not count what only Brave has`, on({ button: 'no', browsers: ['Brave', name], managers: [ORANGE] }, { brave: false, ...options }, async ({ page, sees }) => {
      await sees(`${name} has none yet`);
      await sees('You do have OrangeMonkey in Brave (Default).');
      assert.equal(await page.locator('.scheme').first().textContent(), address);
    }));
  }
  const stuck = { button: 'no', managers: [ORANGE] };
  test('gives the reasons when it does not connect, and stops when it does', on(stuck, {}, async ({ page, sees, hidden, install }) => {
    await sees('One last step');
    await hidden('Allow User Scripts');
    await install();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); // coming back from the install page
    await sees('Allow User Scripts is off.');
    await sees('You have OrangeMonkey in Brave (Default).');
    stuck.button = 'yes';
    await sees('Connected.');
    await hidden('Allow User Scripts');
  }));
  const update = { button: 'old', managers: [ORANGE] };
  test('after an update it says to delete a second button', on(update, {}, async ({ sees }) => {
    await sees('Update the button');
    update.button = 'yes';
    await sees('delete the one with the lower version');
  }));
  test('after the Update button of the panel, the question of the script manager opens by itself, once', on({ button: 'old', managers: [] }, { hash: '#update' }, async ({ page, sees, hidden }) => {
    await page.waitForURL('**/YT-Download-Button.user.js'); // until it has loaded, because Chrome cannot go back while it still changes the page
    await page.goBack();
    await sees('Update the button');
    await hidden('First, get OrangeMonkey');
    await new Promise((r) => setTimeout(r, 1300));
    assert.equal(new URL(page.url()).pathname, '/setup/x/', 'without this you could never read what to do when it does not open');
  }));
  test('an old button is updated, not called connected', on({ button: 'old', managers: [ORANGE] }, {}, async ({ sees, hidden }) => {
    await sees('Update the button');
    await hidden('Connected.');
  }));
  test('copies the script', on({ button: 'no', managers: [ORANGE] }, {}, async ({ page, sees }) => {
    await sees('One last step');
    await page.locator('#copy').click();
    await sees('copied');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'the script');
  }));
});
