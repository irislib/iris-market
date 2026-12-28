import {createOfflineShell,type ShellAsset} from './offline-shell.ts'
declare const __MARKET_SHELL__:readonly ShellAsset[]
declare const __MARKET_ONDEMAND__:readonly ShellAsset[] | undefined
declare const __MARKET_REVISION__:string
const worker=self as unknown as ServiceWorkerGlobalScope
const onDemand=typeof __MARKET_ONDEMAND__==='undefined'?[]:__MARKET_ONDEMAND__
const shell=createOfflineShell({scope:worker.registration.scope,revision:__MARKET_REVISION__,assets:__MARKET_SHELL__,onDemand,caches:worker.caches,fetch:request=>worker.fetch(request)})
// Takes over at once, so the next time a page loads it is the newest one. Pages that are already open keep
// getting the files of the version they started with.
worker.addEventListener('install',event=>event.waitUntil(shell.install().then(()=>worker.skipWaiting())))
worker.addEventListener('activate',event=>event.waitUntil(shell.activate().then(()=>worker.clients.claim())))
worker.addEventListener('fetch',event=>{if(shell.handles(event.request))event.respondWith(shell.respond(event.request))})
