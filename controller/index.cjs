// Anime CONTROLLER extension (capture facet only — the stream is normal HLS the receiver core already plays).
// Anime hosts (anisuge.tv, embedding megaplay.buzz — see [[anisuge-uses-jwplayer]]) give us no usable in-page
// identity for skip data: there's NO MAL/AniList id in the DOM, JW's getPlaylist() holds only the current
// stream, and <title>/og:title go STALE on in-page (replaceState) episode switches. So we don't scrape any of
// that — we reuse the project's DEDICATED title resolver (controllers/desktop/title.js), which already solves the
// staleness (direct-fetches the current, replaceState-updated URL's <head>, slug `/ep-N` fallback) and hands us
// a cleaned "<Series> Episode <N>" via casting.cjs `resolveTitle` (passed in as pageInfo.title).
//
// All the ANIME-SPECIFIC work lives here (the receiver's chapter resolver is generic and domain-agnostic): we
// resolve the series → MAL id ourselves (AniList, Jikan fallback; via ctx.http) and emit an ordered `chapters`
// SOURCE list (highest priority first): our jsDelivr-hosted skip MIRROR (anime-skip repo) as the PRIMARY
// `url-fetch` source, then the live AniSkip API as a FALLBACK `url-fetch`. The mirror ships every candidate
// submission (one per distinct encode length); the receiver's `select` keeps, per skip type, the one whose length
// is nearest the real playback duration — so op AND ed both survive, accurately timed. The live fallback (with
// episodeLength=0, which returns both types) covers anime not yet in the daily mirror; the receiver shows it
// immediately and upgrades to the mirror once that resolves post-load. matchRef returns null (no static URL→ref).

// A resolved cast title → { title, episode }. Handles "<Series> Episode <N>", "<Series> · Episode <N>" (the
// slug-humanized form), and "<Series> Ep <N>"; a title with no episode marker (movie/OVA) → episode 1.
function parseTitleEpisode(resolved) {
  const t = String(resolved || '').trim();
  if (!t) return null;
  const m = /^(.*?)\s*[·:|–—-]?\s*\b(?:Episode|Ep)\.?\s*(\d{1,4})\b/i.exec(t);
  if (m && m[1].trim()) return { title: m[1].trim(), episode: Number(m[2]) };
  return { title: t, episode: 1 };
}

// Carousel label shown under each episode thumbnail: "Ep<n>. <title>". Strips a leading "Episode N"/"Ep N"/"N."
// the scraped title may already carry, so we never render "Ep1. Episode 1". No number → just the title.
function episodeLabel(n, title) {
  const t = String(title || '').trim()
    .replace(/^(?:episode|ep|folge|cap[ií]tulo)\s*\.?\s*\d+\s*[.:)\-–—]?\s*/i, '')
    .replace(/^\d+\s*[.:)\-–—]\s+/, '')
    .trim();
  if (n == null || !isFinite(n)) return String(title || '').trim();
  return 'Ep' + n + (t ? '. ' + t : '');
}

