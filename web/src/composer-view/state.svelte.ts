import {flushSync} from 'svelte'
import {decodeGeohash,locationHash} from '../map/geohash.ts'
import type {createPlaceSearch} from '../places/search.ts'
import {exactListingPoint, listingPin} from '../map/listing-pin.ts'
import {createAreaMemory, stickyArea} from '../map/area-memory.ts'
import type {areaName as AreaNameFn} from '../places/area-name.ts'
import {currentPosition} from '../location-filter.ts'
import {composerTradeTools} from '../marketplace-tools.ts'
import {byId, formFields} from '../dom.ts'
import {parseEvent} from '../market.ts'
import {createDraftFiles, type DraftFile, type PriceNode} from '../composer-preview.ts'
import {DEFAULT_EXPIRY, relativeExpiry} from '../expiry.ts'
import {courierListingType,isTransportCategory,isTransportTag,serviceWords} from '../transport-type.ts'
import {validateDelivery} from '../delivery.ts'
import {typedPrice} from '../currency.ts'
import {listingDrafts, type KeptListing, type ListingDrafts} from '../composer-draft.ts'
import {parseServiceAreas} from '../service-area.ts'
import {setupServiceAreaPicker} from '../service-area-ui.ts'
import type {Surface} from '../surface.ts'
import {
  closedListingDraft,composerControlState,createAttachmentSelection,deliveryPreviewLabel,listingDraft,revisedListingDraft,signedListingPublication,
} from '../composer.ts'

export interface ComposerOptions {
  account: any; isPreview: () => boolean; onPublished: (event: any, receipt?: any, showSaved?: boolean) => void
  defaultCurrency?: () => string; loadUploader?: () => Promise<any>; page?: HTMLElement
  onNavigate?: () => void; onClose?: () => void; priceNode?: PriceNode
  /** False while people browsing the default network cannot see this poster yet. */
  discoverable?: () => boolean
  /** Where a listing that was begun waits for its writer. */
  drafts?: ListingDrafts | null
}
type AreaPicker = ReturnType<typeof setupServiceAreaPicker>
export interface ComposerPreview {draft: any; files: DraftFile[]; delivery: string | null; area?: AreaPicker; areaInMedia: boolean; areaReused?: boolean}

const DELIVERY_HINT = 'Buyers see the cost before they order, and it is added to the total.'

/**
 * Form values stay in their native controls (form reset, FormData and the trade
 * tools read and write them directly); this state holds what the view renders.
 */
export class ComposerState {
  heading = $state('Post a listing')
  reviewing = $state(false)
  busy = $state(false)
  error = $state('')
  progress = $state('')
  publishLabel = $state('Publish listing')
  /** Feeds only show followed accounts, so a new poster reads how people will find the listing. */
  unfollowed = $state(false)
  side = $state('offer')
  /** True when the reviewed listing reuses an earlier, neighbouring public area. */
  areaReused = false
  /** Recent public areas of the signed-in profile, kept only in this browser. */
  private areaMemory = createAreaMemory(globalThis.localStorage, () => this.options.account.state().ownerPubkey || '')
  pinHint = $state('Only a wider area, about 20–40 km across, is public.')
  category = $state('other')
  areaHidden = $state(false)
  /** Offering escrow services: what, where and how to deliver need no asking. */
  escrowService = $state(false)
  shippingEnabled = $state(false)
  countries = $state<string[]>([])
  canRemoveDelivery = $state(false)
  deliveryHint = $state(DELIVERY_HINT)
  keepLabel = $state('Keep current')
  editing = $state.raw<any>(null)
  files = $state.raw<{file: File; uploaded: boolean}[]>([])
  preview = $state.raw<ComposerPreview | undefined>()
  controls = $derived(composerControlState({busy: this.busy, editing: !!this.editing, shippingEnabled: this.shippingEnabled, category: this.category}))

  readonly options: ComposerOptions
  readonly dialog: Surface
  readonly areaPicker: AreaPicker
  readonly selection: ReturnType<typeof createAttachmentSelection>
  form!: HTMLFormElement
  headingNode!: HTMLHeadingElement
  mapPin!: HTMLDetailsElement
  areaEditor!: HTMLDetailsElement
  tradeTools!: ReturnType<typeof composerTradeTools>

