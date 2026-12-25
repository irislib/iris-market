import {nhashDecode} from '@hashtree/core'
import {createLockedFiles} from './locked-files.ts'
import {preparePhoto, type PreparedPhoto} from './uploads.ts'
import {privateServer} from './media-servers.ts'

/** A file somebody put into a private message: the link holds the key, so only the people in that chat can open it. */
export interface PrivateFile { nhash: string; name: string; image: boolean }
export interface PrivatePhotosOptions {
  server?: {upload: string; media: string}; fetchImpl?: typeof fetch
  prepare?: (file: File, options?: {signal?: AbortSignal}) => Promise<PreparedPhoto>
}

export const MAX_PRIVATE_BYTES = 16 * 1024 * 1024
export const MAX_CHAT_PHOTOS = 6
const extensions: Record<string, string> = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp'}
const LINK = /(?:htree:\/\/|nhash:\/\/)?(nhash1[a-z0-9]{50,400})\/([^\s]{1,600})/g

function readable(encoded: string) {
  let name = encoded
  try { name = decodeURIComponent(encoded) } catch { /* Show it as it came. */ }
  // Direction marks could make one file type look like another.
  return Array.from(name.split(/[\\/]/).at(-1)!.normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu, '').trim()).slice(0, 120).join('') || 'File'
}

/** The words of a message, and the files in it. Iris Chat writes them the same way. */
export function splitFiles(message: string): {text: string; files: PrivateFile[]} {
  const files: PrivateFile[] = []
  const text = message.replace(LINK, (link, nhash: string, encoded: string) => {
    try { if (!nhashDecode(nhash).key) return link } catch { return link }
    const name = readable(encoded)
    if (files.length < 20) files.push({nhash, name, image: /\.(jpe?g|png|webp|gif)$/i.test(name)})
    return ''
  })
  return files.length ? {text: text.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim(), files} : {text: message, files}
}

/** One line for a list of chats. */
export function filesInWords(message: string) {
  const {text, files} = splitFiles(message)
  if (!files.length || text) return text
  const photos = files.filter(file => file.image).length
  if (photos === files.length) return photos === 1 ? 'Photo' : `${photos} photos`
  return files.length === 1 ? 'File' : `${files.length} files`
}

/** Sends and opens the photos of private messages. Everything is locked on this device before it leaves. */
export function createPrivatePhotos({server = privateServer(), fetchImpl = globalThis.fetch, prepare = preparePhoto}: PrivatePhotosOptions = {}) {
  const files = createLockedFiles(server, fetchImpl), opened = new Map<string, Promise<Uint8Array>>()
  return {
    /** Returns the line that goes into the message. Its name says nothing about the person's own files. */
    async send(file: File, {signal, number = 1}: {signal?: AbortSignal; number?: number} = {}) {
      const type = String(file.type).toLowerCase()
      if (!extensions[type]) throw new Error('Choose a JPEG, PNG or WebP photo.')
      const prepared = await prepare(file, {signal})
      const extension = extensions[prepared.blob.type]
      if (!extension) throw new Error('Could not prepare this photo.')
      const bytes = new Uint8Array(await prepared.blob.arrayBuffer())
      if (!bytes.length || bytes.length > MAX_PRIVATE_BYTES) throw new Error('This photo is too large to send.')
      try {
        const nhash = await files.put(bytes, signal)
        opened.set(nhash, Promise.resolve(bytes))
        return `${nhash}/${number > 1 ? `photo-${number}` : 'photo'}.${extension}`
      } catch {
        signal?.throwIfAborted()
        throw new Error('Could not send the photo. It is still here, so try again.')
      }
    },
    /** The opened file. Tried again next time when it could not be reached. */
    open(nhash: string): Promise<Uint8Array> {
      const known = opened.get(nhash)
      if (known) return known
      const reading = files.open(nhash, MAX_PRIVATE_BYTES)
      opened.set(nhash, reading)
      if (opened.size > 40) opened.delete(opened.keys().next().value!)
      reading.catch(() => { if (opened.get(nhash) === reading) opened.delete(nhash) })
      return reading
    },
    forget() { opened.clear() },
  }
}
export type PrivatePhotos = ReturnType<typeof createPrivatePhotos>
