const test = require('node:test');
const assert = require('node:assert');
const makeAnime = require('../controller/index.cjs');

// extract() now reads the page via helpers.probe (the generalized episode-list + MAL-id DOM scraper). The scraper
// itself runs in the browser and is validated live; here we stub `probe` with canned page findings (the codebase
// pattern — see ext/host.test.cjs) and assert how extract folds them into the findings contract.

test('anime extract: page MAL id + episode list → playlist + AniSkip from the EXACT page id (no AniList call)', async () => {
  let httpCalled = false;
  const ext = makeAnime({ http: async () => { httpCalled = true; return { status: 200, text: async () => '{}' }; } });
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
  assert.equal(out.playlist.length, 2);
  assert.equal(out.playlist[0].title, 'Ep1. E1', 'carousel label is "Ep<n>. <title>"');
  assert.equal(out.playlist[0].thumb, 'https://x/poster.jpg', 'no own thumb → series poster fallback');
  assert.equal(out.playlist[1].thumb, 'https://x/2.jpg', 'own thumb kept');
  assert.equal(out.playlistCurrent, 1);
  assert.match(out.chaptersSource.url, /skip-times\/54321\/2\b/);
  assert.equal(httpCalled, false, 'exact page id used → no fuzzy AniList lookup');
});

test('anime extract: no page MAL id → falls back to the title→AniList lookup', async () => {
  let calls = 0;
  const ext = makeAnime({
    http: async () => { calls++; return { status: 200, text: async () => JSON.stringify({ data: { Page: { media: [{ idMal: 999, title: { romaji: 'Some Show', english: 'Some Show', native: '' }, synonyms: [] }] } } }) }; },
  });
  const probe = async () => ({ episodes: [], current: -1, malId: null }); // page exposed no id and no list
  const out = await ext.extract({ title: 'Some Show Episode 3' }, { probe });
  assert.ok(out);
  assert.match(out.chaptersSource.url, /skip-times\/999\/3\b/);
  assert.ok(calls > 0, 'AniList consulted as the fallback');
  assert.ok(!out.playlist, 'no playlist when the page had no episode list');
});

test('episodeLabel: "Ep<n>. <title>", de-duplicating a leading episode marker', () => {
  assert.equal(makeAnime.episodeLabel(1, "The Journey's End"), "Ep1. The Journey's End");
  assert.equal(makeAnime.episodeLabel(3, 'Episode 3'), 'Ep3'); // strips the redundant "Episode 3"
  assert.equal(makeAnime.episodeLabel(2, '2. Suspicion'), 'Ep2. Suspicion'); // strips a leading "2."
  assert.equal(makeAnime.episodeLabel(5, ''), 'Ep5');
  assert.equal(makeAnime.episodeLabel(null, 'Movie'), 'Movie');
});

test('anime extract: works with no probe at all (skip data only)', async () => {
  const ext = makeAnime({ http: async () => ({ status: 200, text: async () => JSON.stringify({ data: { Page: { media: [{ idMal: 111, title: { romaji: 'X', english: 'X', native: '' }, synonyms: [] }] } } }) }) });
  const out = await ext.extract({ title: 'X Episode 1' }, {}); // no helpers.probe
  assert.ok(out);
  assert.match(out.chaptersSource.url, /skip-times\/111\/1\b/);
});
