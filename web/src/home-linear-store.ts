/**
 * Ultra-thin lazy coordinator for Iris Market's local Home linear model.
 *
 * Keeps cold-startup JS overhead minimal by loading `./home-linear.ts` only when
 * stored activity exists or the user performs an explicit listing action
 * (detail open, save, basket, enquiry, order, hide, or submitted search).
 *
 * Never observes or times passive Home-feed scrolling or idling.
 */
import type {
  HomeLinearRuntime,
  MarketPersonalSummary,
  MarketSignalKind,
  PersonalRankableListing,
} from './home-linear.ts';
import type { RankingRelation } from './ranking.ts';

const STORAGE_PREFIX = 'market-home-linear-';
const ENABLED_KEY = 'market-home-personal-enabled';
const HEX_64_RE = /^[0-9a-f]{64}$/;
const MIN_DWELL_MS = 4_000;
const MAX_DWELL_MS = 45_000;
const ACTIVE_INPUT_WINDOW_MS = 30_000;
const EMPTY_SCORES: ReadonlyMap<string, number> = new Map();

const EMPTY_SUMMARY: MarketPersonalSummary = Object.freeze({
  stage: 'insufficient-data',
  engaged: 0,
  purchases: 0,
  categories: 0,
  trainMs: 0,
  hasData: false,
});

export interface BuyerOrderInput {
  id: string;
  buyer: string;
  seller: string;
  createdAt: number;
  items: readonly { id: string; title: string }[];
}

export interface HomeLinearStoreOptions {
  preview?: boolean;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  onChange?: () => void;
  loadModule?: () => Promise<typeof import('./home-linear.ts')>;
}

function viewerKey(pubkey: string | null | undefined): string {
  return pubkey && HEX_64_RE.test(pubkey) ? pubkey : 'guest';
}

export function formatPersonalHomeStatus(summary: MarketPersonalSummary, enabled: boolean): string {
  if (!enabled) {
    return 'Off. Home uses public social connections, freshness and location.';
  }
  if (!summary.hasData) {
    return 'Learns locally from listings you open, save or order. Never leaves this device.';
  }
  if (summary.stage === 'personalized') {
    const noun = summary.engaged === 1 ? 'listing' : 'listings';
    const cats = summary.categories === 1 ? 'category' : 'categories';
    return `Personalized locally from ${summary.engaged} ${noun} across ${summary.categories} ${cats} (${summary.trainMs.toFixed(1)} ms fit).`;
  }
  if (summary.stage === 'prior') {
    const noun = summary.engaged === 1 ? 'listing' : 'listings';
    return `Using local taste from ${summary.engaged} ${noun}; adapts weights further as you browse or order.`;
  }
  const noun = summary.engaged === 1 ? 'listing' : 'listings';
  return `Recorded ${summary.engaged} local ${noun} so far; activates after 2 opens or 1 save/order.`;
}

