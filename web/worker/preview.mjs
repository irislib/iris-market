import { decode as decodeNip19, naddrEncode, npubEncode } from 'nostr-tools/nip19';
import { verifyEvent } from 'nostr-tools/pure';
import mints from '../../shared/mints.json' with {type: 'json'};
import mediaServers from '../../shared/media-servers.json' with {type: 'json'};
import {mediaHosts} from './media-hosts.mjs';
import {photoAddress, servePhoto} from './photo.mjs';

export const MARKET_ORIGIN = 'https://market.iris.to';
export const NOSTR_API_ORIGIN = 'https://api.iris.to';
export const IMGPROXY_ORIGIN = 'https://imgproxy.iris.to';
export const DEFAULT_MARKET_TITLE = 'Iris Market';
export const DEFAULT_MARKET_DESCRIPTION = 'Buy and sell on Iris Market.';
export const DEFAULT_MARKET_IMAGE = `${MARKET_ORIGIN}/pwa-icon-512.png`;

const LISTING_KIND = 30402;
const BITCOIN_KIND = 38383;
const IMGPROXY_KEY_HEX = 'f66233cb160ea07078ff28099bfa3e3e654bc10aa4a745e12176c433d79b8996';
const IMGPROXY_SALT_HEX = '5e608e60945dcd2a787e8465d76ba34149894765061d39287609fb9d776caa0c';

const HEX_64_RE = /^[0-9a-f]{64}$/;
const SIG_128_RE = /^[0-9a-f]{128}$/;
const BOT_UA_RE =
  /bot|crawl|spider|slurp|facebookexternalhit|facebot|twitterbot|discordbot|telegrambot|slackbot|whatsapp|signal|linkedinbot|embedly|vkshare|pinterest|applebot|googlebot|bingbot|duckduckbot|yandex|baiduspider|mastodon|misskey|pleroma|nostr|curl|wget|httpie|undici|node-fetch|python-requests|go-http-client|cfnetwork|preview|unfurl|meta-externalagent|oai-searchbot|claudebot|gptbot/i;

const textEncoder = new TextEncoder();
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

let cachedImgProxyKey;
let cachedImgProxySalt;

export function isInteractiveBrowserNavigation(headers) {
  const mode = headers?.get?.('sec-fetch-mode')?.toLowerCase();
  if (mode !== 'navigate') return false;
  const ua = headers?.get?.('user-agent') ?? '';
  if (!ua || BOT_UA_RE.test(ua)) return false;
  return true;
}

export function cleanSingleLine(value, limit = 200) {
  if (typeof value !== 'string') return '';
  return Array.from(
    value
      .replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, limit)
    .join('');
}

function escapeHtmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeHttpsUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '';
  return parsed.toString();
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(new ArrayBuffer(hex.length >> 1));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function urlSafeBase64(bytes) {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      BASE64URL_ALPHABET[(n >> 18) & 63] +
      BASE64URL_ALPHABET[(n >> 12) & 63] +
      BASE64URL_ALPHABET[(n >> 6) & 63] +
      BASE64URL_ALPHABET[n & 63];
  }
  if (i < bytes.length) {
    const b0 = bytes[i];
    if (i + 1 < bytes.length) {
      const b1 = bytes[i + 1];
      out +=
        BASE64URL_ALPHABET[b0 >> 2] +
        BASE64URL_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)] +
        BASE64URL_ALPHABET[(b1 & 15) << 2];
    } else {
      out += BASE64URL_ALPHABET[b0 >> 2] + BASE64URL_ALPHABET[(b0 & 3) << 4];
    }
  }
  return out;
}

