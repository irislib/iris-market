/**
 * Finds the money of a person's other wallets with nothing but their twelve words. Each device counts its own coins,
 * so every one of them is looked for at every mint. The apps do the same, see `crates/market-core/src/wallet/words.rs`.
 */
import type {Wallet} from '@cashu/cashu-ts'
import {deviceWalletSeed, firstWalletSeed} from '../recovery-words.ts'
import {createSdk, getEncodedToken} from './sdk.ts'

/** So many secrets are asked for at once, and a wallet ends where the mint knows none of so many in a row. */
const AT_ONCE = 100, UNKNOWN = 300
/** More devices than anybody has. A longer list must not keep the mints busy. */
const MAX_DEVICES = 32
const fromHex = (text: string) => Uint8Array.from(text.match(/../g)!, part => parseInt(part, 16))

export interface FoundMoney {
  /** Codes for all of it, ready to be taken into the wallet that is here. */
  money: {mint: string; token: string; sats: number}[]
  /** Mints that did not answer, so nobody knows yet whether there is money. */
  unreached: string[]
}
export interface MoneySearch {
  words: string
  /** All devices that ever signed in to this profile, as far as is known. */
  devices: string[]
  mints: string[]
  /** The seed of the wallet that is here. Its money is here already. */
  own?: string
  sdkFactory?: typeof createSdk
}

async function unspentCoins(wallet: Wallet) {
  const coins: Awaited<ReturnType<Wallet['batchRestore']>>['proofs'] = []
  for (const {id} of wallet.keyChain.getKeysets()) {
    await wallet.ensureOperableKeysets([id])
    const {proofs} = await wallet.batchRestore(UNKNOWN, AT_ONCE, 0, id)
    for (let at = 0; at < proofs.length; at += AT_ONCE) {
      const some = proofs.slice(at, at + AT_ONCE), states = await wallet.checkProofsStates(some)
      if (states.length !== some.length) throw new Error('The mint did not say what is left.')
      coins.push(...some.filter((_, index) => states[index].state === 'UNSPENT'))
    }
  }
  return coins
}

export async function findMoney({words, devices, mints, own, sdkFactory = createSdk}: MoneySearch): Promise<FoundMoney> {
  const seeds = [...new Set([firstWalletSeed(words), ...devices.slice(0, MAX_DEVICES).map(device => deviceWalletSeed(words, device))])].filter(seed => seed !== own)
  const counterSource = {reserve: () => { throw new Error('Looking for money makes no new coins.') }, advanceToAtLeast: async () => {}} as unknown as Parameters<typeof createSdk>[1]['counterSource']
  const money: FoundMoney['money'] = [], unreached: string[] = []
  await Promise.all(mints.map(async mint => {
    const here: FoundMoney['money'] = []
    try {
      for (const encoded of seeds) {
        const seed = fromHex(encoded)
        try {
          const wallet = sdkFactory(mint, {seed, counterSource})
          await wallet.loadMint()
          const coins = await unspentCoins(wallet)
          for (let at = 0; at < coins.length; at += AT_ONCE) {
            const proofs = coins.slice(at, at + AT_ONCE)
            here.push({mint, token: getEncodedToken({mint, unit: 'sat', proofs}), sats: proofs.reduce((sum, proof) => sum + Number(proof.amount.toString()), 0)})
          }
        } finally { seed.fill(0) }
      }
    } catch { unreached.push(mint) }
    // What was found before a mint stopped answering is worth bringing already.
    money.push(...here)
  }))
  return {money, unreached}
}
