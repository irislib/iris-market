import { npubEncode } from 'nostr-tools/nip19'
import { listingURL, profileURL } from './routes.ts'

export const MARKET_ORIGIN = 'https://market.iris.to'
export const MARKET_URL = `${MARKET_ORIGIN}/`
export const DOWNLOADS_ORIGIN = 'https://getmarket.iris.to'
export const DOWNLOADS_URL = `${DOWNLOADS_ORIGIN}/`

export const MARKET_TITLE = 'Iris Market — Buy and sell goods and services'
export const MARKET_DESCRIPTION =
  'Browse offers and requests, message sellers privately, and arrange pickup, delivery, or protected payments on Iris Market. No sign-up needed to browse.'
export const DEFAULT_OG_IMAGE = `${MARKET_ORIGIN}/og-image.png`
export const DEFAULT_OG_IMAGE_ALT = 'Iris Market — Buy and sell goods, services, and local offers'

export const INDEX_ROBOTS = 'index, follow, max-image-preview:large'
export const NOINDEX_ROBOTS = 'noindex'
export const NOINDEX_FOLLOW_ROBOTS = 'noindex, follow'

const NON_ISO_CURRENCIES = new Set(['BTC', 'SATS', 'SAT', 'XBT', 'TESTSAT'])

export type PageMeta = {
  title?: string
  description: string
  canonical?: string
  robots?: string
  ogType?: 'website' | 'profile' | 'product'
  ogTitle?: string
  ogDescription?: string
  ogUrl?: string
  ogImage?: string
  ogImageAlt?: string
  twitterCard?: 'summary_large_image' | 'summary'
  jsonLd?: Record<string, unknown> | null
}

/** Strip simple Markdown syntax and control characters for concise meta descriptions. */
export function cleanSeoText(value: unknown, limit = 200): string {
  if (typeof value !== 'string') return ''
  const stripped = value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/[^\s"'<>()]+/gi, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/[*_`~>]+/g, ' ')
    .replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return Array.from(stripped).slice(0, limit).join('')
}

export function isIsoFiatCurrency(currency: unknown): boolean {
  if (typeof currency !== 'string') return false
  const code = currency.trim().toUpperCase()
  return /^[A-Z]{3}$/.test(code) && !NON_ISO_CURRENCIES.has(code)
}

export function homeJsonLd(): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': `${MARKET_ORIGIN}/#website`,
        name: 'Iris Market',
        alternateName: 'market.iris.to',
        url: MARKET_URL,
        inLanguage: 'en',
        description: MARKET_DESCRIPTION,
        publisher: { '@id': `${MARKET_ORIGIN}/#organization` },
        potentialAction: {
          '@type': 'SearchAction',
          target: {
            '@type': 'EntryPoint',
            urlTemplate: `${MARKET_ORIGIN}/search?q={search_term_string}`,
          },
          'query-input': 'required name=search_term_string',
        },
      },
      {
        '@type': 'Organization',
        '@id': `${MARKET_ORIGIN}/#organization`,
        name: 'Iris Market',
        url: MARKET_URL,
        logo: {
          '@type': 'ImageObject',
          url: `${MARKET_ORIGIN}/pwa-icon-512.png`,
          width: 512,
          height: 512,
        },
        sameAs: [
          DOWNLOADS_URL,
          'https://github.com/irislib/iris-market',
          'https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-market',
        ],
      },
      {
        '@type': 'WebApplication',
        '@id': `${MARKET_ORIGIN}/#app`,
        name: 'Iris Market',
        url: MARKET_URL,
        applicationCategory: 'ShoppingApplication',
        operatingSystem: 'Web',
        browserRequirements: 'Requires a modern web browser',
        inLanguage: 'en',
        image: DEFAULT_OG_IMAGE,
        description: MARKET_DESCRIPTION,
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
        },
        publisher: { '@id': `${MARKET_ORIGIN}/#organization` },
      },
    ],
  }
}

export const HOME_META: PageMeta = {
  title: MARKET_TITLE,
  description: MARKET_DESCRIPTION,
  canonical: MARKET_URL,
  robots: INDEX_ROBOTS,
  ogType: 'website',
  ogTitle: MARKET_TITLE,
  ogDescription: MARKET_DESCRIPTION,
  ogUrl: MARKET_URL,
  ogImage: DEFAULT_OG_IMAGE,
  ogImageAlt: DEFAULT_OG_IMAGE_ALT,
  twitterCard: 'summary_large_image',
  jsonLd: homeJsonLd(),
}

