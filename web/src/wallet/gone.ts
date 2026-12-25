export const MONEY_GONE = 'This money is gone: it was already collected, or the sender took it back. Check your wallet.'
/** Whether a payment code was used before. Mints and wallets only name it in their own terms. */
export const isMoneyGone = (cause: unknown) => (cause as {code?: unknown})?.code === 11001 || /already (been )?(spent|received|used)|proofs? (is|are|was|were) spent/i.test(cause instanceof Error ? cause.message : String(cause))