export async function signImgProxyUrl(rawUrl, { width = 1200, height = 0, square = false } = {}) {
  const safe = sanitizeHttpsUrl(rawUrl);
  if (!safe) return '';
  if (safe.startsWith(`${IMGPROXY_ORIGIN}/`)) return safe;

  const w = Math.max(1, Math.min(1600, Math.round(width)));
  const h = height ? Math.max(1, Math.min(1600, Math.round(height))) : 0;
  const resize = square && h > 0 ? `rs:fill:${w}:${h}` : `rs:fit:${w}:${h}`;
  const path = `/${resize}/${urlSafeBase64(textEncoder.encode(safe))}.jpg`;

  try {
    if (!cachedImgProxySalt) cachedImgProxySalt = hexToBytes(IMGPROXY_SALT_HEX);
    if (!cachedImgProxyKey) {
      cachedImgProxyKey = crypto.subtle
        .importKey('raw', hexToBytes(IMGPROXY_KEY_HEX), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
        .catch((err) => {
          cachedImgProxyKey = undefined;
          throw err;
        });
    }
    const pathBytes = textEncoder.encode(path);
    const payload = new Uint8Array(new ArrayBuffer(cachedImgProxySalt.length + pathBytes.length));
    payload.set(cachedImgProxySalt, 0);
    payload.set(pathBytes, cachedImgProxySalt.length);
    const key = await cachedImgProxyKey;
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, payload));
    return `${IMGPROXY_ORIGIN}/${urlSafeBase64(sig)}${path}`;
  } catch {
    return '';
  }
}

function decodePubkeySegment(raw) {
  const lower = raw.toLowerCase();
  if (!lower.startsWith('npub1') && !lower.startsWith('nprofile1')) return null;
  try {
    const decoded = decodeNip19(lower);
    if (decoded.type === 'npub' && HEX_64_RE.test(decoded.data)) return decoded.data;
    if (decoded.type === 'nprofile' && HEX_64_RE.test(decoded.data?.pubkey)) return decoded.data.pubkey;
  } catch {
    return null;
  }
  return null;
}

