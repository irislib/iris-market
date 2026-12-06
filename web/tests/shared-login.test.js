import test from 'node:test';
import assert from 'node:assert/strict';
import { window, settle } from './support/dom.mjs';
import { flushSync } from 'svelte';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import {
  applySharedLoginFlag,
  isSharedLoginEnabled as isSharedLoginEnabledCore,
  SharedLoginUnavailableError,
} from '@iris/identity/sharedLogin';

globalThis.Event = window.Event;
const nativeClick = HTMLElement.prototype.click;
HTMLElement.prototype.click = function () { nativeClick.call(this); flushSync(); };

const storage = new Map();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  },
});

document.body.innerHTML = '<button id="account-button">Sign in</button><button id="inbox-tab">Messages</button><button id="header-menu-button"><span>…</span></button><button id="profile-menu" hidden></button><section id="preferences-dialog"></section><main id="workspace-page"></main>';

const { setupAccount } = await import('../src/account-ui.ts');
const { setupPeople } = await import('../src/people.ts');
const {
  isSharedLoginEnabled,
  readSharedLoginSelection,
  setSharedLoginClientFactoryForTests,
  sharedLogin,
} = await import('../src/shared-login.ts');
const { RemoteSigner } = await import('../src/messaging/remote-signer.ts');

setupPeople({ getRelays: () => [], isPreview: () => true });

const base = {
  status: 'signed-out',
  devices: [],
  conversations: [],
  orders: [],
  receiptPreferences: { delivered: true, seen: true },
  retention: { mode: 'follow' },
  chatTimers: {},
};

function createFakeSharedClient(initialAccounts = []) {
  const records = initialAccounts.map(({ sk, name, method }) => {
    const pubkey = getPublicKey(sk);
    return {
      sk,
      account: {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: method ?? 'nsec',
        ...(name ? { name } : {}),
        createdAt: Date.now(),
      },
    };
  });

  let status = records.length > 0 ? 'active' : 'signed_out';
  let activePubkey = records.at(-1)?.account.pubkey ?? null;
  let updatedAt = records.length > 0 ? 1_000 : 0;
  const calls = [];

  const buildSession = () => {
    const list = records.map((r) => r.account);
    const activeAccount = status === 'active' && activePubkey
      ? list.find((a) => a.pubkey === activePubkey) ?? null
      : null;
    return {
      status: activeAccount ? 'active' : 'signed_out',
      activeAccount,
      accounts: list,
      updatedAt,
    };
  };

  return {
    origin: 'https://login.iris.to',
    calls,
    setSessionState(nextStatus, nextActivePubkey, nextUpdatedAt) {
      status = nextStatus;
      activePubkey = nextActivePubkey;
      updatedAt = nextUpdatedAt;
    },
    addAccount({ sk, name, method }, nextUpdatedAt = Date.now()) {
      const pubkey = getPublicKey(sk);
      const account = {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: method ?? 'nsec',
        ...(name ? { name } : {}),
        createdAt: nextUpdatedAt,
      };
      records.push({ sk, account });
      status = 'active';
      activePubkey = pubkey;
      updatedAt = Math.max(updatedAt + 1, nextUpdatedAt);
      return account;
    },
    async getSession() {
      calls.push(['getSession']);
      return buildSession();
    },
    async listAccounts() {
      calls.push(['listAccounts']);
      return records.map((r) => r.account);
    },
    async createAccount(opts = {}) {
      calls.push(['createAccount', opts]);
      const sk = generateSecretKey();
      const pubkey = getPublicKey(sk);
      const account = {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: 'nsec',
        ...(opts.name ? { name: opts.name } : {}),
        createdAt: Date.now(),
      };
      records.push({ sk, account });
      status = 'active';
      activePubkey = pubkey;
      updatedAt = Math.max(updatedAt + 1, Date.now());
      return account;
    },
    async importNsec(rawSecret, opts = {}) {
      calls.push(['importNsec', opts]);
      const decoded = nip19.decode(rawSecret.trim());
      if (decoded.type !== 'nsec') throw new Error('Invalid nsec');
      const sk = decoded.data;
      const pubkey = getPublicKey(sk);
      const account = {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: 'nsec',
        ...(opts.name ? { name: opts.name } : {}),
        createdAt: Date.now(),
      };
      records.push({ sk, account });
      status = 'active';
      activePubkey = pubkey;
      updatedAt = Math.max(updatedAt + 1, Date.now());
      return account;
    },
    async importRemoteSignerSession(session, opts = {}) {
      calls.push(['importRemoteSignerSession', session.pubkey, opts]);
      const pubkey = session.pubkey.toLowerCase();
      const account = {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: 'nip46',
        ...(opts.name ? { name: opts.name } : {}),
        createdAt: Date.now(),
      };
      records.push({ account });
      status = 'active';
      activePubkey = pubkey;
      updatedAt = Math.max(updatedAt + 1, Date.now());
      return account;
    },
    async registerExtensionAccount(input, opts = {}) {
      const pubkey = (typeof input === 'string' ? input : input.pubkey).toLowerCase();
      calls.push(['registerExtensionAccount', pubkey, opts]);
      const account = {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: 'extension',
        ...(opts.name ? { name: opts.name } : {}),
        createdAt: Date.now(),
      };
      records.push({ account });
      status = 'active';
      activePubkey = pubkey;
      updatedAt = Math.max(updatedAt + 1, Date.now());
      return account;
    },
    async signOut() {
      calls.push(['signOut']);
      status = 'signed_out';
      activePubkey = null;
      updatedAt = Math.max(updatedAt + 1, Date.now());
      return buildSession();
    },
    async getPublicKey(expected) {
      const found = records.find((r) => r.account.pubkey === expected.toLowerCase());
      if (!found) throw new Error('Account not found');
      return found.account.pubkey;
    },
    createNip07Signer(expected) {
      const found = records.find((r) => r.account.pubkey === expected.toLowerCase());
      return {
        expectedPubkey: expected.toLowerCase(),
        getPublicKey: async () => expected.toLowerCase(),
        signEvent: async (draft) => finalizeEvent(draft, found.sk),
        nip44: {
          encrypt: async () => '',
          decrypt: async () => '',
        },
      };
    },
    destroy() {},
  };
}

