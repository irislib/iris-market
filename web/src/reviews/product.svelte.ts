import {flushSync} from 'svelte'
import type {Event} from 'nostr-tools/core'
import {buildProductReviewDraft, loadProductReviews, parseProductReview, PRODUCT_REVIEW_LIMITS, productReviewControlFilters, productReviewFilters, productReviewsFromEvents} from '../product-reviews.ts'
import type {ProductReview} from '../product-reviews.ts'
import type {ReviewQuery, ReviewSubscribe} from '../reviews.ts'

export interface ProductReviewOptions {
  listing: {id: string; author?: string; eventId?: string}; query?: ReviewQuery; subscribe?: ReviewSubscribe; preview?: boolean; onProfile?: (pubkey: string) => void
  /** True when this person may review the item, for example after a delivered order. */
  canWrite?: () => boolean
  /** Signs and queues a public review event; resolves with the signed event. */
  publish?: (draft: ReturnType<typeof buildProductReviewDraft>) => Promise<any>
}

/** Product recommendations for one listing address, live while it is shown; buyers with a delivered order can add theirs. */
export class ProductReviews {
  reviews = $state.raw<ProductReview[]>([])
  notice = $state('')

  readonly target: string
  readonly query: ReviewQuery | undefined
  readonly preview: boolean
  private readonly onProfile: (pubkey: string) => void
  closed = false
  writing = $state(false)
  busy = $state(false)
  error = $state('')
  readonly canWrite: () => boolean
  private readonly eventId: string | undefined
  private readonly publishDraft: ProductReviewOptions['publish']
  private loaded = false
  private readonly subscribe: ReviewSubscribe | undefined
  /** Everything known about these reviews, including what removes them. */
  private readonly events = new Map<string, Event>()
  private live: {close(): void} | undefined
  private controls: {close(): void} | undefined
  private controlKey = ''
  private drawTimer: ReturnType<typeof setTimeout> | undefined
  private loading: Promise<void> | undefined
  private controller: AbortController | undefined
  private expiryTimer: ReturnType<typeof setTimeout> | undefined

  constructor(target: string, {listing, query, subscribe, preview = false, onProfile = () => {}, canWrite = () => false, publish}: ProductReviewOptions) {
    this.eventId = listing?.eventId
    this.target = target; this.query = query; this.subscribe = subscribe; this.preview = preview; this.onProfile = onProfile
    this.canWrite = () => !preview && !!publish && canWrite(); this.publishDraft = publish
  }

  async submit(recommend: boolean, body: string) {
    if (this.busy || !this.publishDraft) return false
    this.busy = true; this.error = ''
    try {
      const signed = await this.publishDraft(buildProductReviewDraft({address: this.target, eventId: this.eventId, recommend, body}))
      const review = parseProductReview(signed, this.target)
      // Show the reader's review immediately; the relay copy is the same event.
      this.add([signed])
      this.show([review, ...this.reviews.filter(item => item.author !== review.author)])
      this.writing = false; this.notice = 'Thanks! Your review is public.'
      return true
    } catch (cause) { this.error = cause?.message || 'Could not publish your review.'; return false }
    finally { this.busy = false }
  }

  open(pubkey: string) { if (!this.closed) this.onProfile(pubkey) }

  /** Show reviews and drop each one when its expiration passes. */
  private show(reviews: ProductReview[]) {
    if (this.closed) return
    clearTimeout(this.expiryTimer)
    this.reviews = reviews
    const expirations = reviews.flatMap(review => review.event.tags.filter(tag => tag[0] === 'expiration').map(tag => Number(tag[1]) * 1000))
    if (expirations.length) this.expiryTimer = setTimeout(() => {
      if (this.closed) return
      this.show(productReviewsFromEvents(this.reviews.map(review => review.event), this.target))
      flushSync()
    }, Math.min(2147483647, Math.max(1, Math.min(...expirations) - Date.now())))
  }

  private add(events: Event[]) {
    for (const event of events) if (this.events.has(event.id) || this.events.size < PRODUCT_REVIEW_LIMITS.events) this.events.set(event.id, event)
  }

  /** Follow new versions and deletions of the reviews that are known by now. */
  private follow() {
    if (this.closed || !this.subscribe) return
    const filters = productReviewControlFilters([...this.events.values()]), key = JSON.stringify(filters)
    if (!filters.length || key === this.controlKey) return
    this.controlKey = key; this.controls?.close()
    this.controls = this.subscribe(filters, {onEvent: event => this.receive(event)})
  }

  private receive(event: Event) {
    if (this.closed || this.events.has(event.id)) return
    this.add([event])
    // The first lookup shows everything at once, so a deleted review doesn't appear for a moment.
    if (!this.loaded || this.drawTimer !== undefined) return
    this.drawTimer = setTimeout(() => {
      this.drawTimer = undefined
      if (this.closed) return
      this.show(productReviewsFromEvents([...this.events.values()], this.target)); this.follow()
      flushSync()
    }, 100)
  }

  private read(): Promise<void> {
    if (this.closed || this.preview) return Promise.resolve()
    if (this.loading) return this.loading
    if (!this.query) { this.notice = ''; this.loaded = true; this.show(this.reviews); return Promise.resolve() }
    this.live ??= this.subscribe?.(productReviewFilters(this.target), {onEvent: event => this.receive(event)})
    const request = new AbortController(), query = this.query
    this.controller = request; this.notice = ''
    this.loading = (async () => {
      try {
        const result = await loadProductReviews(this.target, {query, signal: request.signal})
        if (this.closed || request.signal.aborted) return
        this.notice = result.limited ? 'Showing recent reviews.' : ''; this.add(result.events)
      } catch { /* The subscription brings the reviews as soon as there is a connection. */ }
      finally { this.loading = undefined }
      if (this.closed || request.signal.aborted) return
      this.loaded = true
      this.show(productReviewsFromEvents([...this.events.values()], this.target)); this.follow()
    })()
    return this.loading
  }

  start() { return this.loaded ? Promise.resolve() : this.read() }
  destroy() { this.closed = true; this.controller?.abort(); this.live?.close(); this.controls?.close(); clearTimeout(this.expiryTimer); clearTimeout(this.drawTimer) }
}
