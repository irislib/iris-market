import test from 'node:test';
import assert from 'node:assert/strict';
import { getEncodedToken } from '@cashu/cashu-ts';
import { createSharedWalletAppHelper, SHARED_WALLET_PROTOCOL } from '@iris/wallet';
import { window, settle } from './support/dom.mjs';

globalThis.Event = window.Event;
const { setupWallet } = await import('../src/wallet-ui.ts');
const { TEST_MINT } = await import('../src/wallet/mints.ts');
const { marketAssets } = await import('../scripts/vite-assets.ts');

const tab = document.createElement('button');
tab.id = 'wallet-tab';
document.body.append(tab);

const click = async (field) => { field.click(); await settle(); };
const order = (id = 'ord-1', mint = 'https://mint.coinos.io', amount = '210') => ({
  id,
  items: [{ title: 'Espresso beans' }],
  payment: { status: 'requested', mint, amount },
});
const makeToken = (mint, amount = 42) => getEncodedToken({
  mint,
  unit: 'sat',
  proofs: [{ amount, id: '009a1f293253e41e', secret: 'shared-fixture', C: '02' + '11'.repeat(32) }],
});

function createStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

function sharedFixture(t, { legacyExists = false, clientOverrides = {}, localOverrides = {} } = {}) {
  window.localStorage.removeItem('iris-market:shared-order-tokens:v1');
  const page = document.createElement('main');
  document.body.append(page);

  const calls = {
    getSnapshot: [],
    sendToken: [],
    inspectToken: [],
    receiveToken: [],
    localEnable: [],
    localReceive: [],
    localEscrow: [],
  };

  let snapshot = {
    walletId: 'default',
    walletName: 'Main Wallet',
    initialized: true,
    active: true,
    spendableBits: 1000,
    reservedBits: 0,
    totalBits: 1000,
    balances: [
      { mintUrl: 'https://mint.coinos.io', spendableBits: 1000, reservedBits: 0, totalBits: 1000 },
      { mintUrl: TEST_MINT, spendableBits: 500, reservedBits: 0, totalBits: 500 },
    ],
    mints: [
      { url: 'https://mint.coinos.io', name: 'mint.coinos.io', trusted: true },
      { url: TEST_MINT, name: 'testnut.cashu.space', trusted: true },
    ],
    history: [],
    updatedAt: Date.now(),
  };

  const mockSharedClient = {
    origin: 'https://wallet.iris.to',
    connect: async () => {},
    getSnapshot: async (walletId) => {
      calls.getSnapshot.push(walletId);
      return { ...snapshot, walletId: walletId ?? 'default' };
    },
    sendToken: async (input) => {
      calls.sendToken.push(input);
      return {
        operationId: 'op-send-1',
        amountBits: input.amountBits,
        feeBits: 1,
        mintUrl: input.mintUrl ?? 'https://mint.coinos.io',
        state: 'finalized',
        token: makeToken(input.mintUrl ?? 'https://mint.coinos.io', input.amountBits),
      };
    },
    inspectToken: async (token, walletId) => {
      calls.inspectToken.push({ token, walletId });
      return {
        mintUrl: 'https://mint.minibits.cash/Bitcoin',
        unit: 'sat',
        memo: 'Thanks',
        amountBits: 42,
        known: false,
        trusted: false,
      };
    },
    receiveToken: async (token, trustMint, walletId) => {
      calls.receiveToken.push({ token, trustMint, walletId });
      return {
        operationId: 'op-recv-1',
        amountBits: 42,
        feeBits: 0,
        mintUrl: 'https://mint.minibits.cash/Bitcoin',
        state: 'finalized',
      };
    },
    destroy() {},
    ...clientOverrides,
  };

  const storage = createStorage();
  const baseHelper = createSharedWalletAppHelper({
    origin: 'https://wallet.iris.to',
    storage,
    defaultEnabled: true,
  });
  const helper = {
    ...baseHelper,
    getClient: () => mockSharedClient,
  };

  let localState = {
    status: 'disabled',
    selectedMint: 'https://mint.coinos.io',
    balance: '0',
    mints: [],
    history: [],
    invoices: [],
    pending: [],
  };
  let localOnChange = () => {};
  const localClient = {
    state: () => localState,
    restore: async () => localState,
    destroy() {},
    enable: async ({ mintUrl }) => {
      calls.localEnable.push(mintUrl);
      localState = {
        ...localState,
        status: 'ready',
        selectedMint: mintUrl,
        mints: [{ url: mintUrl, supported: true, balance: '0' }],
      };
      localOnChange(localState);
    },
    addMint: async (url) => {
      if (!localState.mints.some((m) => m.url === url)) {
        localState.mints.push({ url, supported: true, balance: '0' });
      }
      localOnChange(localState);
    },
    selectMint: async (url) => {
      localState.selectedMint = url;
      localOnChange(localState);
    },
    receive: async (token) => {
      calls.localReceive.push(token);
      const target = localState.mints.find((m) => m.url === localState.selectedMint) ?? localState.mints[0];
      if (target) target.balance = String(Number(target.balance) + 102);
      localState.balance = target?.balance ?? '102';
      localOnChange(localState);
      return { amount: '102' };
    },
    previewSend: async (amount) => ({ amount, fee: '0', maxTotal: amount }),
    send: async ({ amount }) => {
      const target = localState.mints.find((m) => m.url === localState.selectedMint);
      if (target) target.balance = String(Math.max(0, Number(target.balance) - Number(amount)));
      localState.balance = target?.balance ?? '0';
      return { token: makeToken(localState.selectedMint, Number(amount)) };
    },
    escrow: async (req) => {
      calls.localEscrow.push(req);
      if (req.op === 'key') return { key: '02' + 'aa'.repeat(32) };
      if (req.op === 'preview_fund') {
        const mint = localState.mints.find((m) => m.url === req.terms.mint);
        if (!mint || Number(mint.balance) < req.terms.sats) {
          throw new Error('There are not enough available sats at this mint.');
        }
        return { amount: req.terms.sats, fee: 1, max_total: req.terms.sats + 1 };
      }
      if (req.op === 'fund') {
        const mint = localState.mints.find((m) => m.url === req.terms.mint);
        mint.balance = String(Math.max(0, Number(mint.balance) - req.terms.sats));
        return { token: makeToken(req.terms.mint, req.terms.sats) };
      }
      if (req.op === 'complete') {
        const mint = localState.mints.find((m) => m.url === req.terms.mint);
        if (mint) mint.balance = String(Number(mint.balance) + req.terms.sats);
        localState.balance = mint?.balance ?? String(req.terms.sats);
        return { received: req.terms.sats };
      }
      return {};
    },
    ...localOverrides,
  };

  const ui = setupWallet({
    page,
    isPreview: () => false,
    formatEstimate: (amount) => `$${(Number(amount) / 1000).toFixed(2)}`,
    sharedWallet: helper,
    hasLegacyLocalVault: async () => legacyExists,
    loadClient: async () => ({
      DEFAULT_MINT: 'https://mint.coinos.io',
      createCashuWallet: (opts) => {
        localOnChange = opts.onChange;
        return localClient;
      },
    }),
  });

  t.after(() => {
    window.dispatchEvent(new window.Event('pagehide'));
    page.remove();
    window.localStorage.removeItem('iris-market:shared-order-tokens:v1');
  });

  return {
    ui,
    helper,
    calls,
    page,
    field: (id) => page.querySelector('#' + id),
  };
}

