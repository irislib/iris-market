import type {Event as NostrEvent} from 'nostr-tools/pure'
import {sameWireEvent,verifyCleanEvent,verifyCleanEventsBatch,warmupEventVerifier} from './verified-event.ts'

const DATABASE='iris-market-public-listings-v1'
const DISABLED_KEY=`${DATABASE}:unavailable`
const MAX_RECORDS=1000
const MAX_EVENT_BYTES=65536
const FLUSH_DEBOUNCE_MS=40
const LOAD_BATCH_SIZE=32
interface ListingKey {id:string;createdAt:number;eventId:string}
type Validate<T extends ListingKey=ListingKey>=(event:NostrEvent)=>T
export interface PublicListingCache<T extends ListingKey=ListingKey> {
  load():Promise<NostrEvent[]>;
  loadParsed?():Promise<T[]>;
  loadForRecovery?():Promise<NostrEvent[]>;
  save(event:NostrEvent):void;
  flush():Promise<void>;
}
export interface ListingCacheBackend {
  read(limit:number):Promise<NostrEvent[]>;
  write(events:readonly NostrEvent[],limit:number,validate:Validate):Promise<void>;
}
interface CacheOptions<T extends ListingKey=ListingKey> {backend:ListingCacheBackend;validate:Validate<T>;maxRecords?:number;storage?:Pick<Storage,'getItem'|'setItem'>;onUnavailable?:()=>void}
interface CacheEntry<T extends ListingKey=ListingKey> {event:NostrEvent;key:T}
const newer=(next:ListingKey,old:ListingKey)=>next.createdAt>old.createdAt||(next.createdAt===old.createdAt&&next.eventId<old.eventId)

/** Public signed records only. Winning sold/expired revisions occupy their slots
 * permanently; capacity never makes an older listing visible again. */
export function createPublicListingCache<T extends ListingKey=ListingKey>({backend,validate,maxRecords=MAX_RECORDS,storage,onUnavailable=()=>{}}:CacheOptions<T>):PublicListingCache<T> {
  if(!Number.isSafeInteger(maxRecords)||maxRecords<1||maxRecords>MAX_RECORDS)throw new Error('Invalid offline listing capacity')
  const records=new Map<string,CacheEntry<T>>(),pending=new Map<string,CacheEntry<T>>()
  let unavailable=false,loaded=false,initial:Promise<void>|null=null,writing:Promise<void>|null=null,flushTimer:ReturnType<typeof setTimeout>|null=null
  function disable(){
    if(unavailable)return
    unavailable=true;records.clear();pending.clear()
    if(flushTimer!==null){clearTimeout(flushTimer);flushTimer=null}
    // Fail closed after a quota/write failure: an old active revision must not
    // reappear offline if its newer sold/expired revision could not be saved.
    try{storage?.setItem(DISABLED_KEY,'1')}catch{/* Storage itself is unavailable. */}
    onUnavailable()
  }
  function checked(input:NostrEvent):CacheEntry<T>{
    const event=verifyCleanEvent(input,MAX_EVENT_BYTES,2048)
    if(!event||![30402,38383].includes(event.kind))throw new Error('Invalid offline listing')
    return{event,key:validate(event)}
  }
  function initialize(){
    if(!initial)initial=(async()=>{
      try{
        if(storage?.getItem(DISABLED_KEY)==='1'){unavailable=true;return}
        const [events]=await Promise.all([backend.read(maxRecords+1),warmupEventVerifier().catch(()=>false)])
        if(events.length>maxRecords)throw new Error('Offline listing capacity exceeded')
        for(let start=0;start<events.length;start+=LOAD_BATCH_SIZE){
          // Persisted wire data is untrusted; reverify signatures and fields in batches.
          const slice=events.slice(start,start+LOAD_BATCH_SIZE)
          const verified=verifyCleanEventsBatch(slice,MAX_EVENT_BYTES,2048)
          for(let i=0;i<verified.length;i++){
            const event=verified[i]
            if(!event||![30402,38383].includes(event.kind))throw new Error('Invalid offline listing')
            const item:CacheEntry<T>={event,key:validate(event)},old=records.get(item.key.id)
            if(!old||newer(item.key,old.key))records.set(item.key.id,item)
          }
          if(start+LOAD_BATCH_SIZE<events.length)await new Promise(resolve=>setTimeout(resolve,0))
        }
        loaded=true
      }catch{disable()}
    })()
    return initial
  }
  async function drain(){
    await initialize()
    while(!unavailable&&pending.size){
      const batch:NostrEvent[]=[]
      for(const item of pending.values()){
        const old=records.get(item.key.id)
        if((old||records.size<maxRecords)&&(!old||newer(item.key,old.key))){records.set(item.key.id,item);batch.push(item.event)}
      }
      pending.clear()
      try{
        if(batch.length)await backend.write(batch,maxRecords,validate)
      }catch{disable()}
    }
  }
  function scheduleFlush(){
    if(writing||flushTimer!==null||unavailable)return
    flushTimer=setTimeout(()=>{flushTimer=null;if(pending.size&&!unavailable)void flush()},FLUSH_DEBOUNCE_MS)
    ;(flushTimer as {unref?:()=>void}).unref?.()
  }
  function flush(){
    if(flushTimer!==null){clearTimeout(flushTimer);flushTimer=null}
    if(!writing)writing=drain().finally(()=>{writing=null;if(pending.size&&!unavailable)scheduleFlush()})
    return writing
  }
  return{
    async load(){await initialize();return unavailable?[]:[...records.values()].map(item=>item.event)},
    async loadParsed(){await initialize();return unavailable?[]:[...records.values()].map(item=>item.key)},
    async loadForRecovery(){
      await initialize();await flush();
      if(unavailable)throw new Error('Offline listing authority is unavailable for recovery');
      return [...records.values()].map(item=>item.event);
    },
    save(input){
      if(unavailable)return
      let item:CacheEntry<T>;try{item=checked(input)}catch{return}
      const old=pending.get(item.key.id),known=records.get(item.key.id)
      if(old&&!newer(item.key,old.key)||!old&&known&&!newer(item.key,known.key))return
      if(loaded&&!known&&records.size>=maxRecords)return
      if(!old&&pending.size>=maxRecords){disable();return}
      pending.set(item.key.id,item);scheduleFlush()
    },
    async flush(){do{await flush()}while(writing||pending.size)},
  }
}

