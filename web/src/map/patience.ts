import { SharedPromiseCache, type Header, type Source } from 'pmtiles'

/** Map data that did not arrive, as opposed to data that is missing or wrong. Asking again may help. */
export class MapAway extends Error {}
export const isAway = (error: unknown) => error instanceof MapAway || (error as Error)?.name === 'TimeoutError'

export interface PatienceOptions {
  /** Ends every wait, such as when the map closes. */
  signal?: AbortSignal
  /** Told when reads start waiting for a connection, and when none waits any more. */
  onWaiting?: (waiting: boolean) => void
  delays?: readonly number[]
  connection?: Partial<Pick<EventTarget, 'addEventListener' | 'removeEventListener'>>
}

/**
 * Repeats reads that fail because the connection is away: after a pause that grows, at once when the
 * device comes online, and at once when another read gets through. Other failures pass straight on.
 */
export function createPatience({ signal, onWaiting = () => {}, delays = [1000, 2000, 4000, 8000, 15000], connection = globalThis }: PatienceOptions = {}) {
  const waiting = new Set<() => void>()
  let away = 0
  const wake = () => { for (const go of [...waiting]) go() }
  const pause = (milliseconds: number, ends: AbortSignal[]) => new Promise<void>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer); waiting.delete(finish); connection.removeEventListener?.('online', finish)
      for (const end of ends) end.removeEventListener('abort', finish)
      const ended = ends.find(end => end.aborted)
      if (ended) reject(ended.reason); else resolve()
    }
    const timer = setTimeout(finish, milliseconds)
    waiting.add(finish); connection.addEventListener?.('online', finish)
    for (const end of ends) end.addEventListener('abort', finish, { once: true })
    if (ends.some(end => end.aborted)) finish()
  })
  return async function patient<T>(read: () => Promise<T>, abort?: AbortSignal): Promise<T> {
    const ends = [signal, abort].filter(end => !!end)
    let failed = false
    try {
      for (let tries = 0; ; tries++) {
        try {
          const result = await read()
          if (failed) wake()
          return result
        } catch (error) {
          if (!isAway(error) || ends.some(end => end.aborted)) throw error
          if (!failed) { failed = true; if (!away++) onWaiting(true) }
          await pause(delays[Math.min(tries, delays.length - 1)], ends)
        }
      }
    } finally { if (failed && !--away) onWaiting(false) }
  }
}

/** The library remembers a failed read for good, which left the map blank until the page was reloaded. This forgets it. */
export class ArchiveCache extends SharedPromiseCache {
  getHeader(source: Source) { return this.forgetting(super.getHeader(source)) }
  getDirectory(source: Source, offset: number, length: number, header: Header) { return this.forgetting(super.getDirectory(source, offset, length, header)) }
  private async forgetting<T>(read: Promise<T>): Promise<T> {
    try { return await read } catch (error) { this.cache.clear(); throw error }
  }
}
