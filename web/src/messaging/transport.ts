import { matchFilters, type Filter } from 'nostr-tools/filter';
import type { Event, VerifiedEvent } from 'nostr-tools/pure';
import { verifyCleanEvent } from '../verified-event.ts';
export interface TransportOptions {waitForAll?:boolean;/** Waits until most servers answered, then briefly for the rest. */waitForMost?:boolean;signal?:AbortSignal;relays?:string[];deadline?:number;timeoutMs?:number;sources?:unknown[];cache?:string;localEcho?:boolean;requireAck?:boolean;queue?:boolean;onAccepted?:(receipt:PublishReceipt)=>void}
export interface QueryResult {events:VerifiedEvent[];complete:boolean;sources?:{id:string;complete:boolean}[]}
export interface PublishReceipt {remoteAccepted:boolean;pending?:boolean;sentWithoutAck?:boolean;sources?:{id:string;accepted:boolean}[]}
interface RelayState {id:string;complete:boolean;socket:WebSocket|null;timer:ReturnType<typeof setTimeout>|null;opened?:()=>void;tries:number}
interface Subscription {close():void;states?:RelayState[]}
/** One server that is down says nothing about what the others have. */
export const mostAnswered=(sources:readonly {complete?:boolean}[])=>sources.filter(source=>source.complete).length*2>sources.length;
export interface PrivateTransport {subscribe(filters:Filter[],handlers:{onEvent:(event:VerifiedEvent)=>void},options?:TransportOptions):Subscription;query(filters:Filter[],options?:TransportOptions):Promise<QueryResult>;publish(raw:Event,options?:TransportOptions):Promise<PublishReceipt>;dispatch?(raw:Event,options?:TransportOptions):Promise<PublishReceipt>;close():void}

const MAX_FRAME = 256 * 1024;
const MAX_QUERY_EVENTS = 1024;
const MAX_QUERY_BYTES = 4 * 1024 * 1024;
const hex = /^[0-9a-f]{64}$/;

