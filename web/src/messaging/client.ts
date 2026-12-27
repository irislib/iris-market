import {looksLikeWords} from '../pasted.ts';
import {createLateDevices} from './late-devices.ts';
import {deadline,follow,validRetention,validSeconds,timerFromRumor,type Retention,type Timer} from './retention.ts';
import {merchantNotices,noticeMessageRow} from './merchant-notice.ts';
import {createMatchBook,isPrivateMatch,type MatchAction} from '../private-matches.ts';
import {createMarketTrades, TRADE_TAG} from './market-trades.ts';
import {createChatCopies} from './chat-copies.ts';
import type {Copies} from './device-sync.ts';
import type {OpenCopyFiles,ServerCopies,ServerCopy} from './server-copy.ts';
import {createLockedFiles} from '../locked-files.ts';
import {privateServer} from '../media-servers.ts';
import type {DeviceHistory, DeviceHistorySync} from './device-sync.ts';
import {schnorr} from '@noble/curves/secp256k1.js';
import {bytesToHex,hexToBytes,concatBytes} from '@noble/hashes/utils.js';
import {sha256} from '@noble/hashes/sha2.js';
import {rumorMilliseconds,messageMilliseconds} from '../message-timestamp.ts';
import {contextTags,messageContext,orderContext,validMessageContext,type MessageContext} from '../message-context.ts';
import { invitationBase } from '../asset-url.ts';
import { validateUploadAuthorization } from '../upload-auth.ts';
import { REVIEW_KIND, parseReview, validateReviewDraft } from '../reviews.ts';
import { PRODUCT_REVIEW_KIND, parseProductReview } from '../product-reviews.ts';
import {validateShippingOptionEvent} from '../shipping.ts';
import {COLLECTION_KIND, checkCollectionRevision, parseCollection, rememberAcceptedCollection, validateCollectionDraft} from '../collections.ts';
import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey, nip19 } from 'nostr-tools';
import { AppKeys, Invite, NdrRuntime, hasExistingSessionWithRecipient, CHAT_SETTINGS_KIND, getExpirationTimestampSeconds, createPersistentNostrOutbox, hasMetadataPrivacyVersion } from 'nostr-double-ratchet';
import { createVault } from './vault.ts';
import type {MoneyFound} from '../wallet/gone.ts';
import { createPrivateTransport, verifiedPrivateEvent } from './transport.ts';
import { RemoteSigner } from './remote-signer.ts';
import { authorizeSignerDevice, fetchSignerRoster, installDeviceKey, prepareSignerAuthorization, selectSignerRoster, validateSignerAuthorization } from './authorization.ts';
import {createChatControls,applyChatControl,messageReactions,deliveryRank,type ReceiptPreferences,type ReactionSummary,type ChatControlMeta} from './chat-controls.ts';
import { marketplaceToolEnabled } from '../marketplace-flags.ts';
import { createOrderBook, isOrderMessage, isPickupMessage } from '../orders.ts';
import { afterTakingBack, toldTakenBack } from '../order-money.ts';
import type { Event, UnsignedEvent, VerifiedEvent } from 'nostr-tools';
import type { NostrPublishContext, Rumor, OnEventMeta, UserRecord } from 'nostr-double-ratchet';
import type { Vault } from './vault.ts';
import type {TabTurn} from './tabs.ts';
import type { PrivateTransport } from './transport.ts';
import type { HandoffKind } from '../order-handoff.ts';
import { cashuTokens, containsCashu, holdsMoney, MAX_TEXT } from '../cashu-content.ts';
import type { DeliveryPlace, OrderListing, OrderPatch, OrderRequestOptions, OrderView } from '../orders.ts';
import { isSharedLoginEnabled, SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS, sharedLogin } from '../shared-login.ts';
type AccountMode='local'|'extension'|'linked'|'shared';
interface AccountRecord {/** Twelve words that this profile was made from, when it was made from any. */words?:string;/** This is where they were made. */wordsMadeHere?:true;owner:string;mode:AccountMode;deviceSecret:number[];ownerSecret?:number[];proof?:VerifiedEvent;installed?:boolean;freshOwner?:boolean;displayName?:string;profileEvent?:VerifiedEvent}
export interface ChatMessage {id:string;text:string;mine:boolean;createdAt:number;createdAtMs?:number;expiresAt?:number;/** From before this device joined: history, never news. */read?:true;/** What became of the money in it, once this device has found out. */money?:MoneyFound;/** How much of it reached this wallet, after fees. */came?:string;/** Its sender said that they took the money back. */tookBack?:true;delivery:'queued'|'sent'|'delivered'|'seen'|'received'|'failed';reactions?:ReactionSummary[];_chat?:ChatControlMeta;orderId?:string;context?:MessageContext;system?:boolean}
export interface MessagingState {/** This device keeps the twelve words that bring the profile back. */recoveryWords?:boolean;/** They were typed in here, so another device may still hold money or orders. */wordsFromElsewhere?:boolean;/** Whether this person's other devices have, or lack, earlier orders and messages. */deviceHistory?:DeviceHistory;/** The optional locked copy of orders and messages on our server. Only for a profile with twelve words. */serverCopy?:ServerCopy;retention:Retention;chatTimers:Record<string,Timer>;tradeSteps:ReturnType<ReturnType<typeof createMarketTrades>["rows"]>;receiptPreferences:ReceiptPreferences;status:string;error:string;password:boolean;ownerPubkey?:string;devicePubkey?:string;displayName?:string;pendingPublic:number;chatStatus:string;profileEvent?:VerifiedEvent;pendingListings:VerifiedEvent[];pendingReviews:VerifiedEvent[];pendingCollections:VerifiedEvent[];orders:OrderView[];canSend:boolean;canSign:boolean;mode?:AccountMode;needsLogin:boolean;devices:{pubkey:string;current:boolean}[];conversations:{pubkey:string;messages:ChatMessage[]}[]}
type AccountSigner=(event:UnsignedEvent)=>Event|Promise<Event>;
interface BrowserSigner {getPublicKey():Promise<string>;signEvent:AccountSigner}
interface MessagingOptions {copyFiles?:OpenCopyFiles;turn?:Pick<TabTurn,'acquire'>;developerMint?:string;getRelays?:()=>string[];getPublicRelays?:()=>string[];onChange?:(state:MessagingState)=>void;vault?:Vault;transportFactory?:()=>PrivateTransport;extension?:()=>BrowserSigner|undefined;sharedSigner?:(pubkey:string)=>BrowserSigner|undefined}
interface SignerLoginOptions {password?:string;bunkerLink?:string;signal?:AbortSignal;onConnectionLink?:(url:string)=>void;onAuthUrl?:(url:string)=>void;onCommitting?:()=>void}
type PublicationContext=NostrPublishContext&{recipientDeviceOwnerPubkey?:string;recipientDevicePubkey?:string;wireDeadline?:number};

class PendingRelayAcceptance extends Error {}

const HEX = /^[a-f0-9]{64}$/;
const REQUIRED_SHARED_REMOTE_PERMISSIONS = SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS.split(',');

/** Only export a NIP-46 bunker session to login.iris.to when it carries full shared-login permissions. */
export function canExportRemoteSignerSessionToSharedLogin(permissions?: readonly string[]): boolean {
  if (!permissions?.length) return false;
  const granted = new Set(permissions);
  return REQUIRED_SHARED_REMOTE_PERMISSIONS.every(permission => granted.has(permission));
}
const DEVICE_PREFIX = 'v1/device-manager/';
const now = () => Math.floor(Date.now() / 1000);
function publicAccountEvent(event:VerifiedEvent):boolean {
  if([0,3,30402,38383].includes(event.kind))return true;
  if(event.kind===COLLECTION_KIND){try{parseCollection(event);return true;}catch{return false;}}
  if(event.kind===30406){try{validateShippingOptionEvent(event);return true;}catch{return false;}}
  if(event.kind===PRODUCT_REVIEW_KIND){try{parseProductReview(event);return true;}catch{return false;}}
  if(event.kind!==REVIEW_KIND)return false;
  try{parseReview(event);return true;}catch{return false;}
}

function secretBytes(value) {
  if (value instanceof Uint8Array && value.length === 32) return new Uint8Array(value);
  const text = String(value).trim();
  if (/^nsec1/i.test(text)) {
    try {
      const decoded = nip19.decode(text.toLowerCase());
      if (decoded.type === 'nsec') return new Uint8Array(decoded.data);
    } catch { /* The decoder's own message repeats the whole key. */ }
    throw new Error('That key has a typing mistake. Copy it again.');
  }
  if (HEX.test(text)) return Uint8Array.from(text.match(/../g), byte => parseInt(byte, 16));
  throw new Error('That’s not a backup key or 12 words. A key starts with nsec1.');
}

/** Bind an outgoing ratchet signer to its device while NDR hands off the envelope.
 * This binding stays in the encrypted outbox even if the session subsequently rotates. */
function publicationContext(event:UnsignedEvent, context:PublicationContext, records:Map<string,UserRecord>):PublicationContext {
  if (event.kind !== 1060 || context?.groupId) return context;
  for (const [owner, record] of records) {
    for (const [device, entry] of record.devices) {
      const sessions = [entry.activeSession, ...entry.inactiveSessions];
      if (sessions.some(session => session?.state.ourCurrentNostrKey?.publicKey === event.pubkey)) {
        return {
          ...context,
          recipientOwnerPubkey: context?.recipientOwnerPubkey ?? owner,
          createdAt: context?.createdAt ?? event.created_at,
          recipientDeviceOwnerPubkey: owner,
          recipientDevicePubkey: device,
        };
      }
    }
  }
  return context;
}

function authorizedDestination(context:PublicationContext, snapshots, records?:Map<string,UserRecord>) {
  const owner = context?.recipientDeviceOwnerPubkey, device = context?.recipientDevicePubkey;
  if (!context?.recipientOwnerPubkey || !owner || !device) return false;
  const roster = snapshots.find(snapshot => snapshot.ownerPubkey === owner);
  if (roster) return !!roster.appKeys.getDevice(device);
  // A direct owner-key handshake authenticates the account itself. Only a signed
  // roster can authorize a different device, and a known roster always wins.
  const record = records?.get(owner);
  return owner === device && owner === context.recipientOwnerPubkey &&
    record?.appKeysCreatedAt === 0 && !!record.devices.get(device)?.activeSession;
}

export function canPublishToDevice(event, context:PublicationContext, snapshots, records?:Map<string,UserRecord>) {
  return event.kind !== 1060 || (!event.tags.some(tag => tag[0] === 'p') &&
    authorizedDestination(context,snapshots,records));
}

export function messageProjection(rumor:Rumor, from:string, meta:OnEventMeta, owner:string, retention:Retention=follow):{pubkey:string;message:ChatMessage}|null {
  if (rumor.kind !== 14 || typeof rumor.content !== 'string' || rumor.content.length > 16_000 || rumor.tags.some(tag => tag[0] === 'l')) return null;
  if (!Number.isSafeInteger(rumor.created_at) || rumor.created_at < 0 || rumor.created_at > now() + 300) return null;
  const expiry = rumor.tags.find(tag => tag[0] === 'expiration')?.[1];
  if (expiry!==undefined && (!/^\d+$/.test(expiry)||!Number.isSafeInteger(Number(expiry)))) return null;
  const end=deadline(retention,{createdAt:rumor.created_at,expiresAt:expiry===undefined?undefined:Number(expiry)});
  if(end!==undefined && end<=now())return null;
  const mine = meta?.isSelf === true || meta?.senderOwnerPubkey === owner;
  if (!mine && rumor.pubkey !== undefined && ![meta?.senderOwnerPubkey, meta?.senderDevicePubkey, meta?.fromDeviceId, from].includes(rumor.pubkey)) return null;
  const pubkey = mine ? rumor.tags.find(tag => tag[0] === 'p')?.[1] ?? owner : meta?.senderOwnerPubkey ?? from;
  if (!HEX.test(pubkey) || !HEX.test(rumor.id)) return null;
  return { pubkey, message: { id: rumor.id, text: rumor.content, mine, createdAt: rumor.created_at,...(rumorMilliseconds(rumor)!==undefined?{createdAtMs:rumorMilliseconds(rumor)}:{}),
    ...(expiry ? { expiresAt: Number(expiry) } : {}), context:messageContext(rumor.tags), delivery: mine ? 'sent' : 'received' } };
}

