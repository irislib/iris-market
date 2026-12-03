import { assetUrl } from './asset-url.ts';

/** Approximate country selection only. Coordinates never leave this module. */
export type CountryCoordinates = readonly [longitude: number, latitude: number];
export interface CountryLookupOptions { accuracyMeters?: number; fetchImpl?: typeof fetch; baseURI?: string }
type Ring = readonly CountryCoordinates[];
type Polygon = readonly Ring[];
export interface CountryBoundaryData {
  version: 1;
  countries: readonly (readonly [code: string | null, polygons: readonly Polygon[]])[];
}
export const COUNTRY_BOUNDARY_ASSET = Object.freeze({
  url: './location-country-data.bin',
  packagePath: 'src/data/location-country-data.bin',
  byteLength: 389_621,
  sha256: '90d2eea87d15ec282997bd9db70d45718c7cbba835fd3fc35fb538970db9d428',
  sourceCommit: '9380cca83db5f9aef52d5e762765100745f84b27',
  sourceSha256: 'b8d421aca6e9e08e8cdf09cc26af111cc3e0deba4fe915611d58ade71e8a4db0',
});
interface PreparedPolygon {
  code: string | null;
  rings: CountryCoordinates[][];
  west: number; south: number; east: number; north: number;
}
export type CountryLookup = (coordinates: CountryCoordinates, options?: CountryLookupOptions) => string | null;

// 50m cartography is approximate, not an address or legal-boundary service.
// Keep a small guard beyond GPS uncertainty and the 4-decimal data rounding.
export const COUNTRY_BOUNDARY_GUARD_METERS = 250;
const METERS_PER_DEGREE = Math.PI * 6_371_008.8 / 180;

function validPosition(value: CountryCoordinates): boolean {
  return Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)
    && Math.abs(value[0]) <= 180 && Math.abs(value[1]) < 90;
}

/** Unwrap whole rings, rather than each vertex relative to the query point. */
function unwrap(ring: Ring, reference?: number): CountryCoordinates[] {
  const result: CountryCoordinates[] = [];
  let previous = reference ?? ring[0][0];
  for (const [longitude, latitude] of ring) {
    const x = longitude + 360 * Math.round((previous - longitude) / 360);
    result.push([x, latitude]); previous = x;
  }
  return result;
}

function ringRelation(ring: Ring, x: number, y: number, guard: number): 'inside' | 'outside' | 'boundary' {
  let inside = false;
  const scaleX = METERS_PER_DEGREE * Math.cos(y * Math.PI / 180);
  for (let i = 1; i < ring.length; i++) {
    const [ax, ay] = ring[i - 1], [bx, by] = ring[i];
    const dx = (bx - ax) * scaleX, dy = (by - ay) * METERS_PER_DEGREE;
    const px = (x - ax) * scaleX, py = (y - ay) * METERS_PER_DEGREE;
    const length = dx * dx + dy * dy;
    const t = length ? Math.max(0, Math.min(1, (px * dx + py * dy) / length)) : 0;
    if (Math.hypot(px - t * dx, py - t * dy) <= guard) return 'boundary';
    if ((ay > y) !== (by > y) && x < ax + (bx - ax) * (y - ay) / (by - ay)) inside = !inside;
  }
  return inside ? 'inside' : 'outside';
}

/** Pure lookup factory also accepts small fixtures for hole/date-line tests. */
export function createCountryLookup(data: CountryBoundaryData): CountryLookup {
  if (data.version !== 1 || !Array.isArray(data.countries) || data.countries.length > 300) throw new Error('Unsupported country boundaries');
  const prepared: PreparedPolygon[] = [];
  for (const [code, polygons] of data.countries) for (const polygon of polygons) {
    if (!polygon.length) continue;
    const exterior = unwrap(polygon[0]);
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    for (const [x, y] of exterior) { west = Math.min(west, x); east = Math.max(east, x); south = Math.min(south, y); north = Math.max(north, y); }
    const center = (west + east) / 2;
    prepared.push({ code, west, south, east, north, rings: [exterior, ...polygon.slice(1).map(ring => unwrap(ring, center))] });
  }
  return (coordinates, { accuracyMeters = 0 } = {}) => {
    if (!validPosition(coordinates) || !Number.isFinite(accuracyMeters) || accuracyMeters < 0 || accuracyMeters > 100_000) return null;
    const [longitude, latitude] = coordinates;
    const guard = COUNTRY_BOUNDARY_GUARD_METERS + accuracyMeters;
    const dy = guard / METERS_PER_DEGREE, dx = dy / Math.cos(latitude * Math.PI / 180);
    let match: string | null = null;
    for (const polygon of prepared) {
      const x = longitude + 360 * Math.round(((polygon.west + polygon.east) / 2 - longitude) / 360);
      if (latitude < polygon.south - dy || latitude > polygon.north + dy || x < polygon.west - dx || x > polygon.east + dx) continue;
      const outer = ringRelation(polygon.rings[0], x, latitude, guard);
      if (outer === 'boundary') return null;
      if (outer === 'outside') continue;
      let inHole = false;
      for (const hole of polygon.rings.slice(1)) {
        const relation = ringRelation(hole, x, latitude, guard);
        if (relation === 'boundary') return null;
        if (relation === 'inside') { inHole = true; break; }
      }
      if (inHole) continue;
      if (!polygon.code || match && match !== polygon.code) return null;
      match = polygon.code;
    }
    return match;
  };
}

