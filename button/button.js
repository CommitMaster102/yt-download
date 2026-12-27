// ==UserScript==
// @name         YT Download Button
// @namespace    CommitMaster102
// @version      3.3.1
// @description  Download videos and music from YouTube and most other sites, inside the page. Uses yt-dlp on your own PC.
// @match        *://*/*
// @icon         data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2048%2048%22%3E%3Cdefs%3E%3ClinearGradient%20id%3D%22g%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%221%22%20y2%3D%221%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%237c5cff%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%2319c8b9%22%2F%3E%3C%2FlinearGradient%3E%3C%2Fdefs%3E%3Crect%20x%3D%222%22%20y%3D%222%22%20width%3D%2244%22%20height%3D%2244%22%20rx%3D%2213%22%20fill%3D%22url%28%23g%29%22%2F%3E%3Cpath%20d%3D%22M24%2011v17M16.5%2021.5%2024%2029l7.5-7.5M13%2031v3.5a2.5%202.5%200%200%200%202.5%202.5h17a2.5%202.5%200%200%200%202.5-2.5V31%22%20fill%3D%22none%22%20stroke%3D%22%23fff%22%20stroke-width%3D%224%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%3C%2Fsvg%3E
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      127.0.0.1
// @noframes
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const BASE = 'http://127.0.0.1:47813';
  const KEY = '__KEY__';
  const VERSION = '3.3.1'; // same as above, so the setup page can tell an old button from the new one
  // On Mac and Linux the system starts the helper when we connect. On Windows a ytdl: link starts it.
  const SOCKET = '__MODE__' === 'socket';
  const HOST = location.hostname;
  const YT = HOST === 'www.youtube.com' || HOST === 'music.youtube.com';

  // Until you need it, this script is only the few listeners at the bottom.
  // The whole panel below is built the first time a button must appear.
  let ui = null;
  const getUi = () => ui || (ui = buildUi());

  // Opening the helper is not leaving the page, so skip the "Leave site?" box while doing it.
  let opening = false;
  window.addEventListener('beforeunload', (e) => { if (opening) e.stopImmediatePropagation(); }, true);

  // ---------- talking to the helper ----------

  function api(path, params, timeout) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST', url: BASE + path, timeout: timeout || 10000,
        headers: { 'X-Key': KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
        data: new URLSearchParams(params || {}).toString(),
        onload: (r) => {
          if (r.status === 403) return reject(new Error('The helper has a different key. Run the setup file again.'));
          try {
            const j = JSON.parse(r.responseText);
            j.ok ? resolve(j) : reject(new Error(j.error || 'Unknown error'));
          } catch (e) { reject(new Error('The helper gave a strange answer')); }
        },
        onerror: () => reject(new Error('The helper is not running')),
        ontimeout: () => reject(new Error('The helper did not answer')),
      });
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let lastSeen = 0;
  let starting = null;

  const ping = (timeout) => api('/ping', { version: VERSION }, timeout).then(() => { lastSeen = Date.now(); });

  // Every caller shares the same start, so two clicks can never open two helpers.
  function ready(launch, onWait) {
    if (Date.now() - lastSeen < 5000) return Promise.resolve();
    if (starting) return starting;
    starting = (async () => {
      if (SOCKET) return ping(15000).catch((e) => { throw /key/.test(e.message) ? e : new Error('The helper did not answer. Run setup.sh again.'); });
      try { return await ping(600); } catch (e) { if (/key/.test(e.message)) throw e; }
      launch();
      const hint = setTimeout(onWait, 1200);
      try {
        for (const end = Date.now() + 45000; Date.now() < end;) {
          await sleep(150);
          try { return await ping(600); } catch (e) { if (/key/.test(e.message)) throw e; }
        }
        throw new Error('The helper did not start. If you have not done it yet, run the setup file.');
      } finally { clearTimeout(hint); }
    })().finally(() => { starting = null; });
    return starting;
  }

  // ---------- finding videos ----------

  const EMBED = /^https?:\/\/([^/]+\.)?(youtube(-nocookie)?\.com\/embed\/|player\.vimeo\.com\/video\/|dailymotion\.com\/embed|geo\.dailymotion\.com|streamable\.com\/|player\.twitch\.tv|clips\.twitch\.tv\/embed|rumble\.com\/embed|odysee\.com\/\$\/embed|tiktok\.com\/(embed|player)|facebook\.com\/plugins\/video|fast\.wistia\.(net|com)\/embed|players\.brightcove\.net|w\.soundcloud\.com\/player|bandcamp\.com\/EmbeddedPlayer|platform\.twitter\.com\/embed)/i;
  const POST = /\/(status|reel|reels|p|tv|video|videos|watch|shorts|clip|comments|post|posts)\/[^/?#]+/i;
  const ID = /^[\w-]{11}$/;
  const plain = (u) => { try { const x = new URL(u, location.href); return x.host.replace(/^www\./, '') + x.pathname.replace(/\/$/, '') + (x.searchParams.get('v') || ''); } catch (e) { return u; } };

  function youTube() {
    const u = new URL(location.href);
    const m = u.pathname.match(/^\/(?:shorts|live)\/([^/]+)/);
    const id = m ? m[1] : u.pathname === '/watch' ? u.searchParams.get('v') : null;
    let list = u.searchParams.get('list');
    if (!/^[\w-]{2,64}$/.test(list || '') || list === 'WL' || list === 'LL') list = null; // private lists need your login
    if (id && ID.test(id)) {
      return { url: `https://www.youtube.com/watch?v=${id}`, thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
        list: list && `https://www.youtube.com/watch?v=${id}&list=${list}`, mix: /^RD/.test(list || '') };
    }
    return list && u.pathname === '/playlist' ? { list: `https://www.youtube.com/playlist?list=${list}` } : null;
  }

  // YouTube's own page already holds every format and size, so the list can show without asking anyone.
  function formatsInPage(id) {
    let r = null;
    try {
      const w = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
      r = w.document.getElementById('movie_player').getPlayerResponse();
    } catch (e) { /* this script manager keeps us apart from the page */ }
    if (!r || !r.videoDetails || r.videoDetails.videoId !== id) {
      r = null;
      for (const s of document.scripts) {
        const t = s.textContent;
        if (!t.startsWith('var ytInitialPlayerResponse')) continue;
        const end = t.indexOf('};var ');
        try { r = JSON.parse(t.slice(t.indexOf('{'), end < 0 ? t.lastIndexOf('}') + 1 : end + 1)); } catch (e) { r = null; }
        break;
      }
      if (!r || !r.videoDetails || r.videoDetails.videoId !== id) return null;
    }
    const dur = +r.videoDetails.lengthSeconds || 0;
    const formats = [];
    for (const f of (r.streamingData || {}).adaptiveFormats || []) {
      const m = /^(video|audio)\/(\w+); codecs="([^"]+)"/.exec(f.mimeType || '');
      if (!m || f.isDrc || (f.audioTrack && !f.audioTrack.audioIsDefault)) continue;
      const video = m[1] === 'video';
      formats.push({ height: f.height, width: f.width, fps: f.fps, ext: !video && m[2] === 'mp4' ? 'm4a' : m[2], vcodec: video ? m[3] : 'none', acodec: video ? 'none' : m[3],
        filesize: +f.contentLength || Math.round((f.averageBitrate || f.bitrate || 0) * dur / 8) });
    }
    return formats.length ? { dur, formats } : null;
  }

  // The queue exactly as you see it, with the songs before the current one. YouTube builds a mix again
  // for everyone who asks, starting at the current song, so only your open page knows the earlier ones.
  function queueInPage() {
    const now = new URL(location.href).searchParams;
    const list = now.get('list');
    const found = new Map();
    for (const a of document.querySelectorAll('a[href*="list="][href*="index="]')) {
      const q = new URL(a.href, location.href).searchParams;
      const id = q.get('v');
      if (q.get('list') !== list || !ID.test(id || '')) continue;
      const at = +q.get('index');
      const heading = a.querySelector('#video-title, h4, h3');
      const title = heading ? heading.textContent.replace(/\s+/g, ' ').trim() : '';
      const time = ((a.textContent || '').match(/(?:^|\s)((?:\d+:)?\d{1,2}:\d{2})(?=\s|$)/) || [])[1];
      const old = found.get(id);
      if (old && (old.title || !title)) continue; // each song has two links, and only one has the title
      found.set(id, { at, title: title || id, dur: time ? time.split(':').reduce((t, n) => t * 60 + +n, 0) : 0,
        url: `https://www.youtube.com/watch?v=${id}`, thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, now: id === now.get('v') });
    }
    return [...found.values()].sort((a, b) => a.at - b.at);
  }

  // The post a video belongs to, for feeds like X, Instagram or Reddit.
  function postOf(video) {
    for (let n = video.parentElement, i = 0; n && i < 14; n = n.parentElement, i++) {
      if (n.querySelectorAll('video').length > 1) return null;
      for (const a of n.querySelectorAll('a[href]')) {
        if (a.host === location.host && POST.test(a.pathname)) {
          const post = a.pathname.match(/^.*?\/(?:status|reel|reels|p|tv|video|videos|watch|shorts|clip|comments|post|posts)\/[^/?#]+/i)[0];
          return { url: a.origin + post, text: (n.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 90) };
        }
      }
    }
    return null;
  }

  function onScreen(n) {
    const r = n.getBoundingClientRect();
    return Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
  }

  // Runs only when you open the panel.
  function videosInPage() {
    const yt = YT && youTube();
    if (yt) return yt.url ? [{ ...formatsInPage(new URL(yt.url).searchParams.get('v')), url: yt.url, thumb: yt.thumb, title: document.title.replace(/^\(\d+\)\s*/, '').replace(/ - YouTube( Music)?$/, '') }] : [];
    const found = new Map();
    for (const n of document.querySelectorAll('video,iframe[src]')) {
      const box = n.getBoundingClientRect();
      let item = null;
      if (n.tagName === 'IFRAME') {
        if (EMBED.test(n.src)) item = { url: n.src, title: n.title || new URL(n.src).hostname };
      } else if (box.width >= 120) {
        const post = postOf(n);
        const src = n.currentSrc || (n.querySelector('source') || {}).src || '';
        if (post) item = { url: post.url, title: post.text || post.url };
        else if (/^https?:/.test(src)) item = { url: src, title: n.title || n.getAttribute('aria-label') || document.title };
        if (item) { item.thumb = n.poster; item.dur = n.duration; item.media = src; item.post = !!post; }
      }
      if (!item || found.has(plain(item.url))) continue;
      item.el = n;
      item.rank = onScreen(n) * (n.paused === false ? 4 : 1);
      found.set(plain(item.url), item);
    }
    return [...found.values()];
  }

  // ---------- the panel ----------

  function buildUi() {
    const SVG = 'http://www.w3.org/2000/svg';
    const svg = (tag, attrs, ...kids) => {
      const n = document.createElementNS(SVG, tag);
      for (const k in attrs) n.setAttribute(k, attrs[k]);
      n.append(...kids);
      return n;
    };
    // YouTube blocks innerHTML, so every element is built by hand.
    const el = (tag, props, ...kids) => {
      const n = Object.assign(document.createElement(tag), props);
      n.append(...kids.filter((k) => k != null));
      return n;
    };

    const CSS = `
      :host{all:initial;position:relative;display:inline-flex;align-items:center;margin:0 6px;font:400 13px/1.4 Roboto,system-ui,Arial,sans-serif;color:#f1f1f1;color-scheme:dark}
      :host([hidden]){display:none}
      :host(.float){position:fixed;right:18px;bottom:18px;margin:0;z-index:2147483600}
      *{box-sizing:border-box}
      [hidden]{display:none!important}
      button{all:unset;box-sizing:border-box;cursor:pointer}
      button:focus-visible,input:focus-visible{outline:2px solid #19c8b9;outline-offset:2px}
      button[disabled]{opacity:.45;cursor:default}
      .main{width:40px;height:40px;display:grid;place-items:center;border-radius:50%;position:relative}
      .main:hover,.main[aria-expanded=true]{background:rgba(128,128,128,.25)}
      :host(.float) .main{background:#212121;box-shadow:0 2px 10px rgba(0,0,0,.4);width:46px;height:46px}
      .ring{position:absolute;inset:0;width:100%;height:100%;transform:rotate(-90deg);pointer-events:none}
      .ring circle{fill:none;stroke:#19c8b9;stroke-width:3;stroke-linecap:round;stroke-dasharray:0 100;transition:stroke-dasharray .25s linear}
      .panel{position:absolute;top:48px;right:0;width:380px;max-width:calc(100vw - 24px);max-height:min(720px,calc(100vh - 80px));display:flex;flex-direction:column;border-radius:14px;background:#1f1f1f;box-shadow:0 10px 36px rgba(0,0,0,.55);z-index:2147483600;overflow:hidden}
      :host(.float) .panel{top:auto;bottom:56px}
      .panel[hidden]{display:none}
      .head{display:flex;align-items:center;justify-content:space-between;padding:12px 14px 8px;font-weight:500;font-size:14px}
      .ver{margin-left:8px;color:#aaa;font-size:12px;font-weight:400}
      .link{color:#6fd9cf;font-size:12px;font-weight:400}.link:hover{text-decoration:underline}
      .part{padding:0 14px 8px}
      .now{color:#6fd9cf}
      .scroll{overflow-y:auto;overscroll-behavior:contain;min-height:0}
      .row{display:flex;gap:10px;align-items:center;padding:7px 14px;cursor:pointer}
      .row:hover{background:#2b2b2b}
      .row input{accent-color:#19c8b9;width:16px;height:16px;margin:0;flex:none;cursor:pointer}
      .thumb{width:72px;height:41px;border-radius:6px;object-fit:cover;background:#383838;flex:none}
      .text{min-width:0;flex:1}
      .name{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
      .sub{color:#aaa;font-size:12px;font-variant-numeric:tabular-nums}
      .note{padding:4px 14px 10px;color:#bbb}
      .note.bad{color:#ff9c8f}
      .spin{display:inline-block;width:12px;height:12px;margin-right:8px;vertical-align:-1px;border-radius:50%;border:2px solid #555;border-top-color:#19c8b9;animation:s .8s linear infinite}
      @keyframes s{to{transform:rotate(1turn)}}
      @media (prefers-reduced-motion:reduce){.spin{animation-duration:3s}}
      .chips{padding:4px 14px 8px}.group{margin-top:8px}.set{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}.trade{margin-top:10px;min-height:36px;color:#ccc}
      .chip{padding:4px 9px;border-radius:9px;background:#333;text-align:center;min-width:52px}
      .chip:hover{background:#3f3f3f}
      .chip[aria-pressed=true]{background:#19c8b9;color:#062523}
      .chip small{display:block;font-size:11px;opacity:.75}
      .go{display:block;margin:4px 14px 12px;padding:10px;border-radius:10px;background:#7c5cff;color:#fff;text-align:center;font-weight:500;font-size:14px}
      .go:hover{background:#8d70ff}
      .jobs{border-top:1px solid #333;flex:none;max-height:230px;overflow-y:auto}
      .jobs:empty{display:none}
      .job{padding:9px 14px}
      .top{display:flex;gap:8px;align-items:baseline}
      .top .name{-webkit-line-clamp:1;flex:1}
      .bar{height:5px;border-radius:3px;background:#3a3a3a;overflow:hidden;margin:6px 0 4px}
      .bar i{display:block;height:100%;width:100%;transform-origin:0;background:#19c8b9;transition:transform .25s linear}
      .bar.busy i{width:35%;transform:none!important;animation:b 1.1s ease-in-out infinite}
      @keyframes b{from{margin-left:-35%}to{margin-left:100%}}
      .foot{padding:8px 14px;border-top:1px solid #333;display:flex;justify-content:space-between}`;

    const host = el('div', { id: 'yt-download-button', hidden: true });
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    root.adoptedStyleSheets = [sheet];

    const circle = svg('circle', { cx: 18, cy: 18, r: 15.9155 });
    circle.style.display = 'none';
    const main = el('button', { type: 'button', className: 'main', title: 'Download' },
      svg('svg', { viewBox: '0 0 48 48', width: 26, height: 26, 'aria-hidden': 'true' },
        svg('defs', {}, svg('linearGradient', { id: 'g', x1: 0, y1: 0, x2: 1, y2: 1 },
          svg('stop', { offset: 0, 'stop-color': '#7c5cff' }), svg('stop', { offset: 1, 'stop-color': '#19c8b9' }))),
        svg('rect', { x: 2, y: 2, width: 44, height: 44, rx: 13, fill: 'url(#g)' }),
        svg('path', { d: 'M24 11v17M16.5 21.5 24 29l7.5-7.5M13 31v3.5a2.5 2.5 0 0 0 2.5 2.5h17a2.5 2.5 0 0 0 2.5-2.5V31',
          fill: 'none', stroke: '#fff', 'stroke-width': 4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })),
      svg('svg', { class: 'ring', viewBox: '0 0 36 36', 'aria-hidden': 'true' }, circle));
    main.setAttribute('aria-label', 'Download');
    main.setAttribute('aria-expanded', 'false');

    const count = el('span');
    const listLink = el('button', { type: 'button', className: 'link', hidden: true });
    const rows = el('div');
    const part = el('div', { className: 'part', hidden: true });
    const note = el('div', { className: 'note' });
    const chips = el('div', { className: 'chips' });
    const go = el('button', { type: 'button', className: 'go' });
    const jobBox = el('div', { className: 'jobs' });
    const clear = el('button', { type: 'button', className: 'link', textContent: 'Clear finished' });
    const hide = el('button', { type: 'button', className: 'link', textContent: 'Hide on this site' });
    hide.hidden = YT;
    const scroller = el('div', { className: 'scroll' }, rows, note);
    const panel = el('div', { className: 'panel', hidden: true },
      el('div', { className: 'head' }, el('div', {}, count, el('span', { className: 'ver', textContent: 'ver: ' + VERSION })), listLink), part,
      scroller, chips, go, jobBox,
      el('div', { className: 'foot' }, clear, hide));
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Download');
    const frame = el('div'); // outline over the video a row belongs to
    Object.assign(frame.style, { position: 'fixed', border: '3px solid #19c8b9', borderRadius: '8px', pointerEvents: 'none', display: 'none', zIndex: 2147483599 });
    root.append(main, panel, frame);

    const launcher = el('a', { href: 'ytdl:start' });
    launcher.hidden = true;
    root.append(launcher);
    function launch() {
      opening = true;
      setTimeout(() => { opening = false; }, 1500);
      launcher.click();
    }

    // ---------- state ----------
    // `visit` changes when the panel opens or the page changes. An answer that belongs
    // to an older visit is thrown away, so a slow site cannot overwrite the new video.
    let visit = 0;
    let items = [];
    let chosen = new Set();
    let touched = false;
    let busy = '';
    let problem = '';
    let format = String(GM_getValue('format', 'best'));
    const FORCED = { h264: 'H.264', h265: 'H.265', av1: 'AV1' };
    const SOUNDS = ['sound', 'm4a', 'mp3', 'opus', 'flac', 'wav'];
    let style = String(GM_getValue('style', 'small'));
    if (style !== 'plays' && !FORCED[style]) style = 'small';
    let jobs = [];
    let polling = false;
    const idOf = (i) => plain(i.url) + '#' + (i.index || '');

    // Which part of a queue to take. `cut` is where the current song is.
    let queue = String(GM_getValue('queue', 'after'));
    const parts = () => {
      const cut = items.findIndex((i) => i.now);
      return cut < 0 ? null : { before: items.slice(0, cut), after: items.slice(cut), all: items };
    };
    function takePart(name) {
      const p = parts();
      const take = !p ? items : p[name] && p[name].length ? p[name] : p.after;
      chosen = new Set(take.map(idOf));
    }

    const TIERS = [144, 240, 360, 480, 720, 1080, 1440, 2160, 4320];
    const tier = (f) => {
      const r = Math.min(f.height || 0, f.width || f.height || 0);
      return r ? TIERS.find((t) => t >= r * 0.97) || 4320 : 0;
    };
    const sizeOf = (f) => f.filesize || f.filesize_approx || 0;
    const has = (c) => c && c !== 'none';
    const mb = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e7 ? Math.round(b / 1e6) + ' MB' : (b / 1e6).toFixed(1) + ' MB');
    const secs = (s) => (s < 10 ? s.toFixed(1) + ' s' : s < 90 ? Math.round(s) + ' s' : Math.floor(s / 60) + ' min ' + Math.round(s % 60) + ' s');
    const clock = (s) => { s = Math.round(s); const m = Math.floor(s / 60) % 60; const h = Math.floor(s / 3600); return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };

    const rank = { small: [/^av0?1/, /^vp0?9/, /^(hev|hvc|h265)/, /^(avc|h264)/], plays: [/^(avc|h264)/, /^(hev|hvc|h265)/, /^vp0?9/, /^av0?1/] };
    rank.h264 = rank.plays;
    rank.h265 = [rank.plays[1], rank.plays[0], rank.plays[2], rank.plays[3]];
    rank.av1 = rank.small;
    const codecName = (c) => (/^av0?1/.test(c) ? 'AV1' : /^vp0?9/.test(c) ? 'VP9' : /^(hev|hvc|h265)/.test(c) ? 'H.265' : /^(avc|h264)/.test(c) ? 'H.264' : /^opus/.test(c) ? 'Opus' : /^mp4a/.test(c) ? 'AAC' : '');
    const biggest = (list) => list.reduce((a, f) => (!a || sizeOf(f) > sizeOf(a) ? f : a), null);

    // Which of the site's own files the helper will take. Same order as the helper: size, fps, codec.
    function pick(item, fmt, kind) {
      const all = item.formats || [];
      const sounds = all.filter((f) => has(f.acodec) && !has(f.vcodec));
      const aac = sounds.filter((f) => f.ext === 'm4a');
      const opus = sounds.filter((f) => /^opus/.test(f.acodec));
      if (fmt === 'm4a') return { sound: biggest(aac.length ? aac : sounds) };
      if (fmt === 'sound' || fmt === 'opus') return { sound: biggest(opus.length ? opus : sounds) };
      if (SOUNDS.includes(fmt)) return { sound: biggest(sounds) };
      const top = Math.max(0, ...all.map(tier).filter((t) => fmt === 'best' || t <= +fmt));
      let same = all.filter((f) => top && tier(f) === top && f.vcodec !== 'none');
      const fps = Math.max(0, ...same.map((f) => f.fps || 0));
      same = same.filter((f) => (f.fps || 0) === fps);
      const codec = rank[kind].find((r) => same.some((f) => r.test(f.vcodec || '')));
      const video = biggest(codec ? same.filter((f) => codec.test(f.vcodec || '')) : same);
      const first = kind === 'small' || kind === 'av1' ? opus : aac;
      return { video, sound: video && has(video.acodec) ? null : biggest(first.length ? first : sounds) };
    }

    // The size of one item in one format, or 0 when the site does not say.
    function estimate(item, fmt, kind) {
      const p = pick(item, fmt, kind);
      const perSecond = { mp3: 30600, flac: 115000, wav: 192000 }[fmt]; // converted, so it depends only on the length
      if (perSecond) return (item.dur || 0) * perSecond;
      if (fmt === 'opus' && p.sound && !/^opus/.test(p.sound.acodec)) return (item.dur || 0) * 20000;
      if (p.video && FORCED[kind] && codecName(p.video.vcodec || '') !== FORCED[kind]) return 0; // nobody knows before converting
      if (p.video === undefined) return p.sound ? sizeOf(p.sound) : 0;
      return p.video && sizeOf(p.video) ? sizeOf(p.video) + (p.sound ? sizeOf(p.sound) : 0) : 0;
    }

    // One plain sentence about what you get and what you give up.
    function tradeOff(item, fmt, kind) {
      const p = item ? pick(item, fmt, kind) : {};
      const v = p.video && codecName(p.video.vcodec || '');
      const a = codecName((p.sound || p.video || {}).acodec || '');
      if (fmt === 'mp3') return 'MP3. Plays on anything, even old devices. It must be converted, so it is slower and loses a little quality.';
      if (fmt === 'm4a') return a && a !== 'AAC' ? 'M4A. This site has no AAC sound, so it will be converted.' : 'AAC sound in .m4a. Good for iPhone, cars and TVs. Copied as it is when the site has it.';
      if (fmt === 'sound') return `${a || 'The site\'s own'} sound, copied as it is. Best quality and fastest. Some cars and old devices cannot play Opus.`;
      if (fmt === 'opus') return a === 'Opus' ? 'The site already has Opus, so it is copied without loss.' : 'Opus. Small and good. Converted only if the site does not have it.';
      if (fmt === 'flac') return 'FLAC. Much bigger and does not sound better, because the site already compressed it. Useful for editing.';
      if (fmt === 'wav') return 'WAV. The biggest, and does not sound better. Only for programs that need it.';
      if (FORCED[kind]) {
        if (!v) return `${FORCED[kind]}. If the site does not have it, it is converted on your PC after the download.`;
        if (v === FORCED[kind]) return `The site already has ${v}, so the picture is copied without loss.`;
        return `The site has no ${FORCED[kind]} at this size, so your PC converts the ${v} version. ${kind === 'h264' ? 'Plays everywhere, but the file is usually bigger.' : v === 'H.264' ? 'Usually a smaller file.' : 'The file can get bigger.'} Takes longer and loses a little quality.`;
      }
      const got = v ? `${v}${a ? ' + ' + a : ''}. ` : '';
      if (kind === 'small') return got + (v === 'H.264' ? 'This is all the site has at this size, so it plays everywhere too.' : 'Same quality in less space. Plays in your browser and VLC. Old TVs and phones may not play it.');
      return got + (v && v !== 'H.264' ? 'The site has no H.264 at this size, so old devices may not play it. 1080p or lower is safer.' : 'Plays on almost everything. The file is bigger.');
    }

    function draw() {
      const picked = items.filter((i) => chosen.has(idOf(i)));
      count.textContent = items.length > 1 ? `${items.length} videos, ${picked.length} selected` : items.length ? 'Download' : busy ? 'Looking for videos' : 'No video found';

      const yt = YT && youTube();
      listLink.hidden = !(yt && yt.list && yt.url && items.length < 2) && items.length < 2;
      listLink.textContent = items.length > 1 ? (picked.length === items.length ? 'Select none' : 'Select all') : 'Choose from the queue';

      const p = items.length > 1 && parts();
      part.hidden = !p;
      if (p) {
        part.replaceChildren(el('div', { className: 'set' }, ...[['before', 'Before this one'], ['after', 'This one and after'], ['all', 'All']].map(([k, label]) => {
          const c = el('button', { type: 'button', className: 'chip', textContent: `${label} (${p[k].length})`, disabled: !p[k].length });
          c.setAttribute('aria-pressed', String(p[k].length > 0 && chosen.size === p[k].length && p[k].every((i) => chosen.has(idOf(i)))));
          c.addEventListener('click', () => { touched = true; queue = k; GM_setValue('queue', k); takePart(k); draw(); });
          return c;
        })));
      }

      rows.replaceChildren(...items.map((item) => {
        const box = el('input', { type: 'checkbox', checked: chosen.has(idOf(item)) });
        box.hidden = items.length < 2;
        box.addEventListener('change', () => { touched = true; box.checked ? chosen.add(idOf(item)) : chosen.delete(idOf(item)); draw(); });
        let img;
        if (!item.thumb && item.el && item.el.readyState >= 2) { // no picture from the site, so use the current frame
          img = el('canvas', { className: 'thumb', width: 144, height: 82 });
          img.getContext('2d').drawImage(item.el, 0, 0, 144, 82);
        } else {
          img = el(item.thumb ? 'img' : 'div', { className: 'thumb' });
          if (item.thumb) {
            img.addEventListener('error', () => { img.style.visibility = 'hidden'; });
            Object.assign(img, { alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', src: item.thumb });
          }
        }
        const row = el('label', { className: 'row' }, box, img, el('div', { className: 'text' },
          el('div', { className: 'name', textContent: item.title || item.url }),
          el('div', { className: 'sub' }, item.now ? el('span', { className: 'now', textContent: 'Playing now ' }) : null, [item.dur > 0 && isFinite(item.dur) && clock(item.dur), item.site].filter(Boolean).join(' \u00b7 '))));
        row.addEventListener('pointerenter', () => {
          if (!item.el || !item.el.isConnected || items.length < 2) return;
          const r = item.el.getBoundingClientRect();
          Object.assign(frame.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
        });
        row.addEventListener('pointerleave', () => { frame.style.display = 'none'; });
        return row;
      }));

      note.className = 'note' + (problem ? ' bad' : '');
      note.replaceChildren(...(problem ? [problem] : busy ? [el('span', { className: 'spin' }), busy] : []));
      note.hidden = !problem && !busy;

      const known = picked.filter((i) => i.formats && i.formats.length);
      const tiers = known.length && known.length === picked.length ? new Set(known.flatMap((i) => i.formats.map(tier))) : null;
      const top = tiers ? Math.max(...tiers) : 0;
      const options = ['best', '2160', '1440', '1080', '720', '480'].filter((o) => o === 'best' || (top ? tiers.has(+o) && +o !== top : o === '1080' || o === '720'));
      const shown = [...options, ...SOUNDS];
      const active = shown.includes(format) ? format : 'best';
      const speed = +GM_getValue('speed', 0);
      const total = (o, k) => (picked.length && picked.every((i) => estimate(i, o, k)) ? picked.reduce((a, i) => a + estimate(i, o, k), 0) : 0);
      const cost = (t) => (t ? el('small', { textContent: mb(t) + (speed ? ', ~' + Math.max(1, Math.round(t / speed)).toLocaleString() + ' s' : '') }) : null);
      const chip = (label, on, size, set) => {
        const c = el('button', { type: 'button', className: 'chip' }, label, cost(size));
        c.setAttribute('aria-pressed', String(on));
        c.addEventListener('click', () => { set(); draw(); });
        return c;
      };
      const label = (o) => ({ best: top ? `Best (${top === 2160 ? '4K' : top === 4320 ? '8K' : top + 'p'})` : 'Best', sound: 'Original', m4a: 'M4A', mp3: 'MP3', opus: 'Opus', flac: 'FLAC', wav: 'WAV', 2160: '4K' }[o] || o + 'p');
      const row = (title, list) => el('div', { className: 'group' }, el('div', { className: 'sub', textContent: title }), el('div', { className: 'set' }, ...list));
      const make = (o) => chip(label(o), o === active, total(o, style), () => { format = o; GM_setValue('format', o); });
      const isSound = SOUNDS.includes(active);
      const kinds = (list) => list.map(([k, text]) => chip(text, k === style, total(active, k), () => { style = k; GM_setValue('style', k); }));
      chips.replaceChildren(row('Video', options.map(make)), row('Only sound', SOUNDS.map(make)),
        isSound ? '' : row('File type', kinds([['small', 'Smaller file'], ['plays', 'Plays everywhere']])),
        isSound ? '' : row('Force a codec', kinds(Object.entries(FORCED))),
        el('div', { className: 'sub trade', textContent: tradeOff(known[0], active, style) }));
      chips.hidden = go.hidden = !items.length;
      go.disabled = !picked.length;
      go.textContent = picked.length > 1 ? `Download ${picked.length}` : 'Download';
      go.onclick = () => start(picked, active);
    }

    // ---------- lookups ----------

    function fromProbe(answer, url) {
      return answer.items.map(({ index, info, formats }) => {
        const whole = formats.length > 0; // false for playlist entries, which have their own link
        return { url: whole ? url : info.url || info.webpage_url, index: whole ? index : '', media: info.url, page: info.webpage_url,
          title: info.title || info.id, dur: info.duration, thumb: info.thumbnail || (info.ie_key === 'Youtube' && ID.test(info.id) ? `https://i.ytimg.com/vi/${info.id}/mqdefault.jpg` : ''),
          site: (info.extractor_key || '').replace(/^(Generic|HTML5MediaEmbed)$/, ''), formats };
      });
    }

    // Puts what the site said first and keeps videos only the page knows about.
    function merge(inPage, fromSite) {
      const left = [...inPage];
      for (const s of fromSite) {
        const keys = [s.media, s.page, s.url].filter(Boolean).map(plain);
        let at = left.findIndex((d) => keys.includes(plain(d.url)) || (/^https?:/.test(d.media || '') && keys.includes(plain(d.media))));
        if (at < 0 && fromSite.length === 1 && left.length === 1) at = 0;
        if (at < 0) continue;
        const d = left.splice(at, 1)[0];
        s.el = d.el; s.rank = d.rank; s.thumb = s.thumb || d.thumb; s.dur = s.dur || d.dur;
        if (d.post && !s.site) s.title = d.title; // the post says more than "Page (1)"
      }
      return [...fromSite, ...left];
    }

    function setItems(next) {
      const before = items.filter((i) => chosen.has(idOf(i))).map((i) => i.el).filter(Boolean);
      items = next;
      const ids = new Set(items.map(idOf));
      const keep = new Set([...chosen].filter((c) => ids.has(c)));
      if (touched) for (const i of items) if (i.el && before.includes(i.el)) keep.add(idOf(i));
      if (!touched || !keep.size) {
        keep.clear();
        if (items.length) keep.add(idOf(items.reduce((a, i) => ((i.rank || 0) > (a.rank || 0) ? i : a))));
      }
      chosen = keep;
    }

    async function look(url, list) {
      const mine = ++visit;
      touched = false; problem = '';
      const yt = YT && youTube();
      const here = list ? queueInPage() : videosInPage();
      setItems(here);
      if (list && items.length) takePart(queue);
      busy = items.length ? '' : list ? 'Reading the playlist' : 'Looking for videos';
      // Answers from memory come in a few milliseconds. Say "checking" only when it really takes time.
      const slow = setTimeout(() => {
        if (mine === visit && !busy && !(items[0] && items[0].formats)) { busy = list ? 'Reading the playlist' : 'Checking formats'; draw(); }
      }, 200);
      const mixReady = list && yt.mix && here.length > 1; // the page already knows everything, so nobody is asked
      if (mixReady) busy = '';
      draw();
      if (list) goToCurrent();
      if (mixReady) return clearTimeout(slow);
      try {
        await ready(launch, () => { if (mine === visit) { busy = 'Your browser may ask to open the helper. Tick "Always allow" and click Open.'; draw(); } });
        if (mine !== visit) return;
        poll();
        const answer = await api('/probe', { url, list: list ? 1 : 0 }, 95000);
        if (mine !== visit) return;
        let got = fromProbe(answer, url);
        if (list) {
          const seen = new Set();
          got = got.filter((i) => !seen.has(idOf(i)) && seen.add(idOf(i))); // a playlist can hold the same video twice
          for (const i of got) i.now = !!yt.url && plain(i.url) === plain(yt.url);
          // A very long playlist may not reach the current video. Then your page knows better.
          if (here.length < 2 || !yt.url || got.some((i) => i.now)) {
            const kept = touched && [...chosen];
            setItems(got);
            if (kept) chosen = new Set(kept.filter((c) => items.some((i) => idOf(i) === c)));
            else takePart(queue);
          }
        } else setItems(merge(items, got));
        busy = '';
      } catch (e) {
        if (mine !== visit) return;
        busy = '';
        // A feed page has no video of its own, but its posts do. Then this is not a problem.
        problem = items.length && (!YT || list) && !/helper/i.test(e.message) ? '' : e.message;
      } finally { clearTimeout(slow); }
      draw();
      if (list && !touched) goToCurrent();
    }

    function goToCurrent() {
      const row = rows.children[items.findIndex((i) => i.now)];
      if (row) scroller.scrollTop = row.offsetTop - rows.offsetTop - 60;
    }

    async function start(picked, fmt) {
      if (go.disabled) return;
      go.disabled = true; // until drawn again, so a double click counts once
      const mine = visit;
      problem = '';
      try {
        await ready(launch, () => {});
        await Promise.all(picked.map((i) => api('/start', { url: i.url, index: i.index || '', format: fmt, style, title: i.title || '' })));
        poll(true);
      } catch (e) { if (mine === visit) problem = e.message; }
      if (mine === visit) draw();
      else go.disabled = false;
    }

    // ---------- progress ----------

    const isActive = (j) => !['done', 'error', 'cancelled'].includes(j.state);
    let again = false;

    // One loop per tab. It asks again only after the last answer came, so answers never
    // arrive out of order. It stops completely when nothing is downloading.
    async function poll(force) {
      if (force) again = true;
      if (polling) return;
      polling = true;
      let misses = 0;
      try {
        do {
          again = false;
          try {
            const before = new Map(jobs.map((j) => [j.id, j]));
            jobs = (await api('/jobs')).jobs;
            lastSeen = Date.now();
            misses = 0;
            for (const j of jobs) {
              const old = before.get(j.id);
              if (j.state === 'done' && old && isActive(old) && j.ms.download > 300) GM_setValue('speed', Math.round(j.total / j.ms.download * 1000));
            }
          } catch (e) {
            if (++misses > 3) { jobs = jobs.filter((j) => !isActive(j)); problem = 'The helper stopped. Try the download again.'; if (!panel.hidden) draw(); break; }
          }
          drawJobs();
          if (jobs.some(isActive)) await sleep(panel.hidden ? 1000 : 250);
        } while (again || jobs.some(isActive));
      } finally { polling = false; }
    }

    const act = (path, params) => api(path, params, 120000).then(() => poll(true), (e) => { problem = e.message; draw(); });
    const cards = new Map();

    function card(id) {
      const name = el('div', { className: 'name' });
      const side = el('button', { type: 'button', className: 'link' });
      const fill = el('i');
      const bar = el('div', { className: 'bar' }, fill);
      const sub = el('div', { className: 'sub' });
      const more = el('button', { type: 'button', className: 'link', textContent: 'Update yt-dlp and retry' });
      const c = { node: el('div', { className: 'job' }, el('div', { className: 'top' }, name, side), bar, sub, more), name, side, fill, bar, sub, more, job: null };
      const retry = () => api('/start', { url: c.job.url, index: c.job.index, format: c.job.format, style: c.job.style, title: c.job.title }).then(() => poll(true));
      side.addEventListener('click', () => {
        if (isActive(c.job)) act('/cancel', { id });
        else if (c.job.state === 'done') act('/show', { id });
        else retry().catch((e) => { problem = e.message; draw(); });
      });
      more.addEventListener('click', async () => {
        more.disabled = true; more.textContent = 'Updating yt-dlp';
        try { await api('/update', null, 180000); await retry(); } catch (e) { problem = e.message; draw(); }
        more.disabled = false; more.textContent = 'Update yt-dlp and retry';
      });
      return c;
    }

    // Changes only what is different, so it stays cheap while a download runs.
    function drawJobs() {
      const live = jobs.filter(isActive);
      const all = live.reduce((a, j) => a + (j.state === 'converting' && j.how ? j.part : j.total ? Math.min(1, j.done / j.total) : 0), 0);
      circle.style.display = live.length ? '' : 'none';
      circle.style.strokeDasharray = live.length ? `${Math.max(3, all / live.length * 100)} 100` : '0 100';
      if (panel.hidden) return;
      const seen = new Set();
      for (const j of jobs) {
        seen.add(j.id);
        let c = cards.get(j.id);
        if (!c) { c = card(j.id); cards.set(j.id, c); jobBox.prepend(c.node); }
        c.job = j;
        const share = j.total ? Math.min(1, j.done / j.total) : 0;
        c.name.textContent = j.title || j.url;
        c.side.textContent = isActive(j) ? 'Cancel' : j.state === 'done' ? 'Show in folder' : 'Retry';
        c.bar.hidden = !isActive(j);
        const turning = j.state === 'converting' && j.part > 0;
        c.bar.classList.toggle('busy', isActive(j) && j.state !== 'downloading' && !turning);
        c.fill.style.transform = `scaleX(${turning ? j.part : share})`;
        c.more.hidden = j.state !== 'error';
        const m = j.ms;
        const ours = Math.max(0, m.total - m.site - m.download - m.convert);
        c.sub.textContent = {
          waiting: 'Waiting for its turn', reading: 'Asking the site', starting: 'Starting',
          converting: !j.how ? 'Converting' : j.how === 'copy' ? 'Finishing the file' : `Converting ${Math.floor(j.part * 100)}% on your ${j.how === 'gpu' ? 'graphics card' : 'processor'}` + (j.pace ? ` \u00b7 ${secs(Math.max(0, (1 - j.part) / j.pace))} left` : ''),
          downloading: `${Math.floor(share * 100)}% of ${mb(j.total)}` + (j.speed ? ` \u00b7 ${mb(j.speed)}/s \u00b7 ${secs(Math.max(0, (j.total - j.done) / j.speed))} left` : ''),
          done: j.had ? 'You already had this file' : `Done in ${secs(m.total / 1000)}. Site ${secs(m.site / 1000)}, download ${secs(m.download / 1000)}, convert ${secs(m.convert / 1000)}, this tool ${secs(ours / 1000)}`,
          cancelled: 'Cancelled', error: j.error,
        }[j.state] || j.state;
      }
      for (const [id, c] of cards) if (!seen.has(id)) { c.node.remove(); cards.delete(id); }
    }

    // ---------- open and close ----------

    const pageLink = () => { const yt = YT && youTube(); return yt ? yt.url || yt.list : location.href.split('#')[0]; };
    const isList = () => { const yt = YT && youTube(); return !!yt && !yt.url; };

    function open() {
      panel.hidden = false;
      main.setAttribute('aria-expanded', 'true');
      document.addEventListener('pointerdown', outside, true);
      drawJobs();
      look(pageLink(), isList());
    }
    function close() {
      if (panel.hidden) return;
      visit++; // drop answers that are still on their way
      panel.hidden = true;
      frame.style.display = 'none';
      main.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', outside, true);
    }
    function outside(e) { if (!e.composedPath().includes(host)) close(); }

    main.addEventListener('click', () => (panel.hidden ? open() : close()));
    // If the helper is already awake, ask the site while your mouse is still on its way.
    main.addEventListener('pointerenter', () => { if (panel.hidden && Date.now() - lastSeen < 300000) api('/probe', { url: pageLink(), list: isList() ? 1 : 0 }, 95000).catch(() => {}); });
    host.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') { close(); main.focus(); } });
    listLink.addEventListener('click', () => {
      if (items.length < 2) return look(youTube().list, true);
      touched = true;
      chosen = new Set(chosen.size === items.length ? [] : items.map(idOf));
      draw();
    });
    clear.addEventListener('click', () => act('/clear'));
    hide.addEventListener('click', () => { GM_setValue('hidden', [...GM_getValue('hidden', []), HOST]); close(); host.hidden = true; });

    return { host, open, close };
  }

  // ---------- what runs on every page ----------

  // On YouTube the button lives in the top bar.
  if (YT) {
    const refresh = () => {
      const want = !!youTube();
      if (!ui && !want) return;
      const { host, close } = getUi();
      if (!host.isConnected) place();
      if (refresh.last !== location.href) close();
      refresh.last = location.href;
      host.hidden = !want;
    };
    let tries = 0, waiting = false;
    const place = () => {
      const { host } = getUi();
      const bar = document.querySelector('ytd-masthead #end, ytmusic-nav-bar #right-content');
      if (bar) bar.prepend(host);
      else if (++tries < 40) { if (!waiting) { waiting = true; setTimeout(() => { waiting = false; if (!host.isConnected) place(); }, 250); } }
      else if (document.body) { host.classList.add('float'); document.body.append(host); }
    };
    if (window.navigation) navigation.addEventListener('currententrychange', refresh);
    document.addEventListener('yt-navigate-finish', refresh);
    refresh();
    return;
  }

  // On other sites it appears only when a real video loads. No scanning and no timers.
  const show = () => {
    const { host } = getUi();
    if (!host.isConnected) { host.classList.add('float'); (document.body || document.documentElement).append(host); }
    host.hidden = false;
  };
  const stop = () => { for (const t of ['loadedmetadata', 'load']) document.removeEventListener(t, notice, true); };
  function notice(e) {
    const n = e.target;
    const video = n.tagName === 'VIDEO' && n.clientWidth >= 200 && !(n.muted && n.loop && !n.controls); // skips silent background loops
    if (!video && !(n.tagName === 'IFRAME' && EMBED.test(n.src))) return;
    stop();
    if (!GM_getValue('hidden', []).includes(HOST)) show();
  }
  for (const t of ['loadedmetadata', 'load']) document.addEventListener(t, notice, true);
  GM_registerMenuCommand('Download from this page', () => { show(); getUi().open(); });

  // The setup page waits for this hello.
  if (HOST === '127.0.0.1' && location.port === '47813') ping(3000).catch(() => {});
})();
