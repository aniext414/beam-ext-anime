const test = require('node:test');
const assert = require('node:assert');
const makeAnime = require('../controller/index.cjs');

// extract() reads the page via helpers.probe (the generalized episode-list + MAL-id DOM scraper, validated live)
// and fetches BACKUP skip data from our jsDelivr mirror via ctx.http. It emits a single ordered `chapters` SOURCE
// list (highest priority first): a `url-fetch` source = the live AniSkip API (the receiver resolves it JIT), then
// an `inline` source = the mirror chapters (linear-scaled to the encode via the episode's `len`). Here we stub
// `probe` with canned findings and route `http` by URL (jsDelivr mirror vs AniList search).

const SKIP = /cdn\.jsdelivr\.net\/gh\/aniext414\/anime-skip.*\/data\/skip\/(\d+)\.json/;
const ANILIST = /graphql\.anilist\.co/;

// `skip` maps malId -> episodes object (omit a malId to simulate a 404). `anilist` is the media array the
// title→MAL fallback sees. Records which endpoints were hit so tests can assert what was (not) fetched.
function makeHttp({ skip = {}, anilist = null } = {}) {
  const hits = { skip: [], anilist: 0 };
  const http = async (url) => {
    let m;
    if ((m = SKIP.exec(url))) {
      const malId = Number(m[1]);
      hits.skip.push(malId);
      const eps = skip[malId];
      if (!eps) return { status: 404, text: async () => 'Not Found' };
      return { status: 200, text: async () => JSON.stringify({ malId, episodes: eps }) };
    }
    if (ANILIST.test(url)) {
      hits.anilist++;
      return { status: 200, text: async () => JSON.stringify({ data: { Page: { media: anilist || [] } } }) };
    }
    return { status: 404, text: async () => '' };
  };
  return { http, hits };
}

const aniListMedia = (idMal, name) => [{ idMal, title: { romaji: name, english: name, native: '' }, synonyms: [] }];
const urlFetch = (mal, ep) => (s) => s && s.type === 'url-fetch' && new RegExp(`skip-times/${mal}/${ep}\\b`).test(s.data.url);

test('anime extract: page MAL id → chapters = [url-fetch AniSkip, inline mirror w/ scale], no AniList call', async () => {
  const { http, hits } = makeHttp({ skip: { 54321: { '2': { op: [10, 100], ed: [1300, 1390], len: 1440 } } } });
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
  assert.ok(urlFetch(54321, 2)(out.chapters[0]), 'PRIMARY: live AniSkip url-fetch source');
  assert.deepEqual(out.chapters[1], {
    type: 'inline',
    data: [
      { startS: 10, endS: 100, title: 'Intro', skip: true },
      { startS: 1300, endS: 1390, title: 'Outro', skip: true },
    ],
    scale: { mode: 'linear', ref: 1440 },
  }, 'BACKUP: mirror inline source, linear-scaled to the episode length');
  assert.equal(out.playlist.length, 2);
  assert.equal(out.playlist[0].title, 'Ep1. E1', 'carousel label is "Ep<n>. <title>"');
  assert.equal(out.playlist[0].thumb, 'https://x/poster.jpg', 'no own thumb → series poster fallback');
  assert.equal(out.playlistCurrent, 1);
  assert.equal(hits.anilist, 0, 'exact page id used → no fuzzy AniList lookup');
  assert.deepEqual(hits.skip, [54321], 'fetched the mirror file once for the page id');
});

test('anime extract: each forward-queue item carries its own ordered chapters sources, from one fetch', async () => {
  const { http, hits } = makeHttp({ skip: { 54321: { '1': { op: [5, 95], len: 1440 }, '2': { op: [10, 100], ed: [1300, 1390], len: 1440 } } } });
  const ext = makeAnime({ http });
  const probe = async () => ({
    episodes: [
      { url: 'https://x/ep-1', number: 1, title: 'E1', thumb: '' },
      { url: 'https://x/ep-2', number: 2, title: 'E2', thumb: '' },
      { url: 'https://x/ep-3', number: 3, title: 'E3', thumb: '' }, // no mirror data for ep3
    ],
    current: 0,
    malId: 54321,
    poster: '',
  });
  const out = await ext.extract({ title: 'Some Show Episode 1' }, { probe });
  assert.equal(out.playlist.length, 3);
  // ep1 + ep2: AniSkip url-fetch primary + inline mirror backup
  assert.ok(urlFetch(54321, 1)(out.playlist[0].chapters[0]));
  assert.equal(out.playlist[0].chapters[1].type, 'inline');
  assert.deepEqual(out.playlist[1].chapters[1].data, [
    { startS: 10, endS: 100, title: 'Intro', skip: true },
    { startS: 1300, endS: 1390, title: 'Outro', skip: true },
  ]);
  // ep3: only the AniSkip primary (no mirror backup)
  assert.equal(out.playlist[2].chapters.length, 1);
  assert.ok(urlFetch(54321, 3)(out.playlist[2].chapters[0]));
  assert.equal(hits.skip.length, 1, 'one fetch covered the whole series');
});

