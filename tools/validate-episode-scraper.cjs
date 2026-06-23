// Standalone live validator for the anime episode-list + MAL-id scraper. Loads each URL (arg) in a hidden
// Electron window using the SHIPPED scraper, waits for SPA render / Cloudflare, runs it, prints the result.
//   npx electron validate-episode-scraper.cjs <url> [url...]
const { app, BrowserWindow } = require('electron');
const { scrapeEpisodesAndMal } = require('./electron/ext/anime/index.cjs');
const SNIPPET = '(' + scrapeEpisodesAndMal.toString() + ')()';
const URLS = process.argv.slice(2).filter((a) => /^https?:/i.test(a));
const WAIT_MS = Number(process.env.WAIT_MS || 7000);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');

(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1366, height: 900, webPreferences: { partition: 'persist:validate', backgroundThrottling: false } });
  win.webContents.setUserAgent(UA);
  const summarize = (res) => res
    ? { episodes: (res.episodes || []).length, withUrl: (res.episodes || []).filter((e) => e.url).length, malId: res.malId, urls: (res.episodes || []).slice(0, 3).map((e) => e.number + ' → ' + (e.url || '(NO URL)').replace(/^https?:\/\//, '').slice(0, 60)) }
    : null;
  // On a homepage with no episode list, hop to the first same-origin watch/series/episode link and try there.
  const FIND_LINK = "(function(){var o=location.origin,ls=[].slice.call(document.querySelectorAll('a[href]')),det=null,wat=null;for(var i=0;i<ls.length;i++){try{var u=new URL(ls[i].href);if(u.origin!==o)continue;var p=u.pathname;if(!det&&/\\/(anime|series|info|details?|title)\\//i.test(p))det=u.href;else if(!wat&&/(\\/watch|\\/episode|\\/ep[-\\/])/i.test(p)&&!/latest/i.test(p))wat=u.href;}catch(e){}}return det||wat||null;})()";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const loadSafe = async (u) => { try { await Promise.race([win.loadURL(u), new Promise((_, rej) => setTimeout(() => rej(new Error('load-timeout')), 22000))]); } catch (e) { /* proceed with whatever rendered */ } };
  for (const url of URLS) {
    const out = { url };
    try {
      await loadSafe(url);
      await sleep(WAIT_MS);
      let res = await win.webContents.executeJavaScript(SNIPPET, true);
      out.pageTitle = win.webContents.getTitle();
      let isHome = true; try { isHome = new URL(win.webContents.getURL()).pathname.replace(/\/+$/, '') === ''; } catch (e) {}
      if (isHome || !res || (res.episodes || []).length < 2) { // a homepage "latest" grid is cross-series → always hop to a real series page
        const link = await win.webContents.executeJavaScript(FIND_LINK, true).catch(() => null);
        if (link) {
          out.followed = link;
          await loadSafe(link);
          await sleep(WAIT_MS);
          res = await win.webContents.executeJavaScript(SNIPPET, true);
          out.pageTitle = win.webContents.getTitle();
        }
      }
      out.result = summarize(res);
    } catch (e) { out.error = String((e && e.message) || e); }
    console.log('RESULT ' + JSON.stringify(out));
  }
  app.quit();
})();
