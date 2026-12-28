export interface ShellAsset {path:string;sha256:string;bytes:number}
interface ShellOptions {
  scope:string;revision:string;assets:readonly ShellAsset[];onDemand?:readonly ShellAsset[];caches:CacheStorage;
  fetch:(request:Request)=>Promise<Response>;
}
const MAX_SHELL_BYTES=24*1024*1024
const INSTALL_CONCURRENCY=6
const sha=async(bytes:ArrayBuffer)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),value=>value.toString(16).padStart(2,'0')).join('')
const isImmutablePath=(path:string)=>/^(?:chunks|assets)\//.test(path)

export function createOfflineShell({scope,revision,assets,onDemand=[],caches,fetch}:ShellOptions) {
  const base=new URL(scope),prefix=`iris-market-shell:${base.href}:`,name=prefix+revision
  if(!/^[a-f0-9]{64}$/.test(revision)||!base.pathname.endsWith('/')||assets.length+onDemand.length>256||!assets.length)throw new Error('Invalid offline shell')
  const files=new Map<string,ShellAsset>(),optionalFiles=new Map<string,ShellAsset>();let total=0
  const register=(list:readonly ShellAsset[],target:Map<string,ShellAsset>)=>{
    for(const asset of list){
      if(!/^[a-zA-Z0-9_./-]+$/.test(asset.path)||asset.path.startsWith('/')||asset.path.split('/').some(part=>!part||part==='.'||part==='..')||!/^[a-f0-9]{64}$/.test(asset.sha256)||!Number.isSafeInteger(asset.bytes)||asset.bytes<0)throw new Error('Invalid offline asset')
      total+=asset.bytes;if(total>MAX_SHELL_BYTES)throw new Error('Offline shell exceeds its storage bound')
      target.set(new URL(asset.path,base).href,asset)
    }
  }
  register(assets,files)
  register(onDemand,optionalFiles)
  const index=new URL('index.html',base).href
  // Static hosts serve index.html at the directory URL. Keep redirect rejection for every fetch.
  const networkURL=(url:string)=>url===index?base.href:url
  if(!files.has(index))throw new Error('Offline shell requires its entry page')
  async function fetchVerified(url:string,asset:ShellAsset):Promise<Response> {
    // Content-hashed chunks/assets may reuse the HTTP cache; every byte is still SHA-256 verified below.
    // The browser may already have a large data file, and asks only whether it changed.
    const cacheMode:RequestCache=isImmutablePath(asset.path)?'default':asset.path.endsWith('.bin')?'no-cache':'no-store'
    const response=await fetch(new Request(networkURL(url),{cache:cacheMode,credentials:'omit',redirect:'error'}))
    if(!response.ok||response.type==='opaque'||response.redirected)throw new Error('Offline asset is unavailable')
    const declared=Number(response.headers.get('content-length'))
    if(declared>asset.bytes)throw new Error('Offline asset is larger than its release')
    const reader=response.body?.getReader();if(!reader)throw new Error('Offline asset has no body')
    const chunks:Uint8Array[]=[];let length=0
    try{for(;;){const next=await reader.read();if(next.done)break;length+=next.value.byteLength;if(length>asset.bytes)throw new Error('Offline asset exceeded its bound');chunks.push(next.value)}}finally{await reader.cancel()}
    const bytes=new Uint8Array(length);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length}
    if(length!==asset.bytes||await sha(bytes.buffer)!==asset.sha256)throw new Error('Offline asset failed release verification')
    const headers=new Headers(response.headers);headers.delete('content-encoding');headers.delete('content-length')
    return new Response(bytes,{status:response.status,statusText:response.statusText,headers})
  }
  function navigation(url:URL) {
    if(url.origin!==base.origin||!url.pathname.startsWith(base.pathname))return false
    const path=url.pathname.slice(base.pathname.length)
    // An order address in the normal detail URL contains an encoded colon.
    if(/^orders\/[0-9a-f]{64}(?:%3[Aa]|:)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(path))return true
    return /^(?:|index\.html|saved|post|courier|settings(?:\/profile)?|wallet|orders(?:\/[A-Za-z0-9_-]+)?|messages(?:\/npub1[ac-hj-np-z02-9]{58})?|npub1[ac-hj-np-z02-9]{58}(?:\/[^/]+)?|naddr1[ac-hj-np-z02-9]+)$/.test(path)
  }
  /** A file that belongs to one release only, as its name changes with what is in it. */
  const releaseFile=(href:string)=>href.startsWith(base.href)&&isImmutablePath(href.slice(base.href.length))
  const others=async()=>(await caches.keys()).filter(key=>key.startsWith(prefix)&&key!==name)
  function handles(request:Request) {
    if(request.method!=='GET')return false
    const url=new URL(request.url)
    return request.mode==='navigate'?navigation(url):!url.search&&(files.has(url.href)||optionalFiles.has(url.href)||releaseFile(url.href))
  }
  return {
    name,handles,
    async install(){
      // Verify the entire core shell release before finishing install. Write each verified
      // asset incrementally so peak RAM stays bounded, and delete the cache atomically on error.
      const entries=[...files.entries()]
      const earlier=await others()
      const cache=await caches.open(name)
      /** What an earlier release already saved and did not change is not downloaded again. */
      const kept=async(url:string,asset:ShellAsset)=>{
        for(const key of earlier){
          const saved=await(await caches.open(key)).match(url),bytes=await saved?.clone().arrayBuffer()
          if(saved&&bytes?.byteLength===asset.bytes&&await sha(bytes)===asset.sha256)return saved
        }
      }
      let cursor=0
      const worker=async()=>{
        while(cursor<entries.length){
          const [url,asset]=entries[cursor++]
          await cache.put(url,await kept(url,asset)??await fetchVerified(url,asset))
        }
      }
      try{await Promise.all(Array.from({length:Math.min(INSTALL_CONCURRENCY,entries.length)},worker))}
      catch(error){await caches.delete(name);throw error}
      // Extras that somebody uses, such as the map, stay with them too.
      for(const [url,asset] of optionalFiles)try{const saved=await kept(url,asset);if(saved)await cache.put(url,saved)}catch{/* Saved again on the next use. */}
    },
    /** The release before this one stays for the pages that are open with it. The browser lists caches oldest first. */
    async activate(){for(const key of(await others()).slice(0,-1))await caches.delete(key)},
    async respond(request:Request){
      if(!handles(request))throw new Error('Request is outside the offline shell')
      const url=request.mode==='navigate'?index:request.url
      const cache=await caches.open(name)
      const cached=await cache.match(url)
      if(cached)return cached
      const optional=optionalFiles.get(url)
      if(optional){
        const verified=await fetchVerified(url,optional)
        try{await cache.put(url,verified.clone())}catch{/* Storage pressure never blocks serving a verified response. */}
        return verified
      }
      if(!files.has(url))for(const key of(await others()).reverse()){const saved=await(await caches.open(key)).match(url);if(saved)return saved}
      // Cache eviction may occur under storage pressure. Do not save an
      // unverified network replacement into this immutable release cache.
      return fetch(new Request(networkURL(url),{credentials:'omit',redirect:'error'}))
    },
  }
}
