import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { naddrEncode, npubEncode, nprofileEncode } from 'nostr-tools/nip19';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import worker, {
  DEFAULT_MARKET_IMAGE,
  DEFAULT_MARKET_TITLE,
  INDEX_ROBOTS,
  NOSTR_API_ORIGIN,
  buildMissingHeadTagsHtml,
  parseActiveListing,
  parseMarketPreviewRoute,
  resolveMarketLinkPreview,
} from '../worker/preview.mjs';

function makeEvent(sk, kind, content, tags = [], created_at = 1_750_000_000) {
  return finalizeEvent({ kind, created_at, tags, content }, sk);
}

test('parseMarketPreviewRoute parses npub, nprofile, listing path, and naddr routes', () => {
  const pk = getPublicKey(generateSecretKey());
  const npub = npubEncode(pk);
  const nprofile = nprofileEncode({ pubkey: pk });
  const naddr30402 = naddrEncode({ kind: 30402, pubkey: pk, identifier: 'mountain-bike' });
  const naddr38383 = naddrEncode({ kind: 38383, pubkey: pk, identifier: 'btc-offer-1' });
  const naddrWrong = naddrEncode({ kind: 30023, pubkey: pk, identifier: 'article' });

  assert.equal(parseMarketPreviewRoute('/'), null);
  assert.equal(parseMarketPreviewRoute('/messages'), null);
  assert.equal(parseMarketPreviewRoute('/settings/profile'), null);
  assert.equal(parseMarketPreviewRoute(`/${naddrWrong}`), null);

  assert.deepEqual(parseMarketPreviewRoute(`/${npub}`), { kind: 'profile', pubkey: pk });
  assert.deepEqual(parseMarketPreviewRoute(`/${nprofile}`), { kind: 'profile', pubkey: pk });
  assert.deepEqual(parseMarketPreviewRoute(`/${npub}/mountain-bike`), {
    kind: 'listing',
    eventKind: 30402,
    pubkey: pk,
    dTag: 'mountain-bike',
  });
  assert.deepEqual(parseMarketPreviewRoute(`/${naddr30402}`), {
    kind: 'listing',
    eventKind: 30402,
    pubkey: pk,
    dTag: 'mountain-bike',
  });
  assert.deepEqual(parseMarketPreviewRoute(`/${naddr38383}`), {
    kind: 'listing',
    eventKind: 38383,
    pubkey: pk,
    dTag: 'btc-offer-1',
  });
});