function indexedBackend(indexedDB:IDBFactory):ListingCacheBackend {
  let opening:Promise<IDBDatabase>|null=null
  function open(){
    if(!opening)opening=new Promise((resolve,reject)=>{
      const request=indexedDB.open(DATABASE,1)
      request.onupgradeneeded=()=>{request.result.createObjectStore('listings',{keyPath:'coordinate'})}
      request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>db.close();resolve(db)}
      request.onerror=()=>reject(request.error)
      request.onblocked=()=>reject(new Error('Offline listing storage is busy'))
    })
    return opening
  }
  return{
    async read(limit){
      const db=await open()
      return new Promise((resolve,reject)=>{
        const transaction=db.transaction('listings','readonly'),request=transaction.objectStore('listings').getAll(undefined,limit)
        transaction.oncomplete=()=>resolve(request.result.map(record=>record.event))
        transaction.onerror=transaction.onabort=()=>reject(transaction.error??request.error)
      })
    },
    async write(events,limit,validate){
      // Verify and validate incoming events outside any readwrite IDB transaction.
      const prepared:Array<{clean:NostrEvent;key:ListingKey}>=[]
      for(const event of events){
        const clean=verifyCleanEvent(event,MAX_EVENT_BYTES,2048)
        if(!clean)throw new Error('Invalid offline listing')
        prepared.push({clean,key:validate(clean)})
      }
      const db=await open()
      // Pre-read existing rows in a readonly transaction and verify differing old
      // records outside the readwrite transaction to avoid holding write locks during crypto.
      const existing=await new Promise<Map<string,NostrEvent>>((resolve,reject)=>{
        const found=new Map<string,NostrEvent>()
        const tx=db.transaction('listings','readonly'),store=tx.objectStore('listings')
        tx.oncomplete=()=>resolve(found)
        tx.onerror=tx.onabort=()=>reject(tx.error??new Error('Offline listing read failed'))
        for(const {key} of prepared){
          const req=store.get(key.id)
          req.onsuccess=()=>{if(req.result?.event)found.set(key.id,req.result.event)}
        }
      })
      const verifiedOld=new Map<string,{raw:NostrEvent;previous:ListingKey}>()
      for(const {clean,key} of prepared){
        const old=existing.get(key.id)
        if(!old||sameWireEvent(old,clean))continue
        const previous=validate(verifyCleanEvent(old,MAX_EVENT_BYTES,2048)??old)
        verifiedOld.set(key.id,{raw:old,previous})
      }
      return new Promise((resolve,reject)=>{
        const transaction=db.transaction('listings','readwrite'),store=transaction.objectStore('listings'),count=store.count()
        transaction.oncomplete=()=>resolve()
        transaction.onerror=transaction.onabort=()=>reject(transaction.error??new Error('Offline listing write failed'))
        count.onsuccess=()=>{
          let size=count.result
          // One transaction serializes competing tabs and rechecks the winning
          // revision inside storage, so neither tab can overwrite a tombstone.
          for(const {clean,key} of prepared){
            const request=store.get(key.id)
            request.onsuccess=()=>{
              try{
                const old=request.result?.event
                if(old&&sameWireEvent(old,clean))return
                const pre=verifiedOld.get(key.id)
                const previous=old?(pre&&sameWireEvent(old,pre.raw)?pre.previous:validate(verifyCleanEvent(old,MAX_EVENT_BYTES,2048)??old)):null
                if(previous&&!newer(key,previous)||!previous&&size>=limit)return
                if(!previous)size++
                store.put({coordinate:key.id,event:clean})
              }catch{transaction.abort()}
            }
          }
        }
      })
    },
  }
}
let shared:PublicListingCache<any>|null=null
/** Public inventory has its own database. No profile keys, chats, tokens, drafts,
 * search terms, uploads or private responses enter this cache. */
export function publicListingCache<T extends ListingKey=ListingKey>(validate:Validate<T>):PublicListingCache<T>|null {
  if(!globalThis.indexedDB)return null
  if(!shared){
    let storage:Storage|undefined;try{storage=globalThis.localStorage}catch{return null}
    shared=createPublicListingCache({backend:indexedBackend(globalThis.indexedDB),validate,storage})
  }
  return shared as PublicListingCache<T>
}
