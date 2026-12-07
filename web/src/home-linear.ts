/**
 * Resource-optimized local Non-Negative Bayesian Ridge personalization model
 * for Iris Market's Home (`Suggested`) feed.
 *
 * Pure TypeScript with zero DOM or Svelte dependencies. Uses flat Float64Array
 * normal equations, WeakMap-cached listing feature extraction, leave-one-out
 * causal training + anti-echo scoring, and zero-allocation candidate scoring.
 *
 * Strict privacy & signal rules:
 * - Never leaves the device (never published or sent to relays/AI providers).
 * - Never infers passive Home-feed idling/scrolling as interest; only explicit
 *   user actions (orders, basket adds, enquiries, saves, explicit detail opens
 *   with active reading dwell, explicit submitted searches, and hides).
 */
import homeFeed from '../../shared/home-feed.json' with { type: 'json' };
import type { RankableListing, RankingRelation } from './ranking.ts';

export type MarketSignalKind = 'open' | 'save' | 'enquiry' | 'basket' | 'order';
export type HomeLinearStage = 'insufficient-data' | 'prior' | 'personalized';

const CFG = homeFeed.personal;

export const HOME_LINEAR_VERSION = CFG.version;
export const HOME_LINEAR_FEATURE_NAMES = CFG.featureNames;
export const HOME_LINEAR_FEATURE_COUNT = CFG.featureNames.length;
export const MIN_DWELL_MS = 4_000;
export const MAX_DWELL_MS = 45_000;
export const MIN_SIGNALS_FOR_PRIOR = CFG.minSignalsForPrior;
export const MIN_WEIGHT_FOR_PRIOR = CFG.minWeightForPrior;
export const MIN_TRAIN_POSITIVES = CFG.minTrainPositives;
export const MIN_TRAIN_NEGATIVES = CFG.minTrainNegatives;

export const MAX_LOCAL_SIGNALS = 64;
export const MAX_HIDDEN_SIGNALS = 32;
export const MAX_SEARCH_SIGNALS = 16;
export const MAX_STORED_SELLERS = 48;
export const MAX_STORED_TOPICS = 48;
export const MAX_STORED_KEYWORDS = 64;
export const MAX_STORED_SEARCH_TERMS = 32;
export const MAX_STORED_LOCATIONS = 24;
export const MAX_STORED_COORDS = 16;

const MAX_TRAIN_POSITIVES = 64;
const MAX_TRAIN_NEGATIVES = 192;
const COORDINATE_DESCENT_SWEEPS = 60;
const HALF_LIFE_DAYS = CFG.halfLifeDays;
const KEYWORD_HALF_LIFE_DAYS = CFG.keywordHalfLifeDays;
const SEARCH_HALF_LIFE_DAYS = CFG.searchHalfLifeDays;
const REVISIT_DISCOUNT = CFG.revisitDiscount;
const DEFAULT_LAMBDA = CFG.ridgeLambda;

export const SIGNAL_WEIGHTS: Readonly<Record<MarketSignalKind, number>> = Object.freeze({
  open: CFG.signalWeights.open,
  save: CFG.signalWeights.save,
  enquiry: CFG.signalWeights.enquiry,
  basket: CFG.signalWeights.basket,
  order: CFG.signalWeights.order,
});

export const SIGNAL_TARGETS: Readonly<Record<MarketSignalKind, number>> = Object.freeze({
  open: CFG.signalTargets.open,
  save: CFG.signalTargets.save,
  enquiry: CFG.signalTargets.enquiry,
  basket: CFG.signalTargets.basket,
  order: CFG.signalTargets.order,
});

export const HOME_LINEAR_PRIOR = Object.freeze({
  intercept: CFG.intercept,
  weights: Object.freeze([...CFG.weights] as readonly number[]),
  means: Object.freeze([...CFG.means] as readonly number[]),
  stds: Object.freeze([...CFG.stds] as readonly number[]),
});

export interface PersonalRankableListing extends RankableListing {
  location?: string;
  side?: string;
}

export interface LocalMarketSignal {
  listingId: string;
  author: string;
  kind: MarketSignalKind;
  at: number;
  dwellMs?: number;
  wasOpened?: boolean;
  topics?: readonly string[];
  keywords?: readonly string[];
  locationTokens?: readonly string[];
  coord?: readonly [number, number];
}

export interface LocalSearchSignal {
  terms: readonly string[];
  at: number;
}

export interface LocalHiddenSignal {
  listingId: string;
  author: string;
  at: number;
  topics?: readonly string[];
  keywords?: readonly string[];
  locationTokens?: readonly string[];
}

export interface SellerAffinity {
  /** Weighted commercial actions (order / basket / enquiry). */
  p: number;
  /** Weighted saves. */
  s: number;
  /** Weighted explicit detail views (+ active dwell). */
  v: number;
  /** Total decayed engagement weight. */
  w: number;
  /** Distinct seen listings by this seller. */
  n: number;
}

export interface GeoAnchor {
  lon: number;
  lat: number;
  w: number;
}

export interface SelfContribution {
  kind: MarketSignalKind;
  author: string;
  p: number;
  s: number;
  v: number;
  w: number;
  topicStep: number;
  kwStep: number;
  locStep: number;
  topics: readonly string[];
  keywords: readonly string[];
  locationTokens: readonly string[];
}

export interface HomeLinearStats {
  engaged: number;
  purchases: number;
  saves: number;
  views: number;
  searches: number;
  sellers: number;
  categories: number;
  keywords: number;
  positives: number;
  negatives: number;
  trainMs: number;
}

export interface HomeLinearModelState {
  v: number;
  viewer: string;
  stage: HomeLinearStage;
  updatedAt: number;
  intercept: number;
  weights: number[];
  means: number[];
  stds: number[];
  sellers: Record<string, SellerAffinity>;
  topics: Record<string, number>;
  keywords: Record<string, number>;
  searchTerms: Record<string, number>;
  locations: Record<string, number>;
  coords: GeoAnchor[];
  orderedIds: string[];
  selfContrib: Record<string, SelfContribution>;
  stats: HomeLinearStats;
}

export interface LinearExample {
  features: Float64Array;
  isPositive: boolean;
  target: number;
  sampleWeight: number;
}

export interface TrainHomeLinearInput {
  viewer: string;
  localSignals: readonly LocalMarketSignal[];
  searches?: readonly LocalSearchSignal[];
  hiddenSignals?: readonly LocalHiddenSignal[];
  listings: readonly PersonalRankableListing[];
  relationFor?: (pubkey: string) => RankingRelation | null;
  now?: number;
  lambda?: number;
}

export interface MarketPersonalSummary {
  stage: HomeLinearStage;
  engaged: number;
  purchases: number;
  categories: number;
  trainMs: number;
  hasData: boolean;
}

const HEX_64_RE = /^[0-9a-f]{64}$/;
const ASCII_WORD_RE = /^[a-z0-9]+$/;
const PURE_NUM_RE = /^\d+$/;
const URL_RE = /https?:\/\/\S+/gi;
const NOSTR_RE = /\b(?:nostr:)?(?:npub|nsec|note|nprofile|nevent|naddr|nhash)1[0-9a-z]+\b/gi;
const NON_WORD_RE = /[^\p{L}\p{N}]+/gu;
const NON_SLUG_RE = /[^\p{L}\p{N}_-]+/gu;

const GENERIC_TOPICS = new Set(
  'other general misc miscellaneous listing listings market marketplace nostr forsale sale sell buy offer request item items product products shop store shopstr plebchain classified classifieds'.split(' '),
);

const KEYWORD_STOPWORDS = new Set(
  'the and for are but not you all can had her was one our out day get has him his how its may new now old see two way who did let put say she too use this that with from have your about just more what when where which their there they them then than been were will would could should into onto over under some such only very also here even most much many make made like time know take year good come back after first well work want give look think really still being going doing these those because through before while without every always never today tonight item items product products listing listings offer offers request requests sell selling sold buy buying price free sale forsale used mint condition great nice excellent working clean available local ship shipping pickup delivery original included includes comes ready eur usd gbp sat sats btc obo contact message details photo photos picture pictures size small medium large color brand piece set box pack bundle lot http https www com org net nostr market marketplace other general misc'.split(' '),
);

const GENERIC_LOCATIONS = new Set(
  'online worldwide global anywhere remote shipping ship virtual digital internet everywhere none unknown international earth world'.split(' '),
);

export function stemMarketWord(word: string): string {
  if (!ASCII_WORD_RE.test(word)) return word;
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
  if (word.length > 4 && /(?:ch|sh|x|z|ss|o)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) return word.slice(0, -1);
  return word;
}

function normalizeWords(text: string, maxChars: number): string[] {
  if (!text) return [];
  const cleaned = text
    .slice(0, maxChars)
    .normalize('NFKC')
    .toLowerCase()
    .replace(URL_RE, ' ')
    .replace(NOSTR_RE, ' ')
    .replace(NON_WORD_RE, ' ')
    .trim();
  return cleaned ? cleaned.split(' ') : [];
}

