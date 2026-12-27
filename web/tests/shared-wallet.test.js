import test from 'node:test';
import assert from 'node:assert/strict';
import { getEncodedToken, getTokenMetadata } from '@cashu/cashu-ts';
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

function sharedFixture(t, { legacyExists = false, clientOverrides = {}, localOverrides = {}, options = {} } = {}) {
  window.localStorage.removeItem('iris-market:shared-order-tokens:v1');
  window.localStorage.removeItem('iris-market:shared-top-up:v1');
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
        mintUrl: getTokenMetadata(token).mint,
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
    ...options,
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
  assert.equal(field('wallet-order-pay').textContent, 'Finish paying');
  assert.match(field('wallet-order-unfinished').textContent, /isn’t finished yet/);

  // Retry delivers the exact saved token without calling sendToken a second time.
  await click(field('wallet-order-pay'));
  assert.equal(calls.sendToken.length, 1);
  assert.equal(done, 1);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0], delivered[1]);
});

test('a saved payment whose money came back to this wallet is paid anew, and one that somebody has is only delivered', async (t) => {
  let received = null;
  const { ui, field, calls } = sharedFixture(t, { options: { isCodeUsed: async () => true }, clientOverrides: {
    inspectToken: async () => ({ mintUrl: 'https://mint.coinos.io', unit: 'sat', memo: null, amountBits: 210, known: true, trusted: true, received }),
  } });
  const sale = order('ord-back', 'https://mint.coinos.io', '210'), delivered = [];
  let fail = true;
  const pay = async () => { await ui.payOrder(sale, async (code) => { delivered.push(code); if (fail) throw new Error('Relay disconnected'); }, () => {}); await settle(); await click(field('wallet-order-pay')); };
  await pay();
  assert.equal(calls.sendToken.length, 1);
  await pay();
  assert.equal(calls.sendToken.length, 1, 'somebody else may have it');
  // Taken back in the wallet; an older amount need not be known.
  received = { state: 'finalized' }; fail = false;
  await pay();
  assert.equal(calls.sendToken.length, 2);
  assert.equal(delivered.length, 3);
});

test('a payment through the shared wallet for an order that was cancelled meanwhile comes back in one press', async (t) => {
  const { unfinishedFor, paymentStarted, paymentOver } = await import('../src/wallet/unfinished.ts');
  const mint = 'https://mint.coinos.io', sale = order('ord-gone', mint, '210'), delivered = [];
  let now = sale, history = [];
  const { ui, field, calls } = sharedFixture(t, { options: { order: () => now, isCodeUsed: async () => false }, clientOverrides: {
    getSnapshot: async () => ({ walletId: 'default', balances: [{ mintUrl: mint, spendableBits: 1000 }], mints: [], history }),
    sendToken: async () => { now = { ...sale, status: 'cancelled' }; return { token: 'cashuBshared', feeBits: 0 }; },
  } });
  await ui.payOrder(sale, async (code) => { delivered.push(code); }, () => {});
  await settle();
  await click(field('wallet-order-pay'));
  assert.deepEqual(delivered, []);
  assert.equal(unfinishedFor('ord-gone').length, 1);
  assert.equal(await ui.bringBack('ord-gone'), 'The money is back in your wallet');
  assert.deepEqual(calls.receiveToken.map(call => call.token), ['cashuBshared']);
  assert.deepEqual(unfinishedFor('ord-gone'), []);
  // The wallet never answered, so only it knows the payment.
  const name = `order-payment:ord-gone:${mint}:210`;
  paymentStarted(name, { mint, amount: '210' });
  history = [{ id: 'x', kind: 'send', state: 'pending', amountBits: 210, mintUrl: mint, createdAt: 1 }];
  assert.match(await ui.bringBack('ord-gone'), /Open your wallet and choose “Take back”/);
  assert.equal(unfinishedFor('ord-gone').length, 1);
  history = [];
  assert.equal(await ui.bringBack('ord-gone'), 'The money is in your wallet');
  assert.deepEqual(unfinishedFor('ord-gone'), []);
  paymentOver(name);
});

