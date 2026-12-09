/** Read-only grouping for GammaMarkets/Conduit NIP-99 variable products and variations. */

export interface ListingSpec {
  readonly name: string;
  readonly value: string;
}

export interface VariationListing {
  readonly id: string;
  readonly author: string;
  readonly title: string;
  readonly imageUrl?: string | null;
  readonly createdAt?: number;
  readonly isVariable?: boolean;
  readonly variationOf?: string | null;
  readonly specs?: readonly ListingSpec[];
}

export interface ListingVariationChoice<T extends VariationListing = VariationListing> {
  readonly listing: T;
  readonly label: string;
}

export interface ListingVariationAxis<T extends VariationListing = VariationListing> {
  readonly name: string;
  readonly options: readonly { readonly value: string; readonly listing: T; readonly selected: boolean }[];
}

const MAX_SPECS = 16;
const SIZE_ORDER = new Map([
  ['xxxs', 1], ['3xs', 1], ['xxs', 2], ['2xs', 2], ['xs', 3],
  ['s', 4], ['sm', 4], ['small', 4],
  ['m', 5], ['md', 5], ['medium', 5],
  ['l', 6], ['lg', 6], ['large', 6],
  ['xl', 7], ['2xl', 8], ['xxl', 8], ['3xl', 9], ['xxxl', 9],
  ['4xl', 10], ['5xl', 11], ['6xl', 12],
]);

/** Parse variation tags strictly within the same author's kind-30402 namespace. */
export function parseVariationTags(
  kind: number,
  author: string,
  identifier: string,
  tags: readonly (readonly string[])[],
): { isVariable: boolean; variationOf: string | null; specs: readonly ListingSpec[] } {
  const typeTag = tags.find(tag => tag[0] === 'type');
  const isVariable = kind === 30402 && typeTag?.[1] === 'variable';
  const isVariation = kind === 30402 && typeTag?.[1] === 'variation';
  let variationOf: string | null = null;
  if (isVariation) {
    const prefix = `30402:${author}:`;
    for (const tag of tags) {
      if (tag[0] !== 'a' || typeof tag[1] !== 'string' || !tag[1].startsWith(prefix)) continue;
      const parentId = tag[1].slice(prefix.length);
      if (parentId && parentId !== identifier) {
        variationOf = `${author}:${parentId}`;
        break;
      }
    }
  }
  const specs: ListingSpec[] = [];
  for (const tag of tags) {
    if (specs.length >= MAX_SPECS) break;
    if (tag[0] !== 'spec' || typeof tag[1] !== 'string' || typeof tag[2] !== 'string') continue;
    const name = tag[1].trim().slice(0, 60);
    const value = tag[2].trim().slice(0, 120);
    if (name && value) specs.push(Object.freeze({ name, value }));
  }
  return { isVariable, variationOf, specs: Object.freeze(specs) };
}

function preferRepresentative<T extends VariationListing>(candidate: T, current: T): boolean {
  const candPhoto = Boolean(candidate.imageUrl);
  const currPhoto = Boolean(current.imageUrl);
  if (candPhoto !== currPhoto) return candPhoto;
  const candTime = candidate.createdAt ?? 0;
  const currTime = current.createdAt ?? 0;
  if (candTime !== currTime) return candTime > currTime;
  return candidate.id < current.id;
}

/**
 * Collapse child variations so each variable product appears once in browse/search/profile grids.
 * If the parent listing is present, the parent represents the group; otherwise one deterministic
 * child variation represents the group.
 */
export function collapseListingVariations<T extends VariationListing>(listings: readonly T[]): T[] {
  const present = new Set<string>();
  const bestChild = new Map<string, T>();
  for (const item of listings) present.add(item.id);
  for (const item of listings) {
    const group = item.variationOf;
    if (!group || present.has(group)) continue;
    const current = bestChild.get(group);
    if (!current || preferRepresentative(item, current)) bestChild.set(group, item);
  }
  const result: T[] = [];
  const emitted = new Set<string>();
  for (const item of listings) {
    const group = item.variationOf;
    if (!group) {
      result.push(item);
      continue;
    }
    if (present.has(group)) continue;
    if (bestChild.get(group) !== item || emitted.has(group)) continue;
    emitted.add(group);
    result.push(item);
  }
  return result;
}

