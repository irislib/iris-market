import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { setLoadingStatus } from './loading-status.ts';
import {quoteAmount} from './bitcoin-orders.ts';
import {createBitcoinOrderFeed,wantsBitcoinOrderSearch} from './bitcoin-order-feed.ts';
import {fiatQuoteLabel} from './escrow-offer.ts';
import {marketplaceToolEnabled} from './marketplace-tools.ts';
import {orderContext,listingContext} from './message-context.ts';
import {matchesLiteralSearch,listingMatchesLiteralSearch} from './lexical-search.ts'
import {isTransportService} from './transport-type.ts'
import {droppedTrips} from './dropped-trips.ts'
import { npubEncode } from 'nostr-tools/nip19';
import { parseMarketRoute, searchURL, listingURL, profileURL, pageURL } from './routes.ts';
import { HOME_META, MARKET_DESCRIPTION, NOINDEX_FOLLOW_ROBOTS, NOINDEX_ROBOTS, applyPageMeta, buildListingPageMeta, buildProfilePageMeta } from './seo.ts';
import { dismissOnBackdrop } from './surface.ts';
import { follow, type Retention } from './messaging/retention.ts';
import { translationSettings } from './translation.ts';
import {translateListingTitle} from './translation-content.ts';
import { byId, element as domElement } from './dom.ts';
import { MarketRelayClient, DEFAULT_RELAYS, validateRelays, parseEvent, applyEvent, type MarketListing } from './market.ts';
import { setupTheme } from './theme.ts';
import { setupHeaderMenu, setupStickyHeader } from './menu.ts';
import { COUNTRY_CODES, createShippingResolver, matchesShippingDestination } from './shipping.ts';
import { createSocialRootController } from './social-root.ts';
import { keepCurrent, registerPwa } from './pwa.ts';
import { unsaved, watchMissingParts } from './missing-part.ts';
import { getPublicRuntime, closePublicRuntimes } from './nostr-runtime.ts';
import { usesDefaultPublicRelays, privateRelaySelection } from './public-relays.ts';
import { art } from './art.ts';
import {createForYouEmptyGate,loadHomeFeed,saveHomeFeed} from './home-feed.ts';
import {createSearchDiscovery} from './search-discovery.ts';
import { relatedSearchLabels } from './seen-tags.ts';
import { rankListings } from './ranking.ts';
import { createHomeLinearStore, formatPersonalHomeStatus } from './home-linear-store.ts';
import {setupUserLocation} from './user-location.ts';
import { createRelationshipBadge } from './relationship-badge.ts';
import { DEFAULT_SOCIAL_GRAPH_ROOT, loadCurationContext, watchListingNetwork } from './profiles.ts';
import {setupLocationInputs} from './location-filter-ui.ts';
import {listingMatchesNearby,nearbyViewport,NEARBY_LABEL,type NearbyPoint} from './location-filter.ts';
import {decodeGeohash,locationHash,geohashQueryForViewport} from './map/geohash.ts';
import { listingEnquiry } from './listing-actions.ts';
import { justPosted, setupListingGrid } from './listing-grid.ts';
import { createHiddenListings, wantsPhotos, installListingMenus } from './listing-visibility.ts';
import { collapseListingVariations, listingVariationChoices } from './listing-variations.ts';
import { readImageSettings, saveImageSettings, createStaticImage } from './media.ts';
import { createBasket } from './basket.ts';
import type { OrderListing } from './order-types.ts';
import { setupRates, formatPrice, formatRateTime, sortByPrice, formatWalletAmount, initialCurrency, convert, CURRENCIES } from './currency.ts';
import { setupPeople, createUserRow, nameFor, resetPeople, refreshPeople } from './people.ts';
import { flushSync, mount } from 'svelte';
import App from './shell/App.svelte';
import { createCard, disposeCard, type CardContext } from './listing-card/card.ts';

