// Discovery probe (NOT the shipped reader): for an anime page it reports WHERE the MAL/AniList id lives and HOW
// the episode list is structured — so we learn "what to look for" before generalizing. Optional search step opens
// a series by name first.   npx electron discover-anime.cjs <siteUrlOrSeriesUrl> [searchTerm]
const { app, BrowserWindow } = require('electron');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const WAIT_MS = Number(process.env.WAIT_MS || 6500);
const [START, TERM] = process.argv.slice(2);

function DISCOVER() {
  var out = { url: location.href, title: document.title, mal: {}, episodes: {} };
  var html = document.documentElement.innerHTML, m;
  // --- WHERE is the MAL/AniList id? ---
  var links = [], re1 = /(myanimelist\.net|anilist\.co)\/anime\/(\d+)/gi;
  while ((m = re1.exec(html)) && links.length < 6) links.push(m[0]);
  var dataAttrs = [], all = document.querySelectorAll('*');
  for (var i = 0; i < all.length && dataAttrs.length < 8; i++) {
    var a = all[i];
    for (var j = 0; j < a.attributes.length; j++) {
      var at = a.attributes[j];
      if (/mal|anilist/i.test(at.name) && /^\d{1,7}$/.test(at.value)) dataAttrs.push({ tag: a.tagName.toLowerCase(), name: at.name, value: at.value });
    }
  }
  var jsonKeys = [], re2 = /["'](mal_?id|malId|idMal|anilist_?id|anilistId|idAniList)["']\s*[:=]\s*"?(\d{1,7})/gi;
  while ((m = re2.exec(html)) && jsonKeys.length < 10) jsonKeys.push(m[1] + '=' + m[2]);
  var globals = {};
  ['__NEXT_DATA__', '__NUXT__', '__remixContext', '__INITIAL_STATE__', '__APOLLO_STATE__', '__svelte', '__sveltekit'].forEach(function (k) {
    if (window[k]) { var s = ''; try { s = JSON.stringify(window[k]); } catch (e) {} globals[k] = { hasMal: /idMal|mal_?id|myanimelist/i.test(s || ''), idMal: (s.match(/["'](?:idMal|mal_?id)["']\s*:\s*(\d+)/i) || [])[1] || null }; }
  });
  out.mal = { idLinks: links, dataAttrs: dataAttrs, jsonKeys: jsonKeys, globals: globals };
  // --- HOW are episodes structured? ---
  var anchors = [].slice.call(document.querySelectorAll('a[href]')).filter(function (x) {
    var t = (x.textContent || '').trim();
    return /(?:episode|\bep\b|folge)\s*[.:#-]?\s*\d/i.test(t) || /^\s*\d{1,4}\s*$/.test(t) || /(?:\/ep[-\/]|\/episode)/i.test(x.getAttribute('href') || '');
  });
  // non-anchor clickable tiles carrying an episode number (the SPA pattern)
  var tiles = [].slice.call(document.querySelectorAll('button,[role="button"],li,div')).filter(function (x) {
    if (x.querySelector && x.querySelector('a[href]')) return false; // counted as anchor already
    var t = (x.textContent || '').trim();
    return t.length < 30 && (/(?:episode|\bep\b)\s*[.:#-]?\s*\d/i.test(t) || /^\d{1,4}$/.test(t));
  });
  var pager = [];
  document.querySelectorAll('[class*="pag" i],[class*="range" i],[class*="season" i],[class*="staffel" i],select,[role="tablist"]').forEach(function (e) {
    if (pager.length >= 8) return; var t = (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 50); if (t) pager.push(e.tagName.toLowerCase() + (e.className ? '.' + String(e.className).slice(0, 24) : '') + ' → ' + t);
  });
  var vis = function (x) { return x.offsetParent !== null; }; // false for display:none ancestors (hidden ranges)
  var dm = [].slice.call(document.querySelectorAll('a[data-mal],[data-mal-id],[data-mal]'));
  out.episodes = {
    anchorEpisodes: anchors.length,
    anchorVisible: anchors.filter(vis).length, // anchorEpisodes >> anchorVisible ⇒ extra ranges ARE in the DOM, just hidden
    dataMalAnchors: dm.length,
    dataMalVisible: dm.filter(vis).length,
    sampleAnchor: anchors[0] ? { cls: (anchors[0].className || '').slice(0, 40), href: (anchors[0].getAttribute('href') || '').slice(0, 60), text: (anchors[0].textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) } : null,
    nonAnchorTiles: tiles.length,
    sampleTile: tiles[0] ? { tag: tiles[0].tagName.toLowerCase(), cls: (tiles[0].className || '').slice(0, 40), text: (tiles[0].textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30) } : null,
    pager: pager,
  };
  return out;
}

(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1366, height: 900, webPreferences: { partition: 'persist:discover', backgroundThrottling: false } });
  win.webContents.setUserAgent(UA);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const load = async (u) => { try { await Promise.race([win.loadURL(u), new Promise((_, rej) => setTimeout(() => rej(new Error('t')), 22000))]); } catch (e) {} };
  const ev = (js) => win.webContents.executeJavaScript(js, true).catch(() => null);
  await load(START);
  await sleep(WAIT_MS);
  if (TERM) {
    await ev(`(function(){function set(i,v){var d=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value');d.set.call(i,v);i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new Event('change',{bubbles:true}));}var i=document.querySelector('input[type=search],input[name=keyword],input[name=q],input[placeholder*=search i],input[name*=search i],input[aria-label*=search i],input[type=text]');if(!i)return false;i.focus();set(i,${JSON.stringify(TERM)});var f=i.closest('form');if(f){try{f.requestSubmit?f.requestSubmit():f.submit();}catch(e){}}['keydown','keyup'].forEach(function(t){i.dispatchEvent(new KeyboardEvent(t,{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true}));});return true;})()`);
    await sleep(WAIT_MS);
    const link = await ev(`(function(){var o=location.origin,ls=[].slice.call(document.querySelectorAll('a[href]'));var det=ls.filter(function(a){try{var u=new URL(a.href);return u.origin===o&&/\\/(anime|series|info|details?|title|watch)\\//i.test(u.pathname);}catch(e){return false;}});var op=det.filter(function(a){return /one[-_ ]?piece/i.test(a.href+' '+(a.textContent||''));});return (op[0]||det[0]||{}).href||null;})()`);
    if (link) { await load(link); await sleep(WAIT_MS); }
  }
  // If we still aren't on a series page, hop to a One Piece-ish detail/watch link (handles search-results pages).
  const epCount = await ev("(function(){return document.querySelectorAll('a[data-mal],a[href*=\"/ep-\"],a[href*=\"-episode-\"]').length;})()");
  if (!epCount || epCount < 3) {
    const op = await ev("(function(){var o=location.origin,ls=[].slice.call(document.querySelectorAll('a[href]'));var m=ls.filter(function(a){return /one[-_ ]?piece/i.test(a.href+' '+(a.textContent||''));});var det=m.filter(function(a){try{var u=new URL(a.href);return u.origin===o&&/\\/(watch|anime|series|info)\\//i.test(u.pathname);}catch(e){return false;}});return (det[0]||m[0]||{}).href||null;})()");
    if (op) { await load(op); await sleep(WAIT_MS); }
  }
  const rep = await ev('(' + DISCOVER.toString() + ')()');
  console.log('DISCOVER ' + JSON.stringify(rep));
  app.quit();
})();
