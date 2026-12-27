import {isTestMint,mintUnitLabel,configuredLocalTestMint} from './wallet/mints.ts';
import type {MoneyFound} from './wallet/gone.ts';
import {sameMoney} from './cashu-coins.ts';
import {messageMilliseconds} from './message-timestamp.ts';
import { byId, element as domElement, formFields } from './dom.ts';
/** The longest message every app shows. */
export const MAX_TEXT = 16_000;
const MAX_TOKENS = 4;
const TOKEN_PATTERN = /(?<![A-Za-z0-9_/:?=&-])(?:cashu:)?(cashu[AB][A-Za-z0-9_-]+={0,2})(?![A-Za-z0-9_=-])/g;
export const containsCashu = text => typeof text === 'string' && /cashu[AB][A-Za-z0-9_-]/.test(text);

/** The payment tokens written in a message, unchecked. */
export const cashuTokens = (text:string) => typeof text === 'string' && text.length <= MAX_TEXT ? [...text.matchAll(TOKEN_PATTERN)].map(match => match[1]) : [];

/** Whether a message holds this code, or another one made of the same coins. */
export const holdsMoney = (text:string, code:string) => containsCashu(text) && (text.includes(code) || cashuTokens(text).some(other => sameMoney(other, code)));

/** Copies for another device of this person leave the code out. */
export const PAYMENT_COPY = 'Cashu payment';
export const copiedPayment = (text:string) => text === PAYMENT_COPY ? 'Payment' : text.replaceAll(PAYMENT_COPY, 'payment code');

type Sent = {id:string;mine:boolean;text:string;delivery?:string;createdAt?:number;createdAtMs?:number};
/** Whether an earlier message from the same person already had this payment code, also one that they sent to somebody else.
 * Sending it again sends no money. */
export function sentBefore(message:Sent, threads:readonly {messages:readonly Sent[]}[]) {
  const [token] = cashuTokens(message.text), time = (item:Sent) => messageMilliseconds({createdAt:0, ...item});
  if (!token) return false;
  const same = (item:Sent) => item.mine === message.mine && item.delivery !== 'failed' && holdsMoney(item.text, token);
  return threads.some(({messages}) => {
    const here = messages.findIndex(item => item.id === message.id);
    return here >= 0 ? messages.slice(0, here).some(same) : message.mine && messages.some(item => same(item) && time(item) < time(message));
  });
}

/** The whole payment code in what somebody pasted, also from inside a message. One that was cut off does not count. */
export async function wholeCode(text:string): Promise<string|undefined> {
  const bare = text.trim().replace(/^cashu:/i,''), token = /^cashu[AB][A-Za-z0-9_-]+={0,2}$/.test(bare) ? bare : cashuTokens(text)[0];
  if (!token || token.length > 256 * 1024) return;
  const { getTokenMetadata } = await import('@cashu/cashu-ts');
  try { getTokenMetadata(token); return token; } catch { return; }
}

/** Local parsing only. Metadata does not prove a token is valid or unspent. */
export async function cashuParts(text) {
  if (typeof text !== 'string' || text.length > MAX_TEXT || !containsCashu(text)) return [{type:'text',text:String(text ?? '')}];
  const matches = [...text.matchAll(TOKEN_PATTERN)];
  if (!matches.length) return [{type:'text',text}];
  // The SDK is loaded only for token-like messages; this never contacts a mint.
  const { getTokenMetadata } = await import('@cashu/cashu-ts');
  const parts = []; let end = 0, count = 0;
  for (const match of matches) {
    if (count >= MAX_TOKENS) break;
    let info;
    try {
      info = getTokenMetadata(match[1]);
      const mint = new URL(info.mint), amount = info.amount.toString();
      if ((mint.protocol !== 'https:' && mint.href.replace(/\/+$/,'')!==configuredLocalTestMint()) || mint.username || mint.password || mint.search || mint.hash || mint.href.length > 1024 || !/^[a-zA-Z]{1,12}$/.test(info.unit) || !/^[1-9]\d{0,19}$/.test(amount) || !info.proofAmounts.length || info.proofAmounts.length > 256) continue;
      info = {amount,unit:info.unit,mint:mint.href.replace(/\/$/,''),mintName:mint.hostname,token:match[1]};
    } catch { continue; }
    if (match.index > end) parts.push({type:'text',text:text.slice(end,match.index)});
    parts.push({type:'cashu',...info}); end = match.index + match[0].length; count++;
  }
  if (end < text.length || !parts.length) parts.push({type:'text',text:text.slice(end)});
  return parts;
}

export function cashuAmount(part) {
  return new Intl.NumberFormat().format(BigInt(part.amount)) + ' ' + (part.unit === 'sat' ? mintUnitLabel(part.mint||'',part.amount) : part.unit);
}

const element = <K extends keyof HTMLElementTagNameMap>(doc:Document,tag:K,text?:string,className?:string) => {const node=doc.createElement(tag);if(text!==undefined)node.textContent=text;if(className)node.className=className;return node;};
function hiddenText(doc,text,label) {
  const details=element(doc,'details'),summary=element(doc,'summary',label),field=element(doc,'textarea');
  field.readOnly=true;field.rows=3;field.spellcheck=false;field.setAttribute('aria-label',label==='Show code'?'Payment code':'Message text');field.value=text;
  details.append(summary,field);return details;
}

