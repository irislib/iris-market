// Cased SentencePiece models split lowercase proper nouns and acronyms that only
// exist in title/uppercase form (e.g. "madeira" -> ["▁made", "ira"], colliding
// with "Homemade" / "made with"). Restore whole-word casing from the tokenizer's
// own vocabulary without mutating words that already match a whole token.
const WORD = /(?<![\p{L}\p{Nd}'’])[\p{L}\p{Nd}]+(?![\p{L}\p{Nd}])/gu
const ALL_LOWER = /^[\p{Ll}\p{Nd}]+$/u
const ALL_UPPER = /^[\p{Lu}\p{Nd}]+$/u
const HAS_LETTER = /\p{L}/u
const CACHE_LIMIT = 4096

export interface CasedVocabularyTokenizer {
  unk_token_id?: number | null
  convert_tokens_to_ids?(tokens: string[]): number[]
}

export function createVocabularyCaseNormalizer(tokenizer: CasedVocabularyTokenizer | null | undefined) {
  if (typeof tokenizer?.convert_tokens_to_ids !== 'function') return (text: string) => text
  const unkId = tokenizer.unk_token_id
  const cache = new Map<string, string>()
  const tokenId = (piece: string): number => {
    const id = tokenizer.convert_tokens_to_ids!([piece])?.[0]
    return typeof id === 'number' && Number.isInteger(id) && id >= 0 && id !== unkId ? id : -1
  }
  const canonicalWord = (raw: string): string => {
    if (raw.length < 2 || !HAS_LETTER.test(raw)) return raw
    const cached = cache.get(raw)
    if (cached !== undefined) return cached
    const word = raw.normalize('NFKC')
    let best = raw
    const isLower = ALL_LOWER.test(word)
    const isUpper = !isLower && ALL_UPPER.test(word)
    if ((isLower || isUpper) && tokenId('▁' + word) < 0) {
      const lower = word.toLowerCase()
      const titled = lower.replace(/^\p{Ll}/u, c => c.toUpperCase())
      const candidates = isLower ? [titled] : [lower, titled]
      if (isLower && lower.length <= 6) {
        candidates.push(lower.toUpperCase())
        if (lower.length >= 3 && lower.endsWith('s')) {
          candidates.push(lower.slice(0, -1).toUpperCase() + 's')
        }
      }
      let bestId = Infinity
      for (const candidate of candidates) {
        const id = tokenId('▁' + candidate)
        if (id >= 0 && id < bestId) { bestId = id; best = candidate }
      }
    }
    if (cache.size >= CACHE_LIMIT) cache.clear()
    cache.set(raw, best)
    return best
  }
  return (text: string): string => text.replace(WORD, canonicalWord)
}