function cleanTopicSlug(raw: string): string {
  const trimmed = raw.slice(0, 60).normalize('NFKC').toLowerCase().trim().replace(/^#+/, '');
  const slug = trimmed.replace(NON_SLUG_RE, '-').replace(/^-+|-+$/g, '');
  if (slug.length < 2 || slug.length > 40 || PURE_NUM_RE.test(slug)) return '';
  const stemmed = slug.includes('-') || slug.includes('_') ? slug : stemMarketWord(slug);
  if (GENERIC_TOPICS.has(slug) || GENERIC_TOPICS.has(stemmed)) return '';
  return stemmed;
}

export interface ListingTextFeatures {
  topics: readonly string[];
  keywords: readonly string[];
  locationTokens: readonly string[];
  searchMatchTerms: readonly string[];
}

const featureCache = new WeakMap<PersonalRankableListing, ListingTextFeatures>();

function computeListingFeatures(listing: PersonalRankableListing): ListingTextFeatures {
  const topics: string[] = [];
  const seenTopics = new Set<string>();
  const addTopic = (raw?: string) => {
    if (!raw || topics.length >= 6) return;
    const slug = cleanTopicSlug(raw);
    if (!slug || seenTopics.has(slug)) return;
    seenTopics.add(slug);
    topics.push(slug);
  };
  addTopic(listing.category);
  for (const tag of (listing.tags ?? []).slice(0, 12)) addTopic(tag);

  const keywords: string[] = [];
  const seenKw = new Set<string>();
  const addKeywords = (text: string | undefined, maxChars: number, limit: number) => {
    if (!text) return;
    let added = 0;
    for (const part of normalizeWords(text, maxChars)) {
      if (part.length < 3 || part.length > 24 || PURE_NUM_RE.test(part)) continue;
      const stemmed = stemMarketWord(part);
      if (KEYWORD_STOPWORDS.has(part) || KEYWORD_STOPWORDS.has(stemmed) || seenKw.has(stemmed)) continue;
      seenKw.add(stemmed);
      keywords.push(stemmed);
      if (++added >= limit || keywords.length >= 10) break;
    }
  };
  addKeywords(listing.title, 200, 6);
  if (keywords.length < 10) addKeywords(listing.description, 400, 10 - keywords.length);

  const locationTokens: string[] = [];
  const seenLoc = new Set<string>();
  for (const part of normalizeWords(listing.location ?? '', 120)) {
    if (part.length < 2 || part.length > 32 || PURE_NUM_RE.test(part) || GENERIC_LOCATIONS.has(part) || seenLoc.has(part)) continue;
    seenLoc.add(part);
    locationTokens.push(part);
    if (locationTokens.length >= 3) break;
  }

  const searchSet = new Set<string>(keywords);
  for (const t of topics) {
    searchSet.add(t);
    if (t.includes('-') || t.includes('_')) {
      for (const piece of t.split(/[-_]+/)) {
        const s = stemMarketWord(piece);
        if (s.length >= 2 && !KEYWORD_STOPWORDS.has(s)) searchSet.add(s);
      }
    }
  }
  for (const loc of locationTokens) searchSet.add(loc);

  return { topics, keywords, locationTokens, searchMatchTerms: [...searchSet] };
}

/** Extract normalized topics, keywords, and location tokens (WeakMap-cached for frozen listings). */
export function extractListingFeatures(listing: PersonalRankableListing): ListingTextFeatures {
  const canCache = Object.isFrozen(listing) && (!listing.tags || Object.isFrozen(listing.tags));
  if (canCache) {
    const cached = featureCache.get(listing);
    if (cached) return cached;
  }
  const features = computeListingFeatures(listing);
  if (canCache) featureCache.set(listing, features);
  return features;
}

/** Extract stemmed search terms from an explicitly submitted search query. */
export function extractSearchQueryTerms(query: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of normalizeWords(query, 200)) {
    if (part.length < 2 || part.length > 24 || PURE_NUM_RE.test(part)) continue;
    const stemmed = stemMarketWord(part);
    if (KEYWORD_STOPWORDS.has(part) || KEYWORD_STOPWORDS.has(stemmed) || seen.has(stemmed)) continue;
    seen.add(stemmed);
    out.push(stemmed);
    if (out.length >= 6) break;
  }
  return out;
}

export function dwellMultiplier(dwellMs: number | undefined): number {
  if (!dwellMs || !Number.isFinite(dwellMs) || dwellMs < MIN_DWELL_MS) return 1;
  const clamped = Math.min(MAX_DWELL_MS, dwellMs);
  const ratio = Math.log1p((clamped - MIN_DWELL_MS) / 5_000)
    / Math.log1p((MAX_DWELL_MS - MIN_DWELL_MS) / 5_000);
  return 1 + 0.6 * Math.max(0, Math.min(1, ratio));
}

export function signalWeight(kind: MarketSignalKind, dwellMs?: number): number {
  return kind === 'open' ? SIGNAL_WEIGHTS.open * dwellMultiplier(dwellMs) : SIGNAL_WEIGHTS[kind];
}

export function signalTarget(kind: MarketSignalKind, dwellMs?: number): number {
  if (kind !== 'open') return SIGNAL_TARGETS[kind];
  const bonus = Math.max(0, Math.min(1, (dwellMultiplier(dwellMs) - 1) / 0.6));
  return SIGNAL_TARGETS.open + 0.12 * bonus;
}

export function recencyDecay(at: number, now: number, halfLifeDays: number): number {
  const ageDays = Math.max(0, (now - at) / 86_400);
  return Math.pow(0.5, ageDays / halfLifeDays);
}

