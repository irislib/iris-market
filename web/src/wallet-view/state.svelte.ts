import {element} from '../dom.ts'
import {createVault, indexedDbVaultBackend} from '../messaging/vault.ts'
import {DEFAULT_SUPPORTED_MINTS, PAYMENT_MINTS, configuredLocalTestMint, firstOpenMint, isTestMint, localTestMint, mintRefused, mintStatus, mintUnitLabel} from '../wallet/mints.ts'
import {lightningPresentation, wholeInvoice} from '../wallet/lightning-presentation.ts'
import {formatPaymentNote, wholeCode} from '../cashu-content.ts'
import type {OrderView} from '../orders.ts'
import type {Surface} from '../surface.ts'
import type {createCashuWallet} from '../wallet/client.ts'
import type {EscrowAction} from '../wallet/escrow.ts'
import {shortfallIn, shortfallMessage} from '../wallet/shortfall.ts'
import {carrying, openName, orderOf, paymentMoving, paymentName, paymentOver, paymentStarted, samePayment, unfinishedFor, unfinishedPayments, type Unfinished} from '../wallet/unfinished.ts'
import {HELD, MONEY_GONE, MONEY_HERE, MOVED, SET_ASIDE, WORKING, isHeld, isMintBusy, isMoneyGone, isMoved, type MoneyFound} from '../wallet/gone.ts'
import {leastRefund} from '../order-money.ts'
import {lostDevice} from '../lost-device.ts'
import type {ProfileBackup} from '../account/controller.svelte.ts'
import {
  handleSharedWalletEmbedMessage,
  isSharedWalletEnabled,
  resolveMarketTheme,
  sharedWallet as defaultSharedWallet,
  type SharedWalletAppHelper,
  type SharedWalletSnapshot,
  type SharedWalletTokenPreview,
} from '../shared-wallet.ts'

type WalletSnapshot = Partial<ReturnType<ReturnType<typeof createCashuWallet>['state']>>
type HistoryItem = WalletSnapshot['history'][number]

/** The shared wallet also says whether it took in a code before. */
type SharedCode = SharedWalletTokenPreview & {received?: {state: string; amountBits?: number} | null}

interface PendingSharedOrderToken {
  mint: string
  amount: string
  fee: string
  token: string
  createdAt: number
}

/** The twelve words of the profile that is open here, and what goes with them. */
export interface WordsHere {
  words: string
  owner: string
  device: string
  /** This is where the words were made, so the first wallet of them belongs here. */
  madeHere: boolean
  /** Every device that ever signed in to this profile. */
  devices: () => Promise<string[]>
}

export interface WalletOptions {
  recovery?: () => WordsHere | undefined
  /** Whose profile this is, and how to save the way back into it. */
  profile?: () => {owner: string; backup: ProfileBackup | null; copied: boolean}
  isPreview: () => boolean
  formatEstimate?: (amount: string) => string
  loadClient?: () => Promise<typeof import('../wallet/client.ts')>
  onShareMessage?: (text: string) => unknown
  /** Whether the money of a payment code is gone. The wallet asks the code's own payment service unless told how. */
  isCodeUsed?: (token: string) => Promise<boolean>
  /** What became of a payment code: in this wallet now, or already used by somebody. */
  onMoney?: (token: string, found: MoneyFound, came?: string, orderId?: string) => unknown
  /** An order as it is now. */
  order?: (id: string) => OrderView | undefined
  /** The money is out already, maybe from another of this person's devices. */
  paidAlready?: (order: OrderView) => boolean
  sharedWallet?: SharedWalletAppHelper | null
  hasLegacyLocalVault?: () => Promise<boolean>
}

/** A code that adds money to the shared wallet once somebody pays it. */
interface TopUp {operationId: string; walletId: string; mint: string; sats: number; expiresAt: number; request: string}

export interface AddMoney {sats: number; mint: string; then?: () => void}
const escrowLabels = {funding: 'Locked for an order', payout: 'Order money received', refund: 'Order money came back'}
const typeLabels = {send: 'Sent', receive: 'Received', mint: 'Received', melt: 'Lightning payment', lightning: 'Lightning payment'}
const invoiceLabels: Record<string, string> = {UNPAID: 'Waiting for payment', PENDING: 'Waiting for payment', PAID: 'Arriving', ISSUED: 'Received', EXPIRED: 'Expired'}
const invoiceLabel = (state: string) => invoiceLabels[state.toUpperCase()] ?? state
/** A code on screen is looked after for five minutes. */
const CODE_LOOK = 10_000, CODE_LOOKS = 30
const PREVIEW_NOTICE = 'Switch to the live market to use your wallet.'
const PENDING_ORDER_TOKENS_KEY = 'iris-market:shared-order-tokens:v1'
const MAX_PENDING_ORDER_TOKENS = 32
const TOP_UP_KEY = 'iris-market:shared-top-up:v1'
/** Moving money between the shared wallet and an order costs a little at some mints. */
const transferRoom = (sats: number) => Math.max(2, Math.ceil(sats * 0.01))
const numberFormat = new Intl.NumberFormat()
export const sats = (value, mint = '') => numberFormat.format(BigInt(value || '0')) + ' ' + mintUnitLabel(mint, value || '0')
export const mintName = url => { try { return new URL(url).hostname } catch { return 'Mint' } }

function normalizeMintUrl(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

function validateSharedMintUrl(value: string, developerMint?: string): string {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('This address is invalid.') }
  const normalized = url.href.replace(/\/+$/, '')
  const allowedLocal = Boolean(developerMint && localTestMint(developerMint) === normalized)
  if ((url.protocol !== 'https:' && !allowedLocal) || url.username || url.password || url.search || url.hash) {
    throw new Error('This wallet can’t use this service.')
  }
  return normalized
}

