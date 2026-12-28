import {flushNow} from './flush.ts';
import {follow, type Retention} from '../messaging/retention.ts'
import type {merchantNotices} from '../messaging/merchant-notice.ts'
import {editChatTimer, retentionLabel, localTimerDescription} from '../chat-timers-ui.ts'
import {durationLabel} from '../messaging/retention.ts'
import {createChatPickerState} from '../chat-picker-state.ts'
import {visibleChatMessageIds} from '../chat-visibility.ts'
import {configuredLocalTestMint} from '../wallet/mints.ts'
import {groupMessageThreads, messageThreadKey, type MessageContext} from '../message-context.ts'
import type {OrderView} from '../order-types.ts'
import {dateTime} from '../orders-view/format.ts'
import type {Surface} from '../surface.ts'
import type {DeviceHistory} from '../messaging/device-sync.ts'
import type {ServerCopy} from '../messaging/server-copy.ts'
import {createProfileWithOptionalName} from '../profile-setup.ts'
import {createUnreadTracker, conversationNotifications, readingSurface} from '../notifications.ts'
import {createChatDrafts} from '../chat-drafts.ts'
import {pageWords, type UnsentWords} from '../unsent-words.ts'
import {createPrivatePhotos, filesInWords, MAX_CHAT_PHOTOS} from '../private-photos.ts'
import {photoType} from '../locked-files.ts'
import {backupReminder} from '../backup-reminder.ts'
import {lostDevice} from '../lost-device.ts'
import {looksLikeWords} from '../pasted.ts'
import {cashuParts, cashuTokens, containsCashu, copiedPayment, MAX_TEXT, parsePaymentNote, sentBefore} from '../cashu-content.ts'
import type {MoneyFound} from '../wallet/gone.ts'
import {captureInvitation} from '../asset-url.ts'
import {npubEncode, nsecEncode} from 'nostr-tools/nip19'
import {createMessaging} from '../messaging/client.ts'
import {createTabTurn, type TabTurn} from '../messaging/tabs.ts'
import {personFor, warmProfiles, resetPeople} from '../people.ts'
import {normalizePublicKey} from '../social.ts'
import {cacheProfileMetadata, profileLabel} from '../profiles.ts'
import {getSharedLoginBackupUrl, getSharedLoginClient, getSharedLoginOrigin, isSharedLoginEnabled, sharedLogin, type SharedLoginAccount} from '../shared-login.ts'

export type AccountState = Partial<ReturnType<ReturnType<typeof createMessaging>['state']>> & {status: string; devices: Array<{pubkey: string; current: boolean}>; conversations: Array<{pubkey: string; messages: any[]}>}
export type ProfileBackup = {words: () => Promise<boolean>} | {url: string} | {copy: () => Promise<void>}
export interface AccountOptions {
  /** Whether the twelve words also bring back the money in this browser. */
  wordsCoverMoney?: () => Promise<boolean>
  onWallet?: () => void
  guestNotices?: ReturnType<typeof merchantNotices>; getMatchListings?: () => Parameters<typeof import('../private-matches.ts').matchCandidates>[2]
  renderEscrowTrades?: (host: HTMLElement, peer?: string, listing?: string) => void | Promise<void>; listingTitle?: (coordinate: string) => string | undefined
  getRelays: () => string[]; getPublicRelays?: () => string[]; isPreview: () => boolean
  onIdentity?: (key: string, status: string, previous: string, pending: any[]) => void; onProfile?: (key: string) => void; onOrder?: (id: string) => void
  /** Asks where money that this person sent is now. */
  onLookFor?: (token: string, orderId?: string) => Promise<unknown>
  /** Whether somebody has used this payment code. */
  isCodeUsed?: (token: string) => Promise<boolean>
  onToken?: (token: string) => unknown; onUnread?: (count: number) => void
  accountPage?: HTMLElement; onAccountPage?: () => void; onAccountClose?: () => void
  messagePage?: HTMLElement; onMessagePage?: (peer?: string) => void; onMessageClose?: () => void
  /** Tests substitute the messaging client; production always uses the real one. */
  createMessaging?: typeof createMessaging
  words?: UnsentWords
}
type Defaulted = Required<Omit<AccountOptions, 'guestNotices' | 'accountPage' | 'messagePage' | 'createMessaging' | 'words'>> & Pick<AccountOptions, 'guestNotices' | 'accountPage' | 'messagePage'>

export type AccountView = {
  heading: string; headingHidden: boolean; existing: boolean; signingOnly: boolean; busy: boolean
  loginHidden: boolean; unlockHidden: boolean; passwordHidden: boolean; readyHidden: boolean; openInviteHidden: boolean
  /** What leaving is called here. Nothing where the profile would open again by itself. */
  leave?: 'Sign out' | 'Lock'
  /** Somebody came back with their words: whether money on another device was never asked about. */
  back?: {money: boolean}
  backupHidden: boolean; backupUrl?: string; words: boolean; serverCopy?: ServerCopy; postingSignerHidden: boolean; owner?: string; displayName?: string; canSign: boolean
  sharedAccounts: Array<{pubkey: string; label: string; name?: string}>
  devices: Array<{pubkey: string; label: string; revocable: boolean}>
  retentionDisabled: boolean; retentionText: string; receipts: Record<'delivered' | 'seen', boolean>; receiptsDisabled: boolean; history?: DeviceHistory
}
export type ChatPhotoDraft = {file: File; url: string; link?: string}
export type ChatRowView = {pubkey: string; key: string; context?: MessageContext; pressed: boolean; title?: string; unread: boolean; at?: number; preview: string; searchText: string}
export type InboxView = {
  revision: number; threadMode: boolean; threadKey: string; escrowKey: string; guest: boolean; rows: ChatRowView[]; trades: boolean; escrow: boolean
  person: null | {pubkey: string; order?: {id: string; label: string}; listingNote?: string; noticeOnly: boolean; timer?: {seconds: number | null; label: string; disabled: boolean; description: string}}
  messages: any[]; empty: boolean; sendHidden: boolean; canSend: boolean; status: string; nearBottom: boolean; reading?: boolean; history?: DeviceHistory
}
const TOOK_BACK_LINE = 'Took the money back.'
/** The newest message in one line. Money in a message is named, never shown as a code. */
function messagePreview(message?: {text?: string; mine?: boolean; system?: boolean}) {
  if (!message) return ''
  const text = parsePaymentNote(message.text) ? 'Payment' : containsCashu(message.text) ? 'Payment' : filesInWords(copiedPayment(String(message.text ?? ''))).replace(/\s+/g, ' ').trim().slice(0, 160)
  // What became of an order may have come about by itself, such as money that went back.
  if (!text || !message.mine) return text
  return !message.system ? 'You: ' + text : text === TOOK_BACK_LINE ? 'You took the money back.' : text
}
const MAX_PHOTO_URLS = 32
const LOOK_AGAIN_MS = 60_000
/** So long a message with a payment code waits for the word whether the code was used. */
const CODE_CHECK_MS = 5_000
const emptyInbox = (): InboxView => ({revision: 0, threadMode: true, threadKey: '', escrowKey: '', guest: false, rows: [], trades: false, escrow: false, person: null, messages: [], empty: false, sendHidden: false, canSend: false, status: '', nearBottom: false})

