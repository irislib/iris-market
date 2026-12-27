/**
 * Twelve words that bring a profile and its money back on another device. The profile's key follows
 * NIP-06 and the first wallet is the words' own BIP-39 seed, so other apps can open both too.
 * Neither key leads to the other, or to the words. The apps do the same, see `crates/market-core/src/recovery.rs`.
 */
import {hkdf} from '@noble/hashes/hkdf.js'
import {sha256} from '@noble/hashes/sha2.js'
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils.js'
import {generateMnemonic, mnemonicToSeedSync, validateMnemonic} from '@scure/bip39'
import {wordlist} from '@scure/bip39/wordlists/english.js'
import {privateKeyFromSeedWords} from 'nostr-tools/nip06'

const WALLET = 'iris-market/recovery/wallet/v1'
const COPY_NAME = 'iris-market/recovery/copy-name/v1'
const COPY_ENTRY = 'iris-market/recovery/copy-entry/v1'
const DEVICE = /^[a-f0-9]{64}$/
const KNOWN = new Set(wordlist)

/** New words, for a profile that does not exist yet. */
export const newWords = () => generateMnemonic(wordlist, 128)

/** The words in a text, whatever stands between them: spaces, lines, commas or the numbers of a list. */
const split = (text: string) => text.split(/[^\p{Alphabetic}]+/u).filter(Boolean).map(word => word.toLowerCase())

/** The words as they are kept. The message says what to look at, and repeats at most one word. */
export function readWords(text: string) {
  const words = split(text), wrong = words.find(word => !KNOWN.has(word))
  if (wrong) throw new Error(`“${Array.from(wrong).slice(0, 20).join('')}” isn’t a recovery word. Check its spelling.`)
  if (![12, 24].includes(words.length)) throw new Error(`That’s ${words.length} ${words.length === 1 ? 'word' : 'words'}. There should be 12.`)
  const phrase = words.join(' ')
  if (!validateMnemonic(phrase, wordlist)) throw new Error('These words don’t fit together. Check each word and their order.')
  return phrase
}
export const areWords = (text: string) => { try { return !!readWords(text) } catch { return false } }

function derive(words: string, purpose: string, length: number, about = '') {
  if (about && !DEVICE.test(about)) throw new Error('Invalid device')
  return hkdf(sha256, mnemonicToSeedSync(words), undefined, utf8ToBytes(about ? `${purpose}\n${about}` : purpose), length)
}

/** The secret key of the profile that belongs to these words. */
export const profileSecret = (words: string) => privateKeyFromSeedWords(words)
/** The wallet seed of the device that made the words. Any Cashu wallet restores the same from the words. */
export const firstWalletSeed = (words: string) => bytesToHex(mnemonicToSeedSync(words))
/** The wallet seed of another device. Two devices that count coins in the same wallet would trip over each other. */
export const deviceWalletSeed = (words: string, device: string) => bytesToHex(derive(words, WALLET, 64, device))
/** Signs the entries of the optional copy. Nothing links this key to the profile. */
export const copySecret = (words: string) => derive(words, COPY_NAME, 32)
/** Under which name a device keeps its entry. It does not say which device that is. */
export const copyEntry = (words: string, device: string) => bytesToHex(derive(words, COPY_ENTRY, 16, device))

/** Which two words a person types back, so that a missing or swapped word shows before it matters. */
export function wordsToCheck(count = 12): [number, number] {
  const pick = () => crypto.getRandomValues(new Uint32Array(1))[0] % count
  const first = pick()
  for (;;) { const second = pick(); if (second !== first) return [Math.min(first, second), Math.max(first, second)] }
}
