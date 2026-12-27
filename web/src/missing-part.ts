const RELOADED = 'iris-market:reloaded-for-missing-part'

/** Something is typed or chosen in a field, or a window stands open. */
function unsaved() {
  if (document.querySelector('dialog[open]')) return true
  return [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].some(field =>
    !['checkbox', 'radio', 'hidden', 'range', 'search'].includes(field.type) && !!field.value && field.value !== field.defaultValue && field.getClientRects().length > 0)
}

interface Options {
  /** Says that a part is missing and offers to load the page again. */
  ask: () => void
  /** Says that the rest comes once there is a connection again, and whether a press led to it. */
  wait?: (pressed: boolean) => void
  reload: () => void
  target?: EventTarget
  storage?: Pick<Storage, 'getItem' | 'setItem'>
  online?: () => boolean
  now?: () => number
  /** Loading the page again would lose something that was typed or is open. */
  busy?: () => boolean
  /** A short drop of the connection is over by then. */
  pause?: number
}

/**
 * Most parts of the page load when they are first needed. Browsers remember a part that failed to load,
 * so only loading the whole page again brings it. Somebody who has not touched the page yet gets that by
 * itself, and so does somebody who waited for the connection with nothing typed. Anybody else is asked, so
 * nothing is lost.
 */
export function watchMissingParts({ask, wait, reload, target = window, storage, online = () => navigator.onLine !== false, now = Date.now, busy = unsaved, pause = 2_000}: Options) {
  let touched = false, missing = false
  for (const kind of ['pointerdown', 'keydown']) target.addEventListener(kind, () => { touched = true }, {capture: true, once: true})
  const mend = (waited = false) => {
    if (!missing) return
    if (!online()) return wait?.(touched)
    if (touched && !(waited && !busy())) return ask()
    try {
      const saved = storage ?? sessionStorage
      // Once a minute at most: a part that is gone for good must not reload the page over and over. A lost connection explains it.
      if (!waited && now() - Number(saved.getItem(RELOADED)) < 60_000) return ask()
      saved.setItem(RELOADED, String(now()))
    } catch { return ask() }
    reload()
  }
  // The build tells the page when a part could not be loaded.
  target.addEventListener('vite:preloadError', () => { missing = true; if (touched) mend(); else setTimeout(() => mend(), pause) })
  target.addEventListener('online', () => mend(true))
}

/** Loads the page again with the newest version. A tab otherwise stays on its version until every tab is closed. */
export async function loadNewest(serviceWorker: ServiceWorkerContainer | undefined = globalThis.navigator?.serviceWorker, reload = () => location.reload()) {
  const waiting = await serviceWorker?.getRegistration().then(found => found?.waiting).catch(() => undefined)
  if (!waiting) return reload()
  serviceWorker!.addEventListener('controllerchange', reload, {once: true})
  setTimeout(reload, 3_000)
  waiting.postMessage('use-now')
}
