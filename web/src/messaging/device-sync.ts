/**
 * Keeps a person's own devices level. An order, a payment step or a chat that one of them
 * missed comes over from another, on the same private channel as their messages. What came
 * before a device joined needs a yes on the device that has it. The apps do the same, see
 * `crates/market-core/src/messaging/device_sync.rs`.
 */
import {sha256} from '@noble/hashes/sha2.js';
import {bytesToHex, utf8ToBytes} from '@noble/hashes/utils.js';
import {Reconciliation} from 'nostr-pubsub-reconcile';
import {DeviceAccess, DeviceSync, DEVICE_SYNC_KIND, parseDeviceSyncPacket, type DeviceAccessData, type DeviceSyncPacket} from 'nostr-double-ratchet/device-sync';
import type {Vault} from './vault.ts';

export {DEVICE_SYNC_KIND};
const KEY = 'market/device-access/v1';
/** A packet older than this belongs to a comparison that is over. */
const FRESH = 600;
const GREET_EVERY = 30 * 60;

/** What the person sees and decides about their other devices. */
export interface DeviceHistory {
  /** Other devices of this person that lack what this one has from before they joined. */
  asking:string[];
  /** The same, after a "not now". */
  declined:string[];
  /** Earlier orders and messages are on another device, which has not sent them yet. */
  waiting:boolean;
  receiving:boolean;
}

/** One kind of record. `key` names it the same way on every device. */
export interface Copies {
  list():Array<{key:string; at:number; value():unknown}>;
  /** Checks a record from another device. */
  read(value:unknown):{key:string; at:number} | undefined;
  /** Stores records and returns how many were news. From before `joined` they are history. */
  take(values:unknown[], joined:number):Promise<number>;
  /** The oldest record worth taking, when this device deletes old ones. */
  since?():number;
}

export const copyId = (key:string) => bytesToHex(sha256(utf8ToBytes(key)));
const time = () => Math.floor(Date.now() / 1000);

export function createDeviceHistory({vault, sources, deliver, changed, check, now = time}:{
  vault:Vault; sources:Record<string, Copies>;
  /** Delivers to this one device and to no other. False when it cannot be reached yet. */
  deliver(device:string, content:string):Promise<boolean>;
  changed():void; check():void; now?():number;
}) {
  const scopes = Object.keys(sources);
  let access = new DeviceAccess(), listedAt = 0;
  const greetings = new Map<string, {at:number; wait:number}>(), reached = new Map<string, boolean>();
  const sync = new DeviceSync({
    authorized:device => access.grants(device) !== undefined,
    grants:device => access.grants(device) ?? Number.MAX_SAFE_INTEGER,
    accepts:(device, scope) => Math.max(access.accepts(device) ?? Number.MAX_SAFE_INTEGER, sources[scope].since?.() ?? 0),
    list:(_device, scope, {since, until}) => sources[scope].list()
      .filter(record => record.at >= since && record.at <= until).map(({key, at}) => ({id:copyId(key), at})),
    load(_device, scope, ids) {
      const wanted = new Set(ids);
      return sources[scope].list().filter(record => wanted.has(copyId(record.key)))
        .map(record => record.value()).filter(value => value !== undefined);
    },
    identify(scope, record) {
      const found = sources[scope].read(record);
      return found && {id:copyId(found.key), at:found.at};
    },
    async save(device, scope, records) {
      check();
      const news = await sources[scope].take(records, access.since(device) ?? Number.MAX_SAFE_INTEGER);
      check(); if (news) changed();
      return news;
    },
    async send(device, packet) { reached.set(device, await deliver(device, JSON.stringify(packet))); },
  }, scopes, Reconciliation, {}, now);
  const save = async () => { check(); await vault.put(KEY, {access:access.data, listedAt}); check(); changed(); };
  const hasBefore = (since:number) => scopes.some(scope => sources[scope].list().some(record => record.at < since));
  const greeted = (device:string) => greetings.set(device, {at:now() + GREET_EVERY, wait:0});
  let ticking:Promise<void> | undefined;

  return {
    async load() {
      const saved = await vault.get<{access:DeviceAccessData; listedAt:number}>(KEY); check();
      if (saved) { access = new DeviceAccess(saved.access); listedAt = saved.listedAt; }
    },
    /** Follows the signed device list. `others` leaves out this device. `empty` says that what is
     * here already came from elsewhere, so those devices were here first. */
    async follow(others:string[], signedAt:number, empty = !hasBefore(Number.MAX_SAFE_INTEGER)) {
      if (signedAt < listedAt) return;
      const news = access.follow(others, empty, now()) || signedAt !== listedAt;
      listedAt = signedAt;
      for (const device of greetings.keys()) if (!others.includes(device)) { greetings.delete(device); sync.forget(device); }
      for (const device of others) if (!greetings.has(device)) greetings.set(device, {at:0, wait:0});
      if (news) await save();
    },
    /** Says what is due to the other devices. Harmless to call often. */
    tick():Promise<void> {
      return ticking ??= (async () => {
        for (const [device, greeting] of greetings) {
          if (greeting.at > now()) continue;
          reached.delete(device);
          await sync.hello(device); check();
          // The person answered meanwhile: a new greeting is due, whatever became of this one.
          if (greetings.get(device) !== greeting) continue;
          if (reached.get(device)) { greeted(device); continue; }
          // Not reachable yet. A device that is gone for good should cost next to nothing.
          const wait = Math.min(Math.max(greeting.wait * 2, 5), GREET_EVERY);
          greetings.set(device, {at:now() + wait, wait});
        }
        if (sync.running) await sync.poll();
      })().finally(() => { ticking = undefined; });
    },
    /** Takes in a packet from one of this person's own, verified devices. */
    async receive(device:string, content:string, writtenAt:number) {
      if (access.grants(device) === undefined || Math.abs(writtenAt / 1000 - now()) > FRESH) return;
      const packet:DeviceSyncPacket | undefined = parseDeviceSyncPacket(content);
      if (!packet) return;
      if (packet.type === 'hello') {
        if (!packet.scopes.some(scope => scopes.includes(scope))) return;
        // Overtaken by a newer one, which may have said more.
        if (!access.heard(device, packet.since, writtenAt)) return;
        // The answer that goes out now says all there is to say. Without one, a greeting
        // that is due, such as after a yes, still has to go out.
        if (packet.ask) greeted(device);
        await save();
      }
      await sync.receive(device, packet);
    },
    /** The person's answer to whether `device` gets what came before it joined. */
    async answer(device:string, share:boolean) {
      if (!access.answer(device, share)) throw new Error('That device is not signed in to your profile.');
      greetings.set(device, {at:0, wait:0});
      await save();
    },
    /** What the person sees about their other devices, or nothing while there are none. */
    view():DeviceHistory | undefined {
      if (!greetings.size) return;
      return {
        asking:access.asking().filter(({since}) => hasBefore(since)).map(({device}) => device),
        declined:access.declined().filter(device => hasBefore(access.since(device)!)),
        waiting:access.waiting(),
        receiving:[...greetings.keys()].some(device => scopes.some(scope => {
          const {running, received} = sync.outcome(device, scope);
          return running && received > 0;
        })),
      };
    },
  };
}
export type DeviceHistorySync = ReturnType<typeof createDeviceHistory>;
