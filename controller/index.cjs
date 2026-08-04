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
    // DISTINCT, roughly-SEQUENTIAL numbers it holds; the winner ANCHORS the episode list (beats related/season grids).
    var groups = new Map(), j;
    for (j = 0; j < sig.length; j++) {
      var p = sig[j].el.parentElement, key = (p && p.parentElement) || p || document.body;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(sig[j]);
    }
    var best = null, bestKey = null, bestScore = -1;
    groups.forEach(function (arr, gkey) {
      if (arr.length < 2) return;
      var distinct = {}, k; for (k = 0; k < arr.length; k++) distinct[arr[k].n] = 1;
      var sorted = arr.map(function (x) { return x.n; }).sort(function (x, y) { return x - y; });
      var seq = 0, s; for (s = 1; s < sorted.length; s++) if (sorted[s] - sorted[s - 1] <= 2) seq++;
      var score = Object.keys(distinct).length + seq;
      if (score > bestScore) { bestScore = score; best = arr; bestKey = gkey; }
    });
    // Gather EVERY range of the list, not just the winning one. A paginated episode list renders each range
    // (1-100, 101-170, …) as a SIBLING container, all present in the DOM at once — the ranges you're not on are
    // display:none. Merge sibling groups that CONTIGUOUSLY EXTEND the winner's number range (disjoint + adjacent to an
    // end), so 1-100 + 101-170 + 171-… stitch into one list, but a related/season/"latest" grid beside it (overlapping
    // or far-off numbers) can't inject wrong URLs for real episode numbers. Generic (no per-site selectors): a
    // single-list site has no siblings ⇒ no-op; DOM-order + de-dup below stitch the ranges into one 1..N list.
    var extent = function (arr) { var lo = Infinity, hi = -Infinity, z; for (z = 0; z < arr.length; z++) { if (arr[z].n < lo) lo = arr[z].n; if (arr[z].n > hi) hi = arr[z].n; } return { lo: lo, hi: hi }; };
    var picked = best ? best.slice() : [];
    if (best && bestKey && bestKey.parentElement) {
      var range = extent(best), sibs = [];
      groups.forEach(function (arr, gkey) { if (gkey !== bestKey && arr.length >= 2 && gkey.parentElement === bestKey.parentElement) sibs.push(arr); });
      var grew = true;
      while (grew) { // iterate so 1-100 → 101-170 → 171-240 chain even when each is adjacent to the PREVIOUS range
        grew = false;
        for (var si = 0; si < sibs.length; si++) {
          if (!sibs[si]) continue;
          var re = extent(sibs[si]);
          if ((re.lo > range.hi && re.lo - range.hi <= 2) || (re.hi < range.lo && range.lo - re.hi <= 2)) {
            picked = picked.concat(sibs[si]); range.lo = Math.min(range.lo, re.lo); range.hi = Math.max(range.hi, re.hi); sibs[si] = null; grew = true;
          }
        }
      }
    }
    var eps = [], q;
    if (picked.length) {
      picked.sort(function (x, y) { return (x.el.compareDocumentPosition(y.el) & 4) ? -1 : 1; }); // DOM order across ranges
      var seen = {};
      for (q = 0; q < picked.length; q++) {
        var e = picked[q]; if (seen[e.n]) continue; seen[e.n] = 1;
        eps.push({ url: e.url, number: e.n, title: ((e.el.getAttribute && e.el.getAttribute('title')) || e.txt || ('Episode ' + e.n)).slice(0, 80), thumb: e.thumb });
      }
    }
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
    return (eps.length || malId) ? { episodes: eps, malId: malId, poster: poster } : null; // host places the current episode (indexInList); no in-page `current`
  } catch (e) { return null; }
}
const SCRAPE_JS = '(' + scrapeEpisodesAndMal.toString() + ')()';