function round3(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function validCoord(coord: readonly number[] | null | undefined): coord is readonly [number, number] {
  return Array.isArray(coord)
    && coord.length === 2
    && Number.isFinite(coord[0])
    && Number.isFinite(coord[1])
    && Math.abs(coord[0]) <= 180
    && Math.abs(coord[1]) <= 90;
}

function haversineKm(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const rad = Math.PI / 180;
  const lat = (lat2 - lat1) * rad;
  const lon = (lon2 - lon1) * rad;
  const h = Math.sin(lat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(lon / 2) ** 2;
  return 12_742 * Math.asin(Math.sqrt(Math.min(1, h)));
}

function graphScoreOf(relation: RankingRelation | null | undefined): number {
  if (!relation) return 0;
  const steps = relation.distance;
  const trust = steps === 0 || steps === 1 ? 2.5 : steps === 2 ? 1.5 : steps === 3 ? 0.75 : 0;
  const followers = typeof relation.knownFollowerCount === 'number' && Number.isFinite(relation.knownFollowerCount)
    ? Math.max(0, relation.knownFollowerCount)
    : 0;
  return trust + Math.min(1.25, Math.log2(1 + followers) / 4);
}

function topKMean(values: readonly string[], lookup: (key: string) => number, k: number): number {
  if (!values.length) return 0;
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < values.length; i++) {
    const v = lookup(values[i]);
    if (v <= 0) continue;
    if (v >= s0) { s2 = s1; s1 = s0; s0 = v; }
    else if (v >= s1) { s2 = s1; s1 = v; }
    else if (v > s2) { s2 = v; }
  }
  if (s0 <= 0) return 0;
  if (k <= 1 || s1 <= 0) return s0;
  if (k === 2 || s2 <= 0) return (s0 + s1) / 2;
  return (s0 + s1 + s2) / 3;
}

function topNObject<T>(
  entries: Iterable<[string, T]>,
  score: (value: T) => number,
  max: number,
  mapValue: (value: T) => T,
): Record<string, T> {
  const sorted = [...entries]
    .filter(([, v]) => score(v) > 0)
    .sort((a, b) => score(b[1]) - score(a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, max);
  const out: Record<string, T> = {};
  for (const [k, v] of sorted) out[k] = mapValue(v);
  return out;
}

/**
 * Exact Non-Negative Bayesian Ridge Regression via cyclic coordinate descent on
 * a flat Float64Array (d+1)x(d+1) normal equations matrix.
 */
export function fitNonNegativeBayesianRidge(
  examples: readonly LinearExample[],
  options: { lambda?: number; priorWeights?: readonly number[] } = {},
): { intercept: number; weights: number[]; means: number[]; stds: number[] } {
  const d = HOME_LINEAR_FEATURE_COUNT;
  const n = examples.length;
  const lambda = options.lambda ?? DEFAULT_LAMBDA;
  const priorWeights = options.priorWeights ?? HOME_LINEAR_PRIOR.weights;

  const means = new Float64Array(d);
  const stds = new Float64Array(d);
  stds.fill(1);
  if (n > 0) {
    for (let j = 0; j < d; j++) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += examples[i].features[j];
      const mean = sum / n;
      means[j] = mean;
      let variance = 0;
      for (let i = 0; i < n; i++) {
        const diff = examples[i].features[j] - mean;
        variance += diff * diff;
      }
      const std = Math.sqrt(variance / n);
      stds[j] = std > 1e-6 ? std : 1;
    }
  }

  const p = d + 1;
  const prior = new Float64Array(p);
  for (let j = 0; j < d; j++) prior[j + 1] = Math.max(0, priorWeights[j] ?? 0);

  let posWeightSum = 0;
  let negWeightSum = 0;
  for (let i = 0; i < n; i++) {
    if (examples[i].isPositive) posWeightSum += examples[i].sampleWeight;
    else negWeightSum += examples[i].sampleWeight;
  }
  const negScale = posWeightSum > 0 && negWeightSum > 0 ? posWeightSum / negWeightSum : 1;

  const G = new Float64Array(p * p);
  const rhs = new Float64Array(p);
  G[0] = 1e-4;
  for (let j = 1; j < p; j++) {
    G[j * p + j] = lambda;
    rhs[j] = lambda * prior[j];
  }

  const z = new Float64Array(p);
  z[0] = 1;
  for (let i = 0; i < n; i++) {
    const ex = examples[i];
    const sw = ex.isPositive ? ex.sampleWeight : ex.sampleWeight * negScale;
    for (let j = 0; j < d; j++) z[j + 1] = (ex.features[j] - means[j]) / stds[j];
    for (let r = 0; r < p; r++) {
      const zr = z[r] * sw;
      rhs[r] += zr * ex.target;
      const rowOffset = r * p;
      for (let c = r; c < p; c++) G[rowOffset + c] += zr * z[c];
    }
  }
  for (let r = 0; r < p; r++) {
    for (let c = 0; c < r; c++) G[r * p + c] = G[c * p + r];
  }

  const theta = new Float64Array(prior);
  theta[0] = HOME_LINEAR_PRIOR.intercept;
  for (let sweep = 0; sweep < COORDINATE_DESCENT_SWEEPS; sweep++) {
    let maxDelta = 0;
    for (let j = 0; j < p; j++) {
      let acc = rhs[j];
      const rowOffset = j * p;
      for (let k = 0; k < p; k++) {
        if (k !== j) acc -= G[rowOffset + k] * theta[k];
      }
      let next = acc / G[rowOffset + j];
      if (j > 0 && next < 0) next = 0;
      const delta = Math.abs(next - theta[j]);
      if (delta > maxDelta) maxDelta = delta;
      theta[j] = next;
    }
    if (maxDelta < 1e-9) break;
  }

  return {
    intercept: theta[0],
    weights: Array.from(theta.subarray(1)),
    means: Array.from(means),
    stds: Array.from(stds),
  };
}

export function createEmptyHomeLinearModel(
  viewer: string,
  now = Math.floor(Date.now() / 1_000),
): HomeLinearModelState {
  return {
    v: HOME_LINEAR_VERSION,
    viewer: viewer || 'guest',
    stage: 'insufficient-data',
    updatedAt: now,
    intercept: HOME_LINEAR_PRIOR.intercept,
    weights: [...HOME_LINEAR_PRIOR.weights],
    means: [...HOME_LINEAR_PRIOR.means],
    stds: [...HOME_LINEAR_PRIOR.stds],
    sellers: {},
    topics: {},
    keywords: {},
    searchTerms: {},
    locations: {},
    coords: [],
    orderedIds: [],
    selfContrib: {},
    stats: {
      engaged: 0,
      purchases: 0,
      saves: 0,
      views: 0,
      searches: 0,
      sellers: 0,
      categories: 0,
      keywords: 0,
      positives: 0,
      negatives: 0,
      trainMs: 0,
    },
  };
}

export function isHomeLinearActive(model: HomeLinearModelState | null | undefined): model is HomeLinearModelState {
  return Boolean(
    model
    && model.v === HOME_LINEAR_VERSION
    && model.stage !== 'insufficient-data'
    && model.weights.length === HOME_LINEAR_FEATURE_COUNT,
  );
}

const KIND_PRIORITY: Record<MarketSignalKind, number> = {
  open: 1,
  save: 2,
  enquiry: 3,
  basket: 4,
  order: 5,
};

function isCommercialKind(kind: MarketSignalKind): boolean {
  return kind === 'order' || kind === 'basket' || kind === 'enquiry';
}

interface AggregatedSignal {
  listingId: string;
  author: string;
  kind: MarketSignalKind;
  at: number;
  dwellMs?: number;
  purchase: number;
  save: number;
  view: number;
  weight: number;
  target: number;
  topics: readonly string[];
  keywords: readonly string[];
  locationTokens: readonly string[];
  coord?: readonly [number, number];
}

export function trainHomeLinearModel(input: TrainHomeLinearInput): HomeLinearModelState {
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const viewer = input.viewer || 'guest';
  const now = input.now ?? Math.floor(Date.now() / 1_000);
  const listingById = new Map<string, PersonalRankableListing>();
  for (let i = 0; i < input.listings.length; i++) listingById.set(input.listings[i].id, input.listings[i]);

  const hiddenSet = new Set<string>();
  for (const h of input.hiddenSignals ?? []) hiddenSet.add(h.listingId);

  // 1. Aggregate deduplicated explicit viewer signals per listing.
  const aggMap = new Map<string, AggregatedSignal>();
  for (let i = 0; i < input.localSignals.length; i++) {
    const s = input.localSignals[i];
    if (!s.listingId || !s.author || s.author === viewer || hiddenSet.has(s.listingId)) continue;
    const listing = listingById.get(s.listingId);
    const extracted = listing ? extractListingFeatures(listing) : null;
    const topics = s.topics?.length ? s.topics : extracted?.topics ?? [];
    const keywords = s.keywords?.length ? s.keywords : extracted?.keywords ?? [];
    const locationTokens = s.locationTokens?.length ? s.locationTokens : extracted?.locationTokens ?? [];
    const coord = s.coord ?? (listing && validCoord(listing.coordinates) ? [round2(listing.coordinates[0]), round2(listing.coordinates[1])] as const : undefined);
    const w = signalWeight(s.kind, s.dwellMs);
    const t = signalTarget(s.kind, s.dwellMs);
    const prev = aggMap.get(s.listingId);
    if (!prev) {
      aggMap.set(s.listingId, {
        listingId: s.listingId,
        author: s.author,
        kind: s.kind,
        at: s.at,
        dwellMs: s.dwellMs,
        purchase: isCommercialKind(s.kind) ? w : 0,
        save: s.kind === 'save' ? w : 0,
        view: s.kind === 'open' ? w : 0,
        weight: w,
        target: t,
        topics,
        keywords,
        locationTokens,
        coord,
      });
    } else {
      if (s.at > prev.at) prev.at = s.at;
      if (KIND_PRIORITY[s.kind] > KIND_PRIORITY[prev.kind]) prev.kind = s.kind;
      if (s.dwellMs && (!prev.dwellMs || s.dwellMs > prev.dwellMs)) prev.dwellMs = s.dwellMs;
      if (isCommercialKind(s.kind)) prev.purchase = Math.max(prev.purchase, w);
      else if (s.kind === 'save') prev.save = Math.max(prev.save, w);
      else prev.view = Math.max(prev.view, w);
      prev.weight = Math.max(prev.weight, w);
      prev.target = Math.max(prev.target, t);
      if (!prev.topics.length && topics.length) prev.topics = topics;
      if (!prev.keywords.length && keywords.length) prev.keywords = keywords;
      if (!prev.locationTokens.length && locationTokens.length) prev.locationTokens = locationTokens;
      if (!prev.coord && coord) prev.coord = coord;
    }
  }

  const engagedList = [...aggMap.values()];

  // 2. Recency-decayed seller, category/tag, keyword, location, and search affinities + LOO deltas.
  const sellerMap = new Map<string, SellerAffinity>();
  const topicMap = new Map<string, number>();
  const kwMap = new Map<string, number>();
  const locMap = new Map<string, number>();
  const coordList: (GeoAnchor & { listingId: string })[] = [];
  const selfContribMap: Record<string, SelfContribution> = {};
  const orderedIds: string[] = [];

  let purchaseCount = 0;
  let saveCount = 0;
  let viewCount = 0;
  let totalRawWeight = 0;

  for (let i = 0; i < engagedList.length; i++) {
    const item = engagedList[i];
    totalRawWeight += item.weight;
    if (isCommercialKind(item.kind)) purchaseCount++;
    else if (item.kind === 'save') saveCount++;
    else viewCount++;
    if (item.kind === 'order') orderedIds.push(item.listingId);

    const dec = recencyDecay(item.at, now, HALF_LIFE_DAYS);
    const decKw = recencyDecay(item.at, now, KEYWORD_HALF_LIFE_DAYS);
    const pC = dec * item.purchase;
    const sC = dec * item.save;
    const vC = dec * item.view;
    const wC = dec * item.weight;

    let seller = sellerMap.get(item.author);
    if (!seller) {
      seller = { p: 0, s: 0, v: 0, w: 0, n: 0 };
      sellerMap.set(item.author, seller);
    }
    seller.p += pC;
    seller.s += sC;
    seller.v += vC;
    seller.w += wC;

    const topicStep = Math.min(3.0, wC);
    for (let t = 0; t < item.topics.length; t++) {
      const tag = item.topics[t];
      topicMap.set(tag, (topicMap.get(tag) ?? 0) + topicStep);
    }

    const kwStep = Math.min(2.5, decKw * item.weight) * 0.75;
    for (let k = 0; k < item.keywords.length; k++) {
      const kw = item.keywords[k];
      kwMap.set(kw, (kwMap.get(kw) ?? 0) + kwStep);
    }

    const locStep = Math.min(2.0, wC) * 0.6;
    for (let l = 0; l < item.locationTokens.length; l++) {
      const tok = item.locationTokens[l];
      locMap.set(tok, (locMap.get(tok) ?? 0) + locStep);
    }

    if (item.coord) {
      coordList.push({ lon: item.coord[0], lat: item.coord[1], w: Math.min(2.0, wC) * 0.5, listingId: item.listingId });
    }

    selfContribMap[item.listingId] = {
      kind: item.kind,
      author: item.author,
      p: round3(pC),
      s: round3(sC),
      v: round3(vC),
      w: round3(wC),
      topicStep: round3(topicStep),
      kwStep: round3(kwStep),
      locStep: round3(locStep),
      topics: item.topics,
      keywords: item.keywords,
      locationTokens: item.locationTokens,
    };
  }

  // Search term affinities (fast 10-day decay, capped per term).
  const searchMap = new Map<string, number>();
  const searches = input.searches ?? [];
  for (let i = 0; i < searches.length; i++) {
    const q = searches[i];
    const decS = recencyDecay(q.at, now, SEARCH_HALF_LIFE_DAYS);
    const step = decS * 1.1;
    if (step <= 0.01) continue;
    for (let t = 0; t < q.terms.length; t++) {
      const term = q.terms[t];
      searchMap.set(term, Math.min(3.0, (searchMap.get(term) ?? 0) + step));
    }
  }

  const seenBySeller = new Map<string, number>();
  for (let i = 0; i < input.listings.length; i++) {
    const l = input.listings[i];
    if (l.author === viewer) continue;
    seenBySeller.set(l.author, (seenBySeller.get(l.author) ?? 0) + 1);
  }
  for (const [pk, entry] of sellerMap) entry.n = seenBySeller.get(pk) ?? 0;

  const keptCoords = coordList
    .sort((a, b) => b.w - a.w)
    .slice(0, MAX_STORED_COORDS);

  const relationCache = new Map<string, number>();
  const getGraph = (author: string): number => {
    let val = relationCache.get(author);
    if (val === undefined) {
      try { val = graphScoreOf(input.relationFor?.(author)); } catch { val = 0; }
      relationCache.set(author, val);
    }
    return val;
  };

  // 3. Leave-one-listing-out training examples.
  const positives: { listing: PersonalRankableListing; agg: AggregatedSignal }[] = [];
  const hiddenNegatives: PersonalRankableListing[] = [];
  const ordinaryNegatives: PersonalRankableListing[] = [];
  for (let i = 0; i < input.listings.length; i++) {
    const l = input.listings[i];
    if (l.author === viewer) continue;
    const agg = aggMap.get(l.id);
    if (agg) positives.push({ listing: l, agg });
    else if (hiddenSet.has(l.id)) hiddenNegatives.push(l);
    else ordinaryNegatives.push(l);
  }
  positives.sort((a, b) => (b.listing.createdAt ?? 0) - (a.listing.createdAt ?? 0) || a.listing.id.localeCompare(b.listing.id));
  const selectedPos = positives.slice(0, MAX_TRAIN_POSITIVES);

  ordinaryNegatives.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || a.id.localeCompare(b.id));
  const negBudget = Math.max(0, MAX_TRAIN_NEGATIVES - hiddenNegatives.length);
  const selectedOrdinaryNeg = ordinaryNegatives.length <= negBudget
    ? ordinaryNegatives
    : Array.from({ length: negBudget }, (_, i) =>
        ordinaryNegatives[Math.floor((i * ordinaryNegatives.length) / negBudget)]);

  const geoScoreFor = (coord: readonly [number, number] | null | undefined, excludeListingId?: string): number => {
    if (!validCoord(coord) || !keptCoords.length) return 0;
    const lon = coord[0];
    const lat = coord[1];
    let sum = 0;
    for (let i = 0; i < keptCoords.length; i++) {
      const anchor = keptCoords[i];
      if (excludeListingId && anchor.listingId === excludeListingId) continue;
      if (Math.abs(lat - anchor.lat) > 0.6) continue;
      const km = haversineKm(lon, lat, anchor.lon, anchor.lat);
      if (km < 60) sum += anchor.w * (1 - km / 60);
    }
    return Math.min(3.0, sum);
  };

  const buildExampleFeatures = (listing: PersonalRankableListing): Float64Array => {
    const f = new Float64Array(HOME_LINEAR_FEATURE_COUNT);
    const aff = sellerMap.get(listing.author);
    const loo = selfContribMap[listing.id];
    const sP = Math.max(0, (aff?.p ?? 0) - (loo?.p ?? 0));
    const sS = Math.max(0, (aff?.s ?? 0) - (loo?.s ?? 0));
    const sV = Math.max(0, (aff?.v ?? 0) - (loo?.v ?? 0));
    const sW = Math.max(0, (aff?.w ?? 0) - (loo?.w ?? 0));
    const engRate = sW / (Math.max(0, (seenBySeller.get(listing.author) ?? 0) - 1) + 4);

    const extracted = extractListingFeatures(listing);
    const tStep = loo?.topicStep ?? 0;
    const kStep = loo?.kwStep ?? 0;
    const lStep = loo?.locStep ?? 0;

    const topicScore = topKMean(extracted.topics, t => Math.max(0, (topicMap.get(t) ?? 0) - tStep), 2);
    const kwScore = topKMean(extracted.keywords, k => Math.max(0, (kwMap.get(k) ?? 0) - kStep), 3);
    const searchScore = topKMean(extracted.searchMatchTerms, t => searchMap.get(t) ?? 0, 2);
    const locTokenScore = topKMean(extracted.locationTokens, t => Math.max(0, (locMap.get(t) ?? 0) - lStep), 2);
    const geoScore = geoScoreFor(listing.coordinates, listing.id);
    const graph = getGraph(listing.author);

    f[0] = Math.log1p(sP);
    f[1] = Math.log1p(sS);
    f[2] = Math.log1p(sV);
    f[3] = Math.log1p(engRate);
    f[4] = Math.log1p(topicScore);
    f[5] = Math.log1p(kwScore);
    f[6] = Math.log1p(searchScore);
    f[7] = Math.log1p((locTokenScore + geoScore) * 0.75);
    f[8] = Math.log1p(graph);
    return f;
  };

  // 4. Readiness gate & Bayesian Ridge fit.
  const engaged = engagedList.length;
  const readyForPrior = engaged >= MIN_SIGNALS_FOR_PRIOR || totalRawWeight >= MIN_WEIGHT_FOR_PRIOR;
  let stage: HomeLinearStage = 'insufficient-data';
  let intercept: number = HOME_LINEAR_PRIOR.intercept;
  let weights = [...HOME_LINEAR_PRIOR.weights];
  let means = [...HOME_LINEAR_PRIOR.means];
  let stds = [...HOME_LINEAR_PRIOR.stds];

  const totalNegatives = hiddenNegatives.length + selectedOrdinaryNeg.length;
  if (
    readyForPrior
    && selectedPos.length >= MIN_TRAIN_POSITIVES
    && totalNegatives >= MIN_TRAIN_NEGATIVES
  ) {
    const examples: LinearExample[] = [
      ...selectedPos.map(({ listing, agg }) => ({
        features: buildExampleFeatures(listing),
        isPositive: true,
        target: agg.target,
        sampleWeight: Math.min(5, agg.weight),
      })),
      ...hiddenNegatives.map(listing => ({
        features: buildExampleFeatures(listing),
        isPositive: false,
        target: 0,
        sampleWeight: 2.5,
      })),
      ...selectedOrdinaryNeg.map(listing => ({
        features: buildExampleFeatures(listing),
        isPositive: false,
        target: 0,
        sampleWeight: 1,
      })),
    ];
    const fitted = fitNonNegativeBayesianRidge(examples, {
      lambda: input.lambda,
      priorWeights: HOME_LINEAR_PRIOR.weights,
    });
    if (fitted.weights.reduce((sum, w) => sum + w, 0) > 1e-4) {
      stage = 'personalized';
      intercept = fitted.intercept;
      weights = fitted.weights;
      means = fitted.means;
      stds = fitted.stds;
    } else {
      stage = 'prior';
    }
  } else if (readyForPrior) {
    stage = 'prior';
  }

  const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    v: HOME_LINEAR_VERSION,
    viewer,
    stage,
    updatedAt: now,
    intercept: round3(intercept),
    weights: weights.map(round3),
    means: means.map(round3),
    stds: stds.map(s => round3(s > 1e-6 ? s : 1)),
    sellers: topNObject(sellerMap.entries(), v => v.w, MAX_STORED_SELLERS, v => ({
      p: round3(v.p), s: round3(v.s), v: round3(v.v), w: round3(v.w), n: v.n,
    })),
    topics: topNObject(topicMap.entries(), v => v, MAX_STORED_TOPICS, round3),
    keywords: topNObject(kwMap.entries(), v => v, MAX_STORED_KEYWORDS, round3),
    searchTerms: topNObject(searchMap.entries(), v => v, MAX_STORED_SEARCH_TERMS, round3),
    locations: topNObject(locMap.entries(), v => v, MAX_STORED_LOCATIONS, round3),
    coords: keptCoords.map(({ lon, lat, w }) => ({ lon: round2(lon), lat: round2(lat), w: round3(w) })),
    orderedIds: orderedIds.slice(0, MAX_LOCAL_SIGNALS),
    selfContrib: selfContribMap,
    stats: {
      engaged,
      purchases: purchaseCount,
      saves: saveCount,
      views: viewCount,
      searches: searches.length,
      sellers: sellerMap.size,
      categories: topicMap.size,
      keywords: kwMap.size,
      positives: selectedPos.length,
      negatives: totalNegatives,
      trainMs: Math.round((endedAt - startedAt) * 100) / 100,
    },
  };
}