// Everything below finds the shell by id, so render it first.
mount(App, { target: document.body });
flushSync();
setupTheme();
// Keeps the page still when a field gets focus on an iPhone; pinching still zooms.
if (/iPhone|iPad/.test(navigator.userAgent)) document.querySelector('meta[name=viewport]')?.setAttribute('content', 'width=device-width,initial-scale=1,maximum-scale=1');
setupHeaderMenu();
function scheduleAfterLoadIdle(task: () => void, timeout = 5000, fallbackMs = 1500): () => void {
  let cancelled = false;
  let idleId: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    if (cancelled) return;
    const win = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    if (typeof win.requestIdleCallback === 'function') {
      idleId = win.requestIdleCallback(() => { idleId = undefined; if (!cancelled) task(); }, { timeout });
    } else {
      timer = setTimeout(() => { timer = undefined; if (!cancelled) task(); }, fallbackMs);
    }
  };
  if (document.readyState === 'complete') run();
  else {
    window.addEventListener('load', run, { once: true });
    return () => {
      cancelled = true;
      window.removeEventListener('load', run);
      if (idleId !== undefined) (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(idleId);
      clearTimeout(timer);
    };
  }
  return () => {
    cancelled = true;
    if (idleId !== undefined) (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(idleId);
    clearTimeout(timer);
  };
}
const cancelPwaRegister = scheduleAfterLoadIdle(() => { void registerPwa(); });
// An invitation or a sign-in link is under way while the address has something after #.
keepCurrent({reload:()=>location.reload(),busy:unsaved,browsing:()=>['home','search','saved','profile','listing'].includes(currentRoute.type)&&!preview&&location.hash.length<2});
function missingPartNote(text,...rest){
  document.querySelector('.missing-part')?.remove();const note=document.createElement('div');
  note.className='toast missing-part';note.setAttribute('role','status');note.append(text,...rest);document.body.append(note);
}
watchMissingParts({reload:()=>location.reload(),wait:pressed=>missingPartNote(`You’re offline. This page loads when you’re back online.${pressed?' Then press again.':''}`),ask:()=>{
  const again=document.createElement('button');
  again.type='button';again.textContent='Reload';again.onclick=()=>{again.disabled=true;location.reload();};
  missingPartNote('Part of the page didn’t load.',again);
}});
const $=byId;
const bitcoinOrders=createBitcoinOrderFeed(()=>{scheduleRender();showShared()});
const params=new URLSearchParams(location.search);
let preview=params.get('preview')==='1', side='offer', savedOnly=false, listings=[], client;
let detailReviews:ReturnType<typeof import('./product-reviews-ui.ts').setupProductReviews>|ReturnType<typeof import('./product-reviews-ui.ts').setupAuthorReviews>|undefined, detailReviewsKey='';
/** Reading and writing what people say about each other, on a profile and on a listing that is all about the person. */
const personReviews:Pick<import('./reviews/profile.svelte.ts').ReviewPanelOptions,'query'|'subscribe'|'getAccount'|'publish'|'onSignIn'>={
  query:(filters,options)=>getPublicRuntime(relays).query(filters,options),subscribe:(filters,handlers)=>getPublicRuntime(relays).subscribe(filters,handlers),
  getAccount:()=>({owner:accountUI?.state().ownerPubkey,canSign:!!accountUI?.state().canSign,pending:accountUI?.state().pendingReviews}),
  publish:async draft=>(await ensureAccountUI()).messaging.publishEvent(draft),onSignIn:()=>void ensureAccountUI().then(a=>a.showAccount({posting:true})),
};
function closeDetailReviews(){detailReviews?.destroy();detailReviews=undefined;detailReviewsKey='';}
let detailAreaPreview:ReturnType<typeof import('./service-area-ui.ts').setupServiceAreaPicker>|undefined,detailAreaKey='';
function closeDetailAreas(){void detailAreaPreview?.destroy();detailAreaPreview=undefined;detailAreaKey='';}
let renderListingPageFn:typeof import('./listing-page.ts').renderListingPage|undefined;
let reviewPanels:typeof import('./product-reviews-ui.ts')|undefined;
let setupServiceAreaPickerFn:typeof import('./service-area-ui.ts').setupServiceAreaPicker|undefined;
let detailTicket=0, startGeneration=0;
let toastTimer, focusedListing=null, aiFilter:ReturnType<typeof import('./ai-ui.ts').setupAI>|undefined, aiCandidates=[], structuredOrderCount=0, submittedTextQuery='';
let detailRenderKey='', activeReadId='', stopListingRead:(()=>void)|null=null;
let variationAbort:AbortController|null=null;
const variationCache=new Map<string,MarketListing[]>();
function stopVariationRead(){variationAbort?.abort();variationAbort=null;}
function variationGroupId(l:Pick<MarketListing,'id'|'isVariable'|'variationOf'>){return l.variationOf||(l.isVariable?l.id:null);}
function activeVariation(item:MarketListing,now=Date.now()/1000){return item.status==='active'&&(item.expiration===null||item.expiration>now);}
function findCachedVariation(id:string){for(const group of variationCache.values()){const match=group.find(item=>item.id===id&&activeVariation(item));if(match)return match;}return undefined;}
function ensureVariations(l:MarketListing){
  const groupId=variationGroupId(l);
  if(preview||!groupId||variationCache.has(groupId)||!/^[0-9a-f]{64}$/.test(l.author))return;
  stopVariationRead();
  const controller=new AbortController();variationAbort=controller;
  const activeRelays=relays;
  void getPublicRuntime(activeRelays).query([{kinds:[30402],authors:[l.author],'#a':[`30402:${groupId}`],limit:64}],{limit:64,deadline:Date.now()+5000,signal:controller.signal}).then(({events})=>{
    if(controller.signal.aborted||activeRelays!==relays)return;
    const winners=new Map<string,MarketListing>();
    for(const event of events){
      try{
        const item=parseEvent(event);
        if(item.author!==l.author||item.variationOf!==groupId)continue;
        const prev=winners.get(item.id);
        if(!prev||item.createdAt>prev.createdAt||item.createdAt===prev.createdAt&&item.eventId<prev.eventId)winners.set(item.id,item);
      }catch{/* Ignore malformed variation events. */}
    }
    if(variationCache.size>=32)variationCache.delete(variationCache.keys().next().value);
    variationCache.set(groupId,[...winners.values()]);
    if(currentRoute.type==='listing'&&focusedListing&&variationGroupId(focusedListing)===groupId)openDetail(focusedListing,false);
  }).catch(()=>{/* Variations already in feed remain usable. */}).finally(()=>{if(variationAbort===controller)variationAbort=null;});
}
function stopDetailRead(){stopListingRead?.();stopListingRead=null;activeReadId='';}
function activeViewer(){return accountUI?.state().ownerPubkey||null;}
const homeLinear=createHomeLinearStore({preview,onChange:()=>{refreshPersonalHomeUI();if(routeReady)scheduleRender();}});
const forYouEmptyGate=createForYouEmptyGate(()=>{if(routeReady)scheduleRender();});
function refreshPersonalHomeUI(){
  const enabled=homeLinear.enabled();
  const summary=homeLinear.summary(activeViewer());
  $('home-personal-enabled').checked=enabled;
  $('home-personal-status').textContent=formatPersonalHomeStatus(summary,enabled);
  $('home-personal-reset').hidden=!summary.hasData;
}
$('home-personal-enabled').onchange=()=>{homeLinear.setEnabled($('home-personal-enabled').checked);};
$('home-personal-reset').onclick=()=>{homeLinear.reset(activeViewer());toast('Learned taste reset');};
let userLocation:ReturnType<typeof setupUserLocation>;
const searchDiscovery=createSearchDiscovery({getClient:()=>client?.running?client:null,getAI:()=>aiFilter,planTopics:(query,tags,signal)=>import('./semantic-discovery.ts').then(m=>m.planTopicFilters(query,tags,signal)),onPlanChange:updateFilterSummary});
const load=(key,fallback)=>{try{return JSON.parse(localStorage.getItem(key))??fallback}catch{return fallback}};
const persist=(key,value)=>{try{localStorage.setItem(key,JSON.stringify(value))}catch{toast('Storage is unavailable')}};
const savedData=load('market-saved-'+(preview?'preview':'live'),[]);
const saved=new SvelteSet((Array.isArray(savedData)?savedData:[]).filter(x=>typeof x==='string').slice(0,1000));
const cardSignals=new SvelteMap<'price'|'hidden',number>([['price',0],['hidden',0]]);
function bumpCardSignal(kind:'price'|'hidden'){cardSignals.set(kind,(cardSignals.get(kind)||0)+1);}
type FeedAudience = 'network' | 'following' | 'everyone';
/** A list this short says that listings from outside someone's network are left out. */
const FEW_RESULTS = 8;
/** Whose listings to show; Home keeps the last choice. */
const AUDIENCE_KEY='market-audience-v1';
function savedAudience():FeedAudience{const saved=load(AUDIENCE_KEY,'network');return saved==='following'||saved==='everyone'?saved:'network';}
let feedAudience: FeedAudience = preview ? 'network' : savedAudience();
/** Set by the Orders nav button: open the tab holding unread updates instead of always Purchases. */
// Opening the page itself, like the badge, shows what waits first.
let ordersFromNav=true;
/** This browser's basket, per profile; each seller's group becomes one order request. */
const basket=createBasket(globalThis.localStorage,()=>accountUI?.state().ownerPubkey||'');
/** A map-area filter keeps its geohash in the background and shows these words instead. */
const MAP_AREA_LABEL='Area chosen on the map';
let feedTags=[], feedAuthors=null, locationFilter=decodeGeohash(params.get('g'))?'#'+params.get('g').toLowerCase():'', shipsTo='';
let photoFilter:boolean|null=null, photosGaveWay=false, mapVisible=false;
const hiddenListings=createHiddenListings({getItem:key=>localStorage.getItem(key),setItem:(key,value)=>localStorage.setItem(key,value)},'market-hidden-'+(preview?'preview':'live'));
const stopListingMenus=installListingMenus();
window.addEventListener('pagehide',stopListingMenus);
function photosOnly(){return wantsPhotos(photoFilter??(photosGaveWay?false:null),{preview,saved:savedOnly,map:mapVisible,query:aiFilter?.enabled()?aiFilter.query?.()||'':submittedTextQuery,side,location:locationFilter,shipsTo,tags:feedTags,authors:feedAuthors,network:feedAudience==='following'});}
function refreshHiddenCount(){$('hidden-count').textContent=hiddenListings.count()?`${hiddenListings.count()} hidden`:'No hidden listings';$('restore-hidden').disabled=!hiddenListings.count();}
function toggleHidden(listing){try{gridUI.pin();if(hiddenListings.has(listing.id)){hiddenListings.show(listing.id);toast('Listing restored');}else{hiddenListings.hide(listing.id);homeLinear.recordHide(activeViewer(),listing);toast('Listing hidden');}bumpCardSignal('hidden');render();refreshProfileListings();refreshHiddenCount();}catch(error){toast(error.message||'Could not save this preference.');}}
let nearbyFilter:NearbyPoint|null=null;
const locationInputs=setupLocationInputs({shipsTo:$('ships-to'),shipsButton:$('ships-to-locate'),location:$('location'),nearButton:$('location-locate'),error:$('filter-error'),dialog:$('filters-dialog')});
let shippingResolver=createShippingResolver({query:(filters,options)=>getPublicRuntime(relays).query(filters,options)}),shippingRequest,shippingBusy=false,shippingFingerprint='';
const countryNames=new Intl.DisplayNames(undefined,{type:'region'});
const countryName=code=>countryNames.of(code)||code;
for(const code of [...COUNTRY_CODES].sort((a,b)=>countryName(a).localeCompare(countryName(b)))){const option=nodeOption(code,countryName(code));$('ships-to').append(option);}
function nodeOption(value,label){const option=document.createElement('option');option.value=value;option.textContent=label;return option;}
function resetShipping(){shippingRequest?.abort();shippingRequest=null;shippingBusy=false;shippingFingerprint='';}
async function loadShippingDetails(){
  if(savedOnly||!shipsTo||preview||shippingBusy)return;
  const rows=listings.slice(0,1000),fingerprint=JSON.stringify([shipsTo,relays,rows.map(item=>item.eventId)]);if(fingerprint===shippingFingerprint)return;
  shippingFingerprint=fingerprint;const controller=new AbortController();shippingRequest=controller;shippingBusy=true;
  try{for(let page=0;page<16;page++){const result=await shippingResolver.load(rows,{signal:controller.signal});if(controller!==shippingRequest)return;render();if(!result.hasMore)break;}}
  catch(error){if(error.name!=='AbortError')toast('Delivery details are unavailable. Try refreshing.');}
  finally{if(controller===shippingRequest){shippingRequest=null;shippingBusy=false;render();}}
}
let refreshProfileListings=()=>{};
const desktopSearchQuery=window.matchMedia('(min-width:900px)');
const searchRow=document.querySelector<HTMLElement>('.search-row'),searchAnchor=document.createComment('Search placement');
searchRow.before(searchAnchor);
function placeSearch() {
  if (desktopSearchQuery.matches && currentRoute.type === 'listing') {
    $('listing-page').prepend(searchRow);
  } else if (searchRow.previousSibling !== searchAnchor) {
    searchAnchor.after(searchRow);
  }
}
desktopSearchQuery.addEventListener('change',placeSearch);

let profiles:ReturnType<typeof import('./profile-ui.ts').setupProfiles>|undefined, mapUI:ReturnType<typeof import('./map-ui.ts').setupMap>|undefined, accountUI:ReturnType<typeof import('./account-ui.ts').setupAccount>|undefined, walletUI:ReturnType<typeof import('./wallet-ui.ts').setupWallet>|undefined, ordersUI:ReturnType<typeof import('./orders-ui.ts').setupOrders>|undefined, composerUI:ReturnType<typeof import('./composer.ts').setupComposer>|undefined, escrowTrade:ReturnType<typeof import('./escrow-trade-ui.ts').setupEscrowTrade>|undefined, detailClient, courierClient, courierListings=[], routeReady=false, currentRoute=parseMarketRoute(location.href), visibleResult=[], graphContext, graphAbort;
const stickyHeader=setupStickyHeader({canSearch:()=>['home','search','listing'].includes(currentRoute.type)});
let contextKey=load('market-graph-context',DEFAULT_SOCIAL_GRAPH_ROOT);
if(!/^[0-9a-f]{64}$/.test(contextKey||''))contextKey=DEFAULT_SOCIAL_GRAPH_ROOT;
const savedRelayChoice=load('market-relays',null);
let relays=savedRelayChoice??DEFAULT_RELAYS, hasSavedRelayChoice=savedRelayChoice!==null;
const usesDefaultRelays=usesDefaultPublicRelays;
try { relays=validateRelays(relays); } catch { relays=DEFAULT_RELAYS; hasSavedRelayChoice=false; }
const privateRelays=()=>privateRelaySelection(relays,hasSavedRelayChoice);
let useDiscoveryRelays=usesDefaultRelays(relays);
// Local browser acceptance can use an isolated relay; production URLs ignore it.
if(['127.0.0.1','localhost'].includes(location.hostname)&&params.has('test-relay')){try{const testRelay=new URL(params.get('test-relay'));if(testRelay.protocol==='ws:'&&['127.0.0.1','localhost'].includes(testRelay.hostname)){relays=validateRelays([testRelay.href]);hasSavedRelayChoice=true;useDiscoveryRelays=false;}}catch{}}
let graphLoading=true;
let listingNetwork: ReturnType<typeof watchListingNetwork>;
function selectListingNetwork() {
  listingNetwork?.close();
  if (!preview) listingNetwork = watchListingNetwork(contextKey, relays, scheduleRender);
}
selectListingNetwork();

const GUEST_NOTICES_HINT_KEY = 'market-guest-notices-v1';
function readGuestNoticeHint(): string | null { try { return localStorage.getItem(GUEST_NOTICES_HINT_KEY); } catch { return null; } }
function writeGuestNoticeHint(value: '0' | '1') { try { localStorage.setItem(GUEST_NOTICES_HINT_KEY, value); } catch {} }
function canNotifySellerInline(listing:(MarketListing & {externalOrder?:unknown})|undefined, isPrev:boolean, owner?:string) {
  return !isPrev && !!listing?.author && listing.rawEvent?.pubkey === listing.author
    && !listing.externalOrder && listing.side === 'offer' && listing.status === 'active'
    && (!listing.expiration || listing.expiration > Date.now()/1000) && listing.author !== owner;
}
let noticeControl:ReturnType<typeof import('./merchant-notice-ui.ts').sellerNoticeControl>|undefined, noticeKey:string|undefined, noticeViewer:string|undefined;
let noticeUiMod:typeof import('./merchant-notice-ui.ts')|undefined;
let noticeTransport:ReturnType<typeof import('./messaging/transport.ts').createPrivateTransport>|undefined;
let realGuestNotices:ReturnType<typeof import('./messaging/merchant-notice.ts').merchantNotices>|undefined;
let guestNoticesPromise:Promise<ReturnType<typeof import('./messaging/merchant-notice.ts').merchantNotices>>|null=null;
function ensureGuestNotices() {
  if (realGuestNotices) return Promise.resolve(realGuestNotices);
  if (guestNoticesPromise) return guestNoticesPromise;
  guestNoticesPromise = Promise.all([import('./messaging/merchant-notice.ts'), import('./messaging/transport.ts')]).then(([{merchantNotices}, {createPrivateTransport}]) => {
    noticeTransport = createPrivateTransport(privateRelays);
    realGuestNotices = merchantNotices({transport:noticeTransport,getRelays:privateRelays,
      onChange:(_,status)=>{if(status==='queued')writeGuestNoticeHint('1');if(status==='sent')void accountUI?.refreshGuestHistory().catch(()=>{});}});
    return realGuestNotices;
  }).catch(error => { guestNoticesPromise = null; throw error; });
  return guestNoticesPromise;
}
const guestNoticesProxy = {
  status: async (key: string) => (await ensureGuestNotices()).status(key),
  queue: async (key: string) => { writeGuestNoticeHint('1'); return (await ensureGuestNotices()).queue(key); },
  flush: async () => {
    if (readGuestNoticeHint() === '0') return;
    const service = await ensureGuestNotices();
    await service.flush();
    if (readGuestNoticeHint() !== '1') {
      const history = await service.guestHistory().catch(() => []);
      if (!history.length && readGuestNoticeHint() !== '1') writeGuestNoticeHint('0');
    }
  },
  guestHistory: async (policy?: Retention) => {
    if (!policy && readGuestNoticeHint() === '0') return [];
    if (policy) writeGuestNoticeHint('1');
    const rows = await (await ensureGuestNotices()).guestHistory(policy);
    if (!policy && !rows.length && readGuestNoticeHint() !== '1') writeGuestNoticeHint('0');
    return rows;
  },
  guestRetention: async () => {
    if (readGuestNoticeHint() === '0') return follow;
    return (await ensureGuestNotices()).guestRetention();
  },
};
async function currentNotices() {const acc = await ensureAccountUI(); await acc.restored; return acc.messaging.sellerNotices() ?? guestNoticesProxy;}
const notices={
  status:async(key:string)=>{const service=await currentNotices();return accountUI?.state().status==='locked'?'locked' as const:service.status(key);},
  queue:async(key:string)=>{const service=await currentNotices();if(accountUI?.state().status==='locked')throw Error('Unlock your profile first.');return service.queue(key);}
};
let cancelGuestNoticeIdle: (() => void) | undefined;
if (!preview) {
  const retry=()=>{
    if (readGuestNoticeHint() !== '0') void guestNoticesProxy.flush().catch(()=>{});
    void accountUI?.messaging.sellerNotices()?.flush().catch(()=>{});
  };
  cancelGuestNoticeIdle = scheduleAfterLoadIdle(retry, 4000, 1200);
  const timer = setInterval(retry,60000);
  window.addEventListener('online',retry);
  window.addEventListener('pagehide',()=>{cancelGuestNoticeIdle?.();clearInterval(timer);window.removeEventListener('online',retry);noticeTransport?.close();},{once:true});
}
let preferredCurrency=initialCurrency({saved:load('market-currency',null),locales:navigator.languages});
let rateService;
const priceFor=l=>formatPrice(l,{preferredCurrency,rates:rateService?.snapshot()});
const bitcoinQuote = listing => listing.externalOrder ? quoteAmount(listing.externalOrder) : listing.escrow?.trade === 'bitcoin_fiat' ? fiatQuoteLabel(listing.price, listing.currency) : undefined;
function priceNode(listing, className) {
  const quote = bitcoinQuote(listing);
  if (quote) return node('p', quote, className);
  const info = priceFor(listing), price = node('p', undefined, className);
  const detail = className === 'detail-price';
  price.append(node('span', info.primary));
  if (detail && info.original) price.append(node('small', info.original, 'original-price'));
  if (info.source) {
    const when = formatRateTime(info.updatedAt, info.stale);
    price.title = `${info.source} · ${info.stale ? 'Last known' : 'Retrieved'} ${when}`;
    if (detail) price.append(node('small', price.title, 'original-price'));
  }
  return price;
}

const node = domElement;
function toast(text){$('toast').textContent=text;$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,2500);}
function save(l) {
  if (saved.has(l.id)) saved.delete(l.id);
  else if (saved.size < 1000) saved.add(l.id);
  else return toast('Saved-listing limit reached');
  persist('market-saved-'+(preview?'preview':'live'), [...saved]);
  homeLinear.recordSave(activeViewer(), l, saved.has(l.id));
  $('saved-count').textContent = String(saved.size);
  if (currentRoute.type === 'saved') render();
}
function photo(l,className?:string,priority=false){return createStaticImage(l.imageUrl,{width:className==='detail-art'?900:480,className,alt:l.title||'Listing photo',fallback:art(l),...(priority?{loading:'eager' as const,fetchPriority:'high' as const}:{})});}
function internalLink(link,href,onClick){link.href=routeHref(href);link.onclick=event=>{if(event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;event.preventDefault();onClick();};}
const cardContext:CardContext={saved:id=>saved.has(id),hidden:id=>{cardSignals.get('hidden');return hiddenListings.has(id);},preview:()=>preview,href:l=>routeHref(listingURL(l.id,location.href)),open:l=>openDetail(l),save,toggleHidden,quote:bitcoinQuote,price:l=>{cardSignals.get('price');return priceFor(l);},photo:(l,priority)=>photo(l,undefined,priority),author:authorButton};
function card(l,index?:number){return createCard(l,cardContext,typeof index==='number'&&index<6);}
function authorButton(l){const href=/^[0-9a-f]{64}$/.test(l.author)?routeHref(profileURL(l.author,location.href)):undefined;return createUserRow(l.author,{className:'author-button',href,onClick:()=>openProfile(l.author)});}
function routeHref(href){const url=new URL(href);const hash=locationHash(locationFilter);if(hash&&['home','search'].includes(parseMarketRoute(url.href).type))url.searchParams.set('g',hash);if(preview)url.searchParams.set('preview','1');if(['127.0.0.1','localhost'].includes(location.hostname)&&params.has('test-relay'))url.searchParams.set('test-relay',params.get('test-relay'));return url.href;}
// Retain one browsing surface across listing and workspace navigation.
let retainedBrowse: {href:string; input:string; scroll:number}|null=null;
function rememberBrowse(){
  if(!['home','search','saved'].includes(currentRoute.type))return;
  gridUI.pin();
  retainedBrowse={href:location.href,input:$('search').value,scroll:window.scrollY};
}
function navigate(href,{activate=true,replace=false,preserveScroll=false}={}){href=routeHref(href);if(location.href===href){if(activate)activateRoute();return;}rememberBrowse();const returning=retainedBrowse?.href===href;history.replaceState({...history.state,marketScroll:window.scrollY},'',location.href);history[replace?'replaceState':'pushState']({marketInternal:true},'',href);currentRoute=parseMarketRoute(href);if(activate)activateRoute(returning);else frameRoute();if(!preserveScroll)window.scrollTo(0,returning?retainedBrowse?.scroll||0:0);}
function backToBrowse(){if(history.state?.marketInternal)history.back();else navigate(pageURL('',location.href));}
function syncOrderFeed(){const route=currentRoute;
  const interest=preview?'':route.type==='search'&&wantsBitcoinOrderSearch(route.query)?'search':route.type==='saved'&&[...saved].some(id=>id.startsWith('38383:'))?'saved':route.type==='listing'&&route.id.startsWith('38383:')?route.id:'';
  bitcoinOrders.sync(interest,relays,useDiscoveryRelays,saved);
}
let initialRouteFramed=false;
function syncRouteMeta(route:ReturnType<typeof parseMarketRoute>, coldLoad:boolean){
  const type=route.type;
  if(type==='home'){
    applyPageMeta(preview?{...HOME_META,robots:NOINDEX_ROBOTS,canonical:'',jsonLd:null}:HOME_META);
    return;
  }
  if(type==='listing'||type==='profile'){
    // Preserve worker-rendered <head> tags on cold load until live data arrives.
    if(!coldLoad)document.title=type==='profile'?'Profile · Iris Market':'Listing · Iris Market';
    else if(preview)applyPageMeta({title:type==='profile'?'Profile · Iris Market':'Listing · Iris Market',description:MARKET_DESCRIPTION,canonical:'',robots:NOINDEX_ROBOTS,ogType:'website',jsonLd:null});
    return;
  }
  if(type==='search'){
    const title=`${route.query} · Search · Iris Market`;
    applyPageMeta({title,description:MARKET_DESCRIPTION,canonical:'',robots:NOINDEX_FOLLOW_ROBOTS,ogType:'website',ogTitle:title,jsonLd:null});
    return;
  }
  const title=({saved:'Saved · Iris Market',post:'Post a listing · Iris Market',messages:'Messages · Iris Market',orders:'Orders · Iris Market',wallet:'Wallet · Iris Market',settings:'Settings · Iris Market',account:'Profile settings · Iris Market',courier:'Transport · Iris Market',missing:'Page not found · Iris Market'}[type]||'Iris Market');
  applyPageMeta({title,description:MARKET_DESCRIPTION,canonical:'',robots:NOINDEX_ROBOTS,ogType:'website',ogTitle:title,jsonLd:null});
}
function frameRoute(){$('main').classList.toggle('search-view',currentRoute.type==='search');syncOrderFeed();placeSearch();aiFilter?.viewChanged();const type=currentRoute.type;const coldLoad=!initialRouteFramed;initialRouteFramed=true;syncRouteMeta(currentRoute,coldLoad);const browsing=type==='home'||type==='search'||type==='saved';const skip=document.querySelector<HTMLAnchorElement>('.skip');skip.textContent='Skip to content';skip.href=browsing?'#main':type==='profile'?'#profile-page':['listing','missing'].includes(type)?'#listing-page':'#workspace-page';$('main').hidden=!browsing;$('listing-page').hidden=!['listing','missing'].includes(type);$('profile-page').hidden=type!=='profile';$('workspace-page').hidden=browsing||['listing','missing','profile'].includes(type);$('preferences-dialog').hidden=type!=='settings';if(type!=='profile')profiles?.close();if(type!=='account')accountUI?.hideAccount();if(type!=='messages')accountUI?.hideInbox();if(!['orders','courier'].includes(type))ordersUI?.hide();if(type!=='wallet')walletUI?.hide();if(type!=='post')composerUI?.hide({preservePending:type==='account'});if(type!=='listing'){detailTicket++;stopDetailRead();stopVariationRead();noticeKey=undefined;noticeControl=undefined;detailRenderKey='';closeDetailReviews();closeDetailAreas();focusedListing=null;detailClient?.close();detailClient=null;}if(type==='settings'){refreshPersonalHomeUI();void ensureAccountUI().then(a=>a.ensurePrivateMatches?.());}gridUI.setVisible(browsing&&!$('listings').hidden);for(const [id,active] of [['browse-tab',type==='home'||type==='search'],['saved-tab',type==='saved'],['orders-tab',['orders','courier'].includes(type)],['inbox-tab',type==='messages'],['wallet-tab',type==='wallet']] as const)$(id).classList.toggle('active',active);stickyHeader.sync();syncCourierFeed();}
function activateRoute(restoreBrowse=false){if(!routeReady)return;userLocation?.closeChooser();currentRoute=parseMarketRoute(location.href);frameRoute();const route=currentRoute;if(route.type==='home'||route.type==='saved'||route.type==='search'){if(restoreBrowse&&retainedBrowse?.href===location.href&&savedOnly===(route.type==='saved')){$('search').value=retainedBrowse.input;stickyHeader.syncSearch();render();return;}retainedBrowse=null;const switchingSaved=savedOnly!==(route.type==='saved');savedOnly=route.type==='saved';$('main').classList.toggle('saved-view',savedOnly);if(savedOnly&&mapVisible)void mapUI?.setVisible(false);if(switchingSaved)resetShipping();if(switchingSaved&&(feedTags.length||feedAuthors!==null||nearbyFilter))start();if(route.type==='search'){if(aiFilter)void aiFilter.submit(route.query);else{$('search').value=route.query;const headerInput=document.getElementById('header-search') as HTMLInputElement|null;if(headerInput)headerInput.value=route.query;submittedTextQuery=route.query;if(!preview&&readAiMode()!=='off')void ensureAI().then(ai=>{if(currentRoute.type==='search'&&currentRoute.query===route.query)void ai.submit(route.query);});}}else{$('search').value='';submittedTextQuery='';aiFilter?.stop();}stickyHeader.syncSearch();render();return;}if(route.type==='listing'){const found=bitcoinOrders.get(route.id)||listings.find(l=>l.id===route.id)||findCachedVariation(route.id)||focusedListing;if(found?.id===route.id)openDetail(found,false);else{closeDetailReviews();closeDetailAreas();focusedListing=null;$('detail-content').replaceChildren(node('h1','Listing'),node('p','This listing hasn’t arrived yet. You can keep browsing.','muted loading-state'));}if(!preview&&client?.targetId!==route.id&&detailClient?.targetId!==route.id){detailClient?.close();detailClient=new MarketRelayClient({relays,authors:[],targetId:route.id,maxRecords:8,onChange:rows=>{if(currentRoute.type==='listing'&&currentRoute.id===route.id){const value=rows.find(l=>l.id===route.id);if(value)openDetail(value,false);else if(detailClient?.records.has(route.id))unavailableListing();}}});detailClient.start();}return;}if(route.type==='profile'){void ensureProfiles().then(p=>{if(currentRoute.type==='profile'&&currentRoute.pubkey===route.pubkey)void p.open(route.pubkey,{navigate:false});});return;}if(route.type==='post'){void ensureComposerUI().then(c=>{if(currentRoute.type==='post')c.open();});return;}if(route.type==='wallet'){void ensureWalletUI().then(w=>{if(currentRoute.type==='wallet')void w.open();});return;}if(route.type==='messages'){const peer=route.pubkey;void ensureAccountUI().then(a=>{if(currentRoute.type==='messages'&&currentRoute.pubkey===peer){if(peer)void a.openChat(peer);else a.showMessages();}});return;}if(route.type==='account'){void ensureAccountUI().then(a=>{if(currentRoute.type==='account')a.showAccount();});return;}if(route.type==='courier'){void ensureOrdersUI().then(o=>{if(currentRoute.type==='courier')o.open(undefined,'deliveries');});return;}if(route.type==='orders'){const preferUnread=ordersFromNav;ordersFromNav=false;const orderId=route.id;void ensureOrdersUI().then(o=>{if(currentRoute.type==='orders'&&currentRoute.id===orderId){orderId==='escrow'?o.open(undefined,'escrow'):o.open(orderId,orderId||preferUnread?undefined:'purchases');}});return;}if(route.type==='missing')$('detail-content').replaceChildren(node('h1','Page not found'),node('p','Check the link or return to Home.','muted'));}
function pageOpened(href){if(!routeReady)return;navigate(href,{activate:false});}
function unreadNav(id,count){const button=$(id);let dot=button.querySelector('.nav-unread');if(!dot){dot=node('span',undefined,'nav-unread');dot.setAttribute('aria-hidden','true');button.append(dot);}dot.hidden=count===0;if(id==='orders-tab'){dot.classList.add('nav-unread-count');dot.textContent=count>99?'99+':String(count);}button.setAttribute('aria-label',`${id==='inbox-tab'?'Messages':'Orders'}${count?`, ${count} ${id==='orders-tab'?'waiting':'unread'}`:''}`);}
/** Somebody who has to find another courier or driver looks among everyone, without changing their choice for other searches. */
let anyoneFor='';
const audienceNow=():FeedAudience=>anyoneFor&&currentRoute.type==='search'&&currentRoute.query===anyoneFor?'everyone':feedAudience;
function inFeedNetwork(author: string) {
  if (audienceNow() === 'everyone') return true;
  if (preview) return feedAudience !== 'following';
  const distance = listingNetwork.distance(author);
  if (feedAudience === 'following') return distance === 1;
  return distance !== null || author === accountUI?.state().ownerPubkey;
}
function submittedSearch(){return (aiFilter?.enabled()?aiFilter.query()||'':submittedTextQuery).trim().slice(0,300);}
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  queueMicrotask(() => { renderQueued = false; render(); });
}
function render(){renderQueued=false;client?.setBuying(!savedOnly&&side==='request'&&['home','search'].includes(currentRoute.type));void loadShippingDetails();const aiEnabled=!!aiFilter?.enabled(),submitted=submittedSearch();if(aiEnabled&&submitted)submittedTextQuery=submitted;const aiSelected=aiEnabled&&!aiFilter.showingAll();const activeQuery=currentRoute.type==='search'?currentRoute.query:submitted;const switchingQuery=activeQuery!==submitted;searchDiscovery.update(activeQuery,aiSelected?'expanded':'literal');updateFilterSummary();syncOrderFeed();
const orders=(savedOnly||currentRoute.type==='search')?bitcoinOrders.listings():[];
const inventory=switchingQuery?[]:[...listings,...orders];const shownInFeed=(l:typeof inventory[number])=>inFeedNetwork(l.author)&&!hiddenListings.has(l.id)&&!(l.variationOf&&hiddenListings.has(l.variationOf));
// The automatic photo default gives way when nothing has a photo, so the first page is never empty because of it.
const gaveWay=!!client?.running&&!client.pagination().initialLoading&&!(audienceNow()!=='everyone'&&graphLoading)&&!inventory.some(l=>!!l.imageUrl&&(side==='all'||l.side===side)&&shownInFeed(l));
if(gaveWay!==photosGaveWay){photosGaveWay=gaveWay;updateFilterSummary();}
let result=savedOnly?inventory.filter(l=>saved.has(l.id)):inventory.filter(l=>shownInFeed(l)&&(!photosOnly()||!!l.imageUrl||photoFilter===null&&(l.externalOrder||l.escrow?.trade==='bitcoin_fiat'||isTransportService(l)||l.author===activeViewer()))).filter(l=>(feedAuthors===null||feedAuthors.includes(l.author))&&(!feedTags.length||feedTags.some(t=>(l.tags||[l.category]).includes(t)))).filter(l=>side==='all'||l.side===side);const query=activeQuery.trim().toLowerCase(),place=locationFilter.toLowerCase(),cell=locationHash(place);
if(!savedOnly)result=result.filter(l=>!l.externalOrder||matchesLiteralSearch(l.externalOrder.search,query));
const literalQuery=aiSelected?'':query;
if(!savedOnly&&(literalQuery||nearbyFilter||place||shipsTo))result=result.filter(l=>
  (!literalQuery||(l.externalOrder?matchesLiteralSearch(l.externalOrder.search,literalQuery):listingMatchesLiteralSearch(l,literalQuery)))
  &&(nearbyFilter?listingMatchesNearby(l,nearbyFilter):cell?mapVisible||l.originalTags?.some(t=>t[0]==='g'&&t.length===2&&decodeGeohash(t[1])?.geohash.startsWith(cell)):(l.location||'').toLowerCase().includes(place))
  &&(!shipsTo||matchesShippingDestination(shippingResolver.forListing(l),shipsTo)));
if(!savedOnly)result=collapseListingVariations(result);
if(!savedOnly&&$('sort').value==='price')result=sortByPrice(result,{preferredCurrency,rates:rateService?.snapshot()});
if(!savedOnly&&$('sort').value!=='price'){const relationFor=(key:string)=>graphContext?.rankRelationFor(key)||graphContext?.relationFor(key)||listingNetwork?.rankRelationFor(key);const isHomeFeed=currentRoute.type==='home'&&$('sort').value==='suggested'&&!query;if(isHomeFeed){const ownerOrders=accountUI?.state().orders;if(ownerOrders?.length)homeLinear.syncOrders(activeViewer(),ownerOrders,listings);homeLinear.sync({viewerPubkey:activeViewer(),visible:!mapVisible&&!document.hidden,listings:result,relationFor});}const personalScores=isHomeFeed?homeLinear.scores(activeViewer(),result,relationFor):undefined;result=rankListings(result,{sort:$('sort').value as 'suggested'|'social'|'newest',query,aiScoreFor:listing=>aiFilter?.scoreFor(listing),personalScoreFor:personalScores?.size?listing=>personalScores.get(listing.id):undefined,location:nearbyFilter||userLocation?.point(),relationFor});}if(query&&!savedOnly){/* Whoever just dropped a trip comes last when somebody looks for the next one, and nobody books themselves. */const self=accountUI?.state().ownerPubkey,last=new Set(droppedTrips(accountUI?.state().orders??[],self).people);if(self)last.add(self);if(last.size){const late=(l:any)=>last.has(l.author)&&isTransportService(l);result=[...result.filter(l=>!late(l)),...result.filter(late)];}}aiCandidates=savedOnly?[]:result.filter(l=>!l.externalOrder);structuredOrderCount=savedOnly?0:result.length-aiCandidates.length;if(!savedOnly)result=result.filter(l=>l.externalOrder||!aiFilter||aiFilter.isVisible(l));visibleResult=result;const forYou=!!aiFilter?.homeActive()&&!aiFilter.showingAll();const homeFeedPref=aiFilter?.homeFeed();const viewKey=JSON.stringify([preview,savedOnly,side,query,place,nearbyFilter,shipsTo,$('sort').value,feedTags,feedAuthors,audienceNow(),contextKey,Boolean(aiFilter?.showingAll()),currentRoute.type==='search'?aiSelected:false,homeFeedPref?.enabled??false,homeFeedPref?.prompt??'',photosOnly(),homeLinear.enabled(),homeLinear.resetCount()]);const forYouEmpty=!savedOnly&&currentRoute.type==='home'&&forYou&&!result.length;const showForYouEmpty=forYouEmptyGate.update(forYouEmpty,viewKey);if(['home','search','saved'].includes(currentRoute.type))gridUI.update(result,viewKey,(forYou&&currentRoute.type==='home'||currentRoute.type==='search')&&$('sort').value==='suggested');mapUI?.refresh();$('saved-count').textContent=String(saved.size);$('page-title').textContent=savedOnly?'Saved listings':query?'Search results':forYou?'For you':'Listings';$('result-count').textContent=!result.length&&((currentRoute.type==='search'&&gridUI.unresolved())||(forYouEmpty&&!showForYouEmpty))?'':result.length+' '+(result.length===1?'listing':'listings');
const orderSearch=currentRoute.type==='search'&&matchesLiteralSearch('bitcoin btc sats satoshis',query);
const orderState=bitcoinOrders.state(),notice=$('order-status');
notice.hidden=!orderSearch||orders.some(l=>l.side===side)||orderState==='ready'||preview;
$('order-status-text').textContent=orderState==='unavailable'?'Bitcoin order relays are unavailable.':orderState==='delayed'?'Waiting for Bitcoin order relays…':'Looking for Bitcoin orders…';
$('order-retry').hidden=orderState!=='unavailable'&&orderState!=='delayed';$('empty').hidden=result.length!==0||gridUI.ownsEmptyState()||!notice.hidden||!!aiFilter?.searching?.()||shippingBusy||(forYouEmpty&&!showForYouEmpty);const noBuyRequests=!savedOnly&&side==='request'&&!aiCandidates.length;$('empty-symbol').textContent=savedOnly?'♡':'⌕';$('empty-title').textContent=noBuyRequests?'No buy requests found':savedOnly?'No saved listings':aiFilter?.homeActive()?'No matches yet':query||place||shipsTo||side!=='offer'||feedAudience==='following'||feedTags.length?'No matches':'No listings yet';$('empty-description').textContent=noBuyRequests?(query||place||shipsTo||feedAudience==='following'||feedTags.length||photoFilter===true?'Try clearing your filters.':'Requests appear here when someone posts what they want to buy.'):savedOnly?'Tap a heart to save a listing.':aiFilter?.homeActive()?'Change your home preferences in Filters, or choose Show all.':query||place||shipsTo||side!=='offer'||feedAudience==='following'||feedTags.length?'Try another search or clear your filters.':'Refresh to check for new listings.';$('clear-filters').hidden=!(query||place||shipsTo||side!=='offer'||feedAudience==='following'||feedTags.length);const othersHidden=!savedOnly&&result.length<FEW_RESULTS&&!aiFilter?.homeActive()&&feedAudience!=='everyone'&&inventory.some(l=>!l.externalOrder&&(side==='all'||l.side===side)&&!hiddenListings.has(l.id)&&!inFeedNetwork(l.author)&&(!literalQuery||listingMatchesLiteralSearch(l,literalQuery)));const networkHidden=othersHidden&&!result.length;$('others-hidden').hidden=!othersHidden||networkHidden||mapVisible;const matchesText=(l:any)=>!literalQuery||listingMatchesLiteralSearch(l,literalQuery);const photosHidden=!savedOnly&&!result.length&&!aiFilter?.homeActive()&&photosOnly()&&inventory.some(l=>!l.imageUrl&&!l.externalOrder&&(side==='all'||l.side===side)&&!hiddenListings.has(l.id)&&inFeedNetwork(l.author)&&matchesText(l));$('show-without-photos').hidden=!photosHidden;$('show-everyone').hidden=!networkHidden||photosHidden;if(photosHidden){$('empty-title').textContent='No listings with photos';$('empty-description').textContent='There are listings without photos.';}else if(networkHidden)$('empty-description').textContent='Only showing listings from people in your network.';$('browse-tab').classList.toggle('active',currentRoute.type==='home'||currentRoute.type==='search');$('saved-tab').classList.toggle('active',currentRoute.type==='saved');aiFilter?.refresh();}
/** A listing total in whole sats at the current display rate, or null when no rate is usable. */
function satsTotal(price:unknown,currency:unknown,quantity=1){const total=Number(price)*quantity;if(!(total>0))return null;const code=String(currency).toUpperCase()==='TESTSAT'?'SATS':String(currency);const sats=convert(total,code,'SATS',rateService?.snapshot());return sats&&sats.amount>0?Math.ceil(sats.amount):null;}
const escrowWalletBridge={
  held:()=>ensureWalletUI().then(w=>w.held()),
  escrow:(request:Parameters<ReturnType<typeof import('./wallet-ui.ts').setupWallet>['escrow']>[0])=>ensureWalletUI().then(w=>w.escrow(request)),
  open:(add?:Parameters<ReturnType<typeof import('./wallet-ui.ts').setupWallet>['open']>[0])=>ensureWalletUI().then(w=>w.open(add)),
};
let escrowPromise:Promise<ReturnType<typeof import('./escrow-trade-ui.ts').setupEscrowTrade>>|null=null;
function ensureEscrowTrade(){
  if(escrowTrade)return Promise.resolve(escrowTrade);
  if(escrowPromise)return escrowPromise;
  escrowPromise=Promise.all([import('./escrow-trade-ui.ts'),ensureAccountUI()]).then(([{setupEscrowTrade},account])=>{
    const instance=setupEscrowTrade({onSeen:refreshBadges,openOrder:id=>void ensureOrdersUI().then(o=>o.open(id)),satsFor:(price,currency)=>satsTotal(price,currency),relays:()=>relays,inventory:()=>preview?[]:[...(client?.records.values()??[])],onOffer:draft=>void ensureComposerUI().then(c=>c.prefill(draft)),account:()=>account,wallet:()=>walletUI??escrowWalletBridge,isPreview:()=>preview,lookup:async (id,latest)=>{
      const known=client?.records.get(id)??detailClient?.records.get(id)??listings.find(l=>l.id===id);
      if(known&&!latest)return known;
      const parts=id.split(':');const kind=id.startsWith('38383:')?Number(parts.shift()):30402;
      const author=parts.shift(),identifier=parts.join(':');if(![30402,38383].includes(kind)||!/^[0-9a-f]{64}$/.test(author)||!identifier)return;
      const {events}=await getPublicRuntime(relays).query([{kinds:[kind],authors:[author],'#d':[identifier],...(kind===38383?{'#y':['iris-market']}:{})}],{limit:16,deadline:Date.now()+5000,cache:'network-only'});
      let winner=known, observed=false;
      for(const event of events){
        try{
          const listing=parseEvent(event);
          if(listing.id!==id)continue;
          observed=true;
          if(!winner||listing.createdAt>winner.createdAt||listing.createdAt===winner.createdAt&&listing.eventId<winner.eventId)winner=listing;
        }catch{ /* Ignore invalid relay records. */ }
      }
      if(latest&&!observed)throw Error('No relay could confirm this listing. Reconnect and retry.');
      return winner;
    }});
    escrowTrade=instance;
    refreshBadges();
    instance.schedule();
    return instance;
  }).catch(error=>{escrowPromise=null;throw error;});
  return escrowPromise;
}
const onOfferEscrow=()=>{if(!escrowTrade)void ensureEscrowTrade().then(()=>window.dispatchEvent(new Event('offer-escrow-services')));};
window.addEventListener('offer-escrow-services',onOfferEscrow);
function openDetail(l,update=true){if(update){focusedListing=l;navigate(listingURL(l.id,location.href));return;}focusedListing=l;const needListingPage=!renderListingPageFn;const needArea=!!l.serviceAreas&&!setupServiceAreaPickerFn;const needReviews=!preview&&!l.externalOrder&&!reviewPanels;const needEscrow=!preview&&marketplaceToolEnabled('escrow')&&!!l.escrow&&(l.side==='request'||l.escrow.trade==='bitcoin_fiat')&&l.author!==accountUI?.state().ownerPubkey&&!escrowTrade;const needNotice=canNotifySellerInline(l,preview,accountUI?.state().ownerPubkey)&&!noticeUiMod;if(needListingPage||needArea||needReviews||needEscrow||needNotice){const ticket=++detailTicket;if(!$('detail-content').childElementCount)$('detail-content').replaceChildren(node('h1',l.title||'Listing'),node('p','Loading listing…','muted loading-state'));void Promise.all([needListingPage?import('./listing-page.ts').then(m=>{renderListingPageFn=m.renderListingPage;}):null,needArea?import('./service-area-ui.ts').then(m=>{setupServiceAreaPickerFn=m.setupServiceAreaPicker;}):null,needReviews?import('./product-reviews-ui.ts').then(m=>{reviewPanels=m;}):null,needEscrow?ensureEscrowTrade():null,needNotice?import('./merchant-notice-ui.ts').then(m=>{noticeUiMod=m;}):null]).then(()=>{if(ticket===detailTicket&&currentRoute.type==='listing'&&focusedListing?.id===l.id)openDetail(l,false);}).catch(()=>{if(ticket===detailTicket&&currentRoute.type==='listing')$('detail-content').replaceChildren(node('h1',l.title||'Listing'),node('p','Could not load this listing view. Try refreshing.','muted'));});return;}if(activeReadId!==l.id){stopDetailRead();activeReadId=l.id;stopListingRead=homeLinear.startListingRead(activeViewer(),l);}const groupId=variationGroupId(l);if(groupId)ensureVariations(l);const variationPool=groupId?[...listings,...(variationCache.get(groupId)||[]).filter(item=>activeVariation(item))]:[];const variations=groupId?listingVariationChoices(l,variationPool):[];const renderKey=JSON.stringify([l.eventId||l.id,priceFor(l),readImageSettings(),accountUI?.state().ownerPubkey??accountUI?.state().status,marketplaceToolEnabled('escrow'),preview,variations.map(v=>v.listing.eventId||v.listing.id)]);if(detailRenderKey===renderKey&&$('detail-content').childElementCount)return;detailRenderKey=renderKey;const rawOpen=$('detail-content').querySelector<HTMLDetailsElement>('.listing-raw-event')?.open;const areaKey=l.serviceAreas?JSON.stringify(l.serviceAreas):'';if(areaKey!==detailAreaKey){closeDetailAreas();detailAreaKey=areaKey;if(l.serviceAreas)detailAreaPreview=setupServiceAreaPickerFn!({value:l.serviceAreas,readOnly:true});}const detail=renderListingPageFn!(l,{get saved(){return saved.has(l.id)},onSave:save,variations,onSelectVariation:value=>{focusedListing=value;navigate(listingURL(value.id,location.href),{replace:true,preserveScroll:true});},onBuy:value=>{const enquiry=listingEnquiry(value);if(value.side==='request'||value.escrow?.trade==='bitcoin_fiat'){homeLinear.recordEnquiry(activeViewer(),value);void ensureAccountUI().then(a=>a.openChat(value.author,{draft:enquiry.draft,context:listingContext(value.id)}));}else void ensureOrdersUI().then(o=>o.buy(value));},onAddToBasket:value=>{if(!basket.add(value as OrderListing)){toast('That seller’s basket is full.');return false;}homeLinear.recordBasket(activeViewer(),value);toast('Added to basket');ordersUI?.basketChanged?.();return true;},onViewBasket:()=>void ensureOrdersUI().then(o=>o.open(undefined,'purchases')),inBasket:basket.items().some(item=>item.listing.id===l.id),onMessage:value=>{homeLinear.recordEnquiry(activeViewer(),value);const enquiry=listingEnquiry(value);void ensureAccountUI().then(a=>a.openChat(value.author,{draft:enquiry.draft,context:listingContext(value.id)}));},onProfile:key=>openProfile(key),priceNode,priceText:value=>priceFor(value).primary,authorRow:authorButton,isPreview:preview,owner:accountUI?.state().ownerPubkey,onEdit:value=>void ensureComposerUI().then(c=>c.edit?.(value)),discoverable:author=>preview||contextKey===author||listingNetwork?.distance(author)!=null,onClose:value=>void ensureComposerUI().then(c=>c.close(value)),onToast:toast});if (noticeUiMod?.canNotifySeller(l,preview,accountUI?.state().ownerPubkey)) {
  if (noticeKey!==l.author || noticeViewer!==(accountUI?.state().ownerPubkey??accountUI?.state().status)) {noticeViewer=accountUI?.state().ownerPubkey??accountUI?.state().status;noticeKey=l.author;noticeControl=noticeUiMod.sellerNoticeControl(l.author,notices,()=>currentRoute.type==='listing' && focusedListing?.author===l.author && canNotifySellerInline(focusedListing,preview,accountUI?.state().ownerPubkey));}
  detail.querySelector('.detail-actions')?.after(noticeControl.root);
} else { noticeKey=undefined;noticeControl=undefined; }
const escrowEntry=escrowTrade?.entry(l);if(escrowEntry)detail.querySelector('.detail-actions')?.append(escrowEntry);if(detailAreaPreview){const media=detail.querySelector('.detail-media');if(!l.imageUrl&&media){media.classList.add('detail-area-media');media.replaceChildren(detailAreaPreview.element);}else detail.append(detailAreaPreview.element);}if(l.externalOrder)closeDetailReviews();else if(!preview){if(detailReviewsKey!==l.id){closeDetailReviews();detailReviewsKey=l.id;detailReviews=l.side==='request'||isTransportService(l)?reviewPanels!.setupAuthorReviews({target:l.author,onProfile:key=>openProfile(key),...personReviews}):reviewPanels!.setupProductReviews({listing:l,query:personReviews.query,subscribe:personReviews.subscribe,onProfile:key=>openProfile(key),canWrite:()=>{const s=accountUI?.state(),owner=s?.ownerPubkey;return s?.status==='ready'&&!!s.canSign&&!!owner&&owner!==l.author&&(s.orders??[]).some(o=>o.buyer===owner&&o.status==='delivered'&&o.items?.some(item=>item.id===l.id));},publish:async draft=>{const acc=await ensureAccountUI();const signed=await acc.messaging.signEvent(draft);await acc.messaging.publishSignedEvent(signed);return signed;}});}detail.append(detailReviews.element);void detailReviews.start();}$('detail-content').replaceChildren(detail);if(rawOpen){const raw=detail.querySelector<HTMLDetailsElement>('.listing-raw-event');if(raw)raw.open=true;}if(detailAreaPreview)void detailAreaPreview.show();applyPageMeta(buildListingPageMeta({id:l.id,author:l.author,title:l.title,description:l.description,price:l.price,currency:l.currency,location:l.location,category:l.category,imageUrl:l.imageUrl,side:l.side,expiration:l.expiration,sellerName:/^[0-9a-f]{64}$/.test(l.author)?nameFor(l.author):undefined,preview}));}
function start(paint = true){const runId=++startGeneration;searchDiscovery.reset();client?.close();aiFilter?.stop();listings=[];gridUI.reset();$('preview-note').hidden=!preview;$('mode-toggle').textContent=preview?'Live market':'Preview';$('refresh').disabled=preview;if(paint)render();if(preview){$('network-status').textContent='Preview';$('network-status').classList.remove('live');void import('./preview.json',{with:{type:'json'}}).then(({default:data})=>{if(runId!==startGeneration||!preview)return;listings=data;scheduleRender();showShared();});return;}try { client=new MarketRelayClient({relays,mapRelay:useDiscoveryRelays?'wss://relay.ditto.pub':undefined,browseDiscovery:true,tags:savedOnly?[]:feedTags,authors:savedOnly?null:feedAuthors,targetId:currentRoute.type==='listing'?currentRoute.id:undefined,onChange(data){listings=data;scheduleRender();showShared()},onPagination:()=>scheduleRender(),onStatus(status){$('network-status').textContent=status.state==='live'?`${status.connected} ${status.connected===1?'relay':'relays'}`:status.state==='offline'?'Relays unavailable':status.message||'Connecting…';$('network-status').classList.toggle('live',status.state==='live')}});client.setBuying(!savedOnly&&side==='request');client.start(); if(!savedOnly)client.setGeohashes(feedCells());mapUI?.refreshDiscovery(); } catch(error) { $('network-status').textContent='Connection unavailable'; toast(error.message); }}
function syncCourierFeed(){
  if(!['courier','orders'].includes(currentRoute.type)){courierClient?.close();courierClient=null;courierListings=[];return;}
  if(preview||courierClient)return;
  const active=new MarketRelayClient({relays,tags:['transport','courier','parcel','parcels','delivery','deliveries','passenger','ride'],
    onChange:rows=>{if(courierClient!==active)return;courierListings=rows;ordersUI?.refreshCourier();},
    onPagination:()=>ordersUI?.refreshCourier()});
  courierClient=active;
  for(const listing of client?.records.values()||[])active.acceptListing(listing);
  active.start();
}
function courierCard(listing){
  const row=node('article',undefined,'courier-gig'),head=node('div',undefined,'courier-gig-head'),link=node('a',listing.title,'courier-gig-title');
  internalLink(link,listingURL(listing.id,location.href),()=>openDetail(listing));head.append(link,priceNode(listing,'courier-gig-price'));
  row.append(head,node('p',listing.location||'Area not specified','small muted'));
  row.append(translateListingTitle(listing,link));
  if(listing.author)row.append(authorButton(listing));
  const view=node('a',listing.side==='request'?'View request':'View listing','text-button');internalLink(view,listingURL(listing.id,location.href),()=>openDetail(listing));row.append(view);return row;
}
function unavailableListing(){detailTicket++;stopDetailRead();noticeKey=undefined;noticeControl=undefined;detailRenderKey='';closeDetailReviews();closeDetailAreas();focusedListing=null;$('detail-content').replaceChildren(node('h1','Listing unavailable'),node('p','This listing is no longer available.','muted'));applyPageMeta({title:'Listing unavailable · Iris Market',description:MARKET_DESCRIPTION,canonical:'',robots:NOINDEX_ROBOTS,ogType:'website',ogTitle:'Listing unavailable · Iris Market',jsonLd:null});}
window.addEventListener('market-tools-change',()=>{if(currentRoute.type==='listing'&&focusedListing)openDetail(focusedListing,false);});
function showShared(){if(currentRoute.type!=='listing')return;const id=currentRoute.id;const record=client?.records.get(id);const l=bitcoinOrders.get(id)||listings.find(l=>l.id===id)||(record?.status==='active'&&(record.expiration===null||record.expiration>Date.now()/1000)?record:null);if(l)openDetail(l,false);else if(bitcoinOrders.known(id)||record||focusedListing?.expiration!==null&&focusedListing?.expiration<=Date.now()/1000)unavailableListing();}
$('sort').onchange=render;
for(const b of document.querySelectorAll<HTMLButtonElement>('[data-side]'))b.onclick=()=>{side=b.dataset.side;document.querySelectorAll<HTMLButtonElement>('[data-side]').forEach(x=>{x.classList.toggle('selected',x===b);x.setAttribute('aria-pressed',String(x===b))});render()};
function returnHome(){if(currentRoute.type==='home'&&window.scrollY>0){const reduced=typeof window.matchMedia==='function'&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;window.scrollTo({top:0,behavior:reduced?'auto':'smooth'});return;}gridUI.reset();navigate(pageURL('',location.href));}
const brandLink=document.querySelector<HTMLAnchorElement>('.header > .brand');if(brandLink)internalLink(brandLink,pageURL('',location.href),returnHome);
$('browse-tab').onclick=returnHome;$('saved-tab').onclick=()=>navigate(pageURL('saved',location.href));$('clear-filters').onclick=()=>{photoFilter=null;feedAudience='network';if(!preview)persist(AUDIENCE_KEY,feedAudience);feedTags=[];feedAuthors=null;locationFilter='';nearbyFilter=null;shipsTo='';syncAreaURL();resetShipping();updateFilterSummary();start();$('search').value='';stickyHeader.syncSearch();submittedTextQuery='';$('location').value='';document.querySelector<HTMLButtonElement>('[data-side="offer"]').click()};
$('mode-toggle').onclick=()=>{const u=new URL(location.href);u.searchParams.delete('listing');if(preview)u.searchParams.delete('preview');else u.searchParams.set('preview','1');location.assign(u)};
function syncViewMode(){
  const list=$('listings').classList.contains('list-layout');
  $('view-grid').setAttribute('aria-pressed',String(!mapVisible&&!list));
  $('view-list').setAttribute('aria-pressed',String(!mapVisible&&list));
  $('map-toggle').setAttribute('aria-pressed',String(mapVisible));
}
function setLayout(layout:string){
  const list=layout==='list';
  $('listings').classList.toggle('list-layout',list);
  syncViewMode();
}
setLayout(load('market-listing-layout','grid'));
$('view-grid').onclick=()=>{
  setLayout('grid');persist('market-listing-layout','grid');
  void mapUI?.setVisible(false);
};
$('view-list').onclick=()=>{
  setLayout('list');persist('market-listing-layout','list');
  void mapUI?.setVisible(false);
};
$('order-retry').onclick=()=>{bitcoinOrders.stop();render()};
$('refresh').onclick=()=>{bitcoinOrders.stop();resetShipping();shippingResolver.invalidate();gridUI.reset();client?.refresh();render()};
for(const d of document.querySelectorAll('dialog')){d.querySelector<HTMLButtonElement>('.dialog-close').onclick=()=>d.close();dismissOnBackdrop(d);}
$('listing-back').onclick=event=>{event.preventDefault();backToBrowse();};
$('workspace-page').append($('preferences-dialog'));$('preferences-dialog').querySelector<HTMLButtonElement>('.dialog-close').onclick=backToBrowse;
$('relay-settings').onclick=()=>{$('relay-input').value=relays.join('\n');$('relay-error').textContent='';$('relays-dialog').showModal()};
$('relay-form').onsubmit=e=>{e.preventDefault();const values=[...new Set($('relay-input').value.split('\n').map(x=>x.trim()).filter(Boolean))];if(!values.length||values.length>8)return $('relay-error').textContent='Choose between one and eight relays.';try{for(const raw of values){const u=new URL(raw);if(u.protocol!=='wss:'||u.username||u.password||u.hash||u.search)throw Error()}}catch{return $('relay-error').textContent='Use wss:// relay addresses without credentials.'}graphAbort?.abort();stopVariationRead();variationCache.clear();closePublicRuntimes();relays=values;selectListingNetwork();hasSavedRelayChoice=true;useDiscoveryRelays=usesDefaultRelays(relays);resetShipping();shippingResolver=createShippingResolver({query:(filters,options)=>getPublicRuntime(relays).query(filters,options)});resetPeople();persist('market-relays',relays);$('relays-dialog').close();start();loadGraph();void rateService?.refresh();if(accountUI?.state().status==='ready')void accountUI.messaging.reconnect().catch(error=>toast(error.message));};
document.addEventListener('keydown',e=>{if(e.key==='/'&&!['INPUT','TEXTAREA','SELECT'].includes(document.activeElement.tagName)&&!document.querySelector('dialog[open]')){const headerForm=$('header-search-form'),header=document.querySelector<HTMLElement>('body > .header');if(!headerForm.hidden&&!header?.classList.contains('header-hidden')){e.preventDefault();$('header-search').focus();return;}if(!$('main').hidden&&!$('main').classList.contains('saved-view')||desktopSearchQuery.matches&&currentRoute.type==='listing'){e.preventDefault();$('search').focus();}}});
function updateAudienceLabels(){
  const mine=accountUI?.state().ownerPubkey===contextKey;
  const name=contextKey===DEFAULT_SOCIAL_GRAPH_ROOT?'Sirius Business':nameFor(contextKey);
  $('audience').querySelector('option[value="network"]').textContent=mine?'My network':name+'’s network';
  $('audience').querySelector('option[value="following"]').textContent=mine?'People I follow':'People '+name+' follows';
}
const syncHomePrompt=()=>{$('home-prompt-fields').hidden=!$('home-feed-enabled').checked;};
$('home-feed-enabled').onchange=syncHomePrompt;
$('feed-filters').onclick=()=>{const home=aiFilter?aiFilter.homeFeed():loadHomeFeed(localStorage);$('home-feed-enabled').checked=home.enabled;syncHomePrompt();$('home-feed-prompt').value=home.prompt;$('has-photos').checked=photosOnly();$('location').value=locationFilter.startsWith('#')&&locationHash(locationFilter)?MAP_AREA_LABEL:locationFilter;locationInputs.restore(nearbyFilter);$('ships-to').value=shipsTo;$('tag-input').value=feedTags.join(', ');$('audience').value=feedAudience;$('filter-error').textContent='';$('filters-dialog').showModal();updateFilterSummary()};
function feedCells(mapCells:string[]=[]){const hash=locationHash(locationFilter);return mapCells.length?mapCells:hash?[hash]:nearbyFilter?geohashQueryForViewport(nearbyViewport(nearbyFilter)):[];}
function syncAreaURL(){if(!['home','search'].includes(currentRoute.type))return;const url=new URL(location.href),hash=locationHash(locationFilter);if(hash)url.searchParams.set('g',hash);else url.searchParams.delete('g');if(url.href!==location.href)history.replaceState(history.state,'',url);}
function updateFilterSummary(){
  const curated=!!aiFilter?.enabled()&&!aiFilter.showingAll()&&
    (currentRoute.type==='search'&&!!aiFilter.query()||currentRoute.type==='home'&&aiFilter.homeActive());
  const count=[photosOnly(),shipsTo,locationFilter||nearbyFilter,(!preview && audienceNow()!=='everyone')||feedAuthors!==null,curated].filter(Boolean).length+feedTags.length;
  const label='Filters ('+count+')';
  if($('feed-filters').textContent!==label)$('feed-filters').textContent=label;
  if(!$('filters-dialog').open)return;
  updateAudienceLabels();
  $('filter-ai-selection').hidden=!curated;
  const labels=!preview&&currentRoute.type==='search'&&curated&&
    client?.queryExpansion==='expanded'&&client.queryText===aiFilter.query()
    ? relatedSearchLabels(client.queryText,client.queryTags,client.queryExtraTerms) : [];
  const list=$('search-expansion-terms');
  if(labels.length!==list.children.length||labels.some((term,i)=>list.children[i].textContent!==term))
    list.replaceChildren(...labels.map(term=>node('li',term)));
  $('search-expansions').hidden=!labels.length;
}
$('show-without-photos').onclick=()=>{photoFilter=false;updateFilterSummary();render();};for(const button of ['show-everyone','show-everyone-too'] as const)$(button).onclick=()=>{feedAudience='everyone';persist(AUDIENCE_KEY,feedAudience);updateFilterSummary();render();};
$('reset-feed-filters').onclick=()=>{photoFilter=null;feedTags=[];feedAuthors=null;feedAudience='network';locationFilter='';nearbyFilter=null;shipsTo='';syncAreaURL();resetShipping();$('filters-dialog').close();updateFilterSummary();start()};
$('filter-form').onsubmit=e=>{
  e.preventDefault();
  const tags=[...new Set($('tag-input').value.split(',').map(t=>t.trim().replace(/^#/, '')).filter(Boolean))];
  if(tags.length>8||tags.some(t=>t.length>60))return $('filter-error').textContent='Use up to eight tags, each under 60 characters.';
  const oldHome=aiFilter?aiFilter.homeFeed():loadHomeFeed(localStorage);
  try{
    const home=saveHomeFeed(localStorage,{enabled:$('home-feed-enabled').checked,prompt:$('home-feed-prompt').value});
    if(home.enabled!==oldHome.enabled||home.prompt!==oldHome.prompt){
      if(aiFilter)aiFilter.setHomeFeed(home);
      else if(home.enabled&&!preview)void ensureAI();
    }
  }catch{return $('filter-error').textContent='Could not save home-feed preferences.';}
  const sourceChanged=JSON.stringify(tags)!==JSON.stringify(feedTags)||feedAuthors!==null;
  const previousNearby=JSON.stringify(nearbyFilter),previousHash=locationHash(locationFilter);
  if($('has-photos').checked!==photosOnly())photoFilter=$('has-photos').checked;
  nearbyFilter=locationInputs.pending();const typedLocation=$('location').value.trim();locationFilter=nearbyFilter?NEARBY_LABEL:typedLocation===MAP_AREA_LABEL&&locationHash(locationFilter)?locationFilter:typedLocation;
  shipsTo=$('ships-to').value;syncAreaURL();resetShipping();feedTags=tags;const audience=$('audience').value;
  feedAudience=audience==='following'||audience==='everyone'?audience:'network';feedAuthors=null;if(!preview)persist(AUDIENCE_KEY,feedAudience);
  $('filters-dialog').close();updateFilterSummary();
  if(sourceChanged){
    const query=currentRoute.type==='search'?currentRoute.query:'';
    start();
    if(query){
      if(aiFilter)void aiFilter.submit(query);
      else{submittedTextQuery=query;if(!preview&&readAiMode()!=='off')void ensureAI().then(ai=>{if(currentRoute.type==='search'&&currentRoute.query===query)void ai.submit(query);});}
    }
  }else{
    if(!preview&&(previousNearby!==JSON.stringify(nearbyFilter)||previousHash!==locationHash(locationFilter)))client?.setGeohashes(feedCells());
    render();
  }
};
async function loadGraph(){
  graphAbort?.abort();graphContext=null;graphLoading=true;graphAbort=new AbortController();
  $('graph-context').textContent=contextKey===DEFAULT_SOCIAL_GRAPH_ROOT?'Sirius Business network':nameFor(contextKey)+' network';
  if(preview){setLoadingStatus($('curation-status'),'Preview · social data stays offline');return;}
  if(routeReady){scheduleRender();refreshPeople();}
  setLoadingStatus($('curation-status'),'Loading public connections…',true);
  const active=graphAbort;
  try{const result=await loadCurationContext({relays,contextPubkey:contextKey,targetAuthors:listings.map(item=>item.author),signal:active.signal});if(active!==graphAbort)return;graphContext=result;rootChoice.observe(result);if(result.contextPubkey!==contextKey)return;setLoadingStatus($('curation-status'),result.coverage.rootLoaded?`${result.coverage.directFollows} follows · ${result.coverage.bootstrap?'snapshot + live updates':'partial network'}`:'Connections unavailable');scheduleRender();refreshPeople();}catch(error){if(error.name!=='AbortError')setLoadingStatus($('curation-status'),'Connections unavailable');}finally{if(active===graphAbort){graphLoading=false;scheduleRender();}}
}
const imageKey=():string=>{const s=readImageSettings();return `${s.useProxy?'1':'0'}\0${s.url}`;};
const listingCardKey=(l:any)=>`${l.eventId||l.id}\0${imageKey()}`;
const curatedGrid=()=>aiFilter?.enabled()&&(aiFilter.query()||aiFilter.homeActive())&&!aiFilter.showingAll();
const gridUI=setupListingGrid({grid:$('listings'),controls:$('grid-pagination'),button:$('load-more'),status:$('grid-progress'),onSettled:render,leads:l=>currentRoute.type==='home'&&!savedOnly&&justPosted(l,activeViewer()),makeCard:card,discardCard:disposeCard,
  cardKey:listingCardKey,
  olderState:()=>{
    const route=currentRoute, searching=route.type==='search';
    const pending={hasMore:false,loading:true,emptyPending:'Searching listings…'};
    if(searching && route.query!==submittedSearch())return pending;
    if(preview||savedOnly)return {hasMore:false};
    if(!client?.running)return searching?pending:{hasMore:false};
    const general=client.pagination(), curated=curatedGrid()?aiFilter.pagination(general.hasMore):null;
    const waitingInitial=general.initialLoading||(audienceNow()!=='everyone'&&graphLoading)||shippingBusy;
    if(!searching)return curated?{...curated,emptyLoading:waitingInitial||curated.loading,emptyPending:'Loading listings…'}:{...general,emptyLoading:waitingInitial,emptyPending:'Loading listings…'};
    const targeted=client.queryPagination();
    // Who is in the network only matters when somebody has a match that it may hide.
    const wanted=route.query.trim().toLowerCase();
    const waitingForNetwork=audienceNow()!=='everyone'&&graphLoading&&(!!aiFilter?.enabled()||listings.some(l=>!inFeedNetwork(l.author)&&listingMatchesLiteralSearch(l,wanted)));
    // One server that is down says nothing about what the others have looked through.
    const searchError=curated?.error||(targeted.answered?'':targeted.error);
    const expandable=client.canExpandSearchPage();
    const hasMore=curated?curated.hasMore:expandable||targeted.hasMore||general.hasMore;
    return {hasMore,retryable:hasMore,
      loading:targeted.loading||general.loading||curated?.loading,
      emptyLoading:general.initialLoading||waitingForNetwork||shippingBusy,
      paused:curated?.paused,error:searchError||(!targeted.answered&&!client.initialAnswered&&!general.initialLoading?'No response':''),
      incomplete:!hasMore&&(targeted.limited||general.limited)?'Search reached its listing limit. Try a more specific search.':'',
      emptyError:'Some listing sources didn’t finish.',emptyPending:'Searching listings…',emptyMore:'Search further'};
  },
  loadOlder:async()=>{
    try {
      if(curatedGrid())await aiFilter.loadMore();
      else if(currentRoute.type==='search'&&client?.queryText)await client.loadMoreSearchResults();
      else await client?.loadOlder();
    }catch{/* The feed keeps its retry state. */}finally{render()}
  }});
refreshHiddenCount();$('restore-hidden').onclick=()=>{try{hiddenListings.clear();bumpCardSignal('hidden');refreshHiddenCount();render();refreshProfileListings();toast('Listings restored');}catch{toast('Could not save this preference.');}};
$('your-location-settings').before(translationSettings());
const imageSettings=readImageSettings();$('image-proxy-enabled').checked=imageSettings.useProxy;$('image-proxy-url').value=imageSettings.url;
$('image-settings-form').onsubmit=e=>{e.preventDefault();try{saveImageSettings({...readImageSettings(),useProxy:$('image-proxy-enabled').checked,url:$('image-proxy-url').value});$('image-settings-error').textContent='';refreshPeople();render();if(focusedListing)openDetail(focusedListing,false);toast('Image settings saved')}catch(error){$('image-settings-error').textContent=error.message}};
setupPeople({getRelays:()=>relays,isPreview:()=>preview,relationshipFor:key=>graphContext?.relationFor(key),makeRelationshipBadge:createRelationshipBadge,onChange:()=>{updateFilterSummary();if(contextKey!==DEFAULT_SOCIAL_GRAPH_ROOT)$('graph-context').textContent=nameFor(contextKey)+' network'}});
function renderProfileListings(pubkey,host){
  const grid=node('div',undefined,'listing-grid'),empty=node('p','No listings yet.','muted profile-listings-empty');
  const controls=node('div',undefined,'grid-pagination'),button=node('button','Load more','button secondary'),status=node('span',undefined,'small muted');
  button.type='button';controls.append(button,status);host.replaceChildren(grid,empty,controls);
  let feed,disposed=false,rows=listings.filter(l=>l.author===pubkey);
  const update=()=>{if(disposed)return;const visible=collapseListingVariations(rows.filter(l=>!hiddenListings.has(l.id)&&!(l.variationOf&&hiddenListings.has(l.variationOf))));empty.hidden=visible.length>0;view.update(visible,pubkey)};
  const view=setupListingGrid({grid,controls,button,status,makeCard:card,discardCard:disposeCard,cardKey:listingCardKey,olderState:()=>feed?.pagination()||{hasMore:false},loadOlder:()=>feed?.loadOlder()});
  update();refreshProfileListings=update;
  if(!preview){
    const records=new Map<string,MarketListing>([...(client?.records?.entries()||[])].filter(([,l])=>l.author===pubkey));
    feed=new MarketRelayClient({relays,authors:[pubkey],records,maxRecords:500,onChange:data=>{rows=data;update()},onPagination:update});
    feed.start();
  }
  return()=>{disposed=true;feed?.close();view.dispose();if(refreshProfileListings===update)refreshProfileListings=()=>{};};
}
let setupCollectionPanelFn:typeof import('./collection-ui.ts').setupCollectionPanel|undefined;
function renderProfileCollections(author:string,host:HTMLElement){
  const panel=setupCollectionPanelFn!({author,host,preview,
    account:()=>{const state=accountUI?.messaging.state();return {owner:state?.ownerPubkey,canSign:!!state?.canSign,pending:state?.pendingCollections??[]};},
    onAccountChange:listener=>{let stop:(()=>void)|undefined;void ensureAccountUI().then(a=>{stop=a.onState(listener);});return()=>stop?.();},connectSigner:()=>void ensureAccountUI().then(a=>a.showAccount({posting:true})),
    listings:()=>client?.records.values()??[],loadLocalListings:()=>client?.offlineCache?.load()??Promise.resolve([]),
    cacheListing:event=>client?.offlineCache?.save(event),sellerName:nameFor,isSaved:id=>saved.has(id),isHidden:id=>hiddenListings.has(id),makeCard:card,
    query:(filters,options)=>getPublicRuntime(relays).query(filters,{...options,relays}),
    publish:async(draft,previousId)=>(await ensureAccountUI()).messaging.publishEvent(draft,previousId),
  });
  refreshProfileListings=panel.refresh;
  return ()=>{panel.close();if(refreshProfileListings===panel.refresh)refreshProfileListings=()=>{};};
}
const rootChoice=createSocialRootController({initialContext:contextKey,loadContext:(owner,{signal})=>loadCurationContext({relays,contextPubkey:owner,targetAuthors:listings.map(item=>item.author),signal}),onChange:selection=>{const changed=selection.root!==contextKey;contextKey=selection.root;if(changed)selectListingNetwork();if(selection.context){graphAbort?.abort();graphLoading=false;graphContext=selection.context;$('graph-context').textContent=nameFor(contextKey)+' network';scheduleRender();refreshPeople();}else if(changed)loadGraph();updateFilterSummary();}});
window.addEventListener('pagehide',()=>{rootChoice.dispose();listingNetwork?.close()});
let profilesPromise:Promise<ReturnType<typeof import('./profile-ui.ts').setupProfiles>>|null=null;
function ensureProfiles(){
  if(profiles)return Promise.resolve(profiles);
  if(profilesPromise)return profilesPromise;
  profilesPromise=Promise.all([import('./profile-ui.ts'),import('./collection-ui.ts')]).then(([{setupProfiles},{setupCollectionPanel}])=>{
    setupCollectionPanelFn=setupCollectionPanel;
    profiles=setupProfiles({page:$('profile-page'),onNavigate:key=>pageOpened(profileURL(key,location.href)),onProfileLoaded:(key,profile,settled)=>{if(currentRoute.type==='profile'&&currentRoute.pubkey===key&&(profile.metadataFound||settled))applyPageMeta(buildProfilePageMeta({pubkey:key,name:profile.metadataFound?profile.name:undefined,about:profile.about,pictureUrl:profile.pictureUrl,website:profile.website,preview}));},onClose:backToBrowse,getRelays:()=>relays,getContext:()=>contextKey,isPreview:()=>preview,onContextChange:key=>{persist('market-graph-context',key);rootChoice.selectContext(key)},onMessage:key=>void ensureAccountUI().then(a=>a.openChat(key).catch(error=>toast(error.message))),getOwner:()=>accountUI?.state().ownerPubkey,onEdit:()=>void ensureAccountUI().then(a=>a.showAccount()),renderListings:renderProfileListings,renderCollections:renderProfileCollections,
      queryReviews:personReviews.query,subscribeReviews:personReviews.subscribe,getReviewAccount:personReviews.getAccount,publishReview:personReviews.publish,onReviewSignIn:personReviews.onSignIn});
    return profiles;
  }).catch(error=>{profilesPromise=null;throw error;});
  return profilesPromise;
}
function openProfile(key:string){void ensureProfiles().then(p=>p.open(key));}
$('graph-context').onclick=()=>openProfile(contextKey);
// Escrow jobs count toward the Orders badge, and an invitation without an order toward Messages, so nobody misses one.
let ordersUnread=0,messagesUnread=0;
const awaitingLive=new Set<string>();
function liveMessage(){const owner=accountUI?.state().ownerPubkey;return !owner||preview||contextKey===owner||listingNetwork?.distance(owner)!=null?'Your listing is live':'Your listing is live. Share its link until people follow you.';}
function refreshBadges(){unreadNav('orders-tab',ordersUnread+(escrowTrade?.attention?.()??0));unreadNav('inbox-tab',messagesUnread+(escrowTrade?.waiting?.()??0));}
let cancelBackgroundOrdersIdle:(()=>void)|undefined;
let accountPromise:Promise<ReturnType<typeof import('./account-ui.ts').setupAccount>>|null=null;
function ensureAccountUI(){
  if(accountUI)return Promise.resolve(accountUI);
  if(accountPromise)return accountPromise;
  accountPromise=import('./account-ui.ts').then(({setupAccount})=>{
    const instance=setupAccount({onWallet:()=>navigate(pageURL('wallet',location.href)),wordsCoverMoney:()=>ensureWalletUI().then(wallet=>wallet.wordsCoverMoney()),guestNotices:guestNoticesProxy as unknown as ReturnType<typeof import('./messaging/merchant-notice.ts').merchantNotices>,getMatchListings:()=>preview?[]:listings,renderEscrowTrades:(host,peer,listing)=>{if(escrowTrade){escrowTrade.inbox(host,peer,listing);return;}if((accountUI?.state().tradeSteps?.length??0)>0)return ensureEscrowTrade().then(t=>{t.inbox(host,peer,listing);});},listingTitle:coordinate=>listings.find(item=>item.id===coordinate.replace(/^30402:/,''))?.title,accountPage:$('workspace-page'),onAccountPage:()=>pageOpened(pageURL('settings/profile',location.href)),onAccountClose:backToBrowse,messagePage:$('workspace-page'),onMessagePage:key=>pageOpened(pageURL('messages'+(key?'/'+npubEncode(key):''),location.href)),onMessageClose:backToBrowse,onLookFor:(token,orderId)=>ensureWalletUI().then(w=>w.lookFor(token,orderId)),isCodeUsed:async token=>!preview&&(await import('./wallet/sdk.ts')).codeUsed(token),onUnread:count=>{messagesUnread=count;refreshBadges();},getRelays:privateRelays,getPublicRelays:()=>relays,isPreview:()=>preview,onProfile:key=>openProfile(key),onOrder:id=>void ensureOrdersUI().then(o=>o.open(id)),onToken:token=>void ensureWalletUI().then(w=>w.openToken(token)),onIdentity:(key,status,previous,pending)=>{$('my-listings-menu').hidden=!key||preview;rootChoice.setIdentity(key||null,previous);if(key!==previous&&routeReady)scheduleRender();if(client){let changed=false;for(const event of pending)try{changed=applyEvent(client.records,event)||changed;if(courierClient)courierClient.acceptListing(parseEvent(event));}catch{}if(changed)client.emitChange();refreshPeople();}}});
    accountUI=instance;
    const onAccountState=()=>{
      profiles?.refreshReviews();
      const s=instance.state();
      if(s.ownerPubkey&&s.orders?.length)homeLinear.syncOrders(s.ownerPubkey,s.orders,listings);
      if(s.status==='ready'){
        const needOrders=(s.orders?.length??0)>0&&!ordersUI;
        const needEscrow=(s.tradeSteps?.length??0)>0&&!escrowTrade;
        if((needOrders||needEscrow)&&!cancelBackgroundOrdersIdle){
          // On Home/browse, defer loading Orders + Escrow UI chunks until idle so initial paint stays crisp.
          const load=()=> {
            cancelBackgroundOrdersIdle=undefined;
            if((instance.state().orders?.length??0)>0&&!ordersUI)void ensureOrdersUI();
            if((instance.state().tradeSteps?.length??0)>0&&!escrowTrade)void ensureEscrowTrade();
          };
          if(['orders','courier'].includes(currentRoute.type))load();
          else cancelBackgroundOrdersIdle=scheduleAfterLoadIdle(load, 2000, 400);
        }
      }
      if(currentRoute.type==='settings')refreshPersonalHomeUI();
      refreshBadges();
      escrowTrade?.schedule();
      walletUI?.accountChanged();
      if(awaitingLive.size&&s.status==='ready'){
        const pending=new Set((s.pendingListings||[]).map(event=>event.id));
        for(const id of [...awaitingLive])if(!pending.has(id)){awaitingLive.delete(id);toast(liveMessage());}
      }
    };
    instance.onState(onAccountState);
    onAccountState();
    return instance;
  }).catch(error=>{accountPromise=null;throw error;});
  return accountPromise;
}
$('account-button').onclick=()=>navigate(pageURL('settings/profile',location.href));
let composerPromise:Promise<ReturnType<typeof import('./composer.ts').setupComposer>>|null=null;
function ensureComposerUI(){
  if(composerUI)return Promise.resolve(composerUI);
  if(composerPromise)return composerPromise;
  composerPromise=Promise.all([import('./composer.ts'),ensureAccountUI()]).then(([{setupComposer},account])=>{
    composerUI=setupComposer({discoverable:()=>{const owner=account.state().ownerPubkey;return !owner||preview||contextKey===owner||listingNetwork?.distance(owner)!=null;},priceNode,page:$('workspace-page'),onNavigate:()=>pageOpened(pageURL('post',location.href)),onClose:backToBrowse,account,isPreview:()=>preview,defaultCurrency:()=>preferredCurrency,onPublished:(event,receipt,showSaved=false)=>{
      const listing=client?client.parseIncoming(event):parseEvent(event);
      client?.acceptListing(listing,true);
      if(showSaved&&currentRoute.type==='post'){
        focusedListing=listing;
        navigate(listingURL(listing.id,location.href),{replace:true});
      }
      client?.emitChange();
      courierClient?.acceptListing(listing);
      if(listing.status!=='active'){toast('Nobody can order it anymore.');return;}
      if(receipt?.accepted?.length)toast(liveMessage());else{awaitingLive.add(event.id);toast('Saved. Publishing your listing…');}
    }});
    $('post-button').onclick=()=>navigate(pageURL('post',location.href));
    return composerUI;
  }).catch(error=>{composerPromise=null;throw error;});
  return composerPromise;
}
let ordersPromise:Promise<ReturnType<typeof import('./orders-ui.ts').setupOrders>>|null=null;
function ensureOrdersUI(){
  if(ordersUI)return Promise.resolve(ordersUI);
  if(ordersPromise)return ordersPromise;
  ordersPromise=Promise.all([import('./orders-ui.ts'),ensureEscrowTrade(),ensureAccountUI()]).then(([{setupOrders},escrow,account])=>{
    ordersUI=setupOrders({escrow,hasListings:()=>{const owner=accountUI?.state().ownerPubkey;return !!owner&&listings.some(listing=>listing.author===owner);},onPay:(order,options)=>ensureWalletUI().then(w=>w.payOrder(order,token=>account.messaging.send(options?.returning?order.buyer:order.seller,token,orderContext(order.id)).then(()=>{}),()=>ordersUI?.open(order.id),options)),onLookFor:(token,orderId)=>ensureWalletUI().then(w=>w.lookFor(token,orderId)),onFindOther:words=>{anyoneFor=words;navigate(searchURL(words));},onListing:id=>navigate(listingURL(id,location.href)),ratingOf:async key=>{const {loadReviews,reviewLabel,reviewSummary}=await import('./reviews.ts');return reviewLabel(reviewSummary((await loadReviews(key,{query:personReviews.query})).reviews));},onCollect:(token,order)=>ensureWalletUI().then(w=>w.collect(token,order)),onTakeBack:(token,order)=>ensureWalletUI().then(w=>w.takeBack(token,order)),onBringBack:id=>ensureWalletUI().then(w=>w.bringBack(id)),onReceiveToken:(token,id)=>ensureWalletUI().then(w=>w.openToken(token,()=>ordersUI?.open(id),id)),page:$('workspace-page'),onNavigate:(id,tab)=>pageOpened(pageURL(id?'orders/'+encodeURIComponent(id):tab==='deliveries'?'courier':tab==='escrow'?'orders/escrow':'orders',location.href)),onClose:backToBrowse,onUnread:count=>{ordersUnread=count;refreshBadges();},onOrderShown:id=>account.orderOpened(id),account,isPreview:()=>preview,onProfile:key=>openProfile(key),onReview:key=>void ensureProfiles().then(p=>p.openReviews(key,true)),courier:{getListings:()=>courierListings,onListing:openDetail,onAnnounce:draft=>void ensureComposerUI().then(c=>c.prefill(draft)),onEditListing:listing=>void ensureComposerUI().then(c=>c.edit(listing)),renderListing:courierCard,loadMore:async()=>{const active=courierClient;if(!active)return;const page=await active.loadOlder();if(page.error)throw new Error(page.error);},pagination:()=>courierClient?.pagination()||{}},formatPrice:item=>priceFor(item).primary,basket,satsFor:item=>satsTotal(item?.price,item?.currency,item?.quantity||1),current:id=>client?.records.get(id),onSale:id=>{const l=client?.records.get(id);return !preview&&l?.status==='active'&&(!l.expiration||l.expiration>Date.now()/1000);},onTakeDown:id=>ensureComposerUI().then(c=>c.close(client.records.get(id))),imageFor:item=>{const id=item?.id;return id?(client?.records.get(id)??listings.find(l=>l.id===id))?.imageUrl:undefined;}});
    return ordersUI;
  }).catch(error=>{ordersPromise=null;throw error;});
  return ordersPromise;
}
$('orders-tab').onclick=()=>{ordersFromNav=true;navigate(pageURL('orders',location.href));};$('post-button').onclick=()=>navigate(pageURL('post',location.href));$('inbox-tab').onclick=()=>navigate(pageURL('messages',location.href));
let walletPromise:Promise<ReturnType<typeof import('./wallet-ui.ts').setupWallet>>|null=null;
function ensureWalletUI(){
  if(walletUI)return Promise.resolve(walletUI);
  if(walletPromise)return walletPromise;
  walletPromise=Promise.all([import('./wallet-ui.ts'),ensureAccountUI()]).then(([{setupWallet},account])=>{
    walletUI=setupWallet({page:$('workspace-page'),profile:()=>({owner:account.state().ownerPubkey??'',backup:account.backup(),copied:!!account.state().serverCopy?.on}),recovery:()=>{const mine=account.state(),kept=mine.status==='ready'&&mine.recoveryWords?account.messaging.recoveryWords():undefined;return kept&&{words:kept.words,madeHere:kept.madeHere,owner:mine.ownerPubkey,device:mine.devicePubkey,devices:()=>account.messaging.devicesEver()};},onMoney:(token,found,came,orderId)=>account.messaging.foundMoney(token,found,came,orderId).catch(()=>{}),order:id=>account.state().orders?.find(order=>order.id===id),paidAlready:order=>!!ordersUI?.paidAlready(order),onNavigate:()=>pageOpened(pageURL('wallet',location.href)),onClose:backToBrowse,isPreview:()=>preview,onShareMessage:text=>account.composeMessage(text),formatEstimate:amount=>formatWalletAmount(amount,{preferredCurrency,rates:rateService?.snapshot()})});
    $('wallet-tab').onclick=()=>navigate(pageURL('wallet',location.href));
    return walletUI;
  }).catch(error=>{walletPromise=null;throw error;});
  return walletPromise;
}
$('my-listings-menu').onclick=()=>{const owner=accountUI?.state().ownerPubkey;if(owner)openProfile(owner);};
$('courier-menu').onclick=()=>navigate(pageURL('courier',location.href));$('manage-profile').onclick=()=>navigate(pageURL('settings/profile',location.href));$('wallet-tab').onclick=()=>navigate(pageURL('wallet',location.href));$('appearance-settings').onclick=()=>navigate(pageURL('settings',location.href));
try{const savedMapCache=localStorage.getItem('market-map-cache');if(['64','128','256','512'].includes(savedMapCache))$('map-cache').value=savedMapCache;}catch{}
let mapPromise:Promise<ReturnType<typeof import('./map-ui.ts').setupMap>>|null=null;
function ensureMapUI(){
  if(mapUI)return Promise.resolve(mapUI);
  if(mapPromise)return mapPromise;
  mapPromise=import('./map-ui.ts').then(({setupMap})=>{
    mapUI=setupMap({getListings:()=>visibleResult,getPriceLabel:l=>l.price == null || l.price === '' ? undefined : bitcoinQuote(l) ?? priceFor(l).primary,getFitKey:()=>[aiFilter?.enabled()?aiFilter.query?.()||'':submittedTextQuery,side,audienceNow(),locationFilter,shipsTo].join('|'),onSelect:openDetail,onVisibilityChange:visible=>{mapVisible=visible;syncViewMode();aiFilter?.viewChanged();gridUI.setVisible(!visible&&['home','search','saved'].includes(currentRoute.type));stickyHeader.sync();render();},onDiscover:(cells,observed)=>{if(!preview)client?.setGeohashes(savedOnly?[]:feedCells(cells),savedOnly?[]:observed)},isDiscoveryLimited:()=>!preview&&!!client?.mapDiscoveryLimited});
    return mapUI;
  }).catch(error=>{mapPromise=null;throw error;});
  return mapPromise;
}
$('map-toggle').onclick=()=>{void ensureMapUI().then(m=>m.setVisible(true));};
$('map-cache').onchange=()=>{try{localStorage.setItem('market-map-cache',$('map-cache').value);}catch{}};
const currencySelectors = [$('preferred-currency'), $('menu-currency')] as HTMLSelectElement[];
for (const selector of currencySelectors) {
  for (const currency of CURRENCIES) {
    const option = node('option', currency === 'SATS' ? 'Satoshis' : currency);
    option.value = currency;
    selector.append(option);
  }
  selector.value = preferredCurrency;
  selector.onchange = () => {
    preferredCurrency = selector.value;
    for (const other of currencySelectors) other.value = preferredCurrency;
    persist('market-currency', preferredCurrency);
    bumpCardSignal('price');
    render();
    walletUI?.refreshDisplay();
    if(accountUI)ordersUI?.refresh(accountUI.state());
    if (focusedListing) openDetail(focusedListing, false);
  };
}
if(!preview)rateService=setupRates({getRelays:()=>relays,query:(filters,options)=>getPublicRuntime(relays).query(filters,{...options,relays}),onChange:()=>{bumpCardSignal('price');scheduleRender();walletUI?.refreshDisplay();if(focusedListing)openDetail(focusedListing,false)}});
window.addEventListener('online',()=>{void rateService?.refresh()});
const showConnection=()=>{$('offline-note').hidden=navigator.onLine!==false};window.addEventListener('online',showConnection);window.addEventListener('offline',showConnection);showConnection();
history.scrollRestoration='manual';
window.addEventListener('popstate',()=>{
  const fromWorkspace=!['home','search','saved'].includes(currentRoute.type);
  if(['home','search'].includes(parseMarketRoute(location.href).type)){
    const cell=decodeGeohash(new URL(location.href).searchParams.get('g'));
    if(cell||locationHash(locationFilter)){
      locationFilter=cell?'#'+cell.geohash:'';nearbyFilter=null;
      if(!preview)client?.setGeohashes(feedCells());
      updateFilterSummary();
    }
  }
  activateRoute(fromWorkspace);
  window.scrollTo(0,history.state?.marketScroll||0);
});
userLocation=setupUserLocation({onChange:scheduleRender,isPreview:preview});$('your-location-filters').append(userLocation.createControl());$('your-location-settings').append(userLocation.createControl());
function readAiMode(){try{return localStorage.getItem('market-ai-mode-v1');}catch{return null;}}
let aiPromise:Promise<ReturnType<typeof import('./ai-ui.ts').setupAI>>|null=null;
function ensureAI(){
  if(aiFilter)return Promise.resolve(aiFilter);
  if(aiPromise)return aiPromise;
  aiPromise=Promise.all([import('./ai-ui.ts'),import('./semantic-discovery.ts')]).then(([{setupAI},{prioritizeSemanticCandidates}])=>{
    aiFilter=setupAI({getOrderCount:()=>structuredOrderCount,homeFeed:loadHomeFeed(localStorage),isHomeVisible:()=>currentRoute.type==='home'&&!mapVisible&&!document.hidden,onSubmit:query=>{if(!query&&currentRoute.type==='listing')return;homeLinear.recordSearch(activeViewer(),query);savedOnly=false;navigate(searchURL(query,location.href),{activate:false});},autoPrepare:!preview,getCandidates:()=>aiCandidates,prioritizeCandidates:prioritizeSemanticCandidates,onChange:render,onTextSearch:query=>{submittedTextQuery=query;if(query.trim())homeLinear.recordSearch(activeViewer(),query);},fetchMoreCandidates:async()=>{
      if(preview||savedOnly||!client)return false;
      const active=client;active.openSearchPage();
      const queryPage=active.queryPagination();
      // Ordinary inventory progresses even when optional ranked-search sources are silent.
      const ordinary=active.pagination().hasMore?active.loadOlder():null;
      if(queryPage.loading||queryPage.hasMore){
        const targeted=await active.loadQueryCandidates();
        if(active!==client)return false;
        if(targeted.added>0||targeted.hasMore&&!targeted.error)return true;
      }
      if(!ordinary&&!active.pagination().hasMore)return false;
      const page=await (ordinary||active.loadOlder());
      if(active!==client)return false;
      if(page.added>0)return true;
      if(page.error)throw new Error('Could not fetch older listings.');
      return page.hasMore;
    }});
    aiFilter.refresh();
    return aiFilter;
  }).catch(error=>{aiPromise=null;throw error;});
  return aiPromise;
}
function submitPlainSearch(){
  const q=$('search').value.trim();
  const input=$('search');if(typeof input.blur==='function')input.blur();
  const headerInput=document.getElementById('header-search') as HTMLInputElement|null;if(headerInput&&typeof headerInput.blur==='function')headerInput.blur();
  const heading=document.getElementById('page-title');if(heading&&typeof heading.focus==='function')heading.focus({preventScroll:true});
  if(!q&&currentRoute.type==='listing')return;
  submittedTextQuery=q;
  if(q)homeLinear.recordSearch(activeViewer(),q);
  savedOnly=false;
  navigate(searchURL(q,location.href),{activate:false});
  render();
  if(q&&!preview&&readAiMode()!=='off')void ensureAI().then(ai=>{if(currentRoute.type==='search'&&currentRoute.query===q&&ai.enabled())void ai.submit(q);});
}
$('search').addEventListener('input',()=>{
  if(aiFilter)return;
  if(!$('search').value.trim()){
    if(currentRoute.type!=='listing')navigate(searchURL('',location.href),{activate:false});
    submittedTextQuery='';
    render();
  }
});
$('search').addEventListener('keydown',event=>{if(aiFilter)return;if(event.key==='Enter'){event.preventDefault();submitPlainSearch();}});
$('search-run').onclick=()=>{submitPlainSearch();};
$('search-mode').onclick=()=>{const wantActive=$('search-mode').value!=='ai';void ensureAI().then(ai=>{if(ai.enabled()!==wantActive)$('search-mode').click();});};
$('ai-settings').addEventListener('toggle',()=>{if(!aiFilter&&$('ai-settings').open)void ensureAI();});
$('ai-test-run').onclick=()=>{void ensureAI().then(()=>$('ai-test-run').click());};
$('ai-unload').onclick=()=>{void ensureAI().then(()=>$('ai-unload').click());};
let cancelAiIdle:(()=>void)|undefined;
if(!preview&&readAiMode()!=='off'){
  const scheduleAi=()=>{
    const win=window as Window&{requestIdleCallback?:(cb:()=>void,opts?:{timeout:number})=>number;cancelIdleCallback?:(id:number)=>void};
    if(typeof win.requestIdleCallback==='function'){
      const id=win.requestIdleCallback(()=>{cancelAiIdle=undefined;void ensureAI();},{timeout:3000});
      cancelAiIdle=()=>win.cancelIdleCallback?.(id);
    }else{
      const id=setTimeout(()=>{cancelAiIdle=undefined;void ensureAI();},1500);
      cancelAiIdle=()=>clearTimeout(id);
    }
  };
  if(document.readyState==='complete')scheduleAi();
  else{
    const onLoad=()=>{scheduleAi();};
    window.addEventListener('load',onLoad,{once:true});
    cancelAiIdle=()=>window.removeEventListener('load',onLoad);
  }
}
// Going back can bring this page back as it was left, with everything above already closed.
window.addEventListener('pageshow',event=>{if(event.persisted)location.reload();});
window.addEventListener('pagehide',()=>{cancelPwaRegister();cancelBackgroundOrdersIdle?.();cancelAiIdle?.();window.removeEventListener('offer-escrow-services',onOfferEscrow);stopDetailRead();stopVariationRead();forYouEmptyGate.dispose();stickyHeader.destroy();homeLinear.flush();bitcoinOrders.stop();userLocation?.dispose();searchDiscovery.dispose();closeDetailReviews();closeDetailAreas();client?.close();detailClient?.close();courierClient?.close();profiles?.close();escrowTrade?.destroy();graphAbort?.abort();rateService?.close();gridUI.dispose()});refreshPersonalHomeUI();routeReady=true;start(false);activateRoute();loadGraph();
// Restore any returning signed-in session & unread badges immediately after first browse paint
// without blocking initial browse bundle download/evaluation.
const eagerAccount = ['messages', 'account', 'orders', 'courier', 'post', 'wallet', 'settings'].includes(currentRoute.type) || location.hash.length > 1 || params.has('invite');
if (eagerAccount) void ensureAccountUI();
else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(() => { void ensureAccountUI(); }, 0));
else setTimeout(() => { void ensureAccountUI(); }, 0);