// Symmetric, punctuation-agnostic fold for comparing titles: lowercase, all non-alphanumerics → space, collapse.
// "Frieren: Beyond Journey's End" and "…Journey’s End" both fold to "frieren beyond journey s end", so a straight
// vs curly apostrophe (or a colon, dash, …) stops being a distinguishing character on EITHER side. We never
// rewrite the query — we just don't let punctuation decide the match.
function normTitle(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}
// Similarity (0..1) of a candidate NAME against the ALREADY-folded query (qNorm + its token set qTokens, folded
// once by the caller): 1 for an exact normalized match, else Jaccard token overlap.
function titleSim(name, qNorm, qTokens) {
  const n = normTitle(name);
  if (!n || !qNorm) return 0;
  if (n === qNorm) return 1;
  const N = new Set(n.split(' '));
  var inter = 0;
  N.forEach(function (t) { if (qTokens.has(t)) inter += 1; });
  return inter / (N.size + qTokens.size - inter);
}
const MATCH_FLOOR = 0.6; // below this we DON'T trust the match → emit no skip data (better than wrong intro times)
// From AniList's relevance-ranked candidates, pick the idMal whose OWN name (romaji/english/native/synonym) best
// matches our query under the fold — NOT AniList's #1. Its search is punctuation-sensitive, so the right show
// often isn't first (a straight-apostrophe English title ranks the correct entry below a spoiler-named special).
// Returns null if nothing clears MATCH_FLOOR, so an unidentifiable title yields no skip data rather than a wrong id.
function bestMalMatch(media, title) {
  const qNorm = normTitle(title), qTokens = new Set(qNorm.split(' ')); // fold the query ONCE, not per candidate/name
  var best = null, bestScore = 0;
  for (var i = 0; i < (media || []).length; i += 1) {
    var m = media[i];
    if (!m || !m.idMal) continue;
    var names = [m.title && m.title.romaji, m.title && m.title.english, m.title && m.title.native].concat(m.synonyms || []);
    var s = 0;
    for (var k = 0; k < names.length; k += 1) { var x = titleSim(names[k], qNorm, qTokens); if (x > s) s = x; }
    if (s > bestScore) { bestScore = s; best = m.idMal; }
  }
  return bestScore >= MATCH_FLOOR ? best : null;
}

// series title → MAL id: pull AniList's top candidates and score them ourselves (above). Cached per title.
async function searchAniList(http, title) {
  const res = await http('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query: 'query($s:String){Page(perPage:8){media(search:$s,type:ANIME){idMal title{romaji english native} synonyms}}}', variables: { s: title } }),
  });
  if (!res || (typeof res.status === 'number' && res.status >= 400)) return null;
  try { const d = JSON.parse(await res.text()); return bestMalMatch(d && d.data && d.data.Page && d.data.Page.media, title); } catch { return null; }
}
// Jikan (MAL search) fallback — DISABLED for now (rate-limited + flaky); kept behind a flag to re-enable later.
const JIKAN_ENABLED = false;
async function searchJikan(http, title) {
  if (!JIKAN_ENABLED) return null; // no-op early out; flip JIKAN_ENABLED to restore the fallback
  const res = await http('https://api.jikan.moe/v4/anime?limit=1&q=' + encodeURIComponent(title));
  if (!res || (typeof res.status === 'number' && res.status >= 400)) return null;
  try { const d = JSON.parse(await res.text()); return (d && Array.isArray(d.data) && d.data[0] && d.data[0].mal_id) || null; } catch { return null; }
}

// Our jsDelivr-hosted skip MIRROR: ONE file per anime (every episode), keyed by MAL id — see the anime-skip repo.
// jsDelivr's CDN edge IS the cache, so we keep none of our own. Shape: { malId, episodes: { "<ep>": [ {type,s,e,
// len?,votes}, … ] } } — an array of candidate submissions per episode (one per distinct encode length), times in
// seconds. `len` is the episode length each was timed against.
const SKIP_CDN = 'https://cdn.jsdelivr.net/gh/aniext414/anime-skip@main/data/skip';
const SKIP_LABEL = { op: 'Intro', ed: 'Outro', recap: 'Recap' };

// PRIMARY: the whole-series mirror file; `items` selects THIS episode's candidate array, then the receiver's
// `select` keeps, per skip type, the candidate whose recorded length is nearest the real playback duration (votes
// break ties). So both op and ed survive, each from the submission timed against the encode most like ours — no
// length filter dropping a type. NOTE: the `items` path is dotted, so a non-integer episode key ("5.5", ≈0.01% of
// the data) can't be addressed and falls through to the live source below; acceptable.
function mirrorSource(malId, episode) {
  return {
    url: `${SKIP_CDN}/${malId}.json`,
    items: `episodes.${episode}`, start: 's', end: 'e', title: 'type',
    skipValues: ['op', 'ed', 'recap'], titleMap: SKIP_LABEL,
    select: { group: 'type', sort: [{ by: 'len', near: true }, { by: 'votes', dir: 'desc' }] },
  };
}