test('the shared wallet collects a code by itself, and asks only about a service nobody here knows', async (t) => {
  const { ui, calls, field } = sharedFixture(t);
  let receivedDone = 0;
  const known = makeToken('https://mint.minibits.cash/Bitcoin', 42), other = makeToken('https://mint.example.com', 42);

  await ui.openToken(known, () => { receivedDone++; });
  await settle();
  assert.deepEqual(calls.receiveToken.map(call => [call.token, call.trustMint]), [[known, true]]);
  assert.equal(receivedDone, 1);

  await ui.openToken(other, () => { receivedDone++; });
  await settle();
  assert.equal(calls.receiveToken.length, 1);
  assert.match(field('wallet-receive-summary').textContent, /mint\.example\.com · You don’t know this service yet/);
  assert.equal(field('wallet-receive-confirm').textContent, 'Trust it and receive');
  await click(field('wallet-receive-confirm'));
  assert.equal(calls.receiveToken[1].token, other);
  assert.equal(receivedDone, 2);
});

test('money that the shared wallet already has is never called gone', async (t) => {
  let received = { state: 'finalized', amountBits: 41 }, says = 'This wallet has already received this token.';
  const found = [], code = makeToken('https://mint.minibits.cash/Bitcoin', 42);
  const { ui } = sharedFixture(t, { options: { onMoney: async (...args) => { found.push(args); }, isCodeUsed: async () => true }, clientOverrides: {
    inspectToken: async () => ({ mintUrl: 'https://mint.minibits.cash/Bitcoin', unit: 'sat', memo: null, amountBits: 42, known: true, trusted: true, ...(received === undefined ? {} : { received }) }),
    receiveToken: async () => { throw new Error(says); },
  } });
  const sale = { ...order('ord-1', 'https://mint.minibits.cash/Bitcoin', '42'), status: 'accepted' };

  await assert.rejects(ui.collect(code, sale), /You already have this money/);
  assert.deepEqual(found, [[code, 'kept', '41', 'ord-1']]);
  // An order whose page opens later finds out, too.
  await ui.lookFor(code, 'ord-1');
  assert.deepEqual(found.pop(), [code, 'kept', '41', 'ord-1']);

  // Nothing is said while the wallet still waits for the answer, or can't tell.
  found.length = 0;
  for (received of [{ state: 'executing', amountBits: 41 }, undefined]) await ui.lookFor(code, 'ord-1');
  says = 'The mint is still working on this token. Try again in a moment.';
  await assert.rejects(ui.collect(code, sale), /still holds this money/);
  assert.deepEqual(found, []);

  received = null; says = 'Token already spent.';
  await ui.lookFor(code, 'ord-1');
  assert.deepEqual(found, [[code, 'gone', undefined, 'ord-1']]);
  await assert.rejects(ui.collect(code, sale), /This money is gone/);
});

// Nobody asks a real mint here; `closing` holds the notices of those that shut their doors.
const closing=new Map();globalThis.fetch=async url=>({ok:true,json:async()=>closing.has(new URL(url).origin)?{motd:closing.get(new URL(url).origin),nuts:{4:{disabled:true},5:{disabled:true}}}:{}});
const invoice = 'lnbc2130n1' + 'q'.repeat(180);
/** A shared wallet that makes payment codes; `paid` decides whether the money has arrived. */
function topUps() {
  const made = [], checked = [], known = new Set(), book = { paid: false };
  return { made, checked, book, clientOverrides: {
    addMint: async (mintUrl) => { known.add(mintUrl); return {}; },
    createMintInvoice: async (mintUrl, amountBits, walletId) => {
      if (!known.has(mintUrl)) throw new Error('Select a trusted mint before creating a Lightning invoice.');
      made.push({ mintUrl, amountBits, walletId });
      return { operationId: 'op-' + made.length, amountBits, feeBits: 0, mintUrl, state: 'pending', invoice, expiresAt: Math.floor(Date.now() / 1000) + 600 };
    },
    refreshMint: async (operationId, walletId) => { checked.push(operationId); return { operationId, amountBits: 0, feeBits: 0, mintUrl: '', state: book.paid ? 'finalized' : 'pending' }; },
  } };
}