// Matches the markup before the first render point.
const initialView: AccountView = {heading: 'Your profile', headingHidden: false, existing: false, signingOnly: false, busy: false, loginHidden: false, unlockHidden: true,
  passwordHidden: false, readyHidden: true, openInviteHidden: true, backupHidden: false, words: false, postingSignerHidden: true, canSign: false, sharedAccounts: [], devices: [],
  retentionDisabled: false, retentionText: 'Message history', receipts: {delivered: true, seen: true}, receiptsDisabled: false}
/** How long an approval on another device may take before people hear what else they can do. */
const CONNECT_LATE_MS = 60_000
const profileCopy = (value: unknown) => String(value).replace(/\baccounts\b/gi, 'profiles').replace(/\baccount\b/gi, 'profile')

/** Owns the profile dialog and Messages state; components render the snapshots taken at each render point. */
export class AccountController {
  // Snapshots, refreshed exactly where the imperative UI used to redraw.
  accountView = $state.raw<AccountView>(initialView)
  accountVersion = $state(0)
  inboxView = $state.raw<InboxView>(emptyInbox())
  accountError = $state('')
  accountStatus = $state('')
  /** Why the page asks for a profile now. */
  accountReason = $state('')
  /** The key was just copied: its button says so where the person is looking. */
  backupCopied = $state(false)
  sharedAccounts = $state.raw<SharedLoginAccount[]>([])
  connect = $state({hidden: true, link: '', href: undefined as string | undefined, label: 'Open signer', forChat: false, late: false})
  receiptError = $state('')
  chatError = $state('')
  chatText = $state('')
  chatRecipient = $state('')
  /** Filters conversations by person name, thread title or message text. */
  chatSearch = $state('')
  /** Your invitation for New chat: the link and a local QR image. */
  newChat = $state(false)
  invitePanel = $state<{url: string; qr: string} | null>(null)
  /** Photos chosen for the open conversation. They leave this device only with Send. */
  chatPhotos = $state.raw<ChatPhotoDraft[]>([])
  sendingPhotos = $state(false)
  /** The photo shown large. */
  photoShown = $state<string | null>(null)
  sendDisabled = $state(false)
  sendHidden = $state(false)
  chatStatus = $state('')
  chatNewHidden = $state(false)

  state: AccountState = {status: 'signed-out', devices: [], conversations: []}
  busy = false
  selected: string | null = null
  selectedContext: MessageContext | undefined
  selectedThreadKey = 'general'
  threadMode = true
  pendingInbox = false
  signingOnly = false
  loginView = 'new'
  pendingInvite: string | null
  pendingDraft = ''
  inboxRevision = 0
  controller: AbortController | undefined
  guestRows: AccountState['conversations'] = []
  guestPolicy: Retention = follow
  guestTimer: ReturnType<typeof setTimeout> | undefined
  readFrame: number | undefined
  visibleProse = new Map<string, {original: string; node: HTMLElement}>()
  drafts = createChatDrafts()
  /** Survives a reload, unlike the drafts above. */
  private readonly words: UnsentWords
  photos = createPrivatePhotos()
  photoUrls = new Map<string, string>()
  readonly pickerState = createChatPickerState()
  readonly unread: ReturnType<typeof createUnreadTracker>
  readonly readyListeners = new Set<() => void>()
  readonly stateListeners = new Set<(state: AccountState) => void>()
  readonly options: Defaulted
  /** Decides which open tab runs the account. */
  readonly turn: TabTurn | undefined
  readonly messaging: ReturnType<typeof createMessaging>
  restored: Promise<unknown>
  // Surfaces and the few elements read or focused imperatively.
  account: Surface
  inbox: Surface
  area: HTMLElement | undefined
  remoteOption: HTMLDetailsElement | undefined
  remoteForm: HTMLFormElement | undefined
  nameInput: HTMLInputElement | undefined
  textInput: HTMLTextAreaElement | undefined
  headerIdentity: {render(state: AccountState): void} = {render() {}}

  constructor(options: AccountOptions) {
    this.options = {getMatchListings: () => [], renderEscrowTrades: () => {}, listingTitle: () => undefined, getPublicRelays: options.getRelays,
      onIdentity: () => {}, onProfile: () => {}, onOrder: () => {}, onToken: () => {}, onUnread: () => {}, onAccountPage: () => {}, onAccountClose: () => {},
      onMessagePage: () => {}, onMessageClose: () => {}, ...options} as Defaulted
    this.unread = createUnreadTracker({kind: 'messages', onUnread: this.options.onUnread})
    try { this.threadMode = localStorage.getItem('market-message-grouping') !== 'people' } catch {}
    const incoming = captureInvitation(location.href, document.baseURI)
    this.pendingInvite = incoming?.invite ?? null
    if (incoming) history.replaceState(null, '', incoming.cleanURL)
    const {getRelays, getPublicRelays} = this.options
    this.words = options.words ?? pageWords()
    this.turn = options.createMessaging || this.options.isPreview() ? undefined : createTabTurn()
    this.messaging = (options.createMessaging ?? createMessaging)({turn: this.turn, developerMint: configuredLocalTestMint(), getRelays, getPublicRelays, onChange: value => this.changed(value as AccountState)})
  }

  get preview() { return this.options.isPreview() }
  selectionKey() { return this.selected ? this.selected + '|' + this.selectedThreadKey : '' }

