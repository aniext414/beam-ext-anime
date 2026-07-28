const test = require('node:test');
const assert = require('node:assert');
const makeAnime = require('../controller/index.cjs');

// extract() reads the page via helpers.probe (the generalized episode-list + MAL-id DOM scraper, validated live)
// and emits a single ordered `chapters` SOURCE list (highest priority first): a `url-fetch` source = our jsDelivr
// skip MIRROR (the receiver fetches it JIT and picks, per type, the candidate whose length is nearest the encode),
// then a `url-fetch` source = the live AniSkip API (episodeLength=0) as a fallback. The extension no longer fetches
// skip data itself — both sources are resolved JIT by the receiver. Here we stub `probe` with canned findings and
// route `http` (only AniList, for the title→MAL fallback, is hit during extract).

const ANILIST = /graphql\.anilist\.co/;

// Records which endpoints extract() hits. `anilist` is the media array the title→MAL fallback sees.
function makeHttp({ anilist = null } = {}) {
  const hits = { skip: [], anilist: 0 };
  const http = async (url) => {
    if (/data\/skip\/\d+\.json/.test(url)) { hits.skip.push(url); return { status: 200, text: async () => '{}' }; }
    if (ANILIST.test(url)) { hits.anilist++; return { status: 200, text: async () => JSON.stringify({ data: { Page: { media: anilist || [] } } }) }; }
    return { status: 404, text: async () => '' };
  };
  return { http, hits };
}

const aniListMedia = (idMal, name) => [{ idMal, title: { romaji: name, english: name, native: '' }, synonyms: [] }];
// A url-fetch source matching the live AniSkip API for mal/ep, with the length filter OFF (episodeLength=0).
const liveSrc = (mal, ep) => (s) => s && s.type === 'url-fetch'
  && new RegExp(`skip-times/${mal}/${ep}\\b`).test(s.data.url) && /[?&]episodeLength=0\b/.test(s.data.url);
// A url-fetch source matching our mirror for mal, selecting this episode's candidate array + the near/votes rank.
const mirrorSrc = (mal, ep) => (s) => s && s.type === 'url-fetch'
  && new RegExp(`/data/skip/${mal}\\.json`).test(s.data.url) && s.data.items === `episodes.${ep}`
  && !!(s.data.select && Array.isArray(s.data.select.sort) && s.data.select.sort.some((k) => k.near));

test('anime extract: page MAL id → chapters = [mirror url-fetch, live url-fetch]; no AniList, no skip fetch', async () => {
  const { http, hits } = makeHttp();
  const ext = makeAnime({ http });
  const probe = async () => ({
    episodes: [
      { url: 'https://x/ep-1', number: 1, title: 'E1', thumb: '' },
      { url: 'https://x/ep-2', number: 2, title: 'E2', thumb: 'https://x/2.jpg' },
    ],
    current: 1,
    malId: 54321,
    poster: 'https://x/poster.jpg',
  });
  const out = await ext.extract({ title: 'Some Show Episode 2' }, { probe });
  assert.ok(out, 'returns findings');
  assert.equal(out.chapters.length, 2);
  assert.ok(mirrorSrc(54321, 2)(out.chapters[0]), 'PRIMARY: mirror url-fetch with per-episode select(near)');
  assert.ok(liveSrc(54321, 2)(out.chapters[1]), 'FALLBACK: live AniSkip url-fetch, episodeLength=0');
  assert.equal(out.playlist.length, 2);
  assert.equal(out.playlist[0].title, 'Ep1. E1', 'carousel label is "Ep<n>. <title>"');
  assert.equal(out.playlist[0].thumb, 'https://x/poster.jpg', 'no own thumb → series poster fallback');
  assert.equal(out.playlistCurrent, 1);
  assert.equal(hits.anilist, 0, 'exact page id used → no fuzzy AniList lookup');
  assert.deepEqual(hits.skip, [], 'extension does not fetch skip data — the receiver resolves it JIT');
});

test('anime extract: each forward-queue item carries its own ordered chapters sources', async () => {
  const { http, hits } = makeHttp();
  const ext = makeAnime({ http });
  const probe = async () => ({
    episodes: [
      { url: 'https://x/ep-1', number: 1, title: 'E1', thumb: '' },
      { url: 'https://x/ep-2', number: 2, title: 'E2', thumb: '' },
      { url: 'https://x/ep-3', number: 3, title: 'E3', thumb: '' },
    ],
    current: 0,
    malId: 54321,
    poster: '',
  });
  const out = await ext.extract({ title: 'Some Show Episode 1' }, { probe });
  assert.equal(out.playlist.length, 3);
  out.playlist.forEach((item, i) => {
    const ep = i + 1;
    assert.equal(item.chapters.length, 2, `ep${ep} carries both sources`);
    assert.ok(mirrorSrc(54321, ep)(item.chapters[0]), `ep${ep} mirror primary`);
    assert.ok(liveSrc(54321, ep)(item.chapters[1]), `ep${ep} live fallback`);
  });
  assert.deepEqual(hits.skip, [], 'no upfront skip fetch — each episode resolves JIT on the receiver');
});

