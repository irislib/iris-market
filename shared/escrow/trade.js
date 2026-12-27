// The same escrow ceremony runs in the browser and in the bundled native view.
// Only the host's wallet can sign or spend. This module never receives private keys.
(() => {
  'use strict';
  const hex = /^[0-9a-f]{64}$/, spendingKey = /^0[23][0-9a-f]{64}$/;
  const fail = text => { throw Error(text); };
  const insist = (ok, text) => { if (!ok) fail(text); };
  const equal = (a,b) => canonical(a) === canonical(b);
  function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
    return JSON.stringify(value);
  }
  async function hash(value) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)));
    return [...new Uint8Array(bytes)].map(n=>n.toString(16).padStart(2,'0')).join('');
  }
  const uid = () => [...crypto.getRandomValues(new Uint8Array(32))].map(n=>n.toString(16).padStart(2,'0')).join('');
  const parties = d => [d.buyer,d.seller,d.provider];
  // After this long without an outcome the payer can take the money back alone.
  const DAY=86400, REFUND_DAYS=30, MIN_REFUND_DAYS=14, MAX_REFUND_DAYS=90;
  const now=()=>Math.floor(Date.now()/1000);
  const refundTime=()=>now()+REFUND_DAYS*DAY;
  // A short deadline would let the payer take the money back after receiving the goods.
  function fairDeadline(d){
    if(d.refund_at===undefined)return;
    insist(d.refund_at-now()>=MIN_REFUND_DAYS*DAY,'The payer could take the money back too soon. Start a new order.');
    insist(d.refund_at-now()<=MAX_REFUND_DAYS*DAY,'The money would stay locked for too long. Start a new order.');
  }
  const recipient = (d, direction) => direction === 'release' ? d.beneficiary : d.funder;
  function validateDeal(d) {
    insist(d && ['buyer','seller','provider','funder','beneficiary','maker','taker','revision'].every(k=>typeof d[k]==='string' && hex.test(d[k])), 'This invitation contains an invalid profile or listing revision.');
    const traders=[d.buyer,d.seller];
    insist(new Set(parties(d)).size === 3 && [d.maker,d.taker,d.funder,d.beneficiary].every(k=>traders.includes(k)) && d.maker!==d.taker && d.funder!==d.beneficiary, 'The buyer, seller and provider must be distinct.');
    insist(typeof d.title==='string' && d.title.length<=320 && typeof d.listing_id==='string' && d.listing_id.length<=260 && Number.isSafeInteger(d.sats) && d.sats>0 && d.sats<=1e12 && typeof d.mint==='string' && d.mint.length<=2048, 'This invitation contains invalid trade terms.');
    if (d.order_id !== undefined || d.quantity !== undefined) {
      insist(typeof d.order_id==='string' && d.order_id.startsWith(d.buyer+':') &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(d.order_id.slice(65)) &&
        d.taker===d.buyer && Number.isInteger(d.quantity) && d.quantity>=1 && d.quantity<=999, 'Invalid order on this invitation.');
    }
    const url=new URL(d.mint);
    insist((url.protocol==='https:' || (url.protocol==='http:' && url.hostname==='127.0.0.1' && !!url.port)) && !url.username && !url.password && !url.hash && !url.search && url.href.replace(/\/$/,'')===d.mint,'Choose a mint supported by this wallet.');
    if(d.refund_at!==undefined)insist(Number.isSafeInteger(d.refund_at) && d.refund_at>0,'This invitation has an invalid refund date.');
    if(d.fiat)insist(typeof d.fiat==='object' && typeof d.fiat.price==='string' && /^\d{1,12}(?:\.\d{1,2})?$/.test(d.fiat.price) && /^[A-Z]{3}$/.test(d.fiat.currency) && ['bank_transfer','cash'].includes(d.fiat.method),'The fiat quote is invalid.');
    return d;
  }
  const NO_MINT = 'Protected payment isn’t available right now, because no service we use takes new money. Try again later.';
  const isTestCurrency = currency => ['TESTSAT','TESTSATS'].includes(String(currency).toUpperCase());
  function isTestMint(mint) {
    try {
      const url = new URL(mint);
      return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' &&
        (url.origin === 'https://testnut.cashu.space' ||
          (url.protocol === 'http:' && url.hostname === '127.0.0.1' && !!url.port));
    } catch { return false; }
  }
  /** Mints that can hold the money for this listing now. A host names those that take no new money in `closed`. Play money never pays for something real. */
  const mintsFor = (context, l) => context.mints.filter(m => !context.closed?.includes(m) && (isTestCurrency(l.currency) ? isTestMint(m) : new URL(m).origin !== 'https://testnut.cashu.space'));
  /** The most sats that can be added at once, where a service limits it. */
  const LARGEST = {'https://mint.macadamia.cash':150000};
  /** Where a payment is locked unless its buyer picks another: where they already have the money, else the best one that answers and takes this much. */
  const mintFor = (context, l, sats) => {
    const open=mintsFor(context,l);
    return sats && open.find(m=>context.held?.[m]>=sats*1.02)||open.find(m=>!(sats*1.02>LARGEST[m]));
  };
  function dealFromListing(l, taker, provider, mint, sats, {refund_at}={}) {
    insist(l && l.escrow && ['goods','bitcoin_fiat'].includes(l.escrow.trade), 'This listing does not offer escrow.');
    insist(l.status==='active' && (!l.expires_at || l.expires_at>Math.floor(Date.now()/1000)), 'This listing has closed or expired.');
    insist(!isTestCurrency(l.currency) || isTestMint(mint), 'Choose a test mint for this test-money listing.');
    const bitcoin=l.escrow.trade==='bitcoin_fiat';
    if(bitcoin) insist(sats===l.escrow.sats,'Use the bitcoin amount on the listing.');
    const buyer=l.side==='request'?l.author:taker, seller=l.side==='request'?taker:l.author;
    return validateDeal({listing_id:l.id,revision:l.event_id,maker:l.author,taker,buyer,seller,provider,
      funder:bitcoin?seller:buyer,beneficiary:bitcoin?buyer:seller,title:l.title,sats,mint,...(refund_at===undefined?{}:{refund_at}),
      ...(bitcoin?{fiat:{price:l.price,currency:l.currency,method:l.escrow.method}}:{})});
  }
  /** An order keeps what was agreed, also after its seller changed or took down the listing, so only a trade without one is held against the newest listing. */
  async function exactListing(api,deal,latest=true) {
    if(deal.order_id){
      insist(!deal.fiat && deal.maker===deal.seller && deal.beneficiary===deal.seller && deal.listing_id.startsWith(deal.seller+':'),'This invitation names somebody else’s listing.');
      return;
    }
    const listing=await api('listing',{id:deal.listing_id,latest});
    const expected=dealFromListing(listing,deal.taker,deal.provider,deal.mint,deal.sats,deal);
    if(!deal.fiat)delete expected.fiat; // Existing proposals already bind the full signed revision.
    insist(equal(deal,expected), 'The listing changed. Start a new trade from the current listing.');
  }
  async function exactOrder(api,owner,id,deal,accepted=false) {
    // The provider receives the agreement, never the private order or its delivery notes.
    if(!deal.order_id || owner===deal.provider)return;
    const o=await api('order',{id:deal.order_id});
    insist(o && o.id===deal.order_id && o.trade_id===id && o.provider===deal.provider &&
      o.buyer===deal.buyer && o.seller===deal.seller && o.listing_id===deal.listing_id && o.quantity===deal.quantity,
      'The matching order has not arrived or names a different provider. Open Orders to check the request.');
    insist(o.title===deal.title,'This order names something else. Decline it and ask the buyer to order again.');
    insist(isTestCurrency(o.currency)?isTestMint(deal.mint):new URL(deal.mint).origin!=='https://testnut.cashu.space','Test money can’t pay for this order.');
    insist(o.status!=='cancelled','This order was cancelled. Start a new order to use escrow.');
    if(accepted)insist(['accepted','in-transit','delivered'].includes(o.status),'Waiting for the merchant’s acceptance to reach Orders.');
    return o;
  }
  /** People who offer escrow, or anybody whose name or address is typed. */
  function candidates(contacts,owner,maker,query) {
    const words=query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const rank=p=>Number(!!p.advertised)*4+Number(!!p.mutual)*2+Number(!!p.contact);
    return contacts.filter(p=>hex.test(p.id) && p.id!==owner && p.id!==maker &&
      (words.length>0 || p.advertised) && words.every(w=>[p.name,p.id,p.address].some(x=>x?.toLowerCase().includes(w))))
      .sort((a,b)=>rank(b)-rank(a)||a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
  }
  const actor=(r,owner)=>r.mine?owner:r.peer;
  const termsFrom=(d,joins)=>({mint:d.mint,sats:d.sats,buyer_key:joins[d.buyer].key,seller_key:joins[d.seller].key,provider:joins[d.provider].provider,
    ...(d.refund_at===undefined?{}:{refund_at:d.refund_at,refund_key:joins[d.funder].key})});
  const validJoin=(s,who,d)=>spendingKey.test(s.key) && !parties(d).includes(s.key.slice(2)) && (who!==d.provider || (s.provider?.profile===d.provider && s.provider?.key===s.key && /^[0-9a-f]{128}$/.test(s.provider?.signature)));
  async function project(records,id,owner) {
    const rows=records.filter(r=>r.step?.v===1 && r.step.trade_id===id);
    const invitations=rows.filter(r=>{const d=r.step.deal;try{return r.step.action==='invite' && validateDeal(d) && parties(d).includes(owner) && actor(r,owner)===d.taker;}catch{return false;}});
    if(!invitations.length)return null;
    const own=rows.find(r=>r.mine && ['join','decline','approve','funded'].includes(r.step.action));
    let d=undefined;
    for(const row of invitations){
      const candidate=row.step.deal;
      if(own && own.step.deal_hash!==await hash(candidate))continue;
      if(d && !equal(d,candidate))fail('Conflicting invitations. Start a fresh trade.');
      d=candidate;
    }
    if(!d)return null;
    const dealHash=await hash(d);
    // A second purported taker's invitation cannot reserve or mutate a known trade.
    const relevant=rows.filter(r=>r.step.deal_hash===dealHash && parties(d).includes(actor(r,owner)));
    const joinLists={};
    for(const p of parties(d)) {
      const seen=[];
      for(const r of relevant.filter(r=>actor(r,owner)===p && r.step.action==='join' && validJoin(r.step,p,d))){
        const choice={key:r.step.key,...(p===d.provider?{provider:r.step.provider}:{})};
        if(!seen.some(v=>equal(v,choice)))seen.push(choice);
      }
      joinLists[p]=seen;
    }
    const joins={};
    if(parties(d).some(p=>joinLists[p].length>1)){
      // Before funding, conflicting keys must halt the trade. Once all three
      // approved a terms hash and funding arrived for it, a late conflicting
      // join must not brick the funded trade or strand locked funds.
      const fundedMatches=[];
      if(parties(d).every(p=>joinLists[p].length>0)){
        for(const b of joinLists[d.buyer])for(const s of joinLists[d.seller])for(const pr of joinLists[d.provider]){
          if(new Set([b.key.slice(2),s.key.slice(2),pr.key.slice(2)]).size!==3)continue;
          const candidateTerms=termsFrom(d,{[d.buyer]:b,[d.seller]:s,[d.provider]:pr});
          const candidateHash=await hash(candidateTerms);
          const matching=relevant.filter(r=>r.step.terms_hash===candidateHash);
          const approvedBy=new Set(matching.filter(r=>r.step.action==='approve').map(r=>actor(r,owner)));
          const hasFunded=approvedBy.size===3 && matching.some(r=>r.step.action==='funded' && actor(r,owner)===d.funder && typeof r.step.token==='string');
          if(hasFunded)fundedMatches.push({[d.buyer]:b,[d.seller]:s,[d.provider]:pr});
        }
      }
      if(fundedMatches.length!==1)fail('Conflicting wallet keys. Pause this trade and contact the participants.');
      Object.assign(joins,fundedMatches[0]);
    }else{
      for(const p of parties(d))if(joinLists[p][0])joins[p]=joinLists[p][0];
    }
    const ready=parties(d).every(k=>joins[k]);
    if(ready)insist(new Set(parties(d).map(p=>joins[p].key.slice(2))).size===3,'Each participant needs an independent spending key.');
    const terms=ready ? termsFrom(d,joins) : null;
    const termsHash=ready ? await hash(terms) : '';
    const final=relevant.filter(r=>ready && r.step.terms_hash===termsHash);
    const approved=new Set(final.filter(r=>r.step.action==='approve').map(r=>actor(r,owner)));
    // An approval supersedes an earlier decline on a second device. A late decline
    // must never strand a payment made after all three people approved.
    const latest=(p,action)=>Math.max(-1,...relevant.filter(r=>actor(r,owner)===p && r.step.action===action).map(r=>r.created_at??0));
    const paid=approved.size===3 && final.some(r=>r.step.action==='funded' && actor(r,owner)===d.funder && typeof r.step.token==='string');
    const declined=parties(d).find(p=>!approved.has(p) ? latest(p,'decline')>=0 : !paid && latest(p,'decline')>=Math.max(0,latest(p,'approve')));
    const discussion=new Map();
    for(const r of relevant){
      const s=r.step, who=actor(r,owner);
      // A request for help or for the money back carries its reason, so nobody decides before it arrives.
      if(!['comment','dispute','return'].includes(s.action) || !ready || !hex.test(s.message_id) || typeof s.text!=='string' ||
        !s.text.trim() || new TextEncoder().encode(s.text).length>2000)continue;
      const k=who+':'+s.message_id;
      if(!discussion.has(k))discussion.set(k,{id:k,author:who,text:s.text,at:r.created_at??0});
    }
    const messages=[...discussion.values()].sort((a,b)=>a.at-b.at);
    const funded=approved.size===3 ? final.filter(r=>r.step.action==='funded' && actor(r,owner)===d.funder && typeof r.step.token==='string') : [];
    const tokens=[...new Set(funded.map(r=>r.step.token))];
    const token=tokens[0];
    const disputed=!!token && final.some(r=>r.step.action==='dispute' && actor(r,owner)!==d.provider);
    const payouts={},payoutConflicts={},cosigns={},cosigners={},settled={};
    for(const direction of ['release','refund']){
      const payee=recipient(d,direction);
      const swaps=final.filter(r=>r.step.direction===direction && r.step.swap?.inputs?.length && r.step.swap?.outputs?.length);
      const payChoices=[];
      if(token)for(const r of swaps.filter(r=>r.step.action==='payout' && actor(r,owner)===payee)){
        if(!payChoices.some(v=>equal(v,r.step.swap)))payChoices.push(r.step.swap);
      }
      if(payChoices.length>1){
        // Isolate a payee's conflicting payout to its own direction so it cannot brick the opposite direction.
        payoutConflicts[direction]=true;
        continue;
      }
      const pay=payChoices[0];
      if(pay){
        payouts[direction]=pay;
        const second=swaps.filter(r=>r.step.action==='cosign' && actor(r,owner)!==payee && (actor(r,owner)!==d.provider || disputed)
          && r.step.swap.inputs.length===pay.inputs.length && r.step.swap.outputs.length===pay.outputs.length);
        // Allow a valid co-signer to recover the trade when an earlier package is invalid.
        const distinct = new Map(second.map(r=>[actor(r,owner),r.step.swap]));
        cosigns[direction]=[...distinct.values()];
        cosigners[direction]=[...distinct.keys()];
        // Once the refund date has passed the payer needs no second signature.
        const alone=r=>direction==='refund' && d.refund_at!==undefined && r.created_at>d.refund_at;
        settled[direction]=final.some(r=>r.step.action==='settled' && r.step.direction===direction && actor(r,owner)===payee && (second.length>0 || alone(r)));
      }
    }
    // What the provider decided alone, with the reason bound to that decision when it was signed.
    let decision;
    for(const direction of ['release','refund'])if(cosigners[direction]?.length && cosigners[direction].every(p=>p===d.provider)){
      decision={direction,text:''};
      for(const m of messages)if(m.author===d.provider && m.id===d.provider+':'+await hash([id,direction,m.text]))decision.text=m.text;
    }
    // Joined on another of this person's devices. That one holds the keys and takes the steps; this one only shows them.
    const own_=rows.filter(r=>r.mine), elsewhere=own_.some(r=>r.elsewhere) && !own_.some(r=>!r.elsewhere && ['invite','join'].includes(r.step.action));
    /** The payer said the money is locked, even if this device has not heard everyone's approval. */
    const paid_=!!token || relevant.some(r=>r.step.action==='funded' && actor(r,owner)===d.funder);
    const returnAsked=!!token && final.some(r=>r.step.action==='return' && actor(r,owner)===d.funder);
    return {id,d,dealHash,termsHash,joins,terms,approved,declined,messages,token,tokens,disputed,payouts,payoutConflicts,cosigns,cosigners,settled,decision,returnAsked,elsewhere,paid:paid_,
      rated:final.some(r=>r.step.action==='rated' && actor(r,owner)===owner)};
  }
  async function send(api, owner, id, deal, payload) {
    const step={v:1,trade_id:id,...payload}, peers=parties(deal).filter(p=>p!==owner);
    const operation_id=await hash(['iris-market/trade-step',owner,step]);
    return api('send',{peers,step,operation_id});
  }
  const wallet=(api,id,op,more={})=>api('wallet',{trade_id:id,op,...more});
  async function join(api,owner,t){
    await exactListing(api,t.d,owner!==t.d.taker);
    fairDeadline(t.d);
    const order=await exactOrder(api,owner,t.id,t.d);
    // A second key for the same person would stop the trade for everyone.
    insist(!t.elsewhere && !(order?.elsewhere && order.status!=='requested'),'You accepted this on another device. Continue there.');
    const {key}=await wallet(api,t.id,'key');
    const provider=owner===t.d.provider ? await api('certificate',{key,trade_id:t.id}) : undefined;
    if(owner===t.d.seller && order?.status==='requested')await api('acceptOrder',{id:order.id,trade_id:t.id,provider:t.d.provider});
    await send(api,owner,t.id,t.d,{action:'join',deal_hash:t.dealHash,key,...(provider?{provider}:{})});
  }
  const refundDue=(t,owner,at=now())=>t.d.funder===owner && t.d.refund_at!==undefined && at>t.d.refund_at;
  const say=(api,owner,t,action,more={})=>send(api,owner,t.id,t.d,{action,deal_hash:t.dealHash,terms_hash:t.termsHash,...more});
  async function sameKey(api,owner,t){
    const {key}=await wallet(api,t.id,'key',t.terms?{terms:t.terms}:{});
    insist(t.joins[owner]?.key===key,'Open the Iris wallet you used to join this trade.');
  }
  async function verify(api,t){
    let failure;
    for(const token of t.tokens){try{await wallet(api,t.id,'check',{terms:t.terms,token});return token;}catch(e){failure=e;}}
    throw failure||Error('The escrow payment could not be verified.');
  }
  /** Asks for the money in one direction. Nothing moves until someone else signs it. */
  async function claim(api,owner,t,direction,token){
    const {swap}=await wallet(api,t.id,'prepare',{terms:t.terms,token,direction,recipient_key:t.joins[owner].key});
    await say(api,owner,t,'payout',{direction,swap});
    return swap;
  }
  async function collect(api,owner,t,direction,token){
    let failure;
    // Once the refund date has passed the payer signs alone, also after somebody else signed something the mint refuses.
    const signed=[...t.cosigns[direction]||[], ...direction==='refund' && refundDue(t,owner) ? [t.payouts.refund] : []];
    for(const swap of signed.filter(Boolean)){
      try{await wallet(api,t.id,'complete',{terms:t.terms,token,direction,recipient_key:t.joins[owner].key,swap});await say(api,owner,t,'settled',{direction});return;}
      catch(e){failure=e;}
    }
    throw failure||Error('A second signature is still missing.');
  }
  /**
   * How the money ended the order, for this person's own Orders. A seller stops as soon as the money is
   * promised back, whether or not the buyer is there to collect it. Buyers wait until they have it.
   * Money that goes to the seller ends nothing: the order may still be with them or on its way.
   */
  function ending(t,owner){
    const gaveBack=t.cosigners.refund?.length>0 && !t.cosigners.release?.length;
    if(t.settled.refund || gaveBack && !t.settled.release && owner===t.d.beneficiary)return 'returned';
    return '';
  }
  /**
   * Takes the steps that need no decision: confirming agreed terms, checking the locked
   * payment, asking for your own money and collecting it once someone else has signed.
   * Never pays, releases or gives back money. Returns the action taken, if any.
   */
  async function advance(api,owner,t,seen={}){
    const {d}=t;
    if(t.elsewhere)return;
    if(d.order_id && owner!==d.provider){
      const over=ending(t,owner), decided=over==='returned'?'refund':t.decision?.direction==='release'?'release':'';
      if(over)await api(over,{id:d.order_id}).catch(()=>{});
      // Nothing is left to do for somebody whose money went the other way.
      if(decided && (t.settled.refund || t.settled.release || owner!==recipient(d,decided)))return;
    }
    if(t.settled.release || t.settled.refund)return;
    const payer=owner===d.funder && !!t.terms && t.approved.size===3 && !t.token;
    if(t.declined && !payer)return;
    if(!t.joins[owner] && owner!==d.taker)return;
    const order=owner!==d.provider && d.order_id && !t.token ? await api('order',{id:d.order_id}) : null;
    const over=!!t.declined || order?.status==='cancelled';
    // A payment that was cut off may have gone through after all, also when the order was cancelled since.
    if(payer && seen.recovered!==(over?'over':'open')){
      const saved=await wallet(api,t.id,'recover_funding',{terms:t.terms,...(over?{over}:{})});
      if(!saved.waiting)seen.recovered=over?'over':'open';
      if(saved.token){await say(api,owner,t,'funded',{token:saved.token});return 'funded';}
    }
    if(t.declined)return;
    // Cancelling the order also tells the provider that no payment is coming.
    if(over){await say(api,owner,t,'decline');return 'decline';}
    // Inviting the others was this person's own decision, so an interrupted order goes on without asking them again.
    if(!t.joins[owner]){await join(api,owner,t);return 'join';}
    if(!t.terms)return;
    if(!t.approved.has(owner)){
      if(owner!==d.provider && d.order_id){
        const order=await api('order',{id:d.order_id});
        if(!order || !['accepted','in-transit','delivered'].includes(order.status))return;
      }
      fairDeadline(d);
      await exactOrder(api,owner,t.id,d,true);await sameKey(api,owner,t);
      await say(api,owner,t,'approve');return 'approve';
    }
    if(t.approved.size<3)return;
    if(!t.token)return;
    if(owner===d.provider)return;
    // The money got there after the order was cancelled, so its owner asks for it back without another press.
    if(owner===d.funder && d.order_id && !t.returnAsked && !t.disputed && !Object.values(t.cosigners).some(c=>c.length) && (await api('order',{id:d.order_id}))?.status==='cancelled'){
      await say(api,owner,t,'return',{message_id:await hash([t.id,'cancelled']),text:'The order was cancelled before my payment arrived. Please send the money back.'});return 'return';
    }
    const direction=owner===d.beneficiary?'release':'refund';
    if(t.payoutConflicts[direction])return;
    if(t.cosigns[direction]?.length){
      await collect(api,owner,t,direction,seen.token||t.token);return 'settled';
    }
    if(!seen.token || !t.tokens.includes(seen.token))seen.token=await verify(api,t);
    const gave=t.cosigners[direction==='release'?'refund':'release']?.includes(owner);
    if(!t.payouts[direction] && !gave){await claim(api,owner,t,direction,seen.token);return 'payout';}
  }
  /**
   * Runs `advance` on trades no page is showing, so nobody waits for someone to reopen one.
   * A trade that can’t move, such as without a wallet or connection, rests before the next try.
   */
  function tender(api,rest=60000){
    const seen={}, until={}, tries={};
    return async(owner,ids)=>{
      let moved=0;
      for(const id of ids){
        if(until[id]>Date.now())continue;
        const memory=seen[owner+id]??={};
        try{for(let i=0;i<4;i++){const t=await project(await api('records',{trade_id:id}),id,owner);if(!t || !await advance(api,owner,t,memory))break;moved++;}delete tries[id];}
        // A service that refuses people for asking too often refuses them for longer when they go on.
        catch{tries[id]=(tries[id]||0)+1;until[id]=Date.now()+rest*Math.min(16,2**(tries[id]-1));}
      }
      return moved;
    };
  }
  /** Creates the order and invites the seller and the provider. Retrying with the same id repeats nothing. */
  async function propose(api,owner,{id,listing,provider,mint,sats,order,onOrder}){
    const d=dealFromListing(listing,owner,provider,mint,sats,{refund_at:refundTime()});
    if(order){
      const order_id=await api('createOrder',{listing_id:listing.id,trade_id:id,provider,quantity:order.quantity,note:order.note});
      onOrder?.(order_id);Object.assign(d,{order_id,quantity:order.quantity});validateDeal(d);
      await exactOrder(api,owner,id,d);
    }
    await send(api,owner,id,d,{action:'invite',deal:d});
    const t={id,d,dealHash:await hash(d)};
    await join(api,owner,t);
    return t;
  }
  /** What a whole order costs: every item, and bringing it when the seller does that at a named price.
   * `sats` is null when neither the listing nor today’s rate gives a number. */
  function orderCost(l,order){
    const quantity=order?.quantity||1, delivery=order?.fulfillment==='merchant-delivery' && l.delivery || null;
    const inSats=isTestCurrency(l.currency)||/^sats?$/i.test(l.currency), whole=v=>inSats?Number(v.price):v.sats_estimate;
    const unit=whole(l), extra=Number(delivery?.price)>0?whole(delivery):0, sats=unit*quantity+extra;
    return {inSats, delivery:delivery?.price, price:Number(l.price)>0?Number(l.price)*quantity+Number(delivery?.price||0):0,
      sats:unit>0 && Number.isSafeInteger(unit) && Number.isSafeInteger(extra) && Number.isSafeInteger(sats)?sats:null};
  }
  /** What the listing asks for the whole order now, to hold against the money offered. Null when it never named a price.
   * `unknown` marks an order whose listing changed or is gone, and no longer says what it costs. */
  async function asked(api,d){
    const l=await api('listing',{id:d.listing_id}).catch(e=>{if(d.order_id)return null;throw e;}), changed=l?.event_id!==d.revision;
    if(d.fiat || changed && !d.order_id)return null;
    if(!l)return {unknown:true};
    const order=d.order_id?await api('order',{id:d.order_id}):undefined;
    const {price,sats,inSats}=orderCost(l,{quantity:d.quantity,fulfillment:order?.fulfillment});
    if(!price)return changed?{unknown:true}:null;
    // The rate moves between the order and its answer. A price in sats does not.
    return {price,currency:l.currency,sats,inSats,low:!!sats && d.sats<sats*(inSats?1:.9),high:!!sats && d.sats>sats*(inSats?1:1.1),worth:sats&&!inSats?d.sats/sats*price:null,...(changed?{changed}:{})};
  }
  /** Sends a reviewed order with a chosen provider in one step. Retrying with the same id repeats nothing. */
  async function request(api,context,{id,listing_id,provider,order,onOrder}){
    const listing=await api('listing',{id:listing_id}), {sats}=orderCost(listing,order);
    const mint=mintFor(context,listing,sats);
    insist(sats,'This price can’t be protected yet. Agree on a price in sats with the seller.');insist(mint,NO_MINT);
    return propose(api,context.owner,{id,listing,provider,mint,sats,order,onOrder});
  }
  /** What a trade waits for this person to do: 'pay', 'deliver' or answer a 'return'. Another device of theirs does its own. */
  function needs(steps, d, owner) {
    if(steps.some(r=>r.mine && r.elsewhere) && !steps.some(r=>r.mine && !r.elsewhere && ['join','invite'].includes(r.step.action)))return;
    const did=(who,action,direction)=>steps.some(r=>actor(r,owner)===who && r.step.action===action && (!direction || r.step.direction===direction));
    if(!did(d.funder,'funded'))return owner===d.funder && parties(d).every(who=>did(who,'approve'))?'pay':undefined;
    if(owner!==d.beneficiary || did(d.funder,'cosign','release') || did(owner,'cosign','refund'))return;
    return did(d.funder,'return')?'return':did(owner,'payout','release')?'deliver':undefined;
  }
  /** Whom a trade waits for when it is nobody's turn here: 'buyer', 'seller' or 'provider'. 'locked' and 'settling' tell where its money is. */
  function awaits(steps, d, owner) {
    const did=(who,action,direction)=>steps.some(r=>actor(r,owner)===who && r.step.action===action && (!direction || r.step.direction===direction));
    const named=who=>who===owner?undefined:who===d.provider?'provider':who===d.buyer?'buyer':'seller';
    if(!did(d.funder,'funded')){
      // Whoever has not accepted yet comes first. After that everybody's app agrees by itself.
      const all=[d.buyer,d.seller,d.provider], out=all.filter(who=>!['invite','join','approve'].some(step=>did(who,step)));
      const missing=out.length?out:all.filter(who=>!did(who,'approve')), other=missing.find(who=>who!==owner);
      return missing.length?other&&named(other):named(d.funder);
    }
    if(did(d.funder,'cosign','release') || did(d.beneficiary,'cosign','refund'))return 'settling';
    if(did(d.funder,'return'))return named(d.beneficiary);
    return owner===d.beneficiary?undefined:'locked';
  }
  /** Whoever sent the invitation is in, also while the rest of it still has to go out. */
  function list(records, owner) {
    const items=new Map(),joined=new Set(records.filter(r=>r.mine && ['join','invite'].includes(r.step?.action)).map(r=>r.step.trade_id));
    for(const r of records){
      const s=r.step;
      if(s?.v!==1 || !hex.test(s.trade_id) || s.action!=='invite')continue;
      try{const d=validateDeal(s.deal);if(actor(r,owner)===d.taker && parties(d).includes(owner))items.set(s.trade_id,{id:s.trade_id,title:d.title,deal:d,peer:r.peer,joined:joined.has(s.trade_id),status:s.outcome==='disputed'?'Help requested':s.outcome==='declined'?'Declined':s.outcome==='release'?'Release receipt':s.outcome==='refund'?'Refund receipt':joined.has(s.trade_id)?'In progress':'Invitation'});}catch{}
    }
    for(const t of items.values())if(t.status==='In progress'){
      const steps=records.filter(r=>r.step?.trade_id===t.id);
      t.needs=needs(steps,t.deal,owner);t.awaits=awaits(steps,t.deal,owner);
    }
    return [...items.values()].reverse();
  }
  globalThis.IrisEscrow = {canonical,hash,uid,parties,recipient,isTestCurrency,isTestMint,mintsFor,mintFor,NO_MINT,validateDeal,dealFromListing,exactListing,exactOrder,candidates,project,send,wallet,join,propose,request,orderCost,asked,list,advance,tender,say,verify,claim,collect,sameKey,refundDue,refundTime,fairDeadline,REFUND_DAYS};
})();
