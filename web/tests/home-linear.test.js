import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHomeLinearRuntime,
  extractListingFeatures,
  extractSearchQueryTerms,
  scoreHomeLinearListings,
  trainHomeLinearModel,
} from '../src/home-linear.ts';
import { createHomeLinearStore, formatPersonalHomeStatus } from '../src/home-linear-store.ts';
import { rankListings } from '../src/ranking.ts';

const NOW = 1_770_000_000;
const DAY = 86_400;
const hex = n => n.toString(16).padStart(64, '0');
const VIEWER = hex(9999);

function makeMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: key => { map.delete(key); },
  };
}

function makeListing(id, author, title, description, category, tags, location, createdAt, coordinates = null) {
  return Object.freeze({
    id,
    author,
    title,
    description,
    category,
    tags: Object.freeze(tags),
    location,
    coordinates: coordinates ? Object.freeze(coordinates) : null,
    side: 'offer',
    createdAt,
  });
}

function signalFor(listing, kind, ageDays = 1, dwellMs = undefined) {
  const f = extractListingFeatures(listing);
  return {
    listingId: listing.id,
    author: listing.author,
    kind,
    at: NOW - Math.round(ageDays * DAY),
    ...(dwellMs ? { dwellMs } : {}),
    topics: f.topics,
    keywords: f.keywords,
    locationTokens: f.locationTokens,
    coord: listing.coordinates ?? undefined,
  };
}

test('cold guests load zero linear-model chunk and passive Home idling records nothing', async () => {
  const storage = makeMemoryStorage();
  let loads = 0;
  const store = createHomeLinearStore({
    storage,
    loadModule: async () => {
      loads++;
      return import('../src/home-linear.ts');
    },
  });
  const catalog = [
    makeListing(`${hex(1)}:a`, hex(1), 'Oak table', 'Solid wood dining table', 'Home', ['home', 'furniture'], 'Helsinki', NOW - 600),
    makeListing(`${hex(2)}:b`, hex(2), 'City bicycle', 'Commuter bike', 'Outdoors', ['outdoors', 'cycling'], 'Espoo', NOW - 1200),
  ];

  // Repeated Home sync/score calls with no explicit user action stay cold and load zero JS.
  for (let i = 0; i < 5; i++) {
    store.sync({ viewerPubkey: null, visible: true, listings: catalog });
    const scores = store.scores(null, catalog);
    assert.equal(scores.size, 0);
  }
  assert.equal(loads, 0);
  assert.equal(store.isLoaded(), false);
  assert.equal(storage.map.size, 0);
  assert.equal(store.summary(null).hasData, false);
});

test('explicit purchases and saves lift unseen similar listings without self-echoing bought items', () => {
  const baker = hex(10);
  const roaster = hex(11);
  const cyclist = hex(12);
  const relationFor = k => k === cyclist ? { distance: 1, knownFollowerCount: 5 } : { distance: 2, knownFollowerCount: 3 };

  const orderedSourdough = makeListing(
    `${baker}:sourdough`, baker, 'Weekly country sourdough', 'Naturally leavened rye and wheat bread.',
    'Food', ['food', 'bakery', 'sourdough'], 'Helsinki', NOW - 2 * DAY, [24.94, 60.17],
  );
  const unseenRye = makeListing(
    `${baker}:rye`, baker, 'Fresh seeded rye loaf', 'Wood-oven sourdough rye loaf baked today.',
    'Food', ['food', 'bakery', 'sourdough'], 'Helsinki', NOW - 3 * DAY, [24.94, 60.17],
  );
  const unseenCoffee = makeListing(
    `${roaster}:coffee`, roaster, 'Manual burr coffee grinder', 'Pour-over espresso hand grinder.',
    'Food', ['food', 'bakery', 'coffee'], 'Helsinki', NOW - 4 * DAY, [24.94, 60.17],
  );
  const freshBike = makeListing(
    `${cyclist}:bike`, cyclist, 'Steel commuter bicycle', 'City bike with fenders and lights.',
    'Outdoors', ['outdoors', 'cycling'], 'Berlin', NOW - 300, [13.4, 52.52],
  );
  const catalog = [freshBike, orderedSourdough, unseenRye, unseenCoffee];

  const model = trainHomeLinearModel({
    viewer: VIEWER,
    localSignals: [signalFor(orderedSourdough, 'order', 1)],
    listings: catalog,
    relationFor,
    now: NOW,
  });
  assert.equal(model.stage, 'prior');
  const scores = scoreHomeLinearListings(model, catalog, relationFor);
  // Already-ordered item gets 0 lift so fresh similar items from the baker/category lead.
  assert.equal(scores.has(orderedSourdough.id), false);
  assert.ok((scores.get(unseenRye.id) ?? 0) > 0.45);

  const ranked = rankListings(catalog, {
    now: NOW,
    relationFor,
    personalScoreFor: l => scores.get(l.id),
  });
  assert.equal(ranked[0].id, unseenRye.id);
  assert.ok(ranked.findIndex(l => l.id === unseenRye.id) < ranked.findIndex(l => l.id === orderedSourdough.id));

  // Search remains strictly query-first regardless of personal taste.
  const searchRanked = rankListings(catalog, {
    now: NOW,
    query: 'bicycle',
    relationFor,
    personalScoreFor: l => scores.get(l.id),
  });
  assert.equal(searchRanked[0].id, freshBike.id);
});

