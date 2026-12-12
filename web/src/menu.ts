/** A non-modal disclosure: normal Tab order, with a radio group for appearance. */
export function setupHeaderMenu() {
  const trigger = document.getElementById('header-menu-button') as HTMLButtonElement | null;
  const panel = document.getElementById('header-menu');
  if (!trigger || !panel) return { close() {}, destroy() {} };
  const cleanups: (() => void)[] = [];
  function listen(target: EventTarget, type: string, listener: EventListener, capture = false) {
    target.addEventListener(type, listener, capture);
    cleanups.push(() => target.removeEventListener(type, listener, capture));
  }
  function close(restoreFocus = false) {
    if (panel.hidden) return;
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trigger.focus();
  }
  function open() {
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    panel.querySelector<HTMLElement>('button:not([hidden]):not(:disabled), a[href]:not([hidden])')?.focus();
  }
  const inside = (target: EventTarget | null) => !!target &&
    (trigger.contains(target as Node) || panel.contains(target as Node));
  listen(trigger, 'click', () => panel.hidden ? open() : close(true));
  listen(trigger, 'keydown', event => {
    if ((event as KeyboardEvent).key !== 'ArrowDown') return;
    event.preventDefault();
    open();
  });
  listen(document, 'keydown', event => {
    if (panel.hidden || (event as KeyboardEvent).key !== 'Escape') return;
    event.preventDefault();
    close(true);
  });
  listen(document, 'pointerdown', event => { if (!inside(event.target)) close(); });
  listen(document, 'focusin', event => { if (!inside(event.target)) close(); });
  listen(panel, 'click', event => {
    const target = event.target as Element;
    if (target.closest('[data-menu-dismiss]')) close(true);
  }, true);
  listen(window, 'popstate', () => close());
  close();
  trigger.setAttribute('aria-expanded', 'false');
  return { close, destroy() { close(); cleanups.splice(0).forEach(cleanup => cleanup()); } };
}

interface HeaderIdentityState { status: string; ownerPubkey?: string | null; displayName?: string }
interface HeaderIdentityOptions {
  createAvatar: (key: string, options: { size: number }) => HTMLElement;
  createUserName: (key: string) => HTMLElement;
  onProfile: (key: string) => void;
}
/** The same disclosure button shows an avatar after local profile restoration. */
export function setupHeaderIdentity({ createAvatar, createUserName, onProfile }: HeaderIdentityOptions) {
  const signIn = document.getElementById('account-button');
  const trigger = document.getElementById('header-menu-button');
  const profile = document.getElementById('profile-menu');
  if (!signIn || !trigger || !profile) return { render(_state: HeaderIdentityState) {} };
  const visitorIcon = Array.from(trigger.childNodes);
  function render(state: HeaderIdentityState) {
    const owner = state.status === 'ready' ? state.ownerPubkey : null;
    signIn.hidden = !!owner;
    profile.hidden = !owner;
    trigger.classList.toggle('header-account-menu', !!owner);
    if (!owner) {
      trigger.replaceChildren(...visitorIcon);
      profile.replaceChildren();
      profile.onclick = null;
      return;
    }
    trigger.replaceChildren(createAvatar(owner, { size: 28 }));
    const copy = document.createElement('span'), name = createUserName(owner), caption = document.createElement('span');
    copy.className = 'header-profile-copy';
    if (state.displayName) { name.textContent = state.displayName; delete name.dataset.personName; }
    caption.className = 'header-profile-caption';
    caption.textContent = 'View profile';
    copy.append(name, caption);
    profile.replaceChildren(createAvatar(owner, { size: 36 }), copy);
    profile.onclick = () => onProfile(owner);
  }
  return { render };
}

