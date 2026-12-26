// Every page asks this, also before anything about escrow has been opened.
import '../../shared/escrow/default-provider.js';
export type MarketplaceTool = 'escrow';
let activeOwner = '';
export type EscrowProvider = {profile:string; name:string; notice?:string};
/** The provider suggested at checkout, once one is configured. Protected payments are then on unless switched off. */
export function defaultEscrowProvider():EscrowProvider|null {
  const value=(globalThis as {IrisEscrowDefault?:EscrowProvider}).IrisEscrowDefault;
  return value && /^[0-9a-f]{64}$/.test(value.profile) ? value : null;
}
const setting = (id:MarketplaceTool, owner:string) => `market-tools-v1/${owner || 'guest'}/${id}`;
export function marketplaceToolEnabled(id:MarketplaceTool, owner=activeOwner):boolean {
  try { const saved=localStorage.getItem(setting(id,owner)); return saved===null ? !!defaultEscrowProvider() : saved==='1'; } catch { return false; }
}
export function saveMarketplaceTool(id:MarketplaceTool, enabled:boolean, owner=activeOwner) {
  localStorage.setItem(setting(id,owner), enabled?'1':'0');
}
/** Switches the profile whose tool settings apply; returns the previous one. */
export function setMarketplaceOwner(owner:string):string {
  const previous=activeOwner;activeOwner=owner;
  // A choice made before signing in carries over to a profile that has not made its own.
  if(!previous&&owner)try{for(const id of ['escrow'] as MarketplaceTool[])if(localStorage.getItem(setting(id,owner))===null&&localStorage.getItem(setting(id,''))!==null)localStorage.setItem(setting(id,owner),localStorage.getItem(setting(id,''))!);}catch{}
  return previous;
}
