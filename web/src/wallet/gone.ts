/** The people of a protected order settled it the other way while this payout was on its way. */
export const PAYOUT_GONE = 'This money went the other way, so nothing came in here. Open the order to see more.'
export const MONEY_GONE = 'This money is gone: it was already collected, or the sender took it back. Check your wallet.'
/** This person used the same wallet somewhere else, so a payment that was started here can't go out any more. */
export const MOVED = 'This wallet’s money was used on another device, so this payment didn’t go out.'
export const isMoved = (cause: unknown) => cause instanceof Error && cause.message === MOVED
/** Pressing or pasting the same code again brings nothing. */
export const MONEY_HERE = 'You already have this money. Nothing new came in.'
/** Whether a payment code was used before. Mints and wallets only name it in their own terms. */
export function isMoneyGone(cause: unknown) {
  const text = cause instanceof Error ? cause.message : String(cause)
  return (cause as {code?: unknown})?.code === 11001 || text === MONEY_GONE || /already (been )?(spent|received|used|collected)|proofs? (is|are|was|were) spent/i.test(text)
}
/** What this device has found out about a payment code: its money is in this person's wallet, or somebody had used it before. */
export type MoneyFound = 'kept'|'gone'
