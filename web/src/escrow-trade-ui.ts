import '../../shared/escrow/trade.js';
import '../../shared/escrow/screen.js';
import {element as node} from './dom.ts';
import {defaultEscrowProvider,saveMarketplaceTool} from './marketplace-flags.ts';
import {offersOrderEscrow} from './orders.ts';
import {isTransportService} from './transport-type.ts';
import {marketplaceToolEnabled} from './marketplace-tools.ts';
import {normalizePublicKey} from './social.ts';
import {escrowCandidates,loadProfileMetadata} from './profiles.ts';
import {advertisedProviders,findEscrowServices} from './escrow-directory.ts';
import {getPublicRuntime} from './nostr-runtime.ts';
import type {MarketListing} from './market.ts';
import type {OrderFacts} from './order-next-step.ts';
import type {OrderView,DeliveryPlace,DeliveryRequest,Fulfillment} from './orders.ts';
import {createUserName,nameFor,warmProfiles} from './people.ts';
import {buildReviewDraft} from './reviews.ts';
import {closedMints,configuredLocalTestMint,DEFAULT_SUPPORTED_MINTS,mintUnitLabel} from './wallet/mints.ts';
import {createSurface} from './surface.ts';
import {pageWords,type UnsentWords} from './unsent-words.ts';

type Checkout={quantity:number;note:string;deliverTo?:DeliveryPlace;deliveryRequest?:DeliveryRequest;fulfillment?:Fulfillment;provider?:string;resume?:boolean;choose?:boolean;without?:string};
/** What the page needs from the signed-in person's account. */
type Account=Pick<ReturnType<typeof import('./account-ui.ts').setupAccount>,'messaging'|'state'|'onState'|'restored'|'showAccount'|'showInbox'|'openChat'|'composeMessage'|'sendPhoto'|'openPhoto'>;
type People={buyer?:string;seller?:string;provider?:string};
type Selection={trade_id?:string;listing_id?:string;order?:Checkout};
type ProviderDraft={title:string;side:'offer';category:'services';tags:string[]};
type OpenOptions={onAnother?:()=>void;onOrder?:(order:OrderView)=>void;maker?:string;inline?:boolean;linked?:boolean;onClose?:()=>void};
type Call=(method:string,args:Record<string,any>)=>Promise<unknown>;
const engine=(globalThis as unknown as {IrisEscrow:{mount:(host:HTMLElement,api:Call,selection:Selection,options?:{inline?:boolean})=>{refresh():void;reload?():void;close():void};list:(records:unknown[],owner:string)=>Array<{id:string;title:string;status:string;joined:boolean;needs?:string;awaits?:string;deal:Record<string,string>}>}}).IrisEscrow;

const protocol=engine as unknown as {orderCost(listing:Record<string,unknown>,order?:{quantity?:number;fulfillment?:Fulfillment}):{sats:number|null;price:number};uid():string;NO_MINT:string;mintFor(context:{mints:string[];closed?:string[];held?:Record<string,number>},listing:{currency?:string},sats?:number):string|undefined;propose(api:Call,owner:string,input:Record<string,unknown>):Promise<unknown>;tender(api:Call):(owner:string,ids:string[])=>Promise<number>};
const knownMints=()=>[configuredLocalTestMint(),...DEFAULT_SUPPORTED_MINTS].filter((mint):mint is string=>!!mint);
/** On a developer's own mint there is nothing to ask. */
const newlyClosed=()=>configuredLocalTestMint()?Promise.resolve([] as string[]):closedMints(knownMints());