export function parseMarketPreviewRoute(pathname) {
  const rawSegments = pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  if (rawSegments.length === 0 || rawSegments.length > 2) return null;

  let parts;
  try {
    parts = rawSegments.map(decodeURIComponent);
  } catch {
    return null;
  }

  if (parts.length === 1 && parts[0].toLowerCase().startsWith('naddr1')) {
    try {
      const decoded = decodeNip19(parts[0].toLowerCase());
      if (
        decoded.type === 'naddr' &&
        (decoded.data?.kind === LISTING_KIND || decoded.data?.kind === BITCOIN_KIND) &&
        HEX_64_RE.test(decoded.data?.pubkey) &&
        typeof decoded.data?.identifier === 'string' &&
        decoded.data.identifier.length > 0 &&
        textEncoder.encode(decoded.data.identifier).length <= 160
      ) {
        return {
          kind: 'listing',
          eventKind: decoded.data.kind,
          pubkey: decoded.data.pubkey,
          dTag: decoded.data.identifier,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  const pubkey = decodePubkeySegment(parts[0]);
  if (!pubkey) return null;

  if (parts.length === 1) {
    return { kind: 'profile', pubkey };
  }

  const dTag = parts[1];
  if (dTag.length > 0 && textEncoder.encode(dTag).length <= 160) {
    return {
      kind: 'listing',
      eventKind: LISTING_KIND,
      pubkey,
      dTag,
    };
  }
  return null;
}

export function buildDefaultMarketPreviewMeta({
  status = 200,
  robots = '',
  canonical = '',
  cacheMaxAge = 120,
} = {}) {
  return {
    siteName: DEFAULT_MARKET_TITLE,
    title: DEFAULT_MARKET_TITLE,
    description: DEFAULT_MARKET_DESCRIPTION,
    canonical,
    ogUrl: canonical || `${MARKET_ORIGIN}/`,
    ogType: 'website',
    robots,
    image: DEFAULT_MARKET_IMAGE,
    imageAlt: DEFAULT_MARKET_TITLE,
    twitterCard: 'summary',
    status,
    cacheMaxAge,
  };
}

function verifyCandidateEvent(raw, { expectedKind, expectedPubkey, nowSec }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Number.isSafeInteger(raw.kind) || raw.kind < 0 || raw.kind > 65_535) return null;
  if (expectedKind !== undefined && raw.kind !== expectedKind) return null;
  if (typeof raw.id !== 'string' || !HEX_64_RE.test(raw.id)) return null;
  if (typeof raw.pubkey !== 'string' || !HEX_64_RE.test(raw.pubkey)) return null;
  if (expectedPubkey !== undefined && raw.pubkey !== expectedPubkey) return null;
  if (typeof raw.sig !== 'string' || !SIG_128_RE.test(raw.sig)) return null;
  if (typeof raw.content !== 'string' || raw.content.length > 64 * 1024) return null;
  if (!Number.isSafeInteger(raw.created_at) || raw.created_at < 0 || raw.created_at > nowSec + 900) {
    return null;
  }
  if (!Array.isArray(raw.tags) || raw.tags.length > 500) return null;
  const event = {
    id: raw.id,
    pubkey: raw.pubkey,
    created_at: raw.created_at,
    kind: raw.kind,
    tags: raw.tags,
    content: raw.content,
    sig: raw.sig,
  };
  try {
    return verifyEvent(event) ? event : null;
  } catch {
    return null;
  }
}

function getTag(event, name) {
  for (const tag of event.tags) {
    if (Array.isArray(tag) && tag[0] === name && typeof tag[1] === 'string') return tag;
  }
  return null;
}

function parseProfile(event) {
  if (!event || event.kind !== 0 || typeof event.content !== 'string') return null;
  try {
    const parsed = JSON.parse(event.content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return {
      name: typeof parsed.name === 'string' ? cleanSingleLine(parsed.name, 80) : '',
      displayName: typeof parsed.display_name === 'string' ? cleanSingleLine(parsed.display_name, 80) : '',
      about: typeof parsed.about === 'string' ? cleanSingleLine(parsed.about, 220) : '',
      picture: typeof parsed.picture === 'string' ? sanitizeHttpsUrl(parsed.picture) : '',
    };
  } catch {
    return null;
  }
}

export function parseActiveListing(event, nowSec) {
  if (!event || (event.kind !== LISTING_KIND && event.kind !== BITCOIN_KIND)) return null;
  const statusTag = getTag(event, 'status')?.[1];
  if (statusTag && statusTag !== 'active' && statusTag !== 'pending') return null;
  const expRaw = getTag(event, 'expiration')?.[1];
  if (expRaw !== undefined) {
    if (!/^\+?\d+$/.test(expRaw)) return null;
    const exp = Number(expRaw);
    if (!Number.isSafeInteger(exp) || exp <= nowSec) return null;
  }
  const title = cleanSingleLine(getTag(event, 'title')?.[1] ?? '', 120);
  if (!title) return null;

  const priceTag = getTag(event, 'price');
  let priceLabel = '';
  if (priceTag?.[1]) {
    const amount = cleanSingleLine(priceTag[1], 24);
    const currency = cleanSingleLine(priceTag[2] ?? '', 12).toUpperCase();
    if (/^\d+(?:\.\d+)?$/.test(amount)) {
      priceLabel = currency ? `${amount} ${currency}` : amount;
    }
  } else if (event.kind === BITCOIN_KIND) {
    const fiatAmt = cleanSingleLine(getTag(event, 'fa')?.[1] ?? '', 24);
    const fiatCur = cleanSingleLine(getTag(event, 'f')?.[1] ?? '', 12).toUpperCase();
    if (fiatAmt && fiatCur) priceLabel = `${fiatAmt} ${fiatCur}`;
  }

  const rawLocation = cleanSingleLine(getTag(event, 'location')?.[1] ?? '', 80);
  const location = rawLocation && !/^[0-9a-z]{4,12}$/.test(rawLocation) ? rawLocation : '';
  const summary = cleanSingleLine(getTag(event, 'summary')?.[1] ?? event.content ?? '', 200);
  const image = sanitizeHttpsUrl(getTag(event, 'image')?.[1] ?? '');

  return { title, priceLabel, location, summary, image };
}

function canonicalListingUrl(route) {
  if (route.eventKind === BITCOIN_KIND || route.dTag === '.' || route.dTag === '..') {
    const naddr = naddrEncode({
      kind: route.eventKind,
      pubkey: route.pubkey,
      identifier: route.dTag,
    });
    return `${MARKET_ORIGIN}/${naddr}`;
  }
  return `${MARKET_ORIGIN}/${npubEncode(route.pubkey)}/${encodeURIComponent(route.dTag)}`;
}

async function fetchJson(url, { fetchImpl = globalThis.fetch, timeoutMs = 2500, signal } = {}) {
  const reqSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: reqSignal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function resolveMarketLinkPreview(
  route,
  { apiOrigin = NOSTR_API_ORIGIN, fetchImpl = globalThis.fetch, timeoutMs = 2500, now = Date.now, signImage = signImgProxyUrl, signal } = {},
) {
  if (!route) return buildDefaultMarketPreviewMeta();
  const origin = apiOrigin.replace(/\/+$/, '');
  const nowSec = Math.floor(now() / 1000);

  if (route.kind === 'listing') {
    const data = await fetchJson(
      `${origin}/v1/addr/${route.eventKind}/${route.pubkey}/${encodeURIComponent(route.dTag)}`,
      { fetchImpl, timeoutMs, signal },
    );
    if (!data) return buildDefaultMarketPreviewMeta({ cacheMaxAge: 15 });
    if (data.allowed !== true) return buildDefaultMarketPreviewMeta();

    const event = verifyCandidateEvent(data.event, {
      expectedKind: route.eventKind,
      expectedPubkey: route.pubkey,
      nowSec,
    });
    const listing = parseActiveListing(event, nowSec);
    if (!listing) return buildDefaultMarketPreviewMeta();

    const profileEv = verifyCandidateEvent(data.profile, {
      expectedKind: 0,
      expectedPubkey: route.pubkey,
      nowSec,
    });
    const profile = parseProfile(profileEv);
    const seller = profile?.displayName || profile?.name || '';

    const titleParts = [listing.title];
    if (listing.priceLabel) titleParts.push(listing.priceLabel);
    const title = `${titleParts.join(' · ')} · Iris Market`;

    const descPrefix = [listing.location, seller ? `by ${seller}` : ''].filter(Boolean).join(' · ');
    const fallbackDesc = descPrefix ? `${listing.title} (${descPrefix}) on Iris Market.` : `${listing.title} on Iris Market.`;
    const description = listing.summary
      ? cleanSingleLine(descPrefix ? `${descPrefix} — ${listing.summary}` : listing.summary, 200)
      : cleanSingleLine(fallbackDesc, 200);

    let image = DEFAULT_MARKET_IMAGE;
    let twitterCard = 'summary';
    if (listing.image) {
      const proxied = await signImage(listing.image, { width: 1200 }).catch(() => '');
      if (proxied) {
        image = proxied;
        twitterCard = 'summary_large_image';
      }
    } else if (profile?.picture) {
      const proxied = await signImage(profile.picture, { width: 512, height: 512, square: true }).catch(() => '');
      if (proxied) image = proxied;
    }

    const canonical = canonicalListingUrl(route);
    return {
      siteName: DEFAULT_MARKET_TITLE,
      title,
      description,
      canonical,
      ogUrl: canonical,
      ogType: 'website',
      robots: 'index, follow',
      image,
      imageAlt: `${listing.title} on Iris Market`,
      twitterCard,
      status: 200,
      cacheMaxAge: 300,
    };
  }

  // Profile route: /<npub>
  const data = await fetchJson(
    `${origin}/v1/author/${route.pubkey}/events?kind=${LISTING_KIND}&limit=24`,
    { fetchImpl, timeoutMs, signal },
  );
  if (!data) return buildDefaultMarketPreviewMeta({ cacheMaxAge: 15 });
  if (data.allowed !== true) return buildDefaultMarketPreviewMeta();

  const profileEv = verifyCandidateEvent(data.profile, {
    expectedKind: 0,
    expectedPubkey: route.pubkey,
    nowSec,
  });
  const profile = parseProfile(profileEv);

  let activeCount = 0;
  if (Array.isArray(data.events)) {
    for (const raw of data.events) {
      const verified = verifyCandidateEvent(raw, {
        expectedKind: LISTING_KIND,
        expectedPubkey: route.pubkey,
        nowSec,
      });
      if (parseActiveListing(verified, nowSec)) activeCount++;
    }
  }
  if (!profile && activeCount === 0) return buildDefaultMarketPreviewMeta();

  const npub = npubEncode(route.pubkey);
  const displayName = profile?.displayName || profile?.name || `${npub.slice(0, 12)}…`;
  const fallbackDesc =
    activeCount > 0
      ? `${activeCount} active ${activeCount === 1 ? 'listing' : 'listings'} by ${displayName} on Iris Market.`
      : `${displayName} on Iris Market.`;
  const description = profile?.about || fallbackDesc;

  let image = DEFAULT_MARKET_IMAGE;
  if (profile?.picture) {
    const proxied = await signImage(profile.picture, { width: 512, height: 512, square: true }).catch(() => '');
    if (proxied) image = proxied;
  }

  const canonical = `${MARKET_ORIGIN}/${npub}`;
  return {
    siteName: DEFAULT_MARKET_TITLE,
    title: `${displayName} · Iris Market`,
    description,
    canonical,
    ogUrl: canonical,
    ogType: 'profile',
    robots: 'index, follow',
    image,
    imageAlt: `${displayName} on Iris Market`,
    twitterCard: 'summary',
    status: 200,
    cacheMaxAge: 300,
  };
}

export function buildMissingHeadTagsHtml(meta, seen = new Set()) {
  const tags = [];
  if (meta.description && !seen.has('name:description')) {
    tags.push(`<meta name="description" content="${escapeHtmlAttr(meta.description)}">`);
  }
  if (meta.robots && !seen.has('name:robots')) {
    tags.push(`<meta name="robots" content="${escapeHtmlAttr(meta.robots)}">`);
  }
  if (meta.canonical && !seen.has('link:canonical')) {
    tags.push(`<link rel="canonical" href="${escapeHtmlAttr(meta.canonical)}">`);
  }
  for (const [prop, val] of [
    ['og:site_name', meta.siteName],
    ['og:type', meta.ogType],
    ['og:title', meta.title],
    ['og:description', meta.description],
    ['og:url', meta.ogUrl || meta.canonical],
    ['og:image', meta.image],
    ['og:image:alt', meta.image ? meta.imageAlt : ''],
  ]) {
    if (val && !seen.has(`property:${prop}`)) {
      tags.push(`<meta property="${prop}" content="${escapeHtmlAttr(val)}">`);
    }
  }
  for (const [name, val] of [
    ['twitter:card', meta.twitterCard],
    ['twitter:title', meta.title],
    ['twitter:description', meta.description],
    ['twitter:image', meta.image],
    ['twitter:image:alt', meta.image ? meta.imageAlt : ''],
  ]) {
    if (val && !seen.has(`name:${name}`)) {
      tags.push(`<meta name="${name}" content="${escapeHtmlAttr(val)}">`);
    }
  }
  return tags.join('');
}

export async function rewriteMarketPreviewHtml(
  response,
  meta,
  { cacheControl, HTMLRewriterImpl = globalThis.HTMLRewriter } = {},
) {
  const headers = new Headers(response.headers);
  headers.set('content-type', 'text/html; charset=utf-8');
  if (cacheControl) headers.set('cache-control', cacheControl);
  headers.delete('content-length');
  headers.delete('etag');

  const seen = new Set();
  const rewriter = new HTMLRewriterImpl()
    .on('head', {
      element(el) {
        el.onEndTag((endTag) => {
          const missing = buildMissingHeadTagsHtml(meta, seen);
          if (missing) endTag.before(missing, { html: true });
        });
      },
    })
    .on('title', {
      element(el) {
        if (meta.title) el.setInnerContent(meta.title, { html: false });
      },
    })
    .on('link[href]', {
      element(el) {
        if (el.getAttribute('rel') === 'canonical') {
          if (meta.canonical) {
            seen.add('link:canonical');
            el.setAttribute('href', meta.canonical);
          } else {
            el.remove();
          }
        }
      },
    })
    .on('meta[name]', {
      element(el) {
        const name = el.getAttribute('name');
        const map = {
          description: meta.description,
          robots: meta.robots,
          'twitter:card': meta.twitterCard,
          'twitter:title': meta.title,
          'twitter:description': meta.description,
          'twitter:image': meta.image,
          'twitter:image:alt': meta.imageAlt,
        };
        if (name && Object.hasOwn(map, name) && map[name]) {
          seen.add(`name:${name}`);
          el.setAttribute('content', map[name]);
        }
      },
    })
    .on('meta[property]', {
      element(el) {
        const prop = el.getAttribute('property');
        const map = {
          'og:site_name': meta.siteName,
          'og:type': meta.ogType,
          'og:title': meta.title,
          'og:description': meta.description,
          'og:url': meta.ogUrl || meta.canonical,
          'og:image': meta.image,
          'og:image:alt': meta.imageAlt,
        };
        if (prop && Object.hasOwn(map, prop) && map[prop]) {
          seen.add(`property:${prop}`);
          el.setAttribute('content', map[prop]);
        }
      },
    });

  const transformed = rewriter.transform(
    new Response(response.body, { status: meta.status ?? response.status, headers }),
  );
  const html = await transformed.text();
  return new Response(html, { status: meta.status ?? response.status, headers });
}

const BASE_SECURITY_HEADERS = [
  ['X-Content-Type-Options', 'nosniff'],
  ['X-Frame-Options', 'DENY'],
  ['Referrer-Policy', 'no-referrer'],
  ['Permissions-Policy', 'camera=(self), microphone=(), geolocation=(self)'],
];

const CSP_CONNECT_ORIGINS = [
  'https://temp.iris.to',
  'https://relay.ditto.pub',
  'https://vault.iris.to',
  'https://relay.damus.io',
  'https://relay.snort.social',
  'https://relay.primal.net',
  'https://nos.lol',
  ...[...mints.payment, mints.test].map(mint => new URL(mint).origin),
  ...mediaHosts(mediaServers),
  'https://api.coinbase.com',
  'https://huggingface.co',
  'https://*.huggingface.co',
  'https://*.hf.co',
  'https://*.xethub.hf.co',
].join(' ');

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

let cachedScriptHash = null; // { etag, hash }

async function extractInlineScriptHash(html, etag) {
  if (etag && cachedScriptHash && cachedScriptHash.etag === etag) {
    return cachedScriptHash.hash;
  }
  const match = html.match(/<script>([\s\S]*?)<\/script>/i);
  if (!match?.[1]) return '';
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(match[1])));
  const hash = ` 'sha256-${bytesToBase64(digest)}'`;
  if (etag) cachedScriptHash = { etag, hash };
  return hash;
}

function buildMarketCsp(scriptHash) {
  return `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'${scriptHash}; worker-src 'self' blob:; media-src 'self' blob:; style-src 'self'; img-src 'self' data: blob: https:; connect-src 'self' wss: ${CSP_CONNECT_ORIGINS}; frame-src 'self' https://login.iris.to https://wallet.iris.to; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'`;
}

async function withMarketSecurityHeaders(response, htmlForHash = null) {
  const headers = new Headers(response.headers);
  for (const [name, value] of BASE_SECURITY_HEADERS) {
    if (!headers.has(name)) headers.set(name, value);
  }
  if (!headers.has('Content-Security-Policy')) {
    const etag = response.headers.get('etag') || '';
    const html = htmlForHash ?? (await response.clone().text());
    const scriptHash = await extractInlineScriptHash(html, etag);
    headers.set('Content-Security-Policy', buildMarketCsp(scriptHash));
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function cacheKeyFor(url, route) {
  if (route.kind === 'profile') return `${url.origin}/${npubEncode(route.pubkey)}`;
  return canonicalListingUrl(route).replace(MARKET_ORIGIN, url.origin);
}

/** One locked listing photo, opened once and then kept by the cache. */
async function photoResponse(nhash, request, env, ctx) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, {status: 405, headers: {Allow: 'GET, HEAD'}});
  const cache = env?.PREVIEW_CACHE ?? globalThis.caches?.default, key = new Request(new URL(new URL(request.url).pathname, MARKET_ORIGIN));
  let response = await cache?.match(key).catch(() => undefined);
  if (!response) {
    response = await servePhoto(nhash, {media: mediaServers.find(server => server.blocks).blocks, ...(env?.PREVIEW_FETCH ? {fetchImpl: env.PREVIEW_FETCH} : {})});
    if (cache && response.ok) ctx?.waitUntil?.(cache.put(key, response.clone()).catch(() => {}));
  }
  return request.method === 'HEAD' ? new Response(null, response) : response;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = request.method || 'GET';
    const isRead = method === 'GET' || method === 'HEAD';
    const photo = photoAddress(url.pathname);
    if (photo) return photoResponse(photo, request, env, ctx);
    const htmlRewriter = env?.PREVIEW_HTML_REWRITER ?? globalThis.HTMLRewriter;
    const route = isRead && typeof htmlRewriter === 'function'
      ? parseMarketPreviewRoute(url.pathname)
      : null;

    if (!route || isInteractiveBrowserNavigation(request.headers)) {
      const assetResponse = await env.ASSETS.fetch(request);
      const contentType = assetResponse.headers.get('content-type') || '';
      if (contentType.includes('text/html')) {
        return withMarketSecurityHeaders(assetResponse);
      }
      return assetResponse;
    }

    const finalize = (response) =>
      method === 'HEAD'
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;

    const cache = env?.PREVIEW_CACHE ?? globalThis.caches?.default;
    const cacheKey = cache ? new Request(cacheKeyFor(url, route), { method: 'GET' }) : null;
    if (cache && cacheKey) {
      try {
        const hit = await cache.match(cacheKey);
        if (hit) return finalize(hit);
      } catch {
        // Cache lookup is best-effort.
      }
    }

    const [rawShell, meta] = await Promise.all([
      env.ASSETS.fetch(new Request(`${url.origin}/`, { method: 'GET' })),
      resolveMarketLinkPreview(route, {
        ...(env?.PREVIEW_API_ORIGIN ? { apiOrigin: env.PREVIEW_API_ORIGIN } : {}),
        ...(env?.PREVIEW_FETCH ? { fetchImpl: env.PREVIEW_FETCH } : {}),
      }),
    ]);

    const shellWithHeaders = await withMarketSecurityHeaders(rawShell);
    const cacheControl = `public, max-age=${meta.cacheMaxAge}, stale-while-revalidate=600`;
    const rendered = await rewriteMarketPreviewHtml(shellWithHeaders, meta, {
      cacheControl,
      HTMLRewriterImpl: htmlRewriter,
    });
    if (cache && cacheKey && rendered.status === 200) {
      const putPromise = cache.put(cacheKey, rendered.clone()).catch(() => {});
      ctx?.waitUntil?.(putPromise);
    }
    return finalize(rendered);
  },
};