export function privateRelayUrls(values:string[]):string[] {
  const result = [...new Set(values.map(value => {
    const url = new URL(value);
    if (!['wss:', 'ws:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('Invalid message server.');
    if (url.protocol === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Message servers require a secure connection.');
    return url.toString();
  }))];
  if (!result.length || result.length > 8) throw new Error('Choose between one and eight message servers.');
  return result;
}

export function verifiedPrivateEvent(input:unknown):VerifiedEvent|null {
  try {
    const clean = verifyCleanEvent(input, MAX_FRAME);
    if (!clean) return null;
    // Return an extensible copy: downstream NDR/nostr-tools consumers attach verification metadata.
    return {
      id: clean.id, pubkey: clean.pubkey, created_at: clean.created_at, kind: clean.kind,
      content: clean.content, tags: clean.tags.map(tag => [...tag]), sig: clean.sig,
    } as VerifiedEvent;
  } catch { return null; }
}

function validateFilters(filters) {
  if (!Array.isArray(filters) || !filters.length || filters.length > 8) throw new Error('Invalid message request.');
  for (const filter of filters) {
    // Public authorization and contact discovery must use one author's scope.
    if (filter.kinds?.some(kind => [37368, 30078, 10050].includes(kind)) &&
        (filter.authors?.length !== 1 || !hex.test(filter.authors[0]) || filter['#p'])) {
      throw new Error('Contact discovery requires one author.');
    }
    if (filter.authors && (!filter.authors.length || filter.authors.length > 256 || !filter.authors.every(key => hex.test(key)))) throw new Error('Invalid message authors.');
  }
  return structuredClone(filters);
}

/** Every discovery/inbox subscription has separate anonymous connections; publishing never reuses them. */
export function createPrivateTransport(getRelays:()=>string[], { WebSocketImpl = globalThis.WebSocket } = {}):PrivateTransport {
  const active = new Set<()=>void>();
  const receiving = new Set<()=>void>();
  let closed = false;
  const assertOpen = () => { if (closed) throw new Error('Messages are closed.'); };
  // Browsers delay every new connection by seconds while many others are still opening, so
  // only a few open at once, and a server that does not answer keeps no other one waiting.
  const opening = new Map<string,number>(), waiting:Array<{url:string;start:()=>WebSocket|undefined;done:()=>void}> = [];
  const openWaiting = () => {
    for (let index = 0; !closed && index < waiting.length;) {
      if ([...opening.values()].reduce((sum, count) => sum + count, 0) >= 10) return;
      const next = waiting[index], count = opening.get(next.url) ?? 0;
      if (count >= 3) { index++; continue; }
      waiting.splice(index, 1); opening.set(next.url, count + 1);
      const socket = next.start();
      if (!socket) { next.done(); return; }
      for (const type of ['open', 'close', 'error']) socket.addEventListener(type, next.done);
    }
  };
  /** Calls `start` when it is this connection's turn. The result ends the turn, or the wait for it. */
  const whenFree = (url:string, start:()=>WebSocket|undefined) => {
    let ended = false;
    const turn = { url, start, done: () => {
      if (ended) return; ended = true;
      const index = waiting.indexOf(turn);
      if (index >= 0) waiting.splice(index, 1); else opening.set(url, opening.get(url)! - 1);
      openWaiting();
    } };
    waiting.push(turn); openWaiting();
    return turn.done;
  };
  const sockets = (filters:Filter[], options:TransportOptions, handlers:{onEvent:(event:VerifiedEvent)=>void;onEose?:(states:RelayState[])=>void;onClose?:(states:RelayState[])=>void}, reconnect:boolean) => {
    assertOpen();
    const urls = privateRelayUrls(options.relays ?? getRelays());
    const id = crypto.randomUUID();
    const states:RelayState[] = urls.map(url => ({ id: url, complete: false, socket: null, timer: null, tries: 0 }));
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      options.signal?.removeEventListener('abort', stop);
      for (const state of states) {
        clearTimeout(state.timer); state.opened?.();
        const socket = state.socket;
        if (socket?.readyState === 1) { try { socket.send(JSON.stringify(['CLOSE', id])); } catch {} }
        try { socket?.close(); } catch {}
      }
      active.delete(stop);receiving.delete(stop);
    };
    active.add(stop);receiving.add(stop);
    options.signal?.addEventListener('abort', stop, { once: true });
    const connect = state => {
      if (stopped || options.signal?.aborted) return stop();
      state.opened = whenFree(state.id, () => open(state));
    };
    const open = (state:RelayState) => {
      let socket:WebSocket;
      try { socket = new WebSocketImpl(state.id); state.socket = socket; }
      catch { lost(state); return; }
      const silent = setTimeout(() => socket.close(), 15_000);
      socket.addEventListener('open', () => {
        clearTimeout(silent);
        if (stopped) return socket.close();
        state.tries = 0;
        socket.send(JSON.stringify(['REQ', id, ...filters]));
      });
      socket.addEventListener('message', incoming => {
        if (stopped || typeof incoming.data !== 'string' || incoming.data.length > MAX_FRAME) return;
        try {
          const frame = JSON.parse(incoming.data);
          if (frame[0] === 'EOSE' && frame[1] === id) { state.complete = true; handlers.onEose?.(states); }
          if (frame[0] === 'EVENT' && frame[1] === id) {
            const event = verifiedPrivateEvent(frame[2]);
            if (event && matchFilters(filters, event)) handlers.onEvent(event);
          }
          // AUTH is deliberately never answered with the public account key.
        } catch {}
      });
      socket.addEventListener('close', () => { clearTimeout(silent); lost(state); });
      socket.addEventListener('error', () => { try { socket.close(); } catch {} });
      return socket;
    };
    const lost = state => {
      if (stopped) return;
      handlers.onClose?.(states);
      if (reconnect) state.timer = setTimeout(() => connect(state), Math.min(30_000, 1000 * 2 ** Math.min(state.tries++, 5)));
    };
    for (const state of states) connect(state);
    return { close: stop, states };
  };
  const accepted = new Map<string,PublishReceipt>();
  const publications = new Map<string,{completion:Promise<PublishReceipt>;callbacks:Set<(receipt:PublishReceipt)=>void>}>();
  const isLoopback = (value: string) => {
    try { const parsed = new URL(value); return parsed.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname); }
    catch { return false; }
  };
  // A server that wants less from this device is left alone for a while. Never all of them.
  const resting = new Map<string,number>();
  const awake = (urls:string[]) => { const rested = urls.filter(url => !(resting.get(url)! > Date.now())); return rested.length ? rested : urls; };
  const dispatchQueue:Array<{start:()=>boolean;cancel:()=>void}>=[];
  let dispatchTimer:ReturnType<typeof setTimeout>|undefined;
  const pump = () => {
    dispatchTimer=undefined;
    const batch=dispatchQueue.splice(0,2);
    let local=true;
    for(const item of batch)if(!item.start())local=false;
    if(dispatchQueue.length)dispatchTimer=setTimeout(pump,local?10:500);
  };
  function beginPublication(raw:Event,options:TransportOptions) {
    assertOpen();
    const event=verifiedPrivateEvent(raw);
    if(!event)throw new Error('Cannot publish an invalid signed message.');
    const cached=accepted.get(event.id);
    if(cached)return {receipt:cached,completion:Promise.resolve(cached)};
    const existing=publications.get(event.id);
    if(existing){if(options.onAccepted)existing.callbacks.add(options.onAccepted);return {receipt:{remoteAccepted:false,pending:true},completion:existing.completion};}
    const urls=awake(privateRelayUrls(options.relays??getRelays()));
    // The durable caller retains overflow for its next fixed retry. Local
    // publication bookkeeping never consumes an inbox subscription slot.
    if(publications.size>=256)return {receipt:{remoteAccepted:false,pending:true},completion:Promise.resolve({remoteAccepted:false})};
    const callbacks=new Set<(receipt:PublishReceipt)=>void>();if(options.onAccepted)callbacks.add(options.onAccepted);
    const sources=urls.map(id=>({id,accepted:false}));
    let resolve:(receipt:PublishReceipt)=>void,remaining=urls.length,complete=false,cancelled=false,sentWithoutAck=false;
    const completion=new Promise<PublishReceipt>(done=>{resolve=done;});
    const stops:Array<()=>void>=[];
    const finish=(index:number,value:boolean)=>{
      sources[index].accepted=value;remaining--;
      if(value&&!complete){
        complete=true;const receipt={remoteAccepted:true,sources:structuredClone(sources)};
        accepted.set(event.id,receipt);if(accepted.size>1024)accepted.delete(accepted.keys().next().value);
        resolve(receipt);for(const callback of callbacks)try{callback(receipt);}catch{}
      }
      if(!remaining){
        publications.delete(event.id);active.delete(abort);options.signal?.removeEventListener('abort',abort);
        if(!complete){complete=true;resolve({remoteAccepted:false,sentWithoutAck,sources:structuredClone(sources)});}
      }
    };
    const abort=()=>{
      if(cancelled)return;cancelled=true;
      for(const stop of stops)stop();
      remaining=0;publications.delete(event.id);active.delete(abort);options.signal?.removeEventListener('abort',abort);if(!complete){complete=true;resolve({remoteAccepted:false});}
    };
    publications.set(event.id,{completion,callbacks});active.add(abort);options.signal?.addEventListener('abort',abort,{once:true});
    dispatchQueue.push({cancel:abort,start:()=>{
      if(cancelled)return true;
      let local=true;
      for(const [index,url] of urls.entries()){
        if(cancelled)break;
        let socket:WebSocket,timer:ReturnType<typeof setTimeout>,opened:()=>void,done=false,sent=false;
        const stop=(ack?:boolean)=>{
          if(done)return;
          done=true;
          if(sent && ack===undefined && !cancelled)sentWithoutAck=true;
          clearTimeout(timer);opened?.();try{socket?.close();}catch{}
          finish(index,ack===true);
        };
        stops.push(()=>stop());timer=setTimeout(()=>stop(),options.timeoutMs??6000);
        if(!isLoopback(url))local=false;
        opened=whenFree(url,()=>{try{
          socket=new WebSocketImpl(url);
          socket.addEventListener('open',()=>{
            if(done)return;
            try{socket.send(JSON.stringify(['EVENT',event]));sent=true;}catch{stop();}
          });
          socket.addEventListener('message',incoming=>{
            if(typeof incoming.data!=='string'||incoming.data.length>4096)return;
            try{const frame=JSON.parse(incoming.data);if(frame[0]==='OK'&&frame[1]===event.id&&typeof frame[2]==='boolean'){if(!frame[2]&&/\brate-limit/i.test(frame[3]))resting.set(url,Date.now()+60_000);stop(frame[2]);}}catch{}
          });
          socket.addEventListener('close',()=>stop());socket.addEventListener('error',()=>stop());
          return socket;
        }catch{stop();}});
      }
      return local;
    }});
    if(options.signal?.aborted)abort();
    if(!dispatchTimer)dispatchTimer=setTimeout(pump,0);
    return {receipt:{remoteAccepted:false,pending:true},completion};
  }
  return {
    subscribe(filters, handlers, options = {}) {
      if (receiving.size >= 128) throw new Error('Too many open message requests.');
      return sockets(validateFilters(filters), options, handlers, true);
    },
    query(filters, options:TransportOptions = {}) {
      const checked = validateFilters(filters);
      return new Promise<QueryResult>((resolve, reject) => {
        if (options.signal?.aborted) return reject(options.signal.reason ?? new Error('Request cancelled.'));
        let handle, timer, grace, done = false, bytes = 0;
        const events = new Map<string,VerifiedEvent>();
        const finish = (error?:unknown) => {
          if (done) return;
          done = true;
          clearTimeout(timer); clearTimeout(grace);
          options.signal?.removeEventListener('abort', abort);
          handle?.close();
          if (error) reject(error);
          else resolve({ events: [...events.values()], complete: handle.states.every(state => state.complete),
            sources: handle.states.map(({ id, complete }) => ({ id, complete })) });
        };
        const abort = () => finish(options.signal.reason ?? new Error('Request cancelled.'));
        options.signal?.addEventListener('abort', abort, { once: true });
        try {
          handle = sockets(checked, options, {
            onEvent: event => {
              if (events.has(event.id)) return;
              bytes += JSON.stringify(event).length;
              if (events.size >= MAX_QUERY_EVENTS || bytes > MAX_QUERY_BYTES) return finish(new Error('Message request is too large.'));
              events.set(event.id, event);
            },
            onEose: states => {
              if (states.every(state => state.complete)) finish();
              else if (options.waitForMost) { if (mostAnswered(states)) grace ??= setTimeout(() => finish(), 1500); }
              else if (!options.waitForAll && !grace) grace = setTimeout(() => finish(), 500);
            },
          }, false);
          timer = setTimeout(() => finish(), Math.max(1, Math.min(10_000, (options.deadline ?? Date.now() + 6000) - Date.now())));
        } catch (error) { finish(error); }
      });
    },
    async dispatch(raw,options:TransportOptions={}) {return beginPublication(raw,options).receipt;},
    async publish(raw,options:TransportOptions={}) {return beginPublication(raw,options).completion;},
    close() { closed = true;clearTimeout(dispatchTimer);for(const item of dispatchQueue.splice(0))item.cancel();for (const stop of [...active]) stop(); },
  };
}
