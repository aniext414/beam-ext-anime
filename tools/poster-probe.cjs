// Check what series/season poster imagery each site exposes (fallback thumbnail when episodes have none).
//   npx electron poster-probe.cjs <seriesUrl> [seriesUrl...]
const { app, BrowserWindow } = require('electron');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const WAIT_MS = Number(process.env.WAIT_MS || 6500);
const URLS = process.argv.slice(2).filter((a) => /^https?:/i.test(a));

function POSTER() {
  var meta = function (s) { var e = document.querySelector(s); return e ? (e.getAttribute('content') || e.getAttribute('href') || '') : ''; };
  var og = meta('meta[property="og:image"]') || meta('meta[name="og:image"]');
  var tw = meta('meta[name="twitter:image"]') || meta('meta[property="twitter:image"]');
  var ld = '';
  try { var s = document.querySelector('script[type="application/ld+json"]'); if (s) { var j = JSON.parse(s.textContent); var img = j.image || (j['@graph'] && j['@graph'][0] && j['@graph'][0].image); ld = (img && (img.url || img[0] || img)) || ''; } } catch (e) {}
  var pc = document.querySelector('img[class*="poster" i],img[class*="cover" i],img[class*="thumbnail" i],[class*="poster" i] img,[class*="cover" i] img,[class*="anime-poster" i] img');
  var posterEl = pc ? (pc.getAttribute('data-src') || pc.getAttribute('src') || '') : '';
  // per-episode thumbs: <img> inside elements that look like episode items
  var epImgs = 0;
  [].slice.call(document.querySelectorAll('a[href] img, [class*="episode" i] img, [class*="ep-" i] img, li img')).forEach(function (im) {
    var s = im.getAttribute('data-src') || im.getAttribute('src') || ''; if (/^https?:|^\//.test(s)) epImgs++;
  });
  return JSON.stringify({ ogImage: og.slice(0, 90), twitterImage: tw.slice(0, 70), jsonLd: String(ld).slice(0, 70), posterEl: posterEl.slice(0, 90), episodeImgs: epImgs });
}

(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, width: 1366, height: 900, webPreferences: { partition: 'persist:poster', backgroundThrottling: false } });
  win.webContents.setUserAgent(UA);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const url of URLS) {
    const out = { url };
    try {
      try { await Promise.race([win.loadURL(url), new Promise((_, rej) => setTimeout(() => rej(0), 22000))]); } catch (e) {}
      await sleep(WAIT_MS);
      out.poster = JSON.parse(await win.webContents.executeJavaScript('(' + POSTER.toString() + ')()', true));
    } catch (e) { out.error = String((e && e.message) || e); }
    console.log('POSTER ' + JSON.stringify(out));
  }
  app.quit();
})();