  private draftId: string = crypto.randomUUID()
  private pendingEvent: any
  private pendingShipping: any
  private shippingTouched = false
  pendingOpen = false
  private currencyTouched = false
  private uploader: any
  private uploadController: AbortController | null | undefined
  private filePosition = {index: 0, total: 0}
  private reviewedValues: Record<string, any> | undefined
  private reviewOwner: string | undefined
  private localFiles: ReturnType<typeof createDraftFiles> | undefined
  private areaTouched = false
  private areaPreview: AreaPicker | undefined
  private removeExistingDelivery = false
  private initialTransportType = ''
  private preservedTransportTags: string[] = []
  private pinTouched = false
  private pinRequest = 0

  constructor(options: ComposerOptions, dialog: Surface) {
    this.options = options
    this.dialog = dialog
    this.areaPicker = setupServiceAreaPicker({onChange: () => { this.areaTouched = true; this.clearPending() }, onPlace: name => { if (!this.fields.location.value.trim()) this.fields.location.value = name }})
    const {account, loadUploader = () => import('../uploads.ts')} = options
    this.drafts = options.drafts === undefined ? listingDrafts() : options.drafts
    this.selection = createAttachmentSelection(async (file, uploadOptions) => {
      if (!this.uploader) {
        const module = await loadUploader()
        this.uploader = module.createMediaUploader({signEvent: draft => account.messaging.signEvent(draft), getCacheMiB: () => Number(byId('map-cache')?.value) || 128, onProgress: step => {
          const phase = {preparing: 'Preparing', uploading: 'Uploading', verifying: 'Checking', complete: 'Checking'}[step.phase] || 'Uploading'
          this.progress = `${phase} file ${this.filePosition.index + 1} of ${this.filePosition.total}…`
        }})
      }
      return this.uploader.upload(file, uploadOptions)
    })
  }

  get fields() { return formFields(this.form) }
  private get precision() { return this.form.querySelector<HTMLSelectElement>('[name=pinPrecision]') }
  /** Every change to the form comes through here. */
  private clearPending() { this.pendingEvent = null; this.pendingShipping = null; this.keep() }

  // What was written stays in this browser, so a reload or a closed tab loses nothing.
  private readonly drafts: ListingDrafts | null
  private recalled: {owner: string; from?: string; draft?: KeptListing; files?: File[]} | undefined
  private keepTimer?: ReturnType<typeof setTimeout>
  private keptFor: string | undefined
  private keptFiles = ''
  private get owner(): string { return this.options.account.state().ownerPubkey || '' }
  /** Reads what this person left here before, also from before they signed in. */
  async recall() {
    const owner = this.owner
    if (!this.drafts || this.recalled?.owner === owner) return
    const mine: ComposerState['recalled'] = this.recalled = {owner}
    for (const from of new Set([owner, ''])) {
      const found = await this.drafts.read(from).catch(() => undefined)
      if (this.recalled !== mine) return
      if (!found) continue
      Object.assign(mine, found, {from})
      if (this.dialog.open && this.refill()) this.resumed = true
      return
    }
  }
  /** Puts it back into an empty form. */
  private refill() {
    const {draft, files = [], from} = this.recalled ?? {}
    if (!draft || this.busy || this.editing || this.reviewedValues || this.written) return false
    this.recalled = {owner: this.owner}
    for (const field of this.ownFields()) {
      const value = draft.values[field.name]
      if (typeof value === 'boolean') field.checked = value; else if (value !== undefined) field.value = value
    }
    this.draftId = draft.id; this.keptFor = from; this.side = draft.side; this.escrowService = draft.escrowService; this.countries = draft.countries
    this.shippingTouched = draft.touched.shipping; this.pinTouched = draft.touched.pin; this.currencyTouched = draft.touched.currency; this.expiryChosen = draft.touched.expiry
    this.areaPicker.setValue(draft.areas); this.areaTouched = draft.touched.area; this.areaEditor.open = !!draft.areas
    this.tradeTools.restore(draft.trade); this.mapPin.open = !!this.fields.pinCoordinates.value
    try { this.selection.add(files) } catch {}
    this.keptFiles = this.fileNames()
    this.paintFiles(); this.paintPin(); this.paintDelivery(); this.syncAreaEditor()
    return true
  }
  /** The plain fields of this form, without those the trade tools and the area picker look after. */
  private ownFields() {
    const trade = this.form.querySelector('.post-trade-tools'), picker = this.areaPicker.element
    return ([...this.form.elements] as HTMLInputElement[]).filter(field => field.name && field.name !== 'side' && field.type !== 'file' && !trade?.contains(field) && !picker.contains(field))
  }
  private fileNames() { return this.selection.items().map(({file}) => [file.name, file.size, file.lastModified].join('/')).join('\n') }
  private keep() {
    clearTimeout(this.keepTimer)
    if (this.drafts && !this.editing) this.keepTimer = setTimeout(() => this.keepNow(), 300)
  }
  private keepNow() {
    clearTimeout(this.keepTimer); this.keepTimer = undefined
    if (!this.drafts || this.editing) return
    const owner = this.owner, before = this.keptFor
    if (before !== undefined && (before !== owner || !this.written)) { void this.drafts.remove(before, this.draftId).catch(() => {}); this.keptFor = undefined; this.keptFiles = '' }
    if (!this.written) return
    const values = Object.fromEntries(this.ownFields().map(field => [field.name, field.type === 'checkbox' ? field.checked : field.value]))
    const names = this.fileNames(), files = this.keptFor === undefined || names !== this.keptFiles ? this.selection.items().map(({file}) => file) : undefined
    this.keptFor = owner; this.keptFiles = names
    void this.drafts.write(owner, {id: this.draftId, values, side: this.side, countries: [...this.countries], areas: this.areaPicker.getValue(), trade: this.tradeTools.written(), escrowService: this.escrowService,
      touched: {shipping: this.shippingTouched, pin: this.pinTouched, currency: this.currencyTouched, area: this.areaTouched, expiry: this.expiryChosen}}, files).catch(() => {})
  }

