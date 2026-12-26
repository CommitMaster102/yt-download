// The last page of the setup: it must always say what to do next.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { launch } from './browser.mjs';
import { ROOT, until } from './start.mjs';

const html = fs.readFileSync(path.join(ROOT, 'button', 'setup.html'), 'utf8');
const ORANGE = { name: 'OrangeMonkey', profile: 'Default' };
let browser;
before(async () => { browser = await launch(); });
after(() => browser.close());

/** state is what the helper answers, and the test may change it at any time */
const on = (state, { brave = true } = {}, run) => async () => {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  if (brave) await page.addInitScript(() => { navigator.brave = {}; });
  await page.route('**/*', (r) => {
    const { pathname } = new URL(r.request().url());
    if (pathname.endsWith('/status')) return r.fulfill({ contentType: 'application/json', body: JSON.stringify(state) });
    if (pathname.endsWith('.user.js')) return r.fulfill({ contentType: 'text/plain', body: 'the script' });
    return r.fulfill({ contentType: 'text/html', body: html });
  });
  await page.goto('http://127.0.0.1:47813/setup/x/');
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
    await sees('Found OrangeMonkey in Default.');
    await hidden('First, get OrangeMonkey');
  }));
  test('"I already have one" skips that step', on({ button: 'no', managers: [] }, {}, async ({ page, sees }) => {
    await sees('First, get OrangeMonkey');
    await page.locator('#have').click();
    await sees('One last step');
    await new Promise((r) => setTimeout(r, 1300)); // the next check must not bring it back
    await sees('One last step');
  }));
  for (const [name, managers, options] of [['when Brave was not found', null, {}], ['in another browser', [], { brave: false }]]) {
    test(`never claims that something is missing ${name}`, on({ button: 'no', managers }, options, async ({ sees, hidden }) => {
      await sees('Add to OrangeMonkey');
      await hidden('First, get OrangeMonkey');
    }));
  }
  test('uses the name of the one you have', on({ button: 'no', managers: [{ name: 'Tampermonkey', profile: 'Profile 1' }] }, {}, async ({ sees, hidden }) => {
    await sees('Add to Tampermonkey');
    await hidden('OrangeMonkey');
  }));
  const stuck = { button: 'no', managers: [ORANGE] };
  test('gives the reasons when it does not connect, and stops when it does', on(stuck, {}, async ({ page, sees, hidden, install }) => {
    await sees('One last step');
    await hidden('Allow User Scripts');
    await install();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); // coming back from the install page
    await sees('Allow User Scripts is off.');
    await sees('Brave has OrangeMonkey in Default.');
    stuck.button = 'yes';
    await sees('Connected.');
    await hidden('Allow User Scripts');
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
