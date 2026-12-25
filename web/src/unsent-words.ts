import {createVault, indexedDbVaultBackend, type Vault} from './messaging/vault.ts'

/** Words somebody typed and has not sent yet, so a reload does not lose them. Locked in this browser, as messages are. */
export interface UnsentWords {
  read(name: string): Promise<string>
  /** Saves once the typing pauses. Empty words are forgotten. */
  write(name: string, words: string): void
  flush(): Promise<void>
}
const PAUSE = 400

export function unsentWords({vault = () => createVault({backend: indexedDbVaultBackend(globalThis.indexedDB, 'iris-market-unsent')}), account = () => createVault()}: {vault?: () => Vault; account?: () => Vault} = {}): UnsentWords {
  const waiting = new Map<string, string>()
  let timer: ReturnType<typeof setTimeout> | undefined, saving = Promise.resolve()
  /** Opened anew each time, so other tabs' words stay. Nothing is kept beside messages that need a password. */
  async function open(create: boolean) {
    if ((await account().status()).password) return null
    const kept = vault()
    if (!await kept.unlock()) { if (!create) return null; await kept.create() }
    return kept
  }
  function flush() {
    clearTimeout(timer)
    return saving = saving.then(async () => {
      if (!waiting.size) return
      const rows = [...waiting], kept = await open(rows.some(([, words]) => words))
      if (kept) for (const [name, words] of rows) {
        if (words) await kept.put(name, words); else if (await kept.get(name) !== undefined) await kept.del(name)
      }
      for (const [name, words] of rows) if (waiting.get(name) === words) waiting.delete(name)
    }).catch(() => {})
  }
  return {
    async read(name) {
      if (waiting.has(name)) return waiting.get(name)
      try { return await (await open(false))?.get<string>(name) ?? '' } catch { return '' }
    },
    write(name, words) { waiting.set(name, words); clearTimeout(timer); timer = setTimeout(() => void flush(), PAUSE) },
    flush,
  }
}
let shared: UnsentWords | undefined
/** The same words for every part of this page. */
export const pageWords = () => shared ??= unsentWords()