  /** Runs once the form is in the document: the trade tools insert their own controls into it. */
  attach() {
    this.tradeTools = composerTradeTools(this.form, () => this.escrowService ? 'escrow' : this.category === 'transport' ? 'transport' : 'goods', () => this.side === 'request')
    this.fields.category.value = 'other'
    this.resetExpiry()
    this.dialog.addEventListener('close', () => { this.pinRequest++; this.uploadController?.abort(); this.releasePreview(); this.areaPicker.hide() })
  }

  // Pin
  /** Place suggestions for the typed location; the search runs on this device. */
  placeSuggestions = $state.raw<{label: string; value: string; lat: number; lng: number}[]>([])
  private placeSearch?: ReturnType<typeof createPlaceSearch>
  private placeSearchPromise?: Promise<ReturnType<typeof createPlaceSearch>>
  private areaNameFn?: typeof AreaNameFn
  private areaNamePromise?: Promise<typeof AreaNameFn>
  private placeTicket = 0
  private placeTimer?: ReturnType<typeof setTimeout>
  private preloadAreaName() {
    if (this.areaNameFn) return Promise.resolve(this.areaNameFn)
    return this.areaNamePromise ??= import('../places/area-name.ts').then(({areaName}) => {
      this.areaNameFn = areaName
      return areaName
    })
  }
  searchPlace() {
    clearTimeout(this.placeTimer)
    const ticket = ++this.placeTicket, query = this.fields.location.value.trim()
    if (query.length < 2) { this.placeSuggestions = []; return }
    this.placeTimer = setTimeout(async () => {
      try {
        const searcher = this.placeSearch ?? await (this.placeSearchPromise ??= import('../places/search.ts').then(({createPlaceSearch}) => {
          this.placeSearch = createPlaceSearch()
          return this.placeSearch
        }))
        const results = await searcher.search(query)
        if (ticket === this.placeTicket) this.placeSuggestions = results.slice(0, 5).map(place => ({label: [place.name, place.context || place.contextParts?.[0] || (place.displayName !== place.name ? place.displayName : undefined)].filter(Boolean).join(' · '), value: [place.name, place.context || place.contextParts?.[0]].filter(Boolean).join(', ').slice(0, 160), lat: place.lat, lng: place.lng}))
      } catch { if (ticket === this.placeTicket) this.placeSuggestions = [] }
    }, 300)
  }
  /** Uses a suggested place as the location and puts its point on the map pin. */
  choosePlace(place: {value: string; lat: number; lng: number}) {
    this.placeTicket++; this.placeSuggestions = []
    this.fields.location.value = place.value
    this.setPinPoint(place.lat, place.lng)
    this.mapPin.open = true
  }
  /** Coordinates stay on this device unless Exact is chosen; only the chosen area is published. */
  private setPinPoint(lat: number, lng: number) {
    const pinField = this.fields.pinCoordinates
    pinField.value = lat.toFixed(this.precision.value === 'exact' ? 7 : 5) + ', ' + lng.toFixed(this.precision.value === 'exact' ? 7 : 5)
    pinField.dispatchEvent(new Event('input', {bubbles: true}))
  }
  paintPin() {
    this.pinHint = this.precision.value === 'exact' ? 'Everyone can see this exact place. Use it for a shop or pickup point, not your home.' : 'Only a wider area, about 20–40 km across, is public.'
  }
  changePin() { this.pinTouched = true; this.pinRequest++; this.paintPin(); this.clearPending(); if (this.fields.pinCoordinates.value.trim()) void this.preloadAreaName().catch(() => {}) }
  changePrecision() {
    const legacyHash = locationHash(this.fields.location.value), pinField = this.fields.pinCoordinates
    const legacy = !this.pinTouched && !pinField.value.trim() ? decodeGeohash(legacyHash) : null
    if (legacy) pinField.value = legacy.coordinates[1].toFixed(5) + ', ' + legacy.coordinates[0].toFixed(5)
    this.changePin()
  }
  async useLocation() {
    const request = ++this.pinRequest, id = this.draftId, selected = this.precision.value
    try {
      const {coords} = await currentPosition(navigator.geolocation, selected === 'exact')
      if (request !== this.pinRequest || id !== this.draftId || !this.dialog.open || this.reviewing || this.busy) return
      this.setPinPoint(coords.latitude, coords.longitude)
      this.error = ''
    } catch { if (request === this.pinRequest && id === this.draftId) this.error = 'Location unavailable. Search for a place or enter coordinates.' }
  }

