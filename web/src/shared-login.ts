import {
  createSharedLoginAppHelper,
  createSharedLoginClient,
  getSharedLoginBackupUrl,
  isSharedLoginUnavailableError,
  readSharedLoginSelection,
  SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS,
  writeSharedLoginSelection,
  type SharedLoginAccount,
  type SharedLoginAppHelper,
  type SharedLoginClient,
  type SharedLoginClientOptions,
  type SharedLoginRemoteSignerSession,
  type SharedLoginSelection,
  type SharedLoginSession,
  type SharedLoginStartupResolution,
  type SharedLoginStorage,
} from '@iris/identity/sharedLogin';

export {
  getSharedLoginBackupUrl,
  isSharedLoginUnavailableError,
  readSharedLoginSelection,
  SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS,
  writeSharedLoginSelection,
  type SharedLoginAccount,
  type SharedLoginAppHelper,
  type SharedLoginRemoteSignerSession,
  type SharedLoginSelection,
  type SharedLoginSession,
  type SharedLoginStartupResolution,
  type SharedLoginStorage,
};

let clientFactory: (options: SharedLoginClientOptions) => SharedLoginClient = createSharedLoginClient;

export const sharedLogin: SharedLoginAppHelper = createSharedLoginAppHelper({
  origin: (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env?.VITE_IRIS_LOGIN_ORIGIN,
  createClient: (options) => clientFactory(options),
});

export function getSharedLoginOrigin(): string {
  return sharedLogin.getOrigin();
}

export function isSharedLoginEnabled(storage?: SharedLoginStorage | null): boolean {
  return sharedLogin.isEnabled(storage);
}

export function initSharedLoginFlag(): boolean {
  return sharedLogin.initFlag();
}

export function getSharedLoginClient(): SharedLoginClient {
  return sharedLogin.getClient();
}

export function destroySharedLoginClient(): void {
  sharedLogin.resetForTests();
}

export function setSharedLoginClientFactoryForTests(
  factory: ((options: SharedLoginClientOptions) => SharedLoginClient) | null,
): void {
  clientFactory = factory ?? createSharedLoginClient;
  sharedLogin.resetForTests();
}
