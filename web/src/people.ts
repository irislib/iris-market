import { minidenticon } from 'minidenticons';
import { imageUrl, readImageSettings } from './media.ts';
import { DEFAULT_RELAYS } from './market.ts';
import { readProfileMetadata, watchProfileMetadata, type SocialConnection } from './profiles.ts';
let getRelays = () => DEFAULT_RELAYS, isPreview = () => false, onChange = () => {}, pending = new Set<string>(), attempted = new Map<string,number>(), queued = false, generation = 0;
let relationshipFor: (key:string)=>SocialConnection|undefined = () => undefined, makeRelationshipBadge: (relation:SocialConnection)=>HTMLElement|null = () => null;
const watches = new Set<ReturnType<typeof watchProfileMetadata>>(), activeKeys=new Set<string>();
// Rows still showing a placeholder when their watch ends are asked again, this many times at most.
const MAX_REASKS=2,reasks=new Map<string,number>();
let watchMetadata=watchProfileMetadata,bootstrapGeneration=-1,bootstrapController:AbortController|undefined;
let refreshTimer:ReturnType<typeof setTimeout>|undefined,refreshFrame:number|undefined,pendingRefreshAll=false;
const pendingRefreshKeys=new Set<string>();
function cancelScheduledRefresh(){
  if(refreshTimer!==undefined){clearTimeout(refreshTimer);refreshTimer=undefined;}
  if(refreshFrame!==undefined&&typeof cancelAnimationFrame==='function'){cancelAnimationFrame(refreshFrame);refreshFrame=undefined;}
  pendingRefreshAll=false;pendingRefreshKeys.clear();
}
function flushScheduledRefresh(run:number){
  refreshTimer=undefined;refreshFrame=undefined;
  if(run!==generation){pendingRefreshAll=false;pendingRefreshKeys.clear();return;}
  if(pendingRefreshAll||pendingRefreshKeys.size>16){
    pendingRefreshAll=false;pendingRefreshKeys.clear();
    refreshPeople();onChange();
    return;
  }
  const keys=[...pendingRefreshKeys];pendingRefreshKeys.clear();
  if(!keys.length)return;
  for(const key of keys)refreshPerson(key);
  onChange();
}
function scheduleRefreshPeople(run:number,pubkey?:string){
  if(run!==generation)return;
  if(pubkey)pendingRefreshKeys.add(pubkey);else pendingRefreshAll=true;
  if(refreshTimer!==undefined||refreshFrame!==undefined)return;
  if(typeof requestAnimationFrame==='function'){
    refreshFrame=requestAnimationFrame(()=>flushScheduledRefresh(run));
  }else{
    refreshTimer=setTimeout(()=>flushScheduledRefresh(run),50);
    refreshTimer.unref?.();
  }
}
type BootstrapOptions={relays:readonly string[];signal:AbortSignal;onProgress:()=>void};
const defaultBootstrap=async(options:BootstrapOptions)=>{const module=await import('./profile-bootstrap.ts');await module.seedProfileMetadata(options);};
let loadBootstrap=defaultBootstrap;
function seedProfiles(){
  if(isPreview()||bootstrapGeneration===generation)return;const run=generation;bootstrapGeneration=run;bootstrapController=new AbortController();
  void loadBootstrap({relays:getRelays(),signal:bootstrapController.signal,onProgress:()=>scheduleRefreshPeople(run)}).catch(()=>{/* Live metadata remains available if startup hints cannot load. */});
}
interface PeopleOptions { getRelays:()=>string[]; isPreview:()=>boolean; onChange?:()=>void; relationshipFor?:(key:string)=>SocialConnection|undefined; makeRelationshipBadge?:(relation:SocialConnection)=>HTMLElement|null; watchMetadata?:typeof watchProfileMetadata;loadBootstrap?:(options:BootstrapOptions)=>Promise<void> }
export function setupPeople(options:PeopleOptions) { resetPeople();watchMetadata=options.watchMetadata??watchProfileMetadata;loadBootstrap=options.loadBootstrap??defaultBootstrap;getRelays = options.getRelays; isPreview = options.isPreview; onChange = options.onChange || (() => {}); relationshipFor = options.relationshipFor || (() => undefined); makeRelationshipBadge = options.makeRelationshipBadge || (() => null);seedProfiles(); }
export const personFor = key => readProfileMetadata(key, { relays: getRelays() });
export const nameFor = key => personFor(key).name;
/** Whether this person is someone the user follows, or known through them. */
export const isConnected = (key:string) => relationshipFor(key)?.distance != null;
const identicon = key => `data:image/svg+xml,${encodeURIComponent(minidenticon(key, 65, 55))}`;
function paintAvatar(image, person) {
  const config = readImageSettings(), size = image.width || 28;
  const proxied = imageUrl(person.pictureUrl, { width: size, square: true, static: true }, config)
    || (config.useProxy ? null : imageUrl(person.pictureUrl, { width: size, square: true }, config));
  const source = proxied || identicon(person.pubkey);
  if (image.dataset.source === source) return;
  image.dataset.source = source; image.src = source;
  image.onerror = proxied ? () => { image.onerror = null; image.src = identicon(person.pubkey); } : null;
}
export function createAvatar(key, { size = 28 } = {}) {
  const image = document.createElement('img'); image.className = 'user-avatar'; image.dataset.personAvatar = key;
  image.width = size; image.height = size; image.alt = ''; image.loading = 'lazy'; image.referrerPolicy = 'no-referrer';
  paintAvatar(image, personFor(key)); return image;
}
export function createUserName(key) {
  const label = document.createElement('span'); label.className = 'user-name'; label.dataset.personName = key; label.textContent = nameFor(key); return label;
}
export function createUserRow(key, { onClick, href, size = 28, className = '', labelled = true }: {onClick?:(event:MouseEvent)=>void;href?:string;size?:number;className?:string;labelled?:boolean} = {}) {
  const row = href ? document.createElement('a') : document.createElement(onClick ? 'button' : 'span');
  if(href)(row as HTMLAnchorElement).href=href;
  // Inside a form it only opens the profile, and Enter in one of the fields doesn't press it.
  if(!href&&onClick)(row as HTMLButtonElement).type='button';
  row.className = `user-row ${className}`.trim(); row.dataset.person = key;
  row.append(createAvatar(key, {size}), createUserName(key)); paintRelationship(row);
  if (onClick) {
    row.onclick=event=>{
      if(href && (event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey))return;
      if(href)event.preventDefault();
      onClick(event);
    };
    // A row that opens something else is named by what it shows.
    if (labelled) row.setAttribute('aria-label', `View profile: ${nameFor(key)}`);
    else row.dataset.ownLabel = '';
  }
  warmProfiles([key]); return row;
}
function refreshPerson(pubkey:string) {
  if(!/^[0-9a-f]{64}$/.test(pubkey)){refreshPeople();return;}
  const person = personFor(pubkey);
  for (const image of document.querySelectorAll<HTMLImageElement>(`[data-person-avatar="${pubkey}"]`)) paintAvatar(image, person);
  for (const label of document.querySelectorAll<HTMLElement>(`[data-person-name="${pubkey}"]`)) label.textContent = person.name;
  for (const row of document.querySelectorAll<HTMLButtonElement>(`button[data-person="${pubkey}"]:not([data-own-label]),a[data-person="${pubkey}"]:not([data-own-label])`)) row.setAttribute('aria-label', `View profile: ${person.name}`);
  for (const row of document.querySelectorAll<HTMLElement>(`.user-row[data-person="${pubkey}"]`)) paintRelationship(row);
}
export function refreshPeople() {
  for (const image of document.querySelectorAll<HTMLImageElement>('[data-person-avatar]')) paintAvatar(image, personFor(image.dataset.personAvatar));
  for (const label of document.querySelectorAll<HTMLElement>('[data-person-name]')) label.textContent = nameFor(label.dataset.personName);
  for (const row of document.querySelectorAll<HTMLButtonElement>('button[data-person]:not([data-own-label]),a[data-person]:not([data-own-label])')) row.setAttribute('aria-label', `View profile: ${nameFor(row.dataset.person)}`);
  for (const row of document.querySelectorAll<HTMLElement>('.user-row[data-person]')) paintRelationship(row);
}
function paintRelationship(row:HTMLElement) {
  const relation = relationshipFor(row.dataset.person);
  const nextKey = relation?.badge && relation.distance !== null ? `${relation.badge}\0${relation.distance}\0${relation.description}` : '';
  if ((row.dataset.personRelationshipKey || '') === nextKey) return;
  row.dataset.personRelationshipKey = nextKey;
  for (const previous of row.querySelectorAll('[data-person-relationship]')) previous.remove();
  if (!relation) return;
  const badge = makeRelationshipBadge(relation);
  if (badge) { badge.dataset.personRelationship = ''; row.prepend(badge); }
}
export function resetPeople() { generation++;cancelScheduledRefresh();bootstrapController?.abort();bootstrapController=undefined; pending.clear(); attempted.clear();activeKeys.clear();reasks.clear(); queued = false; for (const watch of watches) watch.close(); watches.clear(); }
export function warmProfiles(keys) {
  if (isPreview()) return;
  seedProfiles();
  for (const key of keys) if (/^[0-9a-f]{64}$/.test(key) && !activeKeys.has(key) && Date.now() - (attempted.get(key) || 0) > (personFor(key).metadataFound?300000:30000) && pending.size < 512) pending.add(key);
  schedule();
}
function schedule() {
  if (queued || !pending.size || watches.size >= 8) return;
  queued = true; const run = generation;
  queueMicrotask(() => { if (run !== generation) return; queued = false; drain(run); });
}
function drain(run:number) {
  while (pending.size && watches.size < 8 && generation === run) {
    const batch = [...pending].slice(0, 64);
    for (const key of batch) { pending.delete(key); activeKeys.add(key);attempted.set(key, Date.now()); }
    while (attempted.size > 512) attempted.delete(attempted.keys().next().value);
    let watch:ReturnType<typeof watchProfileMetadata>,closed=false;
    watch = watchMetadata(batch, { relays:getRelays(), onChange(profile) {
      if (generation === run) scheduleRefreshPeople(run, profile?.pubkey);
    }, onClose() { closed=true;watches.delete(watch);if(generation===run){for(const key of batch)activeKeys.delete(key);reask(batch);schedule();} } });
    if(!closed)watches.add(watch);
  }
}
function reask(keys:string[]) {
  const shown=new Set<string>();
  for (const node of document.querySelectorAll<HTMLElement>('[data-person-avatar]')) shown.add(node.dataset.personAvatar);
  for (const node of document.querySelectorAll<HTMLElement>('[data-person-name]')) shown.add(node.dataset.personName);
  for (const key of keys) {
    const round=reasks.get(key)??0;
    if (round>=MAX_REASKS || !shown.has(key) || personFor(key).metadataFound || pending.size>=512) continue;
    reasks.set(key,round+1); pending.add(key);
  }
  while (reasks.size > 512) reasks.delete(reasks.keys().next().value);
}
window.addEventListener('pagehide', resetPeople);
