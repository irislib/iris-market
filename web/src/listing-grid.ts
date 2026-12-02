import {spaceSellers} from './seller-spacing.ts';

/** A bounded window which keeps already-browsed cards in place as live data arrives. */
export class ListingWindow {
  pageSize:number; key:string|null; limit:number; ids:string[]; pinned:boolean; pinnedCount:number;
  constructor(pageSize = 24) { this.pageSize = pageSize; this.reset(); }
  reset() { this.key = null; this.limit = this.pageSize; this.ids = []; this.pinned = false; this.pinnedCount = 0; }
  pin(count = this.ids.length) { this.pinned = true; this.pinnedCount = Math.max(this.pinnedCount,count); }
  more(count = this.ids.length) { this.pin(count); this.limit = Math.max(this.limit, this.ids.length + this.pageSize); }
  update<T extends {id:string;author?:string}>(items:T[], key:string, mixSellers=false) {
    if (this.key !== key) { this.reset(); this.key = key; }
    const byId = new Map(items.map(item => [item.id, item]));
    const pinned = this.pinned ? this.ids.slice(0, mixSellers ? this.pinnedCount : this.ids.length) : [];
    const shown:T[] = [];
    for (const id of pinned) {
      if (byId.has(id)) { shown.push(byId.get(id)); byId.delete(id); }
    }
    this.pinnedCount = shown.length;
    const available = this.limit - shown.length;
    const rest = [...byId.values()];
    const next = shown.concat(mixSellers ? spaceSellers(rest,shown,available) : rest.slice(0,available));
    this.ids = next.map(item => item.id);
    return next;
  }
}

export function setupListingGrid({grid, controls, button, status, makeCard, cardKey, olderState, loadOlder, onSettled = null, discardCard = (_card: HTMLElement) => {}}) {
  const windowed = new ListingWindow();
  let items = [], viewKey, rendered = new Map(), automatic = 0, loading = false, loadGeneration = 0, disposed = false, visible = true, scrolled = false, mixSellers = false;
  // Once scrolling starts, keep cards the reader has reached in their places.
  function browsedCount() {
    if (!mixSellers) return windowed.ids.length;
    const below = Array.from(grid.children as HTMLCollectionOf<HTMLElement>).findIndex(card => card.getBoundingClientRect().top >= window.innerHeight);
    return below < 0 ? grid.children.length : below;
  }
  const pagination = () => olderState?.() || {hasMore:false};
  let ownsEmptyState = false, unresolved = false;
  let pageFeedback = '';
  function paint() {
    if (disposed) return;
    const shown = windowed.update(items, viewKey, mixSellers), next = new Map();
    // Remove missing cards first so their neighbors stay mounted and focused.
    const shownIds = new Set(shown.map(item => item.id));
    for (const [id, entry] of rendered) if (!shownIds.has(id)) {
      entry.node.remove(); discardCard(entry.node); rendered.delete(id);
    }
    for (const [index, item] of shown.entries()) {
      const key = cardKey(item), previous = rendered.get(item.id);
      const entry = previous?.key === key ? previous : {key, node:makeCard(item)};
      entry.node.dataset.listingId = item.id;
      if (grid.children[index] !== entry.node) grid.insertBefore(entry.node, grid.children[index] || null);
      next.set(item.id, entry);
    }
    for (const [id, entry] of rendered) if (next.get(id).node !== entry.node) { entry.node.remove(); discardCard(entry.node); }
    rendered = next;
    const remote = pagination(), localMore = shown.length < items.length;
    const hasMore = localMore || remote.hasMore;
    const busy = loading || Boolean(remote.loading || !shown.length && remote.emptyLoading);
    const failed = !busy && Boolean(remote.error);
    unresolved = !shown.length && (busy || failed || Boolean(remote.incomplete));
    ownsEmptyState = !shown.length && (unresolved || Boolean(hasMore && remote.emptyMore));
    controls.hidden = !visible || !shown.length && !ownsEmptyState && !hasMore;
    button.hidden = !hasMore && !(failed && remote.retryable !== false);
    button.disabled = (busy && !localMore) || loading;
    button.textContent = button.disabled ? 'Loading…' : failed && (!shown.length || pageFeedback) ? 'Try again' : 'Load more';
    const count = `${shown.length} ${shown.length===1?'listing':'listings'} shown`;
    status.textContent = busy ? shown.length ? count : remote.emptyPending || '' :
      failed && (!shown.length || pageFeedback) ? remote.emptyError || 'Could not load listings.' :
      remote.incomplete || pageFeedback || (shown.length ? count : (hasMore ? remote.emptyMore : '') || '');
    grid.setAttribute('aria-busy', String(busy));
    // Two automatic batches, then explicit loading keeps the footer reachable.
    observer?.unobserve(controls);
    if (scrolled && visible && hasMore && automatic < 2 && !loading && !remote.loading && !remote.error && !remote.paused && shown.length) observer?.observe(controls);
  }
  async function more(manual = false) {
    if (disposed || loading || !visible) return;
    // Once the reader chooses Load more, every further batch stays explicit.
    if (manual) automatic = 2; else automatic++;
    const count = browsedCount();
    if (windowed.ids.length < items.length) { pageFeedback = ''; windowed.more(count); paint(); return; }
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
        if (manual || !remote.hasMore) pageFeedback = remote.hasMore ? 'No new listings in this batch.' : 'No more listings found.';
        if (!remote.hasMore || remote.error || remote.paused || remote.incomplete) break;
      }
    } finally {
      if (!disposed && current === loadGeneration) {
        loading = false;
        if (windowed.ids.some(id => !before.has(id))) pageFeedback = '';
        if (onSettled) onSettled(); else paint();
      }
    }
  }
  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    if (scrolled && entries.some(entry => entry.isIntersecting) && automatic < 2 && !document.querySelector('dialog[open]')) void more();
  }, {rootMargin:'500px 0px'}) : null;
  const pinOnScroll = () => {
    if (window.scrollY > 100) {
      windowed.pin(browsedCount());
      if (!scrolled) { scrolled = true; paint(); }
    }
  };
  window.addEventListener('scroll', pinOnScroll, {passive:true});
  button.onclick = () => more(true);
  return {
    update(next, key, mix=false) {
      if (viewKey !== key || pageFeedback && next.length > items.length) pageFeedback = '';
      if (viewKey !== key) { loadGeneration++; loading = false; automatic = 0; scrolled = false; windowed.reset(); }
      if (mix && scrolled && visible) windowed.pin(browsedCount());
      items=next;viewKey=key;mixSellers=mix;paint();
    },
    ownsEmptyState: () => ownsEmptyState,
    unresolved: () => unresolved,
    pin() { windowed.pin(browsedCount()); },
    setVisible(value) { visible = value; paint(); },
    reset() {pageFeedback = ''; loadGeneration++; loading = false; automatic = 0; scrolled = false; windowed.reset(); },
    dispose() { disposed = true; loadGeneration++; observer?.disconnect(); window.removeEventListener('scroll', pinOnScroll); },
  };
}
