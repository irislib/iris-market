import type { Event as NostrEvent } from 'nostr-tools/pure'
import type { Filter } from 'nostr-tools/filter'
import type { PrivateTransport } from './messaging/transport.ts'
import { verifyCleanEvent } from './verified-event.ts'

export interface ExchangeRate { value: number; source: string; updatedAt: number; eventId?: string }
export interface RateSnapshot { rates: Readonly<Record<string, ExchangeRate>>; status?: string; error?: string | null }
export interface RateFetchOptions { fetchImpl?: typeof fetch; signal?: AbortSignal; now?: () => number }
export interface RateQueryOptions { relays?: string[]; sources?: string[]; cache?: 'cache-first' | 'cache-only' | 'network-only'; localEcho?: boolean; signal?: AbortSignal; deadline?: number }
export type RateQuery = (filters: Filter[], options: RateQueryOptions) => Promise<{events: NostrEvent[]}>
type RateStorage = Pick<Storage, 'getItem' | 'setItem'>
export interface RatesOptions extends RateFetchOptions { getRelays?: () => string[]; onChange?: (state: RateSnapshot) => void; query?: RateQuery; WebSocketImpl?: typeof WebSocket; currencies?: readonly string[]; storage?: RateStorage }
export interface PriceOptions { preferredCurrency?: string; rates?: RateSnapshot; locale?: string | string[]; now?: number }
export interface PriceListing { price: string | number; currency: string }

export const DEFAULT_CURRENCY = 'USD'
export const CURRENCIES = Object.freeze(['EUR', 'USD', 'GBP', 'SEK', 'NOK', 'DKK', 'CHF', 'CAD', 'AUD', 'JPY', 'CNY', 'INR', 'SATS', 'BTC'])
/** First-run default only; an explicit choice always wins. No location/network access. */
export function initialCurrency({saved,knownCountry,locales=[]}:{saved?:unknown;knownCountry?:string;locales?:readonly string[]}={}) {
  const choice=normalizeCurrency(saved);if(CURRENCIES.includes(choice))return choice;
  const byCountry:Record<string,string>={US:'USD',GB:'GBP',SE:'SEK',NO:'NOK',DK:'DKK',CH:'CHF',LI:'CHF',CA:'CAD',AU:'AUD',JP:'JPY',CN:'CNY',IN:'INR'};
  for(const country of 'AT BE BG CY DE EE ES FI FR GR HR IE IT LT LU LV MT NL PT SI SK AD MC SM VA'.split(' '))byCountry[country]='EUR';
  const known=byCountry[knownCountry?.toUpperCase()||''];if(known)return known;
  for(const language of locales)try{const region=new Intl.Locale(language).region;if(region&&byCountry[region])return byCountry[region];}catch{}
  return DEFAULT_CURRENCY;
}

export const RATE_POLICY = Object.freeze({ freshSeconds: 15 * 60, maxAgeSeconds: 4 * 60 * 60, refreshMs: 5 * 60 * 1000, requestTimeoutMs: 8000, nostrTimeoutMs: 2500, maxHttpBytes: 128 * 1024, maxRates: 1024, maxNostrEvents: 64 })
// Source schema and publisher reviewed at this immutable Snort revision:
// https://github.com/v0l/snort/blob/d750544e9ba29f929bbc019a747399359fa9f9fa/packages/app/src/Hooks/useRates.tsx
// https://github.com/v0l/snort/blob/d750544e9ba29f929bbc019a747399359fa9f9fa/packages/app/src/Utils/Const.ts
export const SNORT_RATES = Object.freeze({ pubkey: '84de35e2584d2b144aae823c9ed0b0f3deda09648530b93d1a2a146d1dea9864', kind: 1009 })
// Public, unauthenticated units per 1 BTC; display estimates only.
// https://docs.cdp.coinbase.com/coinbase-app/track-apis/exchange-rates
export const COINBASE_RATES_URL = 'https://api.coinbase.com/v2/exchange-rates?currency=BTC'
const SATS_PER_BTC = 100_000_000
const seconds = () => Math.floor(Date.now() / 1000)
const decimal = /^[+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const unitRates = Object.freeze({ BTC: 1, SATS: SATS_PER_BTC })
const rateCacheKey = 'market-exchange-rates-v1'
const maxCacheLength = 256 * 1024

export function normalizeCurrency(value) {
  if (typeof value !== 'string') return ''
  const code = value.trim().toUpperCase()
  if (['SAT', 'SATS', 'SATOSHI', 'SATOSHIS'].includes(code)) return 'SATS'
  if (code === 'XBT') return 'BTC'
  return /^[A-Z]{3,12}$/.test(code) ? code : ''
}
function numeric(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !decimal.test(value))) return null
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}
function positive(value) {
  const number = numeric(value)
  return number > 0 && number <= 1e18 ? number : null
}
function fresh(record, now) { return record && now - record.updatedAt <= RATE_POLICY.freshSeconds && record.updatedAt <= now + 60 }
function usable(record, now) { return record && positive(record.value) !== null && Number.isSafeInteger(record.updatedAt) && record.updatedAt > 0 && record.updatedAt <= now + 60 }