// Reused scratch buffers so scoring 1,000+ listings allocates zero per-listing arrays.
const scoreScratch = new Float64Array(HOME_LINEAR_FEATURE_COUNT);
const scaledWeightsScratch = new Float64Array(HOME_LINEAR_FEATURE_COUNT);

/**
 * Score candidate listings against a populated Home linear model, returning
 * non-negative personalized lift values in (0, 1] relative to a zero-feature baseline.
 *
 * Anti-echo rules:
 * - Own listings (`author === viewer`) receive 0 lift.
 * - Already-ordered listings receive 0 lift so fresh similar offers lead.
 * - Previously viewed/saved/enquired listings subtract their own self-contribution
 *   and apply `revisitDiscount`, so unseen matching listings rank ahead of repeats.
 */
export function scoreHomeLinearListings(
  model: HomeLinearModelState,
  listings: readonly PersonalRankableListing[],
  relationFor?: (pubkey: string) => RankingRelation | null,
): Map<string, number> {
  const out = new Map<string, number>();
  if (!isHomeLinearActive(model) || !listings.length) return out;

  const {
    weights, means, stds, intercept, sellers, topics, keywords,
    searchTerms, locations, coords, orderedIds, selfContrib, viewer,
  } = model;
  const orderedSet = orderedIds.length ? new Set(orderedIds) : null;

  let baseline = intercept;
  for (let j = 0; j < HOME_LINEAR_FEATURE_COUNT; j++) {
    const std = stds[j] > 1e-6 ? stds[j] : 1;
    const sw = weights[j] / std;
    scaledWeightsScratch[j] = sw;
    baseline -= sw * means[j];
  }
  const denom = Math.max(0.25, 1 - baseline);
  const useGraph = scaledWeightsScratch[8] > 1e-9;

  const graphCache = useGraph ? new Map<string, number>() : null;
  const getGraph = (author: string): number => {
    if (!graphCache) return 0;
    let val = graphCache.get(author);
    if (val === undefined) {
      try { val = graphScoreOf(relationFor?.(author)); } catch { val = 0; }
      graphCache.set(author, val);
    }
    return val;
  };

  for (let i = 0; i < listings.length; i++) {
    const listing = listings[i];
    if (listing.author === viewer) continue;
    if (orderedSet?.has(listing.id)) continue;

    const aff = sellers[listing.author];
    const self = selfContrib?.[listing.id];
    const sP = aff ? Math.max(0, aff.p - (self?.p ?? 0)) : 0;
    const sS = aff ? Math.max(0, aff.s - (self?.s ?? 0)) : 0;
    const sV = aff ? Math.max(0, aff.v - (self?.v ?? 0)) : 0;
    const sW = aff ? Math.max(0, aff.w - (self?.w ?? 0)) : 0;
    const engRate = aff ? sW / (Math.max(0, aff.n - (self ? 1 : 0)) + 4) : 0;

    const extracted = extractListingFeatures(listing);
    const tStep = self?.topicStep ?? 0;
    const kStep = self?.kwStep ?? 0;
    const lStep = self?.locStep ?? 0;

    const topicScore = topKMean(extracted.topics, t => Math.max(0, (topics[t] ?? 0) - tStep), 2);
    const kwScore = topKMean(extracted.keywords, k => Math.max(0, (keywords[k] ?? 0) - kStep), 3);
    const searchScore = topKMean(extracted.searchMatchTerms, t => searchTerms[t] ?? 0, 2);
    const locTokenScore = topKMean(extracted.locationTokens, t => Math.max(0, (locations[t] ?? 0) - lStep), 2);

    let geoScore = 0;
    if (coords.length && validCoord(listing.coordinates)) {
      const lon = listing.coordinates[0];
      const lat = listing.coordinates[1];
      let sum = 0;
      for (let c = 0; c < coords.length; c++) {
        const anchor = coords[c];
        if (Math.abs(lat - anchor.lat) > 0.6) continue;
        const km = haversineKm(lon, lat, anchor.lon, anchor.lat);
        if (km < 60) sum += anchor.w * (1 - km / 60);
      }
      geoScore = Math.min(3.0, sum);
    }

    // If a listing has zero personal match signals at all (only generic WoT graph),
    // avoid double-counting graphWeight in the prior stage.
    const hasPersonalEvidence = sW > 0 || topicScore > 0 || kwScore > 0 || searchScore > 0 || locTokenScore > 0 || geoScore > 0;
    if (!hasPersonalEvidence && model.stage === 'prior') continue;

    const graph = useGraph ? getGraph(listing.author) : 0;
    scoreScratch[0] = sP ? Math.log1p(sP) : 0;
    scoreScratch[1] = sS ? Math.log1p(sS) : 0;
    scoreScratch[2] = sV ? Math.log1p(sV) : 0;
    scoreScratch[3] = engRate ? Math.log1p(engRate) : 0;
    scoreScratch[4] = topicScore ? Math.log1p(topicScore) : 0;
    scoreScratch[5] = kwScore ? Math.log1p(kwScore) : 0;
    scoreScratch[6] = searchScore ? Math.log1p(searchScore) : 0;
    scoreScratch[7] = (locTokenScore + geoScore) ? Math.log1p((locTokenScore + geoScore) * 0.75) : 0;
    scoreScratch[8] = graph ? Math.log1p(graph) : 0;

    let delta = 0;
    for (let j = 0; j < HOME_LINEAR_FEATURE_COUNT; j++) {
      const f = scoreScratch[j];
      if (f > 0) delta += scaledWeightsScratch[j] * f;
    }
    let lift = clamp01(delta / denom);
    if (self) lift *= REVISIT_DISCOUNT;
    if (lift > 0.005) out.set(listing.id, lift);
  }
  return out;
}

