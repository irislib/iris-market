import {getEventHash} from 'nostr-tools';
import {sha256} from '@noble/hashes/sha2.js';
import {bytesToHex} from '@noble/hashes/utils.js';
import type {Rumor} from 'nostr-double-ratchet';
import '../../../shared/escrow/trade.js';
import type {Vault} from './vault.ts';
import type {Copies} from './device-sync.ts';

export const TRADE_TAG = 'iris-market/escrow-trade';
const legacyStore = 'market/private-trade-tools/v1';
const maxStep = 64 * 1024, maxPendingStep = 4 * 1024;
const maxRows = 2048, maxPendingRows = 128, maxJobs = 256;
const actions = new Set(['invite', 'join', 'approve', 'funded', 'payout', 'cosign', 'settled', 'dispute', 'rated', 'decline', 'comment', 'return']);
const dealStrings = ['order_id', 'listing_id', 'revision', 'title', 'maker', 'taker', 'buyer', 'seller', 'funder', 'beneficiary', 'provider', 'mint'];
const now = () => Math.floor(Date.now() / 1000);
const utf8 = new TextEncoder();
const isId = (value:unknown):value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const object = (value:unknown):value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
type Step = {v:1; trade_id:string; action:string; [name:string]:unknown};
/** `elsewhere`: this person did it on another of their devices, whose copy arrived here. */
type Row = {id:string; peer:string; mine:boolean; elsewhere?:true; created_at:number; step:Step; operation_id:string};
type Job = {peer:string; rumor:Rumor; expires?:number};
type Data = {v:1; rows:Row[]; jobs:Job[]};
type Deal = {buyer:string; seller:string; provider:string; taker:string; funder:string; beneficiary:string; refund_at?:number};
const protocol = (globalThis as unknown as {IrisEscrow:{
  hash(value:unknown):Promise<string>;canonical(value:unknown):string;validateDeal(value:unknown):Deal;
}}).IrisEscrow;
const initial = ():Data => ({v:1, rows:[], jobs:[]});

function shallowJson(value:unknown, depth = 0):boolean {
  if (!value || typeof value !== 'object') return true;
  return depth < 24 && Object.values(value).every(child => shallowJson(child, depth + 1));
}

function parseStep(payload:unknown):Step | undefined {
  if (typeof payload !== 'string' || payload.length > maxStep || utf8.encode(payload).length > maxStep) return;
  try {
    const step = JSON.parse(payload);
    if(object(step) && step.action==='comment' && (!isId(step.message_id) || !isId(step.deal_hash) || typeof step.text!=='string' || !step.text.trim() || utf8.encode(step.text).length>2000))return;
    if (object(step) && shallowJson(step) && step.v === 1 && isId(step.trade_id) && typeof step.action === 'string' && actions.has(step.action)) return step as Step;
  } catch { /* Malformed data from a peer is not a trade message. */ }
}

function invitation(step:Step, actor:string, owner:string):Deal | undefined {
  if (step.action !== 'invite') return;
  try {
    const deal = protocol.validateDeal(step.deal);
    if (actor === deal.taker && [deal.buyer, deal.seller, deal.provider].includes(owner)) return deal;
  } catch { /* Only complete invitations from their taker can pin a trade. */ }
}

