import { deploymentBase } from './asset-url.ts'

/** Installation is optional; ordinary browsing survives unsupported/private modes. */
export async function registerPwa({serviceWorker=globalThis.navigator?.serviceWorker,href=globalThis.location?.href}: {serviceWorker?:Pick<ServiceWorkerContainer,'register'>;href?:string}={}) {
  if(!serviceWorker||!href)return null
  const base=deploymentBase(href)
  if(base.protocol!=='https:'&&!(base.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(base.hostname)))return null
  try{
    // A new version is ready for the next page load. `keepCurrent` decides whether an open page loads again.
    return await serviceWorker.register(new URL('sw.js',base).href,{scope:base.pathname,type:'module',updateViaCache:'none'})
  }catch{return null}
}

interface CurrentOptions {
  serviceWorker?:Pick<ServiceWorkerContainer,'controller'|'addEventListener'|'getRegistration'>
  /** Somebody only looks around here: nothing on the page is under way. */
  browsing:()=>boolean
  /** Something is typed, chosen or open. */
  busy:()=>boolean
  reload:()=>void
  page?:EventTarget&{hidden:boolean};target?:EventTarget;now?:()=>number
  /** Out of sight for this long, the page can change without anybody noticing. */
  away?:number
  /** A page that stays open looks for a new version this often. */
  every?:number
}
/**
 * Brings an open page to the newest version by itself, but never while somebody uses it: right away when nobody
 * touched the page yet, otherwise after it was out of sight for a while. An order, a draft or a payment is
 * never loaded again. Everybody else has the newest version the next time the page loads.
 */
export function keepCurrent({serviceWorker=globalThis.navigator?.serviceWorker,browsing,busy,reload,page=document,target=window,now=Date.now,away=30*60_000,every=60*60_000}:CurrentOptions) {
  if(!serviceWorker)return
  let first=!serviceWorker.controller,touched=false,outdated=false,done=false,left=0,checked=now(),timer:ReturnType<typeof setTimeout>|undefined
  for(const kind of['pointerdown','keydown','wheel','touchstart'])target.addEventListener(kind,()=>{touched=true},{capture:true,once:true,passive:true})
  const renew=()=>{if(!outdated||done||busy()||!browsing())return;done=true;reload()}
  serviceWorker.addEventListener('controllerchange',()=>{
    // The very first visit gets its offline copy now, which is the version it already shows.
    if(first){first=false;return}
    outdated=true
    if(!touched||page.hidden&&now()-left>=away)renew()
  })
  const look=()=>{if(page.hidden||now()-checked<every)return;checked=now();void serviceWorker.getRegistration().then(found=>found?.update()).catch(()=>{})}
  page.addEventListener('visibilitychange',()=>{
    clearTimeout(timer)
    if(page.hidden){left=now();timer=setTimeout(renew,away);return}
    // A sleeping computer runs no timers.
    if(now()-left>=away)renew()
    look()
  })
  setInterval(look,every)
}
