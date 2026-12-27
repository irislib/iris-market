import {decode} from 'nostr-tools/nip19'

/** Whoever pastes a whole key or link wants what it opens, not another button. Anything else stays in the field to be put right. */
export const onWholePaste = (whole: (text: string) => boolean, go: (text: string) => void) => (event: ClipboardEvent) => {
  const text = (event.clipboardData?.getData('text') ?? '').trim()
  if (!text || !whole(text)) return
  event.preventDefault(); go(text)
}

const decodes = (text: string, types: string[]) => { try { return types.includes(decode(text).type) } catch { return false } }
/** Whether somebody is writing recovery words, and not a key. */
export const looksLikeWords = (text: string) => text.trim().split(/\s+/).length > 1 && !/^\s*nsec1/i.test(text)
export const isKey = (text: string) => /^nsec1/i.test(text) && decodes(text, ['nsec'])
export const isSignerLink = (text: string) => /^bunker:\/\/[0-9a-f]{64}\?\S*\brelay=\S+$/i.test(text)
/** An invitation, or the person to write to. */
export const isInvitation = (text: string) => /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(text) || decodes(text, ['npub', 'nprofile'])
