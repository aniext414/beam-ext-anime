const test = require('node:test');
const assert = require('node:assert');
const makeAnime = require('../controller/index.cjs');

// extract() reads the page via helpers.probe (the generalized episode-list + MAL-id DOM scraper, validated live)
// and fetches the BACKUP skip data from our jsDelivr mirror via ctx.http. The PRIMARY source is the live AniSkip
// API, emitted as a chaptersSource hint the RECEIVER resolves JIT (not fetched here). So a successful extract
// carries BOTH: chaptersSource (live AniSkip, primary) + inline chapters (mirror, backup) when the mirror has the
// episode. Here we stub `probe` with canned findings and route `http` by URL (jsDelivr mirror vs AniList search).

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

test('anime extract: page MAL id → AniSkip primary (chaptersSource) + mirror backup (inline chapters), no AniList call', async () => {
  const { http, hits } = makeHttp({ skip: { 54321: { '2': { op: [10, 100], ed: [1300, 1390] } } } });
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
  assert.match(out.chaptersSource.url, /skip-times\/54321\/2\b/, 'PRIMARY: live AniSkip for the page id+episode');
  assert.deepEqual(out.chapters, [
    { startS: 10, endS: 100, title: 'Intro', skip: true },
    { startS: 1300, endS: 1390, title: 'Outro', skip: true },
  ], 'BACKUP: mirror inline chapters');
  assert.equal(out.playlist.length, 2);
  assert.equal(out.playlist[0].title, 'Ep1. E1', 'carousel label is "Ep<n>. <title>"');
  assert.equal(out.playlist[0].thumb, 'https://x/poster.jpg', 'no own thumb → series poster fallback');
  assert.equal(out.playlistCurrent, 1);
  assert.equal(hits.anilist, 0, 'exact page id used → no fuzzy AniList lookup');
  assert.deepEqual(hits.skip, [54321], 'fetched the mirror file once for the page id');
});

test('anime extract: each forward-queue item carries AniSkip primary + its own mirror backup, from one fetch', async () => {
  const { http, hits } = makeHttp({ skip: { 54321: { '1': { op: [5, 95] }, '2': { op: [10, 100], ed: [1300, 1390] } } } });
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
  assert.match(out.playlist[0].chaptersSource.url, /skip-times\/54321\/1\b/);
  assert.match(out.playlist[1].chaptersSource.url, /skip-times\/54321\/2\b/);
  assert.match(out.playlist[2].chaptersSource.url, /skip-times\/54321\/3\b/, 'primary present even with no mirror backup');
  assert.deepEqual(out.playlist[0].chapters, [{ startS: 5, endS: 95, title: 'Intro', skip: true }]);
  assert.deepEqual(out.playlist[1].chapters, [
    { startS: 10, endS: 100, title: 'Intro', skip: true },
    { startS: 1300, endS: 1390, title: 'Outro', skip: true },
  ]);
  assert.ok(!out.playlist[2].chapters, 'episode with no mirror data carries no backup chapters');
  assert.equal(hits.skip.length, 1, 'one fetch covered the whole series');
});

test('anime extract: mirror lacks the episode → primary AniSkip only, no backup', async () => {
  const { http } = makeHttp({ skip: { 54321: { '1': { op: [5, 95] } } } }); // has ep1, not ep2
  const ext = makeAnime({ http });
  const probe = async () => ({ episodes: [], current: -1, malId: 54321, poster: '' });
  const out = await ext.extract({ title: 'Some Show Episode 2' }, { probe });
  assert.ok(out);
  assert.match(out.chaptersSource.url, /skip-times\/54321\/2\b/, 'live AniSkip primary still emitted');
  assert.ok(!out.chapters, 'no mirror backup for ep2');
});

test('anime extract: no page MAL id → title→AniList lookup, then primary + mirror backup', async () => {
  const { http, hits } = makeHttp({ skip: { 999: { '3': { op: [0, 90] } } }, anilist: aniListMedia(999, 'Some Show') });
  const ext = makeAnime({ http });
  const probe = async () => ({ episodes: [], current: -1, malId: null }); // page exposed no id and no list
  const out = await ext.extract({ title: 'Some Show Episode 3' }, { probe });
  assert.ok(out);
  assert.ok(hits.anilist > 0, 'AniList consulted as the fallback');
  assert.match(out.chaptersSource.url, /skip-times\/999\/3\b/);
  assert.deepEqual(out.chapters, [{ startS: 0, endS: 90, title: 'Intro', skip: true }]);
  assert.ok(!out.playlist, 'no playlist when the page had no episode list');
});

test('anime extract: works with no probe at all (skip data only)', async () => {
  const { http } = makeHttp({ skip: { 111: { '1': { op: [2, 92], recap: [92, 110] } } }, anilist: aniListMedia(111, 'X') });
  const ext = makeAnime({ http });
  const out = await ext.extract({ title: 'X Episode 1' }, {}); // no helpers.probe
  assert.ok(out);
  assert.match(out.chaptersSource.url, /skip-times\/111\/1\b/);
  assert.deepEqual(out.chapters, [
    { startS: 2, endS: 92, title: 'Intro', skip: true },
    { startS: 92, endS: 110, title: 'Recap', skip: true },
  ]);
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

test('episodeLabel: "Ep<n>. <title>", de-duplicating a leading episode marker', () => {
  assert.equal(makeAnime.episodeLabel(1, "The Journey's End"), "Ep1. The Journey's End");
  assert.equal(makeAnime.episodeLabel(3, 'Episode 3'), 'Ep3'); // strips the redundant "Episode 3"
  assert.equal(makeAnime.episodeLabel(2, '2. Suspicion'), 'Ep2. Suspicion'); // strips a leading "2."
  assert.equal(makeAnime.episodeLabel(5, ''), 'Ep5');
  assert.equal(makeAnime.episodeLabel(null, 'Movie'), 'Movie');
});