test('resolveMarketLinkPreview formats active listings, rejects sold/expired/denied/forged, and summarizes seller profiles', async () => {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  const npub = npubEncode(pk);
  const nowMs = 1_760_000_000 * 1000;

  const profileEv = makeEvent(
    sk,
    0,
    JSON.stringify({ display_name: 'Helsinki Bikes', about: 'Quality used bicycles.', picture: 'https://cdn.example/shop.png' }),
  );
  const activeListing = makeEvent(
    sk,
    30402,
    'Lightly ridden gravel bike in great condition.',
    [
      ['d', 'gravel-bike'],
      ['title', 'Gravel Bike'],
      ['price', '650', 'EUR'],
      ['location', 'Helsinki'],
      ['image', 'https://cdn.example/bike.jpg'],
      ['status', 'active'],
    ],
  );
  const soldListing = makeEvent(
    sk,
    30402,
    'Already sold.',
    [['d', 'old-bike'], ['title', 'Old Bike'], ['status', 'sold']],
  );
  const expiredListing = makeEvent(
    sk,
    30402,
    'Expired listing.',
    [['d', 'expired-bike'], ['title', 'Expired Bike'], ['expiration', '1750000000']],
  );

  assert.equal(parseActiveListing(soldListing, 1_760_000_000), null);
  assert.equal(parseActiveListing(expiredListing, 1_760_000_000), null);

  const fakeFetch = async (input) => {
    const url = String(input);
    if (url === `${NOSTR_API_ORIGIN}/v1/addr/30402/${pk}/gravel-bike`) {
      return new Response(JSON.stringify({ allowed: true, event: activeListing, profile: profileEv }), { status: 200 });
    }
    if (url === `${NOSTR_API_ORIGIN}/v1/addr/30402/${pk}/old-bike`) {
      return new Response(JSON.stringify({ allowed: true, event: soldListing, profile: profileEv }), { status: 200 });
    }
    if (url === `${NOSTR_API_ORIGIN}/v1/author/${pk}/events?kind=30402&limit=24`) {
      return new Response(
        JSON.stringify({ allowed: true, profile: profileEv, events: [activeListing, soldListing, expiredListing] }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ allowed: false, event: null, profile: null }), { status: 200 });
  };

  // Active listing
  const meta = await resolveMarketLinkPreview(
    { kind: 'listing', eventKind: 30402, pubkey: pk, dTag: 'gravel-bike' },
    { fetchImpl: fakeFetch, now: () => nowMs },
  );
  assert.equal(meta.title, 'Gravel Bike · 650 EUR · Iris Market');
  assert.match(meta.description, /Helsinki · by Helsinki Bikes — Lightly ridden gravel bike/);
  assert.equal(meta.canonical, `https://market.iris.to/${npub}/gravel-bike`);
  assert.equal(meta.ogType, 'product');
  assert.equal(meta.productPriceAmount, '650');
  assert.equal(meta.productPriceCurrency, 'EUR');
  assert.equal(meta.twitterCard, 'summary_large_image');
  assert.equal(meta.robots, INDEX_ROBOTS);
  assert.ok(meta.image.startsWith('https://imgproxy.iris.to/'));
  assert.equal(meta.imageType, 'image/jpeg');
  assert.equal(meta.jsonLd?.['@type'], 'Product');
  assert.equal(meta.jsonLd?.offers?.price, '650');
  assert.equal(meta.jsonLd?.offers?.priceCurrency, 'EUR');
  assert.match(meta.noscriptHtml, /<h1>Gravel Bike<\/h1>/);
  assert.match(meta.noscriptHtml, new RegExp(`href="/${npub}"`));

  // Sold listing falls back to generic card without emitting noindex
  const soldMeta = await resolveMarketLinkPreview(
    { kind: 'listing', eventKind: 30402, pubkey: pk, dTag: 'old-bike' },
    { fetchImpl: fakeFetch, now: () => nowMs },
  );
  assert.equal(soldMeta.title, DEFAULT_MARKET_TITLE);
  assert.equal(soldMeta.robots, '');
  assert.equal(soldMeta.canonical, '');
  assert.equal(soldMeta.jsonLd, null);

  // Seller profile deduplicates replaceable events and renders crawlable listing links + ProfilePage JSON-LD
  const olderActiveSold = makeEvent(
    sk,
    30402,
    'Older revision before sold.',
    [['d', 'old-bike'], ['title', 'Old Bike'], ['status', 'active']],
    1_749_999_000,
  );
  const profMeta = await resolveMarketLinkPreview(
    { kind: 'profile', pubkey: pk },
    {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ allowed: true, profile: profileEv, events: [activeListing, olderActiveSold, soldListing, expiredListing] }),
          { status: 200 },
        ),
      now: () => nowMs,
    },
  );
  assert.equal(profMeta.title, 'Helsinki Bikes · Iris Market');
  assert.equal(profMeta.description, 'Quality used bicycles.');
  assert.equal(profMeta.ogType, 'profile');
  assert.equal(profMeta.robots, INDEX_ROBOTS);
  assert.ok(profMeta.image.startsWith('https://imgproxy.iris.to/'));
  assert.equal(profMeta.imageWidth, 512);
  assert.equal(profMeta.imageHeight, 512);
  assert.equal(profMeta.jsonLd?.['@type'], 'ProfilePage');
  assert.equal(profMeta.jsonLd?.hasPart?.numberOfItems, 1);
  assert.match(profMeta.noscriptHtml, new RegExp(`href="/${npub}/gravel-bike"`));
  assert.doesNotMatch(profMeta.noscriptHtml, /old-bike/);

  // Buy request emits Demand JSON-LD and Wanted title prefix
  const buyRequest = makeEvent(
    sk,
    30402,
    '# Looking for **steel frame** https://cdn.example/ref.jpg',
    [['d', 'want-frame'], ['title', 'Steel Bike Frame'], ['k', 'buy'], ['location', 'Turku']],
  );
  const reqMeta = await resolveMarketLinkPreview(
    { kind: 'listing', eventKind: 30402, pubkey: pk, dTag: 'want-frame' },
    {
      fetchImpl: async () => new Response(JSON.stringify({ allowed: true, event: buyRequest, profile: profileEv }), { status: 200 }),
      now: () => nowMs,
    },
  );
  assert.equal(reqMeta.title, 'Wanted: Steel Bike Frame · Iris Market');
  assert.equal(reqMeta.ogType, 'website');
  assert.match(reqMeta.description, /Turku · by Helsinki Bikes — Looking for steel frame/);
  assert.equal(reqMeta.jsonLd?.mainEntity?.['@type'], 'Demand');
  const headHtml = buildMissingHeadTagsHtml(meta);
  assert.match(headHtml, /application\/ld\+json/);
  assert.match(headHtml, /product:price:amount/);

  // Denied author falls back to generic card without blocking search indexing
  const denied = await resolveMarketLinkPreview(
    { kind: 'profile', pubkey: '1'.repeat(64) },
    { fetchImpl: fakeFetch, now: () => nowMs },
  );
  assert.equal(denied.title, DEFAULT_MARKET_TITLE);
  assert.equal(denied.image, DEFAULT_MARKET_IMAGE);
  assert.equal(denied.robots, '');
  assert.equal(denied.canonical, '');

  // Forged signature rejected
  const forged = await resolveMarketLinkPreview(
    { kind: 'listing', eventKind: 30402, pubkey: pk, dTag: 'gravel-bike' },
    {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ allowed: true, event: { ...activeListing, sig: '0'.repeat(128) }, profile: profileEv }),
          { status: 200 },
        ),
      now: () => nowMs,
    },
  );
  assert.equal(forged.title, DEFAULT_MARKET_TITLE);
  assert.equal(forged.robots, '');
  assert.equal(forged.canonical, '');
});

