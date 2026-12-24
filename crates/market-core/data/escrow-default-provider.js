// The escrow provider suggested at checkout. People can always choose someone else.
// Set "profile" to the provider's public key (64 hex characters) to turn the suggestion on.
// "notice" is shown to the buyer and the seller before either of them agrees.
// Keep the object plain JSON and the comments free of curly brackets: the native apps read it too.
globalThis.IrisEscrowDefault = {
  "profile": "",
  "name": "Iris Escrow",
  "notice": "Run by AI. It only steps in if someone asks for help, and it can’t move the money alone. It helps settle disputes but doesn’t guarantee the trade or cover losses."
};
