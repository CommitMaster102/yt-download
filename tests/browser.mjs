// Opens a page in Chrome with the button installed, the way a script manager would, and a stand in for the helper.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { ROOT } from './start.mjs';

export const SCRIPT = (mode = 'link') => fs.readFileSync(path.join(ROOT, 'button', 'button.js'), 'utf8').replaceAll('__KEY__', 'test-key').replaceAll('__MODE__', mode);
// The first of these browsers that is on this computer. CHROME can name another one.
const { env } = process;
const BROWSER = env.CHROME || [
  ...['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe', 'BraveSoftware/Brave-Browser/Application/brave.exe'].flatMap((file) => [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean).map((folder) => path.join(folder, file))),
  ...['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium'].map((name) => `/Applications/${name}.app/Contents/MacOS/${name}`),
  ...['google-chrome', 'microsoft-edge', 'brave-browser', 'chromium'].map((name) => `/usr/bin/${name}`),
].find((file) => fs.existsSync(file));
export const launch = () => chromium.launch({ executablePath: BROWSER, args: ['--no-sandbox'] });

const video = (height, width, vcodec, filesize) => ({ height, width, fps: 25, ext: 'mp4', vcodec, acodec: 'none', filesize });
export const FORMATS = [video(2160, 3840, 'vp9', 910e6), video(2160, 3840, 'av01.0', 490e6), video(1080, 1920, 'avc1', 210e6), video(1080, 1920, 'av01.0', 96e6), video(720, 1280, 'avc1', 90e6),
  { ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', filesize: 5.4e6 }, { ext: 'webm', vcodec: 'none', acodec: 'opus', filesize: 5.1e6 }];
export const found = (id, title, more = {}) => ({ index: '1', info: { id, title, duration: 333, webpage_url: `https://www.youtube.com/watch?v=${id}`, extractor_key: 'Youtube' }, formats: FORMATS, ...more });

// A YouTube like page: the same names the button looks for, and the same rule against writing HTML from scripts
const YOUTUBE = '<title>(3) Song - YouTube</title><body style="margin:0;height:900px"><ytd-masthead style="display:flex;height:56px;justify-content:flex-end"><div id="end" style="display:flex"><div>Create</div></div></ytd-masthead><div id="movie_player"></div>';

/** helper(path, params) returns the answer, or throws like a connection that fails */
export async function open(browser, url, { helper = () => ({ ok: true }), store = {}, mode = 'link', html = YOUTUBE, onLaunch = () => {} } = {}) {
  const context = await browser.newContext({ viewport: { width: 900, height: 800 } });
  const page = await context.newPage();
  Object.assign(page, { errors: [], calls: [], launches: 0 });
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.exposeFunction('__ask', async (address, body) => {
    const where = new URL(address).pathname;
    const params = Object.fromEntries(new URLSearchParams(body));
    page.calls.push({ where, params });
    try { return JSON.stringify(await helper(where, params)); } catch { return ''; }
  });
  await page.exposeFunction('__launched', () => { page.launches++; onLaunch(); });
  await page.addInitScript((start) => {
    const saved = start;
    window.__saved = saved;
    window.GM_getValue = (k, d) => (k in saved ? saved[k] : d);
    window.GM_setValue = (k, v) => { saved[k] = v; };
    window.__tabs = [];
    window.GM_openInTab = (address, how) => { window.__tabs.push([address, how.active]); };
    window.GM_registerMenuCommand = (name, run) => { window.__menu = run; };
    window.GM_xmlhttpRequest = (d) => {
      let over = false;
      const timer = setTimeout(() => { over = true; d.ontimeout(); }, d.timeout);
      window.__ask(d.url, d.data).then((text) => { if (over) return; clearTimeout(timer); text ? d.onload({ status: 200, responseText: text }) : d.onerror(); });
    };
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function () { return attach.call(this, { mode: 'open' }); }; // so the tests can look inside
    const click = HTMLElement.prototype.click;
    HTMLElement.prototype.click = function () { if (String(this.href).startsWith('ytdl:')) window.__launched(); else click.call(this); };
  }, store);
  await page.addInitScript(SCRIPT(mode));
  await page.route('**/*', (r) => (r.request().resourceType() === 'document'
    ? r.fulfill({ contentType: 'text/html', headers: { 'content-security-policy': "require-trusted-types-for 'script'" }, body: html }) : r.abort()));
  await page.goto(url);
  const root = page.locator('#yt-download-button');
  return Object.assign(page, {
    root,
    button: root.locator('.main'),
    panel: root.locator('.panel'),
    go: root.locator('.go'),
    other: root.locator('.other'),
    link: root.locator('.head .link'),
    parts: root.locator('.part .chip'),
    gear: root.locator('.tools .round'),
    back: root.locator('.prefs .round'),
    option: (text) => root.locator('.opt', { hasText: text }),
    slice: root.locator('.slice'),
    news: root.locator('.news'),
    times: root.locator('.time'),
    chip: (text) => root.locator('.chips .chip', { hasText: text }),
    text: async () => (await root.locator('.panel').innerText()).replace(/\n+/g, ' | '),
    move: (to) => page.evaluate((u) => history.pushState({}, '', u), to),
    close: () => context.close(),
  });
}