/** What a person should know about the money in a payment message. */
export const moneyState=(mine:boolean,found?:MoneyFound,refund=false,again=false,arrived=false)=>found==='kept'?mine?'You took it back':'In your wallet':again?mine?'You sent this code before, so it holds no new money.':'The same code as before, so it holds no new money.':found==='gone'?mine||arrived?'Collected':'Already collected, or taken back':mine?'Sent. Whoever gets it still has to collect it.':refund?'Your money back from the cancelled order. Open it in your wallet to keep it.':'Open it in your wallet to keep the money.';

/** Caller guards attachment across conversation changes. Actions never run on render. */
export async function renderCashuContent(text,{document:doc=globalThis.document,onToken,isActive=()=>true,copyText=value=>navigator.clipboard.writeText(value),mine=false,found,refund=false,again=false,arrived=false}: {/** The seller has said that this payment arrived. */arrived?:boolean;/** The same code was sent before. */again?:boolean;/** Sent by this person. */mine?:boolean;/** Sent back after an order was cancelled, or which code is. */refund?:boolean|((part:{amount:string;mint:string})=>boolean);/** What is known about the money. */found?:MoneyFound;document?:Document;onToken?:(token:string)=>unknown;isActive?:()=>boolean;copyText?:(value:string)=>Promise<void>}={}) {
  const parts=await cashuParts(text),fragment=doc.createDocumentFragment();
  if(!isActive())return fragment;
  const node=<K extends keyof HTMLElementTagNameMap>(tag:K,text?:string,className?:string)=>element(doc,tag,text,className);
  for(const part of parts){
    if(part.type==='text'){
      // Invalid, oversized and extra candidates stay hidden too; never flash bearer text.
      if(part.text)fragment.append(containsCashu(part.text)?hiddenText(doc,part.text,'Show message'):node('p',part.text));
      continue;
    }
    const card=node('section',undefined,'chat-token');card.setAttribute('aria-label','Payment code');
    card.append(node('span',isTestMint(part.mint)?'Test money · no bitcoin value':'Payment code','small muted'),node('strong',cashuAmount(part),'chat-token-amount'),node('span',part.mintName,'small muted'));
    const actions=node('div',undefined,'chat-token-actions'),status=node('span',moneyState(mine,found,typeof refund==='function'?refund(part as {amount:string;mint:string}):refund,again,arrived),'small muted');status.setAttribute('role','status');
    // A used code is history: there is nothing left in it to open or copy.
    if(found||again){card.append(status);fragment.append(card);continue;}
    if(onToken&&!mine){const receive=node('button','Open in wallet','button secondary');receive.type='button';receive.onclick=()=>{if(isActive())void Promise.resolve(onToken(part.token)).catch(()=>{if(isActive())status.textContent='Wallet unavailable. Try again.'})};actions.append(receive);}
    const copy=node('button','Copy payment code','text-button');copy.type='button';copy.onclick=()=>{if(isActive())void Promise.resolve().then(()=>{if(isActive())return copyText(part.token)}).then(()=>{if(isActive())status.textContent='Copied'}).catch(()=>{if(isActive())status.textContent='Show the token to copy it.'})};actions.append(copy);
    card.append(actions,status,hiddenText(doc,part.token,'Show code'));fragment.append(card);
  }
  return fragment;
}

const NOTE_LABEL = 'Sender-reported; not verified.';
/** A readable payment note, deliberately neither a proof nor an order-paid event. */
export function formatPaymentNote(receipt) {
  if (!receipt || isTestMint(receipt.mint||'') || !['lightning','melt'].includes(receipt.type) || receipt.state !== 'complete' || !/^[1-9]\d{0,19}$/.test(String(receipt.amount))) throw new Error('Choose a completed Lightning payment.');
  const time = receipt.createdAt, milliseconds = time > 1e12 ? time : time * 1000;
  if (!Number.isSafeInteger(time) || milliseconds < 0 || milliseconds > 253402300799999) throw new Error('This payment date is unavailable.');
  return `Lightning payment\nAmount: ${receipt.amount} sats\nDate: ${new Date(milliseconds).toISOString()}\n${NOTE_LABEL}`;
}
export function parsePaymentNote(text) {
  if (typeof text !== 'string' || text.length > 200) return null;
  const match = /^Lightning payment\nAmount: ([1-9]\d{0,19}) sats\nDate: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\nSender-reported; not verified\.$/.exec(text);
  if (!match) return null;
  const time = Date.parse(match[2]);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== match[2]) return null;
  return { amount: match[1], at: time / 1000 };
}
export function renderPaymentNote(note,{document:doc=globalThis.document}={}) {
  const card=element(doc,'section',undefined,'chat-payment');card.setAttribute('aria-label','Reported Lightning payment');
  card.append(element(doc,'span','Lightning payment','small muted'),element(doc,'strong',cashuAmount({amount:note.amount,unit:'sat'}),'chat-token-amount'),element(doc,'span',new Date(note.at*1000).toLocaleString(),'small muted'),element(doc,'span','Sender-reported · Not verified','small muted'));
  return card;
}