// FALLBACK: the live AniSkip API. episodeLength=0 returns the most-voted op AND ed regardless of length — passing
// the real length FILTERS server-side and silently drops the type whose submissions used a different length (the
// "intro but no outro" bug). Covers anime not yet in the daily mirror. Times are unscaled (a fallback), and the
// receiver upgrades to the higher-priority mirror once that resolves.
function aniskipSource(malId, episode) {
  return {
    url: `https://api.aniskip.com/v2/skip-times/${malId}/${episode}?types[]=op&types[]=ed&episodeLength=0`,
    items: 'results', start: 'interval.startTime', end: 'interval.endTime', title: 'skipType',
    skipValues: ['op', 'ed', 'mixed-op', 'mixed-ed', 'recap'],
    titleMap: { op: 'Intro', ed: 'Outro', 'mixed-op': 'Intro', 'mixed-ed': 'Outro', recap: 'Recap' },
  };
}

// The ordered `chapters` source list for one episode: the mirror (PRIMARY — all candidates, receiver picks the
// best per type) then live AniSkip (FALLBACK). Both are `url-fetch` the receiver resolves JIT, so no per-episode
// data needs fetching here — a 404 from either just yields no chapters and the next source covers it.
function chapterSourcesFor(malId, episode) {
  return [
    { type: 'url-fetch', data: mirrorSource(malId, episode) },
    { type: 'url-fetch', data: aniskipSource(malId, episode) },
  ];
}

