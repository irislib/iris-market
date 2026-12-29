import { build, transform } from 'esbuild';
import type { Plugin } from 'vite';
import { mkdir, writeFile, readFile, readdir, stat } from 'node:fs/promises';
import { resolve, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { GRAPH_BOOTSTRAP } from '../src/graph-bootstrap.ts';
import { COUNTRY_BOUNDARY_ASSET } from '../src/location-country.ts';
import { CPU_RUNTIME, RUNTIME } from '../src/feed-filter/runtime.ts';
import { previewHandler, unregisterWorker } from './serve.mjs';
import { buildPwa } from './pwa-build.mjs';
import { DEFAULT_RELAYS } from '../src/market.ts';
import mints from '../../shared/mints.json' with {type: 'json'};
import mediaServers from '../../shared/media-servers.json' with {type: 'json'};
import {mediaHosts} from '../worker/media-hosts.mjs';

const root = resolve(import.meta.dirname, '..');
const maxAssetBytes = 25 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function writeNotices(dest: string, moduleIds: Iterable<string>, includeRuntime: boolean) {
  const packages = new Set<string>();
  for (const fullPath of moduleIds) {
    if (!fullPath.startsWith(root + sep)) continue;
    const marker = `${sep}node_modules${sep}`;
    const index = fullPath.lastIndexOf(marker);
    if (index < 0) continue;
    const rest = fullPath.slice(index + marker.length).split(sep);
    const count = rest[0].startsWith('@') ? 2 : 1;
    packages.add(fullPath.slice(0, index + marker.length) + rest.slice(0, count).join(sep));
  }
  const notices = [
    `Iris Market\n${await readFile(resolve(root, '../LICENSE'), 'utf8')}`,
    `Adapted Iris feed-filter source\n${await readFile(resolve(root, 'src/feed-filter/LICENSE'), 'utf8')}`,
    `Iris Kit profile helpers\n${await readFile(resolve(root, 'src/shared/iris-kit/LICENSE.txt'), 'utf8')}`,
    `Iris Chat messaging adapters\n${await readFile(resolve(root, 'src/messaging/IRIS_CHAT_LICENSE.txt'), 'utf8')}`,
    `Iris Client image proxy\n${await readFile(resolve(root, 'licenses/IRIS-CLIENT-LICENSE.txt'), 'utf8')}`,
  ];
  if(includeRuntime)notices.push(`MiniLM topic vectors (derived from the Iris Client keyword index)\n${await readFile(resolve(root,'licenses/MINILM-NOTICE.txt'),'utf8')}\n${await readFile(resolve(root,'licenses/MINILM-LICENSE.txt'),'utf8')}`);
  for (const folder of [...packages].sort()) {
    const info = JSON.parse(await readFile(resolve(folder, 'package.json'), 'utf8'));
    const files = (await readdir(folder, { withFileTypes: true }))
      .filter(file => file.isFile() && /^(licen[sc]e|copying|notice)(?:[.-]|$)/i.test(file.name))
      .map(file => file.name).sort();
    if (!files.length && !['pmtiles','nostr-double-ratchet','@fips/tcp','qrcode-generator','@iris/identity','@iris/wallet'].includes(info.name) && !info.name.startsWith('onnxruntime-')) {
      throw new Error(`Missing bundled dependency license: ${info.name}@${info.version}`);
    }
    const texts = await Promise.all(files.map(file => readFile(resolve(folder, file), 'utf8')));
    if (info.name === 'nostr-social-graph') {
      texts.push(await readFile(resolve(folder, 'src/vendor/LICENSE.negentropy'), 'utf8'));
    }
    if (info.name === 'nostr-double-ratchet') texts.push(await readFile(resolve(root, 'licenses/NOSTR-DOUBLE-RATCHET-LICENSE.txt'), 'utf8'));
    // fips-tcp's pinned 0.2.3 package omits its root license (upstream commit 975a368f597db5c86ca0231245493da92e4e5ea9).
    if (info.name === '@fips/tcp') texts.push(await readFile(resolve(root, 'licenses/FIPS-TCP-LICENSE.txt'), 'utf8'));
    // qrcode-generator 2.0.4 omits its root license; source 83b7e8fe3fddd3b0368dbafd6ce56995bd25e3c8.
    if (info.name === 'qrcode-generator') texts.push(await readFile(resolve(root, 'licenses/QRCODE-GENERATOR-LICENSE.txt'), 'utf8'));
    if (info.name === 'pmtiles') texts.push(await readFile(resolve(root, 'licenses/PMTILES-LICENSE.txt'), 'utf8'));
    if (info.name === '@iris/identity' || info.name === '@iris/wallet') texts.push(await readFile(resolve(root, 'src/shared/iris-kit/LICENSE.txt'), 'utf8'));
    notices.push(`${info.name}@${info.version} (${info.license ?? 'see license below'})\n${texts.join('\n\n') || 'Covered by the ONNX Runtime notices below.'}`);
  }
  if (includeRuntime) for (const file of ['ONNX-RUNTIME-LICENSE.txt', 'ONNX-RUNTIME-ThirdPartyNotices.txt']) {
    notices.push(`${file}\n${await readFile(resolve(root, 'licenses', file), 'utf8')}`);
  }
  await writeFile(resolve(dest, 'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n========================================\n\n'));
}

async function checkAssetSizes(folder: string) {
  let largest = { name: '', bytes: 0 };
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = resolve(folder, entry.name);
    if (entry.isDirectory()) {
      const child = await checkAssetSizes(path);
      if (child.bytes > largest.bytes) largest = child;
    } else if (entry.isFile()) {
      const { size } = await stat(path);
      if (size > maxAssetBytes) throw new Error(`Asset exceeds 25 MiB: ${relative(root, path)} (${size} bytes)`);
      if (size > largest.bytes) largest = { name: relative(root, path), bytes: size };
    }
  }
  return largest;
}