function browserRateStorage(): RateStorage | undefined {
  try { return typeof window === 'undefined' ? undefined : window.localStorage } catch { return undefined }
}

function loadRates(storage: RateStorage | undefined, at: number) {
  const rates = new Map<string, ExchangeRate>()
  try {
    const raw = storage?.getItem(rateCacheKey)
    if (!raw || raw.length > maxCacheLength) return rates
    const records = JSON.parse(raw)
    if (!records || typeof records !== 'object' || Array.isArray(records)) return rates
    const entries = Object.entries<ExchangeRate>(records)
    if (entries.length > RATE_POLICY.maxRates) return rates
    for (const [code, record] of entries) {
      if (!code || normalizeCurrency(code) !== code || code in unitRates || !usable(record, at) || typeof record.value !== 'number') continue
      const { value, source, updatedAt, eventId } = record
      if (source === 'Coinbase' && eventId === undefined) rates.set(code, Object.freeze({ value, source, updatedAt }))
      if (source === 'Snort' && typeof eventId === 'string' && /^[a-f0-9]{64}$/.test(eventId)) rates.set(code, Object.freeze({ value, source, updatedAt, eventId }))
    }
  } catch { /* Storage may be disabled or contain an interrupted or older write. */ }
  return rates
}

function preferRate(next: ExchangeRate, current: ExchangeRate | undefined, at: number) {
  if (!current) return true
  if (next.source !== current.source) {
    if (next.source === 'Snort' && fresh(next, at)) return true
    if (current.source === 'Snort' && fresh(current, at)) return false
  }
  if (next.updatedAt !== current.updatedAt) return next.updatedAt > current.updatedAt
  return next.source === 'Snort' && (current.source !== 'Snort' || next.eventId < current.eventId)
}

/** expectedPublisher exists for deterministic protocol tests; production always uses SNORT_RATES.pubkey. */
export function parseSnortRateEvent(raw: NostrEvent, { now = seconds(), expectedPublisher = SNORT_RATES.pubkey }: {now?: number; expectedPublisher?: string} = {}) {
  try {
    if (raw?.kind !== SNORT_RATES.kind || raw.pubkey !== expectedPublisher || !Number.isSafeInteger(raw.created_at) || raw.created_at > now + 60 || now - raw.created_at > RATE_POLICY.maxAgeSeconds) return null
    if (typeof raw.content !== 'string' || raw.content.length > 8192 || !Array.isArray(raw.tags) || raw.tags.length > 64 || !raw.tags.every(tag => Array.isArray(tag) && tag.length <= 12 && tag.every(value => typeof value === 'string' && value.length <= 1024))) return null
    const event = verifyCleanEvent(raw, 16384, 64)
    if (!event) return null
    const tags = event.tags.filter(tag => tag[0] === 'd')
    if (tags.length !== 1 || tags[0].length < 6 || !/^BTC[A-Z]{3}$/.test(tags[0][1])) return null
    const [_, symbol, ask, bid, low, high] = tags[0], values = [ask, bid, low, high].map(positive)
    if (values.some(value => value === null) || values[0] < values[1] || values[2] > values[3]) return null
    const currency = symbol.slice(3)
    if (currency === 'BTC') return null
    return Object.freeze({ currency, value: values[0], source: 'Snort', updatedAt: event.created_at, eventId: event.id })
  } catch { return null }
}

