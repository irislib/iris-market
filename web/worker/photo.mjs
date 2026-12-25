import {createLockedFiles, photoType} from '../src/locked-files.ts';

const PHOTO = /^\/photo\/(nhash1[a-z0-9]{50,400})\.(?:jpg|png|webp)$/;
const MAX_BYTES = 8 * 1024 * 1024;
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'X-Content-Type-Options': 'nosniff',
};

/** The address in a listing photo's link, when this path is one. */
export const photoAddress = path => PHOTO.exec(path)?.[1] ?? null;

/** Opens a listing's locked photo, so every app and link preview can show it like any other picture.
 * The key is already public in the listing. Anything that is not a photo stays closed. */
export async function servePhoto(nhash, {media, fetchImpl = globalThis.fetch}) {
  try {
    const files = createLockedFiles({upload: '', media}, (url, {signal}) => fetchImpl(url, {signal}));
    const bytes = await files.open(nhash, MAX_BYTES), type = photoType(bytes);
    if (!type) throw new Error('Not a photo');
    return new Response(bytes, {headers: {...headers, 'Content-Type': type, 'Content-Length': String(bytes.length), 'Cache-Control': 'public, max-age=31536000, immutable'}});
  } catch {
    return new Response('Photo not available', {status: 404, headers: {...headers, 'Content-Type': 'text/plain', 'Cache-Control': 'no-store'}});
  }
}
