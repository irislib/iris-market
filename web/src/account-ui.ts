import '../account.css';
import {flushNow} from './account/flush.ts';
import {mount, unmount} from 'svelte';
import {setupMarketplaceFlags} from './account/marketplace-flags-ui.ts';
import {createSurface} from './surface.ts';
import {setupHeaderIdentity} from './menu.ts';
import {createAvatar, createUserName} from './people.ts';
import AccountPanel from './account/AccountPanel.svelte';
import Inbox from './account/Inbox.svelte';
import MessageSettings from './account/MessageSettings.svelte';
import {AccountController, type AccountOptions, type AccountState} from './account/controller.svelte.ts';
import {initSharedLoginFlag, isSharedLoginEnabled, sharedLogin} from './shared-login.ts';

export type {AccountState};

export function setupAccount(options:AccountOptions) {
  const {accountPage,onAccountPage=()=>{},onAccountClose=()=>{},messagePage,onMessagePage=()=>{},onMessageClose=()=>{},isPreview}=options;
  const c=new AccountController(options);
  c.account=createSurface({className:'account-dialog',label:'Profile settings',pageHost:accountPage,onOpen:onAccountPage,onClose:onAccountClose});
  c.inbox=createSurface({className:'account-dialog',label:'Messages',pageHost:messagePage,onOpen:()=>onMessagePage(c.selected||undefined),onClose:onMessageClose});
  c.inbox.classList.add('inbox-dialog');
  mount(AccountPanel,{target:c.account,props:{c}});
  mount(Inbox,{target:c.inbox,props:{c}});
  c.headerIdentity=setupHeaderIdentity({createAvatar,createUserName,onProfile:key=>c.options.onProfile(key)});
  const preferences=document.querySelector('#preferences-dialog');
  const settings=preferences?mount(MessageSettings,{target:preferences,props:{c}}):undefined;
  // Later setup reads the mounted markup (private matching anchors its link in Messages).
  flushNow();
  c.account.addEventListener('close',()=>{if(c.state.status!=='ready')c.controller?.abort();});
  c.inbox.addEventListener('close',()=>c.inboxClosed());
  const uncovered=(event:Event)=>{if(c.inbox.open&&event.target!==c.inbox)queueMicrotask(c.uncovered);};
  window.addEventListener('resize',c.scheduleSeen);
  document.addEventListener('visibilitychange',c.refreshUnread);document.addEventListener('close',uncovered,true);window.addEventListener('focus',c.refreshUnread);
  const showAccount=(settings?:{posting?:boolean;reason?:string})=>c.showAccount(settings);
  let privateMatchesLoaded:Promise<void>|null=null;
  let disposed=false;
  const ensurePrivateMatches=()=>{
    if(privateMatchesLoaded||disposed)return privateMatchesLoaded??Promise.resolve();
    privateMatchesLoaded=import('./private-match-ui.ts').then(({setupPrivateMatches})=>{
      if(!disposed)setupPrivateMatches(api,options.getMatchListings??(()=>[]),c.inbox);
    }).catch(()=>{privateMatchesLoaded=null;});
    return privateMatchesLoaded;
  };
  const showInbox=()=>{void ensurePrivateMatches();return c.showInbox();};
  document.getElementById('account-button')!.onclick=()=>showAccount();document.getElementById('inbox-tab')!.onclick=showInbox;
  const messaging=c.messaging;
  initSharedLoginFlag();
  c.restored=isPreview()?Promise.resolve(c.renderAccount()):(c.turn?.start({
    onYield:async()=>{await c.restored;await messaging.pause();},
    onReturn:()=>messaging.paused()?messaging.resume():c.state.status==='signed-out'?messaging.restore():undefined,
  })??Promise.resolve()).then(()=>messaging.restore()).then(value=>{c.state=value as AccountState;c.renderAccount();if(c.pendingInvite)c.showAccount();}).catch(error=>{c.fail(error);if(c.pendingInvite)c.showAccount();});
  if(!isPreview())void c.restored.then(async()=>{
    if(c.state.status==='signed-out'){
      await c.loadGuest();c.renderAccount();
    }
    if (!isSharedLoginEnabled()) return;
    if (c.state.status === 'ready' && c.state.mode !== 'shared') {
      return;
    }
    if (c.state.status === 'locked') {
      return;
    }
    const currentAccountKind = c.state.status === 'ready' && c.state.mode === 'shared' ? 'shared' : 'none';
    const currentPubkey = currentAccountKind === 'shared' ? c.state.ownerPubkey ?? null : null;
    try {
      const resolution = await sharedLogin.resolveStartupSession({
        currentAccountKind,
        currentPubkey,
        timeoutMs: 3_500,
      });
      if (resolution.action !== 'keep' || !resolution.unavailable) {
        c.setSharedAccounts(resolution.accounts);
      }
      if (resolution.action === 'sign_out') {
        if (c.state.status === 'ready' && c.state.mode === 'shared') {
          await messaging.lock();
          c.renderAccount();
        }
        return;
      }
      if (resolution.action === 'activate') {
        if (c.state.status === 'signed-out') {
          c.state = await messaging.loginWithShared({
            pubkey: resolution.account.pubkey,
            name: resolution.account.name,
            persistSelection: false,
          }) as AccountState;
          c.renderAccount();
        } else if (
          c.state.status === 'ready'
          && c.state.mode === 'shared'
          && c.state.ownerPubkey !== resolution.account.pubkey
          && (
            resolution.reason === 'fallback'
            || !resolution.accounts.some(account => account.pubkey === c.state.ownerPubkey)
          )
        ) {
          await messaging.lock();
          c.renderAccount();
          try {
            c.state = await messaging.loginWithShared({
              pubkey: resolution.account.pubkey,
              name: resolution.account.name,
              persistSelection: false,
            }) as AccountState;
            c.renderAccount();
          } catch {
            // Existing local vault belongs to a different account; remain safely locked.
          }
        }
      }
    } catch {
      // Bridge blocked, offline, or slow: keep guest browsing or restored session usable.
    }
  }).catch(()=>{});
  window.addEventListener('pagehide',()=>{disposed=true;if(c.readFrame!==undefined)cancelAnimationFrame(c.readFrame);window.removeEventListener('resize',c.scheduleSeen);clearTimeout(c.guestTimer);c.forgetPhotos();if(settings)void unmount(settings);document.removeEventListener('visibilitychange',c.refreshUnread);document.removeEventListener('close',uncovered,true);window.removeEventListener('focus',c.refreshUnread);c.controller?.abort();void messaging.destroy().finally(()=>c.turn?.close());});
  const api={ messaging, restored:c.restored, refreshGuestHistory:async()=>{await c.loadGuest();if(c.state.status==='signed-out')c.renderInbox();}, state:()=>c.state, backup:()=>c.backup(), wordsCoverMoney:async()=>await c.options.wordsCoverMoney?.()??false, shareHistory:c.shareHistory, setServerCopy:c.setServerCopy, declineServerCopy:c.declineServerCopy, showAccount, showInbox, showMessages:()=>{void ensurePrivateMatches();c.leaveChat();return c.showInbox();}, ensurePrivateMatches, openChat:(pubkey:string,settings?:Parameters<AccountController['openChat']>[1])=>{void ensurePrivateMatches();return c.openChat(pubkey,settings);}, composeMessage:(text:string)=>c.composeMessage(text), sendPhoto:(file:File,settings?:{number?:number})=>c.photos.send(file,settings), openPhoto:(nhash:string)=>c.openPhoto(nhash), orderOpened:(id:string)=>c.orderOpened(id), hideInbox:()=>c.inbox.hide(), closeAccount:()=>c.account.hide(), hideAccount:()=>c.account.hide(), onReady:(listener:()=>void)=>c.readyListeners.add(listener), onState:(listener:(state:AccountState)=>void)=>{c.stateListeners.add(listener);return()=>c.stateListeners.delete(listener)} };
  setupMarketplaceFlags(api);
  api.onState(()=>{if(!privateMatchesLoaded&&c.state.status==='ready'&&(messaging.privateMatchView?.()||(messaging.privateMatchWaiting?.()??0)>0))void ensurePrivateMatches();});
  if(preferences&&!(preferences as HTMLElement).hidden)void ensurePrivateMatches();
  return api;
}