  private changed(value: AccountState) {
    const previous = this.state.ownerPubkey
    this.state = value
    if (previous && (previous !== value.ownerPubkey || ['locked', 'signed-out'].includes(value.status))) {
      this.inboxRevision++; this.drafts = createChatDrafts(); this.pendingDraft = ''; this.selected = null; this.selectedContext = undefined
      this.chatText = ''; this.clearMessages(); this.forgetPhotos(); this.orderUpdatesRead.clear()
    }
    this.syncUnread()
    for (const listener of this.stateListeners) listener(value)
    if (value.profileEvent) cacheProfileMetadata(value.profileEvent, {relays: this.options.getPublicRelays()})
    if (value.canSign) queueMicrotask(() => { for (const listener of this.readyListeners) listener() })
    warmProfiles([value.ownerPubkey, ...value.conversations.filter(c => !c.messages.length || c.messages.some(m => !m.id.startsWith('notice-'))).map(c => c.pubkey)].filter(Boolean))
    this.renderAccount(); this.renderInbox()
    this.options.onIdentity(value.ownerPubkey, value.status, previous, value.pendingListings || [])
    if (this.pendingInbox && value.status === 'ready') {
      this.pendingInbox = false; this.account.hide(); void this.showInbox()
      if (this.selected) void this.messaging.open(this.selected).catch(error => { this.chatError = error.message })
    }
  }

  async loadGuest() {
    const {guestNotices} = this.options
    if (!guestNotices || this.state.status !== 'signed-out') return
    const rows = await guestNotices.guestHistory(), policy = await guestNotices.guestRetention()
    if (this.state.status !== 'signed-out') return
    this.guestRows = rows; this.guestPolicy = policy; clearTimeout(this.guestTimer)
    if (policy.mode === 'expire' && rows.length) {
      const end = Math.min(...rows.flatMap(c => c.messages.map(m => m.createdAt + policy.seconds)))
      this.guestTimer = setTimeout(() => { void this.loadGuest().then(() => this.renderInbox()).catch(() => {}) }, Math.max(1, Math.min(2147483647, end * 1000 - Date.now())))
    }
  }

  fail = (error: any) => { this.accountError = profileCopy(error?.message || String(error)) }
  async withBusy<T>(task: () => Promise<T>) {
    if (this.busy) return
    this.busy = true; this.accountError = ''
    try { return await task() } catch (error) { this.fail(error); throw error } finally { this.busy = false; this.renderAccount() }
  }
  ensureLive() { if (this.preview) throw new Error('Switch to the live market to sign in.') }
  login(task: () => Promise<unknown>) { return this.withBusy(async () => { this.ensureLive(); await task(); this.signingOnly = false }).catch(() => {}) }

  syncUnread() {
    const visible = readingSurface(this.inbox)
    const visibleIds = this.area ? visibleChatMessageIds(this.inbox, this.area) : []
    this.unread.update(this.state.status === 'ready' && !this.preview ? this.state.ownerPubkey : null, conversationNotifications(this.state.conversations, this.state.orders, this.state.ownerPubkey), visible ? this.selected : null, visibleIds)
  }
  private orderUpdatesRead = new Set<string>()
  /** An open order shows its updates, so they are no longer new here. What people typed stays unread. */
  orderOpened(orderId: string) {
    if (this.state.status !== 'ready' || this.preview) return
    for (const c of this.state.conversations) {
      const ids = c.messages.filter(m => m.system && !m.mine && m.orderId === orderId && !this.orderUpdatesRead.has(m.id)).map(m => m.id).slice(-128)
      if (!ids.length) continue
      for (const id of ids) {
        if (this.orderUpdatesRead.size >= 2048) this.orderUpdatesRead.delete(this.orderUpdatesRead.values().next().value)
        this.orderUpdatesRead.add(id)
      }
      this.syncUnread()
      if (!this.unread.unread(c.pubkey, ids)) continue
      this.unread.read(c.pubkey, ids)
      void this.messaging.markSeen(c.pubkey, ids).catch(() => {})
    }
  }
  scheduleSeen = () => {
    if (this.readFrame !== undefined) return
    this.readFrame = requestAnimationFrame(() => {
      this.readFrame = undefined
      if (this.state.status !== 'ready' || !this.selected) return
      const ids = visibleChatMessageIds(this.inbox, this.area); this.syncUnread()
      if (ids.length) void this.messaging.markSeen(this.selected, ids).catch(() => {})
    })
  }

  renderAccount() {
    const state = this.state, ready = state.status === 'ready', locked = state.status === 'locked', guestNotices = this.options.guestNotices
    if (locked && state.needsLogin) this.loginView = 'existing'
    const existing = this.loginView === 'existing' || this.signingOnly
    this.account?.classList.toggle('profile-onboarding', !ready && !locked && !existing && !this.pendingInvite)
    this.accountStatus = ''
    this.accountView = {
      heading: this.pendingInvite ? 'Private chat invitation' : locked ? 'Continue with your profile' : ready && !this.signingOnly ? 'Your profile' : existing ? 'Existing profile' : 'Create your profile',
      headingHidden: false,
      existing, signingOnly: this.signingOnly, busy: this.busy,
      loginHidden: ready && !this.signingOnly || locked && !state.needsLogin,
      unlockHidden: !locked || !!state.needsLogin, passwordHidden: !state.password,
      readyHidden: !ready || this.signingOnly, openInviteHidden: !this.pendingInvite,
      leave: state.mode === 'shared' ? 'Sign out' : state.password ? 'Lock' : undefined,
      back: ready && state.wordsFromElsewhere && (!lostDevice.answered(state.ownerPubkey) || state.serverCopy?.offer) ? {money: !lostDevice.answered(state.ownerPubkey)} : undefined,
      words: !!state.recoveryWords, serverCopy: state.serverCopy, backupHidden: state.mode !== 'local', backupUrl: state.mode === 'shared' && state.ownerPubkey ? getSharedLoginBackupUrl(npubEncode(state.ownerPubkey), getSharedLoginOrigin()) : undefined, postingSignerHidden: !!state.canSign,
      owner: state.ownerPubkey, displayName: state.displayName, canSign: !!state.canSign,
      sharedAccounts: this.sharedAccounts.map(account => ({pubkey: account.pubkey, name: account.name, label: account.name?.trim() || profileLabel(account.pubkey)})),
      devices: state.devices.map((device, index) => ({pubkey: device.pubkey, label: device.current ? 'This device' : `Linked device ${index + 1}`, revocable: !device.current && !!state.canSign})),
      retentionDisabled: this.preview || !(ready || state.status === 'signed-out' && !!guestNotices),
      retentionText: 'Message history · ' + retentionLabel(ready ? state.retention ?? follow : this.guestPolicy),
      receipts: {delivered: state.receiptPreferences?.delivered !== false, seen: state.receiptPreferences?.seen !== false}, receiptsDisabled: !ready, history: state.deviceHistory,
    }
    this.accountVersion++
    this.headerIdentity.render(state)
  }