test('anime extract: no mirror data for the episode → chapters = [url-fetch AniSkip] only', async () => {
  const { http } = makeHttp({ skip: { 54321: { '1': { op: [5, 95], len: 1440 } } } }); // has ep1, not ep2
  const ext = makeAnime({ http });
  const probe = async () => ({ episodes: [], current: -1, malId: 54321, poster: '' });
  const out = await ext.extract({ title: 'Some Show Episode 2' }, { probe });
  assert.ok(out);
  assert.equal(out.chapters.length, 1);
  assert.ok(urlFetch(54321, 2)(out.chapters[0]), 'live AniSkip primary still emitted');
});

test('anime extract: no page MAL id → title→AniList lookup, then sources', async () => {
  const { http, hits } = makeHttp({ skip: { 999: { '3': { op: [0, 90], len: 1410 } } }, anilist: aniListMedia(999, 'Some Show') });
  const ext = makeAnime({ http });
  const probe = async () => ({ episodes: [], current: -1, malId: null }); // page exposed no id and no list
  const out = await ext.extract({ title: 'Some Show Episode 3' }, { probe });
  assert.ok(out);
  assert.ok(hits.anilist > 0, 'AniList consulted as the fallback');
  assert.ok(urlFetch(999, 3)(out.chapters[0]));
  assert.deepEqual(out.chapters[1], { type: 'inline', data: [{ startS: 0, endS: 90, title: 'Intro', skip: true }], scale: { mode: 'linear', ref: 1410 } });
  assert.ok(!out.playlist, 'no playlist when the page had no episode list');
});

test('anime extract: mirror entry without len → inline source carries no scale', async () => {
  const { http } = makeHttp({ skip: { 111: { '1': { op: [2, 92] } } }, anilist: aniListMedia(111, 'X') }); // no len
  const ext = makeAnime({ http });
  const out = await ext.extract({ title: 'X Episode 1' }, {}); // no helpers.probe
  assert.ok(out);
  assert.deepEqual(out.chapters[1], { type: 'inline', data: [{ startS: 2, endS: 92, title: 'Intro', skip: true }] }, 'no len ⇒ no scale rule');
});

test('skipChapters: maps op/ed/recap → labelled skip chapters; drops invalid/missing', () => {
  assert.deepEqual(makeAnime.skipChapters({ '2': { op: [10, 100], ed: [1300, 1390] } }, 2), [
    { startS: 10, endS: 100, title: 'Intro', skip: true },
    { startS: 1300, endS: 1390, title: 'Outro', skip: true },
  ]);
  assert.equal(makeAnime.skipChapters({ '2': { op: [10, 100] } }, 5), null, 'missing episode → null');
  assert.equal(makeAnime.skipChapters({ '2': { op: [50, 50] } }, 2), null, 'zero-length interval dropped → null');
  assert.equal(makeAnime.skipChapters(null, 1), null, 'no data → null');
});

test('chapterSourcesFor: AniSkip url-fetch first; mirror inline (scaled) only when present', () => {
  const withMirror = makeAnime.chapterSourcesFor(7, 1, { '1': { op: [5, 95], len: 1400 } });
  assert.equal(withMirror[0].type, 'url-fetch');
  assert.deepEqual(withMirror[1], { type: 'inline', data: [{ startS: 5, endS: 95, title: 'Intro', skip: true }], scale: { mode: 'linear', ref: 1400 } });
  const noMirror = makeAnime.chapterSourcesFor(7, 9, { '1': { op: [5, 95] } }); // ep 9 absent
  assert.equal(noMirror.length, 1);
  assert.equal(noMirror[0].type, 'url-fetch');
});

test('episodeLabel: "Ep<n>. <title>", de-duplicating a leading episode marker', () => {
  assert.equal(makeAnime.episodeLabel(1, "The Journey's End"), "Ep1. The Journey's End");
  assert.equal(makeAnime.episodeLabel(3, 'Episode 3'), 'Ep3'); // strips the redundant "Episode 3"
  assert.equal(makeAnime.episodeLabel(2, '2. Suspicion'), 'Ep2. Suspicion'); // strips a leading "2."
  assert.equal(makeAnime.episodeLabel(5, ''), 'Ep5');
  assert.equal(makeAnime.episodeLabel(null, 'Movie'), 'Movie');
});
