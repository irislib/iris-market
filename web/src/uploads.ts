import { HashTree, nhashEncode, sha256, toHex } from '@hashtree/core';
import { createLockedFiles } from './locked-files.ts';
import { getEventHash, verifyEvent, type Event as NostrEvent, type EventTemplate } from 'nostr-tools';
import { MapBlockCache, readBounded, type MapCacheStore } from './map/cache.ts';
import { DEFAULT_CACHE_MIB } from './map/config.ts';
import { validateUploadAuthorization } from './upload-auth.ts';
import { mediaServers, photoSource, type MediaServer } from './media-servers.ts';

export interface UploadOptions { signal?: AbortSignal }
export interface PreparedPhoto { blob: Blob; width?: number; height?: number }
export interface UploadProgress { phase: 'preparing' | 'uploading' | 'verifying' | 'complete'; loaded: number; total: number }
export interface MediaUpload { url: string; nhash: string; fileLink: string; sha256: string; mime: string; size: number; name: string; isImage: boolean; imeta: readonly string[]; referenceTag: readonly string[] }
export interface MediaUploaderOptions {
  signEvent?: (event: EventTemplate) => Promise<NostrEvent>; getCacheMiB?: () => number; onProgress?: (progress: UploadProgress) => void
  store?: MapCacheStore; fetchImpl?: typeof fetch; prepareImage?: (file: File, options?: UploadOptions) => Promise<PreparedPhoto>
  verifyRetryDelayMs?: (attempt: number) => number
}

export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const rasterTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const extensionFor = mime => ({ 'image/jpeg':'jpg','image/png':'png','image/webp':'webp','application/pdf':'pdf','text/plain':'txt','application/zip':'zip' })[mime] || 'bin';
const checkAbort = signal => { if (signal?.aborted) throw new DOMException('File upload cancelled', 'AbortError'); };
function safeFilename(name, extension) {
  const basename = String(name || `file.${extension}`).split(/[\\/]/).at(-1).normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (basename || `file.${extension}`).slice(0, 160);
}

/** Raster re-encoding strips EXIF/GPS and avoids publishing the original photo metadata. */
export async function preparePhoto(file: File, { signal }: UploadOptions = {}): Promise<PreparedPhoto> {
  checkAbort(signal);
  if (typeof createImageBitmap !== 'function') throw new Error('This browser cannot prepare photos. Try a current browser.');
  const bitmap = await createImageBitmap(file);
  try {
    checkAbort(signal);
    if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > 48_000_000) throw new Error('Choose a photo under 48 megapixels.');
    const scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height)), width = Math.max(1, Math.round(bitmap.width * scale)), height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(width, height) : Object.assign(document.createElement('canvas'), { width, height });
    const context = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null; if (!context) throw new Error('This browser could not prepare the photo.');
    context.drawImage(bitmap, 0, 0, width, height);
    const blob = 'convertToBlob' in canvas ? await canvas.convertToBlob({ type: file.type, quality: 0.9 }) : await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, file.type, 0.9));
    checkAbort(signal);
    if (!blob || !rasterTypes.has(blob.type)) throw new Error('This browser could not prepare the photo.');
    return { blob, width, height };
  } finally { bitmap.close(); }
}