test('shared wallet opens wallet.iris.to/embed.html, hides legacy toggle for fresh users, and handles wallet-selected messages', async (t) => {
  document.documentElement.dataset.appearance = 'dark';
  const { ui, helper, field, page } = sharedFixture(t, { legacyExists: false });
  await ui.open();
  await settle();

  const iframe = page.querySelector('iframe[data-testid="wallet-embed-frame"]');
  assert.ok(iframe, 'expected embedded shared wallet iframe');
  assert.equal(iframe.getAttribute('src'), 'https://wallet.iris.to/embed.html?theme=dark');
  assert.equal(field('wallet-legacy-toggle'), null);
  assert.equal(field('wallet-open-external').getAttribute('href'), 'https://wallet.iris.to/');

  window.dispatchEvent(new window.MessageEvent('message', {
    origin: 'https://wallet.iris.to',
    data: { protocol: SHARED_WALLET_PROTOCOL, type: 'wallet-selected', walletId: 'trading-wallet' },
  }));
  assert.equal(helper.getSelectedWalletId(), 'trading-wallet');

  // Untrusted origin messages must be ignored.
  window.dispatchEvent(new window.MessageEvent('message', {
    origin: 'https://evil.example',
    data: { protocol: SHARED_WALLET_PROTOCOL, type: 'wallet-selected', walletId: 'hijacked' },
  }));
  assert.equal(helper.getSelectedWalletId(), 'trading-wallet');
});

test('shared wallet pays orders via bridge and retries identical token on delivery failure without double-spending', async (t) => {
  const { ui, calls, field } = sharedFixture(t);
  let attempts = 0;
  let done = 0;
  const delivered = [];

  await ui.payOrder(
    order('ord-retry', 'https://mint.coinos.io', '210'),
    async (tok) => {
      delivered.push(tok);
      if (++attempts === 1) throw new Error('Relay disconnected');
    },
    () => { done++; },
  );
  await settle();

  assert.match(field('wallet-order-fee').textContent, /Available at mint\.coinos\.io/);
  assert.match(field('wallet-order-pay').textContent, /Pay \$0\.21/);

  await click(field('wallet-order-pay'));
  assert.equal(calls.sendToken.length, 1);
  assert.equal(calls.sendToken[0].mintUrl, 'https://mint.coinos.io');
  assert.equal(calls.sendToken[0].amountBits, 210);
  assert.equal(done, 0);
  assert.match(field('wallet-error').textContent, /Relay disconnected/);
  assert.equal(field('wallet-order-pay').textContent, 'Retry sending payment');

  // Retry delivers the exact saved token without calling sendToken a second time.
  await click(field('wallet-order-pay'));
  assert.equal(calls.sendToken.length, 1);
  assert.equal(done, 1);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0], delivered[1]);
});