/** O(1) incremental online update when the user explicitly interacts with a listing. */
export function applyLiveMarketSignal(
  model: HomeLinearModelState,
  signal: LocalMarketSignal,
  change: 'added' | 'upgraded' = 'added',
  previousWeight = 0,
): HomeLinearModelState {
  if (!signal.listingId || !signal.author || signal.author === model.viewer) return model;
  const fullWeight = signalWeight(signal.kind, signal.dwellMs);
  const deltaW = change === 'upgraded' ? Math.max(0, fullWeight - previousWeight) : fullWeight;
  if (deltaW <= 0) return model;

  const existing = model.sellers[signal.author] ?? { p: 0, s: 0, v: 0, w: 0, n: 0 };
  const nextSeller: SellerAffinity = {
    p: round3(existing.p + (isCommercialKind(signal.kind) ? deltaW : 0)),
    s: round3(existing.s + (signal.kind === 'save' ? deltaW : 0)),
    v: round3(existing.v + (signal.kind === 'open' ? deltaW : 0)),
    w: round3(existing.w + deltaW),
    n: existing.n,
  };
  const nextSellers = { ...model.sellers, [signal.author]: nextSeller };

  const nextTopics = { ...model.topics };
  const topicDelta = Math.min(3.0, deltaW);
  for (const tag of signal.topics ?? []) {
    if (tag) nextTopics[tag] = round3((nextTopics[tag] ?? 0) + topicDelta);
  }

  const nextKeywords = { ...model.keywords };
  const kwDelta = Math.min(2.5, deltaW) * 0.75;
  for (const kw of signal.keywords ?? []) {
    if (kw) nextKeywords[kw] = round3((nextKeywords[kw] ?? 0) + kwDelta);
  }

  const nextLocations = { ...model.locations };
  const locDelta = Math.min(2.0, deltaW) * 0.6;
  for (const loc of signal.locationTokens ?? []) {
    if (loc) nextLocations[loc] = round3((nextLocations[loc] ?? 0) + locDelta);
  }

  const nextCoords = signal.coord
    ? [...model.coords, { lon: round2(signal.coord[0]), lat: round2(signal.coord[1]), w: round3(Math.min(2.0, deltaW) * 0.5) }]
        .slice(-MAX_STORED_COORDS)
    : model.coords;

  const prevSelf = model.selfContrib[signal.listingId];
  const nextSelf: Record<string, SelfContribution> = {
    ...model.selfContrib,
    [signal.listingId]: {
      kind: signal.kind,
      author: signal.author,
      p: round3((prevSelf?.p ?? 0) + (isCommercialKind(signal.kind) ? deltaW : 0)),
      s: round3((prevSelf?.s ?? 0) + (signal.kind === 'save' ? deltaW : 0)),
      v: round3((prevSelf?.v ?? 0) + (signal.kind === 'open' ? deltaW : 0)),
      w: round3((prevSelf?.w ?? 0) + deltaW),
      topicStep: round3((prevSelf?.topicStep ?? 0) + topicDelta),
      kwStep: round3((prevSelf?.kwStep ?? 0) + kwDelta),
      locStep: round3((prevSelf?.locStep ?? 0) + locDelta),
      topics: signal.topics ?? prevSelf?.topics ?? [],
      keywords: signal.keywords ?? prevSelf?.keywords ?? [],
      locationTokens: signal.locationTokens ?? prevSelf?.locationTokens ?? [],
    },
  };

  const nextOrderedIds = signal.kind === 'order' && !model.orderedIds.includes(signal.listingId)
    ? [signal.listingId, ...model.orderedIds].slice(0, MAX_LOCAL_SIGNALS)
    : model.orderedIds;

  const engaged = model.stats.engaged + (change === 'added' ? 1 : 0);
  const totalWeightEstimate = Object.values(nextSellers).reduce((sum, entry) => sum + entry.w, 0);
  const readyForPrior = engaged >= MIN_SIGNALS_FOR_PRIOR || totalWeightEstimate >= MIN_WEIGHT_FOR_PRIOR;
  const stage: HomeLinearStage = model.stage === 'personalized'
    ? 'personalized'
    : readyForPrior ? 'prior' : 'insufficient-data';

  return {
    ...model,
    stage,
    updatedAt: signal.at,
    sellers: Object.keys(nextSellers).length > MAX_STORED_SELLERS
      ? topNObject(Object.entries(nextSellers), v => v.w, MAX_STORED_SELLERS, v => v)
      : nextSellers,
    topics: Object.keys(nextTopics).length > MAX_STORED_TOPICS
      ? topNObject(Object.entries(nextTopics), v => v, MAX_STORED_TOPICS, v => v)
      : nextTopics,
    keywords: Object.keys(nextKeywords).length > MAX_STORED_KEYWORDS
      ? topNObject(Object.entries(nextKeywords), v => v, MAX_STORED_KEYWORDS, v => v)
      : nextKeywords,
    locations: Object.keys(nextLocations).length > MAX_STORED_LOCATIONS
      ? topNObject(Object.entries(nextLocations), v => v, MAX_STORED_LOCATIONS, v => v)
      : nextLocations,
    coords: nextCoords,
    orderedIds: nextOrderedIds,
    selfContrib: nextSelf,
    stats: {
      ...model.stats,
      engaged,
      purchases: model.stats.purchases + (isCommercialKind(signal.kind) && (!prevSelf || !isCommercialKind(prevSelf.kind)) ? 1 : 0),
      saves: model.stats.saves + (signal.kind === 'save' && change === 'added' ? 1 : 0),
      views: model.stats.views + (signal.kind === 'open' && change === 'added' ? 1 : 0),
      sellers: Math.min(MAX_STORED_SELLERS, Object.keys(nextSellers).length),
      categories: Math.min(MAX_STORED_TOPICS, Object.keys(nextTopics).length),
      keywords: Math.min(MAX_STORED_KEYWORDS, Object.keys(nextKeywords).length),
    },
  };
}