export function variationLabel(variant: VariationListing, parent?: VariationListing | null): string {
  if (variant.specs?.length) {
    const values = variant.specs.map(spec => spec.value).filter(Boolean);
    if (values.length) return values.join(' / ');
  }
  if (parent?.title && variant.title.startsWith(parent.title)) {
    const rest = variant.title.slice(parent.title.length).replace(/^[\s\-–—:|/]+/, '').trim();
    if (rest) return rest;
  }
  return variant.title;
}

function compareOptionLabel(a: string, b: string): number {
  const tokA = a.split(/\s*\/\s*/)[0]?.trim().toLowerCase() ?? '';
  const tokB = b.split(/\s*\/\s*/)[0]?.trim().toLowerCase() ?? '';
  const sizeA = SIZE_ORDER.get(tokA);
  const sizeB = SIZE_ORDER.get(tokB);
  if (sizeA !== undefined && sizeB !== undefined && sizeA !== sizeB) return sizeA - sizeB;
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/** Collect sibling variation options for a variable product or one of its variations. */
export function listingVariationChoices<T extends VariationListing>(
  current: T,
  inventory: Iterable<T>,
): ListingVariationChoice<T>[] {
  const groupId = current.variationOf || (current.isVariable ? current.id : null);
  if (!groupId) return [];
  let parent: T | null = current.variationOf ? null : current;
  const byId = new Map<string, T>();
  for (const item of inventory) {
    if (item.author !== current.author) continue;
    if (item.id === groupId) parent = item;
    else if (item.variationOf === groupId) byId.set(item.id, item);
  }
  if (current.variationOf === groupId) byId.set(current.id, current);
  if (!byId.size) return [];
  return [...byId.values()]
    .map(listing => ({ listing, label: variationLabel(listing, parent) }))
    .sort((a, b) => compareOptionLabel(a.label, b.label) || a.listing.id.localeCompare(b.listing.id));
}

/** Group multi-attribute variations (e.g. Size x Colour) into compact per-attribute rows when uniform. */
export function listingVariationAxes<T extends VariationListing>(
  current: T,
  choices: readonly ListingVariationChoice<T>[],
): ListingVariationAxis<T>[] {
  if (choices.length < 4) return [];
  const firstSpecs = choices[0].listing.specs;
  if (!firstSpecs || firstSpecs.length < 2 || firstSpecs.length > 4) return [];
  const names = firstSpecs.map(spec => spec.name);
  if (new Set(names).size !== names.length) return [];
  const rows = choices.map(({ listing }) => {
    const map = new Map<string, string>();
    for (const spec of listing.specs || []) map.set(spec.name, spec.value);
    return { listing, map };
  });
  if (rows.some(row => names.some(name => !row.map.has(name)))) return [];
  const uniqueByAxis = names.map(name =>
    [...new Set(rows.map(row => row.map.get(name)!))].sort(compareOptionLabel),
  );
  const totalChips = uniqueByAxis.reduce((sum, values) => sum + values.length, 0);
  if (uniqueByAxis.some(values => values.length < 2) || totalChips >= choices.length) return [];

  const active = new Map<string, string>();
  for (const spec of current.specs || []) active.set(spec.name, spec.value);

  return names.map((name, axisIndex) => ({
    name,
    options: uniqueByAxis[axisIndex].map(value => {
      let best = rows.find(row => row.map.get(name) === value)!;
      let bestScore = -1;
      for (const row of rows) {
        if (row.map.get(name) !== value) continue;
        let score = 0;
        for (const other of names) {
          if (other !== name && active.get(other) === row.map.get(other)) score++;
        }
        if (score > bestScore) { bestScore = score; best = row; }
      }
      return { value, listing: best.listing, selected: active.get(name) === value };
    }),
  }));
}