export function createHomeLinearStore(options: HomeLinearStoreOptions = {}) {
  const storage = options.storage ?? globalThis.localStorage;
  const storageKey = STORAGE_PREFIX + (options.preview ? 'preview' : 'live');
  const loadModule = options.loadModule ?? (() => import('./home-linear.ts'));
  let runtime: HomeLinearRuntime | undefined;
  let loading: Promise<HomeLinearRuntime> | undefined;
  let resetCounter = 0;

  let enabled = true;
  try {
    const raw = storage?.getItem(ENABLED_KEY);
    if (raw === '0' || raw === 'false') enabled = false;
  } catch { /* ignore storage read errors */ }

  function hasStoredData(): boolean {
    try { return Boolean(storage?.getItem(storageKey)); }
    catch { return false; }
  }

  function notify() {
    options.onChange?.();
  }

  function ensureRuntime(): Promise<HomeLinearRuntime> {
    if (runtime) return Promise.resolve(runtime);
    loading ??= loadModule().then(mod => {
      runtime = mod.createHomeLinearRuntime(storageKey, storage);
      notify();
      return runtime;
    });
    return loading;
  }

type SignalListingInput = {
  id?: string;
  author?: string;
  title?: string;
  description?: string;
  category?: string;
  tags?: readonly string[];
  location?: string;
  coordinates?: readonly [number, number] | null;
  side?: string;
};

  function record(
    viewerPubkey: string | null | undefined,
    listing: SignalListingInput | null | undefined,
    kind: MarketSignalKind,
    dwellMs?: number,
  ) {
    if (!enabled || !listing?.id || !listing.author) return;
    const target = listing as PersonalRankableListing;
    const viewer = viewerKey(viewerPubkey);
    if (target.author === viewer) return;
    const apply = (rt: HomeLinearRuntime) => {
      if (rt.record(viewer, target, kind, dwellMs)) notify();
    };
    if (runtime) apply(runtime);
    else void ensureRuntime().then(apply).catch(() => {});
  }

  /**
   * Track active reading time on an explicitly opened listing detail page with
   * zero timers and zero Home-grid observers. Pauses on tab hide or window blur,
   * caps continuous reading at 30s past the last user input (AFK guard), and
   * upgrades dwell duration on leave if >= 4s.
   */
  function startListingRead(
    viewerPubkey: string | null | undefined,
    listing: SignalListingInput | null | undefined,
  ): () => void {
    if (!enabled || !listing?.id || !listing.author) return () => {};
    const viewer = viewerKey(viewerPubkey);
    if (listing.author === viewer) return () => {};
    record(viewerPubkey, listing, 'open');

    const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    let activeMs = 0;
    let lastInputAt = nowMs();
    let resumedAt = typeof document === 'undefined' || (!document.hidden && document.hasFocus?.() !== false)
      ? lastInputAt
      : 0;
    let stopped = false;

    const pause = () => {
      if (resumedAt > 0) {
        const effectiveEnd = Math.min(nowMs(), lastInputAt + ACTIVE_INPUT_WINDOW_MS);
        const span = Math.max(0, effectiveEnd - resumedAt);
        activeMs = Math.min(MAX_DWELL_MS, activeMs + span);
        resumedAt = 0;
      }
    };
    const resume = () => {
      if (stopped || (typeof document !== 'undefined' && document.hidden)) return;
      const t = nowMs();
      lastInputAt = t;
      if (resumedAt === 0) resumedAt = t;
    };
    const onInput = () => {
      if (stopped) return;
      const t = nowMs();
      if (resumedAt > 0 && t - lastInputAt > ACTIVE_INPUT_WINDOW_MS) {
        // Finalize prior segment up to AFK deadline, then restart from fresh input.
        const span = Math.max(0, lastInputAt + ACTIVE_INPUT_WINDOW_MS - resumedAt);
        activeMs = Math.min(MAX_DWELL_MS, activeMs + span);
        resumedAt = t;
      }
      lastInputAt = t;
      if (resumedAt === 0 && (typeof document === 'undefined' || !document.hidden)) resumedAt = t;
    };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.hidden) pause();
      else resume();
    };

    const inputEvents = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
      for (const name of inputEvents) {
        document.addEventListener(name, onInput, { capture: true, passive: true });
      }
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', pause);
      window.addEventListener('focus', resume);
      window.addEventListener('pagehide', pause);
    }

    return () => {
      if (stopped) return;
      stopped = true;
      pause();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
        for (const name of inputEvents) {
          document.removeEventListener(name, onInput, { capture: true });
        }
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('blur', pause);
        window.removeEventListener('focus', resume);
        window.removeEventListener('pagehide', pause);
      }
      if (activeMs >= MIN_DWELL_MS) record(viewerPubkey, listing, 'open', activeMs);
    };
  }

  return {
    enabled: () => enabled,
    resetCount: () => resetCounter,
    setEnabled(value: boolean) {
      const next = Boolean(value);
      if (next === enabled) return;
      enabled = next;
      try { storage?.setItem(ENABLED_KEY, next ? '1' : '0'); } catch { /* ignore */ }
      if (!next) runtime?.cancel();
      notify();
    },

    startListingRead,
    recordOpen: (viewer: string | null | undefined, listing: SignalListingInput, dwellMs?: number) =>
      record(viewer, listing, 'open', dwellMs),
    recordSave(viewerPubkey: string | null | undefined, listing: SignalListingInput, isSaved: boolean) {
      if (!listing?.id) return;
      if (isSaved) {
        record(viewerPubkey, listing, 'save');
        return;
      }
      const viewer = viewerKey(viewerPubkey);
      if (runtime) {
        if (runtime.unsave(viewer, listing.id)) notify();
      } else if (hasStoredData()) {
        void ensureRuntime().then(rt => {
          if (rt.unsave(viewer, listing.id)) notify();
        }).catch(() => {});
      }
    },
    recordBasket: (viewer: string | null | undefined, listing: SignalListingInput) =>
      record(viewer, listing, 'basket'),
    recordEnquiry: (viewer: string | null | undefined, listing: SignalListingInput) =>
      record(viewer, listing, 'enquiry'),
    recordOrder: (viewer: string | null | undefined, listing: SignalListingInput) =>
      record(viewer, listing, 'order'),
    recordHide(viewerPubkey: string | null | undefined, listing: SignalListingInput) {
      if (!enabled || !listing?.id || !listing.author) return;
      const target = listing as PersonalRankableListing;
      const viewer = viewerKey(viewerPubkey);
      if (target.author === viewer) return;
      const apply = (rt: HomeLinearRuntime) => {
        if (rt.recordHide(viewer, target)) notify();
      };
      if (runtime) apply(runtime);
      else if (hasStoredData()) void ensureRuntime().then(apply).catch(() => {});
    },
    recordSearch(viewerPubkey: string | null | undefined, query: string) {
      if (!enabled || !query?.trim()) return;
      const viewer = viewerKey(viewerPubkey);
      const apply = (rt: HomeLinearRuntime) => {
        if (rt.recordSearch(viewer, query)) notify();
      };
      if (runtime) apply(runtime);
      else void ensureRuntime().then(apply).catch(() => {});
    },
    syncOrders(
      viewerPubkey: string | null | undefined,
      orders: readonly BuyerOrderInput[] | undefined,
      listings: readonly PersonalRankableListing[],
    ) {
      if (!enabled || !orders?.length) return;
      const viewer = viewerKey(viewerPubkey);
      if (viewer === 'guest') return;
      const hasBuyerOrder = orders.some(o => o.buyer === viewer && o.seller !== viewer && (o.items?.length ?? 0) > 0);
      if (!hasBuyerOrder) return;
      const apply = (rt: HomeLinearRuntime) => {
        if (rt.ingestOrders(viewer, orders, listings)) notify();
      };
      if (runtime) apply(runtime);
      else void ensureRuntime().then(apply).catch(() => {});
    },
    sync(input: {
      viewerPubkey: string | null | undefined;
      visible: boolean;
      listings: readonly PersonalRankableListing[];
      relationFor?: (pubkey: string) => RankingRelation | null;
      force?: boolean;
    }) {
      if (!enabled || !input.visible) {
        runtime?.cancel();
        return;
      }
      const viewer = viewerKey(input.viewerPubkey);
      if (!runtime) {
        if (!hasStoredData()) return;
        void ensureRuntime().then(rt => {
          if (typeof document !== 'undefined' && document.hidden) return;
          rt.sync({
            viewer,
            listings: input.listings,
            relationFor: input.relationFor,
            force: input.force,
            onUpdate: notify,
          });
        }).catch(() => {});
        return;
      }
      runtime.sync({
        viewer,
        listings: input.listings,
        relationFor: input.relationFor,
        force: input.force,
        onUpdate: notify,
      });
    },
    scores(
      viewerPubkey: string | null | undefined,
      listings: readonly PersonalRankableListing[],
      relationFor?: (pubkey: string) => RankingRelation | null,
    ): ReadonlyMap<string, number> {
      if (!enabled || !runtime || !listings.length) return EMPTY_SCORES;
      return runtime.score(viewerKey(viewerPubkey), listings, relationFor);
    },
    summary(viewerPubkey: string | null | undefined): MarketPersonalSummary {
      const viewer = viewerKey(viewerPubkey);
      if (runtime) return runtime.summary(viewer);
      if (hasStoredData()) {
        void ensureRuntime().catch(() => {});
      }
      return EMPTY_SUMMARY;
    },
    reset(viewerPubkey: string | null | undefined) {
      const viewer = viewerKey(viewerPubkey);
      if (runtime) {
        runtime.reset(viewer);
      } else {
        try { storage?.removeItem(storageKey); } catch { /* ignore */ }
      }
      resetCounter++;
      notify();
    },
    flush() {
      runtime?.flush();
    },
    isLoaded: () => Boolean(runtime),
  };
}