export function parseCoinbaseRates(body, { now = seconds() } = {}) {
  if (body?.data?.currency !== 'BTC' || !body.data.rates || typeof body.data.rates !== 'object' || Array.isArray(body.data.rates)) throw new Error('Invalid exchange-rate response.')
  const entries = Object.entries(body.data.rates)
  if (entries.length > RATE_POLICY.maxRates || numeric(body.data.rates.BTC) !== 1) throw new Error('Invalid exchange-rate base or size.')
  const rates: Record<string, ExchangeRate> = Object.create(null)
  for (const [key, raw] of entries) {
    const currency = normalizeCurrency(key), value = positive(raw)
    if (!currency || currency !== key || currency in unitRates || value === null) continue
    rates[currency] = Object.freeze({ value, source: 'Coinbase', updatedAt: now })
  }
  if (!Object.keys(rates).length) throw new Error('No usable exchange rates.')
  return Object.freeze(rates)
}

async function readJSON(response, signal) {
  if (!response.ok || !response.body) throw new Error('Could not load exchange rates.')
  const length = response.headers.get('content-length')
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > RATE_POLICY.maxHttpBytes)) throw new Error('Exchange-rate response is too large.')
  const reader = response.body.getReader(), chunks = []
  let size = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > RATE_POLICY.maxHttpBytes) throw new Error('Exchange-rate response is too large.')
      chunks.push(value)
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error }
  finally { reader.releaseLock() }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}

export async function fetchCoinbaseRates({ fetchImpl = globalThis.fetch, signal, now = seconds }: RateFetchOptions = {}) {
  signal?.throwIfAborted()
  const controller = new AbortController(), abort = () => controller.abort(signal.reason)
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort(new DOMException('Exchange-rate lookup timed out.', 'TimeoutError')), RATE_POLICY.requestTimeoutMs)
  try {
    const response = await fetchImpl.call(globalThis, COINBASE_RATES_URL, { signal: controller.signal, credentials: 'omit', cache: 'no-store', redirect: 'error' })
    const receivedAt = now(), serverDate = Date.parse(response.headers.get('date') || '') / 1000
    if (Number.isFinite(serverDate) && (serverDate > receivedAt + 60 || receivedAt - serverDate > RATE_POLICY.freshSeconds)) throw new Error('Exchange-rate response is stale.')
    // Coinbase has no quote timestamp here. This is explicitly retrieval time,
    // not a claim about when its underlying market price last changed.
    return parseCoinbaseRates(await readJSON(response, controller.signal), { now: receivedAt })
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort) }
}