function assetHeaders(downloads: boolean, routeScript?: string, dev = false) {
  if (downloads) {
    return {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'${dev ? " 'unsafe-inline'" : ''}; img-src 'self';${dev ? " connect-src 'self' ws://127.0.0.1:* ws://localhost:*;" : ''} object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    };
  }
  const routeHash = routeScript ? ` 'sha256-${createHash('sha256').update(routeScript).digest('base64')}'` : '';
  // NIP-11 capability checks use HTTPS on the configured default relay hosts.
  const relayOrigins = DEFAULT_RELAYS.map(relay => new URL(relay.replace(/^wss:/, 'https:')).origin);
  if (dev) {
    relayOrigins.push('ws://127.0.0.1:*', 'ws://localhost:*');
    if (process.env.MARKET_TEST_RELAY === '1') relayOrigins.push('http://127.0.0.1:4785');
  }
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(self), microphone=(), geolocation=(self)',
    'Content-Security-Policy': `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'${routeHash}; worker-src 'self' blob:; media-src 'self' blob:; style-src 'self'${dev ? " 'unsafe-inline'" : ''}; img-src 'self' data: blob: https:; connect-src 'self' wss: ${relayOrigins.join(' ')} ${[...mints.payment, mints.test].map(mint => new URL(mint).origin).join(' ')} ${mediaHosts(mediaServers).join(' ')} https://api.coinbase.com https://huggingface.co https://*.huggingface.co https://*.hf.co https://*.xethub.hf.co; frame-src 'self' https://login.iris.to https://wallet.iris.to; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'`,
  };
}

function nativeMapHeaders(dev = false) {
  return {
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; worker-src 'self' blob:; style-src 'self'${dev ? " 'unsafe-inline'" : ''}; img-src 'self' data: blob: https:; connect-src 'self' https://cdn.iris.to${dev ? ' ws://127.0.0.1:* ws://localhost:*' : ''}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
  };
}

const mapFiles = ['maplibre-gl.css', 'maplibre-gl-worker.mjs', 'maplibre-gl-shared.mjs'];
const runtimeFolder = resolve(root, 'node_modules/onnxruntime-web/dist');

async function classicScript(entry: string) {
  const result = await build({ entryPoints: [resolve(root, 'src', entry)], bundle: true, minify: true, format: 'iife', target: 'es2022', write: false });
  return result.outputFiles[0].text.trim();
}

