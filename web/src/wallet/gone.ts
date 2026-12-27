/** The people of a protected order settled it the other way while this payout was on its way. */
export const PAYOUT_GONE = 'This money went the other way, so nothing came in here. Open the order to see more.'
export const MONEY_GONE = 'This money is gone: it was already collected, or the sender took it back. Check your wallet.'
/** The same for somebody who sent it and wants it back. */
export const SENT_GONE = 'This payment is gone: it was collected, or you took it back on your other device.'
/** This person used the same wallet somewhere else, so a payment that was started here can't go out any more. */
export const MOVED = 'This wallet’s money was used on another device, so this payment didn’t go out.'
/** The mint took the money in and has not said yet what became of it. A cut-off request can leave it like that for long. */
export const WORKING = 'The payment service is still working on this. Try again in a moment.'
export const HELD = 'The payment service still holds this money. It isn’t lost. Try again later.'
export const isHeld = (cause: unknown) => cause instanceof Error && (cause.message === WORKING || cause.message === HELD)
/** How mints name money that they hold on to. */
export function isMintBusy(cause: unknown) {
  return (cause as {code?: unknown})?.code === 11002 || /token pending|proofs? (is|are) pending|still working on this/i.test(cause instanceof Error ? cause.message : String(cause))
}
/** The held payment never reached anybody, so another one can go out instead. */
export const SET_ASIDE = 'The payment service still holds your first try. Nobody else gets that money, and it comes back once the service lets go of it. You can pay now with the rest.'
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