// Only an authenticated recipient receipt corroborated by another signer gets an inbox hint.
function receiptHints(rows:Row[], owner:string) {
  // When each person last declined, and last agreed to the terms.
  const declined=new Map<string,number>(),consented=new Map<string,number>(),paid=new Set<string>();
  const latest=(times:Map<string,number>,who:string,at=0)=>times.set(who,Math.max(times.get(who)??0,at));
  const refunds:[string,string,string,number][]=[];
  const approved=new Map<string,string>(), observed=new Set<string>(),outcomes=new Set<string>();
  for(const r of rows){
    const s=r.step;
    if(!isId(s.deal_hash))continue;
    const decision=[s.trade_id,s.deal_hash,r.mine?owner:r.peer].join('/');
    if(s.action==='decline')latest(declined,decision,r.created_at);
    if(!isId(s.terms_hash))continue;
    if(s.action==='approve')latest(consented,decision,r.created_at);
    if(s.action==='funded')paid.add(decision);
    const key=s.trade_id+s.deal_hash, actor=r.mine?owner:r.peer;
    if(s.action==='settled' && s.direction==='refund')refunds.push([key,s.terms_hash,actor,r.created_at]);
    if(r.mine&&s.action==='approve')approved.set(key,s.terms_hash);
    if(s.action==='settled' || s.action==='dispute')outcomes.add(s.trade_id);
    const direction=s.direction==='refund'||s.direction==='release'?s.direction:'';
    observed.add([key,s.terms_hash,s.action,actor,direction].join('/'));
  }
  return (r:Row) => {
    if(!outcomes.has(r.step.trade_id) && !declined.size)return;
    const d=invitation(r.step,r.mine?owner:r.peer,owner);if(!d)return;
    const digest=bytesToHex(sha256(utf8.encode(protocol.canonical(r.step.deal)))),key=r.step.trade_id+digest,terms=approved.get(key);
    // Someone who had agreed can still back out, until the money is locked.
    const by=(actor:string)=>[r.step.trade_id,digest,actor].join('/'),locked=paid.has(by(d.funder));
    if([d.buyer,d.seller,d.provider].map(by).some(who=>declined.has(who) && (!consented.has(who) || !locked && declined.get(who)!>=consented.get(who)!)))return 'declined';
    if(!terms)return;
    const has=(action:string,actor:string,direction='')=>observed.has([key,terms,action,actor,direction].join('/'));
    if(!has('funded',d.funder))return;
    const disputed=has('dispute',d.buyer)||has('dispute',d.seller);
    const late=new Set(refunds.filter(([k,h,who,at])=>k===key && h===terms && who===d.funder && d.refund_at!==undefined && at>d.refund_at).map(([k,h])=>k+h));
    for(const direction of ['release','refund']){
      const payee=direction==='release'?d.beneficiary:d.funder, other=direction==='release'?d.funder:d.beneficiary;
      const second=has('cosign',other,direction)||(has('cosign',d.provider,direction)&&disputed);
      const alone=direction==='refund' && late.has(key+terms);
      if((second || alone) && has('payout',payee,direction) && has('settled',payee,direction))return direction;
    }
    if(disputed)return 'disputed';
  };
}

function summary(row:Row,receipt:(row:Row)=>string|undefined):Row {
  const step:Step = {v:1, trade_id:row.step.trade_id, action:row.step.action};
  // Which way the money goes says whether a seller has checked it and whether a buyer has released it.
  if (row.step.direction === 'release' || row.step.direction === 'refund') step.direction = row.step.direction;
  if (step.action === 'invite' && object(row.step.deal)) {
    const value = row.step.deal, deal:Record<string, string | number> = {};
    for (const field of dealStrings) {
      const text = value[field];
      if (typeof text === 'string' && utf8.encode(text).length <= 2048) deal[field] = text;
    }
    if (typeof value.sats === 'number' && Number.isSafeInteger(value.sats) && value.sats > 0 && value.sats <= 1e12) deal.sats = value.sats;
    if(typeof value.refund_at==='number' && Number.isSafeInteger(value.refund_at) && value.refund_at>0)deal.refund_at=value.refund_at;
    if(typeof value.quantity==='number' && Number.isInteger(value.quantity) && value.quantity>=1 && value.quantity<=999)deal.quantity=value.quantity;
    step.deal = deal;
    const outcome=receipt(row);if(outcome)step.outcome=outcome;
  }
  return {id:row.id, peer:row.peer, mine:row.mine, ...(row.elsewhere ? {elsewhere:true as const} : {}), created_at:row.created_at, operation_id:row.operation_id, step};
}

