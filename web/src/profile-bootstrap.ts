import type {Event as NostrEvent} from 'nostr-tools/pure';
import snapshot from './data/profile-bootstrap.json' with {type:'json'};
import provenance from './data/profile-bootstrap.provenance.json' with {type:'json'};
import {cacheProfileMetadata,verifyProfileRecord} from './profiles.ts';
import {DEFAULT_RELAYS} from './public-relays.ts';
import {verifyCleanEventsBatch,warmupEventVerifier} from './verified-event.ts';

const encoder=new TextEncoder();
export const PROFILE_BOOTSTRAP_LIMITS=Object.freeze({records:256,bytes:1024*1024,eventBytes:65536});
function checkEnvelope(input:unknown):NostrEvent[] {
  const value=input as {version?:number;events?:NostrEvent[]};
  if(value?.version!==1||!Array.isArray(value.events)||value.events.length>PROFILE_BOOTSTRAP_LIMITS.records||encoder.encode(JSON.stringify(input)).length>PROFILE_BOOTSTRAP_LIMITS.bytes)throw Error('Invalid profile snapshot');
  return value.events;
}
function checkRecord(raw:NostrEvent,authors:Set<string>,now:number):NostrEvent {
  const event=verifyProfileRecord(raw,{now});
  if(event.kind!==0||authors.has(event.pubkey)||encoder.encode(JSON.stringify(event)).length>PROFILE_BOOTSTRAP_LIMITS.eventBytes)throw Error('Invalid profile snapshot record');
  authors.add(event.pubkey);return event;
}
/** Original signed public heads, including signed empty/unsupported revisions. */
export function validateProfileBootstrap(input:unknown,{now=Math.floor(Date.now()/1000)}={}) {
  const events=checkEnvelope(input),authors=new Set<string>();
  const verified=verifyCleanEventsBatch(events,PROFILE_BOOTSTRAP_LIMITS.eventBytes,10000);
  return events.map((raw,i)=>checkRecord(verified[i]??raw,authors,now));
}
/** Async chunked verification so startup Schnorr verification does not block main-thread paint. */
export async function validateProfileBootstrapAsync(input:unknown,{now=Math.floor(Date.now()/1000),signal,batchSize=32}:{now?:number;signal?:AbortSignal;batchSize?:number}={}) {
  const rawEvents=checkEnvelope(input),authors=new Set<string>(),verified:NostrEvent[]=[];
  await warmupEventVerifier().catch(()=>false);
  for(let start=0;start<rawEvents.length;start+=batchSize){
    signal?.throwIfAborted();
    const slice=rawEvents.slice(start,start+batchSize);
    const batch=verifyCleanEventsBatch(slice,PROFILE_BOOTSTRAP_LIMITS.eventBytes,10000);
    for(let i=0;i<slice.length;i++){
      verified.push(checkRecord(batch[i]??slice[i],authors,now));
    }
    if(start+batchSize<rawEvents.length)await new Promise(resolve=>setTimeout(resolve,0));
  }
  return verified;
}

/** Lazy, local startup hints. Current signed records always win by NIP-01 order. */
export async function seedProfileMetadata({relays=DEFAULT_RELAYS,signal,onProgress=()=>{}}:{relays?:readonly string[];signal?:AbortSignal;onProgress?:()=>void}={}) {
  signal?.throwIfAborted();
  const bytes=encoder.encode(JSON.stringify(snapshot)+'\n');
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  const hex=Array.from(digest,value=>value.toString(16).padStart(2,'0')).join('');
  if(bytes.length!==provenance.bytes||hex!==provenance.sha256)throw Error('Profile snapshot integrity check failed');
  const events=await validateProfileBootstrapAsync(snapshot,{signal});
  for(let i=0;i<events.length;i++){
    signal?.throwIfAborted();cacheProfileMetadata(events[i],{relays});
    if(i%32===31){onProgress();await new Promise(resolve=>setTimeout(resolve,0));}
  }
  onProgress();return events.length;
}