test('money missing from a protected payment comes with a ready code, and its arrival leads back to the order', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const wallet = topUps(), { ui, field } = sharedFixture(t, wallet);
  let returned = 0;
  await ui.open({ sats: 113, mint: 'https://mint.coinos.io', then: () => returned++ });
  await settle();
  assert.deepEqual(wallet.made, [{ mintUrl: 'https://mint.coinos.io', amountBits: 113, walletId: 'default' }], 'the right amount at the mint the order uses');
  const page = field('wallet-top-up');
  assert.match(page.textContent, /113 sats/); assert.match(page.textContent, /mint\.coinos\.io holds the balance/);
  assert(page.querySelector('img').src.startsWith('data:image/svg+xml')); assert.equal(page.querySelector('a').getAttribute('href'), 'lightning:' + invoice);
  assert.equal(field('wallet-shared').querySelector('iframe').hidden, true, 'nothing else asks for attention');
  t.mock.timers.tick(5000); await settle();
  assert.equal(returned, 0);
  wallet.book.paid = true;
  t.mock.timers.tick(5000); await settle();
  assert.equal(returned, 1); assert.equal(field('wallet-top-up'), null);
});

test('anyone can add money from the wallet page, and an unknown mint waits for a decision', async (t) => {
  const wallet = topUps(), { ui, field } = sharedFixture(t, wallet);
  await ui.open(); await settle();
  await click(field('wallet-add-money'));
  const form = field('wallet-top-up-form');
  form.elements.amount.value = '500'; form.elements.amount.dispatchEvent(new window.Event('input', { bubbles: true }));
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await settle();
  assert.equal(wallet.made[0].amountBits, 500);
  await ui.open({ sats: 40, mint: 'https://mint.example', then: () => {} }); await settle();
  assert.equal(wallet.made.length, 1); assert.match(field('wallet-top-up').textContent, /mint\.example holds the balance/);
});

test('a service that refuses to make a code is passed over, and people are never shown its error', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 }); // Refusals are long forgotten in the next test.
  const {PAYMENT_MINTS, closedMints} = await import('../src/wallet/mints.ts');
  const wallet = topUps(), { addMint } = wallet.clientOverrides, refusing = new Set([PAYMENT_MINTS[0]]), asked = [];
  wallet.clientOverrides.addMint = async (mint) => { asked.push(mint); if (refusing.has(mint)) throw new Error('Failed to fetch keysets'); return addMint(mint); };
  const { ui, field } = sharedFixture(t, wallet), add = async () => {
    await ui.open(); await settle(); await click(field('wallet-add-money'));
    const form = field('wallet-top-up-form'); form.elements.amount.value = '500'; form.elements.amount.dispatchEvent(new window.Event('input', { bubbles: true }));
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await settle(); await settle();
  };
  await add();
  assert.deepEqual(wallet.made.map(code => code.mintUrl), [PAYMENT_MINTS[1]]);
  assert.match(field('wallet-top-up').textContent, new RegExp(new URL(PAYMENT_MINTS[1]).hostname + ' holds the balance'));

  assert.deepEqual(await closedMints(PAYMENT_MINTS), [PAYMENT_MINTS[0]], 'a new order starts elsewhere too');
  for (const mint of PAYMENT_MINTS) refusing.add(mint);
  asked.length = 0; await add();
  assert.deepEqual(asked, PAYMENT_MINTS.slice(1), 'each is asked once, and one that just refused is left alone'); assert.equal(wallet.made.length, 1);
  assert.match(field('wallet-error').textContent, /You can’t add money here right now\. Try again later\./);
});

test('money for an order waits for the service that order uses', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const wallet = topUps(); wallet.clientOverrides.addMint = async () => { throw new Error('Failed to fetch keysets'); };
  const { ui, field } = sharedFixture(t, wallet);
  await ui.open({ sats: 113, mint: 'https://mint.chorus.community', then: () => {} }); await settle(); await settle();
  assert.equal(wallet.made.length, 0); assert.match(field('wallet-error').textContent, /You can’t add money here right now\. Try again later\./);
});