function validRecord(row:Row) {
  return row && isId(row.id) && isId(row.peer) && isId(row.operation_id) && typeof row.mine === 'boolean'
    && Number.isSafeInteger(row.created_at) && row.created_at >= 0 && object(row.step) && row.step.v === 1
    && isId(row.step.trade_id) && actions.has(row.step.action);
}

function readRumor(rumor:Rumor, sender:string, senderDevice:string, owner:string, device:string) {
  const tags = rumor.tags.filter(tag => tag[0] === TRADE_TAG), recipients = rumor.tags.filter(tag => tag[0] === 'p');
  const tag = tags[0], own = sender === owner, recipient = recipients[0]?.[1];
  if (rumor.kind !== 14 || tags.length !== 1 || tag.length !== 4 || tag[1] !== '1' || !isId(tag[2])
      || recipients.length !== 1 || !isId(recipient) || !isId(sender) || (own ? recipient === owner || senderDevice === device : recipient !== owner)
      || !isId(senderDevice) || ![senderDevice, sender].includes(rumor.pubkey) || !isId(rumor.id)
      || !Number.isSafeInteger(rumor.created_at) || rumor.created_at < 0 || rumor.created_at > now() + 300) return;
  const step = parseStep(tag[3]);
  if (!step || getEventHash(rumor) !== rumor.id) return;
  return {row:{id:rumor.id, peer:own ? recipient : sender, mine:own, ...(own ? {elsewhere:true as const} : {}), created_at:rumor.created_at, operation_id:tag[2], step}, size:utf8.encode(tag[3]).length};
}