/** Restore public display quotes before starting the background refresh. */
export function setupRates({ getRelays = () => [], onChange = () => {}, fetchImpl = globalThis.fetch, query, WebSocketImpl = globalThis.WebSocket, now = seconds, currencies = CURRENCIES, storage = browserRateStorage() }: RatesOptions = {}) {
  let ownedTransport: PrivateTransport | null = null
  let ownedTransportPromise: Promise<PrivateTransport> | null = null
  const ensureTransport = () => {
    if (ownedTransport) return Promise.resolve(ownedTransport)
    return ownedTransportPromise ??= import('./messaging/transport.ts').then(({ createPrivateTransport }) => {
      const transport = createPrivateTransport(getRelays, { WebSocketImpl })
      if (closed) { transport.close(); throw new Error('Rates closed.') }
      ownedTransport = transport
      return transport
    })
  }
  const queryEvents: RateQuery = query || (async (filters, options) => (await ensureTransport()).query(filters, options))
  const requested = [...new Set(currencies.map(normalizeCurrency).filter(code => /^[A-Z]{3}$/.test(code) && code !== 'BTC'))].slice(0, 32)
  const values = loadRates(storage, now())
  let inflight = null, active = null, closed = false, error = null
  function accept(entries: Iterable<[string, ExchangeRate]>) {
    const at = now()
    let changed = false
    for (const [code, rate] of entries) {
      if (!preferRate(rate, values.get(code), at)) continue
      values.set(code, rate)
      changed = true
    }
    if (!changed) return
    // Another tab may have refreshed other currencies while this request was pending.
    for (const [code, rate] of loadRates(storage, at)) {
      if (preferRate(rate, values.get(code), at)) values.set(code, rate)
    }
    if (values.size > RATE_POLICY.maxRates) {
      const oldest = [...values].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      for (const [code] of oldest.slice(0, values.size - RATE_POLICY.maxRates)) values.delete(code)
    }
    try { storage?.setItem(rateCacheKey, JSON.stringify(Object.fromEntries(values))) } catch { /* In-memory quotes still work. */ }
  }
  function snapshot() {
    const at = now(), rates: Record<string, ExchangeRate> = Object.create(null)
    for (const [code, rate] of values) if (usable(rate, at)) rates[code] = rate
    const available = Object.values(rates)
    return Object.freeze({ rates: Object.freeze(rates), status: available.some(rate => fresh(rate, at)) ? 'fresh' : available.length ? 'stale' : 'unavailable', error })
  }
  function refresh() {
    if (closed) return Promise.resolve(snapshot())
    if (inflight) return inflight
    active = new AbortController()
    inflight = (async () => {
      let nostrFailed = false
      try {
        const result = await queryEvents([{ kinds: [SNORT_RATES.kind], authors: [SNORT_RATES.pubkey], '#d': requested.map(code => `BTC${code}`), since: now() - RATE_POLICY.maxAgeSeconds, limit: RATE_POLICY.maxNostrEvents }], { relays: getRelays(), sources: [], cache: 'network-only', localEcho: false, signal: active.signal, deadline: Date.now() + RATE_POLICY.nostrTimeoutMs })
        if (result.events.length > RATE_POLICY.maxNostrEvents) throw new Error('Rate response limit reached.')
        if (closed) return snapshot()
        const quotes: [string, ExchangeRate][] = []
        for (const event of result.events) {
          const rate = parseSnortRateEvent(event, { now: now() })
          if (!rate || !requested.includes(rate.currency)) continue
          quotes.push([rate.currency, rate])
        }
        accept(quotes)
      } catch { nostrFailed = true }
      if (closed) return snapshot()
      const missing = requested.some(code => !fresh(values.get(code), now()) || values.get(code)?.source === 'Coinbase' && now() - values.get(code).updatedAt >= RATE_POLICY.refreshMs / 1000)
      if (missing || !values.size) {
        try {
          const fallback = await fetchCoinbaseRates({ fetchImpl, signal: active.signal, now })
          if (closed) return snapshot()
          accept(Object.entries(fallback))
          error = null
        } catch { error = 'Live rates unavailable. Original prices and saved estimates remain available.' }
      } else error = nostrFailed && !Object.values(snapshot().rates).some(rate => fresh(rate, now())) ? 'Live rates unavailable.' : null
      if (!closed) onChange(snapshot())
      return snapshot()
    })().finally(() => { inflight = null; active = null })
    return inflight
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  function scheduleNext(delayMs: number) {
    clearTimeout(timer)
    if (closed) return
    timer = setTimeout(() => {
      timer = undefined
      if (closed) return
      void refresh().finally(() => scheduleNext(RATE_POLICY.refreshMs))
    }, delayMs)
    timer.unref?.()
  }
  const initialAt = now()
  const refreshSeconds = RATE_POLICY.refreshMs / 1000
  const cachedFresh = requested.length > 0 && requested.every(code => {
    const rate = values.get(code)
    return !!rate && initialAt - rate.updatedAt < refreshSeconds && rate.updatedAt <= initialAt + 60
  })
  let ready: Promise<RateSnapshot>
  if (cachedFresh) {
    const oldest = Math.min(...requested.map(code => values.get(code)!.updatedAt))
    const remainingMs = Math.max(1000, RATE_POLICY.refreshMs - Math.max(0, (initialAt - oldest) * 1000))
    ready = Promise.resolve(snapshot())
    scheduleNext(remainingMs)
  } else {
    ready = refresh()
    scheduleNext(RATE_POLICY.refreshMs)
  }
  return { ready, refresh, snapshot, close() { closed = true; clearTimeout(timer); active?.abort(); ownedTransport?.close() } }
}

let freshRateTimeFormat: Intl.DateTimeFormat | undefined
let staleRateTimeFormat: Intl.DateTimeFormat | undefined
export function formatRateTime(updatedAt: number, stale: boolean): string {
  const formatter = stale
    ? (staleRateTimeFormat ??= new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }))
    : (freshRateTimeFormat ??= new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }))
  return formatter.format(updatedAt * 1000)
}