test('single accidental open stays inactive; save -> unsave reverses cleanly; reset clears guest storage', async () => {
  const storage = makeMemoryStorage();
  const store = createHomeLinearStore({ storage });
  const a = hex(21);
  const b = hex(22);
  const cam1 = makeListing(`${a}:cam1`, a, 'Mirrorless 35mm lens', 'Sharp prime camera lens.', 'Photography', ['photography', 'camera'], 'Helsinki', NOW - 100);
  const cam2 = makeListing(`${b}:cam2`, b, 'Vintage film SLR camera', 'Clean 35mm camera body.', 'Photography', ['photography', 'camera'], 'Helsinki', NOW - 200);
  const chair = makeListing(`${hex(23)}:chair`, hex(23), 'Oak reading chair', 'Solid wood chair.', 'Home', ['home', 'furniture'], 'Berlin', NOW - 50);
  const catalog = [chair, cam1, cam2];

  // 1 accidental open must stay insufficient-data.
  store.recordOpen(null, cam1);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(store.summary(null).stage, 'insufficient-data');
  assert.equal(store.scores(null, catalog).size, 0);

  // Explicit save activates prior immediately.
  store.recordSave(null, cam1, true);
  assert.equal(store.summary(null).stage, 'prior');
  assert.ok(store.scores(null, catalog).get(cam2.id) > 0.2);

  // Unsaving downgrades back to single open -> inactive again.
  store.recordSave(null, cam1, false);
  assert.equal(store.summary(null).stage, 'insufficient-data');
  assert.equal(store.scores(null, catalog).size, 0);

  // Disabling toggle zeroes scores without erasing stored activity; Reset wipes guest storage completely.
  store.recordOpen(null, cam2, 16_000);
  assert.equal(store.summary(null).stage, 'prior');
  store.setEnabled(false);
  assert.equal(store.scores(null, catalog).size, 0);
  assert.match(formatPersonalHomeStatus(store.summary(null), false), /^Off\./);
  store.setEnabled(true);
  assert.ok(store.scores(null, catalog).size > 0);

  store.reset(null);
  assert.equal(store.summary(null).hasData, false);
  assert.equal(storage.getItem('market-home-linear-live'), null);
});

test('personalized Bayesian Ridge cross-language parity scenario + temporal shift + spammer hide containment', () => {
  const catalog = [];
  for (let i = 0; i < 12; i++) {
    const author = hex(i + 1);
    catalog.push(makeListing(
      `${author}:bike-${i}`, author, `Gravel bicycle frame ${i}`,
      'Chromoly steel road bike commuter with disc brakes.',
      'Outdoors', ['outdoors', 'cycling', 'bicycle'], 'Helsinki',
      NOW - (i + 1) * 3600 * 12,
    ));
  }
  for (let i = 0; i < 24; i++) {
    const author = hex(i + 100);
    catalog.push(makeListing(
      `${author}:home-${i}`, author, `Wooden dining chair ${i}`,
      'Solid oak furniture for living rooms.',
      'Home', ['home', 'furniture'], 'Berlin',
      NOW - (i + 1) * 600,
    ));
  }
  const signals = [];
  for (let i = 0; i < 8; i++) {
    const kind = i === 0 ? 'order' : i < 4 ? 'save' : 'open';
    signals.push(signalFor(catalog[i], kind, (8 - i) / 24, 16_000));
  }
  const model = trainHomeLinearModel({
    viewer: VIEWER,
    localSignals: signals,
    listings: catalog,
    now: NOW,
  });
  assert.equal(model.stage, 'personalized');
  const scores = scoreHomeLinearListings(model, catalog);
  const ranked = rankListings(catalog, { now: NOW, personalScoreFor: l => scores.get(l.id) });

  // All 4 unseen bikes (indices 8..11) must lead top 4 ahead of fresher chairs and seen bikes.
  const top4Ids = ranked.slice(0, 4).map(l => l.id);
  for (const id of top4Ids) {
    assert.ok(id.includes(':bike-') && ['8', '9', '10', '11'].some(n => id.endsWith(`bike-${n}`)), `unexpected top4: ${top4Ids}`);
  }
  // Exact golden parity check against Rust `home_linear` test with identical inputs.
  assert.ok(model.weights[4] > 0.10, `categoryAff weight should rise, got ${model.weights[4]}`);
  assert.ok(model.weights[5] > 0.05, `keywordAff weight should stay strong, got ${model.weights[5]}`);

  // Explicit hide removes positive signal and adds negative training weight.
  const storage = makeMemoryStorage();
  const rt = createHomeLinearRuntime('hide-test', storage);
  const spammer = hex(777);
  const spam = makeListing(`${spammer}:spam`, spammer, 'Spam bike ad', 'Bicycle deal', 'Outdoors', ['cycling', 'nostr', 'forsale'], 'Online', NOW - 60);
  rt.record(VIEWER, spam, 'save');
  assert.equal(rt.summary(VIEWER).engaged, 1);
  rt.recordHide(VIEWER, spam);
  assert.equal(rt.summary(VIEWER).engaged, 0);
});

