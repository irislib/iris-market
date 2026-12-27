import type { CID, Hash, Store } from '@hashtree/core'
import { decode } from 'nostr-tools/nip19'
import type { Event, Filter } from 'nostr-tools'
import type { RuntimeSource, RuntimeQueryOptions } from 'nostr-pubsub'
import type { MapBlockCache } from './map/cache.ts'
import { CACHE_OPTIONS, DEFAULT_CACHE_MIB } from './map/config.ts'
import { verifyCleanEvent } from './verified-event.ts'

// Existing public archive supplies profiles/follows. Verified additional Market
// roots can be added here after their separate production publication gate.
export const DEFAULT_PUBLIC_INDEX_REFS = Object.freeze([
  'npub1yscmnnadrmvape0mvgzfx9uyl267klnhzy8znsr6ysl8wtxngpqsnx6dm0/nostr-event-index',
])
const INDEX_KINDS = new Set([0, 3, 5, 7368, 30402, 38383, 30405, 30406, 31555])
const ROOT_KINDS = [30064, 30078]
const HEX64 = /^[0-9a-f]{64}$/i
const KEY_HEX = /^(?:[0-9a-f]{2}){32,33}$/i
const MAX_QUERY_BYTES = 16 * 1024 * 1024
const MAX_P2P_BLOCK_BYTES = 4 * 1024 * 1024
const MAX_OBSERVED_ROOTS = 8
type RootQuery = (filters: Filter[], options?: RuntimeQueryOptions) => Promise<{events:Event[]}>
export type P2PBlockFetcher = (hashHex: string, signal?: AbortSignal) => Promise<Uint8Array | null>
interface IndexOptions { queryRoots: RootQuery; store?: Store; refs?: readonly string[]; now?: () => number; p2pFetch?: P2PBlockFetcher | null }
interface RootRecord { event: Event; cid: CID }
const cancelled = () => new DOMException('Public index request cancelled', 'AbortError')

function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function parsePublicHashtreeRoot(event: Event): { treeName: string; rootCid: CID } | null {
  if (!ROOT_KINDS.includes(event.kind)) return null
  const treeName = event.tags.find(tag => tag[0] === 'd')?.[1]
  const hashHex = event.tags.find(tag => tag[0] === 'hash')?.[1]
  if (!treeName || !hashHex || !HEX64.test(hashHex)) return null
  const hasAnyLabel = event.tags.some(tag => tag[0] === 'l' && typeof tag[1] === 'string' && tag[1].length > 0)
  if (hasAnyLabel && !event.tags.some(tag => tag[0] === 'l' && tag[1] === 'hashtree')) return null
  if (event.tags.some(tag => tag[0] === 'encryptedKey' || tag[0] === 'selfEncryptedKey')) return null
  const keyHex = event.tags.find(tag => tag[0] === 'key')?.[1]
  let key: Uint8Array | undefined
  if (keyHex !== undefined) {
    if (!KEY_HEX.test(keyHex)) return null
    key = hexBytes(keyHex)
    if (key.length === 33 && key[0] !== 1 && key[0] !== 2) return null
  }
  const rootCid: CID = key ? { hash: hexBytes(hashHex), key } : { hash: hexBytes(hashHex) }
  return { treeName, rootCid }
}

function reference(value: string) {
  const parts=value.split('/'),decoded=decode(parts[0])
  if(parts.length!==2||decoded.type!=='npub'||!/^nostr-(?:event-index|market-reviews-v1-[a-f0-9]{20})$/.test(parts[1])) throw new Error('Invalid public index reference')
  return {ref:value,author:decoded.data,name:parts[1]}
}
function newer(a:Event,b?:Event) { return !b||a.created_at>b.created_at||(a.created_at===b.created_at&&a.id<b.id) }

let coreMod: Promise<typeof import('@hashtree/core')> | null = null
let readerMod: Promise<typeof import('@hashtree/nostr-pubsub')> | null = null
let cacheMod: Promise<typeof import('./map/cache.ts')> | null = null
const loadCore = () => (coreMod ??= import('@hashtree/core'))
const loadReader = () => (readerMod ??= import('@hashtree/nostr-pubsub'))
const loadCacheMod = () => (cacheMod ??= import('./map/cache.ts'))