  /** Orders of the same thing from the same person differ by when they were made. */
  contextTitle(context?: MessageContext) {
    if (context?.order_id) {
      const named = (order: OrderView) => order.items.map(i => i.title).join(', ')
      const order = this.state.orders?.find(o => o.id === context.order_id), title = order && named(order)
      if (!order || !title) return 'Order'
      const more = this.state.orders!.some(o => o.id !== order.id && o.buyer === order.buyer && o.seller === order.seller && named(o) === title)
      return `Order · ${title}${more ? ` · ${dateTime(order.createdAt)}` : ''}`
    }
    return context?.listing ? (this.options.listingTitle(context.listing) || 'Listing inquiry') : 'Conversation'
  }

  shareHistory = (device: string, share: boolean) => this.messaging.shareHistory(device, share)
  setServerCopy = (on: boolean) => this.messaging.setServerCopy(on)
  declineServerCopy = () => this.messaging.declineServerCopy()
  lookForCopies = () => this.messaging.lookForCopies()
  removeCopy = (entry: string) => this.messaging.removeCopy(entry)

  renderInbox() {
    const revision = ++this.inboxRevision
    this.syncUnread()
    if (!this.inbox.open) return
    const state = this.state, selected = this.selected, threadMode = this.threadMode
    const guest = state.status === 'signed-out', display = guest ? this.guestRows : state.conversations
    this.chatNewHidden = guest
    const rows: ChatRowView[] = display.flatMap(c => {
      const groups = threadMode ? groupMessageThreads(c.messages) : [{key: '*', context: undefined, messages: c.messages}]
      if (!groups.length) groups.push({key: 'general', context: undefined, messages: []})
      const personName = personFor(c.pubkey).name
      return groups.map(group => {
        const title = threadMode ? this.contextTitle(group.context) : undefined
        const searchText = [personName, title ?? '', ...group.messages.map(m => m.text ?? '')].join('\n').toLowerCase()
        return {pubkey: c.pubkey, key: group.key, context: group.context, pressed: selected === c.pubkey && this.selectedThreadKey === group.key,
          title, unread: !!this.unread.unread(c.pubkey, group.messages.map(m => m.id)),
          at: group.messages.at(-1)?.createdAt, preview: messagePreview(group.messages.at(-1)), searchText}
      })
    }).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
    // A narrow screen shows either the list or one conversation.
    this.inbox.classList.toggle('chat-open', !!selected)
    const context = this.selectedContext
    const allMessages = display.find(c => c.pubkey === selected)?.messages || []
    const noticeOnly = allMessages.length > 0 && allMessages.every(m => m.id.startsWith('notice-'))
    let person: InboxView['person'] = null
    if (selected) {
      person = {pubkey: selected, noticeOnly: !guest && noticeOnly}
      if (context?.order_id) { const id = context.order_id, order = state.orders?.find(o => o.id === id); person.order = {id, label: order?.items.map(i => i.title).join(', ') || 'View order'} }
      else if (context?.listing) person.listingNote = this.contextTitle(context)
      if (!guest && !noticeOnly) {
        const seconds = state.chatTimers?.[selected]?.seconds ?? null
        person.timer = {seconds, label: 'Disappearing messages · ' + durationLabel(seconds), disabled: !state.canSend, description: localTimerDescription(state.retention ?? follow, seconds)}
      }
    }
    const messages = this.selectedThreadKey !== '*' ? allMessages.filter(m => messageThreadKey(m) === this.selectedThreadKey) : allMessages
    const area = this.area, nearBottom = area.scrollHeight - area.scrollTop - area.clientHeight < 100
    this.pickerState.capture(this.selectionKey(), area)
    const previousProse = this.visibleProse
    this.visibleProse = new Map()
    this.previousProse = previousProse
    // Beside an open chat the list keeps its protected payments too. A phone shows one or the other.
    const escrow = !guest && !!selected && !context?.order_id
    const escrowKey = !guest ? [String(escrow), selected ?? '', context?.listing ?? '', state.ownerPubkey ?? '', state.tradeSteps?.length ?? 0, state.orders?.length ?? 0].join('|') : ''
    this.inboxView = {revision, threadMode, threadKey: this.selectionKey(), escrowKey, guest, rows, person, messages, nearBottom,
      trades: !guest, escrow, empty: !selected, sendHidden: !selected || guest, canSend: !!state.canSend, status: '', history: state.deviceHistory, reading: !!state.serverCopy?.reading}
    this.sendHidden = !selected || guest; this.sendDisabled = !state.canSend
    flushNow()
    this.previousProse = new Map()
    this.pickerState.restoreFocus(area)
    if (nearBottom) area.scrollTop = area.scrollHeight
    this.scheduleSeen()
    this.chatStatus = !selected && this.pendingDraft ? 'Choose a conversation for your draft.' : guest ? 'Anonymous notice history on this device.' : selected && !state.canSend ? 'Connecting this device. You can send as soon as it’s ready.' : ''
  }
  previousProse = new Map<string, {original: string; node: HTMLElement}>()
  /** A receipt or reaction can redraw the inbox while someone reads a translation. */
  prose(message: {id: string; text: string}, make: (text: string) => HTMLElement) {
    const previous = this.previousProse.get(message.id)
    const prose = previous?.original === message.text ? previous : {original: message.text, node: make(message.text)}
    this.visibleProse.set(message.id, prose)
    return prose.node
  }
  clearMessages() { this.inboxView = {...this.inboxView, messages: [], empty: false, revision: -1} }
  /** Rendered rows may act only while their render is current. */
  /** The seller confirms in the order that a payment arrived; the message itself never says so. Another code in the same chat is not that payment. */
  async collected(message: {id: string; mine: boolean; context?: {order_id?: string}}): Promise<MoneyFound | undefined> {
    const id = message.context?.order_id, order = id && this.state.orders?.find(order => order.id === id), paid = order && order.payment
    if (!paid || paid.status !== 'received' || order[message.mine ? 'buyer' : 'seller'] !== this.state.ownerPubkey) return
    // The seller collected the only code there is on another of their devices.
    if (!message.mine) return this.state.conversations?.find(thread => thread.pubkey === order.buyer)?.messages.filter(item => !item.mine && item.context?.order_id === id && containsCashu(item.text)).length === 1 ? 'gone' : undefined
    const sent = this.state.conversations?.find(thread => thread.pubkey === order.seller)?.messages.filter(item => item.mine && item.context?.order_id === id && item.money !== 'kept' && containsCashu(item.text)) ?? []
    for (const item of sent) {
      if ((await cashuParts(item.text)).some(part => part.type === 'cashu' && part.amount === paid.amount && part.mint === paid.mint.replace(/\/+$/, ''))) return item.id === message.id ? 'gone' : undefined
    }
  }
  private lookedFor = new Map<string, number>()
  /** Nobody tells the sender when a code from a chat is collected, so this asks the service that made it, now and then. */
  lookForSent(message: {mine: boolean; text: string; context?: {order_id?: string}}) {
    const [token] = message.mine ? cashuTokens(message.text) : [], now = Date.now()
    if (!token || now - (this.lookedFor.get(token) ?? 0) < LOOK_AGAIN_MS) return
    this.lookedFor.delete(token); this.lookedFor.set(token, now)
    if (this.lookedFor.size > 64) this.lookedFor.delete(this.lookedFor.keys().next().value!)
    void this.options.onLookFor?.(token, message.context?.order_id)?.catch(() => {})
  }
  again(message: {id: string; mine: boolean; text: string}) {
    const threads = this.state.conversations ?? []
    const sent = threads.flatMap(thread => thread.messages).find(item => item.id === message.id)
    return !!sent && sentBefore(sent, threads)
  }
  active(revision: number) { return this.inbox.open && revision === this.inboxRevision && this.state.status === 'ready' }

