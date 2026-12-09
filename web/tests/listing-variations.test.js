import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { parseEvent } from '../src/market.ts';
import { collapseListingVariations, listingVariationAxes, listingVariationChoices, parseVariationTags } from '../src/listing-variations.ts';

const seller = 'a'.repeat(64);
const other = 'b'.repeat(64);

test('parseVariationTags recognizes same-author NIP-99 variable products and variations, ignoring cross-author or self links', () => {
  const parent = parseVariationTags(30402, seller, 'hoodie', [['type', 'variable', 'physical']]);
  assert.equal(parent.isVariable, true);
  assert.equal(parent.variationOf, null);

  const variant = parseVariationTags(30402, seller, 'hoodie-xl-black', [
    ['type', 'variation', 'physical'],
    ['a', `30402:${seller}:hoodie`],
    ['spec', 'Size', 'XL'],
    ['spec', 'Colour', 'Black'],
  ]);
  assert.equal(variant.isVariable, false);
  assert.equal(variant.variationOf, `${seller}:hoodie`);
  assert.deepEqual(variant.specs, [{ name: 'Size', value: 'XL' }, { name: 'Colour', value: 'Black' }]);

  // Self-referencing a-tags and cross-author a-tags never group under another listing.
  const selfRef = parseVariationTags(30402, seller, 'hoodie', [['type', 'variation'], ['a', `30402:${seller}:hoodie`]]);
  assert.equal(selfRef.variationOf, null);
  const spoofed = parseVariationTags(30402, other, 'copy', [['type', 'variation'], ['a', `30402:${seller}:hoodie`]]);
  assert.equal(spoofed.variationOf, null);
  const plainSelf = parseVariationTags(30402, seller, 'item', [['a', `30402:${seller}:other-item`]]);
  assert.equal(plainSelf.variationOf, null);
});

test('collapseListingVariations keeps the parent when present or one deterministic representative when parent is absent', () => {
  const parent = { id: `${seller}:hoodie`, author: seller, title: 'Genesis XXI Hoodie', isVariable: true, variationOf: null, imageUrl: 'https://img/p.jpg', createdAt: 100 };
  const s = { id: `${seller}:hoodie-s`, author: seller, title: 'Genesis XXI Hoodie - S', variationOf: parent.id, imageUrl: 'https://img/s.jpg', createdAt: 101 };
  const xl = { id: `${seller}:hoodie-xl`, author: seller, title: 'Genesis XXI Hoodie - XL', variationOf: parent.id, imageUrl: 'https://img/xl.jpg', createdAt: 105 };
  const plain = { id: `${other}:bike`, author: other, title: 'City bike', variationOf: null, imageUrl: 'https://img/b.jpg', createdAt: 90 };

  assert.deepEqual(collapseListingVariations([s, parent, xl, plain]).map(x => x.id), [parent.id, plain.id]);
  // Without parent in feed, only the newest variation with a photo represents the group.
  assert.deepEqual(collapseListingVariations([s, xl, plain]).map(x => x.id), [xl.id, plain.id]);
});