/** Decode lossless delta+zigzag-varint country boundary binary. */
export function decodeCountryBoundaryBinary(bytes: Uint8Array): CountryBoundaryData {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 6 || bytes.byteLength > 2_000_000) throw new Error('Invalid country boundary payload');
  if (bytes[0] !== 0x49 || bytes[1] !== 0x4d || bytes[2] !== 0x43 || bytes[3] !== 0x42 || bytes[4] !== 1) throw new Error('Unsupported country boundary header');
  let pos = 5;
  const readVarint = () => {
    let shift = 0, value = 0;
    for (;;) {
      if (pos >= bytes.byteLength || shift > 28) throw new Error('Malformed country boundary varint');
      const byte = bytes[pos++];
      value |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value >>> 0;
      shift += 7;
    }
  };
  const readZigzag = () => { const z = readVarint(); return (z >>> 1) ^ -(z & 1); };
  const countryCount = readVarint();
  if (countryCount > 300) throw new Error('Unsupported country boundary count');
  const countries: [string | null, CountryCoordinates[][][]][] = [];
  for (let c = 0; c < countryCount; c++) {
    if (pos + 2 > bytes.byteLength) throw new Error('Truncated country code');
    const a = bytes[pos++], b = bytes[pos++];
    const code = a === 0 && b === 0 ? null : String.fromCharCode(a, b);
    const polygonCount = readVarint();
    const polygons: CountryCoordinates[][][] = [];
    for (let p = 0; p < polygonCount; p++) {
      const ringCount = readVarint();
      const rings: CountryCoordinates[][] = [];
      for (let r = 0; r < ringCount; r++) {
        const pointCount = readVarint();
        if (pointCount < 3) throw new Error('Invalid country ring');
        const ring: CountryCoordinates[] = [];
        let px = 0, py = 0;
        for (let i = 0; i < pointCount; i++) {
          px += readZigzag(); py += readZigzag();
          ring.push([px / 10_000, py / 10_000]);
        }
        ring.push([ring[0][0], ring[0][1]]);
        rings.push(ring);
      }
      polygons.push(rings);
    }
    countries.push([code, polygons]);
  }
  if (pos !== bytes.byteLength) throw new Error('Trailing country boundary bytes');
  return { version: 1, countries };
}

async function loadBundledBoundaryBytes(options: CountryLookupOptions = {}): Promise<Uint8Array> {
  if (!options.fetchImpl && typeof document === 'undefined' && typeof process !== 'undefined' && process.versions?.node) {
    const fsSpecifier = 'node:' + 'fs/promises';
    const { readFile } = await import(/* @vite-ignore */ fsSpecifier);
    const localPath = './data/' + 'location-country-data.bin';
    return new Uint8Array(await readFile(new URL(localPath, import.meta.url)));
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('Country boundary loading is unavailable');
  const response = await fetchImpl.call(globalThis, assetUrl(COUNTRY_BOUNDARY_ASSET.url, options.baseURI), { credentials: 'omit', redirect: 'error', cache: 'force-cache' });
  if (!response.ok) throw new Error('Could not load country boundaries');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== COUNTRY_BOUNDARY_ASSET.byteLength) throw new Error('Unexpected country boundary size');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const actual = Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
  if (actual !== COUNTRY_BOUNDARY_ASSET.sha256) throw new Error('Country boundary integrity check failed');
  return bytes;
}

let lookupPromise: Promise<CountryLookup> | undefined;

/** Lazy bundled data; no geocoder, network coordinates, location persistence or nearest-country guess. */
export async function countryForCoordinates(coordinates: CountryCoordinates, options: CountryLookupOptions = {}): Promise<string | null> {
  if (!validPosition(coordinates)) return null;
  try {
    const load = () => loadBundledBoundaryBytes(options).then(bytes => createCountryLookup(decodeCountryBoundaryBinary(bytes)));
    const lookup = options.fetchImpl ? await load() : await (lookupPromise ??= load().catch(error => { lookupPromise = undefined; throw error; }));
    return lookup(coordinates, options);
  } catch { return null; }
}
