import type {Rumor} from 'nostr-double-ratchet';
import {getExpirationTimestampSeconds} from 'nostr-double-ratchet';

const PREFIX = 'market/sent-lately/', KEEP = 24 * 60 * 60, MOST = 64;
type Sent = {peer:string; rumor:Rumor; devices:string[]; at:number};
type Device = {identityPubkey:string; createdAt:number};
interface Options {
  vault:{get<T>(key:string):Promise<T|undefined>; put(key:string, value:unknown):Promise<unknown>; del(key:string):Promise<unknown>; list(prefix:string):Promise<string[]>};
  now():number;
  /** The devices on this person's newest list that is known here. */
  devicesOf(peer:string):readonly Device[];
  send(peer:string, rumor:Rumor):Promise<unknown>;
  /** Whether a message may still go out. */
  current(id:string):boolean;
}

/**
 * A message can go out before the newest list of somebody's devices has arrived, so a device that is missing from the older
 * list would never see it. Messages are kept for a day, and go out again when a list shows a device that joined before they
 * were written. Whoever has them already ignores the second copy. A device that joined later is no reason to
 * send anything again: what came before it takes a yes on the other device.
 */
export function createLateDevices({vault, now, devicesOf, send, current}:Options) {
  const sent = new Map<string, Sent>(), queued = new Map<string, Set<string>>();
  let work:Promise<unknown> = Promise.resolve();
  const ends = ({rumor, at}:Sent) => Math.min(at + KEEP, getExpirationTimestampSeconds(rumor) ?? Infinity);
  const reached = ({rumor, devices}:Sent) => new Set([...devices, ...(queued.get(rumor.id) ?? [])]);
  async function forget() {
    const kept = [...sent.values()].filter(entry => ends(entry) > now()).sort((a, b) => b.at - a.at).slice(0, MOST).map(entry => entry.rumor.id);
    for (const id of [...sent.keys()]) if (!kept.includes(id)) { sent.delete(id); queued.delete(id); await vault.del(PREFIX + id); }
  }
  async function save(entry:Sent) {
    entry.devices = [...reached(entry)];
    sent.set(entry.rumor.id, entry);
    await vault.put(PREFIX + entry.rumor.id, entry);
  }
  /** Send this again if a device on the newest list should have had it. */
  async function reach(entry:Sent) {
    if (!current(entry.rumor.id)) return;
    const has = reached(entry);
    if (!devicesOf(entry.peer).some(device => !has.has(device.identityPubkey) && device.createdAt <= entry.rumor.created_at)) return;
    await send(entry.peer, entry.rumor);
    await save(entry);
  }
  const next = <T>(run:() => Promise<T>) => { const result = work.then(run); work = result.catch(() => {}); return result; };
  return {
    load: () => next(async () => {
      for (const key of await vault.list(PREFIX)) { const entry = await vault.get<Sent>(key); if (entry?.rumor?.id) sent.set(entry.rumor.id, entry); }
      await forget();
    }),
    /** The chat library is about to send this message to that device. */
    queued(id:string, device:string) {
      let devices = queued.get(id);
      if (!devices) { queued.set(id, devices = new Set()); if (queued.size > 4 * MOST) queued.delete(queued.keys().next().value!); }
      devices.add(device);
    },
    /** The newest list can arrive while the message is still going out, so look at once. If that fails, the next list tries again. */
    sent: (peer:string, rumor:Rumor) => next(async () => { const entry:Sent = {peer, rumor, devices:[], at:now()}; await save(entry); await forget(); if (sent.has(rumor.id)) await reach(entry).catch(() => {}); }),
    /** Somebody's list of devices may have changed. */
    check: (peer?:string) => next(async () => {
      if (sent.size) await forget();
      for (const entry of [...sent.values()].sort((a, b) => a.rumor.created_at - b.rumor.created_at)) {
        if (!peer || entry.peer === peer) await reach(entry);
      }
    }),
    flush: () => work,
  };
}