function fakeMessaging(initial) {
  const calls = [];
  let onChange;
  let current = { ...initial };
  const messaging = {
    restore: async () => current,
    state: () => current,
    destroy() {},
    refreshHistory: async () => {},
    markSeen: async () => {},
    createAccount: async () => {
      const pubkey = getPublicKey(generateSecretKey());
      calls.push(['createAccount']);
      current = { ...base, status: 'ready', mode: 'local', ownerPubkey: pubkey, canSign: true, canSend: true };
      onChange?.(current);
      return current;
    },
    loginWithShared: async (opts) => {
      calls.push(['loginWithShared', opts.pubkey, opts.persistSelection]);
      current = { ...base, status: 'ready', mode: 'shared', ownerPubkey: opts.pubkey, displayName: opts.name, canSign: true, canSend: true };
      onChange?.(current);
      return current;
    },
    loginWithKey: async (opts) => {
      const decoded = nip19.decode(opts.key);
      const pubkey = getPublicKey(decoded.data);
      calls.push(['loginWithKey', pubkey]);
      current = { ...base, status: 'ready', mode: 'local', ownerPubkey: pubkey, canSign: true, canSend: true };
      onChange?.(current);
      return current;
    },
    loginWithExtension: async () => {
      const pubkey = await window.nostr.getPublicKey();
      calls.push(['loginWithExtension', pubkey]);
      current = { ...base, status: 'ready', mode: 'extension', ownerPubkey: pubkey, canSign: true, canSend: true };
      onChange?.(current);
      return current;
    },
    updateProfile: async (patch) => {
      calls.push(['updateProfile', patch]);
    },
    lock: async () => {
      calls.push(['lock']);
      current = { ...base, status: 'locked', needsLogin: true };
      onChange?.(current);
    },
    privateMatchView: () => null,
    setReceiptPreferences: async () => {},
  };
  return {
    calls,
    messaging,
    factory: (options) => { onChange = options.onChange; return messaging; },
  };
}

const page = () => document.getElementById('workspace-page');
const accountSurface = () => page().querySelector('.account-dialog:not(.inbox-dialog)');

function setup(initial) {
  for (const node of [...page().children]) node.remove();
  document.getElementById('preferences-dialog').replaceChildren();
  const fake = fakeMessaging(initial);
  const api = setupAccount({
    getRelays: () => [],
    isPreview: () => false,
    accountPage: page(),
    messagePage: page(),
    createMessaging: fake.factory,
  });
  return { api, ...fake };
}

test('iris-market shared login enables by default on https://market.iris.to and stays off elsewhere unless ?irisLogin=1', () => {
  const map = new Map();
  const mem = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
  assert.equal(isSharedLoginEnabledCore(mem, { origin: 'https://market.iris.to' }), true);
  assert.equal(isSharedLoginEnabledCore(mem, { origin: 'http://localhost:5173' }), false);
  assert.equal(isSharedLoginEnabledCore(mem, { origin: 'https://example.com' }), false);
  assert.equal(
    applySharedLoginFlag({ href: 'https://market.iris.to/?irisLogin=0', storage: mem, stripParam: false }).enabled,
    false,
  );
  assert.equal(isSharedLoginEnabledCore(mem, { origin: 'https://market.iris.to' }), false);
});