export function buildListingPageMeta(input: {
  id: string
  author: string
  title: string
  description?: string
  price?: string | number
  currency?: string
  location?: string
  category?: string
  imageUrl?: string | null
  side?: 'offer' | 'request'
  expiration?: number | null
  sellerName?: string
  preview?: boolean
}): PageMeta {
  const titleText = cleanSeoText(input.title, 120) || 'Listing'
  const rawPrice = input.price != null ? String(input.price).trim() : ''
  const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : ''
  const validPrice = /^\d+(?:\.\d+)?$/.test(rawPrice) ? rawPrice : ''
  const priceLabel = validPrice ? (currency ? `${validPrice} ${currency}` : validPrice) : ''
  const isRequest = input.side === 'request'
  const titleParts = [isRequest ? `Wanted: ${titleText}` : titleText]
  if (priceLabel) titleParts.push(priceLabel)
  const fullTitle = `${titleParts.join(' · ')} · Iris Market`

  const location = cleanSeoText(input.location, 80)
  const seller = cleanSeoText(input.sellerName, 80)
  const prefix = [location, seller ? `by ${seller}` : ''].filter(Boolean).join(' · ')
  const summary = cleanSeoText(input.description, 200)
  const fallbackDesc = prefix ? `${titleText} (${prefix}) on Iris Market.` : `${titleText} on Iris Market.`
  const description = summary
    ? cleanSeoText(prefix ? `${prefix} — ${summary}` : summary, 200)
    : cleanSeoText(fallbackDesc, 200)

  let canonical = ''
  try {
    canonical = listingURL(input.id, MARKET_URL)
  } catch {
    canonical = ''
  }

  let sellerUrl = ''
  try {
    if (/^[0-9a-f]{64}$/.test(input.author)) sellerUrl = profileURL(input.author, MARKET_URL)
  } catch {
    sellerUrl = ''
  }

  const image = typeof input.imageUrl === 'string' && input.imageUrl.startsWith('https://') ? input.imageUrl : ''
  const sellerNode = seller || sellerUrl
    ? { '@type': 'Person', ...(seller ? { name: seller } : {}), ...(sellerUrl ? { url: sellerUrl } : {}) }
    : undefined

  let jsonLd: Record<string, unknown> | null = null
  if (canonical && !input.preview) {
    if (isRequest) {
      jsonLd = {
        '@context': 'https://schema.org',
        '@type': 'WebPage',
        name: titleText,
        description,
        url: canonical,
        mainEntity: {
          '@type': 'Demand',
          name: titleText,
          description,
          ...(sellerNode ? { seller: sellerNode } : {}),
          ...(location ? { areaServed: location } : {}),
        },
      }
    } else {
      const offer: Record<string, unknown> = {
        '@type': 'Offer',
        url: canonical,
        availability: 'https://schema.org/InStock',
        ...(validPrice && isIsoFiatCurrency(currency) ? { price: validPrice, priceCurrency: currency } : {}),
        ...(input.expiration && Number.isSafeInteger(input.expiration)
          ? { priceValidUntil: new Date(input.expiration * 1000).toISOString().slice(0, 10) }
          : {}),
        ...(sellerNode ? { seller: sellerNode } : {}),
      }
      jsonLd = {
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: titleText,
        description,
        url: canonical,
        ...(image ? { image: [image] } : {}),
        ...(input.category && input.category !== 'Other' ? { category: cleanSeoText(input.category, 60) } : {}),
        offers: offer,
      }
    }
  }

  return {
    title: fullTitle,
    description,
    canonical: input.preview ? '' : canonical,
    robots: input.preview ? NOINDEX_ROBOTS : INDEX_ROBOTS,
    ogType: !isRequest && validPrice ? 'product' : 'website',
    ogTitle: fullTitle,
    ogDescription: description,
    ogUrl: canonical || MARKET_URL,
    ogImage: image || DEFAULT_OG_IMAGE,
    ogImageAlt: image ? `${titleText} on Iris Market` : DEFAULT_OG_IMAGE_ALT,
    twitterCard: 'summary_large_image',
    jsonLd,
  }
}