test('worker skips api.iris.to for interactive browsers, caches crawler responses, and scopes wrangler run_worker_first', async () => {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  const npub = npubEncode(pk);
  const profileEv = makeEvent(sk, 0, JSON.stringify({ display_name: 'Seller One', about: 'Local goods.' }));

  let apiCalls = 0;
  let renderedTitle = null;
  const cacheStore = new Map();
  class MockRewriter {
    on(selector, handler) {
      if (selector === 'title') {
        handler.element({ setInnerContent(text) { renderedTitle = text; } });
      }
      return this;
    }
    transform(res) {
      return res;
    }
  }

  const env = {
    PREVIEW_HTML_REWRITER: MockRewriter,
    PREVIEW_CACHE: {
      async match(req) { return cacheStore.get(req.url)?.clone(); },
      async put(req, res) { cacheStore.set(req.url, res.clone()); },
    },
    PREVIEW_FETCH: async () => {
      apiCalls++;
      return new Response(JSON.stringify({ allowed: true, profile: profileEv, events: [] }), { status: 200 });
    },
    ASSETS: {
      fetch() {
        return new Response('<html><head><script>window.__boot=1;</script><title>Iris Market</title></head><body></body></html>', {
          headers: { 'content-type': 'text/html' },
        });
      },
    },
  };

  // Interactive browser skips API completely and receives full security headers + CSP hash
  const browserRes = await worker.fetch(
    new Request(`https://market.iris.to/${npub}`, {
      headers: { 'sec-fetch-mode': 'navigate', 'user-agent': 'Mozilla/5.0 Chrome/134.0.0.0' },
    }),
    env,
  );
  assert.equal(browserRes.status, 200);
  assert.equal(apiCalls, 0);
  assert.equal(browserRes.headers.get('x-frame-options'), 'DENY');
  assert.match(browserRes.headers.get('content-security-policy') || '', /'sha256-[A-Za-z0-9+/=]+'/);

  // Crawler hits API once, receives security headers + CSP hash, and caches
  const waits = [];
  const crawlerRes = await worker.fetch(
    new Request(`https://market.iris.to/${npub}`, { headers: { 'user-agent': 'Discordbot/2.0' } }),
    env,
    { waitUntil(p) { waits.push(p); } },
  );
  await Promise.all(waits);
  assert.equal(crawlerRes.status, 200);
  assert.equal(renderedTitle, 'Seller One · Iris Market');
  assert.equal(crawlerRes.headers.get('x-content-type-options'), 'nosniff');
  assert.match(crawlerRes.headers.get('content-security-policy') || '', /'sha256-[A-Za-z0-9+/=]+'/);
  assert.equal(apiCalls, 1);

  const cachedRes = await worker.fetch(
    new Request(`https://market.iris.to/${npub}`, { headers: { 'user-agent': 'WhatsApp/2.24' } }),
    env,
  );
  assert.equal(cachedRes.status, 200);
  assert.equal(apiCalls, 1);

  // Malformed Nostr path returns HTTP 404 to crawlers without calling api.iris.to
  const badCrawlerRes = await worker.fetch(
    new Request('https://market.iris.to/npub1invalidnotvalid', { headers: { 'user-agent': 'Googlebot/2.1' } }),
    env,
  );
  assert.equal(badCrawlerRes.status, 404);
  assert.equal(apiCalls, 1);

  // Interactive browser still gets the SPA shell on malformed Nostr path without invoking preview rewriting
  const badBrowserRes = await worker.fetch(
    new Request('https://market.iris.to/npub1invalidnotvalid', {
      headers: { 'sec-fetch-mode': 'navigate', 'user-agent': 'Mozilla/5.0 Chrome/134.0.0.0' },
    }),
    env,
  );
  assert.equal(badBrowserRes.status, 200);

  // Verify wrangler.jsonc scopes run_worker_first exclusively to public Nostr paths and locked listing photos
  const wrangler = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(wrangler.main, './worker/preview.mjs');
  assert.deepEqual(wrangler.assets.run_worker_first, ['/npub1*', '/nprofile1*', '/naddr1*', '/photo/*']);
});