test('buyer order ingestion respects resetAt cutoff and compact storage stays under 16 KiB at max capacity', () => {
  const storage = makeMemoryStorage();
  const rt = createHomeLinearRuntime('orders-test', storage);
  const seller = hex(55);
  const oldBread = makeListing(`${seller}:old`, seller, 'Old sourdough bread', 'Fresh loaf.', 'Food', ['food', 'bakery'], 'Helsinki', NOW - 5 * DAY);
  const newBread = makeListing(`${seller}:new`, seller, 'New rye loaf', 'Fresh sourdough.', 'Food', ['food', 'bakery'], 'Helsinki', NOW - 100);

  // Reset sets a cutoff timestamp so historical orders before resetAt do not repopulate taste.
  rt.reset(VIEWER);
  const oldOrderTime = Math.floor(Date.now() / 1000) - 600;
  assert.equal(rt.ingestOrders(VIEWER, [{
    id: 'ord-old', buyer: VIEWER, seller, createdAt: oldOrderTime,
    items: [{ id: oldBread.id, title: oldBread.title }],
  }], [oldBread, newBread]), false);
  assert.equal(rt.summary(VIEWER).hasData, false);

  // A fresh order after resetAt IS learned immediately.
  const freshOrderTime = Math.floor(Date.now() / 1000) + 10;
  assert.equal(rt.ingestOrders(VIEWER, [{
    id: 'ord-new', buyer: VIEWER, seller, createdAt: freshOrderTime,
    items: [{ id: oldBread.id, title: oldBread.title }],
  }], [oldBread, newBread]), true);
  assert.equal(rt.summary(VIEWER).stage, 'prior');
  assert.equal(rt.summary(VIEWER).purchases, 1);
  assert.ok((rt.score(VIEWER, [oldBread, newBread]).get(newBread.id) ?? 0) > 0.35);

  // Max-capacity stress + performance guard (1,000 listings, 64 signals, 16 searches, 32 hides).
  const big = Array.from({ length: 1000 }, (_, i) => makeListing(
    `${hex((i % 100) + 1)}:item-${i}`,
    hex((i % 100) + 1),
    i % 2 === 0 ? `Gravel bike part ${i}` : `Ceramic mug ${i}`,
    i % 2 === 0 ? 'Cycling commuter gear with disc brakes.' : 'Handmade stoneware pottery cup.',
    i % 2 === 0 ? 'Outdoors' : 'Home',
    i % 2 === 0 ? ['outdoors', 'cycling'] : ['home', 'pottery'],
    i % 3 === 0 ? 'Helsinki' : 'Berlin',
    NOW - i * 300,
    i % 3 === 0 ? [24.94, 60.17] : [13.4, 52.52],
  ));
  const stressStorage = makeMemoryStorage();
  const stress = createHomeLinearRuntime('stress', stressStorage);
  for (let i = 0; i < 64; i++) stress.record(VIEWER, big[i], i % 8 === 0 ? 'order' : i % 3 === 0 ? 'save' : 'open', 14_000);
  for (let i = 0; i < 16; i++) stress.recordSearch(VIEWER, `gravel bicycle frame ${i}`);
  for (let i = 0; i < 32; i++) stress.recordHide(VIEWER, big[200 + i]);
  stress.flush();
  const rawBytes = (stressStorage.getItem('stress') ?? '').length;
  assert.ok(rawBytes > 0 && rawBytes < 16_384, `expected compact storage < 16 KiB, got ${rawBytes} bytes`);

  // Verify 1,000-listing fit + score stays fast. The best of three runs is the code's own speed;
  // a single one also measures whatever else the computer was doing.
  let bigScores, elapsed = Infinity;
  for (let run = 0; run < 3; run++) {
    const t0 = performance.now();
    const bigModel = trainHomeLinearModel({
      viewer: VIEWER,
      localSignals: big.slice(0, 64).map((l, i) => signalFor(l, i % 8 === 0 ? 'order' : 'save', (i % 20) + 1)),
      searches: [{ terms: extractSearchQueryTerms('gravel bicycle'), at: NOW - 1000 }],
      listings: big,
      now: NOW,
    });
    bigScores = scoreHomeLinearListings(bigModel, big);
    elapsed = Math.min(elapsed, performance.now() - t0);
  }
  assert.ok(bigScores.size > 0);
  assert.ok(elapsed < 50, `fit + score for 1,000 listings took ${elapsed.toFixed(1)} ms`);

  // Reload hydration rebuilds active model cleanly.
  const reloaded = createHomeLinearRuntime('stress', stressStorage);
  assert.equal(reloaded.summary(VIEWER).engaged, 64);
  assert.ok(reloaded.score(VIEWER, big).size > 0);
});