  setSharedAccounts(accounts: readonly SharedLoginAccount[]) {
    this.sharedAccounts = [...accounts]
    this.renderAccount()
  }
  async refreshSharedAccounts() {
    if (!isSharedLoginEnabled()) {
      if (this.sharedAccounts.length) { this.sharedAccounts = []; this.renderAccount() }
      return
    }
    try {
      const session = await sharedLogin.getSession({ timeoutMs: 3_500 })
      this.sharedAccounts = session.accounts
      this.renderAccount()
    } catch {
      // Bridge blocked, offline, or slow; keep current list.
    }
  }
  showAccount({posting = false, reason = ''} = {}) {
    this.accountReason = reason
    if (this.preview) this.accountError = 'Switch to the live market to sign in.'
    this.signingOnly = false; this.backupCopied = false
    if (!this.busy) this.loginView = 'new'
    this.renderAccount(); flushNow(); this.account.showModal()
    if (!this.preview && this.state.status !== 'ready') void this.refreshSharedAccounts()
    if (!this.accountView.existing) this.nameInput?.focus()
    if (posting && this.state.status === 'ready' && !this.state.canSign) this.accountStatus = 'Connect a signer to post.'
    flushNow()
  }
  async showInbox() {
    if (this.state.status === 'signed-out' && this.options.guestNotices && !this.preview) await this.loadGuest()
    if (this.state.status !== 'ready' && !(this.state.status === 'signed-out' && this.guestRows.length)) { this.pendingInbox = true; this.showAccount(); return }
    if (!this.inbox.open) this.inbox.showModal()
    this.renderInbox()
  }
  private wordsName(key = this.selectionKey()) { return this.state.ownerPubkey + '/chat/' + key }
  /** Called while somebody types a message. */
  keepWords() { if (this.selected) this.words.write(this.wordsName(), this.chatText) }
  /** Reading back what was typed here before; words added now go after it. */
  private recalling?: Promise<void>
  private async recallWords() {
    const key = this.selectionKey(), name = this.wordsName(), kept = await this.words.read(name)
    if (kept && key === this.selectionKey() && name === this.wordsName() && !this.chatText.trim()) this.chatText = kept
  }
  selectChat(pubkey: string, proposal?: string, context?: MessageContext, threadKey = context ? messageThreadKey({context}) : this.threadMode ? 'general' : '*') {
    const nextKey = pubkey + '|' + threadKey
    // A photo chosen for one person never follows into another conversation.
    if (nextKey !== this.selectionKey()) this.clearPhotos()
    this.chatText = this.drafts.select(nextKey, this.chatText, proposal); this.selected = pubkey; this.selectedContext = context; this.selectedThreadKey = threadKey
    this.recalling = this.chatText.trim() ? undefined : this.recallWords()
    if (this.inbox.open) this.options.onMessagePage(pubkey)
    if (this.pendingDraft) {
      const current = this.chatText, next = current.trim() ? current + '\n\n' + this.pendingDraft : this.pendingDraft
      if (next.length <= MAX_TEXT) { this.chatText = next; this.drafts.select(this.selectionKey(), next); this.pendingDraft = '' }
      else this.chatError = 'Shorten this draft before adding the payment.'
    }
  }
  composeMessage(text: string) {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw new Error('This message is too long to share.')
    const current = this.selected ? this.chatText : this.pendingDraft, next = current.trim() ? current + '\n\n' + text : text
    if (next.length > MAX_TEXT) throw new Error('Shorten this draft before adding the payment.')
    if (this.selected) { this.chatText = next; this.drafts.select(this.selectionKey(), next) } else this.pendingDraft = next
    void this.showInbox(); if (this.selected) { flushNow(); this.textInput?.focus() }
  }
  async openChat(pubkey: string, {draft, context}: {draft?: string; context?: MessageContext} = {}) {
    if (this.preview) throw new Error('Switch to the live market to send messages.')
    const peer = normalizePublicKey(pubkey)
    // Without a subject, show everything with this person instead of an empty general thread.
    const earlier = context ? [] : this.state.conversations.find(c => c.pubkey === peer)?.messages ?? []
    const everything = this.threadMode && earlier.length > 0 && !earlier.some(m => messageThreadKey(m) === 'general')
    this.selectChat(peer, draft, context, everything ? '*' : undefined)
    if (this.state.status === 'signed-out' && !draft && this.options.guestNotices) {
      await this.loadGuest()
      if (this.guestRows.some(c => c.pubkey === this.selected)) { await this.showInbox(); return }
    }
    warmProfiles([this.selected])
    if (this.state.status !== 'ready') { this.pendingInbox = true; this.showAccount(); return }
    if (draft || !this.state.conversations.some(c => c.pubkey === this.selected && c.messages.some(m => m.id.startsWith('notice-')))) await this.messaging.open(this.selected)
    await this.showInbox()
    await this.recalling
  }