let cache:MapBlockCache|null=null
/** Same public block database and quota as maps; it contains no profile secrets. */
async function ensureCache():Promise<MapBlockCache> {
  let mib=DEFAULT_CACHE_MIB
  try { const saved=Number(localStorage.getItem('market-map-cache'));if(CACHE_OPTIONS.includes(saved))mib=saved } catch {}
  if(!cache){const {MapBlockCache:Ctor}=await loadCacheMod();cache=new Ctor({cacheMiB:mib})}
  else if(cache.maxBytes!==mib*1024*1024)await cache.setCacheMiB(mib)
  return cache
}
async function defaultStore():Promise<Store> {
  const current=await ensureCache()
  return {get:hash=>current.get(hash),has:hash=>current.store.has(hash),put:async()=>{throw new Error('Public index is read-only')},delete:async()=>false}
}
/** Local-only public block store for inbound P2P serving; never proxies CDN fetches. */
export async function localPublicBlockStore():Promise<Store> {
  const [current,{sha256,toHex}]=await Promise.all([ensureCache(),loadCore()])
  return {
    async get(hash:Hash){
      await current.ready
      const local=await current.store.get(hash)
      if(!local||local.byteLength>MAX_P2P_BLOCK_BYTES)return null
      return toHex(await sha256(local))===toHex(hash)?local:null
    },
    has:hash=>current.store.has(hash),
    put:async()=>false,
    delete:async()=>false,
  }
}

