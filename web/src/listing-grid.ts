import {spaceSellers} from './seller-spacing.ts';

/** Somebody posted or changed this in the last ten minutes. It comes first for them, so they see that it is there. */
export const justPosted = (item:{author?:string;createdAt?:number}, owner:string|null|undefined, now = Date.now() / 1000) =>
  !!owner && item.author === owner && item.createdAt > now - 600;

/** A bounded window which keeps already-browsed cards in place as live data arrives. */
export class ListingWindow {
  pageSize:number; key:string|null; limit:number; ids:string[]; pinned:boolean; pinnedCount:number;
  constructor(pageSize = 24) { this.pageSize = pageSize; this.reset(); }
  reset() { this.key = null; this.limit = this.pageSize; this.ids = []; this.pinned = false; this.pinnedCount = 0; }
  pin(count = this.ids.length) {
    const next = Math.max(0, Math.min(this.ids.length, count));
    if (next === 0 && !this.pinned) return;
    this.pinned = true;
    this.pinnedCount = Math.max(this.pinnedCount, next);
  }
  more(count = this.ids.length) { this.pin(count); this.limit = Math.max(this.limit, this.ids.length + this.pageSize); }
  /** `leads` names what goes before the cards that keep their places. */
  update<T extends {id:string;author?:string}>(items:T[], key:string, mixSellers=false, leads?:(item:T)=>boolean) {
    if (this.key !== key) { this.reset(); this.key = key; }
    const byId = new Map(items.map(item => [item.id, item]));
    const pinned = this.pinned ? this.ids.slice(0, this.pinnedCount) : [];
    const pinnedSet = pinned.length ? new Set(pinned) : null;
    const shown:T[] = leads ? items.filter(item => !pinnedSet?.has(item.id) && leads(item)) : [];
    for (const item of shown) byId.delete(item.id);
    const lead = shown.length;
    for (const id of pinned) {
      if (byId.has(id)) { shown.push(byId.get(id)); byId.delete(id); }
    }
    this.pinnedCount = this.pinned ? shown.length : shown.length - lead;
    const available = this.limit - shown.length;
    const rest = [...byId.values()];
    const next = shown.concat(mixSellers ? spaceSellers(rest,shown,available) : rest.slice(0,available));
    this.ids = next.map(item => item.id);
    return next;
  }
}

