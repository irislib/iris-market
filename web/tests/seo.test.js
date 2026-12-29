import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { npubEncode } from 'nostr-tools/nip19'
import {
  DEFAULT_OG_IMAGE,
  HOME_META,
  INDEX_ROBOTS,
  MARKET_DESCRIPTION,
  MARKET_ORIGIN,
  MARKET_URL,
  NOINDEX_FOLLOW_ROBOTS,
  NOINDEX_ROBOTS,
  applyPageMeta,
  buildListingPageMeta,
  buildProfilePageMeta,
  cleanSeoText,
} from '../src/seo.ts'

function createFakeDocument() {
  const head = {
    children: [],
    appendChild(el) {
      el.parentNode = head
      head.children.push(el)
      return el
    },
    querySelectorAll(selector) {
      const m = /^(meta|link|script)\[([a-z]+)="([^"]+)"\]$/.exec(selector)
      if (!m) return []
      const [, tag, attr, val] = m
      return head.children.filter((el) => el.tagName === tag && el.attrs.get(attr) === val)
    },
  }
  const createElement = (tagName) => ({
    tagName,
    attrs: new Map(),
    textContent: '',
    parentNode: null,
    setAttribute(name, value) {
      this.attrs.set(name, value)
    },
    getAttribute(name) {
      return this.attrs.get(name) ?? null
    },
    remove() {
      const i = head.children.indexOf(this)
      if (i >= 0) head.children.splice(i, 1)
      this.parentNode = null
    },
  })
  return {
    doc: { title: '', head, createElement },
    head,
  }
}

test('cleanSeoText strips Markdown syntax, inline URLs, and control characters', () => {
  assert.equal(
    cleanSeoText('# **Mountain Bike**\n\nCheck [specs](https://example.com) and https://cdn.example/pic.jpg!', 120),
    'Mountain Bike Check specs and',
  )
})

