import type {ServiceAreas} from './service-area.ts'

/** What somebody wrote in the form for a new listing. It stays in this browser until it is posted or thrown away. */
export interface KeptListing {
  id: string
  values: Record<string, string | boolean>
  side: string; countries: string[]; areas: ServiceAreas | null; trade: unknown
  touched: {shipping: boolean; pin: boolean; currency: boolean; area: boolean; expiry: boolean}
  escrowService: boolean
}
export interface ListingDrafts {
  read(owner: string): Promise<{draft: KeptListing; files: File[]} | undefined>
  /** `files` only when they changed: they can be large. */
  write(owner: string, draft: KeptListing, files?: File[]): Promise<void>
  /** Only the draft with this id, because another tab may have begun one of its own. */
  remove(owner: string, id: string): Promise<void>
}

const STORE = 'listings'

export function listingDrafts(factory: IDBFactory | undefined = globalThis.indexedDB): ListingDrafts | null {
  if (!factory) return null
  let database: Promise<IDBDatabase> | undefined
  const open = () => database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open('iris-market-drafts', 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = request.onblocked = () => { database = undefined; reject(new Error('Drafts can’t be kept in this browser.')) }
  })
  async function run<T = void>(mode: IDBTransactionMode, task: (store: IDBObjectStore, done: (value: T) => void) => void): Promise<T> {
    const db = await open()
    return new Promise<T>((resolve, reject) => {
      const work = db.transaction(STORE, mode)
      let result: T
      work.oncomplete = () => resolve(result)
      work.onerror = work.onabort = () => reject(work.error)
      task(work.objectStore(STORE), value => { result = value })
    })
  }
  const text = (owner: string) => owner + ':text', photos = (owner: string) => owner + ':files'
  return {
    read: owner => run('readonly', (store, done) => {
      const draft = store.get(text(owner)), files = store.get(photos(owner))
      files.onsuccess = () => done(draft.result && {draft: draft.result, files: files.result ?? []})
    }),
    async write(owner, draft, files) {
      const save = (kept?: File[]) => run('readwrite', store => { store.put(draft, text(owner)); if (kept) store.put(kept, photos(owner)) })
      // Without room for the photos the words are still worth keeping.
      await save(files).catch(() => save(files && []))
    },
    remove: (owner, id) => run('readwrite', store => {
      const draft = store.get(text(owner))
      draft.onsuccess = () => { if (draft.result?.id === id) { store.delete(text(owner)); store.delete(photos(owner)) } }
    }),
  }
}
