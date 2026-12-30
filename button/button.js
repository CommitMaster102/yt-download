// ==UserScript==
// @name         YT Download Button
// @namespace    CommitMaster102
// @version      3.5.1
// @description  Download videos and music from YouTube and most other sites, inside the page. Uses yt-dlp on your own PC.
// @match        *://*/*
// @icon         data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2048%2048%22%3E%3Cdefs%3E%3ClinearGradient%20id%3D%22g%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%221%22%20y2%3D%221%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%237c5cff%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%2319c8b9%22%2F%3E%3C%2FlinearGradient%3E%3C%2Fdefs%3E%3Crect%20x%3D%222%22%20y%3D%222%22%20width%3D%2244%22%20height%3D%2244%22%20rx%3D%2213%22%20fill%3D%22url%28%23g%29%22%2F%3E%3Cpath%20d%3D%22M24%2011v17M16.5%2021.5%2024%2029l7.5-7.5M13%2031v3.5a2.5%202.5%200%200%200%202.5%202.5h17a2.5%202.5%200%200%200%202.5-2.5V31%22%20fill%3D%22none%22%20stroke%3D%22%23fff%22%20stroke-width%3D%224%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%3C%2Fsvg%3E
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_openInTab
// @connect      127.0.0.1
// @noframes
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const BASE = 'http://127.0.0.1:47813';
  const KEY = '__KEY__';
  const VERSION = '3.5.1'; // same as above, so the setup page can tell an old button from the new one
  // On Mac and Linux the system starts the helper when we connect. On Windows a ytdl: link starts it.
  const SOCKET = '__MODE__' === 'socket';
  const HOST = location.hostname;
  const YT = HOST === 'www.youtube.com' || HOST === 'music.youtube.com';

  // What was saved, or the start value when that is damaged
  const saved = (name, start) => { const v = GM_getValue(name, start); return v && typeof v === typeof start && Array.isArray(v) === Array.isArray(start) ? v : start; };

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
  let helper = VERSION; // the version of the helper

  const ping = (timeout) => api('/ping', { version: VERSION }, timeout).then((r) => { lastSeen = Date.now(); helper = r.version || helper; });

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
  const CODE = /^[\w-]{1,40}$/; // of a language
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
  // Many script managers keep us apart from the page's own functions. But YouTube also announces each video
  // it opens with an event that holds the same data. It is read only when the panel opens.
  let opened = null;
  const about = (r, id) => !!r && !!r.videoDetails && r.videoDetails.videoId === id;
  function formatsInPage(id) {
    let r = null;
    try {
      const w = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
      r = w.document.getElementById('movie_player').getPlayerResponse();
    } catch (e) { /* kept apart from the page */ }
    if (!about(r, id)) try { r = opened.detail.response.playerResponse; } catch (e) { /* no video was opened yet */ }
    if (!about(r, id)) {
      r = null;
      for (const s of document.scripts) {
        const t = s.textContent;
        if (!t.startsWith('var ytInitialPlayerResponse')) continue;
        const end = t.indexOf('};var ');
        try { r = JSON.parse(t.slice(t.indexOf('{'), end < 0 ? t.lastIndexOf('}') + 1 : end + 1)); } catch (e) { r = null; }
        break;
      }
      if (!about(r, id)) return null;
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
    // Same names as in yt-dlp: "en", and "a-en" for the automatic ones
    const subs = (((r.captions || {}).playerCaptionsTracklistRenderer || {}).captionTracks || []).map((t) => ({
      code: (t.vssId || t.languageCode || '').replace(/^\./, '').replace(/\./g, '-'), name: (t.name || {}).simpleText || ((t.name || {}).runs || []).map((x) => x.text).join('') || t.languageCode })).filter((t) => CODE.test(t.code));
    return formats.length ? { dur, formats, subs } : null;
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
      .panel{position:absolute;top:48px;right:0;width:380px;max-width:calc(100vw - 24px);max-height:min(720px,calc(100vh - 80px));display:flex;flex-direction:column;border-radius:14px;background:#1f1f1f;box-shadow:0 10px 36px rgba(0,0,0,.55);z-index:2147483600;overflow:hidden auto}
      :host(.float) .panel{top:auto;bottom:56px}
      .panel[hidden]{display:none}
      .head{display:flex;align-items:center;justify-content:space-between;padding:12px 14px 8px;font-weight:500;font-size:14px}
      .ver{margin-left:8px;color:#aaa;font-size:12px;font-weight:400}
      .link{color:#6fd9cf;font-size:12px;font-weight:400}.link:hover{text-decoration:underline}
      .part{padding:0 14px 8px}
      .now{color:#6fd9cf}
      .scroll{overflow-y:auto;overscroll-behavior:contain;min-height:0}
      .head,.go,.cut,.foot,.list,.sum{flex-shrink:0}.list.many{flex-shrink:9999;min-height:110px}
      .row{display:flex;gap:10px;align-items:center;padding:7px 14px}
      .many .row{height:68px;cursor:pointer}.many .row:hover{background:#2b2b2b}.many .note{position:sticky;bottom:0;background:#1f1f1f}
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
      .tools,.links{display:flex;align-items:center;gap:12px}
      .round{width:28px;height:28px;display:grid;place-items:center;border-radius:50%;color:#bbb}.round:hover{background:#333;color:#fff}
      .links{margin-top:10px}.chips{padding:4px 14px 8px;overflow-y:auto;min-height:90px}.group{margin-top:8px}.set{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}.trade{margin-top:10px;min-height:36px;color:#ccc}
      .chip{padding:4px 9px;border-radius:9px;background:#333;text-align:center;min-width:52px}
      .chip:hover{background:#3f3f3f}
      .chip[aria-pressed=true]{background:#19c8b9;color:#062523}
      .chip small{display:block;font-size:11px;opacity:.75}
      .go{display:block;margin:4px 14px 12px;padding:10px;border-radius:10px;background:#7c5cff;color:#fff;text-align:center;font-weight:500;font-size:14px}
      .go:hover{background:#8d70ff}
      .sum{display:flex;gap:12px;padding:9px 14px 5px;border-top:1px solid #333;color:#bbb}.sum>:first-child{flex:1}
      .jobs{border-top:1px solid #333;flex-shrink:99;min-height:62px;max-height:230px;overflow-y:auto}
      .sum:not([hidden])+.jobs{border:0}.jobs:empty{display:none}
      .job{padding:9px 14px}
      .top{display:flex;gap:8px;align-items:baseline}
      .top .name{-webkit-line-clamp:1;flex:1}
      .bar{height:5px;border-radius:3px;background:#3a3a3a;overflow:hidden;margin:6px 0 4px}
      .bar i{display:block;height:100%;width:100%;transform-origin:0;background:#19c8b9;transition:transform .25s linear}
      .bar.busy i{width:35%;transform:none!important;animation:b 1.1s ease-in-out infinite}
      @keyframes b{from{margin-left:-35%}to{margin-left:100%}}
      .foot{padding:8px 14px;border-top:1px solid #333;display:flex}.foot>:last-child{margin-left:auto}
      .cut{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:4px 14px 10px}.cut .note{flex-basis:100%;padding:0}
      .time{width:68px;height:28px;padding:0 8px;border:1px solid #555;border-radius:8px;background:#161616;color:inherit;font:inherit;font-variant-numeric:tabular-nums}
      .take{min-width:0}.take:last-of-type{margin-right:0}.cut .take{margin-right:10px}
      .panel.setting>:not(.prefs){display:none}
      .prefs{display:flex;flex-direction:column;min-height:0;padding-bottom:6px}.prefs .head{justify-content:flex-start;gap:6px;padding-left:8px}
      .opt,.where{display:flex;align-items:center;gap:14px;padding:9px 14px}
      .opt{cursor:pointer}.opt:hover{background:#2b2b2b}
      .opt input{appearance:none;position:relative;flex:none;width:36px;height:20px;margin:0;border-radius:10px;background:#555;cursor:pointer}
      .opt input::before{content:"";position:absolute;top:3px;left:3px;width:14px;height:14px;border-radius:50%;background:#ddd}
      .opt input:checked{background:#19c8b9}.opt input:checked::before{left:19px;background:#062523}
      .path{overflow-wrap:anywhere}.gone{color:#ff9c8f}
      .news{display:flex;align-items:center;gap:10px;flex-shrink:0;margin:0 14px 10px;padding:8px 10px;border-radius:10px;background:#2b2b2b}.news .bad{color:#ff9c8f}.news .chip{background:#19c8b9;color:#062523}`;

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
    const link = (textContent) => el('button', { type: 'button', className: 'link', textContent });
    const pill = (textContent, more) => el('button', { type: 'button', className: 'chip', textContent, ...more });
    const [goOn, stopAll, clear] = ['Continue all', 'Cancel all', 'Clear finished'].map(link);
    const sum = el('div', { className: 'sum', hidden: true }, el('div'), goOn, stopAll);
    const hide = link('Hide on this site');
    hide.hidden = YT;
    const scroller = el('div', { className: 'scroll list' }, rows, note);
    const icon = (d) => svg('svg', { viewBox: '0 0 24 24', width: 20, height: 20, 'aria-hidden': 'true' }, svg('path', { d, fill: 'currentColor', 'fill-rule': 'evenodd' }));
    const round = (label, d) => { const b = el('button', { type: 'button', className: 'round', title: label }, icon(d)); b.setAttribute('aria-label', label); return b; };
    const gear = round('Settings', 'm10 2-.5 2.6-2 1L5 4.7 3 8.1l2 1.8v2.2l-2 1.8 2 3.4 2.5-.9 2 1L10 20h4l.5-2.6 2-1 2.5.9 2-3.4-2-1.8V9.9l2-1.8-2-3.4-2.5.9-2-1L14 2zm2 5.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7z');
    const cut = el('div', { className: 'cut', hidden: true });
    const news = el('div', { className: 'news', hidden: true });
    const foot = el('div', { className: 'foot' }, clear, hide);
    const panel = el('div', { className: 'panel', hidden: true },
      el('div', { className: 'head' }, el('div', {}, count, el('span', { className: 'ver', textContent: 'ver: ' + VERSION })), el('div', { className: 'tools' }, listLink, gear)), news, part,
      scroller, chips, cut, go, sum, jobBox, foot);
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
    let more = false;   // "Other formats" is open
    let asked = null;   // the lookup of this visit, so it is done once
    let here = '';      // the page of this visit, because a site can go on to its next video by itself
    let format = String(GM_getValue('format', 'best'));
    const FORCED = { h264: 'H.264', h265: 'H.265', av1: 'AV1' };
    const SOUNDS = ['sound', 'm4a', 'mp3', 'opus', 'flac', 'wav'];
    let style = String(GM_getValue('style', 'small'));
    if (style !== 'plays' && !FORCED[style]) style = 'small';
    // The settings with a switch. These are on until you switch them off.
    const on = (name) => !!GM_getValue(name, ['cover', 'chapters', 'updates'].includes(name));
    let langs = saved('langs', [navigator.language.split('-')[0]]).filter((l) => CODE.test(l)); // the languages you want subtitles in
    let everySub = false;
    let cutting = false; // "Only a part" is open
    let jobs = [];
    let counts = {}; // how many downloads there are of each kind, because `jobs` holds only the first ones
    let polling = false;
    const idOf = (i) => i.key || (i.key = (YT ? plain(i.url) : i.url) + '#' + (i.index || '')); // on other sites the video can be anywhere in the link
    const num = (n) => n.toLocaleString('en');

    // Which part of a queue to take: before the current song, from it on, or all.
    let queue = String(GM_getValue('queue', 'after'));
    // What you want of a playlist, also of the videos that are still to come: a part, or "none"
    let bulk = 'none';
    let coming = null; // the playlist that is being read
    const inPart = (list, name) => {
      const at = list.findIndex((i) => i.now);
      return name === 'none' ? [] : at < 0 || name === 'all' ? list : name === 'before' ? list.slice(0, at) : list.slice(at);
    };
    const parts = () => (items.some((i) => i.now) ? Object.fromEntries(['before', 'after', 'all'].map((k) => [k, inPart(items, k)])) : null);
    function takePart(name) {
      bulk = inPart(items, name).length || name === 'none' ? name : 'after';
      chosen = new Set(inPart(items, bulk).map(idOf));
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

    // ---------- subtitles ----------

    let names = null;
    function language(code) {
      const spoken = code.replace(/^a-/, '');
      names = names || new Intl.DisplayNames(['en'], { type: 'language' });
      try { return names.of(spoken) + (spoken === code ? '' : ' (automatic)'); } catch (e) { return code; }
    }
    // The subtitles that fit a language, in the same way as the helper finds them: people first, any kind of the language, then automatic ones.
    function fit(code, tracks) {
      const spoken = code.replace(/^a-/, ''), start = spoken.split('-')[0];
      const people = tracks.find((t) => t.code === spoken) || tracks.find((t) => t.code.split('-')[0] === start);
      const machine = tracks.find((t) => t.code === 'a-' + spoken) || tracks.find((t) => t.code === 'a-' + start);
      return spoken === code ? people || machine : machine || people;
    }
    // The languages to ask for. What a video has is known only when it is the one in the page.
    const wanted = (picked) => {
      const tracks = picked.length === 1 && picked[0].subs;
      return tracks ? [...new Set(langs.map((l) => fit(l, tracks)).filter(Boolean).map((t) => t.code))] : langs;
    };

    function subtitles(picked) {
      const codes = wanted(picked);
      let tracks = picked.length === 1 && picked[0].subs;
      const known = !!tracks;
      if (tracks && !tracks.sorted) { // your languages first. Only once, so nothing jumps when you click
        const yours = [...langs, ...navigator.languages].map((l) => fit(l, tracks)).filter(Boolean);
        tracks = picked[0].subs = Object.assign([...new Set([...yours, ...tracks])], { sorted: true });
      }
      if (!tracks) tracks = [...new Set([...langs, ...navigator.languages.map((l) => l.split('-')[0])])].map((code) => ({ code, name: language(code) }));
      const shown = everySub || tracks.length < 9 ? tracks : tracks.filter((t, i) => i < 6 || codes.includes(t.code));
      const chips = shown.map((t) => {
        const c = pill(t.name);
        const has = codes.includes(t.code);
        c.setAttribute('aria-pressed', String(has));
        c.addEventListener('click', () => {
          // Automatic ones are remembered as the language, so that better ones are taken when the next video has them
          const spoken = t.code.replace(/^a-/, '');
          langs = has ? langs.filter((l) => (known ? fit(l, tracks) !== t : l !== t.code)) : [...langs, spoken !== t.code && fit(spoken, tracks) === t ? spoken : t.code];
          GM_setValue('langs', langs);
          draw();
        });
        return c;
      });
      if (shown.length < tracks.length) {
        const all = pill(`${tracks.length - shown.length} more`);
        all.addEventListener('click', () => { everySub = true; draw(); });
        chips.push(all);
      }
      return el('div', { className: 'group' }, el('div', { className: 'sub', textContent: !tracks.length ? 'This video has no subtitles' : known ? 'Subtitles' : 'Subtitles, if the video has them' }), el('div', { className: 'set' }, ...chips));
    }

    // ---------- only a part ----------

    // The player of the chosen video. In a queue only the video that plays now has one.
    function film() {
      const one = items.find((i) => chosen.has(idOf(i))) || {};
      if (one.el) return one.el.tagName === 'VIDEO' ? one.el : null;
      return items.length > 1 && !one.now ? null : [...document.querySelectorAll('video')].sort((a, b) => onScreen(b) - onScreen(a))[0];
    }
    const toSeconds = (text) => (/^(\d+:){0,2}\d+(\.\d{1,3})?$/.test(text) ? text.split(':').reduce((t, n) => t * 60 + +n, 0) : NaN);
    const wrong = el('div', { className: 'note bad' });
    const [from, to] = [['From', 'start', Math.floor], ['to', 'end', Math.ceil]].map(([text, empty, whole]) => {
      const box = el('input', { type: 'text', className: 'time', placeholder: empty, autocomplete: 'off', spellcheck: false });
      const now = el('button', { type: 'button', className: 'chip take', textContent: 'Now', title: 'Take the current time of the video' });
      box.setAttribute('aria-label', text === 'to' ? 'End of the part' : 'Start of the part');
      box.addEventListener('input', () => draw());
      now.addEventListener('click', () => {
        const v = film();
        if (!v || document.querySelector('.ad-showing video')) { wrong.hidden = false; wrong.textContent = v ? 'An ad is playing. Try again when the video is back' : 'This video does not play here, so write the time yourself'; return; }
        box.value = clock(whole(v.currentTime));
        draw();
      });
      cut.append(text, box, now);
      return box;
    });
    cut.append(wrong);

    // The part in seconds. Nothing in it means the whole video.
    function span(picked) {
      if (!cutting || picked.length !== 1) return {};
      const [a, b] = [from, to].map((box) => (box.value.trim() ? toSeconds(box.value.trim()) : 0));
      const { dur } = picked[0];
      if (isNaN(a) || isNaN(b)) return { problem: 'Write a time like 1:05' };
      if (dur && a >= dur) return { problem: `This video ends at ${clock(dur)}` };
      if (to.value.trim() && b <= a) return { problem: 'The end has to be after the start' };
      const end = dur && b >= dur ? 0 : b;
      return { from: a || '', to: end || '', share: dur ? ((end || dur) - a) / dur : 1 };
    }

    // What goes along with a download. Nothing is sent for a setting that is off.
    function extras(picked, fmt) {
      const out = {};
      const p = span(picked);
      if (p.problem) throw new Error(p.problem); // some sites tell the length only when they are asked
      if (p.from) out.from = p.from;
      if (p.to) out.to = p.to;
      if (SOUNDS.includes(fmt)) { if (on('cover')) out.cover = 1; return out; }
      if (on('chapters')) out.chapters = 1;
      const subs = on('subs') ? wanted(picked).join() : '';
      if (subs) { out.subs = subs; if (on('beside')) out.beside = 1; }
      return out;
    }

    // ---------- formats ----------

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

    // Only the rows in sight are made, because a playlist can have thousands. In a list all have the same height.
    const ROW = 68;
    let drawn = new Map();
    function drawRows() {
      const many = items.length > 1;
      scroller.classList.toggle('many', many);
      const first = many ? Math.max(0, Math.min(Math.floor(scroller.scrollTop / ROW), items.length - 11) - 5) : 0;
      const old = drawn;
      drawn = new Map(items.slice(first, first + 21).map((item) => [item, !item.thumb && item.el ? row(item) : old.get(item) || row(item)]));
      for (const [item, { box }] of drawn) { box.checked = chosen.has(idOf(item)); box.hidden = box.disabled = !many; } // a click on the title of the only video would switch off what you cannot see
      const nodes = [...drawn.values()].map((r) => r.node);
      for (const n of [...rows.children]) if (!nodes.includes(n)) n.remove();
      nodes.forEach((n, i) => { if (rows.children[i] !== n) rows.insertBefore(n, rows.children[i] || null); }); // the others stay, so the keyboard stays where it is
      rows.style.padding = many ? `${first * ROW}px 0 ${(items.length - first - nodes.length) * ROW}px` : '';
    }
    scroller.addEventListener('scroll', drawRows, { passive: true });

    function row(item) {
      const box = el('input', { type: 'checkbox' });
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
      const node = el('label', { className: 'row' }, box, img, el('div', { className: 'text' },
        el('div', { className: 'name', textContent: item.title || item.url }),
        el('div', { className: 'sub' }, item.now ? el('span', { className: 'now', textContent: 'Playing now ' }) : null, [item.dur > 0 && isFinite(item.dur) && clock(item.dur), item.site].filter(Boolean).join(' \u00b7 '))));
      node.addEventListener('pointerenter', () => {
        if (!item.el || !item.el.isConnected || items.length < 2) return;
        const r = item.el.getBoundingClientRect();
        Object.assign(frame.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
      });
      node.addEventListener('pointerleave', () => { frame.style.display = 'none'; });
      return { node, box };
    }

    function draw() {
      const picked = items.filter((i) => chosen.has(idOf(i)));
      count.textContent = items.length > 1 ? `${num(items.length)} videos, ${num(picked.length)} selected` : items.length ? 'Download' : busy ? 'Looking for videos' : 'No video found';

      const yt = YT && youTube();
      listLink.hidden = !(yt && yt.list && yt.url && items.length < 2) && items.length < 2;
      listLink.textContent = items.length > 1 ? (picked.length === items.length ? 'Select none' : 'Select all') : 'Choose from the queue';

      const p = items.length > 1 && parts();
      part.hidden = !p;
      if (p) {
        part.replaceChildren(el('div', { className: 'set' }, ...[['before', 'Before this one'], ['after', 'This one and after'], ['all', 'All']].map(([k, label]) => {
          const c = pill(`${label} (${num(p[k].length)})`, { disabled: !p[k].length });
          c.setAttribute('aria-pressed', String(p[k].length > 0 && chosen.size === p[k].length && p[k].every((i) => chosen.has(idOf(i)))));
          c.addEventListener('click', () => { touched = true; queue = k; GM_setValue('queue', k); takePart(k); draw(); });
          return c;
        })));
      }

      drawRows();

      note.className = 'note' + (problem ? ' bad' : '');
      note.replaceChildren(...(problem ? [problem] : busy ? [el('span', { className: 'spin' }), busy] : []));
      note.hidden = !problem && !busy;

      const known = picked.filter((i) => i.formats && i.formats.length);
      const tiers = known.length && known.length === picked.length ? new Set(known.flatMap((i) => i.formats.map(tier))) : null;
      const top = tiers ? Math.max(...tiers) : 0;
      const options = ['best', '4320', '2160', '1440', '1080', '720', '480', '360', '240', '144'].filter((o) => o === 'best' || (top ? tiers.has(+o) && +o !== top : +o <= 2160 && +o >= 360));
      const active = [...options, ...SOUNDS].includes(format) ? format : 'best';
      // The usual choices show at once. The rest waits behind "Other formats", except for the one you use.
      const usual = (o) => more || o === active || ['best', '1080', '720', 'sound', 'm4a', 'mp3'].includes(o);
      const speed = +GM_getValue('speed', 0);
      const piece = span(picked);
      const total = (o, k) => (picked.length && picked.every((i) => estimate(i, o, k)) ? picked.reduce((a, i) => a + estimate(i, o, k), 0) * (piece.share || 1) : 0);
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
      const other = el('button', { type: 'button', className: 'link other', textContent: more ? 'Fewer formats' : 'Other formats' });
      other.setAttribute('aria-expanded', String(more));
      other.addEventListener('click', () => {
        more = !more;
        draw();
        if (more && items.length === 1 && !known.length) load();
      });
      const slice = el('button', { type: 'button', className: 'link slice', textContent: cutting ? 'The whole video' : 'Only a part', hidden: picked.length !== 1 });
      slice.setAttribute('aria-expanded', String(cutting));
      slice.addEventListener('click', () => { cutting = !cutting; draw(); if (cutting) from.focus(); });
      chips.replaceChildren(row('Video', options.filter(usual).map(make)), row('Only sound', SOUNDS.filter(usual).map(make)),
        isSound ? '' : row('File type', kinds([['small', 'Smaller file'], ['plays', 'Plays everywhere']])),
        isSound || !(more || FORCED[style]) ? '' : row('Force a codec', kinds(Object.entries(FORCED))),
        isSound || !on('subs') || !picked.length ? '' : subtitles(picked),
        el('div', { className: 'links' }, other, slice), el('div', { className: 'sub trade', textContent: tradeOff(known[0], active, style) }));
      chips.hidden = go.hidden = !items.length;
      cut.hidden = !cutting || picked.length !== 1;
      wrong.hidden = !piece.problem;
      wrong.textContent = piece.problem || '';
      go.disabled = !picked.length || !!piece.problem;
      const rest = coming && bulk !== 'none' ? ' and the rest' : ''; // they are not known yet
      go.textContent = picked.length > 1 || rest ? `Download ${num(picked.length)}${rest}` : piece.from || piece.to ? 'Download this part' : 'Download';
      go.onclick = () => start(picked, active);
    }

    // ---------- lookups ----------

    function fromProbe(answer, url) {
      return answer.items.map(({ index, info, formats, subs, auto }) => {
        const whole = formats.length > 0; // false for playlist entries, which have their own link
        const tracks = whole && subs && [...subs, ...auto.map((c) => 'a-' + c.replace(/-orig$/, ''))].map((code) => ({ code, name: language(code) }));
        return { url: whole ? url : info.url || info.webpage_url, index: whole ? index : '', media: info.url, page: info.webpage_url,
          title: info.title || info.id, dur: info.duration, thumb: info.thumbnail || (info.ie_key === 'Youtube' && ID.test(info.id) ? `https://i.ytimg.com/vi/${info.id}/mqdefault.jpg` : ''),
          site: (info.extractor_key || '').replace(/^(Generic|HTML5MediaEmbed)$/, ''), formats, subs: tracks || undefined };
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
        s.el = d.el; s.rank = d.rank; s.thumb = s.thumb || d.thumb; s.dur = s.dur || d.dur; s.subs = d.subs || s.subs;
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

    // Asks the site through the helper. It takes seconds, so it runs only for what the page itself does not know:
    // a playlist, a page where no video was found, and "Other formats" or a download on other sites.
    // A playlist comes in parts, so the first videos show while the others are still on their way.
    function load(url = here, list = false, wait = 'Loading every format') {
      if (asked) return asked;
      const mine = visit;
      const fail = (e) => {
        if (mine !== visit) return;
        busy = ''; coming = null;
        asked = null; // so it can be tried again
        // A feed page has no video of its own, but its posts do. Then this is not a problem.
        problem = items.some((i) => !i.guess) && (!YT || list) && !/helper/i.test(e.message) ? '' : e.message;
        items = items.filter((i) => !i.guess);
        draw();
      };
      // Answers from memory come in a few milliseconds. Say that it takes time only when it does.
      const slow = setTimeout(() => { if (mine === visit && !busy) { busy = wait; draw(); } }, 200);
      return asked = (async () => {
        await ready(launch, () => { if (mine === visit) { busy = 'Your browser may ask to open the helper. Tick "Always allow" and click Open.'; draw(); } });
        if (mine !== visit) return;
        if (busy) { busy = wait; draw(); }
        poll();
        if (list) return readList(url, mine);
        const got = [];
        let answer;
        do {
          answer = await api('/probe', { url, list: 0, from: got.length }, 40000); // without an answer it says so after 20 seconds, and is asked again
          got.push(...answer.items);
          if (mine !== visit) return;
        } while (answer.more);
        busy = '';
        setItems(merge(items.filter((i) => !i.guess), fromProbe({ items: got }, url)));
        draw();
        // Other sites have playlists too. Their first 50 are here, and the rest follows.
        if (got.length === 50) await readList(url, mine, items, 50);
      })().catch(fail).finally(() => clearTimeout(slow));
    }

    async function readList(url, mine, got = [], at = 0) {
      const wants = coming = []; // you can click Download before all of it is here
      const yt = YT && youTube();
      const current = yt && yt.url ? plain(yt.url) : '';
      const seen = new Set(got.map(idOf));
      let answer;
      do {
        answer = await api('/probe', { url, list: 1, from: at }, 40000);
        if (mine !== visit && !wants.length) return;
        at += answer.items.length;
        const fresh = fromProbe(answer, url).filter((i) => !seen.has(idOf(i)) && seen.add(idOf(i))); // a playlist can hold the same video twice
        for (const i of fresh) i.now = plain(i.url) === current;
        got = [...got, ...fresh];
        if (mine === visit) {
          if (!answer.more) coming = null;
          const total = fresh.length && answer.items[0].info.playlist_count;
          busy = answer.more ? `Reading the playlist: ${num(got.length)}${total ? ' of ' + num(total) : ' so far'}` : '';
          if (answer.cut) problem = `Only the first ${num(got.length)} videos could be read. ${answer.cut}`;
          useList(got, current);
          draw();
        }
        // What you wanted of the rest is added now. Where the current video is not known yet, nobody knows what comes before or after it.
        for (const w of wants) if (w.part === 'all' || got.some((i) => i.now)) await w.send(inPart(got, w.part).filter((i) => !w.had.has(idOf(i)) && w.had.add(idOf(i))));
      } while (answer.more);
    }

    function useList(got, current) {
      // A long playlist takes a while until it reaches the current video. Until then your page knows better.
      if (current && items.length > 1 && !got.some((i) => i.now)) return;
      const old = new Set(items.map(idOf));
      const top = items.length > 1 && items[Math.floor(scroller.scrollTop / ROW)];
      const known = items.some((i) => i.now);
      items = got;
      if (!touched) takePart(queue);
      else for (const i of inPart(items, bulk)) if (!old.has(idOf(i))) chosen.add(idOf(i));
      drawRows();
      const row = top ? items.findIndex((i) => idOf(i) === idOf(top)) : -1;
      if (row >= 0) scroller.scrollTop = row * ROW + scroller.scrollTop % ROW; // what you see stays where it is
      if (!known) goToCurrent();
    }

    async function look(url, list) {
      visit++; here = url;
      touched = more = cutting = everySub = false; problem = busy = from.value = to.value = ''; asked = coming = null; bulk = 'none';
      const yt = YT && youTube();
      setItems(list ? queueInPage() : videosInPage());
      if (list && items.length) takePart(queue);
      // The page shows no video, but the site may know one. The page itself stands in for it until the site answers.
      if (!list && !items.length) setItems([{ url, title: document.title, guess: true }]);
      const unknown = !items.length || items[0].guess;
      if (unknown) busy = list ? 'Reading the playlist' : 'Looking for videos';
      draw();
      if (list) goToCurrent();
      const mixReady = list && yt.mix && items.length > 1; // the page already knows everything, so nobody is asked
      if ((list && !mixReady) || unknown) {
        await load(url, list, list ? 'Reading the playlist' : 'Looking for videos');
      } else if (Date.now() - lastSeen > 5000) ping(600).then(() => poll(), () => { if (GM_getValue('undone', false)) recall(); }); // shows running downloads if the helper is awake
      else poll();
    }

    // Only the helper knows which downloads wait for Continue. On Windows looking at the panel does not start it, except when some
    // were not done the last time.
    async function recall() {
      const mine = visit;
      if (!SOCKET) launch();
      for (let i = 0; i < 20 && mine === visit; i++) {
        await sleep(300);
        try { await ping(600); return poll(); } catch (e) { /* not awake yet */ }
      }
    }

    function goToCurrent() {
      const at = items.findIndex((i) => i.now);
      if (at < 0 || items.length < 2) return;
      scroller.scrollTop = at * ROW - 60;
      drawRows();
    }

    // Many downloads go in one request, so that a playlist starts at once and in its order. The helper reads up to 64 KB, so an endless
    // title is cut and an endless link left out.
    const weight = (what) => encodeURIComponent(JSON.stringify(what)).length;
    async function send(some, options) {
      some = some.map((i) => [i.url && weight(i.url) < 25000 ? i.url : '', i.index || '', String(i.title || '').slice(0, 300)]);
      if (some.length === 1) { const [url, index, title] = some[0]; return api('/start', { ...options, url, index, title }); }
      for (let at = 0; at < some.length;) {
        const part = [];
        for (let size = 0; at < some.length && size < 30000;) {
          part.push(some[at++]);
          size += weight(part.at(-1)) + 3;
        }
        await api('/start', { ...options, items: JSON.stringify(part) });
      }
    }

    async function start(picked, fmt) {
      if (go.disabled) return;
      go.disabled = true; // until drawn again, so a double click counts once
      const mine = visit;
      problem = '';
      try {
        // On other sites the site can know a better link than the page does, so ask it first.
        if (!YT && !picked.every((i) => i.formats)) {
          touched = true; // keeps your choice when the answer comes
          await load(here, false, 'Asking the site');
          if (mine !== visit || problem) return;
          picked = items.filter((i) => chosen.has(idOf(i)));
          draw();
          go.disabled = true;
        }
        await ready(launch, () => {});
        const options = { format: fmt, style, ...extras(picked, fmt) };
        if (coming && bulk !== 'none') {
          const name = JSON.stringify([bulk, options]);
          const more = { name, part: items.some((i) => i.now) ? bulk : 'all', had: new Set(items.map(idOf)), send: async (some) => { if (some.length) { await send(some, options); poll(true); } } };
          if (!coming.some((w) => w.name === name)) coming.push(more);
        }
        await send(picked, options);
        poll(true);
      } catch (e) { if (mine === visit) problem = e.message; }
      finally {
        if (mine === visit) draw();
        else go.disabled = false;
      }
    }

    // ---------- progress ----------

    const isActive = (j) => !['done', 'error', 'cancelled', 'interrupted'].includes(j.state);
    let again = false;
    let undone = null; // whether some downloads are not done, as it was saved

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
            const answer = await api('/jobs');
            jobs = answer.jobs;
            counts = answer.counts || {};
            const left = !!(counts.running || counts.waiting || counts.interrupted);
            if (left !== undone) GM_setValue('undone', undone = left);
            lastSeen = Date.now();
            misses = 0;
            if (!heard) { heard = true; hear(); }
            for (const j of jobs) {
              const old = before.get(j.id);
              if (j.state === 'done' && old && isActive(old) && j.ms.download > 300 && !j.from && !j.to && !j.resumed) GM_setValue('speed', Math.round(j.total / j.ms.download * 1000));
            }
          } catch (e) {
            if (++misses > (updating ? 60 : 3)) { // an update starts the helper again
              lastSeen = 0;
              problem = jobs.some(isActive) ? 'The helper stopped. Click Continue to go on.' : '';
              jobs = jobs.map((j) => (isActive(j) ? { ...j, state: 'interrupted', error: '' } : j));
              counts = { ...counts, running: 0, waiting: 0, interrupted: (counts.interrupted || 0) + (counts.running || 0) + (counts.waiting || 0) };
              if (!panel.hidden) draw();
              drawJobs();
              break;
            }
          }
          drawJobs();
          if (jobs.some(isActive)) await sleep(panel.hidden ? 1000 : 250);
        } while (again || jobs.some(isActive));
      } finally { polling = false; }
    }

    // Continue becomes Cancel during a double click, and that deletes the files. So only the first click counts.
    const click = (button, run) => button.addEventListener('click', (e) => { if (e.detail < 2) run(); });
    const act = async (path, params) => {
      problem = '';
      try { await ready(launch, () => {}); await api(path, params, 120000); poll(true); } catch (e) { problem = e.message; }
      draw();
    };
    const cards = new Map();

    function card(id) {
      const name = el('div', { className: 'name' });
      const side = link('');
      const stop = link('Cancel');
      const fill = el('i');
      const bar = el('div', { className: 'bar' }, fill);
      const sub = el('div', { className: 'sub' });
      const more = link('Update yt-dlp and retry');
      const c = { node: el('div', { className: 'job' }, el('div', { className: 'top' }, name, stop, side), bar, sub, more), name, side, stop, fill, bar, sub, more, job: null };
      const retry = () => api('/start', Object.fromEntries(['url', 'index', 'format', 'style', 'title', 'from', 'to', 'subs', 'beside', 'cover', 'chapters'].map((k) => [k, c.job[k] || '']))).then(() => poll(true));
      click(side, () => {
        if (isActive(c.job)) act('/cancel', { id });
        else if (c.job.state === 'interrupted') act('/continue', { id });
        else if (c.job.state === 'done') act('/show', { id });
        else retry().catch((e) => { problem = e.message; draw(); });
      });
      click(stop, () => act('/cancel', { id }));
      more.addEventListener('click', async () => {
        more.disabled = true; more.textContent = 'Updating yt-dlp';
        try { if (await update('yt-dlp')) await retry(); } catch (e) { problem = e.message; draw(); }
        more.disabled = false; more.textContent = 'Update yt-dlp and retry';
      });
      return c;
    }

    // One line about all downloads, when there are more than you can see at once
    let sure = 0;
    function drawSum() {
      const { running = 0, waiting = 0, interrupted = 0, error = 0, done = 0 } = counts;
      const left = running + waiting + interrupted;
      sum.hidden = !(left > 3 || interrupted > 1 || (left && error + done > 50));
      if (sum.hidden) return;
      sum.firstChild.textContent = [[running, 'running'], [interrupted, 'interrupted'], [waiting, 'waiting'], [error, 'failed'], [done, 'done']].filter(([n]) => n).map(([n, text]) => `${num(n)} ${text}`).join(', ');
      goOn.hidden = interrupted < 2;
      const text = Date.now() - sure < 4000 ? `Cancel ${num(left)} downloads?` : 'Cancel all'; // the files that are half here go away, so it asks
      if (stopAll.textContent !== text) stopAll.textContent = text;
    }
    goOn.addEventListener('click', () => act('/continue', { id: 'all' }));
    click(stopAll, () => {
      if (Date.now() - sure < 4000) { sure = 0; act('/cancel', { id: 'all' }); } else { sure = Date.now(); setTimeout(drawSum, 4100); }
      drawSum();
    });

    // Changes only what is different, so it stays cheap while a download runs. The helper gives the order: what runs comes first.
    function drawJobs() {
      const live = jobs.filter(isActive);
      const all = live.reduce((a, j) => a + (j.state === 'converting' && j.how ? j.part : j.total ? Math.min(1, j.done / j.total) : 0), 0);
      circle.style.display = live.length ? '' : 'none';
      circle.style.strokeDasharray = live.length ? `${Math.max(3, all / ((counts.running + counts.waiting) || live.length) * 100)} 100` : '0 100';
      if (panel.hidden) return;
      drawSum();
      clear.hidden = !jobs.some((j) => !isActive(j) && j.state !== 'interrupted');
      foot.hidden = clear.hidden && hide.hidden;
      const seen = new Set();
      let at = jobBox.firstChild;
      for (const j of jobs) {
        seen.add(j.id);
        let c = cards.get(j.id);
        if (!c) { c = card(j.id); cards.set(j.id, c); }
        if (c.node === at) at = at.nextSibling; else jobBox.insertBefore(c.node, at);
        const same = JSON.stringify(j);
        if (c.same === same) continue;
        c.same = same;
        c.job = j;
        const share = j.total ? Math.min(1, j.done / j.total) : 0;
        c.name.textContent = j.title || j.url;
        c.side.textContent = isActive(j) ? 'Cancel' : { done: 'Show in folder', interrupted: 'Continue' }[j.state] || 'Retry';
        c.stop.hidden = j.state !== 'interrupted';
        c.bar.hidden = !isActive(j);
        const turning = j.state === 'converting' && j.part > 0;
        c.bar.classList.toggle('busy', isActive(j) && !['downloading', 'offline'].includes(j.state) && !turning);
        c.fill.style.transform = `scaleX(${turning ? j.part : share})`;
        c.more.hidden = j.state !== 'error' || /^The (file|folder|part) |^With your login|in the settings$/.test(j.error); // a new yt-dlp does not help there
        const m = j.ms;
        const ours = Math.max(0, m.total - m.site - m.download - m.convert);
        c.sub.textContent = {
          waiting: 'Waiting for its turn', reading: 'Asking the site', starting: 'Starting',
          converting: !j.how ? 'Converting' : j.how === 'copy' ? 'Finishing the file' : `Converting ${Math.floor(j.part * 100)}% on your ${j.how === 'gpu' ? 'graphics card' : 'processor'}` + (j.pace ? ` \u00b7 ${secs(Math.max(0, (1 - j.part) / j.pace))} left` : ''),
          downloading: `${Math.floor(share * 100)}% of ${mb(j.total)}` + (j.speed ? ` \u00b7 ${mb(j.speed)}/s \u00b7 ${secs(Math.max(0, (j.total - j.done) / j.speed))} left` : ''),
          done: (j.had ? 'You already had this file' : `Done in ${secs(m.total / 1000)}. Site ${secs(m.site / 1000)}, download ${secs(m.download / 1000)}, convert ${secs(m.convert / 1000)}, this tool ${secs(ours / 1000)}`)
            + (j.missing ? `. No subtitles in ${j.missing.split(',').map(language).join(', ')}` : '') + (j.note ? '. ' + j.note : ''),
          offline: `No connection to ${j.url.split('/')[2]}. It goes on by itself when the connection is back`,
          interrupted: j.error || (j.done >= 1e5 ? `Interrupted. ${mb(j.done)} are already here` : 'Interrupted before it started'),
          cancelled: 'Cancelled', error: j.error,
        }[j.state] || j.state;
      }
      for (const [id, c] of cards) if (!seen.has(id)) { c.node.remove(); cards.delete(id); }
    }

    // ---------- updates ----------

    // The helper asks GitHub for new versions once a day. What it said last is remembered, so it shows before the helper is awake.
    let fresh = saved('fresh', {});
    let heard = false;    // it was asked since the panel opened
    let updating = false;
    const newer = (a, b) => { const [x, y] = [a, b].map((v) => String(v || 0).split('.')); const i = x.findIndex((n, k) => +n !== +(y[k] || 0)); return i >= 0 && +x[i] > +(y[i] || 0); };

    function use(answer) {
      fresh = answer;
      helper = answer.version || helper;
      const known = { tool: answer.tool, engine: answer.engine };
      if (JSON.stringify(known) !== JSON.stringify(saved('fresh', {}))) GM_setValue('fresh', known);
      drawNews();
    }

    function drawNews() {
      const tool = newer(fresh.tool, VERSION) && `YT Download ${fresh.tool}`;
      const show = (text, label, click, bad) => {
        const button = label && pill(label);
        if (button) button.addEventListener('click', click);
        news.replaceChildren(...[updating && el('span', { className: 'spin' }), el('div', { className: 'text' + (bad ? ' bad' : ''), textContent: text }), button].filter(Boolean));
        news.hidden = !text;
      };
      const again = () => update('all');
      if (updating) show(fresh.step);
      else if (fresh.problem) show(fresh.problem, 'Try again', again, true);
      // The helper is new and this button is not. When this browser already has the new one, only the page is old.
      else if (newer(helper, VERSION)) newer(GM_getValue('version'), VERSION) ? show(`YT Download ${helper} is ready. Reload this page to use it.`, 'Reload', () => location.reload())
        : show(`YT Download ${helper} is here. Your script manager asks once before it replaces this button.`, 'Replace it', replace);
      else if (on('updates') && (tool || fresh.engine)) show(`New: ${[tool, fresh.engine && `yt-dlp ${fresh.engine}`].filter(Boolean).join(' and ')}`, 'Update', again);
      else show(fresh.done ? 'Everything is up to date' : '');
    }

    async function hear() {
      if (updating || newer(VERSION, helper) || !(on('updates') || newer(helper, VERSION))) return; // an older helper would not understand the question
      try {
        use({ ...await api('/update', { do: on('updates') ? 'look' : 'state' }, 30000), problem: '' }); // an old problem says nothing about the next try
        if (fresh.step) update('state'); // another page started it
      } catch (e) { /* it is asked again when the panel opens the next time */ }
    }

    // Shows each step until the helper has done all of them. Says whether it worked.
    async function update(what) {
      if (updating) return false;
      const say = (step) => { fresh = { ...fresh, step, problem: '' }; drawNews(); };
      updating = true;
      say(fresh.step || 'Asking the helper');
      try {
        await ready(launch, () => say('Your browser may ask to open the helper. Tick "Always allow" and click Open.'));
        if (what === 'all' && newer(VERSION, helper)) throw new Error('The helper is older than this button. Run the setup file again.'); // it would only look for yt-dlp
        let misses = 0;
        let now = await api('/update', { do: what }, 20000);
        while (now.step) {
          say(now.step);
          await sleep(300);
          try { now = await api('/update', { do: 'state' }); misses = 0; } catch (e) { // the new version starts
            if (++misses === 20 && !SOCKET) launch();
            if (misses > 60) throw new Error('The helper did not come back. Run the setup file again.');
          }
        }
        updating = false;
        use({ ...now, done: what === 'all' && !now.problem });
        if (what === 'all' && newer(helper, VERSION)) replace();
        poll(true);
      } catch (e) { updating = false; fresh = { ...fresh, step: '', problem: e.message }; drawNews(); }
      return !fresh.problem;
    }

    // Opens the page where the script manager asks whether it may replace this button
    async function replace() {
      try {
        await ready(launch, () => {}); // the panel can be open for longer than the helper
        const { page } = await api('/update', { do: 'page' });
        typeof GM_openInTab === 'function' ? GM_openInTab(page, { active: true }) : window.open(page);
      } catch (e) { fresh = { ...fresh, problem: e.message }; drawNews(); }
    }

    // ---------- settings ----------

    // Built when the gear is clicked for the first time. Only the helper knows the folders, so it keeps them,
    // and the script remembers its last answer to show it at once.
    let prefs = null;
    function buildPrefs() {
      const videos = /Mac/.test(navigator.platform) ? 'Movies' : 'Videos';
      const option = (text, about, checked, change) => {
        const box = el('input', { type: 'checkbox', checked });
        box.setAttribute('role', 'switch');
        box.addEventListener('change', () => change(box.checked));
        return el('label', { className: 'opt' }, el('div', { className: 'text' }, text, el('div', { className: 'sub', textContent: about })), box);
      };
      const keep = (name) => (value) => { GM_setValue(name, value); show(); };
      const places = [false, true].map((beside) => {
        const c = pill(beside ? 'Next to it, as .srt' : 'Inside the video');
        c.addEventListener('click', () => keep('beside')(beside));
        return c;
      });
      const place = el('div', { className: 'part set' }, ...places);

      let folders = saved('settings', { choose: false });
      const status = el('div', { className: 'note' });
      const say = (text, bad) => { status.hidden = !text; status.className = 'note' + (bad ? ' bad' : ''); status.replaceChildren(...(bad || !text ? [text] : [el('span', { className: 'spin' }), text])); if (bad) status.scrollIntoView({ block: 'nearest' }); };
      const take = (now) => { folders = now; GM_setValue('settings', { ...now, picking: '' }); show(); };
      let clicks = 0;
      const ask = async (params) => {
        clicks++;
        say('Asking the helper');
        try {
          await ready(launch, () => say('Your browser may ask to open the helper. Tick "Always allow" and click Open.'));
          take(await api('/settings', params));
          if (folders.picking) say(`Choose the ${folders.picking === 'cookies' ? 'file' : 'folder'} in the window that opened`);
          while (folders.picking) { await sleep(300); take(await api('/settings')); }
          const bad = params.pick && folders.problem;
          say(bad || '', !!bad);
        } catch (e) { folders.picking = ''; say(e.message, true); show(); }
      };
      const where = [['music', 'Music'], ['videos', videos], ['cookies', 'cookies.txt']].map(([kind, text]) => {
        const path = el('div', { className: 'sub path' });
        const gone = el('div', { className: 'sub gone', textContent: kind === 'cookies' ? 'This file is gone. Choose another one.' : 'This folder is gone. Connect its drive, or choose another one.' });
        const pick = pill('Choose');
        pick.setAttribute('aria-label', kind === 'cookies' ? 'Choose the file with the login' : `Choose the folder for ${kind}`);
        pick.addEventListener('click', () => ask({ pick: kind }));
        return { kind, path, gone, pick, node: el('div', { className: 'where' }, el('div', { className: 'text' }, text, path, gone), pick) };
      });
      const choose = option('Choose where to save', `When this is off, music goes to Music and videos go to ${videos}.`, false, (value) => ask({ choose: value ? 1 : 0 }));
      const login = option('Videos that need a login', 'Uses your login only when a video does not work without it. YouTube can block an account that is used this way.', false, (value) => ask({ login: value ? 1 : 0 }));
      const sources = el('div', { className: 'set' });
      const source = el('div', { className: 'part' }, el('div', { className: 'sub', textContent: 'Choose where the login comes from.' + (/Win/.test(navigator.platform) ? ' On Windows, Firefox is the only browser that can be read. For the others, use a cookies.txt file.' : '') }), sources);
      const check = pill('Update');
      check.addEventListener('click', () => { closePrefs(); update('all'); });

      function show() {
        places.forEach((c, i) => c.setAttribute('aria-pressed', String(on('beside') === !!i)));
        place.hidden = !on('subs');
        choose.querySelector('input').checked = folders.choose;
        login.querySelector('input').checked = !!folders.login;
        source.hidden = !folders.login;
        sources.replaceChildren(...[...(folders.browsers || []), 'cookies.txt'].map((name) => {
          const from = name === 'cookies.txt' ? 'file' : name.toLowerCase();
          const c = pill(name, { disabled: !!folders.picking });
          c.setAttribute('aria-pressed', String(folders.from === from));
          c.addEventListener('click', () => ask(from === 'file' && !folders.cookies.path ? { pick: 'cookies' } : { from }));
          return c;
        }));
        for (const w of where) {
          const now = folders[w.kind] || {};
          w.node.hidden = w.kind === 'cookies' ? !folders.login || folders.from !== 'file' : !folders.choose;
          w.pick.disabled = !!folders.picking;
          w.path.textContent = now.path || '';
          w.gone.hidden = !now.gone;
        }
      }
      const back = round('Back', 'M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z');
      back.addEventListener('click', () => { closePrefs(); gear.focus(); });
      const node = el('div', { className: 'prefs' }, el('div', { className: 'head' }, back, 'Settings'), el('div', { className: 'scroll' },
        option('Cover in music files', 'The picture of the video. WAV files cannot hold one.', on('cover'), keep('cover')),
        option('Chapters in videos', 'So a player such as VLC can jump between them.', on('chapters'), keep('chapters')),
        option('Subtitles', 'You choose the languages below the formats.', on('subs'), keep('subs')), place,
        choose, ...where.slice(0, 2).map((w) => w.node), login, source, where[2].node, status,
        option('Look for new versions', 'Asks GitHub once a day, only while you use YT Download.', on('updates'), (value) => { keep('updates')(value); drawNews(); }),
        el('div', { className: 'where' }, el('div', { className: 'text' }, 'YT Download and yt-dlp', el('div', { className: 'sub', textContent: 'This is version ' + VERSION })), check)));
      say('');
      // Never starts the helper on Windows, and never undoes a click that came before the answer
      const refresh = () => { const before = clicks; ping(SOCKET ? 5000 : 600).then(() => api('/settings')).then((now) => { if (clicks === before) take({ ...now, picking: '' }); }, () => {}); };
      return { node, back, show, refresh };
    }
    function openPrefs() {
      if (!prefs) { prefs = buildPrefs(); panel.append(prefs.node); }
      panel.classList.add('setting');
      prefs.node.hidden = false;
      prefs.show();
      prefs.refresh();
      prefs.back.focus();
    }
    function closePrefs(all) {
      if (!panel.classList.contains('setting')) return false;
      panel.classList.remove('setting');
      prefs.node.hidden = true;
      if (!all && /in the settings$/.test(problem)) look(pageLink(), isList()); else draw(); // the site is asked again, because now it can work
      return true;
    }
    gear.addEventListener('click', openPrefs);

    // ---------- open and close ----------

    const pageLink = () => { const yt = YT && youTube(); return yt ? yt.url || yt.list : location.href.split('#')[0]; };
    const isList = () => { const yt = YT && youTube(); return !!yt && !yt.url; };

    // YouTube has buttons to the right of this one, so in a narrow window the left side would be out of sight
    function fitWindow() {
      panel.style.right = '';
      const { left } = panel.getBoundingClientRect();
      if (left < 12) panel.style.right = left - 12 + 'px';
    }

    function open() {
      panel.hidden = false;
      fitWindow();
      addEventListener('resize', fitWindow);
      main.setAttribute('aria-expanded', 'true');
      document.addEventListener('pointerdown', outside, true);
      heard = false;
      fresh = { ...fresh, problem: '', done: false };
      drawNews();
      drawJobs();
      look(pageLink(), isList());
    }
    function close() {
      if (panel.hidden) return;
      closePrefs(true);
      visit++; // drop answers that are still on their way
      panel.hidden = true;
      removeEventListener('resize', fitWindow);
      frame.style.display = 'none';
      main.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', outside, true);
    }
    // With "Only a part" open you also click in the video, to find the end
    function outside(e) { if (cut.hidden && !e.composedPath().includes(host)) close(); }

    main.addEventListener('click', () => (panel.hidden ? open() : close()));
    host.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') { if (closePrefs()) gear.focus(); else { close(); main.focus(); } } });
    for (const t of ['keypress', 'keyup']) host.addEventListener(t, (e) => e.stopPropagation()); // the page has shortcuts for the numbers you type
    listLink.addEventListener('click', () => {
      if (items.length < 2) return look(youTube().list, true);
      touched = true;
      takePart(chosen.size === items.length ? 'none' : 'all');
      draw();
    });
    clear.addEventListener('click', () => act('/clear'));
    hide.addEventListener('click', () => { GM_setValue('hidden', [...saved('hidden', []), HOST]); close(); host.hidden = true; });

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
    document.addEventListener('yt-navigate-finish', (e) => { opened = e; refresh(); });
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
    if (!saved('hidden', []).includes(HOST)) show();
  }
  for (const t of ['loadedmetadata', 'load']) document.addEventListener(t, notice, true);
  GM_registerMenuCommand('Download from this page', () => { show(); getUi().open(); });

  // The setup page waits for this hello. The number tells tabs with an older button that they only have to be loaded again.
  if (HOST === '127.0.0.1' && location.port === '47813') { GM_setValue('version', VERSION); ping(3000).catch(() => {}); }
})();