test('shared wallet inspects and receives Cashu tokens including untrusted HTTPS mints', async (t) => {
  const { ui, calls, field } = sharedFixture(t);
  let receivedDone = 0;
  const tok = makeToken('https://mint.minibits.cash/Bitcoin', 42);

  await ui.openToken(tok, () => { receivedDone++; });
  await settle();

  assert.equal(calls.inspectToken.length, 1);
  assert.match(field('wallet-receive-summary').textContent, /mint\.minibits\.cash/);
  assert.equal(field('wallet-receive-confirm').textContent, 'Trust mint and receive');

  await click(field('wallet-receive-confirm'));
  assert.equal(calls.receiveToken.length, 1);
  assert.equal(calls.receiveToken[0].token, tok);
  assert.equal(calls.receiveToken[0].trustMint, true);
  assert.equal(receivedDone, 1);
});

test('legacy local wallet toggle appears only when a local vault exists and switches cleanly', async (t) => {
  const { ui, field, page } = sharedFixture(t, { legacyExists: true });
  await ui.open();
  await settle();

  const toggle = field('wallet-legacy-toggle');
  assert.ok(toggle, 'expected Legacy wallet toggle when local vault exists');
  await click(toggle);
  assert.equal(page.querySelector('iframe[data-testid="wallet-embed-frame"]'), null);
  assert.ok(field('wallet-shared-toggle'));

  await click(field('wallet-shared-toggle'));
  assert.ok(page.querySelector('iframe[data-testid="wallet-embed-frame"]'));
});

test('escrow auto-enables local signer and bridges funding and payout with shared wallet', async (t) => {
  const { ui, calls } = sharedFixture(t);
  const terms = { mint: 'https://mint.coinos.io', sats: 100 };

  const keyRes = await ui.escrow({ op: 'key', trade_id: 'a'.repeat(64) });
  assert.equal(keyRes.key, '02' + 'aa'.repeat(32));
  assert.equal(calls.localEnable.length, 1);

  const preview = await ui.escrow({ op: 'preview_fund', trade_id: 'a'.repeat(64), terms });
  assert.equal(preview.amount, 100);
  assert.ok(preview.max_total >= 100);

  const funded = await ui.escrow({ op: 'fund', trade_id: 'a'.repeat(64), terms, max_fee: preview.fee });
  assert.ok(funded.token.startsWith('cashu'));
  assert.equal(calls.sendToken.length, 1);
  assert.equal(calls.localReceive.length, 1);

  const settled = await ui.escrow({ op: 'complete', trade_id: 'a'.repeat(64), terms });
  assert.equal(settled.received, 100);
  assert.ok(calls.receiveToken.length >= 1, 'settled escrow payout should sweep back into shared wallet');
});

test('setupWallet defaults to shared wallet automatically on https://market.iris.to', async (t) => {
  const page = document.createElement('main');
  document.body.append(page);
  const ui = setupWallet({
    page,
    isPreview: () => false,
    hasLegacyLocalVault: async () => false,
  });
  t.after(() => {
    window.dispatchEvent(new window.Event('pagehide'));
    page.remove();
  });
  await ui.open();
  await settle();
  const iframe = page.querySelector('iframe[data-testid="wallet-embed-frame"]');
  assert.ok(iframe, 'expected market.iris.to to default to embedded wallet.iris.to');
  assert.match(iframe.getAttribute('src') || '', /^https:\/\/wallet\.iris\.to\/embed\.html\?theme=(dark|light)$/);
});

test('Market CSP allows framing wallet.iris.to alongside login.iris.to', async () => {
  let handler;
  const plugin = marketAssets(false);
  plugin.configureServer({
    config: { base: '/', root: '/unused' },
    middlewares: { use(value) { handler = value; } },
  });
  const headers = {};
  await handler({ url: '/' }, { setHeader(name, value) { headers[name] = value; } }, () => {});
  const frameSrc = headers['Content-Security-Policy'].match(/frame-src ([^;]+)/)?.[1]?.split(/\s+/) ?? [];
  assert.ok(frameSrc.includes('https://login.iris.to'));
  assert.ok(frameSrc.includes('https://wallet.iris.to'));
});
