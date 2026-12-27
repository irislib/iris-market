import { Wallet, Mint, JSONInt, Amount, OutputData, deserializeProofs, serializeSwapPreview, deserializeSwapPreview, getTokenMetadata, getEncodedToken } from '@cashu/cashu-ts';
import type { CounterSource, OutputDataLike, Proof, RequestOptions, SerializedBlindedSignature } from '@cashu/cashu-ts';
export { Amount, OutputData, getTokenMetadata, getEncodedToken, serializeSwapPreview, deserializeSwapPreview };
export const json = value => JSON.parse(JSON.stringify(value));
export const hydrateProofs = proofs => deserializeProofs(proofs);
export const quoteFromJson = quote => ({ ...quote, amount: Amount.from(quote.amount), ...(quote.fee_reserve !== undefined ? { fee_reserve: Amount.from(quote.fee_reserve) } : {}) });
export const packPreview = preview => ({ ...json({ ...preview, outputData: undefined }), inputs: preview.inputs ? json(preview.inputs) : undefined, outputData: preview.outputData.map(OutputData.serialize) });
export const unpackPreview = preview => ({ ...preview, quote: quoteFromJson(preview.quote), inputs: preview.inputs ? hydrateProofs(preview.inputs) : undefined, outputData: preview.outputData.map(OutputData.deserialize) });

/** Browsers allow this much for everything that outlives its page. */
const KEEPALIVE_LIMIT = 48 * 1024;
// No cookies, redirects, unbounded responses, background retries or secret-bearing logs.
const mintAt = (mintUrl:string) => new Mint(mintUrl, { customRequest: async <T=unknown>({ endpoint, requestBody, method, headers }:RequestOptions):Promise<T> => {
    if (!endpoint.startsWith(`${mintUrl}/`)) throw new Error('Unexpected mint endpoint.');
    const body = requestBody ? JSONInt.stringify(requestBody) : undefined;
    // A payment is finished even when somebody leaves the page: some mints hold on to the coins of a request that was cut off.
    const response = await fetch(endpoint, { method: method || (body ? 'POST' : 'GET'), headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body, keepalive: !!body && body.length < KEEPALIVE_LIMIT,
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15_000) });
    const reader = response.body.getReader(), chunks = []; let length = 0;
    try { while (true) { const part = await reader.read(); if (part.done) break; length += part.value.length; if (length > 2 * 1024 * 1024) throw new Error('Mint response is too large.'); chunks.push(part.value); } }
    finally { await reader.cancel().catch(() => {}); }
    const answer = new Uint8Array(length); let offset = 0; for (const chunk of chunks) { answer.set(chunk, offset); offset += chunk.length; }
    const text = new TextDecoder().decode(answer);
    if (!response.ok) {
      // Only the mint's reason code is kept; its own words never reach the page.
      let code; try { code = JSON.parse(text)?.code; } catch { /* not every mint explains itself */ }
      throw Object.assign(new Error('The mint did not complete this request.'), Number.isSafeInteger(code) ? { code } : {});
    }
    return JSONInt.parse(text) as T;
  } });
export const createSdk = (mintUrl:string, { seed, counterSource }:{seed:Uint8Array;counterSource:CounterSource}) => new Wallet(mintAt(mintUrl), { unit: 'sat', bip39seed: seed, counterSource });

/** Whether somebody has used any part of an ordinary payment code. Asks only the mint that issued it. */
export const codeUsed = async (token:string):Promise<boolean> => (await codeStates(token)).some(({state}) => state === 'SPENT');
/** Whether some of its money is still there. Somebody may be collecting it at this moment, so that gets a few seconds to end. */
export async function codeLeft(token:string, pause = 1_000):Promise<boolean> {
  for (let looks = 5;; looks--) {
    const states = await codeStates(token);
    if (!looks || !states.some(({state}) => state === 'PENDING')) return states.some(({state}) => state !== 'SPENT');
    await new Promise(done => setTimeout(done, pause));
  }
}
function codeStates(token:string) {
  const {mint, incompleteProofs} = getTokenMetadata(token);
  return new Wallet(mintAt(mint.replace(/\/+$/, '')), {unit: 'sat'}).checkProofsStates(incompleteProofs);
}

/** NUT-09 recovery uses the exact persisted outputs, never a fresh counter range. */
export async function restoreOutputs(wallet:Wallet, outputs:OutputDataLike[]):Promise<(Proof|null)[]> {
  if (!outputs.length) return [];
  const response = await wallet.mint.restore({ outputs: outputs.map(output => output.blindedMessage) });
  if (!Array.isArray(response.outputs) || !Array.isArray(response.signatures) || response.outputs.length !== response.signatures.length || response.outputs.length > outputs.length) throw new Error('Invalid mint recovery response.');
  const requested = new Map(outputs.map(output => [output.blindedMessage.B_, output]));
  const signatures = new Map<string,SerializedBlindedSignature>();
  for (let index = 0; index < response.outputs.length; index++) {
    const blinded = response.outputs[index], signature = response.signatures[index], output = requested.get(blinded.B_);
    if (!output || signatures.has(blinded.B_) || signature.id !== output.blindedMessage.id || !Amount.from(signature.amount).equals(output.blindedMessage.amount)) throw new Error('Invalid mint recovery response.');
    signatures.set(blinded.B_, { ...signature, amount: Amount.from(signature.amount) });
  }
  await wallet.ensureOperableKeysets([...signatures.values()].map(signature => signature.id));
  return outputs.map(output => {
    const signature = signatures.get(output.blindedMessage.B_);
    return signature ? output.toProof(signature, wallet.getKeyset(signature.id)) : null;
  });
}