export function setupListingGrid({grid, controls, button, status, makeCard, cardKey, olderState, loadOlder, leads = undefined, onSettled = null, discardCard = (_card: HTMLElement) => {}}) {
  const windowed = new ListingWindow();
  let items = [], viewKey, rendered = new Map(), loading = false, loadGeneration = 0, disposed = false, visible = true, scrolled = false, mixSellers = false, autoPaused = false, observing = false;
  // Keep cards already in or above the viewport in their places; cards below the fold may reorder.
  function viewportCount() {
    if (!visible || !grid.children.length) return 0;
    const viewportHeight = window.innerHeight || globalThis.document?.documentElement?.clientHeight || 0;
    const first = grid.children[0] as HTMLElement | undefined;
    if (!first || typeof first.getBoundingClientRect !== 'function' || viewportHeight <= 0) {
      return grid.children.length;
    }
    const start = Math.min(windowed.pinnedCount, grid.children.length);
    if (start >= grid.children.length) return grid.children.length;
    const probe = (grid.children[start] as HTMLElement).getBoundingClientRect();
    if (probe.width === 0 && probe.height === 0) return 0;
    if (probe.top >= viewportHeight) return start;
    for (let i = start + 1; i < grid.children.length; i++) {
      const rect = (grid.children[i] as HTMLElement).getBoundingClientRect();
      if (rect.top >= viewportHeight) return i;
    }
    return grid.children.length;
  }
  function pinVisible() {
    if (visible && windowed.ids.length && grid.children.length) windowed.pin(viewportCount());
  }
  const pagination = () => olderState?.() || {hasMore:false};
  let ownsEmptyState = false, unresolved = false;
  let pageFeedback = '';
  function paint() {
    if (disposed) return;
    const shown = windowed.update(items, viewKey, mixSellers, leads), next = new Map();
    // Remove missing cards first so their neighbors stay mounted and focused.
    const shownIds = new Set(shown.map(item => item.id));
    for (const [id, entry] of rendered) if (!shownIds.has(id)) {
      entry.node.remove(); discardCard(entry.node); rendered.delete(id);
    }
    for (const [index, item] of shown.entries()) {
      const key = cardKey(item), previous = rendered.get(item.id);
      let entry;
      if (previous?.key === key) {
        entry = previous;
      } else {
        entry = {key, node:makeCard(item, index)};
        if (previous) { previous.node.remove(); discardCard(previous.node); }
      }
      entry.node.dataset.listingId = item.id;
      if (grid.children[index] !== entry.node) grid.insertBefore(entry.node, grid.children[index] || null);
      next.set(item.id, entry);
    }
    rendered = next;
    const remote = pagination(), localMore = shown.length < items.length;
    const hasMore = localMore || remote.hasMore;
    const busy = loading || Boolean(remote.loading || !shown.length && remote.emptyLoading);
    const failed = !busy && Boolean(remote.error);
    unresolved = !shown.length && (busy || failed || Boolean(remote.incomplete));
    ownsEmptyState = !shown.length && unresolved;
    // Nothing found, but there is more to look through: the page says so, and this offers to go on.
    const further = !shown.length && !unresolved && hasMore && remote.emptyMore;
    const autoScroll = Boolean(observer && scrolled && shown.length && hasMore && !autoPaused && !remote.error && !remote.paused);
    controls.hidden = !visible || !shown.length && !ownsEmptyState && !further;
    button.hidden = (!hasMore && !(failed && remote.retryable !== false)) || autoScroll;
    button.disabled = (busy && !localMore) || loading;
    button.textContent = button.disabled ? 'Loading…' : failed && (!shown.length || pageFeedback) ? 'Try again' : further || 'Load more';
    const count = `${shown.length} ${shown.length===1?'listing':'listings'} shown`;
    status.textContent = busy ? shown.length ? (autoScroll ? 'Loading more…' : count) : remote.emptyPending || '' :
      failed && (!shown.length || pageFeedback) ? remote.emptyError || 'Could not load listings.' :
      remote.incomplete || pageFeedback || (shown.length ? count : '');
    grid.setAttribute('aria-busy', String(busy));
    const shouldObserve = Boolean(autoScroll && visible && !loading && !remote.loading);
    if (shouldObserve && !observing) { observer.observe(controls); observing = true; }
    else if (!shouldObserve && observing) { observer.unobserve(controls); observing = false; }
  }
  async function more(manual = false) {
    if (disposed || loading || !visible) return;
    if (manual) autoPaused = false;
    const count = viewportCount();
    if (windowed.ids.length < items.length) {
      pageFeedback = ''; autoPaused = false; windowed.more(count);
      if (observing) { observer.unobserve(controls); observing = false; }
      paint();
      return;
    }
    if (!pagination().hasMore && !pagination().error) return;
    // Reserve space now: verified rows and AI matches arrive before the request ends.
    const current = ++loadGeneration;
    const before = new Set(windowed.ids);
    pageFeedback = ''; windowed.more(count); loading = true; paint();
    try {
      // Sparse or duplicate pages may add no visible rows. Keep this gesture bounded.
      for (let page = 0; page < (manual ? 3 : 1); page++) {
        await loadOlder();
        if (disposed || current !== loadGeneration) return;
        const remote = pagination();
        if (windowed.ids.some(id => !before.has(id))) break;
        if (!manual && remote.hasMore) autoPaused = true;
        if (manual || !remote.hasMore || autoPaused) pageFeedback = remote.hasMore ? 'No new listings in this batch.' : 'No more listings found.';
        if (!remote.hasMore || remote.error || remote.paused || remote.incomplete) break;
      }
    } finally {
      if (!disposed && current === loadGeneration) {
        loading = false;
        if (windowed.ids.some(id => !before.has(id))) { pageFeedback = ''; autoPaused = false; }
        if (onSettled) onSettled(); else paint();
      }
    }
  }
  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    if (scrolled && entries.some(entry => entry.isIntersecting) && !autoPaused && !document.querySelector('dialog[open]')) void more();
  }, {rootMargin:'600px 0px'}) : null;
  let scrollRaf: number | null = null;
  const runScrollPin = () => {
    scrollRaf = null;
    if (disposed) return;
    pinVisible();
    if (window.scrollY > 0 && !scrolled) {
      scrolled = true; paint();
    }
  };
  const pinOnScroll = () => {
    if (scrollRaf !== null) return;
    if (typeof requestAnimationFrame === 'function') scrollRaf = requestAnimationFrame(runScrollPin);
    else runScrollPin();
  };
  window.addEventListener('scroll', pinOnScroll, {passive:true});
  button.onclick = () => more(true);
  return {
    update(next, key, mix=false) {
      if (viewKey !== key || pageFeedback && next.length > items.length) pageFeedback = '';
      if (viewKey !== key) { loadGeneration++; loading = false; autoPaused = false; scrolled = false; windowed.reset(); }
      else {
        if (autoPaused && next.length > items.length) autoPaused = false;
        pinVisible();
      }
      items=next;viewKey=key;mixSellers=mix;paint();
    },
    ownsEmptyState: () => ownsEmptyState,
    unresolved: () => unresolved,
    pin() { pinVisible(); },
    setVisible(value) { if (!value) pinVisible(); visible = value; paint(); },
    reset() {pageFeedback = ''; loadGeneration++; loading = false; autoPaused = false; scrolled = false; windowed.reset(); },
    dispose() { disposed = true; loadGeneration++; observing = false; if (scrollRaf !== null && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(scrollRaf); scrollRaf = null; } observer?.disconnect(); window.removeEventListener('scroll', pinOnScroll); },
  };
}