function shiftDecimal(value, places) {
  const [coefficient, exponent = '0'] = String(value).toLowerCase().split('e')
  return Number(`${coefficient}e${Number(exponent) + places}`)
}

export function convert(amount: string | number, from: string, to: string, snapshot: RateSnapshot | undefined, { now = seconds() } = {}) {
  const value = numeric(amount), origin = normalizeCurrency(from), currency = normalizeCurrency(to)
  if (value === null || !origin || !currency) return null
  if (origin === currency || value === 0) return { amount: value, currency, approximate: false, source: null, updatedAt: null, stale: false }
  if (origin in unitRates && currency in unitRates) {
    const converted = shiftDecimal(amount, origin === 'BTC' ? 8 : -8)
    return Number.isFinite(converted) ? { amount: converted, currency, approximate: false, source: null, updatedAt: null, stale: false } : null
  }
  const rate = code => code in unitRates ? { value: unitRates[code], source: null, updatedAt: now } : snapshot?.rates?.[code]
  const base = rate(origin), quote = rate(currency)
  if (!usable(base, now) || !usable(quote, now)) return null
  const converted = (value / base.value) * quote.value
  if (!Number.isFinite(converted) || converted < 0 || value > 0 && converted === 0) return null
  const records = [base, quote].filter(record => record.source)
  return { amount: converted, currency, approximate: true, source: [...new Set(records.map(record => record.source))].join(' + '), updatedAt: Math.min(...records.map(record => record.updatedAt)), stale: records.some(record => !fresh(record, now)) }
}

const numberFormatCache = new Map<string, Intl.NumberFormat>()
const currencyDigitsCache = new Map<string, number>()
function cachedNumberFormat(locale: string | string[] | undefined, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  const localeKey = Array.isArray(locale) ? locale.join(',') : (locale ?? '')
  const key = `${localeKey}|${options.style ?? ''}|${options.currency ?? ''}|${options.maximumFractionDigits ?? ''}`
  let formatter = numberFormatCache.get(key)
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, options)
    if (numberFormatCache.size >= 64) numberFormatCache.delete(numberFormatCache.keys().next().value)
    numberFormatCache.set(key, formatter)
  }
  return formatter
}
function currencyBaseDigits(locale: string | string[] | undefined, currency: string): number {
  const localeKey = Array.isArray(locale) ? locale.join(',') : (locale ?? '')
  const key = `${localeKey}|${currency}`
  let digits = currencyDigitsCache.get(key)
  if (digits === undefined) {
    digits = cachedNumberFormat(locale, { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
    if (currencyDigitsCache.size >= 64) currencyDigitsCache.delete(currencyDigitsCache.keys().next().value)
    currencyDigitsCache.set(key, digits)
  }
  return digits
}
function fractionDigits(value) {
  const [coefficient, exponent = '0'] = String(value).toLowerCase().split('e')
  return Math.min(20, Math.max(0, (coefficient.split('.')[1]?.length || 0) - Number(exponent)))
}
function displayAmount(value, currency, locale, original = false) {
  const number = numeric(value)
  if (number === null) return `${String(value).slice(0, 32)} ${currency}`.trim()
  // Preserve high-precision original text instead of rounding through Number.
  if (original && String(value).replace(/[^0-9]/g, '').replace(/^0+/, '').length > 15) return `${value} ${currency}`
  if (currency === 'SATS' || currency === 'BTC' || currency.length !== 3) {
    const many = number === 1 ? '' : 's', digits = original ? fractionDigits(value) : currency === 'BTC' ? 8 : 0
    return `${cachedNumberFormat(locale, { maximumFractionDigits: digits }).format(number)} ${currency === 'SATS' ? 'sat' + many : currency === 'TESTSAT' ? 'test sat' + many : currency}`
  }
  try {
    const baseDigits = currencyBaseDigits(locale, currency)
    const smallDigits = number > 0 && number < 0.01 ? Math.min(8, Math.ceil(-Math.log10(number)) + 1) : baseDigits
    return cachedNumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: original ? Math.max(baseDigits, fractionDigits(value)) : Math.max(baseDigits, smallDigits) }).format(number)
  } catch { return `${value} ${currency}` }
}