test('a mint that shut its doors gets no new money, and people read why', async () => {
  const {mintStatus, readMint, closedMints, PAYMENT_MINTS, TEST_MINT} = await import('../src/wallet/mints.ts');
  const sat = [{method: 'bolt11', unit: 'sat'}], url = 'https://mint.example';
  assert.deepEqual(readMint(url, {nuts: {4: {methods: sat, disabled: false}, 5: {methods: sat}}}), {open: true, notice: ''});
  assert.deepEqual(readMint(url, {motd: 'We close\n on 8 January.', nuts: {4: {methods: sat, disabled: true}, 5: {methods: sat}}}), {open: false, notice: 'mint.example takes no new money. Spend what you have there or move it out. It says: “We close on 8 January.”'});
  assert.match(readMint(url, {nuts: {5: {disabled: true}}}).notice, /^mint\.example no longer pays out to other wallets\.$/);
  assert.equal(readMint(url, {nuts: {4: {methods: [{method: 'bolt11', unit: 'usd'}]}}}).open, false);
  let asked = 0; const answer = async () => { asked++; throw new Error('offline'); };
  assert.deepEqual(await mintStatus('https://away.example', answer), {open: false, notice: ''}, 'nobody pays into a silence');
  await mintStatus('https://away.example', answer); assert.equal(asked, 1);
  assert.equal((await mintStatus(TEST_MINT, answer)).open, true); assert.equal(asked, 1);
  closing.set('https://gone.example', 'Bye'); assert.deepEqual(await closedMints(['https://gone.example', ...PAYMENT_MINTS]), ['https://gone.example']);
});

test('an order without enough money offers to add exactly what is missing', async (t) => {
  const wallet = topUps(), { ui, field } = sharedFixture(t, wallet);
  await ui.payOrder(order('short', 'https://mint.coinos.io', '1200'), async () => {}, () => {}); await settle();
  assert.equal(field('wallet-order-pay'), null);
  await click(field('wallet-order-add')); await settle();
  assert.equal(wallet.made[0].amountBits, 212, '1200 less the 1000 already there, with room for fees');
});

test('money sent back goes out with what the fees leave, and never as a second payment', async (t) => {
  const tried = [], { ui, field } = sharedFixture(t, { clientOverrides: { sendToken: async ({ amountBits }) => {
    tried.push(amountBits); if (amountBits > 998) throw new Error('Not enough funds available to send');
    return { token: 'cashuBreturned', feeBits: 2 };
  } } });
  const sent = [], cancelled = { ...order('gone', 'https://mint.coinos.io', '1010'), status: 'cancelled' };
  await ui.payOrder(cancelled, async (token) => { sent.push(token); if (sent.length === 1) throw new Error('Offline'); }, () => {}, { returning: true, round: 0 }); await settle();
  assert.equal(field('wallet-order-add'), null, 'nobody has to add money for a small fee');
  assert.match(field('wallet-order-less').textContent, /Payment fees take the rest/);
  assert.match(field('wallet-order-pay').textContent, /^Send back /);
  await click(field('wallet-order-pay')); await click(field('wallet-order-pay'));
  assert.deepEqual(tried, [1000, 999, 998]);
  assert.deepEqual(sent, ['cashuBreturned', 'cashuBreturned']);
  // An ordinary payment is never made smaller.
  tried.length = 0; await ui.payOrder(order('live', 'https://mint.coinos.io', '1000'), async () => {}, () => {}); await settle();
  await click(field('wallet-order-pay')); assert.deepEqual(tried, [1000]);
});

test('a protected payment counts what the shared wallet holds and collects money paid meanwhile', async (t) => {
  const wallet = topUps(), { ui } = sharedFixture(t, wallet);
  const terms = { mint: 'https://mint.coinos.io', sats: 1200 };
  const ask = () => ui.escrow({ op: 'preview_fund', trade_id: 'a'.repeat(64), terms });
  await assert.rejects(ask, /Add 212 sats/); assert.equal(wallet.checked.length, 0);
  await ui.open({ sats: 212, mint: terms.mint }); await settle(); ui.hide();
  await assert.rejects(ask); assert.deepEqual(wallet.checked, ['op-1'], 'a code paid after leaving is still collected');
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