/** One code, one attempt: trying the same one again finishes it instead of starting over. */
async function codeId(token: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))
  return Array.from(hash.slice(0, 8), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function detectLegacyLocalVault(): Promise<boolean> {
  if (typeof globalThis.indexedDB === 'undefined') return false
  try {
    const status = await createVault({backend: indexedDbVaultBackend(globalThis.indexedDB, 'iris-market-cashu')}).status()
    return status.exists
  } catch {
    return false
  }
}

/**
 * Wallet screen state. On `market.iris.to` (or `?irisWallet=1`), uses the shared
 * `wallet.iris.to` embed and `/bridge` RPCs while preserving a seamless fallback to
 * the local Cashu wallet for standalone/offline origins, legacy local funds, and
 * 2-of-3 P2PK Cashu escrow.
 */
export class WalletView {
  readonly dialog: Surface
  readonly options: WalletOptions
  /** Runs what moves a code's money, and passes on whether it is here now or gone. */
  private async moving<T>(token: string, task: () => Promise<T>, orderId?: string): Promise<T> {
    try {
      const result = await task()
      // `false` means there was nothing of this wallet's to move.
      // The shared wallet names the code's worth and the fee, this browser's own what is left.
      const {amount, amountBits, feeBits} = (result || {}) as {amount?: unknown; amountBits?: number; feeBits?: number}
      const came = amount ?? (amountBits && Number.isSafeInteger(amountBits) ? amountBits - (feeBits || 0) : undefined)
      if (result !== false) await this.options.onMoney?.(token, 'kept', /^\d+$/.test(String(came)) ? String(came) : undefined, orderId)
      return result
    } catch (cause) {
      if (!isMoneyGone(cause)) throw !isHeld(cause) && isMintBusy(cause) ? new Error(HELD) : cause
      // An earlier try may have brought it here, and only its answer got lost.
      const came = await this.cameHere(token).catch(() => undefined)
      if (typeof came === 'string') {
        await this.options.onMoney?.(token, 'kept', came || undefined, orderId)
        throw new Error(MONEY_HERE)
      }
      await this.options.onMoney?.(token, 'gone')
      throw new Error(MONEY_GONE)
    }
  }
  readonly developerMint = configuredLocalTestMint()
  readonly supportedMints = this.developerMint ? [...DEFAULT_SUPPORTED_MINTS, this.developerMint] : DEFAULT_SUPPORTED_MINTS
  readonly sharedHelper: SharedWalletAppHelper | null

  version = $state(0)
  errorText = $state('')
  statusNote = $state('')
  /** A backup was saved since this page opened. */
  backedUp = $state(false)
  previewNotice = $state(false)
  showLegacyLocal = $state(false)
  legacyLocalExists = $state(false)
  sharedTheme = $state<'dark' | 'light'>(resolveMarketTheme())
  embedUrl = $state('')
  enableIntro = $state('Send and receive bitcoin.')
  enableMint = $state('')
  enableReadOnly = $state(false)
  addMintHidden = $state(false)
  addMintUrl = $state('')
  receiveShown = $state(false)
  sendShown = $state(false)
  receiveMode = $state('lightning')
  sendMode = $state('cashu')
  invoiceFormHidden = $state(false)
  receiveFormHidden = $state(true)
  invoiceShown = $state(false)
  invoiceAmount = $state('')
  /** Adding the money one payment is missing, and what to go on with afterwards. */
  adding = $state.raw<AddMoney | undefined>()
  /** Mints that take no new money now, with what people should know about each. */
  closedMints = $state.raw<Record<string, string>>({})
  topUpShown = $state(false)
  topUpAmount = $state('')
  topUp = $state.raw<TopUp & {image: string; uri: string; expired?: boolean} | undefined>()
  copied = $state(false)
  invoiceImage = $state('')
  invoiceUri = $state('')
  invoicePresented = $state(false)
  receiveText = $state('')
  /** The whole code being received. Its text is of no use to anybody, so it is not shown. */
  receiveToken = $state('')
  receiveProblem = $state('')
  receivePreviewShown = $state(false)
  receiveSummary = $state('')
  receiveConfirmHidden = $state(false)
  receiveConfirmLabel = $state('Receive')
  sendAmount = $state('')
  payInvoice = $state('')
  /** The invoice about to be paid, once it is whole. */
  payingInvoice = $state('')
  payProblem = $state('')
  /** Codes are copied, not read: the text appears only when copying did not work. */
  copyByHand = $state(false)
  sendPreviewShown = $state(false)
  sendSummary = $state('')
  sendConfirmLabel = $state('Create code')
  tokenText = $state('')
  tokenShown = $state(false)
  /** Somebody has collected the money of the code on screen. */
  tokenCollected = $state(false)
  /** Why no code can be made of the amount that is typed. */
  sendProblem = $state('')
  private codeTimer: ReturnType<typeof setInterval> | undefined
  private quoteTimer: ReturnType<typeof setTimeout> | undefined
  reclaimShown = $state(false)
  reclaimSummary = $state('')

  client: any
  wallet: WalletSnapshot = {status: 'disabled', mints: [], history: [], pending: [], invoices: []}
  busy = false
  private running: Promise<unknown> | undefined
  private sharedSnapshot: SharedWalletSnapshot | null = null
  private sharedReceivePreview: SharedWalletTokenPreview | null = null
  private pendingOrderTokens = new Map<string, PendingSharedOrderToken>()
  private legacyChecked = false
  private loading: Promise<void> | null = null
  private paymentOrder: OrderView | undefined
  /** This payment sends the money for a cancelled order back. */
  private returning = false
  private paymentRound = 0
  /** What was pressed finishes a payment that started before. */
  private resumed = false
  /** More is asked for than the order comes to. */
  private paymentWarning: ((order: OrderView) => string) | undefined
  private paymentChanged = ''
  private paymentQuote: any
  private paymentSend: ((token: string) => Promise<void>) | undefined
  private paymentDone: (() => void) | undefined
  private receivedDone: (() => void) | undefined
  /** The order this payment code was sent for. */
  private receivedOrder: string | undefined
  private sendQuote: any
  private invoiceId: string | undefined
  private claiming: Promise<void> | undefined
  private polling = false
  private pendingToken = ''
  private walletRevision = 0
  private presentedInvoice = ''
  private reclaimQuote: {id: string; mint: string; amount: string; fee: string; received: string} | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined

  constructor(dialog: Surface, options: WalletOptions) {
    this.dialog = dialog
    this.options = options
    this.sharedHelper = options.sharedWallet !== undefined
      ? options.sharedWallet
      : (options.loadClient === undefined && isSharedWalletEnabled() ? defaultSharedWallet : null)
    if (this.sharedHelper) {
      this.loadPendingOrderTokens()
    }
  }

  /** Looking at every payment service for money of other devices. */
  searching = $state(false)
  private answers = $state(0)

  private answered?: string
  private person = ''
  /** Who is signed in is known only a moment after the page opened. */
  followPerson() {
    const here = this.options.recovery?.(), person = here ? `${here.owner} ${here.madeHere}` : ''
    if (person !== this.person) { this.person = person; this.answers++ }
  }
  wordsHere() { void this.answers; return this.options.isPreview() ? undefined : this.options.recovery?.() }
  /** The person said what became of their other device, or its money is here. */
  moneyAnswered(owner: string) { void this.answers; return this.answered === owner || lostDevice.answered(owner) }
  answerMoney() {
    const owner = this.options.recovery?.()?.owner
    this.answered = owner
    if (owner) lostDevice.answer(owner)
    this.answers++
  }
  private async ownSeed() {
    const here = this.options.recovery?.()
    if (!here) return
    const {firstWalletSeed, deviceWalletSeed} = await import('../recovery-words.ts')
    return {seed: here.madeHere ? firstWalletSeed(here.words) : deviceWalletSeed(here.words, here.device), first: firstWalletSeed(here.words)}
  }
  /** Whether the words alone bring back the money that is here, or will be. */
  async wordsCoverMoney() {
    if (this.useShared) return false
    await this.load()
    const status = this.client?.state().status, own = await this.ownSeed()
    return !!own && (status === 'disabled' || !!this.client?.isFrom(own.seed))
  }
  /** Brings the money of a lost device into this wallet. Asking again brings only what was left behind. */
  bringMoney() {
    const here = this.options.recovery?.()
    if (!here) return
    this.searching = true
    return this.run(async () => {
      const [{findMoney}, {codeLeft}] = await Promise.all([import('../wallet/found.ts'), import('../wallet/sdk.ts')]), client = this.client
      if (!this.useShared) {
        if (client.state().status === 'disabled') await client.enable({mintUrl: this.enableMint.trim()})
        if (client.state().status !== 'ready') throw new Error('Unlock your wallet first.')
      }
      const own = this.useShared ? undefined : (await this.ownSeed())!.seed
      let devices: string[]
      try { devices = await here.devices() } catch { throw new Error('Your other devices could not be looked up. Check your connection and try again.') }
      const search = {words: here.words, devices, mints: this.developerMint ? [this.developerMint] : PAYMENT_MINTS, own: own && client.isFrom(own) ? own : undefined}
      const {money, unreached} = await findMoney(search)
      let left = false
      const came = new Map<string, number>()
      for (const {mint, token, sats} of money) {
        try {
          let amount = sats
          if (this.useShared) await this.sharedHelper!.getClient().receiveToken(token, true, this.sharedHelper!.getSelectedWalletId())
          else {
            if (!client.state().mints?.some(item => item.url === mint)) await client.addMint(mint)
            amount = Number((await client.receive(token) as {amount?: string}).amount ?? sats)
          }
          came.set(mint, (came.get(mint) ?? 0) + amount)
        } catch {
          // Another device of theirs may have asked at the same moment. What it got is not left behind.
          if (await codeLeft(token).catch(() => true)) left = true
          // Nothing comes any more, so nothing stays open here.
          else if (!this.useShared) await client.receive(token).catch(() => {})
        }
      }
      if (this.useShared) void this.refreshSharedSnapshot(); else this.wallet = client.state()
      const total = [...came].map(([mint, amount]) => this.preferred(String(amount), mint)).join(' and ')
      const missing = unreached.length ? ` ${unreached.map(mintName).join(' and ')} didn’t answer, so there may be more. Try again later.` : left ? ' Some of it could not be moved yet. Try again later.' : ''
      if (!missing) this.answerMoney()
      this.statusNote = (total ? `${total} came from your other devices.` : missing ? '' : 'There is no money left on your other devices.') + missing
    }).finally(() => { this.searching = false; this.render() })
  }

  get useShared(): boolean {
    return Boolean(this.sharedHelper && !this.showLegacyLocal)
  }

  get sharedOrigin(): string {
    return this.sharedHelper?.origin ?? ''
  }

  get sharedManageUrl(): string {
    return this.sharedHelper?.getManageUrl() ?? ''
  }

  preferred(amount: string, mint: string) { return !isTestMint(mint) && this.options.formatEstimate?.(amount) || sats(amount, mint) }
  reviewedAmount(amount: string, mint: string) { const primary = this.preferred(amount, mint), exact = sats(amount, mint); return primary === exact ? exact : primary + ' (' + exact + ')' }
  error(cause) { this.errorText = cause?.message || String(cause) }

  private getPendingStorage(): Storage | null {
    try {
      const storage = typeof window !== 'undefined' ? window.localStorage : (typeof localStorage !== 'undefined' ? localStorage : null)
      return storage && typeof storage.getItem === 'function' ? storage : null
    } catch {
      return null
    }
  }

  private loadPendingOrderTokens() {
    try {
      const storage = this.getPendingStorage()
      const raw = storage ? storage.getItem(PENDING_ORDER_TOKENS_KEY) : null
      if (!raw) return
      const parsed = JSON.parse(raw) as Record<string, PendingSharedOrderToken>
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [key, entry] of Object.entries(parsed)) {
        if (entry && typeof entry.token === 'string' && typeof entry.mint === 'string' && typeof entry.amount === 'string') {
          this.pendingOrderTokens.set(key, entry)
        }
      }
    } catch {
      // Fall back to in-memory map when storage is unavailable.
    }
  }

  private persistPendingOrderTokens() {
    try {
      const storage = this.getPendingStorage()
      if (!storage) return
      if (!this.pendingOrderTokens.size) {
        storage.removeItem(PENDING_ORDER_TOKENS_KEY)
        return
      }
      const entries = [...this.pendingOrderTokens.entries()]
        .sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0))
        .slice(0, MAX_PENDING_ORDER_TOKENS)
      this.pendingOrderTokens = new Map(entries)
      storage.setItem(PENDING_ORDER_TOKENS_KEY, JSON.stringify(Object.fromEntries(entries)))
    } catch {
      // Keep in-memory copy when storage is unavailable.
    }
  }

  private getPendingOrderToken(id: string): PendingSharedOrderToken | undefined {
    return this.pendingOrderTokens.get(id)
  }

  private setPendingOrderToken(id: string, record: PendingSharedOrderToken) {
    this.pendingOrderTokens.set(id, record)
    this.persistPendingOrderTokens()
  }

  private clearPendingOrderToken(id: string) {
    if (!this.pendingOrderTokens.delete(id)) return
    this.persistPendingOrderTokens()
  }

  private currentInvoice() {
    return this.wallet.status === 'ready' ? this.wallet.invoices?.find(item => item.id === this.invoiceId) : undefined
  }

  private sharedMintBalance(mintUrl: string): number | null {
    const snap = this.sharedSnapshot
    if (!snap) return null
    const target = normalizeMintUrl(mintUrl)
    const found = snap.balances.find(item => normalizeMintUrl(item.mintUrl) === target)
    return found ? found.spendableBits : 0
  }

  /** What the screen shows for the current snapshot. */
  view = $derived.by(() => {
    // Before the first render the screen shows its static markup, with no estimate.
    const rendered = this.version > 0
    const shared = this.useShared
    const state = this.wallet, client = this.client, onShare = this.options.onShareMessage
    const ready = !shared && state.status === 'ready', locked = !shared && state.status === 'locked'
    const converted = rendered && !shared && !isTestMint(state.selectedMint || '') ? this.options.formatEstimate?.(state.balance || '0') || '' : ''
    const order = this.paymentOrder, payment = order?.payment
    const operationId = payment ? this.paymentId(order) : ''
    const existingLocal = !shared && payment && state.history?.find(item => item.id === operationId)
    const existingShared = shared && payment ? this.getPendingOrderToken(operationId) : undefined
    const sharedMintAvail = shared && payment ? this.sharedMintBalance(payment.mint) : null
    // The exact amount to add before this payment goes through; nothing while it already went out.
    const short = !payment || existingLocal || existingShared || shared && this.returning && sharedMintAvail !== null && sharedMintAvail >= leastRefund(Number(payment.amount)) ? 0
      : shared ? (sharedMintAvail !== null && sharedMintAvail < Number(payment.amount) ? Number(payment.amount) - sharedMintAvail + transferRoom(Number(payment.amount)) : 0)
      : shortfallIn(this.errorText)
    // Money sent back may be a little less than was paid, and the person sees that first.
    const settled = !payment ? '' : (existingLocal && existingLocal.amount) || existingShared?.amount || this.paymentQuote?.amount
      || (shared && this.returning && sharedMintAvail !== null ? String(Math.min(sharedMintAvail, Number(payment.amount))) : payment.amount)
    // Making the payment is not finishing an older one.
    const existing = this.busy ? this.resumed : !!(existingLocal || existingShared)
    const finish = this.returning ? 'Finish sending it back' : 'Finish paying'
    const amountOf = (item: {amount: string; mint?: string}) => this.preferred(item.amount, item.mint || state.selectedMint)
    const takenBack = (item: {type: string; state: string}) => item.type === 'send' && item.state === 'cancelled'
    const never = new Set(unfinishedPayments().filter(({name}) => !paymentMoving(name)).map(({name}) => name))
    /** A payment for an order that nobody has got yet. */
    const undelivered = (item: {id: string; type: string; state: string}) => item.type === 'send' && item.state === 'complete' && never.has(item.id)
    const inUse = Number(state.mints?.find(mint => mint.url === state.selectedMint)?.reserved ?? 0), outgoing = (state.pending || []).filter(item => item.type !== 'receive' && item.type !== 'mint' && (!item.mint || item.mint === state.selectedMint))
    const aside = outgoing.length ? inUse - outgoing.reduce((all, item) => all + Number(item.amount), 0) : 0
    const orderTitle = (item: {id: string}) => this.options.order?.(orderOf(item.id))?.items.map(line => line.title).join(', ') ?? ''
    return {
      shared,
      hasShared: Boolean(this.sharedHelper),
      ready, locked, rendered,
      passwordHidden: rendered && !state.password,
      balance: converted || sats(state.balance, state.selectedMint),
      estimate: converted ? sats(state.balance, state.selectedMint) : '',
      testMoney: isTestMint(state.selectedMint || ''),
      order: payment ? {
        title: order.items.map(item => item.title).join(', '),
        short, missing: short ? this.reviewedAmount(String(short), payment.mint) : '',
        // Why money is missing that was there a moment ago.
        moved: !!short && !shared && !!state.history?.some(item => item.moved && item.mint === payment.mint && item.createdAt > Date.now() / 1000 - 86400),
        mintUrl: payment.mint,
        amount: this.preferred(settled, payment.mint),
        less: Number(settled) < Number(payment.amount) ? 'They paid ' + this.preferred(payment.amount, payment.mint) + '. Payment fees take the rest.' : '',
        mint: mintName(payment.mint) + (isTestMint(payment.mint) ? ' · Test money' : ''),
        fee: shared
          ? (existingShared
            ? (existingShared.fee && existingShared.fee !== '0' ? 'Fee ' + this.reviewedAmount(existingShared.fee, payment.mint) : '')
            : sharedMintAvail !== null
              ? 'Available at ' + mintName(payment.mint) + ': ' + this.reviewedAmount(String(sharedMintAvail), payment.mint)
              : '')
          : (existingLocal
            ? 'Fee ' + this.reviewedAmount(existingLocal.fee, payment.mint)
            : this.paymentQuote ? 'Fee up to ' + this.reviewedAmount(this.paymentQuote.fee, payment.mint) : ''),
        action: shared
          ? (existing ? finish : (this.returning ? 'Send back ' : 'Pay ') + this.preferred(settled, payment.mint))
          : (existing ? finish : this.paymentQuote ? (this.returning ? 'Send back ' : 'Pay ') + this.preferred(settled, payment.mint) : 'Review payment'),
        returning: this.returning,
        unfinished: existing ? (this.returning ? 'This isn’t finished yet. Finish it here: it is sent only once.' : 'Your payment isn’t finished yet. Finish it here: you only pay once.') : '',
        warning: this.paymentWarning?.(order) ?? '',
        changed: this.paymentChanged,
      } : undefined,
      mints: (state.mints || []).map(mint => ({url: mint.url, label: mintName(mint.url) + (isTestMint(mint.url) ? ' · Test money' : '') + (mint.supported === false ? ' · Unavailable' : '')})),
      selectedMint: state.selectedMint || '',
      notices: (state.mints || []).filter(mint => Number(mint.balance) > 0 && this.closedMints[mint.url]).map(mint => this.closedMints[mint.url]),
      status: shared
        ? (this.busy ? 'Working…' : '')
        : (state.reviewRequired ? 'Refresh to check this restored wallet before spending.' : state.busy || this.busy ? 'Working…' : ''),
      // Coins come in fixed sizes, so a larger one can be in use for a small payment.
      aside: aside > 0 ? this.preferred(String(aside), state.selectedMint) + ' more is set aside until that is settled.' : '',
      pending: (state.pending || []).map(item => ({
        item, label: (item.escrow ? escrowLabels[item.escrow] + ' · ' : '') + amountOf(item) + ' · Pending',
        reclaim: !item.escrow && item.canReclaim,
      })),
      // Money of an order that went to the other side was never on its way here.
      history: (state.history || []).filter(item => !(item.escrow && item.type === 'receive' && item.state === 'cancelled')).slice(0, 40).map(item => ({
        item,
        label: escrowLabels[item.escrow] || (item.moved ? 'Used on another device or in another app' : takenBack(item) ? 'Taken back' : undelivered(item) ? 'Payment that never arrived' : item.type === 'receive' && item.state === 'cancelled' ? 'Not received' : typeLabels[item.type]) || 'Transfer',
        detail: (new Date(item.createdAt > 1e12 ? item.createdAt : item.createdAt * 1000).toLocaleDateString(undefined, {month: 'short', day: 'numeric'}) + ' · ' + (takenBack(item) ? Number(item.back) < Number(item.amount) ? 'You sent ' + amountOf(item) + '. Fees took the rest.' : '' : item.type === 'receive' && item.state === 'cancelled' ? 'Already taken' : undelivered(item) ? [orderTitle(item), 'Still yours'].filter(Boolean).join(' · ') : item.collected ? 'Collected' : item.state === 'complete' ? '' : item.state[0].toUpperCase() + item.state.slice(1))).replace(/ · $/, ''),
        amount: (item.type === 'receive' && item.state === 'cancelled' || takenBack(item) ? '' : ['send', 'lightning', 'melt'].includes(item.type) ? '−' : '+') + amountOf({mint: item.mint, amount: item.back ?? item.amount}),
        // Whoever locked the money paid for moving it too, so nothing is missing here.
        fee: item.fee && item.fee !== '0' && item.state !== 'cancelled' && !(item.escrow && item.type === 'receive') ? 'Fee ' + this.reviewedAmount(item.fee, item.mint) : '',
        showToken: !item.escrow && item.type === 'send' && item.state === 'complete' && !item.collected && !!client?.getToken,
        reclaim: !item.escrow && item.canReclaim && !!client?.previewReclaimToken,
        share: !!onShare && !isTestMint(item.mint || state.selectedMint || '') && ['lightning', 'melt'].includes(item.type) && item.state === 'complete',
      })),
      invoices: (state.invoices || []).filter(item => item.state !== 'ISSUED').slice(-8).reverse().map(item => ({item, label: 'Invoice · ' + amountOf(item) + ' · ' + invoiceLabel(item.state)})),
      invoice: this.currentInvoice(),
      invoiceLabel: invoiceLabel(this.currentInvoice()?.state ?? ''),
      // The amount is known already, so its code is all there is to see until that runs out.
      invoiceMade: !!this.adding && this.invoiceShown && !(Number(this.currentInvoice()?.expiresAt) < Date.now() / 1000),
      disabled: this.busy || (!shared && !!state.busy),
    }
  })

  /** Re-read the snapshot and apply the side effects the old render() had. */
  render() {
    if (this.useShared) {
      this.previewNotice = false
      if (!this.embedUrl && this.sharedHelper) {
        this.sharedTheme = resolveMarketTheme()
        this.embedUrl = this.sharedHelper.getEmbedUrl({theme: this.sharedTheme})
      }
      this.version++
      return
    }
    const state = this.wallet, ready = state.status === 'ready'
    this.enableIntro = isTestMint(this.enableMint) ? 'Try it with test money. It has no value.' : 'Send and receive bitcoin.'
    if (!ready) {
      this.tokenText = ''; this.tokenShown = false; this.receiveText = ''; this.payInvoice = ''; this.payingInvoice = ''
      if (!this.busy) this.receiveToken = ''
      this.sendQuote = null; this.sendPreviewShown = false; this.receivePreviewShown = false
      this.reclaimQuote = undefined; this.reclaimShown = false
    }
    this.previewNotice = false
    if (!this.invoiceId) this.invoiceId = state.invoices?.findLast(item => item.state !== 'ISSUED')?.id
    const invoice = this.currentInvoice()
    const invoiceOpen = invoice && !['issued', 'paid', 'expired'].includes(invoice.state.toLowerCase()) && (!invoice.expiresAt || invoice.expiresAt > Date.now() / 1000)
    const request = invoiceOpen && !isTestMint(invoice.mint) ? invoice.request : ''
    if (request !== this.presentedInvoice) {
      this.presentedInvoice = request
      const presentation = request ? lightningPresentation(request) : undefined
      this.invoicePresented = !!presentation; this.invoiceImage = presentation?.image || ''; this.invoiceUri = presentation?.uri || ''
    }
    this.invoiceShown = !!invoice && invoice.state.toUpperCase() !== 'ISSUED'
    if (this.adding && invoice?.state.toUpperCase() === 'ISSUED') queueMicrotask(() => { if (this.adding && this.invoiceId === invoice.id && !this.busy) this.finishAdding() })
    this.syncPollTimer()
    this.version++
    if (ready) this.takePending()
  }

  /** A code from a message goes on as soon as the wallet is open. */
  private takePending() {
    if (!this.pendingToken || this.busy || !this.dialog.open) return
    const token = this.pendingToken; this.pendingToken = ''
    this.receiveShown = true; this.sendShown = false; this.setReceiveMode('cashu')
    void this.takeCode(token)
  }

  async run(task: () => unknown) {
    if (this.busy) return
    const revision = this.walletRevision
    this.busy = true; this.errorText = ''; this.statusNote = ''; this.render()
    const work = (async () => {
      try { return await task() } catch (cause) { if (revision === this.walletRevision && this.dialog.open) this.error(cause) } finally { this.busy = false; this.render(); this.followOrder() }
    })()
    this.running = work
    return work
  }

  async load() {
    if (!this.loading) this.loading = (async () => {
      const module = await (this.options.loadClient ?? (() => import('../wallet/client.ts')))()
      this.enableMint = this.paymentOrder?.payment?.mint || this.developerMint || module.DEFAULT_MINT
      this.enableReadOnly = true; this.addMintHidden = true
      this.client = module.createCashuWallet({newKey: async () => { const own = await this.ownSeed(); return own && {seed: own.seed, escrowRoot: (await import('../wallet/escrow.ts')).escrowRoot(own.first)} }, allowedMints: this.supportedMints, developerMint: this.developerMint, onChange: value => { this.wallet = value; this.render() }})
      await this.client.restore(); this.wallet = this.client.state(); this.render()
      void this.claimInvoices()
      const returned = () => { if (document.visibilityState === 'visible' && this.client) void (this.client.state().status === 'disabled' ? this.client.restore() : this.client.reload()).then(() => this.claimInvoices()).catch(() => {}) }
      document.addEventListener('visibilitychange', returned); window.addEventListener('focus', returned)
    })()
    try { await this.loading } catch (cause) { this.loading = null; this.error(cause) }
  }

  /** People often pay a top-up from another app; collect whatever was paid while this page was away. */
  private claimInvoices(): Promise<void> {
    return this.claiming ??= (async () => {
      if (this.client?.state().status !== 'ready') return
      const recent = Date.now() / 1000 - 86400
      for (const invoice of (this.client.state().invoices ?? []).filter(item => !['ISSUED', 'EXPIRED'].includes(item.state.toUpperCase()) && (!item.expiresAt || item.expiresAt > recent)).slice(-5))
        await this.client.checkInvoice(invoice.id).catch(() => {})
    })().finally(() => { this.claiming = undefined })
  }

  private async checkLegacyLocalVault() {
    if (this.legacyChecked) return
    this.legacyChecked = true
    const detector = this.options.hasLegacyLocalVault ?? detectLegacyLocalVault
    try {
      this.legacyLocalExists = await detector()
    } catch {
      this.legacyLocalExists = false
    }
  }

  async refreshSharedSnapshot() {
    if (!this.sharedHelper) return
    try {
      const walletId = this.sharedHelper.getSelectedWalletId()
      this.sharedSnapshot = await this.sharedHelper.getClient().getSnapshot(walletId)
      this.version++
    } catch {
      // Embedded wallet iframe still displays live state; keep snapshot optional.
    }
  }

  handleEmbedMessage(event: MessageEvent) {
    if (!this.sharedHelper) return
    const nextWalletId = handleSharedWalletEmbedMessage(event, this.sharedHelper)
    if (nextWalletId && this.dialog.open && (this.paymentOrder || this.receiveShown)) {
      void this.refreshSharedSnapshot()
    }
  }

  syncTheme(): 'dark' | 'light' {
    const next = resolveMarketTheme()
    this.sharedTheme = next
    return next
  }

  async switchToLegacyLocal() {
    this.showLegacyLocal = true
    this.errorText = ''
    await this.load()
    this.render()
  }

  switchToShared() {
    if (!this.sharedHelper) return
    this.showLegacyLocal = false
    this.errorText = ''
    this.render()
  }

  showToken(result, revision = this.walletRevision) {
    if (!this.dialog.open || this.wallet.status !== 'ready' || revision !== this.walletRevision) return
    const token = typeof result === 'string' ? result : result?.token
    if (!token) throw new Error('This token is not available.')
    this.tokenText = token; this.tokenShown = true; this.tokenCollected = false; this.copyByHand = false
    this.watchCode(token)
  }
  /** Whoever shows a code to somebody next to them sees that it worked. */
  private watchCode(token: string) {
    clearInterval(this.codeTimer)
    let left = CODE_LOOKS
    const stop = () => clearInterval(this.codeTimer)
    this.codeTimer = setInterval(async () => {
      if (!this.dialog.open || !this.tokenShown || this.tokenText !== token || !left--) return stop()
      if (document.visibilityState === 'hidden') { left++; return }
      const used = this.options.isCodeUsed ?? (await import('../wallet/sdk.ts')).codeUsed
      if (!await used(token).catch(() => false) || this.tokenText !== token) return
      stop(); this.tokenCollected = true
      // Its row no longer offers to take the money back.
      void this.client.checkSent().catch(() => {})
    }, CODE_LOOK)
  }

  async shareMessage(text: string) {
    const share = this.options.onShareMessage
    if (!share || !this.dialog.open || this.wallet.status !== 'ready') return
    try { await share(text); this.dialog.hide() } catch (cause) { this.error(cause) }
  }

  async open(add?: AddMoney) {
    this.adding = undefined; this.topUp = undefined; this.topUpShown = false; this.statusNote = ''
    if (!this.dialog.open) this.dialog.showModal()
    if (this.options.isPreview()) { this.previewNotice = true; this.statusNote = PREVIEW_NOTICE; return }
    if (this.useShared) {
      this.sharedTheme = resolveMarketTheme()
      if (!this.embedUrl && this.sharedHelper) {
        this.embedUrl = this.sharedHelper.getEmbedUrl({theme: this.sharedTheme})
      }
      this.render()
      void this.checkLegacyLocalVault()
      if (this.paymentOrder) void this.refreshSharedSnapshot()
      if (add) this.addMoney(add)
      return
    }
    await this.load(); this.render()
    void this.learnBalanceMints()
    // Payments collected long ago are not offered back any more.
    if (!add && !this.paymentOrder && this.wallet.status === 'ready') void this.client.checkSent().catch(() => {})
    if (add) await this.addMoney(add)
  }

  /** Opens the way to add money with the right amount filled in. */
  async addMoney(add: AddMoney) {
    if (!this.useShared) {
      await this.startWallet(add.mint)
      if (this.wallet.status === 'ready') await this.run(async () => {
        if (!this.wallet.mints.some(mint => mint.url === add.mint)) await this.client.addMint(add.mint)
        await this.client.selectMint(add.mint)
      })
      else this.enableMint = add.mint
      this.invoiceId = undefined; this.invoiceAmount = String(add.sats)
      this.sendShown = false; this.receiveShown = true; this.setReceiveMode('lightning')
    }
    this.adding = add; this.topUp = undefined; this.render()
    // A mint this app doesn’t know gets money only after the person has seen its name.
    if (!this.supportedMints.includes(normalizeMintUrl(add.mint))) return
    if (this.useShared) await this.createTopUp()
    else if (this.wallet.status === 'ready' && !this.errorText) await this.createInvoice()
  }

  get topUpMint(): string {
    return normalizeMintUrl(this.adding?.mint ?? this.developerMint ?? PAYMENT_MINTS.find(mint => !(mint in this.closedMints)) ?? this.supportedMints[0])
  }

  /** Checks closing notices only for mints where the local wallet actually holds funds. */
  private async learnBalanceMints() {
    if (this.developerMint) return
    const held = (this.wallet.mints ?? []).filter(mint => Number(mint.balance) > 0 && !isTestMint(mint.url)).map(mint => mint.url)
    if (!held.length) return
    const states = await Promise.all(held.map(mint => mintStatus(mint)))
    const next = {...this.closedMints}
    held.forEach((mint, index) => { if (states[index].open) delete next[mint]; else next[mint] = states[index].notice })
    this.closedMints = next
    this.version++
  }
  /** Services that hold money close now and then, so the app asks before anyone pays into one. */
  private async learnMints(target?: string) {
    if (this.developerMint) return
    if (target) {
      const normalized = normalizeMintUrl(target)
      if (isTestMint(normalized)) return
      const status = await mintStatus(normalized)
      const next = {...this.closedMints}
      if (status.open) delete next[normalized]
      else next[normalized] = status.notice
      this.closedMints = next
      this.version++
      return
    }
    // Check in priority order and short-circuit once the first open mint responds.
    const {mint: open, closed} = await firstOpenMint(PAYMENT_MINTS)
    const next = {...this.closedMints, ...closed}
    if (open) delete next[open]
    this.closedMints = next
    this.version++
  }
  private async insistOpen(mint: string) {
    const normalized = normalizeMintUrl(mint)
    await this.learnMints(normalized)
    this.refuseClosed(normalized)
  }
  private refuseClosed(mint: string) {
    if (mint in this.closedMints) throw new Error('You can’t add money here right now. ' + (this.closedMints[mint] || 'Try again later.'))
  }

  showTopUp() {
    this.topUpShown = true; this.topUp = undefined; this.topUpAmount = ''; this.errorText = ''; this.statusNote = ''
    this.syncPollTimer()
    if (!this.adding) void this.learnMints() // The page names who will hold the money.
  }

  /** Asks the shared wallet for a code that any bitcoin wallet can pay. */
  createTopUp() {
    return this.run(async () => {
      const shared = this.sharedHelper, revision = this.walletRevision, adding = this.adding, sats = adding?.sats ?? Number(this.topUpAmount)
      if (!shared) return
      if (!Number.isSafeInteger(sats) || sats < 1) throw new Error('Enter how much to add, in whole sats.')
      await this.learnMints(adding?.mint)
      const walletId = shared.getSelectedWalletId()
      const ask = async (mint: string) => {
        // The wallet makes codes only for mints it knows, and a new wallet knows none. The page names the mint.
        await shared.getClient().addMint(mint, walletId)
        return shared.getClient().createMintInvoice(mint, sats, walletId)
      }
      let mint = '', made: Awaited<ReturnType<typeof ask>> | undefined
      while (!made) {
        mint = validateSharedMintUrl(this.topUpMint, this.developerMint)
        this.refuseClosed(mint)
        // A mint can describe itself and still refuse the rest, so the next one gets its turn.
        made = await ask(mint).catch(error => {
          if (this.developerMint) throw error
          console.warn('Payment service refused:', mint, error)
          mintRefused(mint)
          this.closedMints = {...this.closedMints, [mint]: ''}
          return undefined
        })
        if (!made && !adding && !this.developerMint) {
          const remaining = PAYMENT_MINTS.filter(url => !(url in this.closedMints))
          if (remaining.length) {
            const {mint: open, closed} = await firstOpenMint(remaining)
            const next = {...this.closedMints, ...closed}
            if (open) delete next[open]
            this.closedMints = next
          }
        }
      }
      const topUp = {operationId: made.operationId, walletId, mint, sats, expiresAt: made.expiresAt ?? 0, request: made.invoice}
      // People often pay from another app, so the money is collected even if this page is gone by then.
      this.getPendingStorage()?.setItem(TOP_UP_KEY, JSON.stringify(topUp))
      if (!this.dialog.open || revision !== this.walletRevision || adding !== this.adding) return
      const code = lightningPresentation(made.invoice)
      this.copied = false
      this.topUp = {...topUp, image: code?.image ?? '', uri: code?.uri ?? ''}
      this.syncPollTimer()
    })
  }

  copyTopUp() {
    const request = this.topUp?.request
    if (request) void navigator.clipboard.writeText(request).then(() => { this.copied = true }).catch(() => this.error(new Error('Copying didn’t work. Scan the code instead.')))
  }

  /** The latest code somebody may still pay, or has paid while this page was away. */
  private savedTopUp(): TopUp | undefined {
    try { return JSON.parse(this.getPendingStorage()?.getItem(TOP_UP_KEY) ?? 'null') ?? undefined } catch { return undefined }
  }

  /** Collects a paid top-up into the shared wallet. True once the money is there. */
  private async claimTopUp(topUp = this.savedTopUp()): Promise<boolean> {
    if (!this.sharedHelper || !topUp?.operationId) return false
    const {state} = await this.sharedHelper.getClient().refreshMint(topUp.operationId, topUp.walletId)
    const over = state === 'finalized' || state === 'failed' || !!topUp.expiresAt && topUp.expiresAt < Date.now() / 1000 - 86400
    if (over && this.savedTopUp()?.operationId === topUp.operationId) this.getPendingStorage()?.removeItem(TOP_UP_KEY)
    return state === 'finalized'
  }

  private async pollTopUp() {
    const topUp = this.topUp
    if (!topUp || topUp.expired || !this.dialog.open || this.busy || this.polling) return
    this.polling = true
    try {
      const arrived = await this.claimTopUp(topUp)
      if (this.topUp !== topUp || !this.dialog.open) return
      if (arrived) {
        this.topUp = undefined; this.topUpShown = false; this.syncPollTimer()
        if (this.adding) this.finishAdding()
        else { this.statusNote = 'Money received'; void this.refreshSharedSnapshot() }
      } else if (topUp.expiresAt && topUp.expiresAt < Date.now() / 1000) { this.topUp = {...topUp, expired: true}; this.syncPollTimer() }
    } catch { /* The next check tries again. */ } finally { this.polling = false }
  }

  /** The money is there, or the person wants to go back: carry on with the payment. */
  finishAdding() {
    const then = this.adding?.then
    this.adding = undefined; this.topUp = undefined; this.receiveShown = false; this.invoiceId = undefined; this.invoiceAmount = ''
    if (this.paymentOrder) { this.render(); void (this.useShared ? this.refreshSharedSnapshot() : this.quoteOrder()) }
    else { this.dialog.hide(); then?.() }
  }

  private async inspectSharedToken(token: string, revision: number) {
    const shared = this.sharedHelper
    if (!shared) return
    await this.run(async () => {
      const preview = await shared.getClient().inspectToken(token, shared.getSelectedWalletId())
      if (!this.dialog.open || revision !== this.walletRevision || this.receiveToken !== token) return
      validateSharedMintUrl(preview.mintUrl, this.developerMint)
      this.sharedReceivePreview = preview
      const amountText = preview.amountBits !== undefined
        ? this.reviewedAmount(String(preview.amountBits), preview.mintUrl)
        : 'Payment code'
      const mintLabel = mintName(preview.mintUrl) + (isTestMint(preview.mintUrl) ? ' · Test money' : '')
      this.receiveSummary = 'Receive ' + amountText + ' · ' + mintLabel
        + (this.knows(preview) ? '' : ' · You don’t know this service yet')
      this.receiveConfirmHidden = false
      this.receiveConfirmLabel = this.knows(preview) ? 'Receive' : 'Trust it and receive'
      this.receivePreviewShown = true
    })
    // There is nothing to decide when we know who keeps the money.
    if (this.sharedReceivePreview && this.receiveToken === token && revision === this.walletRevision && this.knows(this.sharedReceivePreview)) await this.confirmReceive()
  }
  private knows(preview: SharedWalletTokenPreview) { return preview.trusted || this.supportedMints.includes(normalizeMintUrl(preview.mintUrl)) }

  async openToken(token: string, onReceived?: () => void, orderId?: string) {
    this.walletRevision++; this.receivedDone = onReceived; this.receivedOrder = orderId; this.paymentOrder = undefined; this.paymentQuote = undefined
    if (this.options.isPreview()) throw new Error(PREVIEW_NOTICE)
    if (typeof token !== 'string' || token.length > 16000 || !/^cashu[AB][A-Za-z0-9_-]+={0,2}$/.test(token)) throw new Error('This payment code is not valid.')
    const revision = this.walletRevision
    if (this.useShared) {
      this.receiveToken = token; this.sharedReceivePreview = null
      this.receivePreviewShown = false; this.receiveShown = true; this.errorText = ''
      await this.open()
      if (revision !== this.walletRevision || !this.dialog.open) return
      await this.inspectSharedToken(token, revision)
      return
    }
    this.pendingToken = token
    await this.open(); if (revision !== this.walletRevision || !this.dialog.open) return
    // A first payment opens the wallet it goes into.
    if (this.wallet.status === 'disabled') this.takePending()
  }

  dismissSharedReceive() {
    this.receiveToken = ''; this.sharedReceivePreview = null
    this.receivePreviewShown = false; this.receiveShown = false; this.receivedDone = undefined; this.errorText = ''
  }

  /** Pays for an order, or sends the money for a cancelled one back. `round` tells a new payment from another try at the same one. */
  async payOrder(order: OrderView, send: (token: string) => Promise<void>, onDone: () => void, {returning = false, round = 0, finish = false, warning = undefined as ((order: OrderView) => string) | undefined} = {}) {
    if (order.escrowTradeId || !order.payment || (returning ? order.status !== 'cancelled' : order.payment.status !== 'requested')) return
    this.returning = returning; this.paymentRound = round; this.paymentWarning = warning; this.paymentChanged = ''
    this.walletRevision++; this.paymentOrder = order; this.paymentQuote = undefined; this.paymentSend = send; this.paymentDone = onDone; this.receivedDone = undefined
    this.receiveShown = false; this.receiveToken = ''; this.sharedReceivePreview = null; this.receivePreviewShown = false
    const revision = this.walletRevision
    await this.open()
    // A payment whose page was left may still be on its way, even this one.
    await this.running
    if (revision !== this.walletRevision || !this.dialog.open) return
    this.enableMint = order.payment.mint; this.render()
    if (!await this.startWallet(order.payment.mint) || revision !== this.walletRevision || !this.dialog.open) return
    void this.quoteOrder().then(() => {
      // Its amount and fee were seen when it was started, so finishing it takes no second press.
      if (finish && revision === this.walletRevision && this.dialog.open && !this.busy && !this.errorText && this.startedBefore(order)) return this.payCurrentOrder()
    })
  }

  /** Whether the wallet has the money for this order ready to go, from an earlier try. */
  private startedBefore(order: OrderView) {
    const id = this.paymentId(order)
    return this.useShared ? !!this.getPendingOrderToken(id) : !!this.wallet.history?.some(item => item.id === id)
  }

  /** A first payment opens this browser's wallet by itself: there is nothing to choose, because the order says where it is paid. */
  private async startWallet(mint: string): Promise<boolean> {
    if (this.useShared || this.wallet.status !== 'disabled') return true
    await this.run(async () => {
      if (!this.supportedMints.includes(normalizeMintUrl(mint))) throw new Error('This wallet can’t use this service.')
      await this.client.enable({mintUrl: mint}); this.wallet = this.client.state()
    })
    return this.wallet.status !== 'disabled'
  }

  /** Whether an amount settles this order. Money sent back may be a little less, because of payment fees. */
  private settles(amount: string, payment: {amount: string}) {
    return amount === payment.amount || this.returning && Number(amount) < Number(payment.amount) && Number(amount) >= leastRefund(Number(payment.amount))
  }

  private paymentId(order: OrderView) {
    const name = paymentName(order, {returning: this.returning, round: this.paymentRound})
    return this.useShared ? name : openName(name, id => !!this.wallet.history?.some(item => item.id === id && item.state === 'cancelled'))
  }

  /** Shows the fee straight away, so paying takes one tap. */
  private async quoteOrder() {
    const order = this.paymentOrder, payment = order?.payment
    if (!payment) return
    // What was sent for this order before, and never arrived, is there to pay with again.
    const due = paymentName(order, {returning: this.returning, round: this.paymentRound}), earlier = unfinishedFor(order.id).filter(({name}) => !samePayment(name, due))
    if (earlier.length) {
      await this.run(() => this.bringBack(order.id, earlier).catch(() => {}))
      if (this.useShared) await this.refreshSharedSnapshot()
      if (this.paymentOrder !== order || !this.dialog.open) return
    }
    if (this.useShared || this.wallet.status !== 'ready' || this.paymentQuote) return
    if (this.wallet.history?.some(item => item.id === this.paymentId(order))) return
    await this.payCurrentOrder()
  }

  /** The other person can change or close an order while somebody is about to pay for it. True when what is on screen no longer holds. */
  followOrder(): boolean {
    const shown = this.paymentOrder, now = shown && this.options.order?.(shown.id), payment = now?.payment
    if (!shown?.payment || !now || this.busy || !this.dialog.open) return false
    if (this.options.paidAlready?.(now)) { this.backToOrder(); return true }
    if (this.returning) return false
    // Money that was on its way and is not wanted any more: the order offers to take it back, and so does paying the new amount.
    if (now.status === 'cancelled' || now.escrowTradeId || !payment || payment.status !== 'requested') { this.backToOrder(); return true }
    if (payment.amount === shown.payment.amount && payment.mint === shown.payment.mint) return false
    this.walletRevision++; this.paymentOrder = now; this.paymentQuote = undefined
    this.paymentChanged = `The amount changed from ${this.preferred(shown.payment.amount, shown.payment.mint)} to ${this.preferred(payment.amount, payment.mint)}.`
    this.render(); void this.quoteOrder()
    return true
  }

  /** Whether an order still waits for what is about to go out. Somebody may have cancelled it or changed the amount, or left this profile. */
  private stillDue(order: OrderView, returning: boolean) {
    if (!this.options.order) return true
    const now = this.options.order(order.id), payment = now?.payment
    if (!now || this.options.paidAlready?.(now) || now.escrowTradeId || payment?.mint !== order.payment?.mint || payment?.amount !== order.payment?.amount) return false
    return returning ? now.status === 'cancelled' : now.status !== 'cancelled' && payment?.status === 'requested'
  }

  /** Brings back payments for an order that were started here and never reached the other person. Tells how that went. */
  async bringBack(orderId: string, payments = unfinishedFor(orderId)): Promise<string> {
    if (this.options.isPreview()) throw new Error(PREVIEW_NOTICE)
    await this.load()
    let said = 'The money is in your wallet'
    for (const payment of payments) said = await this.bringOneBack(payment) || said
    return said
  }

  private async bringOneBack({name, mint, amount}: Unfinished): Promise<string> {
    const over = <T>(value: T) => { paymentOver(name); return value }
    const back = async (token: string, task: () => Promise<unknown>) => {
      await this.moving(token, task).catch(cause => {
        const text = cause instanceof Error ? cause.message : ''
        // Used or not, nothing is left to bring back.
        if (text === MONEY_GONE) { this.clearPendingOrderToken(name); over('') }
        if (text !== MONEY_HERE) throw cause
      })
      this.clearPendingOrderToken(name)
      return over('The money is back in your wallet')
    }
    const saved = this.getPendingOrderToken(name), shared = this.sharedHelper
    if (saved && shared) {
      const done = await back(saved.token, () => shared.getClient().receiveToken(saved.token, true, shared.getSelectedWalletId()))
      void this.refreshSharedSnapshot(); return done
    }
    const client = this.client, {status} = client.state()
    if (status === 'locked') throw new Error('Unlock your wallet first, then take the money back.')
    const sent = status === 'ready' ? client.state().history?.find((item: HistoryItem) => item.id === name && item.type === 'send') : undefined
    if (sent && sent.state !== 'cancelled') {
      if (sent.state !== 'complete') try {
        if (!(await client.recover(name))?.token) throw new Error(WORKING)
      } catch (cause) {
        if (isMoved(cause)) return over(MOVED)
        if (isHeld(cause) && await client.setAside(name)) return over('The payment service still holds this money. It comes back to your wallet once the service lets go of it')
        throw cause
      }
      const token = await client.getToken(name)
      const done = await back(token, async () => client.reclaimToken(name, {maxFee: (await client.previewReclaimToken(name)).fee}))
      this.wallet = client.state(); return done
    }
    if (shared && !sent) {
      await this.refreshSharedSnapshot()
      // Its answer never came, so only the wallet itself knows which one it is.
      if (this.sharedSnapshot?.history?.some(item => item.kind === 'send' && item.state === 'pending' && item.mintUrl === mint && String(item.amountBits) === amount)) return 'Open your wallet and choose “Take back” next to this payment'
    }
    return over('')
  }

  /** Receives a payment for an order without leaving it, and tells how much it was. Trying again finishes the same payment. */
  async collect(token: string, order: OrderView): Promise<string> {
    if (this.options.isPreview()) throw new Error(PREVIEW_NOTICE)
    const payment = order.payment
    if (!payment || order.escrowTradeId) throw new Error('This order has no payment to collect.')
    const {getTokenMetadata} = await import('@cashu/cashu-ts')
    const info = getTokenMetadata(token), mint = payment.mint.replace(/\/+$/, '')
    if (info.unit !== 'sat' || info.mint.replace(/\/+$/, '') !== mint || BigInt(info.amount.toString()) < BigInt(order.status === 'cancelled' ? leastRefund(Number(payment.amount)) : payment.amount)) throw new Error('This payment is different from what you asked for. Check it under Payment details.')
    await this.load()
    if (this.useShared) {
      await this.moving(token, () => this.sharedHelper.getClient().receiveToken(token, true, this.sharedHelper.getSelectedWalletId()), order.id)
      void this.refreshSharedSnapshot(); return info.amount.toString()
    }
    if (this.client.state().status === 'disabled') await this.client.enable({mintUrl: mint})
    if (this.client.state().status !== 'ready') throw new Error('Unlock your wallet first, then collect the payment.')
    if (!this.client.state().mints?.some(item => item.url === mint)) await this.client.addMint(mint)
    // A payment that was taken back can be followed by another.
    const operationId = 'order-collect:' + order.id + ':' + await codeId(token)
    await this.moving(token, () => this.client.receive(token, {operationId}), order.id)
    this.wallet = this.client.state()
    return info.amount.toString()
  }

  /** Asks where money for an order is, in case the buyer took it back or it was collected elsewhere. Saying nothing is fine: collecting it still tells. */
  async lookFor(token: string, orderId?: string) {
    if (this.options.isPreview()) return
    if (!await this.codeWasUsed(token)) return
    // It may have been used here: the answer can get lost while the money comes in.
    const came = await this.cameHere(token).catch(() => undefined)
    if (came !== undefined) await this.options.onMoney?.(token, came === false ? 'gone' : 'kept', came || undefined, orderId)
  }

  private async codeWasUsed(token: string): Promise<boolean> {
    const used = this.options.isCodeUsed ?? (await import('../wallet/sdk.ts')).codeUsed
    return used(token).catch(() => false)
  }

  /** The amount a used code brought into this person's wallets (empty when only that is unknown), `false` when somebody else has it, nothing while that can't be told. */
  private async cameHere(token: string): Promise<string | false | undefined> {
    await this.load()
    const {status} = this.client.state(), here = status === 'ready' ? await this.client.received(token) : status === 'disabled' ? false : undefined
    this.wallet = this.client.state()
    if (here !== false || !this.sharedHelper) return here
    const shared = this.sharedHelper, preview = await shared.getClient().inspectToken(token, shared.getSelectedWalletId()) as SharedCode
    // Without an answer from the wallet nothing is said, and collecting the code still tells.
    return preview.received === null ? false : preview.received?.state === 'finalized' ? String(preview.received.amountBits ?? '') : undefined
  }

  /** Brings back money sent for an order, while nobody has collected it. */
  async takeBack(token: string, order: OrderView) {
    await this.load()
    if (!this.useShared) {
      const {status} = this.client.state()
      if (status === 'locked') throw new Error('Unlock your wallet first, then take the money back.')
      // Paid from another device: this one has no wallet yet, and collecting the code below opens one.
      const sentHere = status === 'ready' && await this.moving(token, () => this.client.takeBack(token))
      if (sentHere) { this.wallet = this.client.state(); return }
    }
    // Collecting an own code brings its money back too, also when another wallet of theirs sent it.
    await this.collect(token, order)
  }

  backToOrder() { const done = this.paymentDone; this.dialog.hide(); done?.() }

  payCurrentOrder() {
    // Never pays an amount that no longer holds. The new one is on screen now.
    if (this.followOrder()) return
    if (!this.busy && this.paymentOrder) this.resumed = this.startedBefore(this.paymentOrder)
    if (this.useShared) {
      return this.run(async () => {
        const shared = this.sharedHelper, order = this.paymentOrder, payment = order?.payment, send = this.paymentSend, done = this.paymentDone, revision = this.walletRevision
        const active = () => this.dialog.open && revision === this.walletRevision && this.paymentOrder === order && this.useShared, returning = this.returning
        if (!shared || !payment || !send || !active()) return
        const mintUrl = validateSharedMintUrl(payment.mint, this.developerMint)
        const operationId = this.paymentId(order)
        let saved = this.getPendingOrderToken(operationId)
        // Its money may have been taken back in the wallet since. Then nobody has it, and this is a new payment.
        if (saved && await this.codeWasUsed(saved.token) && typeof await this.cameHere(saved.token).catch(() => undefined) === 'string') {
          this.clearPendingOrderToken(operationId); paymentOver(operationId); saved = undefined
        }
        if (!active()) return
        const paid = await carrying(operationId, async () => {
          if (saved) {
            if (normalizeMintUrl(saved.mint) !== mintUrl || !this.settles(saved.amount, payment)) {
              throw new Error('Saved payment does not match this order.')
            }
          } else {
            // A refund goes out with what is there: fees may have taken a little of it.
            const all = Number(payment.amount), available = this.returning ? this.sharedMintBalance(payment.mint) ?? all : all
            let amountBits = available < all && available >= leastRefund(all) ? available : all
            if (!Number.isSafeInteger(amountBits) || amountBits < 1) {
              throw new Error('Enter a valid amount of sats.')
            }
            paymentStarted(operationId, {mint: mintUrl, amount: String(amountBits)})
            const pay = () => shared.getClient().sendToken({
              walletId: shared.getSelectedWalletId(),
              mintUrl,
              amountBits,
              memo: order.items[0]?.title ? 'Iris Market: ' + order.items[0].title : undefined,
              purpose: 'interactive',
            })
            let result
            for (;;) try { result = await pay(); break } catch (cause) {
              // The fee has to fit too. Only a refund may shrink for it, and nothing has gone out yet.
              if (!returning || amountBits <= leastRefund(all) || amountBits <= available - 12 || !/insufficient|not enough/i.test(String(cause?.message ?? cause))) { if (!cause?.paymentStarted) paymentOver(operationId); throw cause }
              amountBits--
            }
            saved = {
              mint: mintUrl,
              amount: String(amountBits),
              fee: String(result.feeBits ?? 0),
              token: result.token,
              createdAt: Date.now(),
            }
            this.setPendingOrderToken(operationId, saved)
          }
          return this.deliver(order, operationId, saved.token, send, returning)
        })
        void this.refreshSharedSnapshot(); if (paid) this.closePaid(order, done)
      })
    }
    return this.run(async () => {
      const client = this.client, order = this.paymentOrder, payment = order?.payment, send = this.paymentSend, done = this.paymentDone, revision = this.walletRevision
      const active = () => this.dialog.open && revision === this.walletRevision && this.paymentOrder === order && this.wallet.status === 'ready', returning = this.returning
      if (!payment || !send || !active()) return
      if (!this.supportedMints.includes(payment.mint)) throw new Error('This wallet can’t pay through ' + mintName(payment.mint) + '. Ask for another way to pay.')
      const operationId = this.paymentId(order)
      const previous = this.wallet.history?.find(item => item.id === operationId)
      let result, paid = false
      if (previous) {
        if (previous.type !== 'send' || previous.mint !== payment.mint || !this.settles(previous.amount, payment)) throw new Error('Saved payment does not match this order.')
        // Used up on another device meanwhile, it never went out, so it starts again with the money that is left.
        result = previous.state === 'complete' ? {token: await client.getToken(operationId)} : await client.recover(operationId).catch(async cause => {
          if (isMoved(cause)) this.statusNote = MOVED
          // Held for long, it makes room for another try with other coins. Its code never went out, so nobody is paid twice.
          else if (isHeld(cause) && await client.setAside(operationId)) this.statusNote = SET_ASIDE
          else throw cause
        })
        if (result && !result.token) throw new Error(WORKING)
        if (!result) this.paymentQuote = undefined
      }
      if (!result) {
        if (!this.wallet.mints.some(mint => mint.url === payment.mint)) await client.addMint(payment.mint)
        if (!active()) return; await client.selectMint(payment.mint); if (!active()) return
        if (!this.paymentQuote) { const quote = this.returning ? await client.previewRefund(Number(payment.amount), leastRefund(Number(payment.amount))) : await client.previewSend(payment.amount); if (active()) this.paymentQuote = quote; return }
        const {amount, fee} = this.paymentQuote
        paymentStarted(operationId, {mint: payment.mint, amount})
        paid = await carrying(operationId, async () => {
          const sent = await client.send({amount, maxFee: fee, idempotencyKey: operationId}).catch(cause => {
            if (!client.state().history?.some(item => item.id === operationId)) paymentOver(operationId)
            if (active()) this.paymentQuote = undefined
            throw cause
          })
          return this.deliver(order, operationId, sent.token, send, returning)
        })
      } else paid = await carrying(operationId, () => this.deliver(order, operationId, result.token, send, returning))
      if (paid) this.closePaid(order, done)
    })
  }

  /** Hands a payment over, also after its page was left: pressing the button was the decision. Not when the order went on without it. */
  private async deliver(order: OrderView, name: string, token: string, send: (token: string) => Promise<void>, returning: boolean): Promise<boolean> {
    if (!this.stillDue(order, returning)) return false
    await send(token); paymentOver(name); this.clearPendingOrderToken(name)
    return true
  }

  /** The order shows what happens next, unless this person is already looking at something else. */
  private closePaid(order: OrderView, done?: () => void) {
    if (!this.dialog.open || this.paymentOrder?.id !== order.id) return
    this.paymentOrder = undefined; this.paymentQuote = undefined; this.dialog.hide(); done?.()
  }

  cancelReclaim() { this.reclaimQuote = undefined; this.reclaimShown = false }

  confirmReclaim() {
    return this.run(async () => {
      const quote = this.reclaimQuote, revision = this.walletRevision
      if (!quote || !this.dialog.open || this.wallet.status !== 'ready') return
      const token = await this.client.getToken(quote.id)
      const result = await this.moving(token, () => this.client.reclaimToken(quote.id, {maxFee: quote.fee}) as Promise<{amount: string}>)
      // It may have been on its way to an order, which can be paid again now.
      paymentOver(quote.id)
      if (!this.dialog.open || revision !== this.walletRevision || this.reclaimQuote !== quote) return
      this.reclaimQuote = undefined; this.reclaimShown = false; this.statusNote = this.preferred(result.amount, quote.mint) + ' came back to your wallet'
    })
  }

  /** The surface's close event: forget every in-flight review and bearer token. */
  closed() {
    this.reclaimQuote = undefined; this.reclaimShown = false; this.walletRevision++
    this.paymentQuote = undefined; this.paymentOrder = undefined; this.paymentSend = undefined; this.paymentDone = undefined; this.receivedDone = undefined
    this.pendingToken = ''; this.receiveText = ''; this.receiveProblem = ''; this.payInvoice = ''; this.payingInvoice = ''; this.payProblem = ''; this.tokenText = ''; this.tokenShown = false; this.copyByHand = false
    clearInterval(this.codeTimer); clearTimeout(this.quoteTimer)
    this.receiveToken = ''; this.sendQuote = null; this.sharedReceivePreview = null
    this.receiveShown = false; this.receivePreviewShown = false; this.adding = undefined; this.topUp = undefined; this.topUpShown = false
    this.syncPollTimer()
  }

  enable() { return this.run(async () => { await this.client.enable({mintUrl: this.enableMint.trim()}); this.wallet = this.client.state(); this.render() }) }
  unlock(password: string) { return this.run(() => this.client.unlock(password)) }
  lock() { return this.run(() => { this.walletRevision++; this.pendingToken = ''; return this.client.lock() }) }

  selectMint(url: string) {
    return this.run(async () => {
      this.reclaimQuote = undefined; this.reclaimShown = false; this.walletRevision++; this.pendingToken = ''; this.paymentQuote = undefined
      this.sendQuote = null; this.receiveToken = ''; this.invoiceId = undefined
      this.sendPreviewShown = false; this.receivePreviewShown = false; this.tokenText = ''; this.tokenShown = false
      await this.client.selectMint(url)
    })
  }

  toggleReceive() { this.receiveShown = !this.receiveShown; this.sendShown = false; this.statusNote = '' }
  toggleSend() { this.sendShown = !this.sendShown; this.receiveShown = false; this.statusNote = '' }

  setReceiveMode(mode: string) {
    const lightning = mode === 'lightning'
    this.invoiceFormHidden = !lightning; this.invoiceShown = lightning && !!this.invoiceId; this.receiveFormHidden = lightning
    this.receiveMode = mode
  }

  setSendMode(mode: string) { this.sendMode = mode; this.sendPreviewShown = false; this.sendQuote = null }

  createInvoice() {
    return this.run(async () => { await this.insistOpen(this.wallet.selectedMint || ''); const invoice = await this.client.createInvoice(this.invoiceAmount); this.invoiceId = invoice.id; this.wallet = this.client.state(); this.render() })
  }
  checkInvoice() { return this.run(() => this.client.checkInvoice(this.invoiceId)) }
  openSavedInvoice(id: string) { this.invoiceId = id; this.invoiceFormHidden = false; this.receiveFormHidden = true; this.render() }

  /** Pasting a whole code is enough: it goes on by itself, and the code leaves the page. */
  async receiveEdited() {
    this.receiveProblem = ''
    const text = this.receiveText
    if (!text.trim()) return
    const token = await wholeCode(text)
    if (this.receiveText !== text || !this.dialog.open) return
    if (token) await this.takeCode(token)
    else this.receiveProblem = 'This is not a whole payment code. Those start with “cashu”.'
  }

  /** A code from the camera or a picture goes on by itself too, and never stands on the page. */
  async scanned(code: string) {
    const token = await wholeCode(code)
    if (!token) throw new Error('This is not a payment code. Scan the one the other person shows you.')
    if (this.dialog.open) void this.takeCode(token)
  }
  async scannedInvoice(code: string) {
    if (!wholeInvoice(code)) throw new Error('This is not a Lightning invoice.')
    this.payInvoice = code; this.invoiceEdited()
  }

  private orderOf(done?: () => void) { return done && this.receivedOrder }
  /** Straight into the wallet when we know who keeps the money. Trying again finishes the same payment. */
  private takeCode(token: string) {
    this.receiveText = ''; this.receiveProblem = ''; this.receiveToken = token; this.receivePreviewShown = false
    return this.run(async () => {
      const client = this.client, revision = this.walletRevision, done = this.receivedDone
      const active = () => this.dialog.open && revision === this.walletRevision && this.receiveToken === token
      const {getTokenMetadata} = await import('@cashu/cashu-ts')
      const mint = normalizeMintUrl(getTokenMetadata(token).mint)
      if (!active()) return
      if (!this.supportedMints.includes(mint)) { this.receiveToken = ''; throw new Error(mintName(mint) + ' keeps this money, and this wallet can’t use it.') }
      try {
        if (client.state().status === 'disabled') await client.enable({mintUrl: mint})
        if (!client.state().mints?.some(item => item.url === mint)) await client.addMint(mint)
        if (!active()) return
        const operationId = 'code:' + await codeId(token)
        const result = await this.moving(token, () => client.receive(token, {operationId}) as Promise<{amount?: string; fee?: string; already?: boolean}>, this.orderOf(done))
        this.wallet = client.state()
        if (!active()) return
        if (result?.already) throw new Error(MONEY_HERE)
        this.receiveToken = ''; this.receiveShown = false; this.receivedDone = undefined
        this.statusNote = result?.amount ? 'You got ' + this.reviewedAmount(result.amount, mint) + (Number(result.fee) ? '. Fee ' + this.reviewedAmount(result.fee!, mint) : '') : 'The money is in your wallet'
        if (done) { this.dialog.hide(); done() }
      } catch (cause) {
        // A used code is of no use a second time; anything else can be tried again.
        if (active()) { if ([MONEY_GONE, MONEY_HERE].includes(cause?.message)) this.receiveToken = ''; else this.receivePreviewShown = true }
        throw cause
      }
    })
  }
  anotherCode() { this.receiveToken = ''; this.receivePreviewShown = false; this.errorText = '' }

  confirmReceive() {
    if (this.useShared) {
      return this.run(async () => {
        const shared = this.sharedHelper, revision = this.walletRevision, token = this.receiveToken, preview = this.sharedReceivePreview, done = this.receivedDone
        const active = () => this.dialog.open && revision === this.walletRevision && this.useShared && this.receiveToken === token
        if (!shared || !preview || !token || !active()) throw new Error('Review a payment code first.')
        await this.moving(token, () => shared.getClient().receiveToken(token, !preview.trusted, shared.getSelectedWalletId()), this.orderOf(done))
        void this.refreshSharedSnapshot()
        if (!active()) return
        this.receiveToken = ''; this.sharedReceivePreview = null; this.receivePreviewShown = false; this.receiveShown = false; this.receivedDone = undefined
        if (done) { this.dialog.hide(); done() }
        else this.statusNote = 'You got ' + (preview.amountBits !== undefined ? this.reviewedAmount(String(preview.amountBits), preview.mintUrl) : 'the money')
      })
    }
    return this.receiveToken ? this.takeCode(this.receiveToken) : undefined
  }

  clearQuote() { this.sendQuote = null; this.sendPreviewShown = false; this.sendProblem = ''; clearTimeout(this.quoteTimer) }
  /** The fee shows while they type, so making the code takes one press. */
  amountEdited() {
    this.clearQuote()
    if (!/^[1-9]\d*$/.test(this.sendAmount)) return
    this.quoteTimer = setTimeout(async () => {
      let problem = ''
      const revision = this.walletRevision, amount = this.sendAmount, quote = await this.client.previewSend(amount).catch(cause => { if (shortfallIn(cause?.message ?? '')) problem = cause.message })
      if (this.busy || this.sendPreviewShown || !this.dialog.open || !this.sendShown || this.sendMode !== 'cashu' || revision !== this.walletRevision || this.sendAmount !== amount) return
      this.sendProblem = problem
      if (Number(quote?.fee)) this.showQuote(quote)
    }, 400)
  }

  /** A whole invoice is looked up at once, so what is left is to pay it. */
  invoiceEdited() {
    this.clearQuote(); this.payProblem = ''
    const invoice = wholeInvoice(this.payInvoice)
    if (invoice) { this.payInvoice = ''; this.payingInvoice = invoice; void this.reviewPayment() }
    else if (this.payInvoice.trim()) this.payProblem = 'This is not a whole Lightning invoice. Those start with “lnbc”.'
  }
  anotherInvoice() { this.clearQuote(); this.payingInvoice = ''; this.errorText = '' }

  private showQuote(quote) {
    const mint = this.wallet.selectedMint
    this.sendQuote = quote
    this.sendSummary = this.reviewedAmount(quote.amount, mint) + ' · Fee up to ' + this.reviewedAmount(quote.fee || '0', mint)
    this.sendConfirmLabel = this.sendMode === 'cashu' ? 'Create code' : 'Pay invoice'
    this.sendPreviewShown = true
  }

  reviewSend() {
    clearTimeout(this.quoteTimer)
    if (this.sendPreviewShown && this.sendQuote?.amount === this.sendAmount) return this.confirmSend()
    return this.run(async () => {
      const revision = this.walletRevision, amount = this.sendAmount, quote = await this.client.previewSend(amount)
      if (!this.dialog.open || revision !== this.walletRevision || this.sendAmount !== amount) return
      this.showQuote(quote)
      if (this.sendMode === 'cashu') this.sendConfirmLabel = 'Create it with this fee'
      // Without a fee there is nothing more to agree to, and an unused code can be taken back.
      if (!Number(quote.fee)) await this.createCode()
    })
  }
  private async createCode() {
    const quote = this.sendQuote, revision = this.walletRevision
    this.showToken(await this.client.send({amount: quote.amount, maxFee: quote.fee || '0'}), revision)
    this.sendQuote = null; this.sendPreviewShown = false
  }

  reviewPayment() {
    return this.run(async () => {
      const revision = this.walletRevision, invoice = this.payingInvoice, quote = await this.client.previewLightning(invoice)
      if (this.dialog.open && revision === this.walletRevision && this.payingInvoice === invoice) this.showQuote(quote)
    })
  }

  confirmSend() {
    return this.run(async () => {
      const quote = this.sendQuote
      if (!quote) throw new Error('Review this transfer first.')
      if (this.sendMode === 'cashu') return this.createCode()
      await this.client.payLightning({quoteId: quote.quoteId, maxFee: quote.fee})
      this.payingInvoice = ''; this.sendQuote = null; this.sendPreviewShown = false
    })
  }

  copy(text: string) {
    return navigator.clipboard.writeText(text).then(() => { this.statusNote = 'Copied' }).catch(() => { this.copyByHand = true; this.error(new Error('Copy the text from the field.')) })
  }
  shareToken() { const token = this.tokenText; if (token) void this.shareMessage(token) }
  sharePayment(item: HistoryItem) { void this.shareMessage(formatPaymentNote(item)) }
  refresh() { return this.run(() => this.client.refresh()) }
  addMint() { return this.run(() => this.client.addMint(this.addMintUrl.trim())) }
  recover(id: string) { return this.run(() => this.client.recover(id)) }
  cancelPayment(id: string) { return this.run(() => this.client.cancelPayment(id)) }

  showSavedToken(id: string) {
    return this.run(async () => {
      const revision = this.walletRevision
      this.showToken(await this.client.getToken(id), revision)
      if (revision === this.walletRevision && this.dialog.open) this.sendShown = true
    })
  }

  reviewReclaim(id: string) {
    return this.run(async () => {
      const revision = this.walletRevision
      const quote = await this.client.previewReclaimToken(id).catch(cause => {
        // Nobody needs a code that has been used.
        if (isMoneyGone(cause) && revision === this.walletRevision) { this.tokenText = ''; this.tokenShown = false }
        throw cause
      })
      if (!this.dialog.open || revision !== this.walletRevision) return
      this.reclaimQuote = {...quote, id}
      this.reclaimSummary = this.reviewedAmount(quote.received, quote.mint) + ' to return · Fee ' + this.reviewedAmount(quote.fee, quote.mint)
      this.reclaimShown = true
    })
  }

  backup(password: string) {
    this.backedUp = false
    return this.run(async () => {
      const backup = await this.client.exportEncryptedBackup(password)
      const url = URL.createObjectURL(new Blob([typeof backup === 'string' ? backup : JSON.stringify(backup)], {type: 'application/json'}))
      const link = element('a'); link.href = url; link.download = 'iris-market-wallet-' + new Date().toISOString().slice(0, 10) + '.json'; link.click()
      this.backedUp = true
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    })
  }

  importBackup(file: File | undefined, password: string, done: () => void) {
    return this.run(async () => {
      if (!file || file.size > 64 * 1024 * 1024) throw new Error('Choose a wallet backup under 64 MB.')
      await this.client.importEncryptedBackup(await file.text(), password, {}); done()
      // Some of it may have been spent since. Without a connection the wallet still asks for this check.
      try { await this.client.refresh() } catch { /* Refresh stays there to try again. */ }
    })
  }

  private needsPolling(): boolean {
    if (!this.dialog.open) return false
    if (this.useShared) return Boolean(this.topUp && !this.topUp.expired)
    if (this.wallet.status !== 'ready' || !this.invoiceId) return false
    const invoice = this.wallet.invoices?.find(item => item.id === this.invoiceId)
    return Boolean(invoice && ['unpaid', 'pending'].includes(String(invoice.state).toLowerCase()) && (!invoice.expiresAt || invoice.expiresAt >= Date.now() / 1000))
  }
  syncPollTimer() {
    if (this.needsPolling()) {
      if (!this.pollTimer) {
        this.pollTimer = setInterval(() => this.poll(), 5000);
        (this.pollTimer as unknown as {unref?: () => void}).unref?.()
      }
    } else if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
  }
  destroy() {
    clearInterval(this.codeTimer); clearTimeout(this.quoteTimer)
    clearInterval(this.pollTimer)
    this.pollTimer = undefined
    this.client?.destroy()
  }
  /** Background check of an open invoice; called every few seconds only while an invoice/top-up is active. */
  poll() {
    if (!this.needsPolling()) { this.syncPollTimer(); return }
    if (this.useShared) { void this.pollTopUp(); return }
    if (this.busy || this.polling) return
    const invoice = this.wallet.invoices?.find(item => item.id === this.invoiceId)
    if (invoice?.expiresAt && invoice.expiresAt < Date.now() / 1000) { this.render(); return }
    if (!invoice || !['unpaid', 'pending'].includes(String(invoice.state).toLowerCase())) { this.syncPollTimer(); return }
    this.polling = true
    void this.client.checkInvoice(this.invoiceId).catch(cause => this.error(cause)).finally(() => { this.polling = false; this.syncPollTimer() })
  }

  private async sweepLocalEscrowToShared(mintUrl: string) {
    const shared = this.sharedHelper
    if (!shared || !this.client) return
    try {
      const normalized = normalizeMintUrl(mintUrl)
      const state = this.client.state()
      const localMint = state.mints?.find(m => normalizeMintUrl(m.url) === normalized)
      const avail = BigInt(localMint?.balance || '0')
      if (avail <= 0n) return
      await this.client.selectMint(normalized)
      let sendAmount = avail
      let quote
      try {
        quote = await this.client.previewSend(sendAmount.toString())
      } catch {
        // Account for mint swap fees when sweeping the full balance.
        const feeGuess = BigInt(Math.max(1, Math.ceil(Number(avail) * 0.01)))
        if (avail <= feeGuess) return
        sendAmount = avail - feeGuess
        quote = await this.client.previewSend(sendAmount.toString())
      }
      const sent = await this.client.send({amount: quote.amount, maxFee: quote.fee})
      await shared.getClient().receiveToken(sent.token, true, shared.getSelectedWalletId())
      void this.refreshSharedSnapshot()
    } catch {
      this.legacyLocalExists = true
    }
  }

  /** Money this person can spend at each payment service, as far as it is quickly known. Never sets up a wallet. */
  async held(): Promise<Record<string, number>> {
    if (this.options.isPreview()) return {}
    if (this.sharedHelper && !this.showLegacyLocal && !this.client) {
      await this.checkLegacyLocalVault()
      if (this.legacyLocalExists) await this.load()
    } else {
      await this.load()
    }
    const held: Record<string, number> = {}, own = this.client?.state()
    const add = (mint: string, sats: number) => { const url = this.supportedMints.find(item => normalizeMintUrl(item) === normalizeMintUrl(mint)); if (url && sats > 0) held[url] = (held[url] ?? 0) + sats }
    if (own?.status === 'ready') for (const mint of own.mints ?? []) add(mint.url, Number(mint.balance))
    if (this.sharedHelper) {
      const known = this.sharedHelper.getClient().getSnapshot(this.sharedHelper.getSelectedWalletId()).catch(() => null)
      const snapshot = await Promise.race([known, new Promise<null>(done => setTimeout(() => done(null), 2500))]) ?? this.sharedSnapshot
      for (const balance of snapshot?.balances ?? []) add(balance.mintUrl, balance.spendableBits)
    }
    return held
  }

  async escrow(request: EscrowAction) {
    if (this.options.isPreview()) throw new Error(PREVIEW_NOTICE)
    await this.load()
    // Not a wallet to unlock: its page part could not be fetched, which is tried again.
    if (!this.client) throw new Error('The wallet could not load: network error.')
    const shared = this.sharedHelper
    // Choosing a protected payment is reason enough to have a wallet; an existing one is never replaced.
    if (this.client.state().status === 'disabled' && (shared || request.op === 'key')) {
      const mintUrl = request.terms?.mint && this.supportedMints.includes(request.terms.mint)
        ? request.terms.mint
        : this.developerMint || this.supportedMints[0]
      await this.client.enable({mintUrl})
      this.wallet = this.client.state()
    }
    if (this.client.state().status !== 'ready') throw new Error('Open Wallet and enable or unlock it to use escrow.')

    // A top-up paid a moment ago may still be waiting to be collected.
    if (request.op === 'preview_fund' && Number(this.client.state().mints?.find(mint => mint.url === request.terms?.mint)?.balance ?? 0) < Number(request.terms?.sats)) await this.claimInvoices()

    if (shared && request.terms?.mint) {
      const mintUrl = normalizeMintUrl(request.terms.mint)
      if (request.op === 'preview_fund') {
        try {
          return await this.client.escrow(request)
        } catch (localErr) {
          await this.claimTopUp().catch(() => {})
          const snapshot = await shared.getClient().getSnapshot(shared.getSelectedWalletId())
          const avail = snapshot.balances.find(b => normalizeMintUrl(b.mintUrl) === mintUrl)?.spendableBits ?? 0
          if (avail < request.terms.sats) {
            // What the shared wallet already holds counts too.
            const local = Number(this.client.state().mints?.find(m => normalizeMintUrl(m.url) === mintUrl)?.balance ?? 0)
            const missing = shortfallIn(localErr instanceof Error ? localErr.message : localErr) || request.terms.sats - local
            throw missing > 0 ? new Error(shortfallMessage(Math.max(1, missing + transferRoom(request.terms.sats) - avail))) : localErr
          }
          const estFee = Math.min(transferRoom(request.terms.sats), avail - request.terms.sats)
          return {amount: request.terms.sats, fee: estFee, max_total: request.terms.sats + estFee}
        }
      }
      if (request.op === 'fund') {
        const state = this.client.state()
        const existingFund = state.history?.find(item => item.id === 'escrow-fund-' + request.trade_id)
        const localMint = state.mints?.find(m => normalizeMintUrl(m.url) === mintUrl)
        const localAvail = Number(localMint?.balance || '0')
        const needed = request.terms.sats + (Number.isSafeInteger(request.max_fee) ? request.max_fee : 0)
        if (!existingFund && localAvail < needed) {
          const shortfall = needed - localAvail
          const pulled = await shared.getClient().sendToken({
            walletId: shared.getSelectedWalletId(),
            mintUrl,
            amountBits: shortfall,
            memo: 'Iris Market escrow funding',
            purpose: 'interactive',
          })
          if (!state.mints?.some(m => normalizeMintUrl(m.url) === mintUrl)) {
            await this.client.addMint(mintUrl)
          }
          await this.client.receive(pulled.token)
          this.legacyLocalExists = true
        }
        const funded = await this.client.escrow(request)
        void this.sweepLocalEscrowToShared(mintUrl)
        return funded
      }
      if (request.op === 'complete') {
        const completed = await this.client.escrow(request)
        await this.sweepLocalEscrowToShared(mintUrl)
        return completed
      }
      // Money that was only set aside goes back where it came from.
      if (request.op === 'recover_funding' && request.over) {
        const found = await this.client.escrow(request)
        if (!found.token && !found.waiting) void this.sweepLocalEscrowToShared(mintUrl)
        return found
      }
    }

    return this.client.escrow(request)
  }
}
