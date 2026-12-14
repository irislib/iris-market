import { generateSecretKey, type Event } from 'nostr-tools';
import type { Store } from '@hashtree/core';
import type { RuntimeSource } from 'nostr-pubsub';
import type { WorkerP2PProvider } from '@hashtree/worker';
import { usesDefaultPublicRelays } from './public-relays.ts';

const ROOT_EVENT_KINDS = [30064, 30078];

export interface PublicFipsProviderLike extends WorkerP2PProvider {
  readonly nostrSource: RuntimeSource;
  observePeerHint?(peerId: string | undefined): void;
  stop(): Promise<void>;
}

export interface PublicFipsHandle {
  readonly provider: PublicFipsProviderLike;
  readonly nostrSource: RuntimeSource;
  stop(): Promise<void>;
}

export interface PublicFipsProviderConfig {
  relays: readonly string[];
  deviceSecretKey: Uint8Array;
  localStore: Store;
  allowedKinds: number[];
  websocketSeedUrls?: readonly string[];
  maxConnections: number;
  skipLocalCacheWrite: boolean;
  onNostrError: () => void;
}

export interface PublicFipsOptions {
  relays: readonly string[];
  allowedKinds: readonly number[];
  localStore: Store;
  observeRootEvent?: (event: Event) => boolean;
  supportsFips?: () => boolean;
  createProvider?: (options: PublicFipsProviderConfig) => Promise<PublicFipsProviderLike>;
}

/**
 * Optional browser FIPS P2P peer & blob provider for PUBLIC market data only.
 * Uses a fresh ephemeral key (never an account or private messaging identity)
 * and restricts default bootstrap seeds to the shipped public relay policy.
 */
export async function startPublicFips({
  relays,
  allowedKinds,
  localStore,
  observeRootEvent,
  supportsFips,
  createProvider,
}: PublicFipsOptions): Promise<PublicFipsHandle | null> {
  if (!relays.length) return null;
  let create = createProvider;
  let supported = supportsFips;
  if (!create || !supported) {
    const fips = await import('@hashtree/fips-transport/browser');
    create ??= options => fips.createBrowserHashtreeNostrProvider(options);
    supported ??= () => fips.supportsBrowserHashtreeFips();
  }
  if (!supported()) return null;

  const provider = await create({
    relays: [...relays],
    deviceSecretKey: generateSecretKey(),
    localStore,
    allowedKinds: [...allowedKinds],
    websocketSeedUrls: usesDefaultPublicRelays(relays) ? undefined : [],
    maxConnections: 8,
    skipLocalCacheWrite: true,
    onNostrError: () => {},
  });

  const observeRecord = (record: { event: Event; source?: { kind?: string; id?: string } }) => {
    if (!observeRootEvent) return;
    if (observeRootEvent(record.event) && record.source?.kind === 'fips-endpoint' && record.source.id) {
      provider.observePeerHint?.(record.source.id);
    }
  };

  let rootSub: { close(): void } | undefined;
  if (observeRootEvent && provider.nostrSource.subscribe) {
    try {
      rootSub = await provider.nostrSource.subscribe([{ kinds: ROOT_EVENT_KINDS }], observeRecord);
    } catch {
      // Passive root observation is best-effort; peer queries still function.
    }
  }

  const base = provider.nostrSource;
  const nostrSource: RuntimeSource = {
    id: base.id || 'fips',
    publishAcceptance: base.publishAcceptance,
    ...(base.query
      ? {
          async query(filters, options) {
            const report = await base.query!(filters, options);
            for (const record of report.events) observeRecord(record);
            return report;
          },
        }
      : {}),
    ...(base.subscribe
      ? {
          subscribe(filters, handler) {
            return base.subscribe!(filters, record => {
              observeRecord(record);
              handler(record);
            });
          },
        }
      : {}),
    ...(base.publish ? { publish: (event, origin) => base.publish!(event, origin) } : {}),
  };

  let stopped = false;
  return {
    provider,
    nostrSource,
    async stop() {
      if (stopped) return;
      stopped = true;
      rootSub?.close();
      await provider.stop();
    },
  };
}