interface StickyHeaderOptions {
  /** Whether search is relevant on the current route (e.g. Home, Search, Listing). */
  canSearch?: () => boolean;
}
/** Sliding sticky header (hides scrolling down, reveals scrolling up) + compact back-to-top control. */
export function setupStickyHeader(options: StickyHeaderOptions = {}) {
  const header = document.querySelector<HTMLElement>('body > .header');
  const menu = document.getElementById('header-menu');
  const topButton = document.getElementById('scroll-top') as HTMLButtonElement | null;
  const headerSearchForm = document.getElementById('header-search-form') as HTMLFormElement | null;
  const headerSearchInput = document.getElementById('header-search') as HTMLInputElement | null;
  const headerSearchRun = document.getElementById('header-search-run') as HTMLButtonElement | null;
  const mainSearchInput = document.getElementById('search') as HTMLInputElement | null;
  const mainSearchRun = document.getElementById('search-run') as HTMLButtonElement | null;
  const mainSearchRow = document.querySelector<HTMLElement>('.search-row');
  if (!header && !topButton) return { sync() {}, syncSearch() {}, destroy() {} };
  let lastY = Math.max(0, window.scrollY || 0);
  let anchorY = lastY;
  let hidden = false;
  let searchVisible = false;
  let destroyed = false;

  function reducedMotion() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function isStackedSearch() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 1260px)').matches;
  }

  function syncSearch() {
    if (headerSearchInput && mainSearchInput) {
      if (document.activeElement !== headerSearchInput && headerSearchInput.value !== mainSearchInput.value) {
        headerSearchInput.value = mainSearchInput.value;
      }
      if (mainSearchInput.placeholder && headerSearchInput.placeholder !== mainSearchInput.placeholder) {
        headerSearchInput.placeholder = mainSearchInput.placeholder;
      }
    }
    if (headerSearchRun && mainSearchRun) {
      headerSearchRun.disabled = Boolean(mainSearchRun.disabled);
      const busy = mainSearchRun.getAttribute?.('aria-busy');
      if (busy != null) headerSearchRun.setAttribute('aria-busy', busy);
      else headerSearchRun.removeAttribute?.('aria-busy');
    }
  }

  function apply() {
    if (destroyed) return;
    const y = Math.max(0, window.scrollY || 0);
    const headerHeight = header?.offsetHeight || 92;
    const menuOpen = Boolean(menu && !menu.hidden);
    const searchFocused = Boolean(
      headerSearchForm && !headerSearchForm.hidden && document.activeElement &&
      headerSearchForm.contains(document.activeElement)
    );
    const stuck = y > 8;
    const docHeight = document.documentElement?.scrollHeight || 0;
    const atBottom = docHeight > 0 && y + (window.innerHeight || 0) >= docHeight - 4;
    const wasHidden = hidden;
    if (y <= headerHeight || menuOpen || searchFocused) {
      hidden = false;
      anchorY = y;
    } else if (!atBottom) {
      const movingDown = y > lastY;
      const movingUp = y < lastY;
      if ((movingDown && lastY < anchorY) || (movingUp && lastY > anchorY)) anchorY = lastY;
      if (y - anchorY > 12) { hidden = true; anchorY = y; }
      else if (anchorY - y > 8) { hidden = false; anchorY = y; }
    }
    lastY = y;

    const routeAllowsSearch = options.canSearch ? options.canSearch() : Boolean(mainSearchRow);
    const stacked = isStackedSearch();
    const searchRect = mainSearchRow && typeof mainSearchRow.getBoundingClientRect === 'function'
      ? mainSearchRow.getBoundingClientRect()
      : null;
    const mainSearchRendered = Boolean(searchRect && searchRect.height > 0);
    const attachedHeight = stacked
      ? ((!headerSearchForm?.hidden && headerSearchForm?.offsetHeight) || 56)
      : 0;
    const coveredBottom = headerHeight + attachedHeight;

    if (!headerSearchForm || !routeAllowsSearch) {
      searchVisible = false;
    } else if (searchFocused) {
      searchVisible = true;
    } else if (mainSearchRendered) {
      const heroClearedViewport = searchRect!.bottom <= 0;
      const heroCovered = stuck && searchRect!.bottom <= coveredBottom;
      if (searchVisible) searchVisible = heroCovered;
      else searchVisible = !hidden && (heroClearedViewport || (wasHidden && heroCovered));
    } else {
      if (searchVisible) searchVisible = stuck;
      else searchVisible = !hidden && wasHidden && stuck;
    }

    header?.classList.toggle('header-stuck', stuck);
    header?.classList.toggle('header-with-search', searchVisible);
    if (headerSearchForm) {
      if (searchVisible) syncSearch();
      headerSearchForm.hidden = !searchVisible;
      if (searchVisible && stacked && header?.style?.setProperty) {
        const searchHeight = headerSearchForm.offsetHeight;
        if (searchHeight > 0) header.style.setProperty('--header-search-height', `${searchHeight}px`);
      }
    }
    header?.classList.toggle('header-hidden', hidden);
    if (topButton) {
      const mapPanel = document.getElementById('map-panel');
      const mapOpen = Boolean(mapPanel && !mapPanel.hidden);
      const modalOpen = Boolean(document.querySelector?.('dialog[open]'));
      topButton.hidden = y <= 600 || mapOpen || modalOpen;
    }
  }

  const onTopClick = () => {
    window.scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' });
  };
  const onHeaderInput = () => {
    if (!headerSearchInput || !mainSearchInput) return;
    if (mainSearchInput.value !== headerSearchInput.value) {
      mainSearchInput.value = headerSearchInput.value;
      mainSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
  };
  const onMainInput = () => {
    if (!headerSearchInput || !mainSearchInput) return;
    if (headerSearchInput.value !== mainSearchInput.value) {
      headerSearchInput.value = mainSearchInput.value;
    }
  };
  const onHeaderSubmit = (event: Event) => {
    event.preventDefault();
    if (headerSearchInput && mainSearchInput) mainSearchInput.value = headerSearchInput.value;
    if (headerSearchInput && typeof headerSearchInput.blur === 'function') headerSearchInput.blur();
    if (mainSearchRun && !mainSearchRun.disabled) {
      if (typeof mainSearchRun.click === 'function') mainSearchRun.click();
      else mainSearchRun.onclick?.(event as PointerEvent);
    }
  };
  const onHeaderFocusOut = () => {
    queueMicrotask(apply);
  };

  window.addEventListener('scroll', apply, { passive: true });
  window.addEventListener('resize', apply, { passive: true });
  topButton?.addEventListener('click', onTopClick);
  headerSearchInput?.addEventListener('input', onHeaderInput);
  mainSearchInput?.addEventListener('input', onMainInput);
  headerSearchForm?.addEventListener('submit', onHeaderSubmit);
  headerSearchForm?.addEventListener('focusout', onHeaderFocusOut);
  syncSearch();
  apply();
  return {
    syncSearch,
    sync() {
      syncSearch();
      const y = Math.max(0, window.scrollY || 0);
      const routeAllowsSearch = options.canSearch ? options.canSearch() : Boolean(mainSearchRow);
      if (!routeAllowsSearch) searchVisible = false;
      if (y <= (header?.offsetHeight || 92)) {
        hidden = false; anchorY = y; lastY = y;
        const searchFocused = Boolean(
          headerSearchForm && !headerSearchForm.hidden && document.activeElement &&
          headerSearchForm.contains(document.activeElement)
        );
        if (!searchFocused) searchVisible = false;
      }
      apply();
    },
    destroy() {
      destroyed = true;
      window.removeEventListener('scroll', apply);
      window.removeEventListener('resize', apply);
      topButton?.removeEventListener('click', onTopClick);
      headerSearchInput?.removeEventListener('input', onHeaderInput);
      mainSearchInput?.removeEventListener('input', onMainInput);
      headerSearchForm?.removeEventListener('submit', onHeaderSubmit);
      headerSearchForm?.removeEventListener('focusout', onHeaderFocusOut);
    },
  };
}