  // Delivery
  private changedDelivery() { this.shippingTouched = true; this.clearPending() }
  paintDelivery() { this.shippingEnabled = this.fields.shippingEnabled.checked }
  toggleDelivery() { this.changedDelivery(); this.paintDelivery() }
  addCountry(select: HTMLSelectElement) {
    if (!select.value) return
    if (!this.countries.includes(select.value)) this.countries = [...this.countries, select.value]
    select.value = ''; this.changedDelivery(); this.paintDelivery()
  }
  removeCountry(code: string) { this.countries = this.countries.filter(value => value !== code); this.changedDelivery(); this.paintDelivery() }
  removeDelivery() {
    this.removeExistingDelivery = true; this.fields.shippingEnabled.checked = false; this.fields.shippingPrice.value = ''; this.countries = []; this.changedDelivery(); this.paintDelivery()
    this.canRemoveDelivery = false; this.deliveryHint = 'Existing delivery will be removed when you publish.'
  }

  // Category, transport and areas
  syncAreaEditor() {
    this.category = this.fields.category.value
    this.areaHidden = this.category !== 'transport' && !this.areaTouched && !this.editing?.serviceAreas
    this.tradeTools?.sync(!!this.editing)
    flushSync()
    if (this.dialog.open && !this.reviewing && !this.areaHidden && this.areaEditor.open) void this.areaPicker.show(); else this.areaPicker.hide()
  }

  // Side
  chooseSide(side: string) { if (this.busy) return; this.side = side; this.tradeTools.sync(!!this.editing); this.clearPending() }

  // Files
  paintFiles() { this.files = this.selection.items() }
  addFiles(input: HTMLInputElement) {
    try { this.selection.add(input.files); this.clearPending(); this.error = ''; this.paintFiles() } catch (cause) { this.error = cause.message } finally { input.value = '' }
  }
  removeFile(index: number) { this.selection.remove(index); this.clearPending(); this.paintFiles() }

  /** Browsers select the edit-only "Keep current" option when it is inserted before the generated choices; a new listing starts at Never. */
  /** New listings expire after 3 months unless the person picks another choice, including Never. */
  expiryChosen = false
  private resetExpiry() { if (!this.editing && (this.fields.expiration.value === 'keep' || !this.expiryChosen)) this.fields.expiration.value = DEFAULT_EXPIRY }
  syncKeepOption() { this.keepLabel = this.editing ? `Keep current (${relativeExpiry(this.editing.expiration)?.replace(/^Expires /, '') || 'never'})` : 'Keep current' }

