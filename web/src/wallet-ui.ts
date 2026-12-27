import '../wallet.css';
import { flushSync, mount } from 'svelte';
import { createSurface } from './surface.ts';
import type { OrderView } from './orders.ts';
import type { EscrowAction } from './wallet/escrow.ts';
import { destroySharedWalletClient } from './shared-wallet.ts';
import Wallet from './wallet-view/Wallet.svelte';
import { WalletView, type AddMoney, type WalletOptions } from './wallet-view/state.svelte.ts';

export function setupWallet({page,onNavigate=()=>{},onClose=()=>{},...options}: WalletOptions & {page?:HTMLElement;onNavigate?:()=>void;onClose?:()=>void}){
  const dialog=createSurface({className:'wallet-dialog',label:'Wallet',pageHost:page,onOpen:onNavigate,onClose});
  const wallet=new WalletView(dialog,options);
  mount(Wallet,{target:dialog,props:{wallet}});
  flushSync();
  dialog.addEventListener('close',()=>wallet.closed());
  // Callers read the wallet right after these resolve.
  const synced=async<T>(work:Promise<T>)=>{try{return await work}finally{flushSync()}};
  const open=(add?:AddMoney)=>synced(wallet.open(add));
  window.addEventListener('pagehide',()=>{wallet.destroy();if(options.sharedWallet===undefined)destroySharedWalletClient();});
  document.getElementById('wallet-tab').onclick=()=>void open();
  return {
    open,
    openToken:(token:string,onReceived?:()=>void,orderId?:string)=>synced(wallet.openToken(token,onReceived,orderId)),
    collect:(token:string,order:OrderView)=>synced(wallet.collect(token,order)),
    takeBack:(token:string,order:OrderView)=>synced(wallet.takeBack(token,order)),
    bringBack:(orderId:string)=>synced(wallet.bringBack(orderId)),
    lookFor:(token:string,orderId?:string)=>wallet.lookFor(token,orderId),
    payOrder:(order:OrderView,send:(token:string)=>Promise<void>,onDone:()=>void,options?:{returning?:boolean;round?:number;warning?:(order:OrderView)=>string})=>synced(wallet.payOrder(order,send,onDone,options)),
    escrow:(request:EscrowAction)=>wallet.escrow(request),held:()=>wallet.held(),
    wordsCoverMoney:()=>wallet.wordsCoverMoney(),
    accountChanged:()=>{wallet.followPerson();wallet.followOrder();flushSync();},
    refreshDisplay:()=>{wallet.render();flushSync();},
    hide:()=>{dialog.hide();flushSync();},
  };
}