export function formatWalletAmount(sats: string, { preferredCurrency = DEFAULT_CURRENCY, rates, locale, now = seconds() }: PriceOptions = {}) {
  const currency = normalizeCurrency(preferredCurrency);
  if (currency === 'SATS') return '';
  const converted = convert(sats, 'SATS', currency, rates, { now });
  if (!converted) return '';
  return displayAmount(converted.amount, currency, locale, !converted.approximate) + (converted.stale ? ' · older rate' : '');
}

function listingConversion(price: string | number, currency: string, preferred: string, rates: RateSnapshot | undefined, now: number) {
  if (numeric(price) === 0) return convert(0, preferred, preferred, rates, { now })
  return currency === 'TESTSAT' ? null : convert(price, currency, preferred, rates, { now })
}

/** Compare the numeric estimates once per listing; only visible cards need formatted prices. */
export function sortByPrice<T extends PriceListing>(listings: T[], { preferredCurrency = DEFAULT_CURRENCY, rates, now = seconds() }: PriceOptions = {}): T[] {
  const preferred = normalizeCurrency(preferredCurrency) || DEFAULT_CURRENCY
  const rows = listings.map(listing => ({
    listing,
    amount: listingConversion(listing.price, normalizeCurrency(listing.currency), preferred, rates, now)?.amount ?? null,
  }))
  return rows.sort((a, b) => {
    if (a.amount !== null && b.amount !== null) return a.amount - b.amount
    if (a.amount !== null) return -1
    if (b.amount !== null) return 1
    return (a.listing.currency || '').localeCompare(b.listing.currency || '')
      || (numeric(a.listing.price) ?? Infinity) - (numeric(b.listing.price) ?? Infinity)
  }).map(row => row.listing)
}

export function formatPrice(listing: PriceListing, { preferredCurrency = DEFAULT_CURRENCY, rates, locale, now = seconds() }: PriceOptions = {}) {
  const currency = normalizeCurrency(listing.currency), preferred = normalizeCurrency(preferredCurrency) || DEFAULT_CURRENCY
  const blank = { primary: 'Negotiable', original: null, approximate: false, source: null, updatedAt: null, converted: null, stale: false, currency }
  if (listing.price === '' || listing.price == null) return blank
  const conversion = listingConversion(listing.price, currency, preferred, rates, now)
  if (conversion?.amount === 0 && numeric(listing.price) === 0) return { ...blank, primary: 'Free', converted: 0, currency: preferred }
  const original = displayAmount(listing.price, currency, locale, true)
  if (!conversion) return { ...blank, primary: original }
  const changed = currency !== preferred
  return { primary: `${changed ? displayAmount(conversion.amount, preferred, locale, !conversion.approximate) : original}`, original: changed ? original : null,
    approximate: conversion.approximate, source: conversion.source, updatedAt: conversion.updatedAt, converted: conversion.amount, stale: conversion.stale, currency: preferred }
}

/** A price as people type it: `18,50` and `1 200` are fine. Listings carry plain decimals. */
export function typedPrice(text:string):string {
  const value=text.replace(/\s/g,''), comma=value.indexOf(',');
  if(comma<0)return value;
  const whole=value.slice(0,comma), rest=value.slice(comma+1);
  // `1,200` means a thousand to some and one to others, so ask instead of guessing.
  if(/[.,]/.test(rest)||whole.includes('.')||rest.length===3&&whole!=='0')throw new Error('Write the price like 1200 or 18.50.');
  return `${whole}.${rest}`;
}