  /** Native controls the view does not own (trade tools, area picker) follow the busy state directly. */
  setBusy(value: boolean) {
    this.busy = value
    const trade = this.form.querySelector('.post-trade-tools'), picker = this.areaPicker.element
    for (const field of this.form.elements) if (trade?.contains(field) || picker.contains(field)) (field as HTMLInputElement).disabled = value
    this.paintFiles()
    if (!value) { this.paintDelivery(); this.syncAreaEditor(); this.syncKeepOption(); this.tradeTools.sync(!!this.editing) }
    this.publishLabel = value ? 'Saving…' : (this.editing ? 'Save changes' : 'Publish listing')
  }

  // Editor and preview
  releasePreview() { this.localFiles?.close(); this.localFiles = undefined; void this.areaPreview?.destroy(); this.areaPreview = undefined; this.preview = undefined }
  showEditor() {
    this.tradeTools.sync(!!this.editing); this.syncKeepOption(); this.releasePreview(); this.reviewedValues = undefined; this.reviewOwner = undefined
    this.reviewing = false; this.dialog.classList.remove('showing-preview'); this.heading = this.editing ? 'Edit listing' : 'Post a listing'
    this.error = ''; this.progress = ''; this.publishLabel = this.editing ? 'Save changes' : 'Publish listing'; this.syncAreaEditor()
  }
  drawPreview() {
    this.releasePreview()
    const values = this.reviewedValues
    const draft = this.pendingEvent || (this.editing ? revisedListingDraft(values, this.editing) : listingDraft(values, {identifier: this.draftId}))
    const localFiles = this.localFiles = createDraftFiles(this.selection.items().map(item => item.file))
    const delivery = deliveryPreviewLabel(values.shipping === undefined && this.editing?.deliveryCost ? {countries: [], price: this.editing.deliveryCost.price} : values.shipping, String(values.currency || 'EUR'))
    this.areaPicker.hide()
    const areas = parseServiceAreas(draft.tags)
    if (areas) this.areaPreview = setupServiceAreaPicker({value: areas, readOnly: true})
    const areaInMedia = !draft.tags.some(tag => tag[0] === 'image') && !localFiles.items.some(file => file.image)
    this.preview = {draft, files: localFiles.items, delivery, area: this.areaPreview, areaInMedia, areaReused: this.areaReused}
    this.reviewing = true; this.dialog.classList.add('showing-preview'); this.heading = 'Preview'; this.publishLabel = this.editing ? 'Save changes' : 'Publish listing'
    flushSync()
    if (this.areaPreview) void this.areaPreview.show()
  }
  editDraft() { this.showEditor(); flushSync(); this.fields.title.focus() }

  input(event: Event) {
    const name = (event.target as HTMLInputElement).name ?? ''
    if (name.startsWith('shipping')) this.shippingTouched = true
    this.clearPending()
    if (name === 'currency') this.currencyTouched = true
  }

  /** Reads the form into what will be public, or says what is wrong with it. */
  private read(): boolean {
    const {account} = this.options, fields = this.fields
    const values: Record<string, any> = Object.fromEntries(new FormData(this.form)); this.error = ''; this.progress = ''
    if (!this.pinTouched && (this.editing || !fields.pinCoordinates.value.trim())) { delete values.pinCoordinates; delete values.pinPrecision }
    try {
      // An area next to one this profile used before stays that earlier area.
      const pin = values.pinCoordinates && values.pinPrecision !== 'exact' ? listingPin(String(values.pinCoordinates), String(values.pinPrecision)) : null
      const area = pin && stickyArea(pin.hash, this.areaMemory.areas())
      if (pin && area !== pin.hash) values.pinCoordinates = '#' + area
      this.areaReused = !!pin && area !== pin.hash
      // An area without words gets the name of its largest town, from the place list on this device.
      const cell = area ? decodeGeohash(area) : null
      const name = cell && !String(values.location ?? '').trim() && this.areaNameFn ? this.areaNameFn(cell.bounds) : null
      if (cell && !String(values.location ?? '').trim() && !this.areaNameFn) void this.preloadAreaName().then(() => { if (this.reviewing && !this.busy && this.read()) this.drawPreview() }).catch(() => {})
      if (name) values.location = name + ' area'
      values.price = typedPrice(String(values.price ?? ''))
      Object.assign(values, this.tradeTools.choices())
      if (this.editing && (values.transportType === undefined || values.transportType === this.initialTransportType)) {
        if (values.transportType === this.initialTransportType) delete values.transportType
        values.tags = [...String(values.tags || '').split(','), ...this.preservedTransportTags]
      } else if (this.editing && values.transportType === '') values.transportType = 'none'
      if (!this.editing || this.shippingTouched || this.removeExistingDelivery) values.shipping = validateDelivery(fields.shippingEnabled.checked ? {countries: [...this.countries], price: typedPrice(fields.shippingPrice.value)} : null)
      if (this.areaTouched) values.serviceAreas = this.areaPicker.validate()
      this.reviewedValues = values; this.reviewOwner = account.state().ownerPubkey
      return true
    } catch (cause) { this.releasePreview(); this.reviewedValues = undefined; this.error = cause.message; return false }
  }
  /** A look at the finished page, for whoever wants one before publishing. */
  review() {
    if (this.busy || !this.form.reportValidity() || !this.read()) return
    try { this.drawPreview() } catch (cause) { this.releasePreview(); this.reviewedValues = undefined; this.error = cause.message; return }
    const heading = this.headingNode; heading.tabIndex = -1; heading.focus(); heading.scrollIntoView({block: 'start'})
  }