test('startup hydration activates shared account, preserves per-app choice, locks on global sign-out, preserves local logins, and re-activates on re-login', async (t) => {
  storage.clear();
  const aliceSk = generateSecretKey();
  const alicePk = getPublicKey(aliceSk);
  const bobSk = generateSecretKey();
  const carolSk = generateSecretKey();
  const carolPk = getPublicKey(carolSk);
  const fakeClient = createFakeSharedClient([{ sk: aliceSk, name: 'Alice' }]);
  setSharedLoginClientFactoryForTests(() => fakeClient);
  t.after(() => {
    setSharedLoginClientFactoryForTests(null);
    storage.clear();
  });

  assert.equal(isSharedLoginEnabled(), true);

  // 1. Fresh signed-out browser automatically activates Alice via resolveStartupSession.
  const first = setup({ ...base });
  await first.api.restored;
  await settle();
  assert.equal(first.api.state().status, 'ready');
  assert.equal(first.api.state().mode, 'shared');
  assert.equal(first.api.state().ownerPubkey, alicePk);
  assert.deepEqual(first.calls[0], ['loginWithShared', alicePk, false]);

  // 2. Another app adds Bob -> reloading Market with Alice's shared vault keeps Alice.
  fakeClient.addAccount({ sk: bobSk, name: 'Bob' }, Date.now() + 500);
  const second = setup({ ...base, status: 'ready', mode: 'shared', ownerPubkey: alicePk, canSign: true, canSend: true });
  await second.api.restored;
  await settle();
  assert.equal(second.api.state().status, 'ready');
  assert.equal(second.api.state().ownerPubkey, alicePk);
  assert.equal(second.calls.some(([name]) => name === 'lock'), false);

  // 3. Global sign-out from another app locks Market's active shared session cleanly.
  fakeClient.setSessionState('signed_out', null, Date.now() + 2_000);
  const third = setup({ ...base, status: 'ready', mode: 'shared', ownerPubkey: alicePk, canSign: true, canSend: true });
  await third.api.restored;
  await settle();
  assert.equal(third.api.state().status, 'locked');
  assert.equal(third.calls.some(([name]) => name === 'lock'), true);
  assert.deepEqual(readSharedLoginSelection(), { kind: 'signed_out' });

  // 4. Local non-shared login is NEVER wiped by global sign-out.
  const localPk = getPublicKey(generateSecretKey());
  const fourth = setup({ ...base, status: 'ready', mode: 'local', ownerPubkey: localPk, canSign: true, canSend: true });
  await fourth.api.restored;
  await settle();
  assert.equal(fourth.api.state().status, 'ready');
  assert.equal(fourth.api.state().ownerPubkey, localPk);
  assert.equal(fourth.calls.some(([name]) => name === 'lock'), false);

  // 5. Re-login on another app as Carol automatically activates Carol on a signed-out Market tab.
  fakeClient.addAccount({ sk: carolSk, name: 'Carol' }, Date.now() + 5_000);
  const fifth = setup({ ...base });
  await fifth.api.restored;
  await settle();
  assert.equal(fifth.api.state().status, 'ready');
  assert.equal(fifth.api.state().ownerPubkey, carolPk);
});

