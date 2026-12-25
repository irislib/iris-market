import {DEFAULT_SUPPORTED_MINTS, closedMints, configuredLocalTestMint, firstOpenMint, isTestMint} from './mints.ts'
import {isSharedWalletEnabled, sharedWallet} from '../shared-wallet.ts'

/** The services a payment can be asked at, before this person's own wallet adds its own. */
export function baseMints(): string[] {
  const own = configuredLocalTestMint()
  return own ? [own, ...DEFAULT_SUPPORTED_MINTS] : [...DEFAULT_SUPPORTED_MINTS]
}
/** Test money is asked for only when the order is priced in it. */
export const testPriced = (order: {items: readonly {currency: string}[]}) => ['TESTSAT', 'TESTSATS'].includes(String(order.items[0]?.currency).toUpperCase())
/** Where a payment arrives unless the seller picks another service. */
export const usualMint = (urls: string[], test: boolean, closed: string[] = []) => configuredLocalTestMint()
  ?? urls.find(url => isTestMint(url) === test && !closed.includes(url)) ?? urls.find(url => isTestMint(url) === test) ?? urls[0]
/** Those that take no new money now; a payment there could not arrive. */
export const closedNow = () => configuredLocalTestMint() ? Promise.resolve([]) : closedMints(baseMints())
/** The same services, with the ones this person trusts in their shared wallet first. */
export async function walletMints(): Promise<string[]> {
  if (!isSharedWalletEnabled()) return baseMints()
  const snapshot = await sharedWallet.getClient().getSnapshot(sharedWallet.getSelectedWalletId())
  const trusted = snapshot.mints.filter(entry => entry.trusted && /^https:\/\//i.test(entry.url)).map(entry => entry.url.replace(/\/+$/, ''))
  return [...new Set([...trusted, ...baseMints()])]
}
const soon = <T>(work: Promise<T>, instead: T, ms = 3000) => new Promise<T>(resolve => {
  const timer = setTimeout(() => resolve(instead), ms)
  work.then(resolve, () => resolve(instead)).finally(() => clearTimeout(timer))
})
/** The usual service for this order, or nothing when that takes no new money now and the seller has to choose. */
export async function openMint(order: {items: readonly {currency: string}[]}): Promise<string | undefined> {
  if (testPriced(order)) return usualMint(baseMints(), true)
  if (configuredLocalTestMint()) return configuredLocalTestMint()
  const urls = await soon(walletMints(), baseMints())
  const candidates = urls.filter(url => !isTestMint(url))
  const found = await soon(firstOpenMint(candidates), {mint: candidates[0], closed: {}})
  return found.mint
}