  // Profile dialog actions.
  showExisting() { this.loginView = 'existing'; this.accountError = ''; this.renderAccount() }
  backToNew(keyInput: HTMLInputElement | HTMLTextAreaElement) { this.controller?.abort(); this.loginView = 'new'; keyInput.value = ''; this.accountError = ''; this.renderAccount() }
  useExtension() {
    return this.login(async () => {
      if (this.signingOnly) {
        await this.messaging.connectExtensionSigner()
        return
      }
      if (isSharedLoginEnabled()) {
        const nip07 = (globalThis.window as (Window & { nostr?: { getPublicKey(): Promise<string> } }) | undefined)?.nostr
        if (!nip07) throw new Error('Install or enable a Nostr signer extension.')
        const pubkey = await nip07.getPublicKey()
        if (!/^[a-f0-9]{64}$/i.test(pubkey)) throw new Error('Invalid account from signer.')
        const account = await sharedLogin.registerExtension({ pubkey })
        if (account) {
          await this.messaging.loginWithShared({ pubkey: account.pubkey, name: account.name, persistSelection: false })
          return
        }
      }
      const next = await this.messaging.loginWithExtension({})
      if (isSharedLoginEnabled() && next?.ownerPubkey) sharedLogin.selectLocalAccount(next.ownerPubkey)
    })
  }
  create(name: string) {
    return this.login(async () => {
      if (isSharedLoginEnabled()) {
        const trimmed = name.trim()
        const recovery = await import('../recovery-words.ts'), words = recovery.newWords()
        const account = await sharedLogin.importNsec(nsecEncode(recovery.profileSecret(words)))
        if (account) {
          await this.messaging.loginWithShared({ pubkey: account.pubkey, name: trimmed || account.name, freshOwner: true, persistSelection: false, words, wordsMadeHere: true })
          if (trimmed) await this.messaging.updateProfile({ name: trimmed })
          resetPeople(); warmProfiles([this.state.ownerPubkey])
          return
        }
      }
      await createProfileWithOptionalName(this.messaging, name)
      if (isSharedLoginEnabled() && this.state.ownerPubkey) sharedLogin.selectLocalAccount(this.state.ownerPubkey)
      resetPeople(); warmProfiles([this.state.ownerPubkey])
    })
  }
  /** The key goes straight from its field to messaging; it is never kept here. */
  async loginWithKey(input: HTMLInputElement | HTMLTextAreaElement) {
    let key = input.value, words: string | undefined
    if (looksLikeWords(key)) {
      const recovery = await import('../recovery-words.ts')
      // One mistyped word is put right in its place. Nobody types the other eleven again.
      try { key = words = recovery.readWords(key) } catch (cause) { this.accountError = cause.message; this.renderAccount(); return }
    }
    input.value = ''
    return this.login(async () => {
      if (isSharedLoginEnabled()) {
        const account = await sharedLogin.importNsec(words ? nsecEncode((await import('../recovery-words.ts')).profileSecret(words)) : key)
        if (account) {
          await this.messaging.loginWithShared({ pubkey: account.pubkey, name: account.name, persistSelection: false, words })
          backupReminder.saved(account.pubkey)
          return
        }
      }
      const next = await this.messaging.loginWithKey({ key })
      // Whoever types the key in has it saved already.
      if (next?.ownerPubkey) backupReminder.saved(next.ownerPubkey)
      if (isSharedLoginEnabled() && next?.ownerPubkey) sharedLogin.selectLocalAccount(next.ownerPubkey)
    })
  }
  unlock(input: HTMLInputElement) { const password = input.value; input.value = ''; return this.login(() => this.messaging.unlock(password)) }
  connectRemote(bunker: string, forChat = false) {
    this.controller?.abort(); this.controller = new AbortController()
    const signal = this.controller.signal
    Object.assign(this.connect, {forChat, late: false})
    // Nothing tells us that nobody is there, so say what else works instead of waiting in silence.
    const late = setTimeout(() => { this.connect.late = true }, CONNECT_LATE_MS)
    signal.addEventListener('abort', () => clearTimeout(late))
    return this.login(async () => {
      await this.messaging[this.signingOnly ? 'connectPostingSigner' : 'loginWithSigner']({bunkerLink: bunker.trim() || undefined, signal,
        onConnectionLink: link => { this.connect.hidden = false; this.connect.link = link; this.connect.href = link },
        onAuthUrl: url => { if (new URL(url).protocol === 'https:') { this.connect.hidden = false; this.connect.href = url; this.connect.label = 'Approve connection' } }})
      this.controller = undefined; this.connect.hidden = true
    }).finally(() => { clearTimeout(late); if (!this.controller || this.controller.signal === signal) this.connect.hidden = true })
  }
  usePostingRemote() { this.signingOnly = true; this.loginView = 'existing'; this.renderAccount(); flushNow(); if (this.remoteOption) this.remoteOption.open = true }
  editDefaults() { const person = personFor(this.state.ownerPubkey); return {name: this.state.displayName || person.name || '', picture: person.pictureUrl || ''} }
  saveProfile(name: string, picture: string) {
    return this.login(async () => {
      await this.messaging.updateProfile({name, picture: picture.trim() || undefined})
      if (this.state.mode === 'shared' && this.state.ownerPubkey && name.trim() && isSharedLoginEnabled()) {
        void getSharedLoginClient().updateAccountMetadata(this.state.ownerPubkey, { name: name.trim() }).catch(() => undefined)
      }
      resetPeople(); warmProfiles([this.state.ownerPubkey]); this.accountStatus = 'Profile saved'
    })
  }
  openInvite() { return this.withBusy(async () => { const peer = await this.messaging.acceptInvite(this.pendingInvite); this.pendingInvite = null; this.account.hide(); await this.openChat(peer) }).catch(() => {}) }
  openInboxFromAccount() { this.account.hide(); void this.showInbox() }
  openOwnProfile() { this.account.hide(); this.options.onProfile(this.state.ownerPubkey) }
  useSharedAccount(pubkey: string, name?: string) {
    return this.login(async () => {
      const trimmedName = name?.trim() || undefined
      await this.messaging.loginWithShared({ pubkey, name: trimmedName, persistSelection: false })
      if (isSharedLoginEnabled()) {
        await sharedLogin.selectSharedAccount(pubkey, {
          ...(trimmedName ? { name: trimmedName } : {}),
          syncGlobal: true,
        })
      }
    })
  }
  removeSharedAccount(pubkey: string, label?: string) {
    const name = label?.trim() || profileLabel(pubkey)
    const confirmFn = globalThis.confirm
    if (typeof confirmFn === 'function' && !confirmFn(`Remove ${name} from Iris Login? Copy your backup key first, or you can’t get back in.`)) {
      return Promise.resolve()
    }
    return this.withBusy(async () => {
      const removed = await sharedLogin.removeAccount(pubkey)
      if (!removed) throw new Error('Could not remove this profile from Iris Login.')
      this.sharedAccounts = this.sharedAccounts.filter(account => account.pubkey !== pubkey)
      if (this.state.status === 'ready' && this.state.mode === 'shared' && this.state.ownerPubkey === pubkey) {
        await this.messaging.lock()
        await sharedLogin.signOut({ localOnly: true })
      }
    }).catch(() => {})
  }
  lock() {
    const wasShared = this.state.mode === 'shared'
    return this.login(async () => {
      await this.messaging.lock()
      if (isSharedLoginEnabled()) {
        await sharedLogin.signOut({ localOnly: !wasShared })
        await this.refreshSharedAccounts()
      }
    })
  }
  copyId() { return navigator.clipboard.writeText(npubEncode(this.state.ownerPubkey)).then(() => { this.accountStatus = 'Profile ID copied' }).catch(this.fail) }
  /** How to save the way back into this profile, or null when a signer or an extension keeps its key. */
  backup():ProfileBackup|null {
    if (this.preview || this.state.status !== 'ready') return null
    if (this.state.recoveryWords) return { words: () => this.showWords() }
    if (this.state.mode === 'shared' && this.state.ownerPubkey) return { url: getSharedLoginBackupUrl(npubEncode(this.state.ownerPubkey), getSharedLoginOrigin()) }
    if (this.state.mode !== 'local') return null
    return { copy: async () => navigator.clipboard.writeText(await this.messaging.exportKey()) }
  }
  /** Shows the twelve words, and has them checked when nobody did that yet. True once they are written down. */
  async showWords() {
    const owner = this.state.ownerPubkey, kept = this.messaging.recoveryWords()
    if (!kept) throw new Error('This device doesn’t keep any words.')
    const {showRecoveryWords} = await import('./recovery-words-ui.ts')
    const saved = await showRecoveryWords({words: kept.words, saved: backupReminder.isSaved(owner), money: await this.options.wordsCoverMoney?.().catch(() => false) ?? false, orders: !!this.state.serverCopy?.on})
    if (saved) backupReminder.saved(owner)
    this.renderAccount()
    return saved
  }
  private copiedTimer: ReturnType<typeof setTimeout> | undefined
  copyBackup() {
    return this.withBusy(async () => {
      await navigator.clipboard.writeText(await this.messaging.exportKey()); this.backupCopied = true
      clearTimeout(this.copiedTimer); this.copiedTimer = setTimeout(() => { this.backupCopied = false }, 2000)
    }).catch(() => {})
  }
  /** New chat, as in Iris Chat: show your invitation as a QR code with share and copy. */
  showInvitePanel() {
    if (this.state.status !== 'ready') { this.showAccount(); return }
    this.newChat = !this.newChat
    if (!this.newChat) { this.invitePanel = null; return }
    void this.withBusy(async () => {
      const [url, {default: qrcode}] = await Promise.all([this.messaging.inviteUrl(), import('qrcode-generator')])
      const qr = qrcode(0, 'M'); qr.addData(url); qr.make()
      if (this.newChat) this.invitePanel = {url, qr: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(qr.createSvgTag({cellSize: 4, margin: 16, scalable: true}))}
    }).catch(() => {})
  }
  shareInvite() {
    const url = this.invitePanel?.url; if (!url) return
    if (navigator.share) void navigator.share({title: 'Chat with me on Iris Market', url}).catch(() => {})
    else void navigator.clipboard.writeText(url).then(() => { this.chatStatus = 'Invitation link copied.' }).catch(() => {})
  }
  copyInvite() { return this.withBusy(async () => { await navigator.clipboard.writeText(await this.messaging.inviteUrl()); this.accountStatus = this.chatStatus = 'Private invitation copied.' }).catch(() => {}) }
  revoke(pubkey: string) { return this.withBusy(() => this.messaging.revokeDevice(pubkey)).catch(() => {}) }