test('controller delegates create, key login, extension login, and lock sign-out to shared login with local fallback', async (t) => {
  storage.clear();
  const extSk = generateSecretKey();
  const extPk = getPublicKey(extSk);
  const previousNostr = window.nostr;
  window.nostr = {
    getPublicKey: async () => extPk,
    signEvent: async (draft) => finalizeEvent(draft, extSk),
  };

  const fakeClient = createFakeSharedClient([]);
  setSharedLoginClientFactoryForTests(() => fakeClient);
  t.after(() => {
    window.nostr = previousNostr;
    setSharedLoginClientFactoryForTests(null);
    storage.clear();
  });

  // 1. Key login imports nsec into shared login and activates via loginWithShared (not local loginWithKey).
  const importedSk = generateSecretKey();
  const importedPk = getPublicKey(importedSk);
  const importedNsec = nip19.nsecEncode(importedSk);
  const keyRun = setup({ ...base });
  await keyRun.api.restored;
  await settle();
  keyRun.api.showAccount();
  const surface = accountSurface();
  surface.querySelector('#account-existing-toggle').click();
  const keyInput = surface.querySelector('#account-key');
  keyInput.value = importedNsec;
  surface.querySelector('#account-key-form').requestSubmit();
  await settle();
  assert.equal(keyInput.value, '');
  assert.equal(fakeClient.calls.some(([name]) => name === 'importNsec'), true);
  assert.deepEqual(keyRun.calls.at(-1), ['loginWithShared', importedPk, false]);

  // 2. Lock triggers sharedLogin.signOut() and notifies login.iris.to.
  surface.querySelector('#account-lock').click();
  await settle();
  assert.equal(keyRun.calls.some(([name]) => name === 'lock'), true);
  assert.equal(fakeClient.calls.some(([name]) => name === 'signOut'), true);
  assert.deepEqual(readSharedLoginSelection(), { kind: 'signed_out' });

  // 3. Extension login registers extension account in shared login and activates via loginWithShared.
  const extRun = setup({ ...base });
  await extRun.api.restored;
  await settle();
  extRun.api.showAccount();
  const extSurface = accountSurface();
  extSurface.querySelector('#account-existing-toggle').click();
  extSurface.querySelector('#account-extension').click();
  await settle();
  assert.equal(fakeClient.calls.some(([name, pk]) => name === 'registerExtensionAccount' && pk === extPk), true);
  assert.deepEqual(extRun.calls.at(-1), ['loginWithShared', extPk, false]);

  // 4. Create profile delegates to sharedLogin.createAccount.
  const createRun = setup({ ...base });
  await createRun.api.restored;
  await settle();
  createRun.api.showAccount();
  const createSurface = accountSurface();
  const nameInput = createSurface.querySelector('#account-name');
  nameInput.value = 'Market Alice';
  nameInput.dispatchEvent(new Event('input', { bubbles: true }));
  createSurface.querySelector('#account-create').requestSubmit();
  await settle();
  assert.equal(fakeClient.calls.some(([name]) => name === 'createAccount'), true);
  assert.equal(createRun.calls.some(([name]) => name === 'loginWithShared'), true);

  // 5. Bridge unavailable falls back cleanly to local loginWithKey & loginWithExtension.
  setSharedLoginClientFactoryForTests(() => ({
    origin: 'https://login.iris.to',
    async getSession() { throw new SharedLoginUnavailableError(); },
    async createAccount() { throw new SharedLoginUnavailableError(); },
    async importNsec() { throw new SharedLoginUnavailableError(); },
    async registerExtensionAccount() { throw new SharedLoginUnavailableError(); },
    async signOut() { throw new SharedLoginUnavailableError(); },
    destroy() {},
  }));
  storage.clear();

  const fallbackKey = setup({ ...base });
  await fallbackKey.api.restored;
  await settle();
  fallbackKey.api.showAccount();
  const fkSurface = accountSurface();
  fkSurface.querySelector('#account-existing-toggle').click();
  const fkInput = fkSurface.querySelector('#account-key');
  fkInput.value = importedNsec;
  fkSurface.querySelector('#account-key-form').requestSubmit();
  await settle();
  assert.deepEqual(fallbackKey.calls.at(-1), ['loginWithKey', importedPk]);
  assert.deepEqual(sharedLogin.readSelection(), { kind: 'local', pubkey: importedPk });

  const fallbackExt = setup({ ...base });
  await fallbackExt.api.restored;
  await settle();
  fallbackExt.api.showAccount();
  const feSurface = accountSurface();
  feSurface.querySelector('#account-existing-toggle').click();
  feSurface.querySelector('#account-extension').click();
  await settle();
  assert.deepEqual(fallbackExt.calls.at(-1), ['loginWithExtension', extPk]);
  assert.deepEqual(sharedLogin.readSelection(), { kind: 'local', pubkey: extPk });
});

test('RemoteSigner exports secret-free bunker session before close and returns null after close', () => {
  const controller = new AbortController();
  const runtime = {
    subscribe: () => ({ close() {} }),
    publish: async () => ({ remoteAccepted: true }),
    query: async () => ({ events: [], complete: true, sources: [] }),
  };
  const remotePubkey = getPublicKey(generateSecretKey());
  const ownerPubkey = getPublicKey(generateSecretKey());
  const signer = new RemoteSigner({
    runtime,
    relays: ['wss://relay.example.com/'],
    bunkerLink: `bunker://${remotePubkey}?relay=wss://relay.example.com/&secret=topsecret`,
    signal: controller.signal,
  });
  signer.remoteKey = remotePubkey;
  signer.relays = ['wss://relay.example.com/'];

  const exported = signer.exportRemoteSignerSession(ownerPubkey);
  assert.equal(exported.pubkey, ownerPubkey);
  assert.equal(exported.connection, `bunker://${remotePubkey}?relay=wss%3A%2F%2Frelay.example.com%2F`);
  assert.match(exported.clientKey, /^[0-9a-f]{64}$/);
  assert.equal(exported.connection.includes('topsecret'), false);

  signer.close();
  assert.equal(signer.exportRemoteSignerSession(ownerPubkey), null);
});