  /** The only path to signing and publication: the explicit Publish control, on the form or under its preview. */
  async publish() {
    if (this.busy) return
    if (!this.reviewing && !this.areaNameFn && (this.pinTouched || this.fields.pinCoordinates.value.trim()) && !this.fields.location.value.trim()) {
      await this.preloadAreaName().catch(() => {})
    }
    if (!this.reviewing && !this.read()) return
    const {account, isPreview, onPublished} = this.options
    if (!account.state().canSign) { if (!this.reviewing) this.reviewedValues = undefined; this.pendingOpen = true; account.showAccount({posting: true, reason: 'Your listing comes next. Buyers see this name and can write to you here.'}); return }
    this.error = ''; this.progress = ''
    const owner = account.state().ownerPubkey
    try {
      if (isPreview()) throw new Error('Switch to the live market to post.')
      if (this.reviewOwner && this.reviewOwner !== owner) throw new Error('Your profile changed. Check the listing and publish it again.')
      if (this.editing && this.editing.author !== owner) throw new Error('Sign in with the profile that owns this listing.')
    } catch (cause) { this.error = cause.message; return }
    const values = {...this.reviewedValues}
    if (this.pendingEvent && this.pendingEvent.pubkey !== owner || this.pendingShipping && this.pendingShipping.pubkey !== owner) this.clearPending()
    this.uploadController = new AbortController(); const active = this.uploadController; this.setBusy(true)
    try {
      const files = await this.selection.uploadAll({signal: active.signal, onFile: (index, total) => { this.filePosition = {index, total} }})
      if (active.signal.aborted) throw new DOMException('Upload cancelled', 'AbortError')
      if (account.state().ownerPubkey !== owner) throw new Error('Your profile changed. Check the listing and publish it again.')
      if (!this.pendingEvent && account.state().mode !== 'local') this.publishLabel = 'Waiting for signature…'
      const publication = await signedListingPublication(values, {
        previous: this.editing, identifier: this.draftId, attachments: files, pendingEvent: this.pendingEvent, pendingShipping: this.pendingShipping,
        onShipping: event => { this.pendingShipping = event }, signEvent: draft => account.messaging.signEvent(draft),
      })
      const signed = publication.event
      const published = parseEvent(signed)
      this.pendingEvent = signed; this.pendingShipping = publication.shipping
      if (active.signal.aborted) throw new DOMException('Upload cancelled', 'AbortError')
      this.publishLabel = 'Saving…'; this.progress = ''
      const receipts = await account.messaging.publishSignedEvents([...(this.pendingShipping ? [this.pendingShipping] : []), signed])
      if (values.pinCoordinates && values.pinPrecision !== 'exact' && published.geohash) this.areaMemory.remember(published.geohash)
      const showSaved = this.dialog.open
      this.clear(); this.dialog.hide()
      onPublished(signed, receipts.at(-1), showSaved)
    } catch (cause) { this.error = cause.name === 'AbortError' ? 'Upload stopped. Your draft and selected files are still here.' : cause.message || 'Could not publish. Your draft is still here.' }
    finally { this.uploadController = null; this.setBusy(false); this.progress = '' }
  }

