import '../profiles.css'
import { flushSync, mount, unmount } from 'svelte'
import { element } from './dom.ts'
import Page from './profile/Page.svelte'
import { ProfileState, type ProfileOptions } from './profile/state.svelte.ts'

export { knownFirstFollowers } from './profile/state.svelte.ts'
export { createRelationshipBadge } from './relationship-badge.ts'

export function setupProfiles(options: ProfileOptions) {
  const {page} = options
  const container = page ?? element('section', undefined, 'profile-page')
  container.setAttribute('aria-labelledby', 'public-profile-title')
  container.hidden = true
  container.replaceChildren()
  if (!page) document.body.append(container)
  const state = new ProfileState(options)
  state.page = container
  const view = mount(Page, {target: container, props: {profile: state}})
  flushSync()
  // Callers (and the router) read the page right after these calls.
  const open = (pubkey: string, settings?: {navigate?: boolean}) => { const pending = state.open(pubkey, settings); flushSync(); return pending }
  return {
    open,
    openReviews(pubkey: string, write = false) { void state.open(pubkey); state.select('reviews'); flushSync(); if (write) state.reviews?.write() },
    close() { state.close(); flushSync() },
    refreshReviews() { state.reviews?.refresh() },
    destroy() { state.destroyed = true; state.close(); flushSync(); void unmount(view); container.replaceChildren(); if (!page) container.remove() },
  }
}