test('anime extract: caches the list across episodes — reacquires only when the episode is not in it (tri-state playlist)', async () => {
  const { http } = makeHttp();
  const ext = makeAnime({ http });
  let scrapes = 0;
  const list12 = { episodes: [{ url: 'https://x/ep-1', number: 1, title: 'E1', thumb: '' }, { url: 'https://x/ep-2', number: 2, title: 'E2', thumb: '' }], current: -1, malId: 111, poster: '' };
  const list123 = { episodes: [{ url: 'https://x/ep-1', number: 1 }, { url: 'https://x/ep-2', number: 2 }, { url: 'https://x/ep-3', number: 3 }], current: -1, malId: 111, poster: '' };
  let dom = list12;
  const probe = async () => { scrapes++; return dom; };

  // 1) First cast → reacquire, REPLACE with the list, current = ep 2's index.
  let out = await ext.extract({ title: 'Show Episode 2' }, { probe });
  assert.equal(scrapes, 1, 'first cast scrapes');
  assert.equal(out.playlist.length, 2);
  assert.equal(out.playlistCurrent, 1);

  // 2) Next episode already in the cached list → NO re-scrape, but STILL returns the full cached list with the new
  //    current (the extension always provides it; the CASTER decides whether to actually re-send it to the receiver).
  out = await ext.extract({ title: 'Show Episode 1' }, { probe });
  assert.equal(scrapes, 1, 'an in-cache episode advance does not re-scrape');
  assert.equal(out.playlist.length, 2, 'still returns the cached list (caster gates the send)');
  assert.equal(out.playlistCurrent, 0, 'current points at ep 1');

  // 3) Episode OUTSIDE the cached list → reacquire; the page now shows the bigger list → REPLACE, current = ep 3.
  dom = list123;
  out = await ext.extract({ title: 'Show Episode 3' }, { probe });
  assert.equal(scrapes, 2, 'an episode outside the cached list reacquires');
  assert.equal(out.playlist.length, 3);
  assert.equal(out.playlistCurrent, 2);
});

test('anime extract: no page MAL id → title→AniList lookup, then sources', async () => {
  const { http, hits } = makeHttp({ anilist: aniListMedia(999, 'Some Show') });
  const ext = makeAnime({ http });
  const probe = async () => ({ episodes: [], current: -1, malId: null }); // page exposed no id and no list
  const out = await ext.extract({ title: 'Some Show Episode 3' }, { probe });
  assert.ok(out);
  assert.ok(hits.anilist > 0, 'AniList consulted as the fallback');
  assert.ok(mirrorSrc(999, 3)(out.chapters[0]), 'mirror primary for the resolved id');
  assert.ok(liveSrc(999, 3)(out.chapters[1]), 'live fallback');
  assert.deepEqual(out.playlist, [], 'a page with no episode list clears the queue (empty playlist) rather than keeping a stale one');
});

test('anime extract: unidentifiable title (no id, AniList miss) → no chapters', async () => {
  const { http } = makeHttp({ anilist: [] }); // no media → no MAL id
  const ext = makeAnime({ http });
  const out = await ext.extract({ title: 'Totally Unknown Episode 1' }, { probe: async () => ({ episodes: [], current: -1, malId: null }) });
  assert.ok(!out || !out.chapters, 'no id ⇒ no skip sources (better than wrong times)');
});

test('mirrorSource: per-episode candidate array + group-by-type, nearest-length-then-votes select', () => {
  const s = makeAnime.mirrorSource(7, 12);
  assert.match(s.url, /\/data\/skip\/7\.json$/);
  assert.equal(s.items, 'episodes.12');
  assert.deepEqual(s.select, { group: 'type', sort: [{ by: 'len', near: true }, { by: 'votes', dir: 'desc' }] });
  assert.deepEqual(s.skipValues, ['op', 'ed', 'recap']);
});

test('aniskipSource: live API with the length filter OFF (episodeLength=0, both types)', () => {
  const s = makeAnime.aniskipSource(7, 12);
  assert.match(s.url, /skip-times\/7\/12\?/);
  assert.match(s.url, /types\[\]=op&types\[\]=ed/);
  assert.match(s.url, /episodeLength=0\b/);
  assert.equal(s.items, 'results');
});

test('chapterSourcesFor: [mirror url-fetch primary, live url-fetch fallback]', () => {
  const srcs = makeAnime.chapterSourcesFor(7, 1);
  assert.equal(srcs.length, 2);
  assert.ok(mirrorSrc(7, 1)(srcs[0]));
  assert.ok(liveSrc(7, 1)(srcs[1]));
});

test('episodeLabel: "Ep<n>. <title>", de-duplicating a leading episode marker', () => {
  assert.equal(makeAnime.episodeLabel(1, "The Journey's End"), "Ep1. The Journey's End");
  assert.equal(makeAnime.episodeLabel(3, 'Episode 3'), 'Ep3'); // strips the redundant "Episode 3"
  assert.equal(makeAnime.episodeLabel(2, '2. Suspicion'), 'Ep2. Suspicion'); // strips a leading "2."
  assert.equal(makeAnime.episodeLabel(5, ''), 'Ep5');
  assert.equal(makeAnime.episodeLabel(null, 'Movie'), 'Movie');
});
