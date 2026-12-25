import {createVault, indexedDbVaultBackend, type Vault, type VaultBackend} from './messaging/vault.ts'

/** Words somebody typed and has not sent yet, so a reload does not lose them. Locked in this browser, as messages are. */
export interface UnsentWords {
  read(name: string): Promise<string>
  /** Saves once the typing pauses. Empty words are forgotten. */
  write(name: string, words: string): void
  flush(): Promise<void>
}
const PAUSE = 400
let defaultUnsentBackend: VaultBackend | undefined
let defaultAccountBackend: VaultBackend | undefined
const unsentBackend = () => defaultUnsentBackend ??= indexedDbVaultBackend(globalThis.indexedDB, 'iris-market-unsent')
const accountBackend = () => defaultAccountBackend ??= indexedDbVaultBackend(globalThis.indexedDB)

export function unsentWords({vault = () => createVault({backend: unsentBackend()}), account = () => createVault({backend: accountBackend()})}: {vault?: () => Vault; account?: () => Vault} = {}): UnsentWords {
  const waiting = new Map<string, string>()
  let timer: ReturnType<typeof setTimeout> | undefined, saving = Promise.resolve()
  /** Reuses the single IDB handle while reading fresh state so other tabs' words stay. Nothing is kept beside messages that need a password. */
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
      if (kept) {
        const puts: [string, string][] = [], dels: string[] = []
        for (const [name, words] of rows) {
          if (words) puts.push([name, words])
          else if (await kept.get(name) !== undefined) dels.push(name)
        }
        if (puts.length) await kept.putMany(puts)
        if (dels.length) await kept.delMany(dels)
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