async function compressedRuntime(runtime: typeof RUNTIME | typeof CPU_RUNTIME) {
  const bytes = await readFile(resolve(runtimeFolder, runtime.wasm.replace(/\.gz$/, '')));
  if (bytes.length !== runtime.byteLength || hash(bytes) !== runtime.sha256) throw new Error('The installed ONNX runtime does not match the pinned payload.');
  const cacheDir = resolve(root, 'node_modules/.vite');
  const cacheFile = resolve(cacheDir, `ort-wasm-${runtime.sha256}.gz`);
  try {
    const cached = await readFile(cacheFile);
    if (cached.length >= 10 && cached.readUInt32LE(4) === 0 && cached.length <= runtime.maxCompressedBytes && hash(gunzipSync(cached)) === runtime.sha256) return cached;
  } catch { /* Cache miss: compress deterministically below. */ }
  const compressed = gzipSync(bytes, { level: 9 });
  if (compressed.readUInt32LE(4) !== 0 || compressed.length > runtime.maxCompressedBytes) throw new Error('Unexpected gzip runtime size or metadata.');
  await mkdir(cacheDir, { recursive: true }).then(() => writeFile(cacheFile, compressed)).catch(() => {});
  return compressed;
}

// Both servers use the same named assets. Only the production build writes them to dist.
function assetSources(downloads: boolean) {
  const sources = new Map<string, () => Promise<string | Buffer>>();
  const file = (name: string, path = name) => sources.set(name, () => readFile(resolve(root, path)));
  file('icon.svg');
  file('favicon.ico');
  sources.set('theme-init.js', () => classicScript('theme-init.ts'));
  if (downloads) {
    sources.set('styles.css', async () => {
      const css = await readFile(resolve(root, 'styles.css'), 'utf8');
      return (await transform(css, { loader: 'css', minify: true })).code;
    });
    for (const name of ['app-light.jpg', 'app-dark.jpg', 'og-image.png', '404.html']) file(name, '../site/' + name);
    for (const size of [180, 192]) file(`pwa-icon-${size}.png`);
  } else {
    for (const name of ['demo-delivery.svg', 'demo-ride.svg', 'manifest.webmanifest', 'og-image.png']) file(name);
    for (const size of [180, 192, 512, 1024]) file(`pwa-icon-${size}.png`);
    file('escrow.css', '../shared/escrow/trade.css');
    file('topic-vectors.bin', 'assets/topic-vectors.bin');
    for (const name of mapFiles) file(name, 'node_modules/maplibre-gl/dist/' + name);
    sources.set('location-country-data.bin', async () => {
      const bytes = await readFile(resolve(root, COUNTRY_BOUNDARY_ASSET.packagePath));
      if (bytes.length !== COUNTRY_BOUNDARY_ASSET.byteLength || hash(bytes) !== COUNTRY_BOUNDARY_ASSET.sha256) throw new Error('Unexpected country boundary payload');
      return bytes;
    });
    sources.set('social-graph.bin', async () => {
      const bytes = await readFile(resolve(root, GRAPH_BOOTSTRAP.packagePath));
      if (bytes.length !== GRAPH_BOOTSTRAP.byteLength || hash(bytes) !== GRAPH_BOOTSTRAP.sha256) throw new Error('Unexpected social graph bootstrap payload');
      return bytes;
    });
    for (const runtime of [CPU_RUNTIME, RUNTIME]) {
      file(runtime.mjs, resolve(runtimeFolder, runtime.mjs));
      sources.set(runtime.wasm, () => compressedRuntime(runtime));
    }
  }
  return sources;
}

const mime = { css: 'text/css', html: 'text/html; charset=utf-8', ico: 'image/x-icon', js: 'text/javascript', mjs: 'text/javascript', svg: 'image/svg+xml', jpg: 'image/jpeg', png: 'image/png', txt: 'text/plain; charset=utf-8', webmanifest: 'application/manifest+json', xml: 'application/xml; charset=utf-8' };

/** Large extras that are saved when somebody first uses them. Every page of the app is saved in full: a tab stays on its
 * release until it closes, and by then the server only has the files of a newer one. */
export const loadsOnFirstUse = (name: string) =>
  ['maplibre-gl.css', 'maplibre-gl-worker.mjs', 'topic-vectors.bin', 'location-country-data.bin', 'feed-filter.worker.js', 'pwa-icon-1024.png'].includes(name)
  || /^chunks\/(?:maplibre-gl|browserProvider|place-labels|location-country|runtime|preview|map-cells|map-ui|discovery|search|area-name)-/.test(name);