  /** Empties the form for a new listing. */
  private clear() {
    if (!this.editing && this.keptFor !== undefined) void this.drafts?.remove(this.keptFor, this.draftId).catch(() => {})
    this.keptFor = undefined; this.keptFiles = ''; this.recalled = undefined
    this.clearPending(); this.editing = null; this.escrowService = false; this.draftId = crypto.randomUUID()
    this.form.reset(); this.fields.category.value = 'other'; this.expiryChosen = false; this.resetExpiry(); this.pinTouched = false; this.pinRequest++; this.paintPin(); this.mapPin.open = false
    this.shippingTouched = false; this.countries = []; this.removeExistingDelivery = false; this.canRemoveDelivery = false; this.paintDelivery()
    this.selection.clear(); this.currencyTouched = false; this.areaPicker.setValue(null); this.areaTouched = false; this.areaEditor.open = false
    this.resumed = false; this.showEditor()
  }
  /** Something in the form would be a pity to lose. */
  private get written() {
    const fields = this.fields
    return !!(fields.pinCoordinates.value.trim() || this.shippingTouched || this.countries.length || fields.shippingEnabled.checked || fields.shippingPrice.value.trim() || fields.transportType.value || this.selection.items().length || this.hasAreaDraft() || this.expiryChosen || ['title', 'description', 'price', 'location', 'image', 'tags'].some(key => fields[key].value.trim()))
  }
  /** Someone comes back to what they left here, and may prefer an empty form or the listing they just asked for. */
  resumed = $state(false)
  private wanted: any
  startOver() {
    if (this.busy) return
    const wanted = this.wanted
    this.clear()
    if (wanted) this.prefill(wanted); else this.open()
    this.fields.title.focus()
  }

  open(filled = false) {
    this.wanted = undefined
    void this.recall(); this.refill()
    this.resumed = !filled && (!!this.editing || this.written)
    const {account, defaultCurrency = () => 'EUR'} = this.options
    this.tradeTools.sync(!!this.editing); this.pendingOpen = false; account.closeAccount(); this.resetExpiry()
    const currency = this.fields.currency
    if (!this.reviewedValues && !this.currencyTouched && currency.value !== defaultCurrency()) { currency.value = defaultCurrency(); this.clearPending() }
    this.error = ''; this.unfollowed = this.options.discoverable?.() === false
    if (this.reviewing && this.reviewedValues) this.drawPreview()
    this.dialog.showModal(); this.syncAreaEditor()
  }

  edit(listing) {
    const {account} = this.options
    if (listing.author !== account.state().ownerPubkey) return
    // A new listing that was begun waits until this one is done.
    if (!this.editing) { this.keepNow(); this.recalled = undefined; this.keptFor = undefined; this.keptFiles = '' }
    this.editing = listing; this.escrowService = false; this.tradeTools.setEditingOffer(listing.escrow); this.draftId = listing.identifier; this.clearPending()
    this.selection.clear(); this.paintFiles()
    const fields = this.fields, precision = this.precision
    this.side = listing.side ?? ''
    for (const key of ['title', 'description', 'price', 'currency', 'location']) fields[key].value = listing[key] ?? ''
    const exact = exactListingPoint(listing.originalTags || [], listing.geohash)
    this.pinRequest++; this.pinTouched = false
    for (const option of [...precision.options]) if (option.dataset.previous) option.remove()
    const originalPrecision = String(listing.geohash?.length || 4)
    if (!exact && ![...precision.options].some(option => option.value === originalPrecision)) { const option = new Option('Area chosen before', originalPrecision); option.dataset.previous = 'true'; precision.add(option) }
    precision.value = exact ? 'exact' : originalPrecision
    // An area pin shows its centre as plain coordinates; the published area stays the same.
    const cell = decodeGeohash(listing.geohash)
    fields.pinCoordinates.value = exact ? exact[1] + ', ' + exact[0] : cell ? cell.coordinates[1].toFixed(5) + ', ' + cell.coordinates[0].toFixed(5) : ''
    this.paintPin(); this.mapPin.open = !!listing.geohash
    // Keep a category from another client editable rather than silently replacing it.
    const category = String(listing.category).toLowerCase()
    const categories = fields.category as unknown as HTMLSelectElement
    for (const option of [...categories.options]) if (option.dataset.previous) option.remove()
    if (category && ![...categories.options].some(option => option.value === category)) { const option = new Option(category[0].toUpperCase() + category.slice(1), category); option.dataset.previous = 'true'; categories.add(option) }
    categories.value = category || 'other'
    fields.image.value = listing.imageUrl || ''
    this.initialTransportType = isTransportCategory(listing) ? courierListingType(listing) || '' : ''
    this.preservedTransportTags = (listing.tags || []).filter(isTransportTag)
    fields.transportType.value = this.initialTransportType
    fields.tags.value = (listing.tags || []).filter(tag => tag !== listing.category && (!isTransportCategory(listing) || !isTransportTag(tag))).join(', ')
    fields.expiration.value = 'keep'; fields.shippingEnabled.checked = false; fields.shippingPrice.value = ''
    this.countries = []; this.shippingTouched = false; this.removeExistingDelivery = false
    if (listing.deliveryCost) { fields.shippingEnabled.checked = true; fields.shippingPrice.value = listing.deliveryCost.price }
    // Destinations stay as they were until they are chosen again.
    const hasDelivery = !!listing.originalTags?.some(tag => tag[0] === 'shipping_option')
    this.canRemoveDelivery = hasDelivery; this.paintDelivery()
    this.deliveryHint = hasDelivery ? 'Existing delivery options are kept unless you change these fields. Then choose the destinations again.' : DELIVERY_HINT
    this.areaPicker.setValue(listing.serviceAreas ?? null); this.areaTouched = false; this.areaEditor.open = !!listing.serviceAreas
    this.currencyTouched = true; this.showEditor(); this.open(true)
  }