test('listingVariationChoices sorts apparel and shoe sizes naturally and labels from specs or parent title', () => {
  const parent = { id: `${seller}:hoodie`, author: seller, title: 'Genesis XXI Hoodie', isVariable: true, variationOf: null };
  const l = { id: `${seller}:hoodie-l`, author: seller, title: 'Genesis XXI Hoodie - L / Black', variationOf: parent.id, specs: [{ name: 'Size', value: 'L' }, { name: 'Colour', value: 'Black' }] };
  const xs = { id: `${seller}:hoodie-xs`, author: seller, title: 'Genesis XXI Hoodie - XS / Black', variationOf: parent.id, specs: [{ name: 'Size', value: 'XS' }, { name: 'Colour', value: 'Black' }] };
  const xxl = { id: `${seller}:hoodie-2xl`, author: seller, title: 'Genesis XXI Hoodie - 2XL / Black', variationOf: parent.id, specs: [{ name: 'Size', value: '2XL' }, { name: 'Colour', value: 'Black' }] };
  const mNoSpec = { id: `${seller}:hoodie-m`, author: seller, title: 'Genesis XXI Hoodie - M / Charcoal', variationOf: parent.id };
  const foreign = { id: `${other}:hoodie-xl`, author: other, title: 'Spoofed', variationOf: parent.id };

  const choices = listingVariationChoices(parent, [xxl, l, mNoSpec, xs, foreign]);
  assert.deepEqual(choices.map(c => c.label), ['XS / Black', 'M / Charcoal', 'L / Black', '2XL / Black']);
  // Calling from one child still returns all sibling choices.
  assert.deepEqual(listingVariationChoices(l, [parent, xxl, l, mNoSpec, xs]).map(c => c.label), ['XS / Black', 'M / Charcoal', 'L / Black', '2XL / Black']);
});

test('parseEvent attaches variation metadata from signed NIP-99 events', () => {
  const secret = generateSecretKey();
  const now = 1800000000;
  const parentEvent = finalizeEvent({
    kind: 30402, created_at: now - 10, content: 'Heavyweight hoodie',
    tags: [['d', 'hoodie'], ['title', 'Genesis XXI Hoodie'], ['price', '46.2', 'USD'], ['type', 'variable', 'physical']],
  }, secret);
  const parent = parseEvent(parentEvent, { now });
  assert.equal(parent.isVariable, true);
  assert.equal(parent.variationOf, null);

  const childEvent = finalizeEvent({
    kind: 30402, created_at: now - 5, content: 'Heavyweight hoodie',
    tags: [['d', 'hoodie-5xl'], ['title', 'Genesis XXI Hoodie - 5XL / Black'], ['price', '46.2', 'USD'], ['type', 'variation', 'physical'], ['a', `30402:${parent.author}:hoodie`], ['spec', 'Size', '5XL'], ['spec', 'Colour', 'Black']],
  }, secret);
  const child = parseEvent(childEvent, { now });
  assert.equal(child.isVariable, false);
  assert.equal(child.variationOf, parent.id);
  assert.deepEqual(child.specs, [{ name: 'Size', value: '5XL' }, { name: 'Colour', value: 'Black' }]);
});

test('listingVariationAxes groups multi-attribute variants into separate Size and Colour rows while preserving other selections', () => {
  const parent = { id: `${seller}:hoodie`, author: seller, title: 'Genesis XXI Hoodie', isVariable: true };
  const sizes = ['XS', 'S', 'M'];
  const colours = ['Black', 'White'];
  const all = [];
  for (const size of sizes) {
    for (const colour of colours) {
      all.push({
        id: `${seller}:hoodie-${size}-${colour}`,
        author: seller,
        title: `Genesis XXI Hoodie - ${size} / ${colour}`,
        variationOf: parent.id,
        specs: [{ name: 'Size', value: size }, { name: 'Colour', value: colour }],
      });
    }
  }
  const choices = listingVariationChoices(parent, all);
  const sWhite = all.find(x => x.id === `${seller}:hoodie-S-White`);
  const axes = listingVariationAxes(sWhite, choices);
  assert.deepEqual(axes.map(a => a.name), ['Size', 'Colour']);
  assert.deepEqual(axes[0].options.map(o => o.value), ['XS', 'S', 'M']);
  assert.deepEqual(axes[1].options.map(o => o.value), ['Black', 'White']);
  // Selecting M while White is active switches to M / White.
  const mOption = axes[0].options.find(o => o.value === 'M');
  assert.equal(mOption.listing.id, `${seller}:hoodie-M-White`);
  assert.equal(axes[0].options.find(o => o.value === 'S').selected, true);
  assert.equal(axes[1].options.find(o => o.value === 'White').selected, true);
});