// Where does this episode sit in a scraped list? By canonical page URL, then (only when allowed) episode number.
// URL is the IDENTITY signal — it's unique to a series, so a URL match is what proves the episode BELONGS to this
// list. The episode-number fallback is only for PLACEMENT inside a list already known to be the right series (a
// paginated site can renumber/reflow, so the number locates the current item). It must NOT be used to decide list
// membership: a different show's current episode almost always shares a number with the old list (every series has
// an "ep 1"), so a number match across a STALE cache would wrongly reuse the previous show's playlist. -1 ⇒ not here.
function indexInList(episodes, curUrl, curNum, allowNumber = true) {
  if (!Array.isArray(episodes)) return -1;
  if (curUrl) for (let i = 0; i < episodes.length; i++) { const u = episodes[i] && episodes[i].url; if (u && u.replace(/[#?].*$/, '') === curUrl) return i; }
  if (allowNumber && curNum != null) for (let i = 0; i < episodes.length; i++) if (episodes[i] && episodes[i].number === curNum) return i;
  return -1;
}

module.exports = function makeAnimeExtension(ctx = {}) {
  const idMalCache = new Map(); // lower-cased title → Promise<number|null>
  // The last episode list we scraped, kept ACROSS casts (this extension object outlives individual episode casts).
  // We only re-scrape ("reacquire") when the episode being cast isn't already in it — so casting each episode of a
  // page doesn't re-read the DOM, and the receiver's playlist is only replaced when the list actually turns over
  // (a new series, or crossing a pagination boundary like ep 100 → 101). null ⇒ nothing cached yet / single-video page.
  let listCache = null; // { episodes:[{url,number,title,thumb}], malId, poster }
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
      const curUrl = (pageInfo && (pageInfo.url || pageInfo.loc)) ? String(pageInfo.url || pageInfo.loc).replace(/[#?].*$/, '') : ''; // desktop passes `loc`, Android `url`
      const curNum = id ? id.episode : null;

      // REACQUIRE (re-scrape) only when the cast episode isn't already in the cached list — a first cast, a new
      // series, or a pagination boundary. The next episode of the same page reuses the cache (no re-scrape). Decide
      // membership by URL ONLY (allowNumber=false): a number-only match against a stale cache would treat a DIFFERENT
      // show (whose episode shares a number) as "already cached" and skip the re-scrape, so the receiver would keep
      // the previous series' playlist. Number-based placement is fine below, against the freshly scraped page.
      let idx = listCache ? indexInList(listCache.episodes, curUrl, curNum, false) : -1;
      let scraped = null;
      if (idx < 0) {
        if (helpers && typeof helpers.probe === 'function') { try { scraped = await helpers.probe(SCRAPE_JS); } catch { /* page gone / blocked */ } }
        const eps = scraped && Array.isArray(scraped.episodes) ? scraped.episodes : [];
        if (eps.length > 1) {
          listCache = { episodes: eps, malId: scraped.malId, poster: scraped.poster };
          idx = indexInList(listCache.episodes, curUrl, curNum);
        } else {
          listCache = null; // no episode list on this page (movie / single video / blocked)
        }
      }

      // MAL id: prefer the page's OWN exact id (cached or freshly scraped) over a fuzzy title→AniList match.
      let malId = (listCache && Number.isInteger(listCache.malId) && listCache.malId)
        || (scraped && Number.isInteger(scraped.malId) && scraped.malId) || null;
      if (!malId && id) malId = await titleToMal(id.title);

      const out = {};
      if (malId && id) out.chapters = chapterSourcesFor(malId, id.episode); // ordered: mirror primary + live AniSkip fallback

      // ALWAYS hand back the current list (from cache or the fresh scrape). Whether it actually goes on the wire is
      // the CASTER's call — it forwards the queue only when the receiver doesn't already hold this exact list, so a
      // restart/reconnect re-provisions it while an unchanged same-list advance sends nothing (see the caster's
      // sent-queue signature). We omit the list only when the current episode can't be placed (probe failed, or the
      // scraped page's ranges don't include what's playing), and clear ([]) when the page has no episode list at all.
      if (listCache && idx >= 0) {
        out.playlist = listCache.episodes.map((e) => {
          const item = { url: e.url, title: episodeLabel(e.number, e.title), thumb: e.thumb || listCache.poster || '' }; // "Ep<n>. <title>"; own thumb, else the series poster
          if (malId) item.chapters = chapterSourcesFor(malId, e.number); // each queued episode carries its own sources → receiver resolves + auto-skips when it self-advances
          return item;
        });
        out.playlistCurrent = idx;
      } else if (scraped && (!Array.isArray(scraped.episodes) || scraped.episodes.length <= 1)) {
        out.playlist = []; // scrape succeeded but the page has no episode list (movie/single) → clear any stale series queue
      }
      // else: probe failed / the current episode isn't placeable in a scraped list → omit ⇒ keep the held list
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
