/*! Adapted from IrisClient src/shared/utils/imgproxy.ts, commit 686134807fd1da128538c582772bcc1c8000d6a0.
 * MIT License, Copyright (c) 2024 Martti Malmi. Full notice: web/licenses/IRIS-CLIENT-LICENSE.txt.
 * Proxy origin/path matching also follows IrisChatRS acaf6062e5c56da6aac28d8284d8c3fff9d0ff79.
 */
import { photoSource } from './media-servers.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { concatBytes, hexToBytes } from '@noble/hashes/utils.js';

export interface ImageSettings { useProxy: boolean; url: string; key: string; salt: string }
export interface ImageDimensions { width?: number; height?: number; square?: boolean; static?: boolean }
type ImageStorage = Pick<Storage, 'getItem' | 'setItem'>;

// Public imgproxy signing configuration distributed by the existing Iris clients.
export const DEFAULT_IMAGE_SETTINGS = Object.freeze({
  useProxy: true,
  url: 'https://imgproxy.iris.to',
  key: 'f66233cb160ea07078ff28099bfa3e3e654bc10aa4a745e12176c433d79b8996',
  salt: '5e608e60945dcd2a787e8465d76ba34149894765061d39287609fb9d776caa0c',
});
const STORAGE_KEY = 'iris-market-image-settings';
const encoder = new TextEncoder();
const base64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
interface DecodedProxy { normalized: ImageSettings; origin: string; prefix: string; keyBytes: Uint8Array; saltBytes: Uint8Array }
const decodedProxyCache = new Map<string, DecodedProxy>();
let cachedDefaultRaw: string | null | undefined;
let cachedDefaultConfig: ImageSettings | undefined;
let storageListenerBound = false;
function bindStorageInvalidation() {
  if (storageListenerBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  storageListenerBound = true;
  window.addEventListener('storage', event => { if (!event.key || event.key === STORAGE_KEY) { cachedDefaultRaw = undefined; cachedDefaultConfig = undefined; } });
}
function normalizeSettings(input: Partial<ImageSettings> = {}): ImageSettings {
  const config = { ...DEFAULT_IMAGE_SETTINGS, ...input };
  if (typeof config.useProxy !== 'boolean') throw new Error('Choose whether to load photos privately.');
  let url; try { url = new URL(config.url.trim() || DEFAULT_IMAGE_SETTINGS.url); } catch { throw new Error('Enter a valid https:// address.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Use a plain https:// address without a password, query or fragment.');
  const normalizeHex = (value, fallback) => { const normalized = String(value || fallback).trim(); if (!/^(?:[0-9a-f]{2}){1,128}$/i.test(normalized)) throw new Error('Proxy key and salt must contain hexadecimal pairs.'); return normalized.toLowerCase(); };
  return { useProxy: config.useProxy, url: url.href.replace(/\/+$/, ''), key: normalizeHex(config.key, DEFAULT_IMAGE_SETTINGS.key), salt: normalizeHex(config.salt, DEFAULT_IMAGE_SETTINGS.salt) };
}
function proxyFor(input: Partial<ImageSettings>): DecodedProxy {
  const rawKey = typeof input.useProxy === 'boolean' && typeof input.url === 'string' && typeof input.key === 'string' && typeof input.salt === 'string'
    ? `${input.useProxy ? '1' : '0'}\0${input.url}\0${input.key}\0${input.salt}` : null;
  if (rawKey) {
    const cached = decodedProxyCache.get(rawKey);
    if (cached) return cached;
  }
  const normalized = normalizeSettings(input);
  const canonicalKey = `${normalized.useProxy ? '1' : '0'}\0${normalized.url}\0${normalized.key}\0${normalized.salt}`;
  let entry = decodedProxyCache.get(canonicalKey);
  if (!entry) {
    const proxy = new URL(normalized.url);
    entry = { normalized, origin: proxy.origin, prefix: proxy.pathname.replace(/\/+$/, ''), keyBytes: hexToBytes(normalized.key), saltBytes: hexToBytes(normalized.salt) };
    if (decodedProxyCache.size >= 8) decodedProxyCache.delete(decodedProxyCache.keys().next().value);
    decodedProxyCache.set(canonicalKey, entry);
  }
  if (rawKey && rawKey !== canonicalKey) {
    if (decodedProxyCache.size >= 8) decodedProxyCache.delete(decodedProxyCache.keys().next().value);
    decodedProxyCache.set(rawKey, entry);
  }
  return entry;
}
export function readImageSettings(storage?: ImageStorage): ImageSettings {
  if (!storage) {
    bindStorageInvalidation();
    try {
      const store = typeof window !== 'undefined' ? window.localStorage : undefined;
      if (!store) return { ...DEFAULT_IMAGE_SETTINGS };
      const raw = store.getItem(STORAGE_KEY);
      if (cachedDefaultConfig && raw === cachedDefaultRaw) return cachedDefaultConfig;
      const parsed = normalizeSettings(raw ? JSON.parse(raw) : {});
      cachedDefaultRaw = raw; cachedDefaultConfig = parsed;
      return parsed;
    } catch { return { ...DEFAULT_IMAGE_SETTINGS }; }
  }
  try { const value = storage.getItem(STORAGE_KEY); return normalizeSettings(value ? JSON.parse(value) : {}); }
  catch { return { ...DEFAULT_IMAGE_SETTINGS }; }
}
export function saveImageSettings(input: Partial<ImageSettings>, storage?: ImageStorage) {
  const config = normalizeSettings(input);
  const serialized = JSON.stringify(config);
  try { (storage || (typeof window !== 'undefined' ? window.localStorage : undefined)).setItem(STORAGE_KEY, serialized); }
  catch { throw new Error('Could not save image settings in this browser.'); }
  if (!storage) { cachedDefaultRaw = serialized; cachedDefaultConfig = config; }
  return config;
}

/** One permitted image source. Failures never reveal the original host as an automatic fallback.
 * Static thumbnails request PNG, preserving transparency without animated output.
 * https://docs.imgproxy.net/usage/processing#format
 * Without a proxy (or for an untrusted local source), return null so the caller
 * can show its own still placeholder. File extensions do not prove stillness.
 */
export function imageUrl(source: string, { width, height, square = false, static: still = false }: ImageDimensions = {}, config = readImageSettings()) {
  if (typeof source !== 'string' || !source.trim()) return null;
  const original = source.trim();
  if (original.startsWith('data:image/') || original.startsWith('blob:')) return still ? null : original;
  if (original.length > 32_768) return null;
  if (original.includes('\\')) return null;
  if (!original.startsWith('//') && !/^[a-z][a-z0-9+.-]*:/i.test(original)) return still ? null : original;
  let remote;
  try {
    remote = new URL(original.startsWith('//') ? `https:${original}` : original);
    const demo = photoSource(remote.href); if (demo !== remote.href) return demo;
    if (remote.protocol !== 'https:' || remote.username || remote.password) return null;
    if (!still && !width && !height && globalThis.location?.origin === remote.origin) return original;
    const proxy = proxyFor(config);
    if (!proxy.normalized.useProxy) return still ? null : remote.href;
    // A listing can supply an animated or oversized URL already hosted by this proxy.
    // Its path/options are untrusted, so static or sized requests always get our outer options.
    if (!still && !width && !height && remote.origin === proxy.origin && (remote.pathname === proxy.prefix || remote.pathname.startsWith(proxy.prefix + '/'))) return original;
    const dimensions = [width || height, height || width];
    if (dimensions.some(value => value !== undefined && (!Number.isInteger(value) || value < 1 || value > 8192))) return null;
    const resize = dimensions[0] ? `rs:${square ? 'fill' : 'fit'}:${dimensions[0]}:${dimensions[1]}/` : '';
    const path = `/${resize}dpr:2/${still ? 'f:png/' : ''}${base64url(encoder.encode(original.startsWith('//') ? remote.href : original))}`;
    const signature = base64url(hmac(sha256, proxy.keyBytes, concatBytes(proxy.saltBytes, encoder.encode(path))));
    return `${proxy.normalized.url}/${signature}${path}`;
  } catch { return null; }
}

interface StaticImageOptions extends ImageDimensions { className?: string; alt?: string; fallback: string; loading?: 'lazy' | 'eager'; fetchPriority?: 'high' | 'low' | 'auto' }
/** Proxy-off is an explicit direct-load choice. Draw once without reading or
 * exporting pixels: cross-origin images may safely leave this canvas tainted. */
export function createStaticImage(source: string, {className, alt = '', fallback, loading = 'lazy', fetchPriority, ...dimensions}: StaticImageOptions, config = readImageSettings()): HTMLImageElement | HTMLCanvasElement {
  let direct: string | null = null;
  try { if (!normalizeSettings(config).useProxy) direct = imageUrl(source, {}, config); } catch { /* Invalid proxy configuration never grants direct access. */ }
  if (direct) {
    const canvas = document.createElement('canvas');
    if (className) canvas.className = className;
    canvas.setAttribute('role', 'img');canvas.setAttribute('aria-label', alt || 'Listing photo');canvas.textContent = alt;
    Object.assign(canvas.style, {display:'block',width:'100%',height:'100%',objectFit:'contain'});
    const image = document.createElement('img');image.referrerPolicy = 'no-referrer';image.decoding = 'async';
    let failed = false;
    image.onload = () => {
      image.onload = null;image.onerror = null;
      const width = image.naturalWidth, height = image.naturalHeight;
      if (!width || !height) return;
      const limit = Math.min(4096, Math.max(1, (dimensions.width || dimensions.height || 512) * 2));
      const scale = Math.min(1, limit / Math.max(width,height));
      canvas.width = Math.max(1,Math.round(width*scale));canvas.height = Math.max(1,Math.round(height*scale));
      canvas.getContext('2d')?.drawImage(image,0,0,canvas.width,canvas.height);
    };
    image.onerror = () => { if (failed) {image.onload = null;image.onerror = null;return;}failed = true;image.src = fallback; };
    image.src = direct;
    return canvas;
  }
  const image = document.createElement('img');
  if (className) image.className = className;
  image.alt = alt;image.loading = loading;image.referrerPolicy = 'no-referrer';image.decoding = 'async';
  if (fetchPriority) image.fetchPriority = fetchPriority;
  const primary = imageUrl(source,{...dimensions,static:true},config);
  let retried = false;
  image.onerror = () => {
    if (!retried) {
      retried = true;
      const retry = imageUrl(source,{...dimensions,width:(dimensions.width || dimensions.height || 480)+32,static:true},config);
      if (retry && retry !== primary) { image.src = retry; return; }
    }
    image.onerror = null;image.src = fallback;
  };
  image.src = primary || fallback;
  return image;
}