function finiteArray(value: unknown, len: number): value is number[] {
  return Array.isArray(value) && value.length === len && value.every(n => typeof n === 'number' && Number.isFinite(n));
}

// --- Lazy-loaded runtime persistence & state coordinator --------------------

export const HOME_LINEAR_STORAGE_PREFIX = 'market-home-linear-';
const MAX_VIEWERS = 3;
const PERSIST_DELAY_MS = 1_500;
const RETRAIN_MIN_INTERVAL_MS = 20_000;

const KIND_TO_CODE: Record<MarketSignalKind, number> = {
  open: 0,
  save: 1,
  enquiry: 2,
  basket: 3,
  order: 4,
};
const CODE_TO_KIND: readonly MarketSignalKind[] = ['open', 'save', 'enquiry', 'basket', 'order'];

// Compact fitted weights persisted alongside raw signals (affinities are rebuilt fresh-decayed on hydrate).
type StoredFittedParams = {
  v: number;
  stage: HomeLinearStage;
  u: number;
  b: number;
  w: number[];
  m: number[];
  sd: number[];
  p: number;
  n: number;
  ms: number;
};
// [listingId, author("" if embedded in listingId), kindCode, at, dwellSec, wasOpened(0|1), topicsCsv, kwCsv, locCsv, coordCsv]
type StoredSignalTuple = [string, string, number, number, number, number, string, string, string, string];
type StoredSearchTuple = [string, number];
type StoredHiddenTuple = [string, string, number];
type StoredViewerBucket = {
  s: StoredSignalTuple[];
  q?: StoredSearchTuple[];
  h?: StoredHiddenTuple[];
  r?: number;
  f?: StoredFittedParams;
};

export interface HomeLinearRuntime {
  record(viewer: string, listing: PersonalRankableListing, kind: MarketSignalKind, dwellMs?: number): boolean;
  unsave(viewer: string, listingId: string): boolean;
  recordHide(viewer: string, listing: PersonalRankableListing): boolean;
  recordSearch(viewer: string, query: string): boolean;
  ingestOrders(viewer: string, orders: readonly {
    id: string;
    buyer: string;
    seller: string;
    createdAt: number;
    items: readonly { id: string; title: string }[];
  }[], listings: readonly PersonalRankableListing[]): boolean;
  sync(input: {
    viewer: string;
    listings: readonly PersonalRankableListing[];
    relationFor?: (pubkey: string) => RankingRelation | null;
    force?: boolean;
    onUpdate: () => void;
  }): void;
  cancel(): void;
  score(
    viewer: string,
    listings: readonly PersonalRankableListing[],
    relationFor?: (pubkey: string) => RankingRelation | null,
  ): ReadonlyMap<string, number>;
  summary(viewer: string): MarketPersonalSummary;
  reset(viewer: string): void;
  flush(): void;
}

const EMPTY_SCORES: ReadonlyMap<string, number> = new Map();

function embeddedAuthor(listingId: string): string {
  const body = listingId.startsWith('38383:') ? listingId.slice(6) : listingId;
  const sep = body.indexOf(':');
  return sep > 0 ? body.slice(0, sep) : '';
}

function encodeSignalTuple(s: LocalMarketSignal): StoredSignalTuple {
  const compactAuthor = embeddedAuthor(s.listingId) === s.author ? '' : s.author;
  return [
    s.listingId,
    compactAuthor,
    KIND_TO_CODE[s.kind],
    Math.floor(s.at),
    s.dwellMs ? Math.round(s.dwellMs / 1_000) : 0,
    s.wasOpened ? 1 : 0,
    (s.topics ?? []).slice(0, 3).join(','),
    (s.keywords ?? []).slice(0, 5).join(','),
    (s.locationTokens ?? []).slice(0, 2).join(','),
    s.coord ? `${round2(s.coord[0])},${round2(s.coord[1])}` : '',
  ];
}

function decodeSignalTuple(raw: unknown): LocalMarketSignal | null {
  if (!Array.isArray(raw) || raw.length < 4) return null;
  const [listingId, rawAuthor, code, at, dwellSec = 0, openedFlag = 0, topicCsv = '', kwCsv = '', locCsv = '', coordCsv = ''] = raw;
  if (typeof listingId !== 'string' || !listingId || listingId.length > 256) return null;
  const author = typeof rawAuthor === 'string' && rawAuthor ? rawAuthor : embeddedAuthor(listingId);
  if (!author || author.length > 128) return null;
  const kind = typeof code === 'number' ? CODE_TO_KIND[code] : undefined;
  if (!kind || typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null;
  const dwellMs = typeof dwellSec === 'number' && dwellSec * 1_000 >= MIN_DWELL_MS
    ? Math.min(MAX_DWELL_MS, Math.round(dwellSec * 1_000))
    : undefined;
  const topics = typeof topicCsv === 'string' && topicCsv ? topicCsv.split(',').filter(Boolean).slice(0, 3) : undefined;
  const keywords = typeof kwCsv === 'string' && kwCsv ? kwCsv.split(',').filter(Boolean).slice(0, 5) : undefined;
  const locationTokens = typeof locCsv === 'string' && locCsv ? locCsv.split(',').filter(Boolean).slice(0, 2) : undefined;
  let coord: readonly [number, number] | undefined;
  if (typeof coordCsv === 'string' && coordCsv.includes(',')) {
    const [lonStr, latStr] = coordCsv.split(',');
    const lon = Number(lonStr);
    const lat = Number(latStr);
    if (Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lon) <= 180 && Math.abs(lat) <= 90) {
      coord = [lon, lat];
    }
  }
  return {
    listingId,
    author,
    kind,
    at: Math.floor(at),
    ...(dwellMs ? { dwellMs } : {}),
    ...(openedFlag === 1 || kind === 'open' ? { wasOpened: true } : {}),
    ...(topics ? { topics } : {}),
    ...(keywords ? { keywords } : {}),
    ...(locationTokens ? { locationTokens } : {}),
    ...(coord ? { coord } : {}),
  };
}

function encodeSearchTuple(s: LocalSearchSignal): StoredSearchTuple {
  return [s.terms.slice(0, 5).join(','), Math.floor(s.at)];
}

function decodeSearchTuple(raw: unknown): LocalSearchSignal | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const [csv, at] = raw;
  if (typeof csv !== 'string' || !csv || typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null;
  const terms = csv.split(',').filter(Boolean).slice(0, 5);
  return terms.length ? { terms, at: Math.floor(at) } : null;
}

function encodeHiddenTuple(h: LocalHiddenSignal): StoredHiddenTuple {
  const compactAuthor = embeddedAuthor(h.listingId) === h.author ? '' : h.author;
  return [h.listingId, compactAuthor, Math.floor(h.at)];
}

function decodeHiddenTuple(raw: unknown): LocalHiddenSignal | null {
  if (!Array.isArray(raw) || raw.length < 3) return null;
  const [listingId, rawAuthor, at] = raw;
  if (typeof listingId !== 'string' || !listingId || listingId.length > 256) return null;
  const author = typeof rawAuthor === 'string' && rawAuthor ? rawAuthor : embeddedAuthor(listingId);
  if (!author || author.length > 128) return null;
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null;
  return { listingId, author, at: Math.floor(at) };
}

function sanitizeFittedParams(raw: unknown): StoredFittedParams | null {
  if (!raw || typeof raw !== 'object') return null;
  const f = raw as Partial<StoredFittedParams>;
  if (
    f.v !== HOME_LINEAR_VERSION
    || (f.stage !== 'prior' && f.stage !== 'personalized')
    || typeof f.u !== 'number' || !Number.isFinite(f.u)
    || typeof f.b !== 'number' || !Number.isFinite(f.b)
    || !finiteArray(f.w, HOME_LINEAR_FEATURE_COUNT)
    || !finiteArray(f.m, HOME_LINEAR_FEATURE_COUNT)
    || !finiteArray(f.sd, HOME_LINEAR_FEATURE_COUNT)
  ) return null;
  return {
    v: HOME_LINEAR_VERSION,
    stage: f.stage,
    u: f.u,
    b: f.b,
    w: [...f.w],
    m: [...f.m],
    sd: f.sd.map(s => (s > 1e-6 ? s : 1)),
    p: typeof f.p === 'number' && Number.isFinite(f.p) && f.p >= 0 ? Math.trunc(f.p) : 0,
    n: typeof f.n === 'number' && Number.isFinite(f.n) && f.n >= 0 ? Math.trunc(f.n) : 0,
    ms: typeof f.ms === 'number' && Number.isFinite(f.ms) && f.ms >= 0 ? f.ms : 0,
  };
}

