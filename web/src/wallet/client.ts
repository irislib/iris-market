import { createVault, indexedDbVaultBackend } from '../messaging/vault.ts';
import { EscrowError, requireEscrow, escrowRoot, escrowSigner, policy, binding, tokenBinding, validTradeId, requireEscrowMint, refundOpen, checkFunding, template, transcript, signatures, sign, applySignatures, validateSwap } from './escrow.ts';
import type { EscrowAction, WireSwap } from './escrow.ts';
import {localTestMint, PAYMENT_MINTS, TEST_MINT} from './mints.ts';
import {missingSats, shortfallMessage} from './shortfall.ts';
import { encryptBackup, decryptBackup } from './backup.ts';
import { HELD, MONEY_GONE, MOVED, PAYOUT_GONE, WORKING, isMintBusy, isMoneyGone, isMoved } from './gone.ts';
import { Amount, OutputData, createSdk, json, hydrateProofs, getTokenMetadata, getEncodedToken, serializeSwapPreview, deserializeSwapPreview, packPreview, unpackPreview, quoteFromJson, restoreOutputs } from './sdk.ts';
import type { Wallet, SerializedProof, SerializedSwapPreview, SerializedOutputData } from '@cashu/cashu-ts';
import type { Vault } from '../messaging/vault.ts';
type ProofState='ready'|'reserved'|'sent'|'spent';
type OperationState='pending'|'complete'|'cancelled';
type OperationType='send'|'receive'|'mint'|'lightning';
type EscrowActivity='funding'|'payout'|'refund';
interface StoredQuote {quote:string;request:string;amount:string;unit:string;state:string;expiry:number;fee_reserve?:string;pubkey?:string}
interface StoredPreview {quote:StoredQuote;inputs?:SerializedProof[];outputData:SerializedOutputData[]}
interface EscrowRecord {trade:string; terms:string; token?:string; direction?:'release'|'refund'; signed?:WireSwap}
interface WalletOperation {/** Made room for another try because the mint held on to it. Nobody ever got its code. */aside?:boolean;/** Another copy of this wallet used the coins. */moved?:boolean;escrow?:EscrowRecord;id:string;type:OperationType;mint:string;amount:string;fee:string;state:OperationState;createdAt:number;sentAt?:number;error?:string;phase?:string;invoiceId?:string;parentPaymentId?:string;parentTokenId?:string;reclaimId?:string;capacityProofs?:number;capacityBytes?:number;swap?:SerializedSwapPreview;preview?:StoredPreview;quote?:StoredQuote;meltInputs?:SerializedProof[];token?:string}
interface MintRecord {url:string;proofs:{proof:SerializedProof;state:ProofState;operationId?:string}[];counters:Record<string,number>}
interface WalletData {escrowRoot?:string;escrowVotes?:Record<string,EscrowRecord>;schema:1;seed:string;selectedMint:string;mints:MintRecord[];ops:WalletOperation[];invoices:{id:string;mint:string;amount:string;state:string;quote:StoredQuote}[];quotes:{id:string;mint:string;quote:StoredQuote}[];reviewRequired?:boolean;/** A copy of this wallet may be in use somewhere else. */backedUp?:boolean}
export interface WalletState {status:string;busy:boolean;error:string;password:boolean;selectedMint:string;balance:string;reviewRequired:boolean;mints:{url:string;supported:boolean;balance:string;reserved:string}[];invoices:{id:string;mint:string;request:string;amount:string;state:string;expiresAt:number}[];history:{id:string;mint:string;type:OperationType;escrow?:EscrowActivity;amount:string;fee:string;state:OperationState;createdAt:number;canReclaim:boolean;collected?:boolean;/** Another copy of this wallet used it. */moved?:boolean;/** Set aside for another try. */aside?:boolean;/** What came in again of a payment that was taken back. */back?:string}[];pending:{id:string;mint:string;type:OperationType;escrow?:EscrowActivity;amount:string;state:'pending';canReclaim:boolean;error:string}[]}
/** The key for a wallet that does not exist yet, when it comes from the person's words. */
export interface NewWalletKey {seed:string;/** Protected orders are opened with the same key on every device of theirs. */escrowRoot:string}
interface WalletOptions {newKey?:()=>Promise<NewWalletKey|undefined>;onChange?:(state:WalletState)=>void;vault?:Vault;sdkFactory?:typeof createSdk;allowedMints?:string[];developerMint?:string;alone?:<T>(action:() => Promise<T>)=>Promise<T>;backupIterations?:number;maxProofs?:number;maxBytes?:number}

export const DEFAULT_MINT = PAYMENT_MINTS[0] ?? TEST_MINT;
const MAX_AMOUNT = 2_100_000_000_000_000n;
const MAX_TOKEN = 256 * 1024;
class WalletError extends Error {}
/** Whether a receive was named after what it pays, like `order-collect:…`. One pasted from a chat is named after its code only. */
const pays = (id?:string) => !!id?.includes(':') && !id.startsWith('code:');
const SPENT = 'Somebody has already collected this money, so you can’t take it back.';
const OTHER_PAYMENT = 'The payment service answered about a different payment. Try again later.', ONLY_PART = 'The payment service has sent only part of this money so far. Try again later.';
const fail = (message:string):never => { throw new WalletError(message); };
const integer = (value, positive = true) => {
  const text = String(value);
  if (!/^\d{1,16}$/.test(text)) fail('Enter a whole number of sats.');
  const amount = BigInt(text);
  if (amount > MAX_AMOUNT || (positive && amount === 0n)) fail('Enter a valid amount of sats.');
  return amount;
};
const sum = (proofs:{amount:{toString():string}}[]):bigint => proofs.reduce((total, proof) => total + BigInt(proof.amount.toString()), 0n);
const hex = bytes => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
const fromHex = (text:string) => Uint8Array.from(text.match(/../g), part => parseInt(part, 16));
const id = () => crypto.randomUUID();
const now = () => Math.floor(Date.now() / 1000);
/** Seconds a payment may still be on its way to the mint after this device gave up on it. */
const ON_ITS_WAY = 60;
/** Milliseconds before asking what became of a payment whose answer got lost. */
const ASK_AGAIN = 700;
const ordinaryProof = proof => {if(proof.witness)return false;try{const secret=JSON.parse(proof.secret);return !secret||typeof secret!=='object';}catch{return true;}};
export function normalizeMint(value, developerMint?:string) {
  let url;
  try { url = new URL(value); } catch { fail('Enter a valid HTTPS mint address.'); }
  if ((url.protocol !== 'https:' && !(developerMint && localTestMint(developerMint) === url.href.replace(/\/+$/, ''))) || url.username || url.password || url.search || url.hash) fail('Use an HTTPS mint address without credentials, a query or a fragment.');
  return url.href.replace(/\/+$/, '');
}
function validateData(raw:unknown, developerMint?:string, maxProofs = 8192):WalletData {
  const value=raw as WalletData;
  if (value?.schema !== 1 || !/^[a-f0-9]{128}$/.test(value.seed) || !Array.isArray(value.mints) || value.mints.length > 16 || !Array.isArray(value.ops) || value.ops.length > 1024 || !Array.isArray(value.invoices) || value.invoices.length > 512 || !Array.isArray(value.quotes) || value.quotes.length > 128) fail('Unsupported wallet backup.');
  if (value.escrowRoot !== undefined && !validTradeId(value.escrowRoot)) fail('Invalid escrow wallet recovery key.');
  if (value.escrowVotes !== undefined && (!value.escrowVotes || typeof value.escrowVotes !== 'object' || Object.keys(value.escrowVotes).length > 1024)) fail('Invalid escrow signing history.');
  const urls = new Set();
  for (const mint of value.mints) {
    if (normalizeMint(mint.url,developerMint) !== mint.url || urls.has(mint.url) || !Array.isArray(mint.proofs) || mint.proofs.length > maxProofs || !mint.counters || typeof mint.counters !== 'object') fail('Invalid wallet data.');
    urls.add(mint.url);
    for (const counter of Object.values(mint.counters)) if (!Number.isSafeInteger(counter) || counter < 0) fail('Invalid wallet counters.');
    const secrets = new Set();
    for (const item of mint.proofs) {
      if (!['ready', 'reserved', 'sent', 'spent'].includes(item.state) || typeof item.proof?.secret !== 'string' || item.proof.secret.length > 4096 || secrets.has(item.proof.secret)) fail('Invalid wallet proofs.');
      integer(item.proof.amount); hydrateProofs([item.proof]); secrets.add(item.proof.secret);
    }
  }
  if (value.selectedMint && !urls.has(value.selectedMint)) fail('Invalid selected mint.');
  const operationIds = new Set();
  for (const operation of value.ops) {
    if (typeof operation.id !== 'string' || operationIds.has(operation.id) || !urls.has(operation.mint) || !['send', 'receive', 'mint', 'lightning'].includes(operation.type) || !['pending', 'complete', 'cancelled'].includes(operation.state)) fail('Invalid wallet operations.');
    integer(operation.amount); integer(operation.fee, false); operationIds.add(operation.id);
    for (const field of ['capacityBytes', 'capacityProofs']) if (operation[field] !== undefined && (!Number.isSafeInteger(operation[field]) || operation[field] < 0 || operation[field] > 8 * 1024 * 1024)) fail('Invalid wallet recovery capacity.');
    if (operation.swap) deserializeSwapPreview(operation.swap);
    if (operation.preview) unpackPreview(operation.preview);
  }
  for(const operation of value.ops){
    if(operation.parentTokenId){
      const parent=value.ops.find(item=>item.id===operation.parentTokenId);
      if(operation.type!=='receive'||operation.parentPaymentId||!parent||parent.type!=='send'||parent.mint!==operation.mint||parent.reclaimId!==operation.id||!['complete','cancelled'].includes(parent.state))fail('Invalid token reclaim recovery record.');
    }
    if(operation.type==='send'&&operation.reclaimId&&!value.ops.some(child=>child.id===operation.reclaimId&&child.parentTokenId===operation.id))fail('Missing token reclaim recovery record.');
  }
  for (const mint of value.mints) for (const proof of mint.proofs) if (proof.state === 'reserved' && !operationIds.has(proof.operationId)) fail('A reserved proof is missing its recovery record.');
  return value;
}