/** Public files have ordinary web addresses and complete Hashtree links. A locked photo's link and address hold its key. */
export function createMediaUploader({ signEvent, getCacheMiB = () => DEFAULT_CACHE_MIB, onProgress = () => {}, store, fetchImpl = globalThis.fetch, prepareImage = preparePhoto, verifyRetryDelayMs = attempt => 250 * (attempt + 1) }: MediaUploaderOptions = {}) {
  let cache: MapBlockCache, closed = false, queue: Promise<unknown> = Promise.resolve();
  const progress = (phase: UploadProgress['phase'], loaded: number, total: number) => { try { onProgress({phase,loaded,total}); } catch {} };
  const timed = (milliseconds: number, signal?: AbortSignal) => AbortSignal.any([AbortSignal.timeout(milliseconds), ...(signal ? [signal] : [])]);
  /** One short-lived approval for exactly this file. */
  const approve = async (hash: string, signal?: AbortSignal) => {
    const now = Math.floor(Date.now() / 1000);
    const draft: EventTemplate = {kind:24242, created_at:now, content:`upload ${hash}`, tags:[['t','upload'],['x',hash],['expiration',String(now + 300)]]};
    const signed = structuredClone(await signEvent!(structuredClone(draft)));
    checkAbort(signal); validateUploadAuthorization(signed,hash);
    if (!verifyEvent(signed) || getEventHash({...draft,pubkey:signed.pubkey}) !== signed.id) throw new Error('The signer changed this file upload approval.');
    return `Nostr ${btoa(JSON.stringify(signed))}`;
  };
  const send = async (server: MediaServer, approval: string, bytes: Uint8Array<ArrayBuffer>, hash: string, mime: string, extension: string, signal?: AbortSignal) => {
    const request = (method: string, milliseconds: number, headers: Record<string, string>, body?: Blob) => fetchImpl(`${server.upload}/upload`,
      {method, credentials:'omit', redirect:'error', signal:timed(milliseconds,signal), headers:{Authorization:approval,'Content-Type':mime,'X-SHA-256':hash,...headers}, ...(body ? {body} : {})});
    const failed = () => new Error('Could not upload the file. Your selected file and draft are still here.');
    progress('uploading',0,bytes.length);
    let nhash = '';
    if (server.blocks) {
      try { nhash = await createLockedFiles({upload:server.upload,media:server.blocks},fetchImpl).put(bytes,signal); }
      catch { checkAbort(signal); throw failed(); }
    } else try {
      // Ask before sending a whole photo. Not every server can answer that.
      const {status} = await request('HEAD',8000,{'X-Content-Type':mime,'X-Content-Length':String(bytes.length)});
      if (status >= 400 && status < 500 && status !== 404 && status !== 405) throw failed();
      if (!(await request('PUT',60_000,{},new Blob([bytes]))).ok) throw failed();
    } catch { checkAbort(signal); throw failed(); }
    progress('verifying',bytes.length,bytes.length);
    // An answer alone does not establish that the public file is readable or correct. A server may point to its storage.
    const url = `${server.media}/${nhash || hash}.${extension}`;
    for (let attempt=0; ; attempt++) {
      checkAbort(signal);
      try {
        const response = await fetchImpl(photoSource(url),{credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal:timed(20_000,signal)});
        const returned = await readBounded(response,MAX_UPLOAD_BYTES);
        if (returned.length === bytes.length && toHex(await sha256(returned)) === hash) return {url,nhash};
        throw new Error('Uploaded file failed its integrity check.');
      } catch {
        checkAbort(signal);
        if (attempt===2) throw new Error('The file was uploaded but could not be verified yet. Your draft is still here; retry before publishing.');
        const delay = verifyRetryDelayMs(attempt);
        if (delay > 0) await new Promise(resolve=>setTimeout(resolve,delay));
      }
    }
  };
  const run = async (file: File, { signal }: UploadOptions = {}): Promise<MediaUpload> => {
    if (closed) throw new Error('File uploader is closed.');
    if (typeof signEvent !== 'function') throw new Error('Sign in to upload a file.');
    if (!file || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_UPLOAD_BYTES || typeof file.arrayBuffer !== 'function') throw new Error('Choose a file between 1 byte and 8 MiB.');
    checkAbort(signal); progress('preparing',0,file.size);
    const type = String(file.type || '').toLowerCase();
    const isImage = rasterTypes.has(type);
    const prepared: PreparedPhoto = isImage ? await prepareImage(file,{signal}) : { blob:file };
    checkAbort(signal);
    const mime = isImage ? prepared.blob.type : ['application/pdf','text/plain','application/zip'].includes(type) ? type : 'application/octet-stream';
    if (isImage && !rasterTypes.has(mime)) throw new Error('Could not prepare this photo.');
    const bytes = new Uint8Array(await prepared.blob.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_UPLOAD_BYTES) throw new Error('The prepared file is larger than 8 MiB.');
    checkAbort(signal);
    cache ||= new MapBlockCache({ cacheMiB:getCacheMiB(), ...(store?{store}:{}), fetchImpl });
    await cache.ready; await cache.setCacheMiB(getCacheMiB());
    const tree = new HashTree({ store: {
      get: hash => cache.store.get(hash), has: hash => cache.store.has(hash), delete: async () => false,
      put: (hash,data) => cache.mutate(async () => {
        if (toHex(await sha256(data)) !== toHex(hash)) throw new Error('File integrity check failed.');
        const existing = await cache.store.get(hash);
        if (existing && toHex(await sha256(existing)) === toHex(hash)) return false;
        await cache.enforceLimit(Math.max(0,cache.maxBytes-data.length)); await cache.store.put(hash,data); await cache.enforceLimit(cache.maxBytes);
        const saved = await cache.store.get(hash);
        if (!saved || toHex(await sha256(saved)) !== toHex(hash)) throw new Error('Could not save the selected file.');
        return true;
      }),
    } });
    const hash = await tree.putBlob(bytes), hashHex = toHex(hash); checkAbort(signal);
    const extension = extensionFor(mime), name = safeFilename(file.name,extension);
    const approval = await approve(hashHex, signal);
    let sent: {url: string; nhash: string} | undefined, problem: Error | undefined;
    for (const server of mediaServers()) {
      // Market opens locked photos only, no other files.
      if (server.blocks && !isImage) continue;
      try { sent = await send(server, approval, bytes, hashHex, mime, extension, signal); break; }
      catch (error) { checkAbort(signal); problem = error as Error; }
    }
    if (!sent) throw problem ?? new Error('Files cannot be added here. Choose a photo.');
    checkAbort(signal);
    const url = sent.url, nhash = sent.nhash || nhashEncode({hash}), fileLink=`htree://${nhash}/${encodeURIComponent(name)}`;
    const imeta=['imeta',`url ${url}`,`x ${hashHex}`,`m ${mime}`,`size ${bytes.length}`,`alt ${name}`];
    if(isImage&&prepared.width&&prepared.height)imeta.push(`dim ${prepared.width}x${prepared.height}`);
    progress('complete',bytes.length,bytes.length);
    return Object.freeze({url,nhash,fileLink,sha256:hashHex,mime,size:bytes.length,name,isImage,imeta:Object.freeze(imeta),referenceTag:Object.freeze(['r',fileLink])});
  };
  return {
    upload(file: File,options?: UploadOptions) { const result=queue.then(()=>run(file,options));queue=result.catch(()=>{});return result; },
    async close() { closed=true;await queue;await cache?.close(); },
  };
}