export function createHomeLinearRuntime(
  storageKey = HOME_LINEAR_STORAGE_PREFIX + 'live',
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined = globalThis.localStorage,
): HomeLinearRuntime {
  type Bucket = {
    signals: LocalMarketSignal[];
    searches: LocalSearchSignal[];
    hidden: LocalHiddenSignal[];
    resetAt: number;
    model: HomeLinearModelState | null;
    lastTrainedAt: number;
    changesSinceTrain: number;
  };
  const buckets = new Map<string, Bucket>();
  let hydrated = false;
  let dirty = false;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let idleHandle: number | undefined;
  let idleFallback: ReturnType<typeof setTimeout> | undefined;
  let lastScore: {
    model: HomeLinearModelState;
    listings: readonly PersonalRankableListing[];
    result: ReadonlyMap<string, number>;
  } | undefined;

  function hydrate() {
    if (hydrated) return;
    hydrated = true;
    try {
      const raw = storage?.getItem(storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, StoredViewerBucket> | null;
      if (!parsed || typeof parsed !== 'object') return;
      for (const [key, entry] of Object.entries(parsed).slice(-MAX_VIEWERS)) {
        if ((key !== 'guest' && !HEX_64_RE.test(key)) || !entry || typeof entry !== 'object') continue;
        const signals: LocalMarketSignal[] = [];
        if (Array.isArray(entry.s)) {
          for (const item of entry.s.slice(0, MAX_LOCAL_SIGNALS)) {
            const decoded = decodeSignalTuple(item);
            if (decoded && decoded.author !== key) signals.push(decoded);
          }
        }
        const searches: LocalSearchSignal[] = [];
        if (Array.isArray(entry.q)) {
          for (const item of entry.q.slice(0, MAX_SEARCH_SIGNALS)) {
            const decoded = decodeSearchTuple(item);
            if (decoded) searches.push(decoded);
          }
        }
        const hidden: LocalHiddenSignal[] = [];
        if (Array.isArray(entry.h)) {
          for (const item of entry.h.slice(0, MAX_HIDDEN_SIGNALS)) {
            const decoded = decodeHiddenTuple(item);
            if (decoded) hidden.push(decoded);
          }
        }
        const resetAt = typeof entry.r === 'number' && Number.isFinite(entry.r) && entry.r >= 0 ? Math.floor(entry.r) : 0;
        const fitted = sanitizeFittedParams(entry.f);
        let model: HomeLinearModelState | null = null;
        if (signals.length) {
          // Rebuild affinities decayed freshly to `now` (< 0.2 ms for <= 64 signals), then
          // restore any previously fitted personalized weights until next idle retrain.
          model = trainHomeLinearModel({
            viewer: key,
            localSignals: signals,
            searches,
            hiddenSignals: hidden,
            listings: [],
          });
          if (fitted && fitted.stage === 'personalized' && model.stage !== 'insufficient-data') {
            model = {
              ...model,
              stage: 'personalized',
              updatedAt: fitted.u,
              intercept: fitted.b,
              weights: fitted.w,
              means: fitted.m,
              stds: fitted.sd,
              stats: { ...model.stats, positives: fitted.p, negatives: fitted.n, trainMs: fitted.ms },
            };
          }
        }
        buckets.set(key, {
          signals,
          searches,
          hidden,
          resetAt,
          model,
          lastTrainedAt: fitted ? fitted.u * 1_000 : 0,
          changesSinceTrain: 0,
        });
      }
    } catch { /* Ignore corrupt storage. */ }
  }

  function flush() {
    clearTimeout(persistTimer);
    persistTimer = undefined;
    if (!dirty) return;
    dirty = false;
    try {
      const entries = [...buckets.entries()]
        .filter(([, b]) => b.signals.length > 0 || b.searches.length > 0 || b.hidden.length > 0 || b.resetAt > 0 || b.model)
        .slice(-MAX_VIEWERS);
      if (!entries.length) {
        storage?.removeItem(storageKey);
        return;
      }
      const payload: Record<string, StoredViewerBucket> = {};
      for (const [key, b] of entries) {
        const fitted: StoredFittedParams | undefined = b.model && b.model.stage === 'personalized'
          ? {
              v: HOME_LINEAR_VERSION,
              stage: 'personalized',
              u: b.model.updatedAt,
              b: b.model.intercept,
              w: b.model.weights,
              m: b.model.means,
              sd: b.model.stds,
              p: b.model.stats.positives,
              n: b.model.stats.negatives,
              ms: b.model.stats.trainMs,
            }
          : undefined;
        payload[key] = {
          s: b.signals.slice(0, MAX_LOCAL_SIGNALS).map(encodeSignalTuple),
          ...(b.searches.length ? { q: b.searches.slice(0, MAX_SEARCH_SIGNALS).map(encodeSearchTuple) } : {}),
          ...(b.hidden.length ? { h: b.hidden.slice(0, MAX_HIDDEN_SIGNALS).map(encodeHiddenTuple) } : {}),
          ...(b.resetAt > 0 ? { r: b.resetAt } : {}),
          ...(fitted ? { f: fitted } : {}),
        };
      }
      storage?.setItem(storageKey, JSON.stringify(payload));
    } catch { /* Storage unavailable; keep in-memory state. */ }
  }

  function schedulePersist() {
    dirty = true;
    if (persistTimer === undefined) persistTimer = setTimeout(flush, PERSIST_DELAY_MS);
  }

  function getBucket(viewer: string): Bucket {
    hydrate();
    let bucket = buckets.get(viewer);
    if (!bucket) {
      if (buckets.size >= MAX_VIEWERS) {
        const oldest = buckets.keys().next().value;
        if (oldest && oldest !== viewer) buckets.delete(oldest);
      }
      bucket = { signals: [], searches: [], hidden: [], resetAt: 0, model: null, lastTrainedAt: 0, changesSinceTrain: 0 };
      buckets.set(viewer, bucket);
    }
    return bucket;
  }

  function cancel() {
    if (idleHandle !== undefined && typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(idleHandle);
      idleHandle = undefined;
    }
    if (idleFallback !== undefined) {
      clearTimeout(idleFallback);
      idleFallback = undefined;
    }
  }

  if (typeof window !== 'undefined') window.addEventListener('pagehide', flush);

  return {
    record(viewer, listing, kind, dwellMs) {
      if (!listing?.id || !listing.author || listing.author === viewer) return false;
      const now = Math.floor(Date.now() / 1_000);
      const clampedDwell = kind === 'open' && dwellMs && Number.isFinite(dwellMs) && dwellMs >= MIN_DWELL_MS
        ? Math.min(MAX_DWELL_MS, Math.round(dwellMs))
        : undefined;
      const bucket = getBucket(viewer);
      // Un-hide if user explicitly interacts with it again.
      const hiddenIdx = bucket.hidden.findIndex(h => h.listingId === listing.id);
      if (hiddenIdx >= 0) bucket.hidden.splice(hiddenIdx, 1);

      const extracted = extractListingFeatures(listing);
      const coord = validCoord(listing.coordinates) ? [round2(listing.coordinates[0]), round2(listing.coordinates[1])] as const : undefined;
      const idx = bucket.signals.findIndex(s => s.listingId === listing.id);
      let change: 'added' | 'upgraded' = 'added';
      let prevWeight = 0;

      if (idx >= 0) {
        const prev = bucket.signals[idx];
        prevWeight = signalWeight(prev.kind, prev.dwellMs);
        const nextKind = KIND_PRIORITY[kind] > KIND_PRIORITY[prev.kind] ? kind : prev.kind;
        const nextDwell = clampedDwell && (!prev.dwellMs || clampedDwell > prev.dwellMs + 2_000)
          ? clampedDwell : prev.dwellMs;
        if (signalWeight(nextKind, nextDwell) <= prevWeight + 0.02) return false;
        change = 'upgraded';
        bucket.signals.splice(idx, 1);
        bucket.signals.unshift({
          listingId: listing.id,
          author: listing.author,
          kind: nextKind,
          at: now,
          ...(nextDwell ? { dwellMs: nextDwell } : {}),
          ...(prev.wasOpened || kind === 'open' ? { wasOpened: true } : {}),
          topics: extracted.topics.length ? extracted.topics : prev.topics,
          keywords: extracted.keywords.length ? extracted.keywords : prev.keywords,
          locationTokens: extracted.locationTokens.length ? extracted.locationTokens : prev.locationTokens,
          ...(coord ?? prev.coord ? { coord: coord ?? prev.coord } : {}),
        });
      } else {
        bucket.signals.unshift({
          listingId: listing.id,
          author: listing.author,
          kind,
          at: now,
          ...(clampedDwell ? { dwellMs: clampedDwell } : {}),
          ...(kind === 'open' ? { wasOpened: true } : {}),
          ...(extracted.topics.length ? { topics: extracted.topics } : {}),
          ...(extracted.keywords.length ? { keywords: extracted.keywords } : {}),
          ...(extracted.locationTokens.length ? { locationTokens: extracted.locationTokens } : {}),
          ...(coord ? { coord } : {}),
        });
        if (bucket.signals.length > MAX_LOCAL_SIGNALS) bucket.signals.length = MAX_LOCAL_SIGNALS;
      }

      const base = bucket.model ?? createEmptyHomeLinearModel(viewer, now);
      bucket.model = applyLiveMarketSignal(base, bucket.signals[0], change, prevWeight);
      bucket.changesSinceTrain++;
      lastScore = undefined;
      schedulePersist();
      return true;
    },

    unsave(viewer, listingId) {
      if (!listingId) return false;
      hydrate();
      const bucket = buckets.get(viewer);
      if (!bucket) return false;
      const idx = bucket.signals.findIndex(s => s.listingId === listingId);
      if (idx < 0 || bucket.signals[idx].kind !== 'save') return false;
      const prev = bucket.signals[idx];
      if (prev.wasOpened) {
        bucket.signals[idx] = { ...prev, kind: 'open' };
      } else {
        bucket.signals.splice(idx, 1);
      }
      // Rebuild fast prior state immediately so unsaving stops boosting right away.
      bucket.model = bucket.signals.length
        ? trainHomeLinearModel({ viewer, localSignals: bucket.signals, searches: bucket.searches, hiddenSignals: bucket.hidden, listings: [] })
        : null;
      bucket.changesSinceTrain++;
      lastScore = undefined;
      schedulePersist();
      return true;
    },

    recordHide(viewer, listing) {
      if (!listing?.id || !listing.author || listing.author === viewer) return false;
      const bucket = getBucket(viewer);
      const now = Math.floor(Date.now() / 1_000);
      const sigIdx = bucket.signals.findIndex(s => s.listingId === listing.id);
      if (sigIdx >= 0) bucket.signals.splice(sigIdx, 1);
      const extracted = extractListingFeatures(listing);
      const existingIdx = bucket.hidden.findIndex(h => h.listingId === listing.id);
      if (existingIdx >= 0) bucket.hidden.splice(existingIdx, 1);
      bucket.hidden.unshift({
        listingId: listing.id,
        author: listing.author,
        at: now,
        ...(extracted.topics.length ? { topics: extracted.topics } : {}),
        ...(extracted.keywords.length ? { keywords: extracted.keywords } : {}),
        ...(extracted.locationTokens.length ? { locationTokens: extracted.locationTokens } : {}),
      });
      if (bucket.hidden.length > MAX_HIDDEN_SIGNALS) bucket.hidden.length = MAX_HIDDEN_SIGNALS;
      if (sigIdx >= 0) {
        bucket.model = bucket.signals.length
          ? trainHomeLinearModel({ viewer, localSignals: bucket.signals, searches: bucket.searches, hiddenSignals: bucket.hidden, listings: [] })
          : null;
      }
      bucket.changesSinceTrain++;
      lastScore = undefined;
      schedulePersist();
      return true;
    },

    recordSearch(viewer, query) {
      const terms = extractSearchQueryTerms(query);
      if (!terms.length) return false;
      const now = Math.floor(Date.now() / 1_000);
      const bucket = getBucket(viewer);
      const key = terms.join(',');
      const existing = bucket.searches.findIndex(s => s.terms.join(',') === key);
      if (existing >= 0) {
        if (now - bucket.searches[existing].at < 3_600) return false;
        bucket.searches.splice(existing, 1);
      }
      bucket.searches.unshift({ terms, at: now });
      if (bucket.searches.length > MAX_SEARCH_SIGNALS) bucket.searches.length = MAX_SEARCH_SIGNALS;
      if (bucket.model) {
        const nextSearchTerms = { ...bucket.model.searchTerms };
        for (const t of terms) nextSearchTerms[t] = round3(Math.min(3.0, (nextSearchTerms[t] ?? 0) + 1.1));
        bucket.model = {
          ...bucket.model,
          updatedAt: now,
          searchTerms: Object.keys(nextSearchTerms).length > MAX_STORED_SEARCH_TERMS
            ? topNObject(Object.entries(nextSearchTerms), v => v, MAX_STORED_SEARCH_TERMS, v => v)
            : nextSearchTerms,
          stats: { ...bucket.model.stats, searches: bucket.searches.length },
        };
      }
      bucket.changesSinceTrain++;
      lastScore = undefined;
      schedulePersist();
      return true;
    },

    ingestOrders(viewer, orders, listings) {
      if (!viewer || viewer === 'guest' || !orders.length) return false;
      const bucket = getBucket(viewer);
      const listingById = new Map(listings.map(l => [l.id, l]));
      let changed = false;
      for (const order of orders) {
        if (order.buyer !== viewer || !order.seller || order.seller === viewer) continue;
        const at = order.createdAt > 1e12 ? Math.floor(order.createdAt / 1_000) : Math.floor(order.createdAt || 0);
        if (at <= 0 || at <= bucket.resetAt) continue;
        for (const item of order.items ?? []) {
          if (!item?.id) continue;
          const idx = bucket.signals.findIndex(s => s.listingId === item.id);
          if (idx >= 0 && bucket.signals[idx].kind === 'order') continue;
          const full = listingById.get(item.id);
          const extracted = extractListingFeatures(full ?? { id: item.id, author: order.seller, title: item.title });
          const coord = full && validCoord(full.coordinates)
            ? [round2(full.coordinates[0]), round2(full.coordinates[1])] as const
            : undefined;
          const prevOpened = idx >= 0 ? bucket.signals[idx].wasOpened : false;
          if (idx >= 0) bucket.signals.splice(idx, 1);
          bucket.signals.unshift({
            listingId: item.id,
            author: order.seller,
            kind: 'order',
            at,
            ...(prevOpened ? { wasOpened: true } : {}),
            ...(extracted.topics.length ? { topics: extracted.topics } : {}),
            ...(extracted.keywords.length ? { keywords: extracted.keywords } : {}),
            ...(extracted.locationTokens.length ? { locationTokens: extracted.locationTokens } : {}),
            ...(coord ? { coord } : {}),
          });
          changed = true;
        }
      }
      if (!changed) return false;
      if (bucket.signals.length > MAX_LOCAL_SIGNALS) bucket.signals.length = MAX_LOCAL_SIGNALS;
      bucket.model = trainHomeLinearModel({
        viewer,
        localSignals: bucket.signals,
        searches: bucket.searches,
        hiddenSignals: bucket.hidden,
        listings,
      });
      bucket.changesSinceTrain++;
      lastScore = undefined;
      schedulePersist();
      return true;
    },

    sync({ viewer, listings, relationFor, force, onUpdate }) {
      hydrate();
      const bucket = buckets.get(viewer);
      if (!bucket || (!bucket.signals.length && !bucket.model)) return;
      const nowMs = Date.now();
      const stale = nowMs - bucket.lastTrainedAt >= RETRAIN_MIN_INTERVAL_MS;
      const enoughNew = bucket.changesSinceTrain >= 2;
      const canUpgrade = bucket.model?.stage !== 'personalized'
        && listings.length >= MIN_TRAIN_POSITIVES + MIN_TRAIN_NEGATIVES
        && bucket.signals.length >= MIN_TRAIN_POSITIVES;
      if (!force && bucket.model && !(stale && (enoughNew || canUpgrade))) return;

      cancel();
      const run = () => {
        idleHandle = undefined;
        idleFallback = undefined;
        if (typeof document !== 'undefined' && document.hidden) return;
        const b = getBucket(viewer);
        if (!b.signals.length) return;
        b.model = trainHomeLinearModel({
          viewer,
          localSignals: b.signals,
          searches: b.searches,
          hiddenSignals: b.hidden,
          listings,
          relationFor,
        });
        b.lastTrainedAt = Date.now();
        b.changesSinceTrain = 0;
        lastScore = undefined;
        schedulePersist();
        onUpdate();
      };
      if (typeof requestIdleCallback === 'function') idleHandle = requestIdleCallback(run, { timeout: 600 });
      else idleFallback = setTimeout(run, 100);
    },

    cancel,

    score(viewer, listings, relationFor) {
      hydrate();
      const model = buckets.get(viewer)?.model;
      if (!model || !isHomeLinearActive(model) || !listings.length) return EMPTY_SCORES;
      if (lastScore && lastScore.model === model && lastScore.listings === listings) {
        return lastScore.result;
      }
      const result = scoreHomeLinearListings(model, listings, relationFor);
      lastScore = { model, listings, result };
      return result;
    },

    summary(viewer) {
      hydrate();
      const bucket = buckets.get(viewer);
      if (!bucket) {
        return { stage: 'insufficient-data', engaged: 0, purchases: 0, categories: 0, trainMs: 0, hasData: false };
      }
      const m = bucket.model;
      const engaged = Math.max(m?.stats.engaged ?? 0, bucket.signals.length);
      return {
        stage: m?.stage ?? 'insufficient-data',
        engaged,
        purchases: m?.stats.purchases ?? bucket.signals.filter(s => isCommercialKind(s.kind)).length,
        categories: m?.stats.categories ?? 0,
        trainMs: m?.stats.trainMs ?? 0,
        hasData: bucket.signals.length > 0 || bucket.searches.length > 0 || bucket.hidden.length > 0 || Boolean(m && m.stats.engaged > 0),
      };
    },

    reset(viewer) {
      hydrate();
      if (viewer === 'guest') {
        buckets.delete(viewer);
      } else {
        const now = Math.floor(Date.now() / 1_000);
        buckets.set(viewer, {
          signals: [],
          searches: [],
          hidden: [],
          resetAt: now,
          model: null,
          lastTrainedAt: 0,
          changesSinceTrain: 0,
        });
      }
      lastScore = undefined;
      dirty = true;
      flush();
    },

    flush,
  };
}