/** One source shared by the worker and the listing reducer. No second relay pool. */
export function createPublicIndex({queryRoots,store,refs=DEFAULT_PUBLIC_INDEX_REFS,now=()=>Math.floor(Date.now()/1000),p2pFetch:initialP2PFetch=null}:IndexOptions) {
  if(!Array.isArray(refs)||!refs.length||refs.length>4)throw new Error('Choose one to four public indexes')
  const selected=[...new Set(refs)].map(reference),roots=new Map<string,RootRecord>(),observed=new Map<string,RootRecord>()
  const pending=new Map<string,Promise<void>>(),refreshed=new Map<string,number>()
  let p2pFetch:P2PBlockFetcher|null=initialP2PFetch

  function parseRoot(input:Event) {
    const event=verifyCleanEvent(input,16384)
    if(!event||!ROOT_KINDS.includes(event.kind)||event.created_at>now()+300)return null
    const parsed=parsePublicHashtreeRoot(event)
    if(!parsed)return null
    return {event,parsed}
  }
  function admit(ref:ReturnType<typeof reference>,events:Event[]) {
    for(const input of events.slice(0,32))try {
      const checked=parseRoot(input)
      if(checked&&checked.event.pubkey===ref.author&&checked.parsed.treeName===ref.name&&newer(checked.event,roots.get(ref.ref)?.event)) {
        roots.set(ref.ref,{event:checked.event,cid:checked.parsed.rootCid})
      }
    }catch{/* A malformed pointer cannot replace a verified root. */}
  }
  /** Passively admit a signed public `nostr-event-index` root event (e.g. from P2P FIPS peers). */
  function observeRootEvent(input:Event):boolean {
    try {
      const checked=parseRoot(input)
      if(!checked)return false
      const {event,parsed}=checked
      const configured=selected.find(ref=>ref.author===event.pubkey&&ref.name===parsed.treeName)
      if(configured) {
        if(!newer(event,roots.get(configured.ref)?.event))return false
        roots.set(configured.ref,{event,cid:parsed.rootCid})
        return true
      }
      if(parsed.treeName!=='nostr-event-index')return false
      const partitionId=`${event.pubkey}/${parsed.treeName}`
      if(!newer(event,observed.get(partitionId)?.event))return false
      observed.set(partitionId,{event,cid:parsed.rootCid})
      while(observed.size>MAX_OBSERVED_ROOTS) {
        let oldestKey:string|undefined,oldestTime=Infinity
        for(const [key,record] of observed)if(record.event.created_at<oldestTime){oldestTime=record.event.created_at;oldestKey=key}
        if(!oldestKey)break
        observed.delete(oldestKey)
      }
      return true
    }catch{return false}
  }
  function listRoots() {
    const entries:Array<{partitionId:string;root:CID;event:Event}>=[]
    for(const ref of selected) {
      const record=roots.get(ref.ref)
      if(record)entries.push({partitionId:ref.ref,root:record.cid,event:record.event})
    }
    for(const [partitionId,record] of observed)entries.push({partitionId,root:record.cid,event:record.event})
    return entries
  }
  function setP2PFetch(fetcher:P2PBlockFetcher|null) { p2pFetch=fetcher }
  function refresh(ref:ReturnType<typeof reference>,deadline:number) {
    let task=pending.get(ref.ref)
    if(task)return task
    task=(async()=>{
      const filters=[{kinds:ROOT_KINDS,authors:[ref.author],'#d':[ref.name],limit:16}]
      const cached=await queryRoots(filters,{cache:'cache-only',limit:16,deadline});admit(ref,cached.events)
      if(Date.now()-(refreshed.get(ref.ref)??0)<60000)return
      refreshed.set(ref.ref,Date.now())
      const live=queryRoots(filters,{cache:'network-only',limit:16,deadline}).then(report=>admit(ref,report.events)).catch(()=>{})
      if(!roots.has(ref.ref))await live
    })().catch(()=>{}).finally(()=>pending.delete(ref.ref))
    pending.set(ref.ref,task);return task
  }
  async function readVerifiedP2P(hash:Hash,signal?:AbortSignal):Promise<Uint8Array|null> {
    if(!p2pFetch||signal?.aborted)return null
    const {sha256,toHex}=await loadCore()
    const expected=toHex(hash)
    try {
      const candidate=await p2pFetch(expected,signal)
      if(!candidate||candidate.byteLength>MAX_P2P_BLOCK_BYTES)return null
      return toHex(await sha256(candidate))===expected?candidate:null
    }catch(error){if(signal?.aborted)throw cancelled();return null}
  }
  async function query(filters:Filter[],options:RuntimeQueryOptions={}) {
    if(options.signal?.aborted)throw cancelled()
    if(!filters.length||filters.length>64||filters.some(filter=>!filter.kinds?.length||filter.kinds.some(kind=>!INDEX_KINDS.has(kind))))return{events:[],complete:true}
    const deadline=Math.min(options.deadline??Date.now()+6000,Date.now()+10000)
    const work=selected.map(ref=>refresh(ref,Math.min(deadline,Date.now()+2500)))
    // Cached roots are immediately usable; a fresh lookup runs in the background.
    if(!selected.every(ref=>roots.has(ref.ref)))await Promise.race([Promise.all(work),new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(done,Math.max(0,deadline-Date.now()))
      function done(){clearTimeout(timer);options.signal?.removeEventListener('abort',abort);resolve()}
      function abort(){clearTimeout(timer);options.signal?.removeEventListener('abort',abort);reject(cancelled())}
      options.signal?.addEventListener('abort',abort,{once:true})
      void Promise.all(work).then(done)
    })])
    if(options.signal?.aborted)throw cancelled()
    const entries=listRoots().map(({partitionId,root})=>({partitionId,root}))
    if(!entries.length)return{events:[],complete:false}
    const [backing,{HashtreeNostrEventReader}]=await Promise.all([store?Promise.resolve(store):defaultStore(),loadReader()])
    let bytes=0,blocks=0
    const bounded:Store={...backing,get:async hash=>{
      if(options.signal?.aborted)throw cancelled()
      if(++blocks>2048)throw new Error('Public index read exceeded its block budget')
      let value:Uint8Array|null=null
      if(p2pFetch&&!await backing.has(hash)) {
        value=await readVerifiedP2P(hash,options.signal)
        if(!value)try{value=await backing.get(hash)}catch{value=null}
      }else{
        value=await backing.get(hash)
      }
      bytes+=value?.byteLength??0
      if(bytes>MAX_QUERY_BYTES)throw new Error('Public index read exceeded its byte budget')
      return value
    },has:hash=>backing.has(hash),put:async()=>{throw new Error('Public index is read-only')},delete:async()=>false}
    const reader=new HashtreeNostrEventReader({store:bounded,roots:entries,sourceId:'iris-market-public-index',maxConcurrentPartitions:1})
    const result=await reader.query(filters,{signal:options.signal,deadline,limit:Math.min(1024,options.limit??1024)})
    return {...result,complete:result.complete&&selected.every(ref=>roots.has(ref.ref))}
  }
  // The worker's MessagePort bridge advertises subscribe for every source.
  // Supply an idle live stream so its historical query is still attached.
  const source:RuntimeSource={id:'iris-market-public-index',query,subscribe:()=>({close(){}})}
  return {source,query,observeRootEvent,listRoots,setP2PFetch}
}
