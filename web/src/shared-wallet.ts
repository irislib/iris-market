import {
  createSharedWalletAppHelper,
  normalizeSharedWalletId,
  SHARED_WALLET_PROTOCOL,
  type SharedWalletAppHelper,
  type SharedWalletClient,
  type SharedWalletSnapshot,
  type SharedWalletTokenPreview,
  type SharedWalletTokenResult,
} from '@iris/wallet';

export {
  normalizeSharedWalletId,
  SHARED_WALLET_PROTOCOL,
  type SharedWalletAppHelper,
  type SharedWalletClient,
  type SharedWalletSnapshot,
  type SharedWalletTokenPreview,
  type SharedWalletTokenResult,
};

export const sharedWallet: SharedWalletAppHelper = createSharedWalletAppHelper({
  origin: (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env?.VITE_IRIS_WALLET_ORIGIN,
});

let flagInitialized = false;

export function getSharedWalletOrigin(): string {
  return sharedWallet.origin;
}

export function initSharedWalletFlag(): boolean {
  flagInitialized = true;
  return sharedWallet.applyFlag().enabled;
}

export function isSharedWalletEnabled(origin?: string | null): boolean {
  if (origin === undefined && !flagInitialized && typeof window !== 'undefined') {
    return initSharedWalletFlag();
  }
  return sharedWallet.isEnabled(origin);
}

export function getSharedWalletClient(): SharedWalletClient {
  return sharedWallet.getClient();
}

export function resolveMarketTheme(): 'dark' | 'light' {
  const appearance = typeof document !== 'undefined' ? document.documentElement?.dataset?.appearance : undefined;
  if (appearance === 'dark') return 'dark';
  if (appearance === 'light') return 'light';
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function getSharedWalletEmbedUrl(theme: 'dark' | 'light' = resolveMarketTheme()): string {
  return sharedWallet.getEmbedUrl({ theme });
}

export function getSharedWalletManageUrl(): string {
  return sharedWallet.getManageUrl();
}

export function handleSharedWalletEmbedMessage(
  event: MessageEvent,
  helper: SharedWalletAppHelper = sharedWallet,
): string | null {
  if (event.origin !== helper.origin) return null;
  const data = event.data as { protocol?: string; type?: string; walletId?: unknown } | null;
  if (!data || data.protocol !== SHARED_WALLET_PROTOCOL || data.type !== 'wallet-selected') {
    return null;
  }
  const walletId = normalizeSharedWalletId(data.walletId);
  if (!walletId) return null;
  return helper.setSelectedWalletId(walletId);
}

export function destroySharedWalletClient(): void {
  flagInitialized = false;
  sharedWallet.destroy();
}