// Runs IN THE PAGE via helpers.probe (stringified with .toString(), so it must reference ONLY page globals —
// document/location/URL/Map — never module scope). GENERIC across anime sites: it reads the RENDERED DOM, so
// whether the site is SSR or a SPA backed by an API, by watch-time the episode list is laid out the same way —
// a cluster of links carrying a sequential episode number. No per-site selectors. Returns
// { episodes:[{url,number,title,thumb}], current, malId } or null. The MAL id (the user found anisuge embeds it
// in the episode list) is read straight from the page — an EXACT id beats our fuzzy title→AniList match.
function scrapeEpisodesAndMal() {
  try {
    var abs = function (u) { try { return new URL(u, location.href).href; } catch (e) { return u || ''; } };
    var TXT = /(?:episode|\bep\b|folge|cap[ií]tulo|серия|الحلقة)\s*[.:#-]?\s*(\d{1,4}(?:\.\d+)?)/i;
    var HREF = /(?:[/?&](?:ep|episode|e|watch|video)[-_/=]?|[-_/])(\d{1,4}(?:\.\d+)?)(?:[/?#]|$)/i;
    var ONLY = /^\s*(\d{1,4}(?:\.\d+)?)\s*$/;
    var sig = [], m;
    // An episode ITEM carries a number signal. Collect BOTH <a href> links AND non-anchor tiles/rows (SPA cards
    // like miruro/animex, table cells like aniworld) — by watch-time they're all in the rendered DOM. A tile with
    // no inner <a> has no URL (SPA click-routing) → url '' (display-only; playback is the controller's job).
    var add = function (el, leafOnly) {
      var txt = (el.textContent || '').trim();
      if (leafOnly && txt.length > 60) return; // a tile/row is ONE entry, not a big container
      var n = null;
      if ((m = TXT.exec(txt)) || (m = ONLY.exec(txt))) n = parseFloat(m[1]);
      var href = el.tagName === 'A' ? (el.getAttribute('href') || '') : '';
      if (n == null && href && (m = HREF.exec(href))) n = parseFloat(m[1]);
      if (n == null) { var dv = el.getAttribute('data-ep') || el.getAttribute('data-episode') || el.getAttribute('data-number') || el.getAttribute('data-index'); if (dv && ONLY.test(dv)) n = parseFloat(dv); }
      if (n == null || !isFinite(n) || n < 0 || n > 5000) return;
      var url = href; if (!url && el.querySelector) { var na = el.querySelector('a[href]'); if (na) url = na.getAttribute('href') || ''; }
      var img = el.querySelector ? el.querySelector('img') : null;
      var thumb = img ? (img.getAttribute('data-src') || img.getAttribute('src') || '') : '';
      sig.push({ el: el, n: n, txt: txt.slice(0, 80), url: url ? abs(url) : '', thumb: thumb ? abs(thumb) : '' });
    };
    [].slice.call(document.querySelectorAll('a[href]')).forEach(function (a) { add(a, false); });
    // …and non-anchor tiles/rows with a semantic hook (button/li/table cell, or an episode-y class). Bare hashed-
    // class <div> grids (some SPAs, e.g. miruro) need a per-site adapter — a blanket div/span scan adds noise for
    // no confirmed gain. Skip anchor-containing elements (the anchor was already considered).
    [].slice.call(document.querySelectorAll('button,[role="button"],li,td,[class*="episode" i],[class*="ep-" i]')).forEach(function (el) {
      if (el.tagName === 'A' || (el.querySelector && el.querySelector('a[href]'))) return;
      add(el, true);
    });
    // Group the numbered links by a stable container (parent's parent — the list element), score each by how many
    // DISTINCT, roughly-SEQUENTIAL numbers it holds; the winner is the episode list (beats related/season grids).
    var groups = new Map(), best = null, bestScore = -1, j;
    for (j = 0; j < sig.length; j++) {
      var p = sig[j].el.parentElement, key = (p && p.parentElement) || p || document.body;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(sig[j]);
    }
    groups.forEach(function (arr) {
      if (arr.length < 2) return;
      var distinct = {}, k; for (k = 0; k < arr.length; k++) distinct[arr[k].n] = 1;
      var sorted = arr.map(function (x) { return x.n; }).sort(function (x, y) { return x - y; });
      var seq = 0, s; for (s = 1; s < sorted.length; s++) if (sorted[s] - sorted[s - 1] <= 2) seq++;
      var score = Object.keys(distinct).length + seq;
      if (score > bestScore) { bestScore = score; best = arr; }
    });
    var eps = [], q;
    if (best) {
      best.sort(function (x, y) { return (x.el.compareDocumentPosition(y.el) & 4) ? -1 : 1; }); // DOM order
      var seen = {};
      for (q = 0; q < best.length; q++) {
        var e = best[q]; if (seen[e.n]) continue; seen[e.n] = 1;
        eps.push({ url: e.url, number: e.n, title: ((e.el.getAttribute && e.el.getAttribute('title')) || e.txt || ('Episode ' + e.n)).slice(0, 80), thumb: e.thumb });
      }
    }
    var cur = -1, here = location.href.replace(/[#?].*$/, ''), r;
    for (r = 0; r < eps.length; r++) if (eps[r].url && eps[r].url.replace(/[#?].*$/, '') === here) { cur = r; break; }
    if (cur < 0 && best) for (r = 0; r < best.length; r++) if (/\b(active|current|selected|playing|watching)\b/i.test(best[r].el.className || '')) { cur = r; break; }
    var malId = null;
    var ml = document.querySelector('a[href*="myanimelist.net/anime/"]');
    if (ml && (m = /anime\/(\d+)/.exec(ml.getAttribute('href') || ''))) malId = parseInt(m[1], 10);
    if (!malId) { var de = document.querySelector('[data-mal-id],[data-mal],[data-malid]'); if (de) { var dv = de.getAttribute('data-mal-id') || de.getAttribute('data-mal') || de.getAttribute('data-malid'); if (/^\d+$/.test(dv || '')) malId = parseInt(dv, 10); } }
    if (!malId) { var h = document.documentElement.innerHTML; if ((m = /["'](?:mal_?id|malId|idMal)["']\s*[:=]\s*"?(\d{1,7})/i.exec(h)) || (m = /myanimelist\.net\/+anime\/+(\d+)/i.exec(h))) malId = parseInt(m[1], 10); }
    // Series/season poster — a fallback thumbnail for episodes with no image of their own. og:image is the series
    // poster on most sites; when it's a generic site logo (e.g. aniworld), fall back to a cover/poster element.
    var poster = '', og = document.querySelector('meta[property="og:image"],meta[name="og:image"]');
    if (og) poster = og.getAttribute('content') || '';
    if (!poster || /logo|facebook|default|placeholder|banner|site[-_]?logo/i.test(poster)) {
      var pc = document.querySelector('img[class*="poster" i],img[class*="cover" i],img[class*="thumbnail" i],[class*="poster" i] img,[class*="cover" i] img');
      if (pc) poster = pc.getAttribute('data-src') || pc.getAttribute('src') || poster;
    }
    poster = poster ? abs(poster) : '';
    return (eps.length || malId) ? { episodes: eps, current: cur, malId: malId, poster: poster } : null;
  } catch (e) { return null; }
}
const SCRAPE_JS = '(' + scrapeEpisodesAndMal.toString() + ')()';

module.exports = function makeAnimeExtension(ctx = {}) {
  const idMalCache = new Map(); // lower-cased title → Promise<number|null>
  function titleToMal(title) {
    const key = String(title || '').toLowerCase().trim();
    if (!key || typeof ctx.http !== 'function') return Promise.resolve(null);
    if (!idMalCache.has(key)) idMalCache.set(key, (async () => {
      try { const a = await searchAniList(ctx.http, title); if (a) return a; } catch { /* fall back */ }
      try { const j = await searchJikan(ctx.http, title); if (j) return j; } catch { /* give up */ }
      return null;
    })());
    return idMalCache.get(key);
  }

  return {
    matchRef: () => null,

    extract: async (pageInfo, helpers) => {
      const id = parseTitleEpisode(pageInfo && pageInfo.title);
      // Read the rendered page (generic DOM heuristic): the series' episode list + any MAL id it exposes.
      let dom = null;
      if (helpers && typeof helpers.probe === 'function') { try { dom = await helpers.probe(SCRAPE_JS); } catch { /* page gone / blocked */ } }
      // MAL id: prefer the page's OWN exact id over a fuzzy title→AniList match; fall back to the lookup only when
      // the page doesn't expose one.
      let malId = dom && Number.isInteger(dom.malId) ? dom.malId : null;
      if (!malId && id) malId = await titleToMal(id.title);

      const out = {};
      if (malId && id) out.chapters = chapterSourcesFor(malId, id.episode); // ordered: mirror primary + live AniSkip fallback
      if (dom && Array.isArray(dom.episodes) && dom.episodes.length > 1) { // the series' episode list → carousel
        out.playlist = dom.episodes.map((e) => {
          const item = { url: e.url, title: episodeLabel(e.number, e.title), thumb: e.thumb || dom.poster || '' }; // "Ep<n>. <title>"; own thumb, else the series poster
          if (malId) item.chapters = chapterSourcesFor(malId, e.number); // each queued episode carries its own sources → receiver resolves + auto-skips when it self-advances
          return item;
        });
        out.playlistCurrent = dom.current >= 0 ? dom.current : 0;
      }
      return Object.keys(out).length ? out : null;
    },
  };
};

module.exports.parseTitleEpisode = parseTitleEpisode; // exported for unit tests
module.exports.mirrorSource = mirrorSource;
module.exports.aniskipSource = aniskipSource;
module.exports.chapterSourcesFor = chapterSourcesFor;
module.exports.bestMalMatch = bestMalMatch;
module.exports.normTitle = normTitle;
module.exports.scrapeEpisodesAndMal = scrapeEpisodesAndMal; // exported so the live-validation console snippet matches what ships
module.exports.episodeLabel = episodeLabel;