export function setupEscrowTrade({account,wallet,lookup,isPreview,relays,inventory,onOffer,satsFor=()=>null,openOrder=()=>{},onSeen=()=>{},words=pageWords()}:{words?:UnsentWords;onSeen?:()=>void;openOrder?:(id:string)=>void;satsFor?:(price:string,currency:string)=>number|null;inventory:()=>MarketListing[];onOffer:(draft:ProviderDraft)=>void;relays:()=>readonly string[];account:()=>Account;wallet:()=>any;lookup:(id:string,latest?:boolean)=>Promise<any>;isPreview:()=>boolean}){
  /** Which payment services take money now, and where this person already has some. */
  const forPaying=async()=>{const [closed,held]=await Promise.all([newlyClosed(),Promise.resolve(wallet()?.held?.()).catch(()=>undefined)]);return {closed,held:held??{}};};
  /** A listing as the shared escrow screens read it. */
  const described=(l:any)=>({id:l.id,title:l.title,trip:isTransportService(l),author:l.author,side:l.side,escrow:l.escrow,event_id:l.eventId,status:l.status,price:l.price,currency:l.currency,expires_at:l.expiration,sats_estimate:satsFor(l.price,l.currency),
    ...(l.deliveryCost?{delivery:{price:l.deliveryCost.price,sats_estimate:satsFor(l.deliveryCost.price,l.deliveryCost.currency)}}:{})});
  /** Trades on screen, and which trade each one is on. */
  const showing=new Map<ReturnType<typeof engine.mount>,()=>string|undefined>();
  let screen:ReturnType<typeof createSurface>;
  type ListedTrade=ReturnType<typeof engine.list>[number];
  let cachedSteps:unknown, cachedStepsLen=-1, cachedOwner:string|undefined;
  let cachedList:ListedTrade[]=[], cachedById=new Map<string,ListedTrade>();
  function listedTrades(steps:unknown[]|undefined,owner:string|undefined):ListedTrade[]{
    const source=steps??[];
    if(source===cachedSteps&&source.length===cachedStepsLen&&owner===cachedOwner)return cachedList;
    cachedSteps=source;cachedStepsLen=source.length;cachedOwner=owner;
    cachedList=owner?engine.list(source,owner):[];
    cachedById=new Map(cachedList.map(t=>[t.id,t]));
    return cachedList;
  }
  const enabled=()=>marketplaceToolEnabled('escrow')&&!isPreview();
  const canProvide=()=>{const s=account()?.state();return s?.status==='ready'&&s.canSign&&s.mode==='local';};
  /**
   * What one trade may ask of this app. `linked` marks a trade that belongs to an order already in
   * Orders, which stays usable when the escrow setting is off.
   */
  function connect(selection:Selection,{onOrder,onAnother,maker,linked=false,leave=()=>{}}:OpenOptions&{leave?:()=>void}={}){
    const a=account(),owner=a.state().ownerPubkey;
    let activeTrade=selection.trade_id;
    const directory=new Map<string,MarketListing>();
    const recover=()=>!!activeTrade && a.state().tradeSteps?.some(r=>r.mine && r.step.trade_id===activeTrade && r.step.action==='join');
    const allowed=()=>!isPreview()&&(enabled()||linked||recover());
    const valid=()=>{const s=a.state();return allowed()&&s.ownerPubkey===owner&&s.status==='ready';};
    const call:Call=async(method,args)=>{
      const s=a.state();if(!allowed()||s.ownerPubkey!==owner||s.status!=='ready')throw Error('Sign back in to this profile to continue.');
      switch(method){
        case 'context':{
          const names=Object.fromEntries([{seller:maker} as People,...(s.tradeSteps??[]).map(row=>row.step.deal as People|undefined)].flatMap(d=>d?[d.buyer,d.seller,d.provider].filter(k=>/^[0-9a-f]{64}$/.test(k??'')).map(k=>[k,nameFor(k)]):[]));warmProfiles(Object.keys(names));
          return {owner,names,enabled:true,canProvide:canProvide(),allowFunding:enabled()||linked,contacts:selection.listing_id&&(!activeTrade||selection.order?.resume)?escrowCandidates(owner,maker,s.conversations.map(p=>p.pubkey),relays(),advertisedProviders(inventory(),directory)):s.conversations.map(p=>({id:p.pubkey,name:nameFor(p.pubkey),contact:true})),mints:knownMints(),...(activeTrade?{}:await forPaying())};}
        case 'discoverProviders':{
          if(!allowed() || activeTrade || args.listing_id!==selection.listing_id)throw Error('Open checkout and enable escrow to find providers.');
          const servers=relays();
          await findEscrowServices(directory,servers);
          if(!allowed() || a.state().ownerPubkey!==owner)throw Error('Reopen checkout for this profile.');
          return escrowCandidates(owner,maker,s.conversations.map(p=>p.pubkey),servers,advertisedProviders(inventory(),directory));
        }
        case 'words':try{return JSON.parse(await words.read(owner+'/trade/'+args.trade_id));}catch{return null;}
        case 'keepWords':words.write(owner+'/trade/'+args.trade_id,args.wrong||args.comment?JSON.stringify({wrong:args.wrong,comment:args.comment}):'');return true;
        case 'price':return advertisedProviders(inventory(),directory).get(args.key)??null;
        case 'profileKey':return normalizePublicKey(String(args.value).trim().replace(/^nostr:/i,''));
        case 'createOrder':{
          const checkout=selection.order;
          if(!allowed()||!checkout||selection.listing_id!==args.listing_id||checkout.quantity!==args.quantity||checkout.note!==args.note||
            (checkout.provider&&checkout.provider!==args.provider)||(activeTrade&&args.trade_id!==activeTrade))throw Error('Reopen checkout to review this order.');
          // Use the already reviewed listing. The ceremony separately verifies its signed revision.
          const listing=await lookup(args.listing_id);
          if(!listing||listing.author!==maker)throw Error('Reopen the listing to review this order.');
          const order=await a.messaging.requestOrder(listing,{quantity:checkout.quantity,note:checkout.note,deliveryRequest:checkout.deliveryRequest,fulfillment:checkout.fulfillment,...(checkout.deliverTo?{deliverTo:checkout.deliverTo}:{}),escrowProvider:args.provider,escrowTradeId:args.trade_id});
          activeTrade=args.trade_id;onOrder?.(order);return order.id;
        }
        case 'order':{
          const order=s.orders?.find(o=>o.id===args.id);
          if(!order||![order.buyer,order.seller].includes(owner))throw Error('The private order has not reached this device yet.');
          return {id:order.id,buyer:order.buyer,seller:order.seller,listing_id:order.items[0].id,title:order.items[0].title,currency:order.items[0].currency,provider:order.escrowProvider,trade_id:order.escrowTradeId,status:order.status,elsewhere:!!order.otherDevice,cancelled_by:order.cancelledBy,declined:!!order.declined,trip:!!order.deliveryRequest,quantity:order.items[0].quantity,fulfillment:order.fulfillment};
        }
        case 'acceptOrder':{
          const order=s.orders?.find(o=>o.id===args.id);
          if(!allowed()||!order||order.seller!==owner||order.escrowTradeId!==args.trade_id||args.trade_id!==activeTrade||
              !matchingTrade(order,s))throw Error('Open the matching order to review this provider.');
          if(order.status==='requested')await a.messaging.updateOrder(order.id,{status:'accepted'});
          else if(!['accepted','in-transit'].includes(order.status))throw Error('This order has closed.');
          return true;
        }
        case 'received':{
          const order=s.orders?.find(o=>o.id===args.id);
          if(order&&[order.buyer,order.seller].includes(owner)&&order.escrowTradeId===activeTrade&&['accepted','in-transit'].includes(order.status))await a.messaging.updateOrder(order.id,{status:'delivered'});
          return true;
        }
        case 'returned':{
          const order=s.orders?.find(o=>o.id===args.id);
          if(order&&[order.buyer,order.seller].includes(owner)&&order.escrowTradeId===activeTrade&&!['delivered','cancelled'].includes(order.status))await a.messaging.updateOrder(order.id,{status:'cancelled'});
          return true;
        }
        case 'records':return (await a.messaging.tradeSteps()).filter(r=>r.step.trade_id===args.trade_id);
        case 'certificate':{
          if(!activeTrade || args.trade_id!==activeTrade)throw Error('Reopen the selected trade.');
          return a.messaging.escrowProvider(args.key,activeTrade);
        }
        case 'send':{
          const step=args.step;
          if(activeTrade?activeTrade!==step.trade_id:step.action!=='invite'||step.deal?.listing_id!==selection.listing_id||step.deal?.taker!==owner)throw Error('Reopen the selected trade.');
          await a.messaging.sendTradeStep(args.peers,step,args.operation_id);activeTrade=step.trade_id;return true;
        }
        case 'listing':{const l=await lookup(args.id,args.latest===true);if(!l)throw Error('Open the listing while connected, then return to the trade.');return described(l);}
        case 'sendPhoto':{
          if(!activeTrade||args.trade_id!==activeTrade)throw Error('Reopen the selected trade.');
          return a.sendPhoto(args.file,{number:args.number});
        }
        case 'openPhoto':return a.openPhoto(String(args.nhash));
        case 'contact':{
          const trade=listedTrades(s.tradeSteps,owner).find(t=>t.id===activeTrade);
          if(!trade||args.peer===owner||![trade.deal.buyer,trade.deal.seller,trade.deal.provider].includes(args.peer))throw Error('Choose a participant in this trade.');
          // Added after anything already typed to them, so neither is lost.
          leave();await a.openChat(args.peer);if(args.text)a.composeMessage(String(args.text));return true;
        }
        case 'wallet':{
          if(args.op==='fund'&&!enabled()&&!linked)throw Error('Enable escrow in Settings before funding a trade.');
          if(!s.canSend&&['fund','prepare','cosign','complete'].includes(args.op))throw Error('Approve this device for private messages before moving funds.');
          return wallet().escrow(args);
        }
        case 'sent':leave();return true;
        case 'chooseProvider':onAnother?.();return true;
        case 'openWallet':{
          const trade=listedTrades(s.tradeSteps,owner).find(t=>t.id===activeTrade), orderId=trade?.deal.order_id, sats=Number(args?.sats);
          // Without an order, the payment comes back over the chat it belongs to.
          const back=async()=>{
            if(orderId){openOrder(orderId);return;}
            if(!trade||account().state().ownerPubkey!==owner)return;
            await a.openChat(trade.deal.seller===owner?trade.deal.buyer:trade.deal.seller).catch(()=>a.showInbox());
            await open({trade_id:trade.id});
          };
          leave();wallet().open(Number.isSafeInteger(sats)&&sats>0&&args.mint?{sats,mint:args.mint,then:()=>void back()}:undefined);return true;
        }
        case 'rate':return a.messaging.publishEvent(buildReviewDraft({target:args.profile,author:owner,rating:args.rating}));
        default:throw Error('Unavailable trade action.');
      }
    };
    return {call,owner,valid,directory,trade:()=>activeTrade};
  }
  function styles(){if(!document.querySelector('link[data-escrow-style]')){const css=document.createElement('link');css.rel='stylesheet';css.href=new URL('escrow.css',document.baseURI).href;css.dataset.escrowStyle='true';document.head.append(css);}}
  /** Shows one trade in `body` until `stop` or until the profile changes. */
  function show(body:HTMLElement,selection:Selection,options:NonNullable<Parameters<typeof connect>[1]>,onEnd:()=>void){
    styles();const a=account(), link=connect(selection,options), mounted=engine.mount(body,link.call,selection,{inline:!!options.inline});let ended=false;
    const stop=()=>{if(ended)return;ended=true;listener?.();window.removeEventListener('market-tools-change',changed);showing.delete(mounted);mounted.close();};
    const changed=()=>{if(!link.valid()){stop();onEnd();}else{mounted.refresh();saw(link.trade());}};
    showing.set(mounted,link.trade);saw(link.trade());
    // Providers and traders are known by key; load their chosen names in the background, then redraw.
    const deals=(a.state().tradeSteps??[]).flatMap(row=>{const d=row.step.deal as People|undefined;return d?[d.buyer,d.seller,d.provider]:[];});
    const keys=[...new Set([...(selection.listing_id?advertisedProviders(inventory(),link.directory).keys():[]),...deals])].filter(k=>typeof k==='string'&&/^[0-9a-f]{64}$/.test(k)).slice(0,64);
    if(keys.length)void loadProfileMetadata(keys,{relays:relays(),runtime:getPublicRuntime(relays()),timeoutMs:3000}).then(()=>{if(!ended)(mounted.reload??mounted.refresh)();}).catch(()=>{});
    window.addEventListener('market-tools-change',changed);
    const listener=a.onState(changed);
    return stop;
  }
  async function open(selection:Selection,options:OpenOptions={}){
    if(isPreview())return;
    const a=account();await a.restored;const s=a.state();
    if(s.status!=='ready'||!s.ownerPubkey){a.showAccount();return;}
    screen?.close();
    const dialog=createSurface({className:'account-dialog escrow-dialog',label:'Protected payment'});screen=dialog;
    dialog.style.width='min(100%, 40rem)';
    const close=document.createElement('button');close.type='button';close.className='dialog-close icon-button';close.textContent='×';close.setAttribute('aria-label','Close');close.onclick=()=>dialog.close();
    const body=document.createElement('div');body.className='esc-root';dialog.append(close,body);
    const stop=show(body,selection,{...options,leave:()=>dialog.close()},()=>dialog.close());
    dialog.addEventListener('close',()=>{stop();dialog.remove();if(screen===dialog)screen=undefined;options.onClose?.();},{once:true});
    dialog.showModal();
  }
  /** Whoever has already sent an offer comes back to that one instead of a new form. */
  function arrange(l:any){
    const sent=()=>unordered(undefined,l.id).find(t=>!past(t.status));
    const b=entry('',{listing_id:l.id}), sync=()=>{b.textContent=sent()?'See your protected payment':'Arrange protected payment';};
    b.onclick=()=>{const trade=sent();return open(trade?{trade_id:trade.id}:{listing_id:l.id},{...(trade?{}:{maker:l.author}),onClose:sync});};
    sync();return b;
  }
  function entry(label:string,selection:Selection,options:OpenOptions={}){
    const b=document.createElement('button');b.type='button';b.className='button secondary';b.textContent=label;b.onclick=()=>open(selection,options);return b;
  }
  /** Protected payments that belong to no order. Orders and Escrow jobs already show their own. */
  function unordered(peer?:string,listing?:string):ListedTrade[]{
    const s=account()?.state();if(isPreview()||s?.status!=='ready')return [];
    const ordered=new Set((s.orders??[]).map(o=>o.escrowTradeId));
    return listedTrades(s.tradeSteps,s.ownerPubkey).filter(t=>!ordered.has(t.id)&&(peer||t.deal.provider!==s.ownerPubkey)&&(enabled()||t.joined)&&(!peer||[t.deal.buyer,t.deal.seller,t.deal.provider].includes(peer))&&(!listing||listing===t.deal.listing_id));
  }
  const past=(status:string)=>['Release receipt','Refund receipt','Declined'].includes(status);
  // Handing something over leaves no trace here, so that turn counts only until it has been seen.
  const seenTurns=()=>{try{const ids=JSON.parse(localStorage.getItem('market-trade-turns')||'[]');return Array.isArray(ids)?ids as string[]:[];}catch{return [];}};
  function saw(id?:string){
    if(!id||seenTurns().includes(id)||unordered().find(t=>t.id===id)?.needs!=='deliver')return;
    try{localStorage.setItem('market-trade-turns',JSON.stringify([...seenTurns(),id].slice(-64)));}catch{/* The count stays until the money is released. */}
    onSeen();
  }
  const turns:Record<string,string>={pay:'Your turn to pay',deliver:'Money locked, your turn',return:'They want their money back'};
  /** What a protected payment without an order says about itself in Messages. */
  const standing=(t:ListedTrade)=>!t.joined&&!past(t.status)?'Accept or decline':turns[t.needs??'']??progress(t);
  /** Whom everybody waits for, or where the money is. */
  function progress(t:ListedTrade){
    if(t.awaits==='locked')return t.deal.funder===account()?.state().ownerPubkey?'Money locked until you release it':'Money locked';
    if(t.awaits==='settling')return 'Money on its way';
    return t.awaits?'Waiting for '+nameFor(t.deal[t.awaits]):over(t);
  }
  /** How many of them wait for this person. */
  const waiting=()=>{const seen=seenTurns();return unordered().filter(t=>!t.joined&&!past(t.status)||t.needs&&!(t.needs==='deliver'&&seen.includes(t.id))).length;};
  function inbox(host:HTMLElement,peer?:string,listing?:string){
    const trades=unordered(peer,listing?.replace(/^30402:/,''));
    if(!trades.length)return;
    const group=document.createElement('section');group.dataset.escrowTrades='true';group.setAttribute('aria-label','Protected payments');
    for(const t of trades){
      const row=entry(['Protected payment',t.title,Number(t.deal.sats).toLocaleString()+' '+mintUnitLabel(t.deal.mint,t.deal.sats),standing(t)].join(' · '),{trade_id:t.id});
      row.dataset.trade=t.id;group.append(row);
    }
    const heading=host.querySelector(':scope > h2');if(heading)heading.after(group);else host.append(group);
  }
  function providerJobs(){
    const s=account()?.state();
    if(isPreview()||s?.status!=='ready')return [];
    return listedTrades(s.tradeSteps,s.ownerPubkey).filter(t=>t.deal.provider===s.ownerPubkey&&(enabled()||t.joined));
  }
  const jobStatus:Record<string,string>={'Release receipt':'Seller paid','Refund receipt':'Buyer refunded'};
  /** Whoever got the money reads it about themselves. */
  const over=(t:ListedTrade)=>{const mine=account()?.state().ownerPubkey;return t.status==='Refund receipt'&&t.deal.funder===mine?'You got your money back':t.status==='Release receipt'&&t.deal.beneficiary===mine?'You were paid':jobStatus[t.status]??t.status;};
  const offerServices=()=>{if(enabled()&&canProvide())onOffer({title:'Escrow services',side:'offer',category:'services',tags:['escrow-provider']});};
  // Settings offers this too: people without jobs have no Escrow jobs list.
  if(typeof window!=='undefined')window.addEventListener('offer-escrow-services',offerServices);
  function jobs(host:HTMLElement){
    const trades=providerJobs();
    const header=node('div',undefined,'escrow-jobs-heading');header.append(node('h3','Escrow jobs'));
    if(enabled()&&canProvide()){
      const offer=node('button','Offer escrow services','button secondary');offer.type='button';
      offer.onclick=offerServices;header.append(offer);
    }
    host.append(header);
    if(!trades.length){host.append(node('p',canProvide()?'Private invitations will appear here for you to accept or decline.':'To offer escrow services, open Iris on a device that stores your profile key.','small muted'));return;}
    for(const section of ['Invitations','In progress','Past jobs']){
      const items=trades.filter(t=>(past(t.status)?'Past jobs':t.status==='Help requested'||t.joined?'In progress':'Invitations')===section);
      if(!items.length)continue;
      if(section==='In progress')items.sort((a,b)=>Number(b.status==='Help requested')-Number(a.status==='Help requested'));
      const list=node('section',undefined,'orders-list escrow-job-list');list.setAttribute('aria-label',section);
      list.append(node('p',section,'small muted'));
      for(const t of items){
        const card=entry('',{trade_id:t.id});card.className='order-card';
        const copy=node('span',undefined,'order-card-copy');const people=node('span',undefined,'small muted');people.append(createUserName(t.deal.buyer),' · ',createUserName(t.deal.seller));warmProfiles([t.deal.buyer,t.deal.seller]);copy.append(node('strong',t.title,'order-card-title'),people);
        const aside=node('span',undefined,'order-card-aside');aside.append(node('strong',Number(t.deal.sats).toLocaleString()+' '+mintUnitLabel(t.deal.mint,t.deal.sats),'order-card-price'),node('span',progress(t),t.status==='Help requested'?'order-status order-status-requested':'order-status'));
        card.append(copy,aside);list.append(card);
      }
      host.append(list);
    }
  }
  /** Once escrow funds are locked or settled, cancelling the order would no longer match the money. */
  function locked(order:OrderView){const s=account()?.state();if(!order.escrowTradeId||s?.status!=='ready')return false;const t=matchingTrade(order,s);return !!t&&((s.tradeSteps??[]).some(r=>r.step?.trade_id===t.id&&r.step?.action==='funded'&&(r.mine?s.ownerPubkey:r.peer)===t.deal.funder)||['Release receipt','Refund receipt','Help requested'].includes(t.status));}
  /** The buyer says the money is locked, but this device has not confirmed it. It asks for its share only after checking the money. */
  function checking(order:OrderView){const s=account()?.state();if(!order.escrowTradeId||s?.status!=='ready')return false;const t=matchingTrade(order,s);return !!t&&t.deal.beneficiary===s.ownerPubkey&&!['Release receipt','Refund receipt'].includes(t.status)&&locked(order)&&!(s.tradeSteps??[]).some(r=>r.mine&&r.step?.trade_id===t.id&&r.step?.action==='payout'&&r.step?.direction==='release');}
  /** What a protected payment still waits for from its escrow provider before anything can be locked. */
  function helper(order:OrderView):'awaited'|'declined'|undefined{
    const s=account()?.state(), t=order.escrowTradeId&&s?.status==='ready'?matchingTrade(order,s):undefined;
    if(!t||locked(order))return;
    const said=(action:string)=>Math.max(-1,...(s.tradeSteps??[]).filter(r=>r.step?.trade_id===t.id&&r.step.action===action&&(r.mine?s.ownerPubkey:r.peer)===t.deal.provider).map(r=>r.created_at??0)), approved=said('approve'), declined=said('decline');
    return declined>=0&&declined>=approved?'declined':approved<0?'awaited':undefined;
  }
  /** What the two of them agreed to lock. */
  function amount(order:OrderView){const s=account()?.state(),t=order.escrowTradeId&&s?.status==='ready'?matchingTrade(order,s):undefined;return t?Number(t.deal.sats).toLocaleString()+' '+mintUnitLabel(t.deal.mint,t.deal.sats):'';}
  /** Another of this person's devices started or joined this trade, so paying and collecting happen there. */
  function elsewhere(order:OrderView){
    const s=account()?.state();if(!order.escrowTradeId||s?.status!=='ready')return false;
    if(!matchingTrade(order,s))return !!order.otherDevice;
    const own=(s.tradeSteps??[]).filter(r=>r.mine&&r.step?.trade_id===order.escrowTradeId);
    return own.some(r=>r.elsewhere)&&!own.some(r=>!r.elsewhere&&['invite','join'].includes(r.step.action));
  }
  /** The buyer let the money go, even if the seller has not collected it yet. */
  function released(order:OrderView){const s=account()?.state();if(!order.escrowTradeId||s?.status!=='ready')return false;const t=matchingTrade(order,s);return !!t&&(t.status==='Release receipt'||(s.tradeSteps??[]).some(r=>r.step?.trade_id===t.id&&r.step?.action==='cosign'&&r.step?.direction==='release'&&(r.mine?s.ownerPubkey:r.peer)===t.deal.funder));}
  /** The money goes back, or somebody asked for it or for help: nothing should be handed over now. What is already on its
   * way can still arrive, and its codes show whether it did. When the seller got the money the order goes on. */
  function stopped(order:OrderView){
    const now=trouble(order),left=order.status==='in-transit'&&order.fulfillment!=='pickup';
    return now==='refunded'||now==='returning'||!!now&&now!=='decided'&&!left;
  }
  /** What is wrong with a protected payment, as the order list and page say it. */
  function trouble(order:OrderView):OrderFacts['trouble'] {
    const s=account()?.state(), t=order.escrowTradeId&&s?.status==='ready'?matchingTrade(order,s):undefined;
    if(!t)return;
    if(t.status==='Refund receipt')return 'refunded';
    const rows=(s.tradeSteps??[]).filter(r=>r.step?.trade_id===t.id), at=(action:string,mine?:boolean)=>rows.filter(r=>r.step.action===action&&(mine===undefined||r.mine===mine)).map(r=>r.created_at);
    /** Who signed for the money to go one way, once the person who gets it had asked for it. */
    const did=(who:string,action:string,direction?:string)=>rows.some(r=>r.step.action===action&&(!direction||r.step.direction===direction)&&(r.mine?s.ownerPubkey:r.peer)===who);
    const {funder,beneficiary,provider}=t.deal, asked=did(funder,'dispute')||did(beneficiary,'dispute');
    const signed=(direction:string,payee:string,other:string)=>!did(payee,'payout',direction)?'':did(other,'cosign',direction)?'other':asked&&did(provider,'cosign',direction)?'provider':'';
    const paid=signed('release',beneficiary,funder);
    if(!paid&&t.status!=='Release receipt'&&signed('refund',funder,beneficiary))return 'returning';
    if(paid==='provider')return 'decided';
    if(t.status==='Help requested')return Math.max(-1,...at('comment',true))>=Math.min(...at('dispute'))?'wait':'tell';
    if(!released(order)&&rows.some(r=>r.step.action==='return'&&(r.mine?s.ownerPubkey:r.peer)===t.deal.funder))return 'return';
  }
  /** The seller gave the money back though nobody had asked for it or for help: they cancelled. */
  function givenBack(order:OrderView){
    const s=account()?.state(), t=order.escrowTradeId&&s?.status==='ready'?matchingTrade(order,s):undefined;
    if(!t)return false;
    const rows=(s.tradeSteps??[]).filter(r=>r.step?.trade_id===t.id);
    return rows.some(r=>r.step.action==='cosign'&&r.step.direction==='refund'&&(r.mine?s.ownerPubkey:r.peer)===t.deal.beneficiary)&&!rows.some(r=>['return','dispute'].includes(r.step.action));
  }
  /** The escrow provider signed for the money to go back, once somebody had asked for help. */
  function decidedBack(order:OrderView){
    const s=account()?.state(), t=order.escrowTradeId&&s?.status==='ready'?matchingTrade(order,s):undefined;
    if(!t)return false;
    const {funder,beneficiary,provider}=t.deal, did=(who:string,action:string)=>(s.tradeSteps??[]).some(r=>r.step?.trade_id===t.id&&r.step.action===action&&(action==='dispute'||r.step.direction==='refund')&&(r.mine?s.ownerPubkey:r.peer)===who);
    return did(funder,'payout')&&did(provider,'cosign')&&!did(beneficiary,'cosign')&&(did(funder,'dispute')||did(beneficiary,'dispute'));
  }
  function matchingTrade(order:OrderView,state){
    listedTrades(state.tradeSteps,state.ownerPubkey);
    const t=order.escrowTradeId?cachedById.get(order.escrowTradeId):undefined;
    return t&&t.deal.order_id===order.id&&
      t.deal.provider===order.escrowProvider&&t.deal.seller===order.seller&&t.deal.buyer===order.buyer&&
      t.deal.listing_id===order.items[0].id&&Number(t.deal.quantity)===order.items[0].quantity?t:undefined;
  }
  /** Sends an unpaid order again with somebody else to help, then cancels the first one. */
  async function another(id:string){
    const a=account(), current=()=>a.state().orders?.find(o=>o.id===id), order=current();
    if(!order||order.buyer!==a.state().ownerPubkey||locked(order)||['delivered','cancelled'].includes(order.status))return;
    let sent='';
    await open({listing_id:order.items[0].id,order:{quantity:order.items[0].quantity,note:order.note,fulfillment:order.fulfillment,...(order.deliverTo?{deliverTo:order.deliverTo}:{}),...(order.deliveryRequest?{deliveryRequest:order.deliveryRequest}:{}),choose:true,without:order.escrowProvider}},
      {linked:true,maker:order.seller,onOrder:next=>{
        if(sent)return;sent=next.id;
        const before=current();
        if(before&&!locked(before)&&!['delivered','cancelled'].includes(before.status))void a.messaging.updateOrder(id,{status:'cancelled'}).catch(()=>{});
      },onClose:()=>{if(sent)openOrder(sent);}});
  }
  /** The protected payment of an order, live on the order page. Returns a function that removes it. */
  function attach(host:HTMLElement,id:string):()=>void {
    const a=account();let stop:(()=>void)|undefined, shown='', gone=false;
    function sync(){
      if(gone)return;
      const s=a.state(), order:OrderView|undefined=s.orders?.find(o=>o.id===id), owner=s.ownerPubkey;
      if(isPreview()||s.status!=='ready'||!order?.escrowTradeId||![order.buyer,order.seller].includes(owner)){stop?.();stop=undefined;shown='';host.replaceChildren();return;}
      // Only the device that sent this order may finish sending it. Another one would order, and pay, twice.
      const trade=matchingTrade(order,s), away=!trade && elsewhere(order), resume=!trade && !away && owner===order.buyer && order.status!=='cancelled';
      const next=trade?'trade':resume?'resume':order.status==='cancelled'?'cancelled':away?'away':'waiting';
      if(next===shown)return;
      stop?.();stop=undefined;shown=next;host.replaceChildren();
      if(next==='cancelled')return;
      if(next==='away'){
        const other=owner===order.buyer?order.seller:order.buyer, box=node('section',undefined,'order-next');
        box.append(node('h3',owner===order.buyer?'You ordered this on another device':'You accepted this on another device'),
          node('p',owner===order.buyer?'Open Iris Market there to pay, release the money or get help. If it was paid, the money is still locked.':'Open Iris Market there to see whether the money is locked, and to collect it.','small muted'),
          node('p','Don’t have that device anymore? '+nameFor(other)+' and the escrow provider can still settle it together.','small muted'));
        const contact=node('button','Message escrow provider','button secondary');contact.type='button';contact.onclick=()=>void a.openChat(order.escrowProvider);
        const row=node('div',undefined,'order-actions');row.append(contact);box.append(row);host.append(box);return;
      }
      if(next==='waiting'){host.append(node('p','The payment details are on their way from the buyer.','small muted'));return;}
      const body=node('div',undefined,'esc-root esc-inline');host.append(body);
      stop=show(body,trade?{trade_id:trade.id}:{trade_id:order.escrowTradeId,listing_id:order.items[0].id,order:{quantity:order.items[0].quantity,note:order.note,deliveryRequest:order.deliveryRequest,fulfillment:order.fulfillment,deliverTo:order.deliverTo,provider:order.escrowProvider,resume:true}},
        {linked:true,inline:true,maker:order.seller,onAnother:()=>void another(order.id)},()=>{shown='';});
    }
    const listener=a.onState(sync);sync();
    return ()=>{gone=true;listener?.();stop?.();host.replaceChildren();};
  }
  /** The suggested provider for buying this listing, if there is one. */
  function suggestedProvider(listing:any){
    const provider=defaultEscrowProvider(), owner=account()?.state().ownerPubkey;
    return provider && provider.profile!==owner && provider.profile!==listing?.author ? provider : null;
  }
  const total=(listing:any,order:{quantity?:number;fulfillment?:Fulfillment})=>protocol.orderCost(described(listing),order).sats;
  /** Sends the order with the suggested provider in one step. The same `id` never creates a second order. */
  async function request(listing:any,order:Checkout,onOrder:(order:OrderView)=>void,id:string){
    const provider=suggestedProvider(listing), sats=total(listing,order);
    if(!provider||!sats)throw Error('Choose an escrow provider for this order.');
    const mint=protocol.mintFor({mints:knownMints(),...await forPaying()},listing,sats);if(!mint)throw Error(protocol.NO_MINT);
    let saved:OrderView|undefined;
    const {call,owner}=connect({listing_id:listing.id,trade_id:undefined,order:{...order,provider:provider.profile}},{maker:listing.author,linked:true,onOrder:value=>{saved=value;}});
    try{
      const current=await call('listing',{id:listing.id});
      await protocol.propose(call,owner,{id,listing:current,provider:provider.profile,mint,sats,order});
    }catch(error){if(!saved)throw error;} // The order page finishes an invitation that could not be sent yet.
    if(saved)onOrder(saved);
  }
  /** Trades whose automatic steps may still be ahead, except those a page already looks after. */
  function unattended(){
    const s=account()?.state();if(isPreview()||s?.status!=='ready'||!s.canSend)return [];
    return listedTrades(s.tradeSteps,s.ownerPubkey).filter(t=>t.joined&&![...showing.values()].some(trade=>trade()===t.id)&&(!['Release receipt','Refund receipt','Declined'].includes(t.status)||
      // A payment that was cut off before may have gone through.
      t.status==='Declined'&&s.orders?.some(o=>o.id===t.deal.order_id&&o.buyer===s.ownerPubkey&&Date.now()/1000-o.updatedAt<2*86400)||
      // The money has settled it, and the order still has to say so.
      s.orders?.some(o=>o.id===t.deal.order_id&&!['delivered','cancelled'].includes(o.status)&&trouble(o)==='refunded'))).map(t=>t.id);
  }
  const links=new Map<string,Call>();
  const carry=protocol.tender((method,args)=>{
    const key=account().state().ownerPubkey+tending;
    let call=links.get(key);if(!call)links.set(key,call=connect({trade_id:tending},{linked:true}).call);
    return call(method,args);
  });
  let tending='', carrying=false, soon:ReturnType<typeof setTimeout>|undefined, last='';
  /** Takes the steps that need no decision for every open trade, whichever page is showing. */
  async function tend(){
    if(carrying)return;carrying=true;
    try{for(const id of unattended()){tending=id;await carry(account().state().ownerPubkey,[id]);}}
    finally{carrying=false;}
  }
  /** Call when account data changes; repeats now and then, because connections come back quietly. */
  function schedule(){
    const s=account()?.state(), ids=unattended();
    const mark=ids.length?[s.ownerPubkey,s.tradeSteps?.length,...ids,...(s.orders??[]).filter(o=>o.escrowTradeId).map(o=>o.status)].join():'';
    if(!ids.length||mark===last)return;last=mark;
    clearTimeout(soon);soon=setTimeout(()=>void tend().then(schedule),1500);
  }
  const tendInterval=setInterval(()=>{if(!document.hidden&&unattended().length)void tend();},60000);
  (tendInterval as unknown as {unref?:()=>void}).unref?.();
  const destroy=()=>{
    clearInterval(tendInterval);clearTimeout(soon);soon=undefined;
    if(typeof window!=='undefined')window.removeEventListener('offer-escrow-services',offerServices);
  };
  if(typeof window!=='undefined')window.addEventListener('pagehide',destroy,{once:true});
  /** Provider jobs waiting on this person: new invitations and requests for help. */
  const attention=()=>providerJobs().filter(t=>t.status==='Help requested'||!t.joined&&!past(t.status)).length;
  return {schedule,inbox,waiting,jobs,attention,amount,helper,locked,elsewhere,checking,released,stopped,trouble,givenBack,decidedBack,showJobs:()=>providerJobs().length>0||enabled()&&!defaultEscrowProvider(),attach,suggestedProvider,total,request,newId:()=>protocol.uid(),destroy,
    canCheckout:(l:any)=>enabled() && offersOrderEscrow(l) && l.author!==account()?.state().ownerPubkey,
    enableCheckout:(listing:any)=>{
      const state=account()?.state();
      if(isPreview() || state?.status!=='ready' || listing.author===state.ownerPubkey || !offersOrderEscrow(listing))throw Error('Choose an available offer from another seller.');
      saveMarketplaceTool('escrow',true,state.ownerPubkey);
      window.dispatchEvent(new Event('market-tools-change'));
    },
    checkout:(l:any,order:Checkout,onOrder:(order:OrderView)=>void)=>open({listing_id:l.id,order},{maker:l.author,onOrder}),
    entry:(l:any)=>enabled()&&l.escrow&&(l.side==='request'||l.escrow.trade==='bitcoin_fiat')&&l.author!==account()?.state().ownerPubkey?arrange(l):null,
    refresh:()=>[...showing.keys()].forEach(view=>view.refresh())};
}
