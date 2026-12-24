/** How much money a payment is missing, so people can add the right amount at once. Same sums as the phone apps. */
export function missingSats(amount: number, balance: number, coins: number, feePpk: number): number {
  const fee = (count: number) => Math.ceil(count * feePpk / 1000)
  const bits = (value: number) => value.toString(2)
  // The coins the recipient gets carry the fee for spending them.
  let send = amount
  for (let round = 0; round < 64; round++) {
    const next = amount + fee(bits(send).replaceAll('0', '').length)
    if (next <= send) break
    send = next
  }
  // Added money arrives as a few coins of each size, and any of them may be needed.
  let missing = Math.max(1, send - balance)
  for (let round = 0; round < 64; round++) {
    const next = send + fee(coins + 4 * bits(missing).length) - balance
    if (next <= missing) break
    missing = next
  }
  return missing
}
export const shortfallMessage = (sats: number) => `Not enough money in this wallet. Add ${sats} sats`
/** The amount in that message, or 0. */
export const shortfallIn = (message: unknown) => Number(/Not enough money in this wallet\. Add (\d+) sats/.exec(String(message ?? ''))?.[1]) || 0