test('applyPageMeta updates title, canonical, robots, social tags, and JSON-LD without duplicates', () => {
  const { doc, head } = createFakeDocument()

  // Seed duplicate tags to verify deduplication.
  for (let i = 0; i < 2; i++) {
    const c = doc.createElement('link')
    c.setAttribute('rel', 'canonical')
    c.setAttribute('href', 'https://market.iris.to/stale')
    head.appendChild(c)
    const d = doc.createElement('meta')
    d.setAttribute('name', 'description')
    d.setAttribute('content', 'stale')
    head.appendChild(d)
    const ld = doc.createElement('script')
    ld.setAttribute('type', 'application/ld+json')
    ld.textContent = '{}'
    head.appendChild(ld)
  }

  applyPageMeta(HOME_META, doc)
  assert.equal(doc.title, HOME_META.title)
  assert.equal(head.querySelectorAll('link[rel="canonical"]').length, 1)
  assert.equal(head.querySelectorAll('link[rel="canonical"]')[0].getAttribute('href'), MARKET_URL)
  assert.equal(head.querySelectorAll('meta[name="robots"]')[0].getAttribute('content'), INDEX_ROBOTS)
  assert.equal(head.querySelectorAll('meta[property="og:image"]')[0].getAttribute('content'), DEFAULT_OG_IMAGE)
  assert.equal(head.querySelectorAll('script[type="application/ld+json"]').length, 1)
  const homeGraph = JSON.parse(head.querySelectorAll('script[type="application/ld+json"]')[0].textContent)
  assert.equal(homeGraph['@graph'][0]['@type'], 'WebSite')
  assert.equal(homeGraph['@graph'][0].potentialAction['@type'], 'SearchAction')

  // Utility / search route removes canonical and JSON-LD and applies noindex.
  applyPageMeta(
    {
      title: 'bike · Search · Iris Market',
      description: MARKET_DESCRIPTION,
      canonical: '',
      robots: NOINDEX_FOLLOW_ROBOTS,
      jsonLd: null,
    },
    doc,
  )
  assert.equal(head.querySelectorAll('link[rel="canonical"]').length, 0)
  assert.equal(head.querySelectorAll('meta[name="robots"]')[0].getAttribute('content'), NOINDEX_FOLLOW_ROBOTS)
  assert.equal(head.querySelectorAll('script[type="application/ld+json"]').length, 0)

  // Listing route emits Product + Offer JSON-LD with escaped HTML.
  const pk = 'ab'.repeat(32)
  const listingMeta = buildListingPageMeta({
    id: `${pk}:oak-desk`,
    author: pk,
    title: 'Oak </script> Desk',
    description: 'Solid oak desk in Helsinki.',
    price: '250',
    currency: 'EUR',
    location: 'Helsinki',
    category: 'Furniture',
    imageUrl: 'https://cdn.example/desk.jpg',
    side: 'offer',
    expiration: 1_800_000_000,
    sellerName: 'Woodshop',
  })
  applyPageMeta(listingMeta, doc)
  assert.equal(head.querySelectorAll('link[rel="canonical"]')[0].getAttribute('href'), `${MARKET_ORIGIN}/${npubEncode(pk)}/oak-desk`)
  assert.equal(head.querySelectorAll('meta[property="og:type"]')[0].getAttribute('content'), 'product')
  const rawJsonLd = head.querySelectorAll('script[type="application/ld+json"]')[0].textContent
  assert.ok(!rawJsonLd.includes('</script>'))
  const parsed = JSON.parse(rawJsonLd)
  assert.equal(parsed['@type'], 'Product')
  assert.equal(parsed.offers.price, '250')
  assert.equal(parsed.offers.priceCurrency, 'EUR')
  assert.equal(parsed.offers.seller.name, 'Woodshop')

  // Buy request emits Demand JSON-LD, and preview mode forces noindex without canonical/JSON-LD.
  const requestMeta = buildListingPageMeta({
    id: `${pk}:need-bike`,
    author: pk,
    title: 'Cargo Bike',
    side: 'request',
    location: 'Tampere',
  })
  assert.equal(requestMeta.title, 'Wanted: Cargo Bike · Iris Market')
  assert.equal(requestMeta.jsonLd?.['@type'], 'WebPage')
  assert.equal(requestMeta.jsonLd?.mainEntity?.['@type'], 'Demand')

  const previewListingMeta = buildListingPageMeta({
    id: `${pk}:oak-desk`,
    author: pk,
    title: 'Sample Desk',
    preview: true,
  })
  assert.equal(previewListingMeta.robots, NOINDEX_ROBOTS)
  assert.equal(previewListingMeta.canonical, '')
  assert.equal(previewListingMeta.jsonLd, null)

  // Profile route emits ProfilePage + Person JSON-LD.
  const profileMeta = buildProfilePageMeta({
    pubkey: pk,
    name: 'Woodshop',
    about: 'Handmade **furniture** in Finland.',
    pictureUrl: 'https://cdn.example/avatar.jpg',
    website: 'https://woodshop.example',
  })
  assert.equal(profileMeta.canonical, `${MARKET_ORIGIN}/${npubEncode(pk)}`)
  assert.equal(profileMeta.ogType, 'profile')
  assert.equal(profileMeta.description, 'Handmade furniture in Finland.')
  assert.equal(profileMeta.jsonLd?.['@type'], 'ProfilePage')
  assert.deepEqual(profileMeta.jsonLd?.mainEntity?.sameAs, ['https://woodshop.example'])
})

test('web and download site HTML include canonical, OG/Twitter, JSON-LD, and clean noscript/404 markup', async () => {
  const webHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8')
  assert.match(webHtml, /<link rel="canonical" href="https:\/\/market\.iris\.to\/">/)
  assert.match(webHtml, /<meta name="robots" content="index, follow, max-image-preview:large">/)
  assert.match(webHtml, /<meta property="og:image" content="https:\/\/market\.iris\.to\/og-image\.png">/)
  assert.match(webHtml, /<script type="application\/ld\+json">/)
  assert.match(webHtml, /<noscript><main class="noscript-page">/)
  assert.ok(!/style="/i.test(webHtml), 'web/index.html must avoid inline styles under strict style-src self CSP')

  const siteHtml = await readFile(new URL('../../site/index.html', import.meta.url), 'utf8')
  assert.match(siteHtml, /<link rel="canonical" href="https:\/\/getmarket\.iris\.to\/">/)
  assert.match(siteHtml, /<meta name="robots" content="index, follow, max-image-preview:large">/)
  assert.match(siteHtml, /<meta property="og:image" content="https:\/\/getmarket\.iris\.to\/og-image\.png">/)
  assert.match(siteHtml, /<meta name="twitter:card" content="summary_large_image">/)
  assert.match(siteHtml, /<script type="application\/ld\+json">/)
  assert.ok(!/style="/i.test(siteHtml), 'site/index.html must avoid inline styles under strict style-src self CSP')

  const site404 = await readFile(new URL('../../site/404.html', import.meta.url), 'utf8')
  assert.match(site404, /<meta name="robots" content="noindex">/)
  assert.ok(!/style="/i.test(site404), 'site/404.html must avoid inline styles under strict style-src self CSP')
})
