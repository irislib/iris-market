/**
 * Several Market tabs share one saved account, but only one may run it: message keys move
 * forward with every message. The tab in use holds a browser lock. The others pause, then
 * catch up from saved data when the reader returns to them or the tab in use closes.
 */
interface Channel {postMessage(value:unknown):void;close():void;onmessage:((event:MessageEvent)=>void)|null;unref?():void}
type Page = Pick<Document,'addEventListener'|'removeEventListener'|'visibilityState'>;
interface TabOptions {locks?:Pick<LockManager,'request'>;channel?:Channel;page?:Page;view?:Pick<Window,'addEventListener'|'removeEventListener'>;patience?:number}
export type TabTurn = ReturnType<typeof createTabTurn>;
const NAME='iris-market-account';

export function createTabTurn({locks=globalThis.navigator?.locks,channel=locks&&typeof BroadcastChannel!=='undefined'?new BroadcastChannel(NAME) as Channel:undefined,page=document,view=window,patience=3000}:TabOptions={}) {
  let release:(()=>void)|undefined,waiting:AbortController|undefined,acquiring:Promise<void>|undefined,later:ReturnType<typeof setTimeout>|undefined,asked=false,closed=false;
  let onYield:()=>Promise<unknown>=async()=>{},onReturn:()=>unknown=()=>{},started:(()=>void)|undefined;
  const visible=()=>page.visibilityState==='visible';
  const returned=()=>{if(started){const go=started;started=undefined;go();}else void onReturn();};
  const hold=(options:LockOptions)=>new Promise<void>((granted,refused)=>{
    let give:(()=>void)|undefined;
    locks!.request(NAME,options,()=>new Promise<void>(done=>{give=()=>done();release=give;granted();})).then(()=>{},error=>{
      refused(error);
      // Another tab took the lock because this one did not answer in time.
      if(give&&release===give){release=undefined;void onYield().catch(()=>{});}
    });
  });
  /** Waits in line without interrupting the tab in use. */
  const standBy=()=>{
    if(closed||release||waiting||acquiring)return;
    const turn=waiting=new AbortController();
    hold({signal:turn.signal}).then(()=>{if(waiting===turn)waiting=undefined;returned();},()=>{if(waiting===turn)waiting=undefined;});
  };
  const yieldTurn=async()=>{
    const give=release;release=undefined;asked=false;
    if(give){await onYield().catch(()=>{});give();}
    clearTimeout(later);later=setTimeout(standBy,1000);(later as {unref?():void}).unref?.();
  };
  /** Takes over from the tab in use once it has saved everything. */
  const acquire=():Promise<void>=>{
    if(!channel||release||closed)return Promise.resolve();
    return acquiring??=(async()=>{
      waiting?.abort();waiting=undefined;clearTimeout(later);channel.postMessage('in-use');
      const limit=new AbortController(),timer=setTimeout(()=>limit.abort(),patience);
      try{await hold({signal:limit.signal});}catch{if(!release&&!closed)await hold({steal:true});}finally{clearTimeout(timer);}
      if(asked)void yieldTurn();
    })().finally(()=>{acquiring=undefined;});
  };
  const arrive=()=>{if(visible()&&!release&&!closed)void acquire().then(returned);};
  if(channel) {
    channel.unref?.();
    channel.onmessage=()=>{if(acquiring){asked=true;return;}waiting?.abort();waiting=undefined;void yieldTurn();};
    page.addEventListener('visibilitychange',arrive);view.addEventListener('focus',arrive);
  }
  return {
    acquire,
    /** Resolves when this tab may open the account. A tab opened in the background waits its turn. */
    start(handlers:{onYield:()=>Promise<unknown>;onReturn:()=>unknown}):Promise<void> {
      ({onYield,onReturn}=handlers);
      if(!channel||visible())return acquire();
      return new Promise(resolve=>{started=resolve;standBy();});
    },
    close(){closed=true;clearTimeout(later);waiting?.abort();release?.();release=undefined;if(channel){page.removeEventListener('visibilitychange',arrive);view.removeEventListener('focus',arrive);channel.close();}},
  };
}