  private hasAreaDraft() { try { return !!this.areaPicker.validate() } catch { return true } }

  prefill(values) {
    this.resetExpiry(); this.refill()
    const fields = this.fields
    if (this.busy || this.editing || this.reviewedValues || this.written && this.formText() !== this.filledWith) {
      this.open(); this.wanted = values; return false
    }
    // What was filled in for them before, and left as it was, makes room.
    if (this.written) this.clear()
    // A service announcement is an ordinary editable listing; publishing still
    // requires the normal explicit preview and Publish action.
    this.side = String(values.side ?? '')
    for (const key of ['category', 'title', 'description', 'price', 'location']) fields[key].value = String(values[key] ?? '')
    const incomingTags = Array.isArray(values.tags) ? values.tags : String(values.tags || '').split(',')
    this.escrowService = incomingTags.includes('escrow-provider')
    this.tradeTools.sync(!!this.editing)
    fields.transportType.value = values.category === 'transport' ? courierListingType({tags: incomingTags}) || '' : ''
    fields.tags.value = incomingTags.filter(tag => values.category !== 'transport' || !isTransportTag(tag)).join(', ')
    this.areaPicker.setValue(values.serviceAreas ?? null); this.areaTouched = Object.hasOwn(values, 'serviceAreas'); this.areaEditor.open = !!values.serviceAreas
    this.showEditor(); this.open(true); flushSync()
    this.filledWith = this.formText(); this.wordedAs = this.transportWords(); return true
  }

  /** The form as it was filled in for somebody who then at most chose another kind of transport. */
  private filledWith = ''
  private formText() { return JSON.stringify([this.side, this.areaPicker.getValue(), this.selection.items().length, ...this.ownFields().filter(field => field.name !== 'transportType').map(field => field.type === 'checkbox' ? field.checked : field.value)]) }
  /** The title and text that came with the kind of transport, until somebody writes their own. */
  private wordedAs?: {title: string; description: string}
  private transportWords() {
    const type = this.fields.transportType.value
    return type === 'parcel' || type === 'passenger' || type === 'both' ? serviceWords(type, this.fields.location.value) : undefined
  }
  changeTransport() {
    const words = this.transportWords(), before = this.wordedAs, untouched = this.formText() === this.filledWith
    if (this.editing || !words) return
    for (const key of ['title', 'description'] as const) if (!this.fields[key].value.trim() || this.fields[key].value === before?.[key]) this.fields[key].value = words[key]
    this.wordedAs = words
    if (untouched) this.filledWith = this.formText()
  }

  async close(listing) {
    const {account, isPreview, onPublished} = this.options
    if (isPreview() || !account.state().canSign || listing.author !== account.state().ownerPubkey) throw Error('Sign in with the profile that posted this.')
    const event = await account.messaging.signEvent(closedListingDraft(listing))
    const receipt = await account.messaging.publishSignedEvent(event)
    onPublished(event, receipt)
  }

  hide({preservePending = false} = {}) { if (!preservePending) this.pendingOpen = false; this.dialog.hide() }

  destroy() { if (this.keepTimer) this.keepNow(); clearTimeout(this.placeTimer); void this.placeSearch?.close(); this.uploadController?.abort(); this.releasePreview(); void this.areaPicker.destroy(); void this.uploader?.close() }
}