  // Messages settings.
  setReceipt(key: 'delivered' | 'seen', input: HTMLInputElement) {
    this.receiptError = ''
    void this.messaging.setReceiptPreferences({[key]: input.checked}).catch(() => { input.checked = this.state.receiptPreferences?.[key] !== false; this.receiptError = 'Could not save this preference. Try again.' })
  }
  async editRetention() {
    await this.restored; const owner = this.state.ownerPubkey
    const guest = this.state.status === 'signed-out'
    if (guest) await this.loadGuest()
    editChatTimer({policy: guest ? this.guestPolicy : this.state.retention ?? follow, save: async p => {
      if (guest) { if (this.state.status !== 'signed-out') throw Error('Profile changed.'); await this.options.guestNotices.guestHistory(p); await this.loadGuest(); this.renderInbox() }
      else { if (this.state.ownerPubkey !== owner || this.state.status !== 'ready') throw Error('Profile changed.'); await this.messaging.setRetention(p) }
      this.renderAccount()
    }})
  }

  // Messages actions.
  /** Back to the list of conversations. What was typed stays with its conversation. */
  leaveChat() {
    if (!this.selected) return
    this.drafts.select('', this.chatText); this.chatText = ''; this.chatError = ''
    this.selected = null; this.selectedContext = undefined
    if (this.inbox.open) this.options.onMessagePage()
    this.renderInbox()
  }
  chooseRow(row: ChatRowView) { this.selectChat(row.pubkey, undefined, row.context, row.key); this.renderInbox() }
  setThreadMode(mode: boolean) {
    this.threadMode = mode
    try { localStorage.setItem('market-message-grouping', mode ? 'threads' : 'people') } catch {}
    if (this.selected) this.selectChat(this.selected)
    this.renderInbox()
  }
  startChat() {
    const input = this.chatRecipient.trim(); this.chatError = ''
    ;(async () => {
      this.selectChat(input.includes('://') ? await this.messaging.acceptInvite(input) : normalizePublicKey(input))
      await this.messaging.open(this.selected); this.chatRecipient = ''; this.newChat = false; this.invitePanel = null; this.renderInbox()
    })().catch(error => { this.chatError = error.message })
  }
  send() {
    const text = this.chatText.trim(), peer = this.selected, context = this.selectedContext, key = this.selectionKey(), chosen = this.chatPhotos, owner = this.state.ownerPubkey
    if (!text && !chosen.length || !peer || this.sendingPhotos) return
    this.sendDisabled = true; this.chatError = ''; this.sendingPhotos = !!chosen.length
    void (async () => {
      const links: string[] = []
      for (const photo of chosen) links.push(photo.link ??= await this.photos.send(photo.file, {number: links.length + 1}))
      const [code] = cashuTokens(text)
      if (code && await this.wasUsed(code)) throw new Error('This payment code was already used, so it holds no money. It was not sent.')
      if (this.state.ownerPubkey !== owner) return
      await this.messaging.send(peer, [text, ...links].filter(Boolean).join('\n'), context)
      this.drafts.clear(key); this.words.write(this.wordsName(key), ''); if (this.selectionKey() !== key) return
      if (this.chatText.trim() === text) this.chatText = ''
      this.clearPhotos(chosen)
    })().catch(error => { this.chatError = this.selectionKey() === key || !chosen.length ? error.message : 'Your photo was not sent. Open that conversation and send it again.' })
      .finally(() => { this.sendingPhotos = false; this.sendDisabled = !this.state.canSend })
  }
  /** A code that was used before would look like a payment to whoever sends it. Without an answer the message goes out as it is. */
  private async wasUsed(code: string) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<false>(done => { timer = setTimeout(() => done(false), CODE_CHECK_MS) })
    return Promise.race([this.options.isCodeUsed?.(code).catch(() => false), late]).finally(() => clearTimeout(timer))
  }
  addPhotos(files: Iterable<File>) {
    const chosen = [...files], photos = chosen.filter(file => /^image\/(jpeg|png|webp)$/i.test(file.type)), room = MAX_CHAT_PHOTOS - this.chatPhotos.length
    this.chatError = photos.length < chosen.length ? 'Choose JPEG, PNG or WebP photos.' : photos.length > room ? `Send up to ${MAX_CHAT_PHOTOS} photos at a time.` : ''
    this.chatPhotos = [...this.chatPhotos, ...photos.slice(0, room).map(file => ({file, url: URL.createObjectURL(file)}))]
  }
  /** Removes these photos from the draft, or all of them. */
  clearPhotos(gone = this.chatPhotos) {
    for (const photo of gone) URL.revokeObjectURL(photo.url)
    this.chatPhotos = this.chatPhotos.filter(photo => !gone.includes(photo))
  }
  forgetPhotos() {
    this.clearPhotos(); this.photoShown = null; this.photos.forget()
    for (const url of this.photoUrls.values()) URL.revokeObjectURL(url)
    this.photoUrls.clear()
  }
  /** A photo of a message, ready to show. The bytes decide what it is, never its name. */
  async openPhoto(nhash: string) {
    const known = this.photoUrls.get(nhash)
    if (known) {
      this.photoUrls.delete(nhash); this.photoUrls.set(nhash, known)
      return known
    }
    const owner = this.state.ownerPubkey, bytes = await this.photos.open(nhash), type = photoType(bytes)
    if (!type || this.state.ownerPubkey !== owner) throw new Error('Not a photo')
    const already = this.photoUrls.get(nhash)
    if (already) {
      this.photoUrls.delete(nhash); this.photoUrls.set(nhash, already)
      return already
    }
    while (this.photoUrls.size >= MAX_PHOTO_URLS) {
      let evictKey: string | undefined
      for (const [key, value] of this.photoUrls) {
        if (value !== this.photoShown) { evictKey = key; break }
      }
      if (!evictKey) break
      const evicted = this.photoUrls.get(evictKey)!
      this.photoUrls.delete(evictKey)
      URL.revokeObjectURL(evicted)
    }
    const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], {type}))
    this.photoUrls.set(nhash, url)
    return url
  }
  async saveFile(nhash: string, name: string) {
    this.chatError = ''
    try {
      const url = URL.createObjectURL(new Blob([await this.photos.open(nhash) as Uint8Array<ArrayBuffer>], {type: 'application/octet-stream'}))
      const link = document.createElement('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 60_000)
    } catch { this.chatError = 'This file can’t be opened. It may no longer be available.' }
  }
  react(revision: number, item: HTMLElement, messageId: string, emoji: string) {
    if (!this.selected || !this.active(revision)) return
    const openPicker = item.querySelector<HTMLDetailsElement>('.chat-reaction-picker')
    if (openPicker) openPicker.open = false
    void this.messaging.react(this.selected, messageId, emoji).catch(error => { this.chatError = error.message })
  }
  editConversationTimer(peer: string, seconds: number | null) { editChatTimer({seconds, save: value => this.messaging.setChatTimer(peer, value)}) }
  showPerson(pubkey: string) { this.inbox.hide(); this.options.onProfile(pubkey) }
  showOrder(id: string) { this.inbox.hide(); this.options.onOrder(id) }
  inboxClosed() { this.pickerState.reset(); this.inboxRevision++; this.visibleProse.clear(); this.clearMessages(); this.syncUnread() }
  refreshUnread = () => { if (!document.hidden) void this.messaging.refreshHistory().catch(() => {}); this.syncUnread(); if (this.inbox.open) this.renderInbox() }
  uncovered = () => { this.syncUnread(); if (this.inbox.open) this.scheduleSeen() }
}