export function createMarketTrades(vault:Vault, owner:string, device:string, check:()=>void) {
  const store = legacyStore + '/' + owner;
  let data = initial(), writes = Promise.resolve();
  let legacyRemainder:Data | undefined;
  function serial<T>(fn:()=>Promise<T>) {
    const op = writes.then(() => { check(); return fn(); });
    writes = op.then(() => {}, () => {});
    return op;
  }
  async function save(next:Data) {
    check();
    // Move the old book on the first mutation without duplicating a wallet-sized journal.
    if (legacyRemainder) await vault.putMany([[store, next], [legacyStore, legacyRemainder]]);
    else await vault.put(store, next);
    check();
    legacyRemainder = undefined;
    data = next;
  }
  /** Another device of this person did this, so it needs no judging, only keeping. */
  async function keep(row:Row) {
    if (data.rows.some(r => r.id === row.id || r.mine && r.peer === row.peer && r.operation_id === row.operation_id)
      || row.step.action === 'invite' && !invitation(row.step, owner, owner) || data.rows.length >= maxRows) return;
    await save({...data, rows:[...data.rows, row]});
  }
  async function admit(row:Row, size:number) {
    const {step, peer} = row;
    if (data.rows.some(r => !r.mine && r.peer === peer && r.operation_id === row.operation_id)) return;
    const history = data.rows.filter(r => r.step.trade_id === step.trade_id);
    if (step.action === 'invite' && !invitation(step, peer, owner)) return;

    const join = history.find(r => r.mine && r.step.action === 'join');
    if (join) {
      let pinned:Deal | undefined;
      for (const record of history) {
        const deal = invitation(record.step, record.mine ? owner : record.peer, owner);
        if (deal && await protocol.hash(deal) === join.step.deal_hash) { pinned = deal; break; }
      }
      if (!pinned || ![pinned.buyer, pinned.seller, pinned.provider].includes(peer)) return;
      const digest = step.action === 'invite' ? await protocol.hash(step.deal) : step.deal_hash;
      if (digest !== join.step.deal_hash || step.action === 'funded' && peer !== pinned.funder) return;
    } else if (!['invite','join','decline'].includes(step.action) || size > maxPendingStep) return;

    // Two conflicting values are sufficient to warn participants. Arbitrary direction strings cannot create new buckets.
    const variants = history.filter(r => !r.mine && r.peer === peer && r.step.action === step.action
      && (r.step.direction === 'refund') === (step.direction === 'refund'));
    if (step.action==='comment'){
      if(!join || variants.length>=48 || variants.some(r=>r.step.message_id===step.message_id) ||
        data.rows.filter(r=>r.step.action==='comment').length>=512 || data.rows.length>=maxRows-128)return;
    }else if (variants.length >= 2) return;
    const digest = variants.length ? await protocol.hash(step) : undefined;
    for (const previous of variants) if (await protocol.hash(previous.step) === digest) return;

    const joined = new Set(data.rows.filter(r => r.mine && r.step.action === 'join').map(r => r.step.trade_id));
    const pending = data.rows.filter(r => !r.mine && !joined.has(r.step.trade_id));
    let rows = data.rows;
    if ((!join && pending.length >= maxPendingRows) || rows.length >= maxRows) {
      // Evict by local arrival order. Peer-controlled timestamps must never protect unsolicited rows.
      if (!pending.length) return;
      rows = rows.filter(r => r !== pending[0]);
    }
    await save({...data, rows:[...rows, row]});
  }
  const stepKey = (row:Row) => `step\n${row.id}`;
  /** A step another of this person's devices has kept. That device judged it when it arrived. */
  function readCopy(value:unknown):Row | undefined {
    const row = value as Row;
    if (!validRecord(row) || row.peer === owner || row.created_at > now() + 300) return;
    const step = parseStep(JSON.stringify(row.step));
    if (!step || step.action === 'invite' && !invitation(step, row.mine ? owner : row.peer, owner)) return;
    // Whoever did it holds the keys, so only that device goes on with it.
    return {id:row.id, peer:row.peer, mine:row.mine, ...(row.mine ? {elsewhere:true as const} : {}), created_at:row.created_at, operation_id:row.operation_id, step};
  }
  const copies:Copies = {
    list:() => data.rows.map(row => ({key:stepKey(row), at:row.created_at, value:() => row})),
    read(value) { const row = readCopy(value); return row && {key:stepKey(row), at:row.created_at}; },
    take:values => serial(async () => {
      const rows = [...data.rows];
      for (const value of values) {
        const row = readCopy(value);
        if (!row || rows.length >= maxRows || rows.some(r => r.id === row.id
          || r.mine === row.mine && r.peer === row.peer && r.operation_id === row.operation_id)) continue;
        const at = rows.findIndex(r => r.created_at > row.created_at);
        rows.splice(at < 0 ? rows.length : at, 0, row);
      }
      const news = rows.length - data.rows.length;
      if (news) await save({...data, rows});
      return news;
    }),
  };
  return {
    copies,
    load() {
      return serial(async () => {
        let stored = await vault.get<Data>(store), useLegacy = false;
        // Unscoped journals in older wallets belong to the owner recorded in the same encrypted vault.
        if (!stored && (await vault.get<{owner?:string}>('market/account'))?.owner === owner) {
          stored = await vault.get<Data>(legacyStore);
          useLegacy = !!stored;
        }
        if (stored && (stored.v !== 1 || !Array.isArray(stored.rows) || stored.rows.length > maxRows
            || !stored.rows.every(validRecord) || !Array.isArray(stored.jobs) || stored.jobs.length > maxJobs
            || !stored.jobs.every(job => job && isId(job.peer) && isId(job.rumor?.id)))) throw Error('The saved private trade journal is invalid.');
        check();
        if (useLegacy) {
          // Older app versions shared this storage key with other private request types.
          const isTrade = (job:Job) => job.rumor.tags?.some(tag => tag[0] === TRADE_TAG);
          legacyRemainder = {...stored, rows:[], jobs:stored.jobs.filter(job => !isTrade(job))};
          data = {v:1, rows:stored.rows, jobs:stored.jobs.filter(isTrade)};
        } else {
          legacyRemainder = undefined;
          data = stored ?? initial();
        }
      });
    },
    rows(privateView:boolean) { if(privateView)return structuredClone(data.rows);const receipt=receiptHints(data.rows,owner);return data.rows.map(r=>summary(r,receipt)); },
    jobs:() => structuredClone(data.jobs),
    flush:() => writes,
    handed(id:string) {
      return serial(async () => {
        const jobs = data.jobs.filter(job => job.rumor.id !== id);
        if (jobs.length !== data.jobs.length) await save({...data, jobs});
      });
    },
    async receive(rumor:Rumor, sender:string, senderDevice:string) {
      if (!Array.isArray(rumor?.tags) || !rumor.tags.some(tag => Array.isArray(tag) && tag[0] === TRADE_TAG)) return false;
      let candidate:ReturnType<typeof readRumor>;
      try { candidate = readRumor(rumor, sender, senderDevice, owner, device); } catch { return true; }
      if (candidate) await serial(() => candidate.row.mine ? keep(candidate.row) : admit(candidate.row, candidate.size));
      return true;
    },
    async send(peers:string[], input:Step, operationId:string) {
      const payload = JSON.stringify(input), step = parseStep(payload);
      if (!step || !isId(operationId) || !Array.isArray(peers) || peers.length < 1 || peers.length > 2
          || new Set(peers).size !== peers.length || peers.some(p => !isId(p) || p === owner || p === device)) throw Error('Invalid escrow action or recipients.');
      const recipients = [...peers];
      await serial(async () => {
        const previous = data.rows.filter(r => r.mine && r.operation_id === operationId);
        if (previous.length) {
          const digest = await protocol.hash(step);
          if (previous.length !== recipients.length || !previous.every(r => recipients.includes(r.peer))
              || await protocol.hash(previous[0].step) !== digest) throw Error('This action already belongs to a different trade.');
          return;
        }
        if(step.action==='comment'){
          const history=data.rows.filter(r=>r.step.trade_id===step.trade_id);
          const mine=history.find(r=>r.mine && r.step.action==='join' && r.step.deal_hash===step.deal_hash);
          let allowed:string[]=[];
          if(mine)for(const r of history){
            const d=invitation(r.step,r.mine?owner:r.peer,owner);
            if(d && await protocol.hash(d)===step.deal_hash){
              const members=[d.buyer,d.seller,d.provider];
              if(members.every(p=>history.some(j=>j.step.action==='join' && j.step.deal_hash===step.deal_hash && (j.mine?owner:j.peer)===p)))
                allowed=members.filter(p=>p!==owner);
              break;
            }
          }
          if(allowed.length!==recipients.length || !allowed.every(p=>recipients.includes(p)))throw Error('Open the discussion for the trade you joined.');
          if(history.filter(r=>r.mine && r.step.action==='comment').length>=96 ||
            data.rows.filter(r=>r.step.action==='comment').length+2>512 || data.rows.length+2>maxRows-128 || data.jobs.length+2>maxJobs-16)
            throw Error('The trade discussion is full. Use private messages to continue.');
        }
        if (data.rows.length + recipients.length > maxRows || data.jobs.length + recipients.length > maxJobs) throw Error('Your private trade queue is full.');
        const next = {v:1 as const, rows:[...data.rows], jobs:[...data.jobs]};
        for (const peer of recipients) {
          const wire = {kind:14, pubkey:device, created_at:now(), content:'Private escrow update',
            tags:[['p',peer], ['ms',String(Date.now())], [TRADE_TAG,'1',operationId,payload]]};
          const rumor = {...wire, id:getEventHash(wire)};
          next.jobs.push({peer, rumor});
          next.rows.push({id:rumor.id, peer, mine:true, created_at:rumor.created_at, operation_id:operationId, step});
        }
        await save(next);
      });
    },
  };
}