/** Wallet actions in different tabs take turns, so two tabs never spend the same money. */
const oneTabAtATime = <T>(action:() => Promise<T>):Promise<T> => typeof window !== 'undefined' && globalThis.navigator?.locks ? navigator.locks.request('iris-market-cashu', action) as Promise<T> : action();

/** Independent of Nostr identity. Every money mutation journals exact outputs before contacting a mint. */
export function createCashuWallet({ onChange = () => {}, newKey, vault = createVault({ backend: indexedDbVaultBackend(globalThis.indexedDB, 'iris-market-cashu') }), sdkFactory = createSdk, allowedMints,developerMint, alone = oneTabAtATime, backupIterations, maxProofs = 8192, maxBytes = 8 * 1024 * 1024 }:WalletOptions = {}) {
  let data:WalletData, status = 'disabled', error = '', password = false, busy = false, destroyed = false;
  let queue = Promise.resolve(), activeOperationId;
  const wallets = new Map<string,Wallet>(), seeds = new Set<Uint8Array>();
  if(developerMint)developerMint=localTestMint(developerMint);
  const normalize = value=>normalizeMint(value,developerMint);
  const validate = value=>validateData(value,developerMint,maxProofs);
  const supported = allowedMints ? new Set(allowedMints.map(normalize)) : null;
  const isSupported = url => !supported || supported.has(url);
  const requireSupported = url => { if (!isSupported(url)) fail('This website can’t use money kept by ' + new URL(url).hostname + '. It stays in your saved wallet.'); };
  const reclaimable = operation => {
    if(operation.escrow||operation.type!=='send'||operation.state!=='complete'||operation.reclaimId||!operation.token)return false;
    const sent=data.mints.find(mint=>mint.url===operation.mint)?.proofs.filter(item=>item.operationId===operation.id&&item.state==='sent')||[];
    return sent.length>0&&sent.every(item=>ordinaryProof(item.proof));
  };
  /** Somebody has used money this wallet sent. */
  const collected = (operation:WalletOperation) => {
    if(operation.escrow||operation.type!=='send'||operation.state!=='complete'||operation.reclaimId)return false;
    // Money that was sent stays listed until a mint says that it is spent.
    return !data.mints.find(mint=>mint.url===operation.mint)?.proofs.some(item=>item.operationId===operation.id&&item.state==='sent');
  };
  const escrowActivity = (operation:WalletOperation):EscrowActivity|undefined => {
    if (!operation.escrow) return undefined;
    if (operation.type === 'send') return 'funding';
    return operation.escrow.direction === 'refund' ? 'refund' : 'payout';
  };
  /** A payout nobody else has signed is a request, not money on its way; the order shows it. */
  const awaitingEscrow = (operation:WalletOperation) => !!operation.escrow && operation.type === 'receive' && operation.phase === 'escrow-proposed';
  const publicState = ():WalletState => {
    const mints = (data?.mints || []).map(mint => ({ url: mint.url, supported: isSupported(mint.url), balance: sum(mint.proofs.filter(item => item.state === 'ready').map(item => item.proof)).toString(), reserved: sum(mint.proofs.filter(item => item.state === 'reserved').map(item => item.proof)).toString() }));
    return { status, busy, error, password, selectedMint: data?.selectedMint || '', balance: mints.find(mint => mint.url === data?.selectedMint)?.balance || '0', mints,
      reviewRequired: !!data?.reviewRequired,
      invoices: (data?.invoices || []).map(invoice => ({ id: invoice.id, mint: invoice.mint, request: invoice.quote.request, amount: invoice.amount, state: invoice.state, expiresAt: invoice.quote.expiry })),
      history: (data?.ops || []).filter(operation => !operation.parentPaymentId&&!operation.parentTokenId&&!awaitingEscrow(operation)).map(operation => ({ id: operation.id, mint: operation.mint, type: operation.type, escrow:escrowActivity(operation), amount: operation.amount, fee: operation.fee, state: operation.state, createdAt: operation.createdAt, canReclaim:!!reclaimable(operation), collected:collected(operation),...(operation.moved?{moved:true}:{}), ...(operation.aside?{aside:true}:{}), ...(operation.type==='send'&&operation.state==='cancelled'?{back:operation.aside?operation.amount:data.ops.find(item=>item.id===operation.reclaimId)?.amount}:{}) })).reverse(),
      pending: (data?.ops || []).filter(operation => (operation.state === 'pending'||operation.type==='send'&&operation.reclaimId&&data.ops.find(item=>item.id===operation.reclaimId)?.state==='pending') && !operation.parentPaymentId&&!operation.parentTokenId&&!awaitingEscrow(operation)).map(operation => ({ id: operation.id, mint:operation.mint, type: operation.type, escrow:escrowActivity(operation), amount: operation.amount, state: 'pending', canReclaim: operation.type === 'lightning' && ['melt-ready', 'melt'].includes(operation.phase) && !operation.reclaimId, error: operation.error || 'This isn’t finished yet.' })) };
  };
  const emit = () => { if (!destroyed) onChange(publicState()); };
  const assertReady = () => { if (status !== 'ready' || !data) fail('Unlock your wallet first.'); };
  /** Another tab may have used the wallet since; start every action from what is saved. */
  const catchUp = async () => { if (status === 'ready' && await vault.refresh()) data = validate(await vault.get('wallet')); };
  /** Browsers word a failed connection differently. */
  const unreachable = cause => cause instanceof TypeError && /failed to fetch|load failed|networkerror/i.test(cause.message);
  const serial = fn => {
    const result = queue.then(async () => {
      if (destroyed) fail('Wallet is closed.');
      busy = true; error = ''; emit();
      try { return await alone(async () => { await catchUp(); return fn(); }); }
      catch (cause) { error = cause instanceof WalletError || cause instanceof EscrowError ? cause.message : /another tab/.test(cause?.message) ? 'Another tab is using the wallet. Try again when it has finished.' : isMoneyGone(cause) ? MONEY_GONE : isMintBusy(cause) ? HELD : unreachable(cause) ? 'Could not reach the payment service. Check your connection and try again.' : 'The wallet could not finish this. Look at what is still open in your wallet before you try again.'; emit(); throw new WalletError(error); }
      finally { busy = false; emit(); }
    });
    queue = result.catch(() => {}); return result;
  };
  const bytesUsed = value => new TextEncoder().encode(JSON.stringify({ schema: 1, entries: [['wallet', value]] })).length;
  const assertCapacity = next => {
    const pending = next.ops.filter(item => item.state === 'pending');
    if (bytesUsed(next) + pending.reduce((sum, item) => sum + (item.capacityBytes || 0), 0) > maxBytes) fail('Wallet storage is nearly full. Existing pending payments can still be recovered.');
    for (const mint of next.mints) if (mint.proofs.length + pending.filter(item => item.mint === mint.url).reduce((sum, item) => sum + (item.capacityProofs || 0), 0) > maxProofs) fail('This wallet needs fewer pending transfers before accepting more funds.');
  };
  const commit = async (mutate:(data:WalletData)=>void) => {
    assertReady(); const next = structuredClone(data); mutate(next);
    // Spent inputs remain in their immutable operation journals; duplicate proof rows add no recovery value.
    for (const mint of next.mints) mint.proofs = mint.proofs.filter(item => item.state !== 'spent');
    const owner = next.ops.find(item => item.id === activeOperationId && item.state === 'pending');
    if (owner) {
      const previous = new Set(data.mints.flatMap(mint => mint.proofs.map(item => item.proof.secret)));
      const addedProofs = next.mints.flatMap(mint => mint.proofs).filter(item => !previous.has(item.proof.secret)).length;
      owner.capacityProofs = Math.max(0, (owner.capacityProofs || 0) - addedProofs);
      owner.capacityBytes = Math.max(0, (owner.capacityBytes || 0) - Math.max(0, bytesUsed(next) - bytesUsed(data)));
    }
    validate(next); assertCapacity(next); await vault.put('wallet', next); data = next; emit();
  };
  const mintData = url => { const mint = data.mints.find(mint => mint.url === url); if (!mint) fail('Add and select this mint before using it.'); return mint; };
  const selected = () => { assertReady(); if (!data.selectedMint) fail('Select a mint first.'); return data.selectedMint; };
  const spendable = url => { if (data.reviewRequired) fail('Refresh the restored wallet before spending. Stop using its original copy.'); return hydrateProofs(mintData(url).proofs.filter(item => item.state === 'ready').map(item => item.proof)); };
  const sdk = async url => {
    requireSupported(url); mintData(url);
    if (!wallets.has(url)) {
      const seed = fromHex(data.seed); seeds.add(seed);
      const reserve = async (keyset, start, count) => {
        if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(start + count)) fail('Invalid wallet counter reservation.');
        await commit(next => { const counters = next.mints.find(mint => mint.url === url).counters; if (start < (counters[keyset] || 0)) fail('Wallet counters changed. Retry this operation.'); counters[keyset] = start + count; });
        return { start, count };
      };
      const counterSource = { reserve: (keyset, count) => reserve(keyset, mintData(url).counters[keyset] || 0, count), reserveAt: reserve,
        advanceToAtLeast: (keyset, minimum) => commit(next => { if (!Number.isSafeInteger(minimum) || minimum < 0) fail('Invalid wallet counter.'); const counters = next.mints.find(mint => mint.url === url).counters; counters[keyset] = Math.max(counters[keyset] || 0, minimum); }), snapshot: async () => ({ ...mintData(url).counters }) };
      const instance = sdkFactory(url, { seed, counterSource });
      await instance.loadMint(); wallets.set(url, instance);
    }
    return wallets.get(url);
  };
  const add = async url => {
    url = normalize(url); requireSupported(url);
    if (!data.mints.some(mint => mint.url === url)) await commit(next => { if (next.mints.length >= 16) fail('You can add up to 16 mints.'); next.mints.push({ url, proofs: [], counters: {} }); });
    await sdk(url); return url;
  };
  const operation = operationId => { const result = data.ops.find(item => item.id === operationId); if (!result) fail('Operation not found.'); return result; };
  const persistOperation = async entry => commit(next => {
    if (next.ops.length >= 1024) fail('Wallet history is full. Export a backup before continuing.');
    const outputCount = (entry.swap?.keepOutputs?.length || 0) + (entry.swap?.sendOutputs?.length || 0) + (entry.preview?.outputData?.length || 0) + (entry.type === 'lightning' ? 64 : 0);
    const ownInputs = (entry.swap?.inputs || entry.preview?.inputs || []).filter(proof => next.mints.find(mint => mint.url === entry.mint).proofs.some(item => item.proof.secret === proof.secret)).length;
    entry = { ...entry, capacityProofs: Math.max(0, outputCount - ownInputs), capacityBytes: 16384 + outputCount * 4096 };
    if(entry.parentTokenId){
      const parent=next.ops.find(item=>item.id===entry.parentTokenId);
      if(!parent||parent.type!=='send'||parent.state!=='complete'||parent.reclaimId||parent.mint!==entry.mint)fail('This token already has a reclaim operation.');
      parent.reclaimId=entry.id;
    }
    if (entry.parentPaymentId) {
      const parent = next.ops.find(item => item.id === entry.parentPaymentId);
      if (!parent || parent.state !== 'pending' || parent.reclaimId) fail('This payment already has a recovery operation.');
      parent.reclaimId = entry.id; parent.phase = 'reclaiming'; parent.capacityBytes = 0; parent.capacityProofs = 0;
    }
    next.ops.push(entry);
    const inputs = entry.swap?.inputs || entry.preview?.inputs || [];
    const mint = next.mints.find(mint => mint.url === entry.mint);
    for (const proof of inputs) {
      const own = mint.proofs.find(item => item.proof.secret === proof.secret);
      if (entry.type !== 'receive' && (!own || own.state !== 'ready')) fail('These funds are already reserved.');
      if (own) { if (own.state !== 'ready' && !(entry.escrow && entry.type==='receive' && own.state==='sent' && next.ops.find(o=>o.id===own.operationId)?.escrow?.trade===entry.escrow.trade) && !(entry.parentPaymentId && own.state === 'reserved' && own.operationId === entry.parentPaymentId)&&!(entry.parentTokenId&&own.state==='sent'&&own.operationId===entry.parentTokenId)) fail('This token has already been used.'); own.state = 'reserved'; own.operationId = entry.id; }
    }
  });
  const addProofs = (mint, proofs, state, operationId) => {
    for (const proof of json(proofs)) {
      const existing = mint.proofs.find(item => item.proof.secret === proof.secret);
      if (existing) continue; // Never revive a spent/sent proof from an old backup or mint replay.
      mint.proofs.push({ proof, state, operationId });
    }
  };
  const finishSwap = async (entry, result) => {
    const amount = sum(result.send || []).toString();
    // The mint’s extra proofs only matter offline and for protected payments. Without them the code is short enough to scan.
    const token = entry.type === 'send' ? getEncodedToken({ mint: entry.mint, unit: 'sat', proofs: result.send }, { removeDleq: !entry.escrow }) : undefined;
    await commit(next => {
      const record = next.ops.find(item => item.id === entry.id), mint = next.mints.find(item => item.url === entry.mint);
      for (const proof of mint.proofs) if (proof.operationId === entry.id && proof.state === 'reserved') proof.state = 'spent';
      addProofs(mint, result.keep || [], 'ready', entry.id);
      if (entry.type === 'lightning') {
        addProofs(mint, result.send, 'reserved', entry.id); record.phase = 'melt-ready'; record.meltInputs = json(result.send);
      } else { addProofs(mint, result.send || [], 'sent', entry.id); record.state = 'complete'; if (token) record.token = token; }
      record.error = '';
      if(entry.parentTokenId){const parent=next.ops.find(item=>item.id===entry.parentTokenId);parent.state='cancelled';parent.fee=(BigInt(parent.fee)+BigInt(record.fee)).toString();parent.error='';}
      if (entry.parentPaymentId) { const parent = next.ops.find(item => item.id === entry.parentPaymentId); parent.state = 'cancelled'; parent.fee = (BigInt(parent.swap.fees) + BigInt(record.fee)).toString(); parent.error = ''; }
    });
    return { id: entry.parentPaymentId || entry.parentTokenId || entry.id, ...(entry.parentPaymentId||entry.parentTokenId ? {state:'cancelled'} : {}), amount: entry.type === 'send' ? amount : entry.amount, fee: entry.fee, ...(token ? { token } : {}) };
  };
  /** A payment that was set aside comes back whole, in the old coins or in the new ones it was turned into. */
  const comeBack = async (entry, result?) => {
    await commit(next => {
      const mint = next.mints.find(item => item.url === entry.mint), record = next.ops.find(item => item.id === entry.id);
      for (const proof of mint.proofs) if (proof.operationId === entry.id && proof.state === 'reserved') { proof.state = result ? 'spent' : 'ready'; if (!result) delete proof.operationId; }
      if (result) addProofs(mint, [...(result.keep || []), ...(result.send || [])], 'ready', entry.id);
      record.state = 'cancelled'; record.error = ''; if (!result) record.fee = '0';
    });
    return { id: entry.id, amount: entry.amount, fee: entry.fee, state: 'cancelled' };
  };
  const finishMint = async (entry, proofs) => {
    if (sum(proofs) !== BigInt(entry.amount)) fail('The payment service answered with a different amount. Try again later.');
    await commit(next => { addProofs(next.mints.find(mint => mint.url === entry.mint), proofs, 'ready', entry.id); const record = next.ops.find(item => item.id === entry.id); record.state = 'complete'; record.error = ''; next.invoices.find(invoice => invoice.id === entry.invoiceId).state = 'ISSUED'; });
    return { id: entry.id, amount: entry.amount, fee: '0' };
  };
  const finishMelt = async (entry, result) => {
    if (result.quote.quote !== entry.quote.quote || result.quote.unit !== 'sat' || String(result.quote.amount) !== entry.amount) fail(OTHER_PAYMENT);
    if (result.quote.state !== 'PAID') return { id: entry.id, state: 'pending', fee: entry.fee };
    const paidFee = sum(hydrateProofs(entry.preview.inputs)) - sum(result.change) - BigInt(entry.amount) + BigInt(entry.swap.fees);
    if (paidFee < 0n || paidFee > BigInt(entry.maxFee)) fail('The payment service answered with a different fee. Try again later.');
    await commit(next => { const mint = next.mints.find(item => item.url === entry.mint); for (const proof of mint.proofs) if ([entry.id, entry.reclaimId].includes(proof.operationId) && proof.state === 'reserved') proof.state = 'spent'; if (entry.reclaimId) { const reclaim = next.ops.find(item => item.id === entry.reclaimId); reclaim.state = 'cancelled'; reclaim.error = ''; } addProofs(mint, result.change, 'ready', entry.id); const record = next.ops.find(item => item.id === entry.id); record.state = 'complete'; record.fee = paidFee.toString(); record.error = ''; });
    return { id: entry.id, state: 'complete', fee: paidFee.toString() };
  };
  const attempt = async (entry, recovering = false, allowSwap = true) => {
    const previous = activeOperationId; activeOperationId = entry.id;
    try { return await attemptInner(entry, recovering, allowSwap); } finally { activeOperationId = previous; }
  };
  /** Taking in somebody's payment code, not returning our own money. */
  const payout = (entry:WalletOperation) => entry.type === 'receive' && !!entry.escrow;
  const receiving = (entry:WalletOperation) => entry.type === 'receive' && !entry.escrow && !entry.parentPaymentId && !entry.parentTokenId;
  /** Our own money on its way out, or on its way back from a code nobody collected. The mint has issued nothing for it yet. */
  const paying = (entry:WalletOperation) => entry.type === 'send' && !entry.reclaimId || entry.type === 'lightning' && entry.phase === 'split';
  const takingBack = (entry:WalletOperation) => entry.type === 'receive' && !!entry.parentTokenId;
  const attemptInner = async (entry, recovering = false, allowSwap = true) => {
    if(entry.type==='send'&&entry.reclaimId){const result=await attempt(operation(entry.reclaimId),true);return {...result,id:entry.id,...(operation(entry.id).state==='cancelled'?{state:'cancelled'}:{})};}
    if(entry.state==='cancelled')return {id:entry.id,amount:entry.amount,fee:entry.fee,state:'cancelled'};
    if (entry.state === 'complete') return { id: entry.id, amount: entry.amount, fee: entry.fee, state: 'complete', ...(entry.token ? { token: entry.token } : {}) };
    if(entry.phase==='escrow-proposed') fail('Waiting for the other escrow signature. Open the trade to continue.');
    const wallet = await sdk(entry.mint);
    try {
      if (entry.reclaimId) {
        const quote = await wallet.checkMeltQuoteBolt11(entry.quote.quote);
        if (quote.quote !== entry.quote.quote || quote.unit !== 'sat' || String(quote.amount) !== entry.amount) fail(OTHER_PAYMENT);
        if (quote.state === 'PAID' && entry.preview) {
          const preview = unpackPreview(entry.preview);
          await wallet.ensureOperableKeysets((quote.change || []).map(signature => signature.id));
          return finishMelt(entry, { quote, change: wallet.createMeltChangeProofs(preview.outputData, quote.change || []) });
        }
        if (quote.state !== 'UNPAID') return {id:entry.id,state:'pending',fee:entry.fee};
        return attempt(operation(entry.reclaimId), true);
      }
      if (entry.type === 'mint') {
        const preview = unpackPreview(entry.preview);
        if (recovering) {
          const restored = await restoreOutputs(wallet, preview.outputData);
          if (restored.every(Boolean)) return finishMint(entry, restored);
          if (restored.some(Boolean)) fail(ONLY_PART);
          const quote = await wallet.checkMintQuoteBolt11(preview.quote.quote);
          if (quote.quote !== preview.quote.quote || quote.unit !== 'sat' || String(quote.amount) !== entry.amount) fail(OTHER_PAYMENT);
          if (quote.state !== 'PAID') fail('This money has not arrived yet. Try again later.');
        }
        return finishMint(entry, await wallet.completeMint(preview));
      }
      if (entry.phase !== 'melt-ready' && entry.phase !== 'melt') {
        const preview = deserializeSwapPreview(entry.swap); let result;
        if (recovering) {
          const keep = preview.keepOutputs || [], send = preview.sendOutputs || [];
          const issued = async () => {
            const restored = await restoreOutputs(wallet, [...keep, ...send]);
            if (restored.every(Boolean)) return { keep: restored.slice(0, keep.length), send: restored.slice(keep.length) };
            if (restored.some(Boolean)) fail(ONLY_PART);
          };
          result = await issued();
          if (!result) {
            const states = await wallet.checkProofsStates(preview.inputs), spent = states.some(state => state.state === 'SPENT');
            // It may be this very transfer that spent them, a moment after the first question.
            if (spent) result = await issued();
            if (!result && spent && (paying(entry) || takingBack(entry))) { await letGo(entry); fail(takingBack(entry) ? SPENT : MOVED); }
            // Nothing was issued to us and all of it is spent: somebody else has this money, so there is nothing left to wait for.
            if (!result && (receiving(entry) || payout(entry)) && states.length === preview.inputs.length && states.every(state => state.state === 'SPENT')) {
              await commit(next => { next.ops.find(item => item.id === entry.id).state = 'cancelled'; }); fail(payout(entry) ? PAYOUT_GONE : MONEY_GONE);
            }
            if (!result && (states.length !== preview.inputs.length || states.some(state => state.state !== 'UNSPENT'))) fail(now() - entry.createdAt < ON_ITS_WAY ? WORKING : HELD);
          }
        }
        if (entry.aside) return comeBack(entry, result);
        // A status check may recover an issued payment but cannot create one after trade expiry.
        if (!result && !allowSwap) return {id:entry.id, state:'pending', fee:entry.fee};
        if (!result && entry.escrow && entry.type === 'send') await commit(next => { next.ops.find(item => item.id === entry.id).sentAt = now(); });
        result ||= await wallet.completeSwap(preview);
        const completed = await finishSwap(entry, result);
        if (entry.type !== 'lightning') return completed;
        entry = operation(entry.id);
      }
      if (entry.phase === 'melt-ready') {
        const preview = await wallet.prepareMelt('bolt11', quoteFromJson(entry.quote), hydrateProofs(entry.meltInputs));
        await commit(next => { const record = next.ops.find(item => item.id === entry.id); record.preview = packPreview(preview); record.phase = 'melt'; });
        entry = operation(entry.id); recovering = false;
      }
      const preview = unpackPreview(entry.preview);
      if (recovering) {
        const quote = await wallet.checkMeltQuoteBolt11(preview.quote.quote);
        if (quote.quote !== preview.quote.quote || quote.unit !== 'sat' || String(quote.amount) !== entry.amount) fail(OTHER_PAYMENT);
        if (quote.state === 'PAID') {
          await wallet.ensureOperableKeysets((quote.change || []).map(signature => signature.id));
          return finishMelt(entry, { quote, change: wallet.createMeltChangeProofs(preview.outputData, quote.change || []) });
        }
        if (quote.state !== 'UNPAID') return { id: entry.id, state: 'pending', fee: entry.fee };
        const states = await wallet.checkProofsStates(preview.inputs);
        if (states.length !== preview.inputs.length || states.some(state => state.state !== 'UNSPENT')) fail(now() - entry.createdAt < ON_ITS_WAY ? WORKING : HELD);
      }
      return finishMelt(entry, await wallet.completeMelt(preview));
    } catch (cause) {
      // Somebody else was first, maybe only just now: ask once more what became of it, without another try.
      if (allowSwap && (!recovering && receiving(entry) || payout(entry) || paying(entry) || takingBack(entry)) && isMoneyGone(cause) && data.ops.some(item => item.id === entry.id && item.state === 'pending')) return attemptInner(entry, true, false);
      // An answer that got lost is asked for once more: the same coins go in and the same ones come out, so nothing is paid twice.
      if (allowSwap && !recovering && unreachable(cause) && (receiving(entry) || entry.type === 'send' && !entry.escrow || takingBack(entry)) && operation(entry.id).state === 'pending') {
        await new Promise(resolve => setTimeout(resolve, ASK_AGAIN)); return attemptInner(entry, true);
      }
      if (data.ops.some(item => item.id === entry.id)) await commit(next => { const record = next.ops.find(item => item.id === entry.id); record.error = cause instanceof WalletError || cause instanceof EscrowError ? cause.message : isMintBusy(cause) ? HELD : 'The connection was lost before this finished. Check it again when you’re online.'; });
      throw cause;
    }
  };
  /** A payment whose coins somebody has used never happens. What is left of its money can be spent again. */
  const letGo = async (entry:WalletOperation) => {
    if (paying(entry)) return reviewMints([mintData(entry.mint)], entry);
    const wallet = await sdk(entry.mint), held = mintData(entry.mint).proofs.filter(item => item.operationId === entry.id), states = await wallet.checkProofsStates(hydrateProofs(held.map(item => item.proof)));
    await commit(next => {
      next.ops = next.ops.filter(item => item.id !== entry.id); delete next.ops.find(item => item.id === entry.parentTokenId).reclaimId;
      states.forEach((state, index) => { const proof = next.mints.find(item => item.url === entry.mint).proofs.find(item => item.proof.secret === held[index].proof.secret); proof.state = state.state === 'SPENT' ? 'spent' : 'sent'; proof.operationId = entry.parentTokenId; });
    });
  };
  /** Coins another copy of this wallet has used are gone from here too, and the list of activity says so. */
  const review = async () => {
    assertReady(); await reviewMints(data.mints);
    await commit(next => { next.reviewRequired = false; });
  };
  /** Before a payment: whoever saved a backup may have used this money somewhere else since. */
  const lookFirst = async (url:string) => { if (data.backedUp && !data.reviewRequired && mintData(url)) await reviewMints([mintData(url)]).catch(() => {}); };
  const reviewMints = async (mints:MintRecord[], dropped?:WalletOperation) => {
    for (const mint of mints) {
      const wallet = await sdk(mint.url), ready = mint.proofs.filter(item => item.state === 'ready' || dropped && item.state === 'reserved' && item.operationId === dropped.id);
      if (!ready.length) continue;
      const states = await wallet.checkProofsStates(hydrateProofs(ready.map(item => item.proof)));
      if (states.length !== ready.length) fail('The mint did not return every proof state.');
      if (!dropped && states.every(state => state.state === 'UNSPENT')) continue;
      await commit(next => {
        const stored = next.mints.find(item => item.url === mint.url), gone = [];
        if (dropped) next.ops = next.ops.filter(item => item.id !== dropped.id);
        states.forEach((state, index) => { const proof = stored.proofs.find(item => item.proof.secret === ready[index].proof.secret); if (state.state === 'SPENT') { proof.state = 'spent'; gone.push(proof.proof); } else if (state.state !== 'UNSPENT') fail('Some funds are still pending at the mint. Try refreshing later.'); else if (proof.state === 'reserved') { proof.state = 'ready'; delete proof.operationId; } });
        // The outputs of a dropped payment stay on record, in case its mint was wrong.
        if (gone.length && next.ops.length < 1024) next.ops.push({ ...entry('send', mint.url, sum(gone)), state: 'complete', moved: true, ...(dropped ? { swap: dropped.swap } : {}) });
      });
    }
  };
  const entry = (type:OperationType, mint:string, amount:unknown, fee:unknown = '0'):WalletOperation => ({ id: id(), type, mint, amount: String(amount), fee: String(fee), state: 'pending', createdAt: now() });
  const tokenInfo = token => {
    if (typeof token !== 'string' || token.length > MAX_TOKEN || !token.startsWith('cashu')) fail('Enter a payment code under 256 KiB.');
    let metadata; try { metadata = getTokenMetadata(token); } catch { fail('This payment code is not valid.'); }
    if (metadata.unit !== 'sat') fail('Only Cashu tokens in sats are supported.');
    integer(metadata.amount); return { mint: normalize(metadata.mint), amount: metadata.amount.toString() };
  };
  const shortfall = (wallet, amount:number, proofs) => shortfallMessage(missingSats(amount, Number(sum(proofs)), proofs.length, Number(wallet.getKeyset?.().fee ?? 0)));
  /**
   * The coins behind each fee a person was shown, kept in memory only. Coins are picked at random and others
   * can cost more, so a payment uses the ones it was quoted with while the wallet still has them all.
   */
  const quotes = new Map<string, Set<string>>();
  const quotedCoins = (payment: string, url: string) => {
    const all = spendable(url), quoted = quotes.get(payment), same = quoted ? all.filter(proof => quoted.has(proof.secret)) : [];
    return quoted && same.length === quoted.size ? same : all;
  };
  const rememberQuote = (payment: string, coins: {secret: string}[]) => {
    quotes.delete(payment); quotes.set(payment, new Set(coins.map(coin => coin.secret)));
    if (quotes.size > 64) quotes.delete(quotes.keys().next().value!);
  };
  const sendEstimate = (wallet, amount, proofs, includeFees = false) => {
    const receiverFee = includeFees ? BigInt(wallet.getFeesToInclude(amount).toString()) : 0n;
    const selected = wallet.selectProofsToSend(proofs, amount + receiverFee, true).send;
    const fee = BigInt(wallet.getFeesForProofs(selected).toString());
    if (!selected.length || sum(selected) < amount + receiverFee + fee) fail(shortfall(wallet, Number(amount), proofs));
    return { fee, receiverFee, coins: selected };
  };
  /** Whether somebody has collected money this wallet sent. Remembered, so nobody tries to take it back again. */
  const foundSpent=async(parent:WalletOperation,wallet,proofs:Parameters<Awaited<ReturnType<typeof createSdk>>['checkProofsStates']>[0])=>{
    const states=await wallet.checkProofsStates(proofs);
    if(states.length===proofs.length&&states.every(item=>item.state==='UNSPENT'))return false;
    if(states.length!==proofs.length||states.some(item=>item.state!=='SPENT'))fail(HELD);
    await commit(next=>{for(const item of next.mints.find(item=>item.url===parent.mint).proofs)if(item.operationId===parent.id&&item.state==='sent')item.state='spent';});
    return true;
  };
  const reclaimInputs=async operationId=>{
    assertReady();if(data.reviewRequired)fail('Refresh the restored wallet before reclaiming. Stop using its original copy.');
    const parent=operation(operationId);if(collected(parent))fail(SPENT);if(!reclaimable(parent))fail('Only an ordinary sent Cashu token can be reclaimed.');
    const wallet=await sdk(parent.mint),info=tokenInfo(parent.token),decoded=wallet.decodeToken(parent.token);
    if(info.mint!==parent.mint||info.amount!==parent.amount||!decoded.proofs.length||decoded.proofs.length>2048||!decoded.proofs.every(ordinaryProof)||new Set(decoded.proofs.map(proof=>proof.secret)).size!==decoded.proofs.length)fail('This token cannot be reclaimed.');
    const saved=mintData(parent.mint).proofs;
    if(!decoded.proofs.every(proof=>saved.some(item=>item.proof.secret===proof.secret&&item.state==='sent'&&item.operationId===parent.id)))fail('This token has already been used.');
    if(await foundSpent(parent,wallet,decoded.proofs))fail(SPENT);
    const fee=BigInt(wallet.getFeesForProofs(decoded.proofs).toString());if(fee>=BigInt(parent.amount))fail('The payment fee is as large as this payment, so there is nothing to take back.');
    return {parent,wallet,decoded,fee};
  };
  const reclaim=async(parent:WalletOperation,limit?:bigint)=>{
    if(parent.reclaimId)return attempt(parent,true);
    const {wallet,decoded}=await reclaimInputs(parent.id);
    const preview=await wallet.prepareSwapToReceive(decoded);
    if(limit!==undefined&&BigInt(preview.fees.toString())>limit)fail('The reclaim fee changed. Review the token again.');
    const record={...entry('receive',parent.mint,preview.amount,preview.fees),parentTokenId:parent.id,swap:serializeSwapPreview(preview)};
    await persistOperation(record);return attempt(record);
  };
  const claimInvoice = async invoiceId => {
    const invoice = data.invoices.find(invoice => invoice.id === invoiceId); if (!invoice) fail('Invoice not found.');
    const existing = data.ops.find(item => item.invoiceId === invoiceId); if (existing) return attempt(existing, true);
    const wallet = await sdk(invoice.mint), quote = await wallet.checkMintQuoteBolt11(invoice.quote.quote);
    if (quote.unit !== 'sat' || String(quote.amount) !== invoice.amount || quote.quote !== invoice.quote.quote || quote.pubkey) fail('The mint returned a different or unsupported invoice.');
    await commit(next => { next.invoices.find(item => item.id === invoiceId).state = quote.state; });
    if (quote.state !== 'PAID') return { id: invoiceId, state: quote.state };
    const preview = await wallet.prepareMint('bolt11', invoice.amount, quote), record = { ...entry('mint', invoice.mint, invoice.amount), invoiceId, preview: packPreview(preview) };
    await persistOperation(record); return attempt(record);
  };
  async function escrow(request:EscrowAction) {
    assertReady();
    const {op,trade_id:trade,terms,token,swap,direction,recipient_key:recipient}=request;
    requireEscrow(validTradeId(trade), 'Invalid escrow trade.');
    const {key,pubkey}=escrowSigner(data.escrowRoot ?? escrowRoot(data.seed),trade);
    try {
      if(op==='key')return {key:pubkey};
      requireEscrow(terms && normalize(terms.mint)===terms.mint, 'Invalid escrow mint.');
      const keys=policy(terms, trade), fingerprint=binding(terms);
      requireEscrow(keys.includes(pubkey), 'This wallet has no spending key in the agreement.');
      requireEscrow(!data.reviewRequired || op==='check' || op==='recover_funding', 'Refresh the restored wallet before moving funds.');
      const known=data.ops.filter(item=>item.escrow?.trade===trade);
      const vote=data.escrowVotes?.[trade];
      requireEscrow(known.every(item=>item.escrow.terms===fingerprint) && (!vote || vote.terms===fingerprint), 'This trade already has different wallet terms.');
      if(op==='recover_funding'){
        const saved=known.find(row=>row.type==='send');
        // Its money went out from another copy of this wallet, so this payment never happened and can start again.
        const token=saved ? (await attempt(saved,true,false).catch(cause=>{if(isMoved(cause))return {token:null};throw cause;})).token ?? null : null;
        if(!saved || token || !request.over || !data.ops.some(row=>row.id===saved.id))return {token};
        // The mint never got it. Once it can't be on its way any more either, the money can be used again.
        if(now()<(saved.sentAt ?? saved.createdAt)+ON_ITS_WAY)return {token:null,waiting:true};
        await commit(next=>{
          next.ops=next.ops.filter(row=>row.id!==saved.id);
          for(const item of next.mints.find(mint=>mint.url===saved.mint).proofs)if(item.operationId===saved.id && item.state==='reserved'){item.state='ready';delete item.operationId;}
        });
        return {token:null};
      }
      // Accepting the trade was accepting its mint, so a new wallet takes it on. Unsupported mints still fail here.
      const wallet=await sdk(await add(terms.mint));
      if(op==='preview_fund' || op==='fund'){
        requireEscrow(pubkey!==terms.provider.key, 'Only a trader can fund this escrow.');
        const previous=known.find(row=>row.type==='send');
        if(previous){
          if(op==='preview_fund')return {amount:terms.sats,fee:Number(previous.fee),max_total:terms.sats+Number(previous.fee),started:true};
          if(previous.state!=='complete')requireEscrow(Number.isSafeInteger(request.max_fee) && Number(previous.fee)<=request.max_fee, 'Review the funding fee before trying again.');
          return {token:(await attempt(previous,true)).token};
        }
        if(op==='preview_fund')await lookFirst(terms.mint);
        const held=op==='fund' ? quotedCoins(trade,terms.mint) : spendable(terms.mint);
        requireEscrow(sum(held)>=BigInt(terms.sats), shortfall(wallet,terms.sats,held));
        await requireEscrowMint(wallet);
        const preview=await wallet.prepareSwapToSend(terms.sats,held,{includeFees:true},
          {send:{type:'p2pk',options:{pubkey:keys,requiredSignatures:2,sigFlag:'SIG_ALL',...(terms.refund_at===undefined?{}:{locktime:terms.refund_at,refundKeys:[terms.refund_key]})}}}).catch(cause=>{throw /not enough/i.test(cause?.message)?new EscrowError(shortfall(wallet,terms.sats,held)):cause;});
        // Charge the exact debit including mint input fees and any sats added for the recipient's redemption.
        const debit=preview.inputs.reduce((sum,p)=>sum+p.amount.toNumber(),0) - preview.keepOutputs.reduce((sum,o)=>sum+o.blindedMessage.amount.toNumber(),0);
        const fee=debit-terms.sats;
        requireEscrow(Number.isSafeInteger(debit) && fee>=0, 'Invalid escrow funding quote.');
        if(op==='preview_fund'){rememberQuote(trade,preview.inputs);return {amount:terms.sats,fee,max_total:debit};}
        requireEscrow(Number.isSafeInteger(request.max_fee) && fee<=request.max_fee, 'The fee changed. Review the funding amount again.');
        const record={...entry('send',terms.mint,terms.sats,fee),id:'escrow-fund-'+trade,escrow:{trade,terms:fingerprint},swap:serializeSwapPreview(preview)};
        await persistOperation(record);
        return {token:(await attempt(record)).token};
      }
      requireEscrow(typeof token==='string' && token.length>0 && token.length<=32768,'The locked payment is missing or too large.');
      const funded=known.find(row=>row.type==='send');
      requireEscrow(!funded || funded.token===token, 'This payment differs from the one this wallet funded.');
      const prior=known.find(row=>row.type==='receive'), tokenId=tokenBinding(token);
      if(op!=='check'){
        requireEscrow(direction==='release'||direction==='refund', 'Choose release or refund.');
        // Asking for your own payout never stops you from giving the money back.
        const givingUp=op==='cosign' && prior?.phase==='escrow-proposed' && prior.escrow.direction!==direction;
        requireEscrow(!prior || (prior.escrow.direction===direction || givingUp) && prior.escrow.token===tokenId, 'This wallet already prepared a different payout.');
        requireEscrow(op==='complete' || !vote || vote.direction===direction && vote.token===tokenId, 'This wallet already signed a different payout.');
      }
      if(op==='complete' && prior?.state==='complete'){
        requireEscrow(swap && prior.escrow.signed && transcript(swap)===transcript(prior.escrow.signed), 'The settlement does not match your receipt.');
        return {received:Number(prior.amount)};
      }
      if(op==='prepare' && prior)return {swap:structuredClone(prior.escrow.signed)};
      if(op==='cosign' && vote){
        requireEscrow(swap && vote.signed && transcript(vote.signed)===transcript(swap) && keys.includes(recipient) && recipient!==pubkey &&
          signatures(swap,[recipient]).length===1, 'This wallet already authorized a different settlement.');
        return {swap:structuredClone(vote.signed)};
      }
      await requireEscrowMint(wallet);
      const {amount,fee,proofs}=await checkFunding(wallet,terms,trade,token,op!=='complete');
      if(op==='check')return {amount,fee};
      if(op==='prepare'){
        requireEscrow(pubkey!==terms.provider.key && !vote, 'Only the receiving trader can prepare this payout.');
        const preview=await wallet.prepareSwapToReceive(proofs,{requireDleq:true});
        const wire=template(preview);
        validateSwap(wallet,wire,proofs,amount);
        const signed=sign(wire,key);
        const record={...entry('receive',terms.mint,amount,fee),id:'escrow-claim-'+trade,phase:'escrow-proposed',
          escrow:{trade,terms:fingerprint,token:tokenId,direction,signed},swap:serializeSwapPreview(preview)};
        await persistOperation(record);
        return {swap:signed};
      }
      validateSwap(wallet,swap,proofs,amount);
      if(op==='cosign'){
        requireEscrow(prior?.escrow.direction!==direction && keys.slice(0,2).includes(recipient) && pubkey!==recipient &&
          signatures(swap,keys).length===1 && signatures(swap,[recipient]).length===1, 'The receiving trader must sign these outputs first.');
        const signed=sign(swap,key);
        await commit(next=>{
          next.escrowVotes ??= {};
          requireEscrow(Object.keys(next.escrowVotes).length<1024,'Wallet signing history is full.');
          next.escrowVotes[trade]={trade,terms:fingerprint,token:tokenId,direction,signed};
          const own=prior && next.ops.find(row=>row.id===prior.id);if(own)own.state='cancelled';
        });
        return {swap:signed};
      }
      requireEscrow(op==='complete' && prior && (signatures(swap,keys).length>=2 || direction==='refund' && refundOpen(terms,pubkey) && signatures(swap,[pubkey]).length===1),
        'Two signatures and your original payout are required.');
      const preview=applySignatures(deserializeSwapPreview(prior.swap),swap);
      // Checked before: the mint gave this money to the other person.
      if(prior.state==='cancelled' && prior.phase==='escrow-signed')fail(PAYOUT_GONE);
      if(prior.phase==='escrow-proposed'){
        await commit(next=>{const record=next.ops.find(row=>row.id===prior.id); record.swap=serializeSwapPreview(preview);record.phase='escrow-signed';record.state='pending';record.escrow.signed=structuredClone(swap);});
      }
      await attempt(operation(prior.id),true);
      return {received:amount};
    } finally { key.fill(0); }
  }
  const clear = () => { for (const seed of seeds) seed.fill(0); seeds.clear(); wallets.clear(); data = undefined; vault.lock(); status = 'locked'; emit(); };
  return {
    escrow: (request:EscrowAction) => serial(()=>escrow(request)),
    state: publicState,
    restore: () => serial(async () => { const stored = await vault.status(); password = stored.password; if (!stored.exists) { status = 'disabled'; return publicState(); } status = 'locked'; if (!password) { await vault.unlock(); data = validate(await vault.get('wallet')); status = 'ready'; } return publicState(); }),
    enable: ({ mintUrl = DEFAULT_MINT, password: passphrase }:{mintUrl?:string;password?:string} = {}) => serial(async () => {
      if ((await vault.status()).exists) fail('A wallet already exists on this browser. Unlock it instead.');
      const url = normalize(mintUrl); requireSupported(url); const own = await newKey?.(), seed = own ? fromHex(own.seed) : crypto.getRandomValues(new Uint8Array(64));
      const initial:WalletData = { schema: 1, seed: hex(seed), ...(own ? {escrowRoot:own.escrowRoot} : {}), selectedMint: url, mints: [{ url, proofs: [], counters: {} }], ops: [], invoices: [], quotes: [] }; seed.fill(0);
      await vault.create({ wallet: initial }, { password: passphrase }); data = initial; status = 'ready'; password = !!passphrase; emit(); await sdk(url); return publicState();
    }),
    unlock: passphrase => serial(async () => { if (!await vault.unlock(passphrase)) fail('Enable a wallet first.'); data = validate(await vault.get('wallet')); status = 'ready'; password = (await vault.status()).password; return publicState(); }),
    lock: () => serial(async () => { await vault.flush(); clear(); }),
    /** Shows what another tab changed, without starting a wallet action. */
    reload: () => { const result = queue.then(async () => { if (destroyed || status !== 'ready') return; await catchUp(); emit(); }); queue = result.catch(() => {}); return result; },
    destroy: async () => { await queue; clear(); destroyed = true; },
    /** Whether this wallet was made from that key, so that whoever has the key has the money. */
    isFrom: (seed:string) => status === 'ready' && data?.seed === seed,
    addMint: url => serial(async () => { assertReady(); return add(url); }),
    selectMint: url => serial(async () => { assertReady(); url = normalize(url); mintData(url); await commit(next => { next.selectedMint = url; }); return publicState(); }),
    previewReceive: token => serial(async () => {
      assertReady(); const info = tokenInfo(token);
      if (!data.mints.some(mint => mint.url === info.mint)) return { ...info, supported: isSupported(info.mint), unknownMint: true, fee: null, received: null };
      const wallet = await sdk(info.mint), decoded = wallet.decodeToken(token), fee = BigInt(wallet.getFeesForProofs(decoded.proofs).toString());
      if (decoded.proofs.length > 2048 || fee >= BigInt(info.amount)) fail('This token does not cover its mint fee.');
      return { ...info, unknownMint: false, fee: fee.toString(), received: (BigInt(info.amount) - fee).toString() };
    }),
    receive: (token, { operationId }: {operationId?:string} = {}) => serial(async () => {
      assertReady(); const info = tokenInfo(token), wallet = await sdk(info.mint), decoded = wallet.decodeToken(token);
      if (operationId) { const previous = data.ops.find(item => item.id === operationId); if (previous) { if (previous.type !== 'receive' || previous.mint !== info.mint || JSON.stringify(previous.swap?.inputs.map(p => [p.secret,String(p.amount),p.id,p.C,JSON.stringify(p.witness)]).sort()) !== JSON.stringify(decoded.proofs.map(p => [p.secret,String(p.amount),p.id,p.C,JSON.stringify(p.witness)]).sort())) fail('Operation identifier belongs to a different payment.'); if (previous.state === 'cancelled') fail(MONEY_GONE); const already = previous.state === 'complete'; return {...await attempt(previous, true), ...(already ? {already} : {})}; } }
      if (decoded.proofs.length > 2048) fail('This token has too many proofs.');
      if (new Set(decoded.proofs.map(proof => proof.secret)).size !== decoded.proofs.length) fail('This token contains repeated proofs.');
      // The same code can come from a chat and from its order. Its money comes in once, and it is here either way. It never counts for two orders.
      const before = data.ops.find(item => item.type === 'receive' && !item.escrow && decoded.proofs.every(proof => item.swap?.inputs.some(input => input.secret === proof.secret)));
      const otherOrder = pays(before?.id) && pays(operationId);
      if (before && !otherOrder) { if (before.state === 'cancelled') fail(MONEY_GONE); const already = before.state === 'complete'; return {...await attempt(before, true), ...(already ? {already} : {})}; }
      for (const proof of decoded.proofs) {
        if (mintData(info.mint).proofs.some(item => item.proof.secret === proof.secret)) fail('This token is already in your wallet or has been used.');
        if (data.ops.some(item => item.swap?.inputs.some(input => input.secret === proof.secret))) fail('This money was already received, or is on its way to you.');
      }
      const preview = await wallet.prepareSwapToReceive(decoded), record = { ...entry('receive', info.mint, preview.amount, preview.fees), ...(operationId ? {id:operationId} : {}), swap: serializeSwapPreview(preview) };
      await persistOperation(record); return attempt(record);
    }),
    /** What sending money back comes to: all of it, or what this wallet can send after fees, but never less than `least`. */
    previewRefund: (amount:number, least:number) => serial(async () => {
      const url = selected(), wallet = await sdk(url); await lookFirst(url); const coins = spendable(url), whole = integer(amount);
      const affordable = Math.min(amount, Number(sum(coins)));
      for (let value = affordable; value >= least && value > affordable - 200; value--) {
        let quote;
        try { quote = sendEstimate(wallet, BigInt(value), coins); } catch { continue; }
        rememberQuote(url + ' ' + value, quote.coins);
        return { amount: String(value), fee: quote.fee.toString(), maxTotal: (BigInt(value) + quote.fee).toString() };
      }
      return fail(shortfall(wallet, Number(whole), coins));
    }),
    previewSend: amount => serial(async () => { const url = selected(), value = integer(amount), wallet = await sdk(url); await lookFirst(url); const { fee, coins } = sendEstimate(wallet, value, spendable(url)); rememberQuote(url + ' ' + value, coins); return { amount: value.toString(), fee: fee.toString(), maxTotal: (value + fee).toString() }; }),
    send: ({ amount, maxFee, operationId, idempotencyKey }: {amount:unknown;maxFee:unknown;operationId?:string;idempotencyKey?:string}) => serial(async () => {
      operationId = idempotencyKey || operationId;
      const url = selected(), value = integer(amount), limit = integer(maxFee, false), wallet = await sdk(url);
      if (operationId) { const previous = data.ops.find(item => item.id === operationId); if (previous) { if (previous.type !== 'send' || previous.mint !== url || previous.amount !== value.toString()) fail('Operation identifier belongs to a different transfer.');if(previous.reclaimId||previous.state==='cancelled')fail('This token was reclaimed or is being reclaimed. Create a new transfer instead.'); return attempt(previous, true); } }
      const start = async () => {
        const preview = await wallet.prepareSwapToSend(value, quotedCoins(url + ' ' + value, url));
        if (BigInt(preview.fees.toString()) > limit) fail('The mint fee changed. Review the transfer again.');
        const record = { ...entry('send', url, value, preview.fees), ...(operationId ? {id:operationId} : {}), swap: serializeSwapPreview(preview) };
        await persistOperation(record); return attempt(record);
      };
      // Coins that were used on another device are sorted out by now. Others may still cover it, or this says how much is missing.
      return start().catch(cause => { if (!isMoved(cause)) throw cause; sendEstimate(wallet, value, spendable(url)); return start(); });
    }),
    getToken: operationId => serial(async () => { assertReady(); const record = operation(operationId); if(record.escrow) fail('Open the trade to manage this escrow payment.'); if (record.type !== 'send' || record.state !== 'complete' || record.reclaimId || !record.token) fail('This token is not ready.'); return record.token; }),
    /** Asks the mints what became of the newest payments: cut-off ones, collected ones, and order money on its way here. Starts nothing. */
    checkSent:(limit=8)=>serial(async()=>{
      assertReady();
      for(const {id} of data.ops.filter(item=>payout(item)&&item.phase==='escrow-signed'&&item.state==='pending').slice(-limit))await attempt(operation(id),true).catch(()=>{});
      // Money that somebody started to take in still comes, and so does what they took back.
      for(const {id} of data.ops.filter(item=>item.type==='receive'&&!item.escrow&&!item.parentPaymentId&&item.state==='pending').slice(-limit))await attempt(operation(id),true).catch(()=>{});
      for(const {id} of data.ops.filter(item=>item.type==='send'&&item.state==='pending').slice(-limit))await attempt(operation(id),true,false).catch(()=>{});
      for(const parent of data.ops.filter(reclaimable).slice(-limit))await sdk(parent.mint).then(wallet=>foundSpent(parent,wallet,wallet.decodeToken(parent.token).proofs)).catch(()=>{});
      // Whoever saved a backup may have opened this wallet somewhere else since.
      if(data.backedUp)await review();
      return publicState();
    }),
    /** What came in here for a used code: its amount, `false` when this wallet never took it, nothing while that is still open.
     * An answer that got lost is found now. */
    received:(token:string):Promise<string|false|undefined>=>serial(async()=>{
      assertReady();const secrets=new Set(getTokenMetadata(token).incompleteProofs.map(proof=>proof.secret));
      // With only some of these coins, the money in this code never came.
      const covers=item=>{const inputs=new Set(item.swap?.inputs.map(input=>input.secret));return [...secrets].every(secret=>inputs.has(secret));};
      const mine=()=>data.ops.find(item=>item.type==='receive'&&!item.escrow&&item.state!=='cancelled'&&covers(item));
      const started=mine();if(started?.state==='pending')await attempt(started,true,false).catch(()=>{});
      const now=mine();return now?now.state==='complete'?now.swap.inputs.length===secrets.size?now.amount:'':undefined:false;
    }),
    /** Makes room for another try at a payment that its mint holds on to. Its code never left this wallet, so whatever becomes of it stays here. */
    setAside:(operationId:string):Promise<boolean>=>serial(async()=>{
      assertReady();const held=operation(operationId),aside=id();
      if(held.type!=='send'||held.escrow||held.reclaimId||held.token||held.state!=='pending'||now()-held.createdAt<ON_ITS_WAY)return false;
      await commit(next=>{
        const record=next.ops.find(item=>item.id===operationId);record.id=aside;record.aside=true;
        for(const mint of next.mints)for(const proof of mint.proofs)if(proof.operationId===operationId)proof.operationId=aside;
      });
      return true;
    }),
    previewReclaimToken: operationId=>serial(async()=>{const {parent,fee}=await reclaimInputs(operationId);return {mint:parent.mint,amount:parent.amount,fee:fee.toString(),received:(BigInt(parent.amount)-fee).toString()};}),
    reclaimToken:(operationId,{maxFee='0'}:{maxFee?:unknown}={})=>serial(async()=>{
      assertReady();const parent=operation(operationId);
      if(parent.type!=='send')fail('Only a sent Cashu token can be reclaimed.');
      return reclaim(parent,integer(maxFee,false));
    }),
    /** Brings back a payment this wallet sent, from its code, and tells how much came. False when it came from another wallet. */
    takeBack:(token:string):Promise<false|{amount:string}>=>serial(async()=>{
      assertReady();const parent=data.ops.find(item=>item.type==='send'&&!item.escrow&&item.token===token);
      return parent?reclaim(parent):false;
    }),
    createInvoice: (amount, { invoiceId }: {invoiceId?:string} = {}) => serial(async () => {
      if (invoiceId) { const previous = data.invoices.find(item => item.id === invoiceId); if (previous) { if (previous.mint !== selected() || previous.amount !== integer(amount).toString()) fail('Invoice identifier belongs to a different request.'); return {id:previous.id, request:previous.quote.request, amount:previous.amount, state:previous.state, expiresAt:previous.quote.expiry}; } }
      const url = selected(), value = integer(amount), wallet = await sdk(url), quote = await wallet.createMintQuoteBolt11(value);
      if (quote.unit !== 'sat' || String(quote.amount) !== value.toString() || quote.pubkey || !quote.request || !quote.quote) fail('The mint returned a different or unsupported invoice.');
      const record = { id: invoiceId || id(), mint: url, amount: value.toString(), state: quote.state, quote: json(quote), createdAt: now() };
      await commit(next => { if (next.invoices.length >= 512) fail('Invoice history is full.'); next.invoices.push(record); });
      return { id: record.id, request: quote.request, amount: record.amount, state: record.state, expiresAt: quote.expiry };
    }),
    checkInvoice: invoiceId => serial(async () => { assertReady(); return claimInvoice(invoiceId); }),
    previewLightning: invoice => serial(async () => {
      const url = selected(); if (typeof invoice !== 'string' || invoice.length > 16_384 || !/^lnbc[0-9a-z]+$/i.test(invoice)) fail('Enter a mainnet Lightning invoice.');
      const wallet = await sdk(url); await lookFirst(url); const quote = await wallet.createMeltQuoteBolt11(invoice);
      if (quote.unit !== 'sat' || quote.request !== invoice || quote.state !== 'UNPAID' || quote.expiry <= now()) fail('This Lightning invoice is not payable.');
      const value = integer(quote.amount), reserve = integer(quote.fee_reserve, false), { fee, receiverFee, coins } = sendEstimate(wallet, value + reserve, spendable(url), true), totalFee = fee + receiverFee + reserve;
      const record = { id: id(), mint: url, quote: json(quote), fee: totalFee.toString() };
      rememberQuote(record.id, coins);
      await commit(next => { next.quotes = next.quotes.filter(item => item.quote.expiry > now()).slice(-127); next.quotes.push(record); });
      return { quoteId: record.id, amount: value.toString(), fee: totalFee.toString(), maxTotal: (value + totalFee).toString(), expiresAt: quote.expiry };
    }),
    payLightning: ({ quoteId, maxFee }) => serial(async () => {
      assertReady(); const quoted = data.quotes.find(item => item.id === quoteId); if (!quoted || quoted.quote.expiry <= now()) fail('This payment quote expired. Preview the invoice again.');
      if (data.ops.some(item => item.type === 'lightning' && (item.quote.quote === quoted.quote.quote || item.quote.request === quoted.quote.request))) fail('This invoice already has a payment. Check its status first.');
      const wallet = await sdk(quoted.mint), quote = quoteFromJson(quoted.quote), limit = integer(maxFee, false), preview = await wallet.prepareSwapToSend(quote.amount.add(quote.fee_reserve), quotedCoins(quoteId, quoted.mint), { includeFees: true });
      const maximumFee = preview.sendOutputs.reduce((total, output) => total + BigInt(output.blindedMessage.amount.toString()), 0n) + BigInt(preview.fees.toString()) - BigInt(quote.amount.toString());
      if (maximumFee > limit) fail('The payment fee changed. Review the invoice again.');
      const record = { ...entry('lightning', quoted.mint, quote.amount, maximumFee), maxFee: limit.toString(), quote: quoted.quote, phase: 'split', swap: serializeSwapPreview(preview) };
      await persistOperation(record); return attempt(record);
    }),
    recover: operationId => serial(async () => {
      assertReady();
      const record=operation(operationId);
      const result=await attempt(record, true, !(record.escrow && record.type==='send'));
      if (!record.escrow) return result;
      return {id:record.id, state:operation(record.id).state, amount:record.amount, fee:record.fee};
    }),
    cancelPayment: operationId => serial(async () => {
      assertReady(); const parent = operation(operationId);
      if (parent.reclaimId) return attempt(parent, true);
      if (parent.type !== 'lightning' || parent.state !== 'pending' || !['melt-ready', 'melt'].includes(parent.phase)) fail('Check this payment before reclaiming its funds.');
      const wallet = await sdk(parent.mint), quote = await wallet.checkMeltQuoteBolt11(parent.quote.quote);
      if (quote.quote !== parent.quote.quote || quote.unit !== 'sat' || String(quote.amount) !== parent.amount || quote.state !== 'UNPAID') fail('The mint is still processing this payment. Check its status first.');
      const inputs = hydrateProofs(parent.preview?.inputs || parent.meltInputs), states = await wallet.checkProofsStates(inputs);
      if (states.length !== inputs.length || states.some(item => item.state !== 'UNSPENT')) fail('The payment inputs are still pending or spent. Check its status first.');
      const preview = await wallet.prepareSwapToReceive({ mint: parent.mint, unit: 'sat', proofs: inputs });
      const record = {...entry('receive', parent.mint, preview.amount, preview.fees),parentPaymentId:parent.id,swap:serializeSwapPreview(preview)};
      await persistOperation(record); return attempt(record);
    }),
    refresh: () => serial(async () => { await review(); return publicState(); }),
    exportEncryptedBackup: passphrase => serial(async () => { assertReady(); await vault.flush(); let backup; try { backup = await encryptBackup(data, passphrase, backupIterations ? { iterations: backupIterations } : undefined); } catch (cause) { fail(cause.message); } await commit(next => { next.backedUp = true; }).catch(() => {}); return backup; }),
    importEncryptedBackup: (text, passphrase, { password: localPassword }:{password?:string} = {}) => serial(async () => {
      if ((await vault.status()).exists) fail('Restore a backup only in a browser with no existing wallet. Existing funds will never be overwritten.');
      let imported; try { imported = validate(await decryptBackup(text, passphrase, backupIterations ? { iterations: backupIterations } : undefined)); } catch (cause) { fail(cause.message); } imported.reviewRequired = true; imported.backedUp = true;
      if (!imported.mints.length) imported.mints.push({ url: imported.selectedMint = developerMint || DEFAULT_MINT, proofs: [], counters: {} });
      // A stale snapshot must never reuse output counters advanced by the original wallet.
      // Existing proofs and pending outputs are complete recovery records, independent of this new seed.
      imported.escrowRoot ??= escrowRoot(imported.seed);
      const newSeed = crypto.getRandomValues(new Uint8Array(64)); imported.seed = hex(newSeed); newSeed.fill(0);
      for (const mint of imported.mints) mint.counters = {};
      await vault.create({ wallet: imported }, { password: localPassword }); data = imported; status = 'ready'; password = !!localPassword; return publicState();
    }),
  };
}