export function buildProfilePageMeta(input: {
  pubkey: string
  name?: string
  about?: string
  pictureUrl?: string | null
  website?: string | null
  preview?: boolean
}): PageMeta {
  const validKey = /^[0-9a-f]{64}$/.test(input.pubkey)
  const npub = validKey ? npubEncode(input.pubkey) : ''
  const displayName = cleanSeoText(input.name, 80) || (npub ? `${npub.slice(0, 12)}…` : 'Profile')
  const title = `${displayName} · Iris Market`
  const about = cleanSeoText(input.about, 200)
  const description = about || `Browse listings by ${displayName} on Iris Market.`
  const canonical = validKey && !input.preview ? `${MARKET_ORIGIN}/${npub}` : ''
  const image = typeof input.pictureUrl === 'string' && input.pictureUrl.startsWith('https://') ? input.pictureUrl : ''
  const website = typeof input.website === 'string' && input.website.startsWith('https://') ? input.website : ''

  const jsonLd: Record<string, unknown> | null = canonical
    ? {
        '@context': 'https://schema.org',
        '@type': 'ProfilePage',
        url: canonical,
        mainEntity: {
          '@type': 'Person',
          name: displayName,
          url: canonical,
          ...(about ? { description: about } : {}),
          ...(image ? { image } : {}),
          ...(website ? { sameAs: [website] } : {}),
        },
      }
    : null

  return {
    title,
    description,
    canonical,
    robots: input.preview ? NOINDEX_ROBOTS : INDEX_ROBOTS,
    ogType: 'profile',
    ogTitle: title,
    ogDescription: description,
    ogUrl: canonical || MARKET_URL,
    ogImage: image || DEFAULT_OG_IMAGE,
    ogImageAlt: image ? `${displayName} on Iris Market` : DEFAULT_OG_IMAGE_ALT,
    twitterCard: image ? 'summary' : 'summary_large_image',
    jsonLd,
  }
}

function upsertMeta(doc: Document, attr: 'name' | 'property', key: string, content: string): void {
  const existing = [...doc.head.querySelectorAll(`meta[${attr}="${key}"]`)]
  const el = existing[0] ?? doc.createElement('meta')
  el.setAttribute(attr, key)
  el.setAttribute('content', content)
  if (!el.parentNode) doc.head.appendChild(el)
  for (let i = 1; i < existing.length; i++) existing[i].remove()
}

function removeMeta(doc: Document, attr: 'name' | 'property', key: string): void {
  for (const el of [...doc.head.querySelectorAll(`meta[${attr}="${key}"]`)]) el.remove()
}

function upsertCanonical(doc: Document, href: string): void {
  const existing = [...doc.head.querySelectorAll('link[rel="canonical"]')]
  if (!href) {
    for (const el of existing) el.remove()
    return
  }
  const el = existing[0] ?? doc.createElement('link')
  el.setAttribute('rel', 'canonical')
  el.setAttribute('href', href)
  if (!el.parentNode) doc.head.appendChild(el)
  for (let i = 1; i < existing.length; i++) existing[i].remove()
}

function syncJsonLd(doc: Document, data: Record<string, unknown> | null): void {
  const existing = [...doc.head.querySelectorAll('script[type="application/ld+json"]')]
  if (!data) {
    for (const el of existing) el.remove()
    return
  }
  const el = existing[0] ?? doc.createElement('script')
  el.setAttribute('type', 'application/ld+json')
  el.textContent = JSON.stringify(data).replaceAll('<', '\\u003c')
  if (!el.parentNode) doc.head.appendChild(el)
  for (let i = 1; i < existing.length; i++) existing[i].remove()
}

export function applyPageMeta(
  meta: PageMeta,
  doc: Document | undefined = typeof document === 'undefined' ? undefined : document,
): void {
  if (!doc?.head) return
  if (meta.title) doc.title = meta.title
  upsertMeta(doc, 'name', 'description', meta.description)
  if (meta.robots !== undefined) {
    if (meta.robots) upsertMeta(doc, 'name', 'robots', meta.robots)
    else removeMeta(doc, 'name', 'robots')
  }
  if (meta.canonical !== undefined) upsertCanonical(doc, meta.canonical)
  if (meta.ogType) upsertMeta(doc, 'property', 'og:type', meta.ogType)
  if (meta.ogTitle) {
    upsertMeta(doc, 'property', 'og:title', meta.ogTitle)
    upsertMeta(doc, 'name', 'twitter:title', meta.ogTitle)
  }
  const ogDesc = meta.ogDescription ?? meta.description
  upsertMeta(doc, 'property', 'og:description', ogDesc)
  upsertMeta(doc, 'name', 'twitter:description', ogDesc)
  if (meta.ogUrl) upsertMeta(doc, 'property', 'og:url', meta.ogUrl)
  if (meta.ogImage) {
    upsertMeta(doc, 'property', 'og:image', meta.ogImage)
    upsertMeta(doc, 'name', 'twitter:image', meta.ogImage)
  }
  if (meta.ogImageAlt) {
    upsertMeta(doc, 'property', 'og:image:alt', meta.ogImageAlt)
    upsertMeta(doc, 'name', 'twitter:image:alt', meta.ogImageAlt)
  }
  if (meta.twitterCard) upsertMeta(doc, 'name', 'twitter:card', meta.twitterCard)
  if (meta.jsonLd !== undefined) syncJsonLd(doc, meta.jsonLd)
}
