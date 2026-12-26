/** Chats as a person's devices hand them to each other. */
import {messageMilliseconds} from '../message-timestamp.ts';
import {validMessageContext, type MessageContext} from '../message-context.ts';
import {PAYMENT_COPY} from '../cashu-content.ts';
import {deadline, type Retention} from './retention.ts';
import type {ChatMessage} from './client.ts';
import type {Copies} from './device-sync.ts';

interface SharedMessage {chat:string;id:string;mine:boolean;at:number;ms?:number;text:string;expires?:number;order?:string;context?:MessageContext;update?:true}
type Chats = Map<string, ChatMessage[]>;
const HEX = /^[a-f0-9]{64}$/, ORDER = /^[a-f0-9]{64}:[a-f0-9-]{36}$/;
/** Leaves room for new messages in a chat that can hold 1000. */
const ROOM = 900;
const time = () => Math.floor(Date.now() / 1000);
const whole = (value:unknown):value is number => Number.isSafeInteger(value) && value as number >= 0;
const optional = (value:unknown, valid:(value:unknown) => boolean) => value === undefined || value === null || valid(value);
/** Whoever holds a payment code can spend it, so it stays on the device that has it. */
const withoutMoney = (text:string) => text.replace(/cashu[AB][A-Za-z0-9_=+/-]*/g, PAYMENT_COPY);
const messageKey = (chat:string, id:string) => `message\n${chat}\n${id}`;

function valid(value:unknown, owner:string):value is SharedMessage {
  const m = value as SharedMessage;
  return !!m && typeof m === 'object' && HEX.test(m.chat) && m.chat !== owner && HEX.test(m.id) && typeof m.mine === 'boolean'
    && whole(m.at) && m.at <= time() + 300 && typeof m.text === 'string' && m.text.length <= 16_000
    && optional(m.ms, whole) && optional(m.expires, whole) && optional(m.order, id => ORDER.test(id as string)) && optional(m.context, validMessageContext);
}

export function createChatCopies({chats, change, retention, owner, settle}:{
  chats():Chats; change(change:() => Chats):Promise<void>; retention():Retention; owner:string;
  /** Adds reactions that came in before the message they belong to. */
  settle(peer:string, message:ChatMessage):ChatMessage;
}):Copies {
  /** Messages a full chat had no room for, so that they are not asked for again and again. */
  const full = new Map<string, number>();
  const kept = (message:{createdAt:number; expiresAt?:number}) => (deadline(retention(), message) ?? Infinity) > time();
  // What is still being sent arrives on the other device by itself.
  const settled = (message:ChatMessage) => HEX.test(message.id) && !(message.mine && ['queued', 'failed'].includes(message.delivery));
  return {
    list:() => [
      ...[...chats()].flatMap(([chat, messages]) => !HEX.test(chat) || chat === owner ? [] : messages.filter(m => settled(m) && kept(m)).map(m => ({
        key:messageKey(chat, m.id), at:m.createdAt,
        value:():SharedMessage => ({chat, id:m.id, mine:m.mine, at:m.createdAt, ms:messageMilliseconds(m), text:withoutMoney(m.text),
          ...(m.expiresAt ? {expires:m.expiresAt} : {}), ...(m.orderId ? {order:m.orderId} : {}),
          ...(m.context ? {context:m.context} : {}), ...(m.system ? {update:true as const} : {})}),
      }))),
      ...[...full].map(([key, at]) => ({key, at, value:() => undefined})),
    ],
    read:value => valid(value, owner) ? {key:messageKey(value.chat, value.id), at:value.at} : undefined,
    since() { const policy = retention(); return policy.mode === 'expire' ? time() - policy.seconds : 0; },
    async take(values, joined) {
      let news = 0;
      await change(() => {
        const changes:Chats = new Map();
        const fresh = new Map<string, ChatMessage[]>();
        for (const m of values) {
          if (!valid(m, owner)) continue;
          const message:ChatMessage = {id:m.id, text:m.text, mine:m.mine, createdAt:m.at,
            ...(m.ms && Math.floor(m.ms / 1000) === m.at ? {createdAtMs:m.ms} : {}), ...(m.expires ? {expiresAt:m.expires} : {}),
            ...(m.context ? {context:m.context} : {}), ...(m.order ? {orderId:m.order} : {}), ...(m.update ? {system:true as const} : {}),
            ...(!m.mine && m.at < joined ? {read:true as const} : {}), delivery:m.mine ? 'sent' : 'received'};
          if (kept(message) && !(chats().get(m.chat) ?? []).some(old => old.id === m.id)) fresh.set(m.chat, [...fresh.get(m.chat) ?? [], message]);
        }
        for (const [chat, messages] of fresh) {
          const known = chats().get(chat) ?? [], room = Math.max(0, ROOM - known.length);
          messages.sort((a, b) => messageMilliseconds(b) - messageMilliseconds(a));
          for (const m of messages.splice(room)) full.set(messageKey(chat, m.id), m.createdAt);
          if (!messages.length) continue;
          news += messages.length;
          changes.set(chat, [...known, ...messages.map(m => settle(chat, m))].sort((a, b) => messageMilliseconds(a) - messageMilliseconds(b)));
        }
        return changes;
      });
      return news;
    },
  };
}