/** Public account identity and per-device chat key follow the active Iris Chat NDR runtime. */
export function createMessaging({ turn, developerMint, getRelays=()=>[], getPublicRelays=getRelays, onChange = () => {}, vault = createVault(),
  transportFactory = () => createPrivateTransport(getRelays), copyFiles = sign => createLockedFiles(privateServer(), undefined, sign), extension = () => (globalThis.window as Window&{nostr?:BrowserSigner})?.nostr,
  sharedSigner = (pubkey:string) => (isSharedLoginEnabled() ? sharedLogin.createNip07Signer(pubkey) : undefined) }:MessagingOptions = {}) {
  let account:AccountRecord,runtime:NdrRuntime,transport:PrivateTransport,outbox:ReturnType<typeof createPersistentNostrOutbox>,ownerSecret:Uint8Array,signer:AccountSigner,controller:AbortController,postingRemote:RemoteSigner,postingTransport:PrivateTransport,generation = 0;
  let status = 'signed-out', error = '', authorizationChecked = false, savedStatus;
  let chatStatus = 'connecting', activation, syncing, syncingProfile, retryTimer, enrollmentSigner, enrollmentRemote;
  let devicesFollowed=false;
  let serverCopy:ServerCopies|undefined,sharedHistory:Record<string,Copies>|undefined;
  const collectionWrites=new Set<string>();
  let publicQueue = new Map<string,VerifiedEvent>(), profilePatch:{name:string;picture?:string};
  let conversations = new Map<string,ChatMessage[]>();
  let matches:ReturnType<typeof createMatchBook>,syncingMatches:Promise<void>;
  let orders:ReturnType<typeof createOrderBook>, syncingOrders:Promise<void>;
  let controls:ReturnType<typeof createChatControls>,syncingControls:Promise<void>;
  let late:ReturnType<typeof createLateDevices>|undefined;
  let tradeBook:ReturnType<typeof createMarketTrades>, syncingTrades:Promise<void>;
  let retention:Retention=follow,chatTimers:Record<string,Timer>={},expiryTimer:ReturnType<typeof setTimeout>;
  const wireDeadlines=new Map<string,{end:number;observed:number}>();
  let accountNotices:ReturnType<typeof merchantNotices>;
  let messageWrites = Promise.resolve(),lastChatMs=0;
  let history:DeviceHistorySync,openingHistory:Promise<void>,waitingForgotten=false;
  const conversationViewCache = new Map<string, { messagesRef: ChatMessage[]; retentionRef: Retention; owner: string | undefined; told: string; nextExpiry: number; view: { pubkey: string; messages: ChatMessage[] } }>();
  const projectConversation = (pubkey: string, messages: ChatMessage[], currentNow: number, takenBack?: ReadonlySet<string>) => {
    const owner = account?.owner;
    const cached = conversationViewCache.get(pubkey), told = [...(takenBack ?? [])].join();
    if (cached && cached.messagesRef === messages && cached.retentionRef === retention && cached.owner === owner && cached.told === told && currentNow < cached.nextExpiry) {
      return cached.view;
    }
    let nextExpiry = Infinity;
    const projectedMessages: ChatMessage[] = [];
    for (const message of messages) {
      const end = deadline(retention, message);
      if (end !== undefined) {
        if (end <= currentNow) continue;
        if (end < nextExpiry) nextExpiry = end;
      }
      if (message.delivery === 'queued' && message.expiresAt !== undefined && message.expiresAt > currentNow && message.expiresAt < nextExpiry) {
        nextExpiry = message.expiresAt;
      }
      const { _chat, ...rest } = afterTakingBack(message, takenBack);
      projectedMessages.push({
        ...rest,
        delivery: message.delivery === 'queued' && message.expiresAt <= currentNow ? 'failed' : message.delivery,
        reactions: messageReactions({ ...rest, _chat }, owner),
      });
    }
    const view = { pubkey, messages: projectedMessages };
    conversationViewCache.set(pubkey, { messagesRef: messages, retentionRef: retention, owner, told, nextExpiry, view });
    return view;
  };
  const canSend = () => status === 'ready' && authorizationChecked && runtime?.getState().isCurrentDeviceRegistered === true;
  const state = ():MessagingState => {
    const currentNow = now();
    if (conversationViewCache.size > conversations.size) {
      for (const key of conversationViewCache.keys()) if (!conversations.has(key)) conversationViewCache.delete(key);
    }
    const orderViews = orders?.state() ?? [], told = toldTakenBack(orderViews, account?.owner);
    const projectedConversations: { pubkey: string; messages: ChatMessage[] }[] = [];
    for (const [pubkey, messages] of conversations) projectedConversations.push(projectConversation(pubkey, messages, currentNow, told.get(pubkey)));
    return { retention:{...retention},chatTimers:structuredClone(chatTimers),status, error, password: !!savedStatus?.password,
      ownerPubkey: account?.owner, devicePubkey: runtime?.getState().currentDevicePubkey ?? (account?.deviceSecret ? getPublicKey(Uint8Array.from(account.deviceSecret)) : undefined),
      tradeSteps:tradeBook?.rows(false)??[],deviceHistory:history?.view(),serverCopy:serverCopy?.view(),
      receiptPreferences:controls?.preferences()??{delivered:true,seen:true},
      recoveryWords:!!account?.words,wordsFromElsewhere:!!account?.words&&!account.wordsMadeHere,displayName: profilePatch?.name ?? account?.displayName, pendingPublic: publicQueue.size + (profilePatch ? 1 : 0), chatStatus,
      profileEvent: account?.profileEvent ? structuredClone(account.profileEvent) : undefined,
      pendingListings: [...publicQueue.values()].filter(event => [30402,38383].includes(event.kind)).map(event => structuredClone(event)),
      pendingCollections: [...publicQueue.values()].filter(event => event.kind === COLLECTION_KIND).map(event => structuredClone(event)),
      pendingReviews: [...publicQueue.values()].filter(event => event.kind === REVIEW_KIND).map(event => structuredClone(event)),
      orders: orderViews,
      canSend: canSend(),
      canSign: !!signer && status === 'ready', mode: account?.mode, needsLogin: status === 'locked' && !account?.ownerSecret,
      devices: runtime?.getState().registeredDevices.map(device => ({ pubkey: device.identityPubkey,
        current: device.identityPubkey === runtime.getState().currentDevicePubkey })) ?? [],
      conversations: projectedConversations };
  };
  const validOrderContext=(id:string,peer:string)=>{
    const order=orders?.state().find(order=>order.id===id);
    if(!order)return false;
    const participants=new Set([order.buyer,order.seller,...order.shipment.stops.map(stop=>stop.courierPubkey).filter(Boolean)]);
    return participants.has(account?.owner)&&participants.has(peer);
  };
  let paused:Promise<unknown>|undefined, resuming:Promise<unknown>|undefined, held:MessagingState|undefined;
  const notify = () => { serverCopy?.touch(); onChange(held ?? state()); };
  const report = () => { if (status !== 'ready') return; error = 'Some messages are waiting for a connection.'; notify(); };
  const check = attempt => { if (attempt !== generation) throw new Error('Account changed.'); };
  const requireReady = () => { if (!account || status !== 'ready') throw new Error('Sign in to continue.'); };
  const requireChat = () => { requireReady(); if (!runtime) throw new Error('Chat is connecting. Your profile is ready.'); };
  const signing = async draft => {
    if (!signer || !account) throw new Error('Approve this action with your account signer.');
    if (draft.kind === 24242) validateUploadAuthorization(draft,undefined);
    if (draft.kind === COLLECTION_KIND) validateCollectionDraft(draft,account.owner);
    if (draft.kind === REVIEW_KIND) validateReviewDraft(draft,account.owner);
    const expected = { ...draft, pubkey: account.owner, tags: draft.tags.map(tag => [...tag]) };
    const attempt = generation;
    const signed = verifiedPrivateEvent(await signer(structuredClone(expected)));
    check(attempt);
    if (!signed || signed.pubkey !== account.owner || signed.id !== getEventHash(expected)) throw new Error('Signer changed the requested event.');
    if (signed.kind === 24242) validateUploadAuthorization(signed,undefined);
    return signed;
  };
  const codesFromOthers = (token:string) => [...conversations.values()].flat().filter(row=>!row.mine&&holdsMoney(row.text,token));
  const saveMessage = (pubkey:string, message:ChatMessage) => {
    const attempt = generation;
    const operation = messageWrites.then(async () => {
      check(attempt);
      const previous = conversations.get(pubkey) ?? [];
      const index = previous.findIndex(existing => existing.id === message.id);
      if (index >= 0 && previous[index].mine !== message.mine) return;
      const next = [...previous];
      let combined=index<0?structuredClone(message):{...next[index],...message,_chat:next[index]._chat};
      // A code that was used before brings nothing the second time.
      if(index<0&&!combined.mine&&!combined.money&&cashuTokens(combined.text).some(token=>codesFromOthers(token).some(row=>row.money)))combined.money='gone';
      if(index>=0&&message.mine&&deliveryRank(next[index].delivery)>deliveryRank(combined.delivery))combined.delivery=next[index].delivery;
      if((deadline(retention,combined)??Infinity)<=now())return;
      const pending=controls?.pendingFor(pubkey,message.id)??[];
      for(const control of pending)combined=applyChatControl(combined,control,account.owner,pubkey);
      if(index===-1)next.push(combined);else next[index]=combined;
      // Stable sorting preserves existing order when legacy timestamps tie.
      next.sort((a, b) => messageMilliseconds(a)-messageMilliseconds(b));
      if(combined.mine)lastChatMs=Math.max(lastChatMs,messageMilliseconds(combined));
      if (next.length > 1000) throw new Error('This conversation has reached its local storage limit.');
      await vault.put(`market/messages/${pubkey}`, next);
      check(attempt); conversations.set(pubkey, next); scheduleExpiry(); notify();
      await controls?.settled(pending);
    });
    messageWrites = operation.catch(() => {});
    return operation;
  };
  /** Applies pending chat controls across one or many messages in a single vault transaction and notify. */
  const settleMessages = (targetsByPeer: ReadonlyMap<string, ReadonlySet<string>>) => {
    const attempt = generation;
    const operation = messageWrites.then(async () => {
      check(attempt);
      const changed = new Map<string, ChatMessage[]>();
      const settledControls: ReturnType<NonNullable<typeof controls>['pendingFor']> = [];
      for (const [peer, ids] of targetsByPeer) {
        if (!ids.size) continue;
        const previous = conversations.get(peer);
        if (!previous?.length) continue;
        let next: ChatMessage[] | undefined;
        for (let i = 0; i < previous.length; i++) {
          const message = previous[i];
          if (!ids.has(message.id)) continue;
          if ((deadline(retention, message) ?? Infinity) <= now()) continue;
          const pending = controls?.pendingFor(peer, message.id) ?? [];
          if (!pending.length) continue;
          let combined = message;
          for (const control of pending) combined = applyChatControl(combined, control, account.owner, peer);
          if (!next) next = [...previous];
          next[i] = combined;
          settledControls.push(...pending);
        }
        if (next) {
          next.sort((a, b) => messageMilliseconds(a) - messageMilliseconds(b));
          changed.set(peer, next);
        }
      }
      if (!changed.size) return;
      await vault.putMany([...changed].map(([peer, rows]) => [`market/messages/${peer}`, rows] as const));
      check(attempt);
      for (const [peer, rows] of changed) conversations.set(peer, rows);
      scheduleExpiry();
      notify();
      if (settledControls.length) await controls?.settled(settledControls);
    });
    messageWrites = operation.catch(() => {});
    return operation;
  };
  function scheduleExpiry() {
    clearTimeout(expiryTimer);
    let next=Infinity;
    for(const messages of conversations.values())for(const m of messages)next=Math.min(next,deadline(retention,m)??Infinity);
    if(Number.isFinite(next)) {
      expiryTimer=setTimeout(()=>{void updateRetention().catch(report);},Math.max(1,Math.min(2147483647,next*1000-Date.now())));
      expiryTimer.unref?.();
    }
  }
  function updateRetention(policy?:Retention) {
    const attempt=generation;
    const operation=messageWrites.then(async()=>{
      check(attempt);
      const next=policy??retention;
      if(!validRetention(next))throw Error('Choose a positive duration.');
      const at=now(), changes=new Map<string,ChatMessage[]>();
      for(const [peer,messages] of conversations){
        const live=messages.filter(m=>(deadline(retention,m)??Infinity)>at && (deadline(next,m)??Infinity)>at);
        if(live.length!==messages.length)changes.set(peer,live);
      }
      const entries:Array<[string,unknown]>=[...changes].map(([key,rows])=>['market/messages/'+key,rows]);
      if(policy)entries.push(['market/chat-retention',next]);
      if(entries.length)await vault.putMany(entries);
      check(attempt);for(const [key,rows] of changes)conversations.set(key,rows);
      retention=next;scheduleExpiry();notify();
    });
    messageWrites=operation.catch(()=>{});return operation;
  }
  function adoptTimer(peer:string,rumor:Rumor) {
    const attempt=generation;
    const operation=messageWrites.then(async()=>{
      check(attempt);
      const item=timerFromRumor(rumor),old=chatTimers[peer];
      if(!item || old&&(item.ms<old.ms || item.ms===old.ms&&item.id<=old.id))return;
      const next={...chatTimers,[peer]:item};
      await vault.putMany([['market/chat-timers',next],...(!conversations.has(peer)?[['market/messages/'+peer,[]] as [string,unknown]]:[])]);
      check(attempt);chatTimers=next;if(!conversations.has(peer))conversations.set(peer,[]);notify();
    });
    messageWrites=operation.catch(()=>{});return operation;
  }
  /** Runs a change to several chats at once, after the ones already under way. */
  function changeChats(change:()=>Map<string,ChatMessage[]>) {
    const attempt=generation;
    const operation=messageWrites.then(async()=>{
      check(attempt);const changes=change();
      if(!changes.size)return;
      await vault.putMany([...changes].map(([peer,rows])=>['market/messages/'+peer,rows] as [string,unknown]));
      check(attempt);for(const [peer,rows] of changes)conversations.set(peer,rows);
      scheduleExpiry();
    });
    messageWrites=operation.catch(()=>{});return operation;
  }
  /** `DEVICE_SYNC_KIND` of the library, which is only loaded for somebody with two devices. */
  const DEVICE_SYNC_KIND=10470;
  let lastPacketMs=0;
  /** This person's signed device list without this device, once it is known. */
  function otherDevices() {
    const own=runtime?.getKnownAppKeysSnapshots().find(snapshot=>snapshot.ownerPubkey===account?.owner);
    const devices=own?.appKeys.getAllDevices().map(device=>device.identityPubkey),me=runtime?.getState().currentDevicePubkey;
    return devices?.includes(me)?{signedAt:own.createdAt,others:devices.filter(device=>device!==me)}:undefined;
  }
  /** NDR keeps copies for a device that may join one day. A new device gets what came before
   * it only after a yes, so with a single device there is nobody to keep them for. */
  const forNobody=(key:string)=>key.startsWith(WAITING)&&key.endsWith('/'+account?.owner)&&otherDevices()?.others.length===0;
  const WAITING='v1/discovery-queue/';
  async function forgetWaitingCopies() {
    // An envelope from an older version may still need its original text to go out again.
    if(waitingForgotten||(await vault.list('v1/runtime-outbox/')).length)return;
    const obsolete=(await vault.list(WAITING)).filter(forNobody);
    if(obsolete.length)await vault.delMany(obsolete);
    waitingForgotten=true;
  }
  /** What a person's devices share with each other, and may keep a copy of. Money codes are never part of it. */
  const historySources=()=>sharedHistory??={orders:orders.copies,steps:tradeBook.copies,messages:createChatCopies({chats:()=>conversations,change:changeChats,retention:()=>retention,owner:account.owner,
    settle:(peer,message)=>(controls?.pendingFor(peer,message.id)??[]).reduce((result,control)=>applyChatControl(result,control,account.owner,peer),message)})};
  async function openServerCopy(attempt:number) {
    if(!account.words)return;
    const {createServerCopy}=await import('./server-copy.ts');check(attempt);
    const opened=createServerCopy({vault,words:account.words,device:getPublicKey(Uint8Array.from(account.deviceSecret)),madeHere:!!account.wordsMadeHere,followed:()=>devicesFollowed,
      sources:historySources(),transport,openFiles:copyFiles,changed:notify,check:()=>check(attempt)});
    try{await opened.load();check(attempt);}catch(error){opened.close();throw error;}
    serverCopy=opened;notify();
    if(typeof document!=='undefined')document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')opened.hurry();},{signal:controller?.signal});
  }
  /** Follows the signed device list. Somebody with one device never loads the rest. */
  function followDevices() {
    const own=otherDevices();
    if(!own||!canSend()||openingHistory)return openingHistory;
    const attempt=generation,me=runtime.getState().currentDevicePubkey,{others}=own;
    openingHistory=(async()=>{
      if(!others.length)await forgetWaitingCopies();
      if(!history&&!others.length){devicesFollowed=true;await serverCopy?.forgetCameFirst();return;}
      if(!history) {
        const {createDeviceHistory}=await import('./device-sync.ts');check(attempt);
        const opened=createDeviceHistory({vault,check:()=>check(attempt),changed:notify,
          sources:historySources(),
          deliver:async(device,content)=>{
            check(attempt);
            const at=lastPacketMs=Math.max(Date.now(),lastPacketMs+1),wire={kind:DEVICE_SYNC_KIND,pubkey:me,created_at:Math.floor(at/1000),content,tags:[['p',account.owner],['ms',String(at)]]};
            const rumor={...wire,id:getEventHash(wire)};
            // Nobody waits for an old packet: the comparison it belongs to simply starts again.
            wireDeadlines.set(rumor.id,{end:now()+120,observed:now()});
            return runtime.sendToOwnDevice(device,rumor,account.owner).catch(()=>false);
          }});
        await opened.load();check(attempt);history=opened;
      }
      await history.follow(others,own.signedAt,serverCopy?.cameFirst()||undefined);devicesFollowed=true;check(attempt);
      await serverCopy?.forgetCameFirst();check(attempt);
      await history.tick();
    })().catch(report).finally(()=>{if(attempt===generation)openingHistory=undefined;});
    return openingHistory;
  }
  const orderQueueEntry = (key, value) => {
    if(key.startsWith('v1/message-queue/')||key.startsWith('v1/discovery-queue/'))return value?.event?.id;
    if(key.startsWith('v1/runtime-outbox/'))return value?.innerEventId;
  };
  // Keep the wire deadline with pending ciphertext even when the local copy
  // follows a different policy. These fields never become outer event tags.
  function learnDeadline(key:string,value:any) {
    const id=orderQueueEntry(key,value);
    const end=value?.event?.kind===14?getExpirationTimestampSeconds(value.event):value?.context?.wireDeadline;
    if(id && Number.isSafeInteger(end))wireDeadlines.set(id,{end,observed:now()});
    return id;
  }
  const privateStorage = { ...vault, async put(key,value){
    if(forNobody(key))return vault.del(key);
    const id=learnDeadline(key,value);
    if(id&&key.startsWith('v1/message-queue/'))late?.queued(id,value.targetKey);
    if(id && ((wireDeadlines.get(id)?.end??Infinity)<=now() || orders&&!orders.canPublish(id)))return vault.del(key);
    return vault.put(key,value);
  }};
  async function hasQueuedRecipientEnvelope(innerId:string,peer:string) {
    for(const key of await vault.list('v1/runtime-outbox/')){
      const entry=await vault.get<{innerEventId?:string;context?:PublicationContext}>(key);
      if(entry?.innerEventId===innerId&&(entry.context?.recipientDeviceOwnerPubkey??entry.context?.recipientOwnerPubkey)===peer)return true;
    }
    return false;
  }
  async function pruneOrderQueues(){
    const attempt=generation,book=orders;if(!book)return;
    const retired=new Set(wireDeadlines.keys());
    const toDelete:string[]=[];
    for(const prefix of ['v1/message-queue/','v1/discovery-queue/','v1/runtime-outbox/'])for(const key of await vault.list(prefix)){
      check(attempt);const value=await vault.get(key),id=learnDeadline(key,value);
      if(id && (!book.canPublish(id)||(wireDeadlines.get(id)?.end??Infinity)<=now()))toDelete.push(key);
      else if(id)retired.delete(id);
    }
    if(toDelete.length){check(attempt);await vault.delMany(toDelete);}
    // The SDK can be completing a handoff while we inspect its queues. Only
    // forget unreferenced deadlines after the current handoff window.
    for(const id of retired)if(wireDeadlines.get(id)?.observed<now()-60)wireDeadlines.delete(id);
  }
  const startRuntime = async ({ justAuthorized = false } = {}) => {
    // NDR saves its sending keys before handing off ciphertext. A received reply
    // can advance that session between the save and the handoff. Remember only
    // public signer/device bindings from the local session, scoped to this runtime.
    const recentSigners = new Map<string, { owner: string; device: string }>();
    const sessionStorage = { ...privateStorage, async put(key: string, value) {
      await privateStorage.put(key, value);
      if (!key.startsWith('v1/user/') || key !== 'v1/user/' + value?.publicKey) return;
      for (const device of value.devices) {
        for (const session of [device.activeSession, ...device.inactiveSessions]) {
          if (!session) continue;
          const state = JSON.parse(session.state);
          for (const signer of [state.ourCurrentNostrKey?.publicKey, state.ourNextNostrKey?.publicKey]) {
            if (!signer || recentSigners.has(signer)) continue;
            recentSigners.set(signer, { owner: value.publicKey, device: device.deviceId });
            if (recentSigners.size > 4096) recentSigners.delete(recentSigners.keys().next().value);
          }
        }
      }
    }};
    const attempt = generation;
    check(attempt);
    if (!account || !HEX.test(account.owner) || !account.proof || !account.deviceSecret) throw new Error('Chat is waiting for device approval.');
    authorizationChecked = justAuthorized;
    // Only the delegate's stable key is installed into NDR storage, never the account key.
    await installDeviceKey(vault, DEVICE_PREFIX, {owner: account.owner, proof: account.proof, deviceSecret: account.deviceSecret});
    check(attempt);
    await pruneOrderQueues();check(attempt);
    // Older NDR versions sealed replies with a public recipient tag. Only re-seal
    // an exact retained rumor for its original, still-authenticated direct session.
    // If the vault lacks either piece of evidence, preserve the pending record.
    const oldOutboxKeys = await vault.list('v1/runtime-outbox/');
    const recovering = new Map<string,string>();
    let recoveryBusy = false, sessionsReady = false;
    const recoverPreviousOutbox = async () => {
      if (!sessionsReady || recoveryBusy || !canSend() || !oldOutboxKeys.length) return;
      recoveryBusy = true;
      try {
        while (oldOutboxKeys.length && canSend()) {
          check(attempt);
          const key = oldOutboxKeys.shift()!;
          const old = await vault.get<{event:VerifiedEvent;innerEventId:string;context:PublicationContext}>(key);
          const peer = old?.context?.recipientOwnerPubkey, id = old?.innerEventId;
          if (!peer || !id || old.event.kind !== 1060 || old.context.groupId ||
              !old.event.tags.some(tag => tag[0] === 'p' && tag[1] === peer) || !verifiedPrivateEvent(old.event)) continue;
          const records = runtime.getSessionManager()?.getUserRecords();
          if (!records) continue;
          const destination = publicationContext(old.event,old.context,records);
          if (destination?.recipientDevicePubkey !== peer || destination.recipientDeviceOwnerPubkey !== peer ||
              !authorizedDestination(destination,runtime.getKnownAppKeysSnapshots(),records)) continue;
          const retained = await vault.get<{targetKey:string;event:Rumor}>(`v1/discovery-queue/${id}/${account.owner}`);
          const rumor = retained?.event;
          if (retained?.targetKey !== account.owner || !rumor || rumor.id !== id || getEventHash(rumor) !== id ||
              (rumor.pubkey !== runtime.getState().currentDevicePubkey && rumor.pubkey !== account.owner) ||
              rumor.tags.some(tag => tag[0] === 'l') || rumor.tags.find(tag => tag[0] === 'p')?.[1] !== peer ||
              (getExpirationTimestampSeconds(rumor) ?? Infinity) <= now() || !orders.canPublish(id)) continue;
          check(attempt);
          recovering.set(id,key);
          try {
            await runtime.sendEvent(peer,rumor,undefined,{includeLocalSiblings:false});
          } finally { recovering.delete(id); }
        }
      } finally { recoveryBusy = false; }
    };
    let retryingOutbox = false, retryOutboxAgain = false;
    const retryOutbox = () => {
      if (attempt !== generation || !outbox) return;
      if (retryingOutbox) { retryOutboxAgain = true; return; }
      retryingOutbox = true;
      setTimeout(() => {
        if (attempt !== generation || !outbox) { retryingOutbox = false; return; }
        void outbox.retry().catch(report).finally(() => {
          retryingOutbox = false;
          if (retryOutboxAgain && attempt === generation) { retryOutboxAgain = false; retryOutbox(); }
        });
      }, 0);
    };
    outbox = createPersistentNostrOutbox({ storage: privateStorage, concurrency: 3,
      publish: async (event, _innerId, context:PublicationContext) => {
        check(attempt);
        // Superseded/expired positions are retired without network publication.
        // Their IDs remain in the private book so NDR's exact retry can be dropped.
        if ((context?.wireDeadline??wireDeadlines.get(_innerId)?.end??Infinity)<=now() || _innerId && orders && !orders.canPublish(_innerId)) return event;
        if ([1059, 1060].includes(event.kind) && (!authorizationChecked || !runtime?.getState().isCurrentDeviceRegistered || !hasMetadataPrivacyVersion(event))) throw new Error('This device is not authorized to send.');
        if (!canPublishToDevice(event, context, runtime?.getKnownAppKeysSnapshots() ?? [], runtime?.getSessionManager()?.getUserRecords())) throw new Error('The receiving device was removed.');
        const options={signal:controller.signal,onAccepted:retryOutbox};
        const receipt = await (transport.dispatch ? transport.dispatch(event,options) : transport.publish(event,options));
        check(attempt);
        if (!receipt.remoteAccepted) {
          if(receipt.pending)throw new PendingRelayAcceptance();
          throw new Error('No message server accepted this message.');
        }
        return event;
      },
      onPublished: async ({ innerEventId, context: rawContext }) => {
        if (!innerEventId) return;
        const context=rawContext as PublicationContext;
        if((context?.wireDeadline??wireDeadlines.get(innerEventId)?.end??Infinity)<=now())return;
        await orders?.sent(innerEventId, context?.recipientDeviceOwnerPubkey ?? context?.recipientOwnerPubkey);
        for (const [peer, messages] of conversations) {
          const message = messages.find(item => item.id === innerEventId && item.mine);
          if (message && (context?.recipientDeviceOwnerPubkey ?? context?.recipientOwnerPubkey)===peer) await saveMessage(peer, { ...message, delivery: 'sent' });
        }
      }, onError:failure=>{if(!(failure.error instanceof PendingRelayAcceptance))report();},
    });
    const outboundContext=(event:UnsignedEvent, id:string|undefined, context:PublicationContext):PublicationContext=>{
      const result=publicationContext(event,context,runtime?.getSessionManager()?.getUserRecords() ?? new Map()),end=wireDeadlines.get(id)?.end;
      const previous = event.kind === 1060 && result && !result.groupId && !result.recipientDevicePubkey
        ? recentSigners.get(event.pubkey) : undefined;
      const destination = previous
        ? { ...result, recipientDeviceOwnerPubkey: previous.owner, recipientDevicePubkey: previous.device }
        : result;
      return destination && end !== undefined ? { ...destination, wireDeadline: end } : destination;
    };
    const observedAuthorization = new Map([[account.proof.id, account.proof]]);
    let observedAt = -1, authorizationOverflow = false;
    const observeAuthorization = event => {
      if (event.kind !== 37368 || event.pubkey !== account.owner || !event.tags.some(tag => tag[0] === 'type' && tag[1] === 'app_keys_roster_snapshot')) return;
      try {
        if (authorizationOverflow) throw new Error('Device approval limit reached.');
        if (!observedAuthorization.has(event.id) && observedAuthorization.size >= 64) { authorizationOverflow = true; throw new Error('Device approval limit reached.'); }
        observedAuthorization.set(event.id, event);
        const latest = selectSignerRoster([...observedAuthorization.values()], account.owner);
        if (!latest) return;
        for (const [id, older] of observedAuthorization) if (older.created_at < latest.created_at) observedAuthorization.delete(id);
        if (observedAuthorization.size > 64) throw new Error('Conflicting device approvals.');
        observedAt = Math.max(observedAt, event.created_at);
        if (observedAt >= latest.created_at) { authorizationChecked = !!AppKeys.fromEvent(latest).getDevice(runtime.getState().currentDevicePubkey); chatStatus = authorizationChecked ? 'ready' : 'revoked'; }
      } catch { authorizationChecked = false; chatStatus = 'pending'; }
      notify();
    };
    runtime = new NdrRuntime({ storage: sessionStorage,
      nostrSubscribe: (filter, callback) => transport.subscribe([filter], { onEvent: event => {
        if (attempt !== generation) return;
        const wasAuthorized = authorizationChecked;
        observeAuthorization(event);
        Promise.resolve(callback(event)).then(() => {
          if (attempt === generation && status === 'ready' && authorizationChecked) {
            if (!wasAuthorized) {
              void runtime.republishInvite().catch(report);
              void recoverPreviousOutbox().catch(report);
            }
            retryOutbox(); scheduleBackground();
          }
          if(attempt===generation&&event.kind===37368&&event.pubkey!==account.owner)lookForLateDevices(event.pubkey);
        }).catch(report);
      } }, { signal: controller.signal }).close,
      nostrFetch: async filter => (await transport.query([filter], { signal: controller.signal })).events,
      nostrSign: signing,
      nostrEnqueue: async (event, id, context) => {
        const destination = outboundContext(event,id,context);
        await outbox.enqueue(event,id,destination);
        const oldKey = recovering.get(id);
        if (oldKey && destination?.recipientDevicePubkey && destination.recipientDevicePubkey === destination.recipientOwnerPubkey &&
            destination?.recipientDeviceOwnerPubkey === destination?.recipientOwnerPubkey) {
          check(attempt);
          await vault.del(oldKey);
        }
      },
      nostrPublish: (event, id, context) => outbox.publish(event,id, outboundContext(event,id,context)),
      onPublishError:failure=>{if(!(failure.error instanceof PendingRelayAcceptance))report();}, appKeysFetchTimeoutMs: 6000, appKeysFastTimeoutMs: 1500,
    });
    runtime.onStateChange(() => { if (attempt === generation) notify(); });
    const authorizedSender = (sender?:string, device?:string) => !!sender && !!device && (sender === device || runtime.getKnownAppKeysSnapshots().some(s => s.ownerPubkey === sender && s.appKeys.getDevice(device)));
    const verifyAuthorizedSender = async (sender?:string, device?:string) => {
      if (authorizedSender(sender, device)) return true;
      if (!sender || !device || sender === device) return false;
      await runtime.setupUser(sender).catch(() => {});
      check(attempt);
      return authorizedSender(sender, device);
    };
    runtime.onDurableSessionEvent([14,7,15,CHAT_SETTINGS_KIND], async (rumor, from, meta) => {
      check(attempt);
      const senderOwner = meta?.senderOwnerPubkey, senderDevice = meta?.senderDevicePubkey ?? meta?.fromDeviceId;
      if(rumor.kind===CHAT_SETTINGS_KIND) {
        if(!await verifyAuthorizedSender(senderOwner,senderDevice))return;
        const target=rumor.tags.find(t=>t[0]==='p')?.[1];
        if(rumor.tags.some(t=>t[0]==='l')||senderOwner!==account.owner&&target&&target!==account.owner)return;
        const peer=senderOwner===account.owner?target:senderOwner;
        if(HEX.test(peer??''))await adoptTimer(peer,rumor);
        return;
      }
      if(rumor.kind===7||rumor.kind===15){
        if(!HEX.test(senderOwner??'')||!await verifyAuthorizedSender(senderOwner,senderDevice))return;
        const targets=rumor.tags.filter(t=>t[0]==='e').map(t=>t[1]);
        const selfPeer=rumor.tags.find(t=>t[0]==='p')?.[1]??[...conversations].find(([,messages])=>messages.some(message=>targets.includes(message.id)))?.[0];
        const peer=senderOwner===account.owner?selfPeer:senderOwner;
        if(!peer||!conversations.has(peer))return;
        const accepted=await controls.receive(rumor,senderOwner,peer);
        const targetsToSettle=new Set(accepted.map(c=>c.target));
        if(targetsToSettle.size)await settleMessages(new Map([[peer,targetsToSettle]]));
        return;
      }
      if(isPrivateMatch(rumor)||rumor.tags.some(t=>t[0]===TRADE_TAG)){
        if(await verifyAuthorizedSender(senderOwner,senderDevice)) {
          if(isPrivateMatch(rumor)){await matches?.receive(rumor,senderOwner,senderDevice);void syncMatches();}
          else await tradeBook?.receive(rumor,senderOwner,senderDevice);check(attempt);notify();
        }
        return;
      }
      if(!await verifyAuthorizedSender(senderOwner,senderDevice))return;
      if(isPickupMessage(rumor)){
        await orders?.receivePickup(rumor,senderOwner!);
        return;
      }
      const projection = messageProjection(rumor, from, meta, account.owner,isOrderMessage(rumor)?follow:retention);
      if (isOrderMessage(rumor)) {
        // A transport/device key or a claimed JSON field never grants order roles.
        if (projection && !projection.message.mine && rumor.tags.some(t => t[0] === 'p' && t[1] !== account.owner)) return;
        const accepted = projection && HEX.test(senderOwner ?? '') ? await orders?.receive(rumor, senderOwner, senderDevice) : null;
        if(accepted){await pruneOrderQueues();followDeliveries();}
        if (accepted && !accepted.location) {await saveMessage(projection.pubkey, { ...projection.message, orderId: accepted.orderId,context:orderContext(accepted.orderId),system:true });if(!projection.message.mine&&senderOwner===projection.pubkey)await sendReceipt(projection.pubkey,[projection.message.id],'delivered').catch(report);}
        return;
      }
      if (projection) {
        if (!projection.message.mine && rumor.tags.some(t => t[0] === 'p' && t[1] !== account.owner)) return;
        const context=projection.message.context;
        if(context?.order_id&&!validOrderContext(context.order_id,projection.pubkey))delete projection.message.context;
        projection.message.orderId=projection.message.context?.order_id;
        await saveMessage(projection.pubkey, projection.message);
        if(!projection.message.mine&&senderOwner===projection.pubkey)await sendReceipt(projection.pubkey,[projection.message.id],'delivered').catch(report);
      }
    });
    runtime.onSessionEvent((rumor, from, meta) => {
      const device = meta?.senderDevicePubkey ?? meta?.fromDeviceId;
      if (rumor.kind !== DEVICE_SYNC_KIND || attempt !== generation || meta?.senderOwnerPubkey !== account.owner
        || device === runtime.getState().currentDevicePubkey) return;
      void (async () => {
        if (!await verifyAuthorizedSender(account.owner, device)) return;
        await followDevices(); check(attempt);
        await history?.receive(device, rumor.content, rumorMilliseconds(rumor) ?? rumor.created_at * 1000);
      })().catch(report);
    });
    await runtime.initManagers();
    check(attempt);
    const manager = await runtime.initSessionManager(account.owner);
    const own = manager.getKnownAppKeysSnapshots().find(snapshot => snapshot.ownerPubkey === account.owner);
    if (own) await runtime.applyTrustedAppKeysSnapshot(own);
    await runtime.applyVerifiedAppKeysEvent(account.proof);
    for (const event of runtime.getKnownAppKeysEvents()) if (event.pubkey === account.owner) observedAuthorization.set(event.id, event);
    await runtime.initForOwner(account.owner);
    check(attempt);
    sessionsReady = true;
    if (!justAuthorized) {
      try {
        const latest = await fetchSignerRoster(account.owner, getRelays(), controller.signal, transport);
        if (latest) { observeAuthorization(latest); await runtime.applyVerifiedAppKeysEvent(latest); }
        else {
          // No server has this person's device list, such as after they lost it or were replaced. Nobody can
          // reach a device without it, so announce the newest one known here again.
          const known = selectSignerRoster([...observedAuthorization.values()], account.owner);
          if (known) observeAuthorization(known);
          if (known && authorizationChecked) {
            if (known.id !== account.proof.id) { account = {...account, proof: known}; await vault.put('market/account', account); check(attempt); }
            await queuePublic(known as VerifiedEvent);
          } else if (!authorizationChecked) chatStatus = 'pending';
        }
      } catch { if (!authorizationChecked) chatStatus = 'pending'; }
    }
    check(attempt); chatStatus = authorizationChecked ? 'ready' : chatStatus; notify();
    if (authorizationChecked && runtime.getState().isCurrentDeviceRegistered) {
      void recoverPreviousOutbox().catch(report);
      void runtime.republishInvite().catch(report);
      retryOutbox();
    }
    return state();
  };
  async function queuePublicEvents(events:VerifiedEvent[]) {
    requireReady();
    const attempt=generation,stored=events.map(event=>structuredClone(event));
    if(publicQueue.size+new Set(stored.filter(event=>!publicQueue.has(event.id)).map(event=>event.id)).size>128)throw new Error('Too many updates are waiting to sync.');
    // Persist the complete publication before exposing any member to the worker.
    await vault.putMany(stored.map(event=>[`market/public/${event.id}`,event] as const));
    check(attempt);for(const event of stored)publicQueue.set(event.id,event);
    // The caller can show the saved listing as soon as its local transaction commits.
    // Relay dispatch and other views' projections belong on the next turn.
    setTimeout(() => {
      if (attempt !== generation || status !== 'ready') return;
      scheduleBackground();
      notify();
    }, 0);
    return stored.map(event=>({event:structuredClone(event),delivery:'queued',accepted:[]}));
  }
  async function queuePublic(event) { return (await queuePublicEvents([event]))[0]; }
  async function acceptPublic(event:VerifiedEvent,attempt:number) {
    check(attempt);if(!publicQueue.has(event.id))return;
    if (event.kind===0 && (!account.profileEvent || event.created_at>=account.profileEvent.created_at)) {account.profileEvent=event;account.displayName=JSON.parse(event.content).display_name||JSON.parse(event.content).name;await vault.put('market/account',account);}
    if(event.kind===COLLECTION_KIND)rememberAcceptedCollection(event);
    await vault.del(`market/public/${event.id}`);check(attempt);publicQueue.delete(event.id);notify();
  }
  async function syncPublic() {
    if (syncing || status !== 'ready') return syncing;
    const attempt = generation, attempted = new Set();
    syncing = (async () => {
      for (const event of publicQueue.values()) {
        check(attempt); attempted.add(event.id);
        const options={relays:publicAccountEvent(event)?getPublicRelays():getRelays(),signal:controller.signal,onAccepted:()=>{void acceptPublic(event,attempt).catch(()=>{});}};
        let receipt;
        try { receipt = await (transport.dispatch ? transport.dispatch(event,options) : transport.publish(event,options)); } catch { check(attempt); continue; }
        check(attempt);
        if (receipt.remoteAccepted)await acceptPublic(event,attempt);
      }
    })().catch(()=>{}).finally(()=>{if(attempt===generation){syncing=undefined;notify();if([...publicQueue.keys()].some(id=>!attempted.has(id)))queueMicrotask(()=>void syncPublic());}});
    return syncing;
  }
  async function syncProfile() {
    if (syncingProfile || !profilePatch || !signer || status !== 'ready') return syncingProfile;
    const attempt = generation;
    syncingProfile = (async () => {
      if (profilePatch && signer) {
        const patch = profilePatch;
        const cached = account.profileEvent;
        const response = account.freshOwner && !cached ? {events:[],complete:true} : await transport.query([{kinds:[0],authors:[account.owner],limit:20}],{relays:getPublicRelays(),signal:controller.signal});
        check(attempt);
        const latest = [...response.events,...(cached?[cached]:[])].sort((a,b)=>b.created_at-a.created_at||a.id.localeCompare(b.id))[0];
        if (!latest && !response.complete) throw new Error('Profile update is waiting for a connection.');
        const previous = latest ? JSON.parse(latest.content) : {};
        if (!previous || typeof previous !== 'object' || Array.isArray(previous)) throw new Error('Existing profile is unreadable.');
        const created_at = Math.max(now(),(latest?.created_at??0)+1);
        if (created_at > now()+300) throw new Error('Profile update is dated too far ahead.');
        const event = await signing({kind:0,tags:[],created_at,content:JSON.stringify({...previous,name:patch.name,display_name:patch.name,...(patch.picture!==undefined?{picture:patch.picture}:{})})});
        await queuePublic(event); check(attempt);
        account.profileEvent=event; account.displayName=patch.name; await vault.put('market/account',account);
        if (profilePatch === patch) {await vault.del('market/profile-patch');check(attempt);profilePatch=undefined;}
      }
    })().catch(() => {}).finally(() => { if (attempt === generation) { syncingProfile = undefined; notify(); } });
    return syncingProfile;
  }
  async function activateChat() {
    if (activation || runtime || status !== 'ready') return activation;
    const attempt=generation;
    activation=(async()=>{
      if (account.freshOwner && !account.proof && account.mode==='local') {
        // A new identity has no older devices to discover. Its own signed proof
        // authorizes this device; server acknowledgement only confirms delivery.
        const draft=prepareSignerAuthorization(account.owner,getPublicKey(Uint8Array.from(account.deviceSecret)),null);
        const proof=validateSignerAuthorization(draft,await signing(draft));check(attempt);
        account={...account,proof,installed:true};
        // Saved with its place in the queue: closing the page in between would leave a device nobody can reach.
        await vault.putMany([['market/account',account],[`market/public/${proof.id}`,proof]]);check(attempt);
        await queuePublic(proof);await startRuntime({justAuthorized:true});
      } else if (!account.proof || account.installed===false) {
        if (!enrollmentSigner && account.mode==='extension') {
          const nip07=extension();if(nip07&&await nip07.getPublicKey()===account.owner){check(attempt);signer=enrollmentSigner=draft=>nip07.signEvent(draft);}
        } else if (!enrollmentSigner && account.mode==='shared') {
          const shared=sharedSigner(account.owner);if(shared&&await shared.getPublicKey()===account.owner){check(attempt);signer=enrollmentSigner=draft=>shared.signEvent(draft);}
        }
        if (!enrollmentSigner) {chatStatus='pending';return;}
        const result=await authorizeSignerDevice({owner:account.owner,runtime:transport,relays:getRelays(),signal:controller.signal,
          signEvent:enrollmentSigner,freshOwner:account.freshOwner===true&&!account.proof,deviceSecret:Uint8Array.from(account.deviceSecret),
          onAuthorized:(event,device)=>{const info=enrollmentRemote?.linkInfo;if(info!==undefined&&(!info||info.v!==1||info.linkId!==enrollmentRemote.transportPubkey||info.device!==device||!HEX.test(info.approver)||!AppKeys.fromEvent(event).getDevice(info.approver)))throw new Error('Invalid device-link approval.');},
          onPrepared:async({event,deviceSecret})=>{check(attempt);account={...account,deviceSecret:Array.from(deviceSecret),proof:event};await vault.put('market/account',account);},
        });
        result.deviceSecret.fill(0);check(attempt);account.installed=true;await vault.put('market/account',account);
        const remoteSession = !enrollmentRemote?.linkInfo
          && isSharedLoginEnabled()
          && canExportRemoteSignerSessionToSharedLogin(enrollmentRemote?.permissions)
          ? enrollmentRemote?.exportRemoteSignerSession(account.owner)
          : null;
        enrollmentRemote?.close();enrollmentRemote=undefined;
        if (remoteSession) {
          void sharedLogin.importRemoteSigner(remoteSession, { timeoutMs: 3_500 })
            .then(() => {
              if (account?.mode === 'linked' && account.owner === remoteSession.pubkey) {
                sharedLogin.selectLocalAccount(account.owner);
              }
            })
            .catch(() => null);
        }
        await startRuntime({justAuthorized:true});
      } else await startRuntime();
      check(attempt);
      for(const pubkey of new Set([...conversations.keys(),...(orders?.pickupPeers()??[])]))void runtime?.setupUser(pubkey).catch(report);
      followDeliveries();void syncOrders();void syncControls();void syncMatches();void syncTradeJobs();void followDevices();
    })().catch(()=>{if(attempt===generation&&status==='ready'){chatStatus='pending';notify();}}).finally(()=>{if(attempt===generation)activation=undefined;});
    return activation;
  }
  let lateTimer:ReturnType<typeof setTimeout>|undefined;const latePeers=new Set<string>();
  /** The chat library first sends what waits for the devices on that list. */
  function lookForLateDevices(peer:string) {
    latePeers.add(peer);
    lateTimer??=setTimeout(()=>{lateTimer=undefined;const peers=[...latePeers];latePeers.clear();for(const one of peers)void late?.check(one).catch(report);},500);
    lateTimer.unref?.();
  }
  function needsBackground() {
    if (!runtime || !canSend()) return true;
    if (publicQueue.size > 0 || !!profilePatch) return true;
    if ((orders?.jobs().length ?? 0) > 0) return true;
    if ((controls?.jobs().length ?? 0) > 0) return true;
    if ((matches?.jobs().length ?? 0) > 0 || (matches?.aliasJobs().length ?? 0) > 0) return true;
    if ((tradeBook?.jobs().length ?? 0) > 0) return true;
    if ((otherDevices()?.others.length ?? 0) > 0) return true;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    return false;
  }
  function scheduleBackground() {
    if(status!=='ready'||controller?.signal.aborted)return;
    void activateChat();void syncPublic();void syncProfile();void syncOrders();void syncControls();void syncMatches();void syncTradeJobs();void followDevices();
    if(!retryTimer && needsBackground()){retryTimer=setTimeout(()=>{retryTimer=undefined;scheduleBackground();},15000);retryTimer.unref?.();}
  }
  async function sendReceipt(peer:string,ids:string[],type:'delivered'|'seen'){
    if(!controls?.preferences()[type])return;
    const eligible=ids.filter(id=>{const message=conversations.get(peer)?.find(m=>m.id===id);return message&&!message.mine&&(message._chat?.sentReceipt!=='seen'&&(type==='seen'||message._chat?.sentReceipt!=='delivered'));}).slice(0,128);
    if(!eligible.length)return;await controls.receipt(peer,eligible,type);
    await settleMessages(new Map([[peer,new Set(eligible)]]));
    queueMicrotask(()=>void syncControls());
    scheduleBackground();
  }
  async function syncTradeJobs(){
    if(syncingTrades || !tradeBook || !canSend())return;
    const attempt=generation,book=tradeBook,activeRuntime=runtime;
    syncingTrades=(async()=>{for(const job of book.jobs()){
      check(attempt);
      if(!job.expires||job.expires>now()){await activeRuntime.sendEvent(job.peer,job.rumor);check(attempt);await late?.sent(job.peer,job.rumor);}
      check(attempt);await book.handed(job.rumor.id);
    }})().catch(report).finally(()=>{if(attempt===generation)syncingTrades=undefined;});
    return syncingTrades;
  }
  async function syncControls(){
    if(syncingControls||!controls||!canSend())return syncingControls;
    const attempt=generation,book=controls,activeRuntime=runtime,attempted=new Set<string>();
    syncingControls=(async()=>{for(const job of book.jobs()){check(attempt);attempted.add(job.rumor.id);await activeRuntime.sendEvent(job.peer,job.rumor);check(attempt);await book.handed(job.rumor.id);}})().catch(report).finally(()=>{if(attempt===generation){syncingControls=undefined;if(book.jobs().some(job=>!attempted.has(job.rumor.id)))queueMicrotask(()=>void syncControls());}});
    return syncingControls;
  }
  // Alias scopes get their own anonymous receive connections, apart from the account's.
  const aliasSubscriptions=new Map<string,{close():void}>();
  function syncAliasSubscriptions(){
    if(!matches||!transport||status!=='ready'){for(const sub of aliasSubscriptions.values())sub.close();aliasSubscriptions.clear();return;}
    const attempt=generation,book=matches,wanted=new Map(book.aliasFilters().map(s=>[s.scope,s.filter]));
    for(const [scope,sub] of aliasSubscriptions)if(!wanted.has(scope)){sub.close();aliasSubscriptions.delete(scope);}
    for(const [scope,filter] of wanted){
      if(aliasSubscriptions.has(scope))continue;
      try{aliasSubscriptions.set(scope,transport.subscribe([filter],{onEvent:event=>{
        if(attempt!==generation)return;
        void book.aliasReceive(event).then(handled=>{if(handled&&attempt===generation){notify();void syncMatches();}}).catch(report);
      }},{signal:controller?.signal}));}catch{report();}
    }
  }
  async function syncMatches(){
    syncAliasSubscriptions();
    if(syncingMatches||!matches||!canSend()||!matches.jobs().length&&!matches.aliasJobs().length)return syncingMatches;
    const attempt=generation,book=matches,activeRuntime=runtime;
    syncingMatches=(async()=>{
      for(const job of book.jobs()){
        check(attempt);
        if(!book.jobs().some(j=>j.rumor.id===job.rumor.id))continue;
        await activeRuntime.sendEvent(job.peer,job.rumor);
        check(attempt);await book.handed(job.rumor.id);
      }
      // Each alias event goes out on its own send-only connection.
      for(const job of book.aliasJobs()){
        check(attempt);
        const receipt=await transport.publish(job.event,{signal:controller?.signal});
        check(attempt);
        if(receipt.remoteAccepted)await book.aliasPublished(job.event.id);
      }
      syncAliasSubscriptions();
    })().catch(report).finally(()=>{if(attempt===generation)syncingMatches=undefined;});
    return syncingMatches;
  }
  /** Passes a courier's progress on to the goods order. State decides what is left to do, so repeating it is harmless. */
  function followDeliveries() {
    const attempt=generation,book=orders;
    void book?.followDeliveries().then(changed=>{if(changed&&attempt===generation)void syncOrders();}).catch(report);
  }
  async function syncOrders() {
    if(syncingOrders || !orders || !canSend())return syncingOrders;
    const attempt=generation,book=orders,activeRuntime=runtime,attempted=new Set();
    syncingOrders=(async()=>{
      await book.prune();await pruneOrderQueues();
      for(const job of book.jobs()){
        check(attempt);
        attempted.add(job.id);
        if(!book.canPublish(job.id))continue;
        if(job.handed){void activeRuntime.setupUser(job.recipient).catch(report);continue;}
        try{
          // The exact rumor was durably saved with the local order before this
          // background discovery/encryption step. Retries reuse its ID and tags.
          await activeRuntime.sendEvent(job.recipient,job.rumor);check(attempt);
          if(job.action!=='location')await late?.sent(job.recipient,job.rumor);
          await book.handed(job.id);
          if(job.action!=='location' && !isPickupMessage(job.rumor))await saveMessage(job.recipient,{id:job.id,text:job.rumor.content,mine:true,createdAt:job.rumor.created_at,...(rumorMilliseconds(job.rumor)!==undefined?{createdAtMs:rumorMilliseconds(job.rumor)}:{}),delivery:book.jobs().some(item=>item.id===job.id)?'queued':'sent',orderId:job.orderId,context:orderContext(job.orderId),system:true});
        }catch{check(attempt);report();}
      }
    })().catch(()=>{}).finally(()=>{if(attempt===generation){syncingOrders=undefined;if(book.jobs().some(job=>!job.handed&&!attempted.has(job.id)))queueMicrotask(()=>void syncOrders());}});
    return syncingOrders;
  }
  async function openLocal() {
    const attempt=generation;
    account=await vault.get<AccountRecord>('market/account');check(attempt);
    if(!account||!HEX.test(account.owner))throw new Error('This profile could not be opened.');
    if(!account.deviceSecret){account.deviceSecret=Array.from(generateSecretKey());await vault.put('market/account',account);}
    if(!Array.isArray(account.deviceSecret)||account.deviceSecret.length!==32)throw new Error('This device key is unavailable.');
    if(account.mode==='local'){
      ownerSecret=Uint8Array.from(account.ownerSecret??[]);
      if(ownerSecret.length!==32||getPublicKey(ownerSecret)!==account.owner)throw new Error('This profile key is unavailable.');
      signer=enrollmentSigner=draft=>finalizeEvent(draft,ownerSecret);
    }
    controller??=new AbortController();transport??=transportFactory();
    if(typeof window!=='undefined')window.addEventListener('online',()=>{if(attempt===generation)scheduleBackground();},{signal:controller.signal});
    tradeBook=createMarketTrades(vault,account.owner,getPublicKey(Uint8Array.from(account.deviceSecret)),()=>check(attempt));
    await tradeBook.load();check(attempt);
    controls=createChatControls({vault,owner:account.owner,device:getPublicKey(Uint8Array.from(account.deviceSecret)),check:()=>check(attempt)});await controls.load();check(attempt);
    late=createLateDevices({vault,now,current:id=>orders.canPublish(id),send:(peer,rumor)=>runtime.sendEvent(peer,rumor,undefined,{includeLocalSiblings:false}),
      devicesOf:peer=>canSend()?runtime.getKnownAppKeysSnapshots().find(snapshot=>snapshot.ownerPubkey===peer)?.appKeys.getAllDevices()??[]:[]});await late.load();check(attempt);
    retention=await vault.get<Retention>('market/chat-retention')??follow;
    chatTimers=await vault.get<Record<string,Timer>>('market/chat-timers')??{};
    conversations.clear();
    for(const key of await vault.list('market/messages/'))conversations.set(key.slice('market/messages/'.length),await vault.get<ChatMessage[]>(key));
    await updateRetention();
    accountNotices=merchantNotices({transport,getRelays,accountVault:()=>{check(attempt);if(status!=='ready')throw Error('Unlock your profile.');return vault;},
      hasChat:key=>key===account.owner || !!runtime?.getKnownAppKeysSnapshots().some(s=>s.ownerPubkey===key&&s.appKeys.getAllDevices().length) || hasExistingSessionWithRecipient(runtime?.getSessionUserRecords(),key),
      onAccepted:(peer,at)=>saveMessage(peer,noticeMessageRow(at))});
    const deviceSecret=[...account.deviceSecret];
    matches=createMatchBook(vault,account.owner,getPublicKey(Uint8Array.from(deviceSecret)),notify,()=>check(attempt),undefined,()=>Uint8Array.from(deviceSecret));
    await matches.load();check(attempt);
    orders=createOrderBook({vault,developerMint,handoffKeys:{deviceSecret:()=>Uint8Array.from(account.deviceSecret),accountSigner:()=>signer && signing},owner:account.owner,device:getPublicKey(Uint8Array.from(account.deviceSecret)),notify,check:()=>check(attempt)});
    await orders.load();check(attempt);
    const pendingControls=new Map<string,Set<string>>();
    for(const [peer,messages] of conversations){
      for(const message of messages){
        if(controls.pendingFor(peer,message.id).length){
          let ids=pendingControls.get(peer);if(!ids){ids=new Set();pendingControls.set(peer,ids);}
          ids.add(message.id);
        }
      }
    }
    if(pendingControls.size)await settleMessages(pendingControls);
    publicQueue=new Map();
    for(const key of await vault.list('market/public/')){const event=verifiedPrivateEvent(await vault.get(key));if(event&&event.pubkey===account.owner&&(publicAccountEvent(event)||(event.kind===37368&&event.id===account.proof?.id)))publicQueue.set(event.id,event);}
    profilePatch=await vault.get<{name:string;picture?:string}>('market/profile-patch');
    check(attempt);status='ready';error='';chatStatus='connecting';held=undefined;notify();scheduleBackground();
    void openServerCopy(attempt).catch(()=>{});
    if(account.mode==='extension'&&!signer){const nip07=extension();if(nip07)void nip07.getPublicKey().then(owner=>{if(attempt===generation&&owner===account.owner){signer=enrollmentSigner=draft=>nip07.signEvent(draft);notify();scheduleBackground();}}).catch(()=>{});}
    if(account.mode==='shared'&&!signer){const shared=sharedSigner(account.owner);if(shared)void shared.getPublicKey().then(owner=>{if(attempt===generation&&owner===account.owner){signer=enrollmentSigner=draft=>shared.signEvent(draft);notify();scheduleBackground();}}).catch(()=>{});}
    return state();
  }
  const authorize = async ({owner,mode,sign,password,localSecret,remote,freshOwner=false,words,wordsMadeHere}:{words?:string;wordsMadeHere?:boolean;owner:string;mode:AccountMode;sign:AccountSigner;password?:string;localSecret?:Uint8Array;remote?:RemoteSigner;freshOwner?:boolean;signal?:AbortSignal;onCommitting?:()=>void}) => {
    const attempt=generation;
    try {
      if(runtime||status==='ready')throw new Error('A profile is already open on this device.');
      transport?.close();transport=transportFactory();controller?.abort();controller=new AbortController();
      const existing=(await vault.status()).exists;check(attempt);
      if(existing){
        await vault.unlock(password);
        const saved=await vault.get<AccountRecord>('market/account');
        check(attempt);
        if(saved?.owner!==owner){vault.lock();throw new Error('A different profile is saved on this device.');}
        account=saved;
        if(words&&saved.words!==words){account={...saved,words};await vault.put('market/account',account);check(attempt);}
      } else {
        account={owner,mode,installed:false,freshOwner,deviceSecret:Array.from(generateSecretKey()),...(localSecret?{ownerSecret:Array.from(localSecret)}:{}),...(words?{words,...(wordsMadeHere?{wordsMadeHere:true as const}:{})}:{})};
        await vault.create({'market/account':account},{password});
      }
      savedStatus=await vault.status();check(attempt);
      enrollmentSigner=sign;enrollmentRemote=remote;signer=mode==='linked'?undefined:sign;
      return await openLocal();
    } catch (cause) {
      if (attempt === generation && status !== 'ready') {
        vault.lock();
        account = undefined;
      }
      throw cause;
    } finally {
      localSecret?.fill(0);
    }
  };
  /** Closes everything that belongs to the open account except the unlocked storage. */
  async function stop({keepSigner=false}={}) {
    generation++; controller?.abort();
    const closing = outbox?.close(); runtime?.close(); transport?.close();
    // Writes from before another tab took over cannot be saved here; that tab has the newer data.
    await Promise.allSettled([closing, messageWrites, vault.flush(), orders?.flush(), controls?.flush(), late?.flush(), matches?.flush(), tradeBook?.flush()]);
    ownerSecret?.fill(0); runtime = outbox = transport = ownerSecret = undefined; messageWrites = Promise.resolve();
    late=undefined;clearTimeout(lateTimer);lateTimer=undefined;latePeers.clear();history=undefined;openingHistory=undefined;serverCopy?.close();serverCopy=undefined;devicesFollowed=false;sharedHistory=undefined;waitingForgotten=false;matches=undefined;syncingMatches=undefined;for(const sub of aliasSubscriptions.values())sub.close();aliasSubscriptions.clear();tradeBook=undefined;syncingTrades=undefined;controls=undefined;syncingControls=undefined;orders=undefined;syncingOrders=undefined;
    authorizationChecked = false; conversations.clear();activation=syncing=syncingProfile=undefined;clearTimeout(retryTimer);retryTimer=undefined;controller=undefined;
    if(!keepSigner){postingRemote?.close();postingTransport?.close();enrollmentRemote?.close();postingRemote=postingTransport=enrollmentRemote=undefined;signer=enrollmentSigner=undefined;}
  }
  /** Catches up with what another tab saved, then runs the account here again. */
  function resume():Promise<unknown> {
    if(!paused)return resuming??Promise.resolve();
    const stopped=paused;
    return resuming=(async()=>{
      await stopped;await turn?.acquire();
      const owner=account?.owner;
      await vault.refresh();
      if((await vault.get<AccountRecord>('market/account'))?.owner!==owner)throw new Error('A different profile is open in another tab. Reload this page.');
      // Keep the last view on screen until the saved one is ready.
      held=state();
      try{await stop({keepSigner:true});paused=undefined;await openLocal();}finally{held=undefined;}
    })().finally(()=>{resuming=undefined;});
  }
  const client = {
    state,
    sellerNotices:()=>accountNotices,
    /** Sends another of this person's devices what came before it joined, or does not. */
    async shareHistory(device:string,share:boolean){requireChat();await followDevices();if(!history)throw new Error('That device is not signed in to your profile.');await history.answer(device,share);void followDevices();},
    /** The person's choice whether this device keeps a locked copy of orders and messages on our server. */
    async setServerCopy(on:boolean){requireReady();if(!serverCopy)throw Error('This profile has no 12 words.');await serverCopy.set(on);},
    async declineServerCopy(){requireReady();await serverCopy?.decline();},
    async lookForCopies(){if(status==='ready')await serverCopy?.look();},
    async removeCopy(entry:string){requireReady();await serverCopy?.remove(entry);},
    async refreshHistory(){if(status==='ready')await updateRetention();},
    async setRetention(policy:Retention) { requireReady();await updateRetention(policy); },
    async setChatTimer(peer:string,seconds:number|null) {
      requireChat();if(!canSend()||!conversations.has(peer))throw Error('Open an authorized private chat first.');
      if(seconds!==null&&!validSeconds(seconds))throw Error('Choose a positive duration.');
      const rumor=await runtime.setChatSettingsForPeer(peer,seconds);await adoptTimer(peer,rumor);
    },
    knowsMerchantChat: (key:string) => !!runtime?.getKnownAppKeysSnapshots().some(s => s.ownerPubkey === key && s.appKeys.getAllDevices().length) || hasExistingSessionWithRecipient(runtime?.getSessionUserRecords(),key),
    privateMatchView:()=>matches?.view()??null,
    privateMatchWaiting:()=>matches?.waiting()??0,
    privateMatchChats:()=>matches?.aliasChats()??[],
    async privateMatchRead(chat:string){requireReady();await matches.aliasRead(chat);},
    async privateMatchSend(chat:string,text:string){
      requireReady();
      if(!canSend())throw Error('Authorize this device before sending a private match.');
      await matches.aliasSend(chat,text);scheduleBackground();
    },
    async privateMatch(action:MatchAction,listing?:Parameters<typeof matches.action>[1]){
      requireReady();
      if(action.op!=='enable'&&!canSend())throw Error('Authorize this device before sending a private match.');
      if(action.op==='reveal'){
        // Explicit only: the profile key vouches for this chat's alias, nothing else.
        const proof=await signing(matches.revealDraft(action.proposal));
        await matches.aliasReveal(action.proposal,proof);scheduleBackground();return;
      }
      await matches.action(action,listing);scheduleBackground();
    },
    async restore() {
      const attempt = generation;
      savedStatus = await vault.status();
      check(attempt);
      if (!savedStatus.exists) return state();
      if (!savedStatus.password) return this.unlock();
      status = 'locked'; notify();
      return state();
    },
    async unlock(password?:string) {
      const attempt = generation;
      await vault.unlock(password);
      check(attempt);
      account = await vault.get<AccountRecord>('market/account');
      return openLocal();
    },
    async createAccount({ password }:{password?:string} = {}) {
      let key, words:string|undefined;
      const existing = (await vault.status()).exists;
      if (existing) {
        await vault.unlock(password); const pending = await vault.get<AccountRecord>('market/account');
        if (pending?.installed !== false || pending.mode !== 'local') { vault.lock(); throw new Error('An account already exists on this device.'); }
        key = Uint8Array.from(pending.ownerSecret);
      } else {
        // The words come first and the key from them, so that they alone bring this profile back.
        const recovery = await import('../recovery-words.ts');
        words = recovery.newWords(); key = recovery.profileSecret(words);
      }
      return authorize({ words, wordsMadeHere: true, owner: getPublicKey(key), mode: 'local', sign: draft => finalizeEvent(draft, key), password, localSecret: key, freshOwner: !existing });
    },
    async loginWithKey({ key, password }:{key?:string|Uint8Array;password?:string} = {}) {
      const recovery = typeof key === 'string' && looksLikeWords(key) ? await import('../recovery-words.ts') : undefined;
      const words = recovery?.readWords(key as string), bytes = recovery ? recovery.profileSecret(words) : secretBytes(key);
      return authorize({ words, owner: getPublicKey(bytes), mode: 'local', sign: draft => finalizeEvent(draft, bytes), password, localSecret: bytes });
    },
    async loginWithExtension({ password }:{password?:string} = {}) {
      const attempt = generation;
      const nip07 = extension();
      if (!nip07) throw new Error('Install or enable a Nostr signer extension.');
      const owner = await nip07.getPublicKey();
      check(attempt);
      if (!HEX.test(owner)) throw new Error('Invalid account from signer.');
      return authorize({ owner, mode: 'extension', sign: draft => nip07.signEvent(draft), password });
    },
    async loginWithShared({ pubkey, name, freshOwner = false, password, persistSelection = true, words, wordsMadeHere }:{words?:string;wordsMadeHere?:boolean;pubkey:string;name?:string;freshOwner?:boolean;password?:string;persistSelection?:boolean}) {
      const attempt = generation;
      const normalized = pubkey.trim().toLowerCase();
      if (!HEX.test(normalized)) throw new Error('Invalid account from Iris Login.');
      const shared = sharedSigner(normalized);
      if (!shared) throw new Error('Iris Login is unavailable.');
      const owner = await shared.getPublicKey();
      check(attempt);
      if (owner.toLowerCase() !== normalized) throw new Error('Account changed in Iris Login.');
      const next = await authorize({ owner: normalized, mode: 'shared', sign: draft => shared.signEvent(draft), password, freshOwner, words, wordsMadeHere });
      if (persistSelection && isSharedLoginEnabled()) {
        await sharedLogin.selectSharedAccount(normalized, name ? { name } : undefined);
      }
      return next;
    },
    async loginWithSigner({ password, bunkerLink, signal = new AbortController().signal, onConnectionLink, onAuthUrl, onCommitting }:SignerLoginOptions = {}) {
      const attempt = generation;
      const signerTransport = transportFactory();
      const remote = new RemoteSigner({ runtime: signerTransport, relays: getRelays(), bunkerLink, signal, onConnectionLink, onAuthUrl, onClose: () => signerTransport.close() });
      try {
        const owner = await remote.connect();
        check(attempt);
        const next = await authorize({ owner, mode: 'linked', sign: draft => remote.signEvent(draft), remote, password, signal, onCommitting });
        if (isSharedLoginEnabled()) sharedLogin.selectLocalAccount(owner);
        return next;
      } catch(cause) {remote.close();signerTransport.close();throw cause;}
    },
    async reconnect() {
      requireReady();
      await stop();
      paused=undefined;
      return openLocal();
    },
    paused:()=>!!paused,
    /** Stops this tab's account while another tab uses it. What is on screen stays readable. */
    pause():Promise<unknown> {
      if(resuming)return resuming.catch(()=>{}).then(()=>client.pause());
      if(status!=='ready'||paused)return paused??Promise.resolve();
      return paused=(async()=>{generation++;controller?.abort();clearTimeout(retryTimer);retryTimer=undefined;
        const closing=outbox?.close();runtime?.close();transport?.close();for(const sub of aliasSubscriptions.values())sub.close();aliasSubscriptions.clear();
        await Promise.allSettled([closing,messageWrites]);await vault.pause();})();
    },
    resume,
    async connectExtensionSigner() {
      requireReady();
      const nip07 = extension();
      if (!nip07 || await nip07.getPublicKey() !== account.owner) throw new Error('Choose the same account in your Nostr signer.');
      postingRemote?.close(); postingTransport?.close();
      signer = draft => nip07.signEvent(draft); notify(); return state();
    },
    async connectPostingSigner({ bunkerLink, signal = new AbortController().signal, onConnectionLink, onAuthUrl }:SignerLoginOptions = {}) {
      requireReady();
      const attempt = generation, owner = account.owner;
      const channel = transportFactory();
      let remote;
      remote = new RemoteSigner({ runtime: channel, relays: getRelays(), bunkerLink, signal, onConnectionLink, onAuthUrl,
        permissions: ['sign_event:0', 'sign_event:3', 'sign_event:30402', 'sign_event:38383', 'sign_event:30405', 'sign_event:30406', 'sign_event:7368', 'sign_event:31555', 'sign_event:24242'], timeoutMs: 15 * 60_000,
        onClose: () => {
          channel.close();
          if (postingRemote === remote) { postingRemote = postingTransport = undefined; signer = undefined; notify(); }
        },
      });
      try {
        if (await remote.connect() !== owner) throw new Error('Choose the same account in your Nostr signer.');
        check(attempt);
        postingRemote?.close(); postingTransport?.close();
        postingRemote = remote; postingTransport = channel;
        signer = draft => remote.signEvent(draft); notify();
        const remoteSession = isSharedLoginEnabled()
          && canExportRemoteSignerSessionToSharedLogin(remote.permissions)
          ? remote.exportRemoteSignerSession(owner)
          : null;
        if (remoteSession) {
          void sharedLogin.importRemoteSigner(remoteSession, { timeoutMs: 3_500 })
            .then(() => {
              if (account?.mode === 'linked' && account.owner === remoteSession.pubkey) {
                sharedLogin.selectLocalAccount(account.owner);
              }
            })
            .catch(() => null);
        }
        return state();
      } catch (cause) { remote.close(); channel.close(); throw cause; }
    },
    async open(pubkey) {
      requireReady();
      if (!HEX.test(pubkey)) throw new Error('Invalid person.');
      if (!conversations.has(pubkey)) { await vault.put(`market/messages/${pubkey}`, []); conversations.set(pubkey, []); notify(); }
      if(runtime)void runtime.setupUser(pubkey).catch(report);
      return state().conversations.find(item => item.pubkey === pubkey);
    },
    async send(pubkey, text, context?:MessageContext) {
      requireReady();
      if (!canSend()) throw new Error('This device is not authorized to send.');
      if (!HEX.test(pubkey) || typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw new Error(typeof text === 'string' && containsCashu(text) ? 'This payment code is too long for a message. Add it to your wallet and send the money from there.' : 'Write a message of up to 16,000 characters.');
      if(context&&(!validMessageContext(context)||context.order_id&&!validOrderContext(context.order_id,pubkey)))throw new Error('This order is not shared with this person.');
      if(!conversations.has(pubkey)){await vault.put(`market/messages/${pubkey}`,[]);conversations.set(pubkey,[]);}
      lastChatMs=Math.max(Date.now(),lastChatMs+1,...(conversations.get(pubkey)??[]).filter(message=>message.mine).map(message=>messageMilliseconds(message)+1));
      const seconds=chatTimers[pubkey]?.seconds;
      const rumor = await runtime.sendMessage(pubkey, text, {expiration:seconds?{ttlSeconds:seconds}:null,tags:[...contextTags(context),['ms',String(lastChatMs)]]});
      void late?.sent(pubkey,rumor).catch(report);
      const expiresAt = getExpirationTimestampSeconds(rumor);
      const diagnostics = await runtime.queuedMessageDiagnostics(rumor.id);
      const queued = diagnostics.some(entry=>entry.ownerPubkey===pubkey)||await hasQueuedRecipientEnvelope(rumor.id,pubkey);
      const delivery = queued ? 'queued' : (expiresAt !== undefined && expiresAt <= now()) ? 'failed' : 'sent';
      await saveMessage(pubkey, { id: rumor.id, text, context,orderId:context?.order_id,mine: true, createdAt: rumor.created_at,expiresAt,...(rumorMilliseconds(rumor)!==undefined?{createdAtMs:rumorMilliseconds(rumor)}:{}), delivery });
      return rumor.id;
    },
    async react(peer:string,messageId:string,emoji:string){
      requireReady();if(!canSend())throw Error('This device is not authorized to send.');
      const message=conversations.get(peer)?.find(m=>m.id===messageId);if(!message)throw Error('Message not found in this conversation.');
      await controls.reaction(peer,message,emoji);await saveMessage(peer,message);scheduleBackground();
    },
    async markSeen(peer:string,messageIds:string[]){requireReady();if(!HEX.test(peer)||!Array.isArray(messageIds)||messageIds.length>128)throw Error('Choose visible messages in this conversation.');await sendReceipt(peer,messageIds,'seen');},
    async setReceiptPreferences(patch:Partial<ReceiptPreferences>){requireReady();await controls.setPreferences(patch);notify();},
    async requestOrder(listing:OrderListing, options?:OrderRequestOptions) {
      requireReady();
      if((options?.escrowTradeId!=null || options?.escrowProvider!=null) && !marketplaceToolEnabled('escrow',account.owner))throw Error('Enable escrow in Settings to request an escrow order.');
      const order=await orders.request(listing,options);scheduleBackground();return order;
    },
    async acknowledgeOrderPickup(id:string){requireReady();const code=await orders.acknowledgeOrderPickup(id);scheduleBackground();return code;},
    async confirmOrderPickup(id:string){requireReady();const order=await orders.confirmOrderPickup(id);scheduleBackground();return order;},
    async showPickupReceipt(id:string,reference?:string){requireReady();return orders.showPickupReceipt(id,reference);},
    async verifyPickupReceipt(id:string,receipt:string){requireReady();return orders.verifyPickupReceipt(id,receipt);},
    async showOrderHandoff(id:string,kind:HandoffKind){requireReady();return orders.showHandoff(id,kind);},
    /** A valid code says the goods changed hands, so nobody has to say that once more. */
    async checkOrderHandoff(id:string,kind:HandoffKind,qr:string){
      requireReady();await orders.checkHandoff(id,kind,qr);
      if(qr.startsWith('iris-handoff:2:'))await orders.confirmOrderPickup(id);
      await orders.followDeliveries();scheduleBackground();
    },
    async requestDelivery(sourceOrderId:string, serviceListing:OrderListing, destination:DeliveryPlace, pickup?:DeliveryPlace, note='') { requireReady();const order=await orders.requestDelivery(sourceOrderId,serviceListing,destination,pickup,note);scheduleBackground();return order; },
    async updateOrder(id:string, patch:OrderPatch) { requireReady();const order=await orders.update(id,patch);await pruneOrderQueues();followDeliveries();scheduleBackground();return order; },
    /** Remembers what became of a payment code, so that nobody is asked to collect it again. Money comes in once: when somebody
     * sent the same code twice, only the message it was collected from says so, and the others are used up. */
    async foundMoney(token:string,found:MoneyFound,came?:string,orderId?:string) {
      requireReady();if(!token)return;
      const back=new Map<string,string[]>();
      await changeChats(()=>{
        // What is known to be in the wallet stays known, whatever a later try says.
        const codes=codesFromOthers(token).sort((a,b)=>messageMilliseconds(a)-messageMilliseconds(b));
        const cameWith=codes.find(row=>row.money==='kept')??codes.find(row=>orderId&&row.context?.order_id===orderId)??codes[0];
        const now=(row:ChatMessage):MoneyFound=>found==='kept'&&(row.mine||row.id===cameWith?.id)?'kept':'gone';
        const about=(row:ChatMessage)=>row.money!=='kept'&&holdsMoney(row.text,token)&&row.money!==now(row);
        for(const row of [...conversations.values()].flat())if(row.mine&&row.context?.order_id&&now(row)==='kept'&&about(row))back.set(row.context.order_id,[...(back.get(row.context.order_id)??[]),row.id]);
        return new Map([...conversations].filter(([,rows])=>rows.some(about)).map(([peer,rows])=>[peer,rows.map(row=>about(row)?{...row,money:now(row),...(now(row)==='kept'&&came?{came}:{})}:row)]));
      });
      // Nobody else can tell money that was taken back from money that was collected: the mint only says that it is gone.
      for(const [id,ids] of back)if(orders.state().some(order=>order.id===id&&(order.buyer===account.owner||order.seller===account.owner)))await orders.update(id,{tookBack:ids}).catch(()=>{});
      if(back.size)scheduleBackground();
      notify();
    },
    async archiveOrder(id, archived=true) { requireReady();return orders.archive(id,archived); },
    inviteUrl() { requireChat(); const invite = Invite.deserialize(runtime.getDelegateManager().getInvite().serialize()); invite.ownerPubkey = account.owner; return invite.getUrl(invitationBase(undefined)); },
    async acceptInvite(url) { requireChat(); const invite = Invite.fromUrl(url); if (invite.metadataPrivacyVersion !== 2) throw new Error('Ask for a new chat invitation.'); const result = await runtime.acceptInvite(invite); await this.open(result.ownerPublicKey); return result.ownerPublicKey; },
    async revokeDevice(pubkey) {
      requireChat();
      if (!signer) throw new Error('Use your account signer to remove a device.');
      const previous = await fetchSignerRoster(account.owner, getRelays(), controller.signal, transport);
      if (!previous) throw new Error('Could not confirm the device list.');
      const keys = AppKeys.fromEvent(previous);
      if (!keys.getDevice(pubkey)) throw new Error('This device is already removed.');
      keys.removeDevice(pubkey);
      const draft = keys.getEvent({ ownerPubkey: account.owner, createdAt: Math.max(now(), previous.created_at + 1) });
      draft.pubkey = account.owner;
      const signed = validateSignerAuthorization(draft, await signing(draft));
      const latest = await fetchSignerRoster(account.owner, getRelays(), controller.signal, transport);
      if (latest?.id !== previous.id) throw new Error('Your device list changed. Try again.');
      const receipt = await transport.publish(signed, { signal: controller.signal });
      if (!receipt.remoteAccepted) throw new Error('Could not remove this device.');
      await runtime.applyVerifiedAppKeysEvent(signed); notify();
    },
    tradeSteps(){requireReady();return tradeBook.rows(true);},
    async sendTradeStep(peers:string[],step:Parameters<typeof tradeBook.send>[1],operationId:string){
      requireChat(); // Saved now and sent once this device is ready, like every other private update.
      // An order in Orders keeps its payment usable whatever the setting says.
      if(['invite','join'].includes(step.action) && !marketplaceToolEnabled('escrow',account.owner) && !orders.state().some(order=>order.escrowTradeId===step.trade_id))throw Error('Enable escrow in Settings to start or join a trade.');
      await tradeBook.send(peers,step,operationId);notify();scheduleBackground();
    },
    escrowProvider(key:string, tradeId:string){requireReady();
      if(!ownerSecret||!account||getPublicKey(ownerSecret)!==account.owner)throw Error('Use your local profile signer to act as an escrow provider.');
      if(!/^(02|03)[0-9a-f]{64}$/.test(key)||!/^[0-9a-f]{64}$/.test(tradeId))throw Error('Invalid wallet key or trade.');
      const digest=sha256(concatBytes(new TextEncoder().encode('iris-market/escrow-provider/cashu-2of3-v2\0'),hexToBytes(tradeId),hexToBytes(key)));
      return {key,profile:account.owner,signature:bytesToHex(schnorr.sign(digest,ownerSecret))};
    },
    signEvent: signing,
    async publishSignedEvent(raw) {
      requireReady();
      const event = verifiedPrivateEvent(raw);
      if (!event || event.pubkey !== account.owner || !publicAccountEvent(event)) throw new Error('Invalid public account event.');
      return queuePublic(event);
    },
    async publishSignedEvents(raws) {
      requireReady();
      if(!Array.isArray(raws)||!raws.length||raws.length>2)throw new Error('Invalid publication.');
      const events=raws.map(raw=>verifiedPrivateEvent(raw));
      if(events.some(event=>!event||event.pubkey!==account.owner||!publicAccountEvent(event)))throw new Error('Invalid public account event.');
      return queuePublicEvents(events);
    },
    async publishEvent(draft, previousCollectionId?:string|null) {
      if(draft.kind!==COLLECTION_KIND || previousCollectionId===undefined)return this.publishSignedEvent(await signing(draft));
      requireReady();
      const key=account.owner+':'+draft.tags.find(tag=>tag[0]==='d')?.[1];
      if(collectionWrites.has(key))throw Error('This collection is already being updated.');
      collectionWrites.add(key);
      const checkRevision=()=>checkCollectionRevision(draft,account.owner,[...publicQueue.values()].filter(event=>event.kind===COLLECTION_KIND),previousCollectionId);
      try {
        checkRevision();
        const event=await signing(draft);
        checkRevision();
        return await this.publishSignedEvent(event);
      }finally{collectionWrites.delete(key);}
    },
    async updateProfile({ name, picture }:{name?:string;picture?:string} = {}) {
      requireReady();
      if (typeof name !== 'string' || !name.trim() || name.length > 80) throw new Error('Choose a name of up to 80 characters.');
      if (picture) { const url = new URL(picture); if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Use a secure profile photo URL.'); }
      const patch={name:name.trim(),...(picture!==undefined?{picture}:{})};
      const attempt=generation;await vault.put('market/profile-patch',patch);check(attempt);profilePatch=patch;notify();scheduleBackground();
      return {delivery:'queued',accepted:[]};
    },
    /** The twelve words, for the person themself, their wallet and their own locked copy. */
    recoveryWords():{words:string;madeHere:boolean}|undefined { requireReady(); return account?.words ? {words:account.words, madeHere:!!account.wordsMadeHere} : undefined; },
    /** Every device this profile ever listed. One that was removed since may still hold money. */
    async devicesEver():Promise<string[]> {
      requireReady();const attempt=generation,owner=account.owner;
      const own=transportFactory();
      try {
        const {events}=await own.query([{kinds:[37368],authors:[owner],limit:1024}],{signal:AbortSignal.timeout(12_000)});check(attempt);
        const devices=new Set<string>();
        for(const event of events.filter(event=>event.pubkey===owner).sort((a,b)=>b.created_at-a.created_at)){
          try{for(const {identityPubkey} of AppKeys.fromEvent(event).getAllDevices())if(HEX.test(identityPubkey))devices.add(identityPubkey);}catch{/* Not a device list. */}
        }
        return [...devices];
      } finally { own.close(); }
    },
    exportKey() { if (!ownerSecret) throw new Error('Your account key is held by your signer.'); return nip19.nsecEncode(ownerSecret); },
    async lock() {
      if(paused||resuming){await resuming?.catch(()=>{});await paused;paused=undefined;}
      generation++;clearTimeout(expiryTimer);accountNotices=undefined;clearTimeout(retryTimer);retryTimer=undefined;enrollmentRemote?.close();enrollmentRemote=undefined;activation=syncing=syncingProfile=undefined; postingRemote?.close(); postingTransport?.close(); postingRemote = postingTransport = undefined; controller?.abort(); const closing = outbox?.close(); runtime?.close(); transport?.close();
      await closing;
      await messageWrites; await orders?.flush();await controls?.flush();await late?.flush().catch(()=>{});await matches?.flush();await tradeBook?.flush(); await vault.flush(); vault.lock();
      ownerSecret?.fill(0); account = runtime = transport = outbox = signer = ownerSecret = undefined;
      late=undefined;clearTimeout(lateTimer);lateTimer=undefined;latePeers.clear();conversations.clear();retention=follow;chatTimers={};wireDeadlines.clear();lastChatMs=0;matches=undefined;syncingMatches=undefined;for(const sub of aliasSubscriptions.values())sub.close();aliasSubscriptions.clear();tradeBook=undefined;syncingTrades=undefined;controls=undefined;syncingControls=undefined;orders=undefined;syncingOrders=undefined;publicQueue.clear();profilePatch=undefined;enrollmentSigner=undefined;controller=undefined;authorizationChecked = false;status='locked';chatStatus='connecting';error='';notify();
    },
    async destroy() { await this.lock(); },
  };
  // A click in a paused tab also brings it back; let that finish before acting on saved data.
  for(const name of ['send','react','setChatTimer','requestOrder','requestDelivery','updateOrder','archiveOrder','foundMoney','acknowledgeOrderPickup','confirmOrderPickup','showPickupReceipt','verifyPickupReceipt','showOrderHandoff','checkOrderHandoff','publishSignedEvent','publishSignedEvents','publishEvent','updateProfile','sendTradeStep','privateMatch','privateMatchSend','open','setRetention','setReceiptPreferences','shareHistory'] as const) {
    const run=client[name] as (...args:unknown[])=>Promise<unknown>;
    (client as Record<string,unknown>)[name]=async(...args:unknown[])=>{
      if(paused||resuming){
        await resume();
        if(['send','react','sendTradeStep','setChatTimer','shareHistory'].includes(name))for(let waited=0;waited<5000&&!canSend();waited+=50)await new Promise(resolve=>setTimeout(resolve,50));
      }
      return run.apply(client,args);
    };
  }
  return client;
}