export function marketAssets(downloads: boolean): Plugin {
  const assets = assetSources(downloads);
  const placeLabelsPath = resolve(root, 'src/places/labels.json');
  const placeLabelsVirtualId = '\0market-place-labels';
  const nsgVerifyRe = /[\\/]node_modules[\\/]nostr-social-graph[\\/]dist[\\/]verify-[^\\/]+\.js$/;
  const nsgVerifyVirtualId = '\0market-nsg-verify';
  let routeScript: string;
  return {
    name: 'market-assets',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (downloads || !importer) return null;
      if (source.endsWith('labels.json')) {
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        return resolved && resolved.id.split('?')[0] === placeLabelsPath ? placeLabelsVirtualId : null;
      }
      // Deduplicate nostr-social-graph's embedded libsecp256k1 WASM verify chunk
      // onto nostr-pubsub/verify so main thread + worker share one WASM payload & instance.
      if (source.startsWith('./verify-') && importer.includes(`${sep}nostr-social-graph${sep}dist${sep}`)) {
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        if (resolved && nsgVerifyRe.test(resolved.id.split('?')[0])) return nsgVerifyVirtualId;
      }
      return null;
    },
    async load(id) {
      if (downloads) return null;
      if (id === nsgVerifyVirtualId) {
        return `export { verifyEvent as v, warmupVerifier as w } from 'nostr-pubsub/verify';`;
      }
      if (id !== placeLabelsVirtualId) return null;
      const data = JSON.parse(await readFile(placeLabelsPath, 'utf8')) as {
        labels: { name: string; kind: string; lat: number; lng: number; population?: number }[];
      };
      const rows = data.labels.map(entry => {
        if (/[\t\n\r]/.test(entry.name)) throw new Error('Unexpected control character in place label');
        const kind = entry.kind === 'city' ? 'c' : entry.kind === 'country' ? 'k' : entry.kind;
        return `${entry.name}\t${kind}\t${entry.lat}\t${entry.lng}\t${entry.population ?? 0}`;
      }).join('\n');
      return `const raw=${JSON.stringify(rows)};let parsed;export default{get labels(){return parsed??=raw.split('\\n').map(r=>{const[name,k,lat,lng,pop]=r.split('\\t');return{name,kind:k==='c'?'city':k==='k'?'country':k,lat:+lat,lng:+lng,population:+pop}})}};`;
    },
    async transformIndexHtml(html, { server }) {
      const marker = '<!-- route-bootstrap -->';
      if (!html.includes(marker)) return html;
      // A dev server knows its mount even on the first request to a nested route.
      if (server) return html.replace(marker, `<base href="${server.config.base}">`);
      routeScript = await classicScript('route-init.ts');
      return html.replace(marker, `<script>${routeScript}</script>`);
    },
    configureServer(server) {
      const base = server.config.base;
      if (process.env.MARKET_PWA_TEST === '1') {
        server.middlewares.use(previewHandler(resolve(server.config.root, 'dist'), base, downloads));
        return;
      }
      server.middlewares.use(async (request, response, next) => {
        for (const [key, value] of Object.entries(assetHeaders(downloads, routeScript, true))) response.setHeader(key, value);
        const path = new URL(request.url, 'http://localhost').pathname;
        if (!path.startsWith(base)) return next();
        const name = path.slice(base.length);
        const get = assets.get(name);
        try {
          let body;
          if (get) body = await get();
          else if (!downloads && name === 'sw.js') body = unregisterWorker;
          else if (!downloads && name === 'nostr.worker.js') body = 'import "./src/nostr.worker.ts"';
          else if (!downloads && name === 'feed-filter.worker.js') body = 'import "./src/feed-filter/worker.ts"';
          else return next();
          response.setHeader('Content-Type', mime[name.split('.').pop()] || 'application/octet-stream');
          response.setHeader('Cache-Control', 'no-store');
          response.end(body);
        } catch (error) { next(error); }
      });
    },
    async writeBundle({ dir }, bundle) {
      await Promise.all([...assets].map(async ([name, get]) => writeFile(resolve(dir, name), await get())));
      const moduleIds = this.getModuleIds();
      await writeNotices(dir, moduleIds, !downloads);
      const headers = Object.entries(assetHeaders(downloads, routeScript)).map(([key, value]) => `  ${key}: ${value}`);
      const blocks = [
        '/*', ...headers, '',
        '/chunks/*', '  Cache-Control: public, max-age=31536000, immutable', '',
        '/assets/*', '  Cache-Control: public, max-age=31536000, immutable', '',
        '/THIRD_PARTY_NOTICES.txt', '  X-Robots-Tag: noindex', '',
      ];
      if (downloads) {
        blocks.push('/404.html', '  X-Robots-Tag: noindex', '');
      } else {
        const mapLines = Object.entries(nativeMapHeaders()).map(([key, value]) => `  ${key}: ${value}`);
        for (const path of ['/native-map', '/native-map.html']) {
          blocks.push(path, '  ! Permissions-Policy', '  ! Content-Security-Policy', ...mapLines, '  X-Robots-Tag: noindex', '');
        }
        blocks.push('/sw.js', '  X-Robots-Tag: noindex', '');
        for (const path of ['/messages', '/messages/*', '/orders', '/orders/*', '/wallet', '/settings', '/settings/*', '/saved', '/post', '/courier']) {
          blocks.push(path, '  X-Robots-Tag: noindex', '');
        }
        blocks.push('/search', '  X-Robots-Tag: noindex, follow', '');
      }
      await writeFile(resolve(dir, '_headers'), blocks.join('\n'));
      const origin = downloads ? 'https://getmarket.iris.to' : 'https://market.iris.to';
      const robotsTxt = downloads
        ? `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`
        : [
            'User-agent: *',
            'Allow: /',
            'Disallow: /messages',
            'Disallow: /orders',
            'Disallow: /wallet',
            'Disallow: /settings',
            'Disallow: /saved',
            'Disallow: /post',
            'Disallow: /courier',
            'Disallow: /native-map',
            '',
            `Sitemap: ${origin}/sitemap.xml`,
            '',
          ].join('\n');
      const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${origin}/</loc></url>\n</urlset>\n`;
      await writeFile(resolve(dir, 'robots.txt'), robotsTxt);
      await writeFile(resolve(dir, 'sitemap.xml'), sitemapXml);
      if (downloads) {
        const html = await readFile(resolve(dir, 'index.html'), 'utf8');
        for (const [, src] of html.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/g)) {
          if (/^(?:https?:|data:)/.test(src)) continue;
          const image = resolve(dir, src);
          if (relative(dir, image).startsWith('..') || !(await stat(image)).isFile()) throw new Error(`Download page image is missing: ${src}`);
        }
      } else {
        // The native map is a separate online page. The AI runtimes load on demand, and empty maplibre-gl-shared.mjs is unused.
        const excluded = new Set<string>(['native-map.html', 'native-map.js', 'maplibre-gl-shared.mjs', 'favicon.ico', 'og-image.png', CPU_RUNTIME.mjs, CPU_RUNTIME.wasm, RUNTIME.mjs, RUNTIME.wasm]);
        // The start page and everything it loads at once, whatever its name.
        const coreShell = new Set<string>(['index.html', 'icon.svg', 'theme-init.js', 'manifest.webmanifest', 'pwa-icon-180.png', 'pwa-icon-192.png']);
        const addChunkClosure = (startName: string) => {
          const queue = [startName];
          while (queue.length) {
            const name = queue.shift()!;
            if (coreShell.has(name) || excluded.has(name)) continue;
            const item = bundle[name];
            if (!item) continue;
            coreShell.add(name);
            if (item.type === 'chunk') {
              for (const dep of item.imports) queue.push(dep);
              const viteMeta = (item as { viteMetadata?: { importedCss?: Set<string>; importedAssets?: Set<string> } }).viteMetadata;
              if (viteMeta?.importedCss) for (const css of viteMeta.importedCss) coreShell.add(css);
              if (viteMeta?.importedAssets) for (const asset of viteMeta.importedAssets) coreShell.add(asset);
            }
          }
        };
        addChunkClosure('app.js');
        addChunkClosure('nostr.worker.js');
        for (const name of Object.keys(bundle)) {
          if (/^chunks\/relay-client-/.test(name)) addChunkClosure(name);
        }
        const all = [...Object.keys(bundle), ...assets.keys()].filter(name => !excluded.has(name));
        const later = (name: string) => !coreShell.has(name) && loadsOnFirstUse(name);
        const paths = all.filter(name => !later(name));
        const onDemandPaths = all.filter(later);
        const offline = await buildPwa({ root, dest: dir, paths, onDemandPaths });
        console.log(`offline: ${offline.assets} precached (${offline.bytes} bytes), ${offline.onDemandAssets} verified on-demand (${offline.onDemandBytes} bytes)`);
      }
      const largest = await checkAssetSizes(dir);
      console.log(`${downloads ? 'site' : 'web'}: largest asset ${largest.name}, ${largest.bytes} bytes (limit ${maxAssetBytes})`);
    },
  };
}
