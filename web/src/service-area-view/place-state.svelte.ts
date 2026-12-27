import type {createPlaceSearch, PlaceSearchHint} from '../places/search.ts'
import {createServiceAreaOverlay, SEARCH_AGAIN} from '../service-area-ui.ts'
import type {DeliveryPlace, Coordinates} from '../orders.ts'
import type {createMarketMap} from '../map/index.ts'
import {expectedPlace, parseAddress, suggestedAddress, writtenAddress} from '../places/address.ts'

type FoundPlace = {name: string; displayName?: string; context?: string; contextParts?: string[]; type?: string; approximate?: boolean; suggested?: boolean; lat: number; lng: number}
const NOT_FOUND = 'Not found on the map. The address is used as you wrote it.'
const STATION = /^(station|halt|subway|aerodrome|terminal)$/
/** A flat number or a door code describes the same place. “Street 12” is not “Street 1”, and a town added later may be another one. */
function continues(typed: string, named: string) {
  const [text, start] = [typed.toLowerCase(), named.toLowerCase()], next = text.slice(start.length, start.length + 1), last = start.slice(-1)
  const town = /,.*\p{L}{3}/u
  return text.startsWith(start) && !(town.test(text) && !town.test(start)) && !(/\d/.test(last) && /\d/.test(next) || /\p{L}/u.test(last) && /\p{L}/u.test(next))
}
/** The typed address with the town it was found in, for whoever reads it. */
function withTown(text: string, town: string | undefined) {
  return town && !parseAddress(text)?.town ? `${text}, ${town}`.slice(0, 500) : text
}

export interface DeliveryPlaceInputOptions {
  label: string
  /** Shown above the field in place of `label`. */
  title?: string
  /** Leaves out the map; the address is what matters. */
  plain?: boolean
  optional?: boolean; value?: DeliveryPlace; onChange?: (value: DeliveryPlace) => void; /** `approximate` when the map did not know the house number. */
  onDraftChange?: (value: DeliveryPlace, approximate: boolean) => void
  createMap?: typeof createMarketMap
  geolocation?: Pick<Geolocation, 'getCurrentPosition'>
  /** The other end of the trip, to prefer streets around it. */
  near?: () => Coordinates | undefined
  searchPlaces?: (query: string, hint?: PlaceSearchHint) => Promise<FoundPlace[]>
}

/** Private, transient meeting point editor. Nothing is saved or sent by this control. */
export class DeliveryPlaceState {
  point = $state.raw<Coordinates | undefined>()
  status = $state('')
  /** The search got no answer, which the person can try again. */
  failed = $state(false)
  suggestions = $state.raw<{label: string; choose: () => void}[]>([])
  locateBusy = $state(false)
  /** There is an address to look for. */
  written = $state(false)
  mapReady = $state(false)

  label = $state('')
  readonly optional: boolean
  title = $state('')
  readonly plain: boolean
  readonly root: HTMLElement
  // Keeps the last mounted field: read() still works after destroy, as callers may read a closed form.
  private field: HTMLInputElement | undefined
  get input() { return this.field }
  set input(node: HTMLInputElement | undefined) { if (node) this.field = node }
  details: HTMLDetailsElement | undefined
  choices: HTMLElement | undefined
  canvas: HTMLElement | undefined
  overlay: ReturnType<typeof createServiceAreaOverlay> | null = null

  private readonly options: DeliveryPlaceInputOptions
  private source: ReturnType<typeof createPlaceSearch> | null = null
  private sourcePromise: Promise<ReturnType<typeof createPlaceSearch>> | null = null
  private readonly systemDark = globalThis.matchMedia?.('(prefers-color-scheme: dark)')
  private placeLabel: string
  /** What the field said when the map point was chosen. */
  private named = ''
  /** The map did not know the house number, and nobody has moved the pin to it. */
  private rough = false
  /** Where the typed address was found. The field stays as typed, but whoever reads the address needs the town too. */
  private town: string | undefined
  /** Someone put the pin there, so only they move it. */
  private pinned = false
  private destroyed = false
  private searchTicket = 0
  private locationTicket = 0
  private mapTicket = 0
  private opening = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private map: Awaited<ReturnType<typeof createMarketMap>> | null = null
  private rawMap: any = null

  constructor(root: HTMLElement, options: DeliveryPlaceInputOptions) {
    this.root = root
    this.options = options
    this.label = options.label
    this.optional = options.optional ?? false
    this.title = options.title ?? options.label
    this.plain = options.plain ?? false
    this.point = options.value?.coordinates ? [...options.value.coordinates] as Coordinates : undefined
    this.placeLabel = options.value?.label ?? options.label
    this.named = options.value?.address ?? ''
    this.written = !!this.named
    globalThis.window?.addEventListener('market-themechange', this.themeChanged)
    this.systemDark?.addEventListener('change', this.themeChanged)
  }

  private draft(address: string): DeliveryPlace {
    return {label: this.placeLabel.slice(0, 120), address: this.point ? withTown(address, this.town) : address, ...(this.point ? {coordinates: [...this.point] as Coordinates} : {})}
  }
  read = (): DeliveryPlace => {
    const address = this.input.value.trim()
    if (!address || address.length > 500) { this.input.focus?.(); throw new Error(`Enter the ${this.label.toLowerCase()} address or meeting point.`) }
    return this.draft(address)
  }
  readOptional = (): DeliveryPlace | undefined => this.input.value.trim() ? this.read() : undefined
  private stopLocating() { this.locationTicket++; this.locateBusy = false }
  private changed() {
    this.overlay?.setCenters(this.point ? {pickup: this.point} : {})
    this.options.onDraftChange?.(this.draft(this.input.value.trim()), !!this.point && this.rough)
    if (this.input.value.trim()) this.options.onChange?.(this.read())
  }
  cancelSearch() { this.searchTicket++; clearTimeout(this.timer); this.suggestions = []; this.failed = false }

  choose = (next: Coordinates) => { this.town = undefined; this.place(next, false) }
  private place(next: Coordinates, rough: boolean) {
    if (this.destroyed || next.length !== 2 || !next.every(Number.isFinite) || Math.abs(next[0]) > 180 || Math.abs(next[1]) > 90) return
    this.point = [...next] as Coordinates
    this.rough = rough
    this.pinned = true
    this.named = this.input.value.trim()
    this.stopLocating()
    this.status = this.named ? 'Map point selected.' : 'Map point selected. Add an address or meeting point.'
    this.changed()
  }

  /** The text changed. A home address is looked up only when asked, so a plain field stays quiet. */
  typed = () => {
    if (this.destroyed) return
    this.cancelSearch(); this.stopLocating()
    const text = this.input.value.trim()
    this.written = !!text
    // Whoever put the pin there first now says what is at that place.
    if (this.point && this.pinned && text && !this.named) {
      this.status = /\d|,/.test(text) ? 'The map point stays where you put it. Clear it if this address is somewhere else.' : 'Map point selected.'
      this.changed(); return
    }
    if (this.point && text && (continues(text, this.named) || this.pinned && this.named && text.toLowerCase().startsWith(`${this.named.toLowerCase()},`))) { this.changed(); return }
    this.point = undefined; this.placeLabel = this.label; this.status = ''; this.changed()
    if (!this.plain) this.search(250)
  }
  /** Enter takes the only suggestion, or goes on to the first of several. It never sends the form around it. */
  entered = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || event.isComposing) return
    event.preventDefault()
    if (this.suggestions.length === 1) this.suggestions[0].choose()
    else if (this.suggestions.length) this.choices?.querySelector('button')?.focus()
    else this.input.blur()
  }
  searchAddress = () => this.search(0)
  private async loadSource() {
    if (this.source) return this.source
    if (!this.sourcePromise) {
      this.sourcePromise = import('../places/search.ts').then(({createPlaceSearch}) => {
        const instance = createPlaceSearch()
        if (this.destroyed) { void instance.close(); throw new Error('Destroyed') }
        this.source = instance
        return instance
      })
    }
    return this.sourcePromise
  }

  private search(delay: number, tries = 0) {
    if (this.destroyed) return
    const failed = this.failed
    this.cancelSearch()
    const input = this.input, text = input.value.trim()
    if (text.length < 2) return
    if (!tries) this.status = 'Searching places…'
    this.failed = failed && !!tries
    const ticket = this.searchTicket, active = () => !this.destroyed && ticket === this.searchTicket
    this.timer = setTimeout(async () => {
      try {
        const hint = {near: this.options.near?.(), active}
        const found = this.options.searchPlaces
          ? await this.options.searchPlaces(input.value, hint)
          : await (await this.loadSource()).search(input.value, hint)
        if (!active()) return
        this.failed = false
        // Without a map there is no way to move a pin, so only a house will do, or a station to meet at.
        const results = this.plain ? found.filter(place => place.type === 'house' || STATION.test(place.type ?? '')) : found
        // One house where the text says needs no question. The text stays as typed, with its flat number.
        if (results.length === 1 && results[0].type === 'house' && !results[0].suggested && expectedPlace(text, results[0], this.options.near?.())) { this.take(results[0]); return }
        const street = found.find(place => place.type === 'street' && !place.suggested && expectedPlace(text, place, this.options.near?.()))
        this.status = results.some(place => place.suggested) ? '' : !results.length ? street ? `${street.name} is on the map, but not this number. The address is used as you wrote it.` : this.plain && found.length && !parseAddress(text) ? 'Add a street and number to follow the delivery on the map.' : NOT_FOUND : results.every(place => place.approximate && place.type === 'street') ? 'The map doesn’t know this number. Choose the street, then move the pin to the door.'
          : results.every(place => place.type === 'house') ? 'Is it one of these? If not, add the town.' : ''
        this.suggestions = results.slice(0, 8).map(place => ({
          label: [place.name, place.context || place.contextParts?.[0] || (place.displayName !== place.name ? place.displayName : undefined)].filter(Boolean).join(' · '),
          choose: () => {
            if (!active()) return
            // A typed house number says more than the street that was found for it.
            const typed = parseAddress(text), town = place.context || place.contextParts?.[0]
            if (!typed || place.type !== 'house' && place.type !== 'street') input.value = [place.name, town].filter(Boolean).join(', ').slice(0, 500)
            else if (place.suggested) input.value = [suggestedAddress(place.type === 'house' ? place.name : writtenAddress(place.name, typed.number, place.contextParts), typed), town].filter(Boolean).join(', ').slice(0, 500)
            // Whoever reads the address needs the town as much as the map does.
            else input.value = withTown(text, town)
            this.take(place)
          },
        }))
      } catch {
        if (!active()) return
        this.failed = true
        this.status = 'Place search unavailable. You can enter the address yourself.'
        // A connection that was away for a moment needs no second try by hand.
        if (tries < SEARCH_AGAIN.length) this.search(SEARCH_AGAIN[tries], tries + 1)
      }
    }, delay)
  }

  private take(place: FoundPlace) {
    this.placeLabel = place.name.slice(0, 120)
    const town = place.context || place.contextParts?.[0]
    this.town = place.type === 'house' ? town : undefined
    this.cancelSearch(); this.place([place.lng, place.lat], !!place.approximate); this.pinned = false
    const where = town ? ` in ${town}` : ''
    this.status = place.type === 'house' ? place.approximate ? `Placed near this address${where}.${this.plain ? '' : ' Move the pin on the map if needed.'}` : `Found on the map${where}.`
      : place.approximate ? 'The map doesn’t know this number. Move the pin on the map to the door.' : 'Place selected. Add any entrance or meeting details.'
    this.rawMap?.jumpTo({center: [place.lng, place.lat], zoom: place.type === 'house' ? 17 : 15})
    if (place.approximate && place.type === 'street' && !this.plain && !this.details.open) void this.showMap()
  }

  locate() {
    if (this.destroyed) return
    const api = this.options.geolocation ?? globalThis.navigator?.geolocation
    if (!api) { this.status = 'Location unavailable. Enter an address or choose a map point.'; return }
    const ticket = ++this.locationTicket
    this.locateBusy = true
    api.getCurrentPosition(position => {
      if (this.destroyed || ticket !== this.locationTicket) return
      this.choose([position.coords.longitude, position.coords.latitude])
      this.rawMap?.jumpTo({center: this.point, zoom: 15})
    }, () => {
      if (this.destroyed || ticket !== this.locationTicket) return
      this.locateBusy = false
      this.status = 'Could not get your location. Enter an address or choose a map point.'
    }, {enableHighAccuracy: false, timeout: 10000, maximumAge: 60000})
  }

  clear() { if (this.destroyed) return; this.stopLocating(); this.point = undefined; this.status = ''; this.changed(); if (!this.named && !this.plain) this.search(0) }

  private dark() {
    const appearance = document.documentElement.dataset.appearance
    return appearance === 'dark' || appearance !== 'light' && !!globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches
  }
  themeChanged = () => {
    if (this.map) void this.map.setDark(this.dark()).catch(() => { if (!this.destroyed) this.status = 'Map unavailable. Your entered address is still available.' })
  }

  openMap = async () => {
    if (this.destroyed || !this.details.open) return
    if (this.map) { this.map.resize(); return }
    if (this.opening) return
    this.opening = true
    const ticket = ++this.mapTicket
    const said = this.status
    this.status = 'Loading map…'
    try {
      const factory = this.options.createMap ?? (await import('../map/index.ts')).createMarketMap
      if (this.destroyed || ticket !== this.mapTicket) return
      const instance = await factory(this.canvas, {dark: this.dark(), onError: () => { if (!this.destroyed) this.status = 'Map unavailable. You can enter the address yourself.' }, createOverlay: raw => {
        this.rawMap = raw
        const next = createServiceAreaOverlay(raw, {interactive: true, onPick: this.choose})
        this.overlay = next
        next.setCenters(this.point ? {pickup: this.point} : {})
        raw.getCanvas().setAttribute('aria-label', `${this.label} map. Click a point, or use arrow keys and press Enter.`)
        if (this.point) raw.jumpTo({center: this.point, zoom: 15})
        return next
      }})
      if (this.destroyed || ticket !== this.mapTicket) { await instance.destroy(); return }
      this.map = instance; this.mapReady = true
      if (this.status === 'Loading map…') this.status = said
      if (this.details.open) instance.resize()
      this.themeChanged()
    } catch { if (!this.destroyed) this.status = 'Map unavailable. Close and reopen Map to retry.' } finally { this.opening = false }
  }

  async showMap() { if (this.destroyed) return; this.details.open = true; await this.openMap() }

  /** What this place is for, once that is known. */
  rename(label: string) { this.label = label; this.title = label }
  setValue(next: DeliveryPlace) {
    if (this.destroyed) return
    this.cancelSearch(); this.locationTicket++
    this.input.value = next.address; this.town = undefined
    this.written = !!next.address.trim()
    this.placeLabel = next.label || this.label
    this.point = next.coordinates ? [...next.coordinates] as Coordinates : undefined
    this.overlay?.setCenters(this.point ? {pickup: this.point} : {})
    if (this.point) this.rawMap?.jumpTo({center: this.point, zoom: 15})
  }

  /** Returns false when already destroyed. */
  destroy() {
    if (this.destroyed) return false
    this.destroyed = true; this.cancelSearch(); this.locationTicket++; this.mapTicket++
    globalThis.window?.removeEventListener('market-themechange', this.themeChanged)
    this.systemDark?.removeEventListener('change', this.themeChanged)
    void this.source?.close().catch(() => {})
    const previous = this.map
    this.map = null; this.rawMap = null; this.overlay = null
    if (previous) void previous.destroy().catch(() => {})
    return true
  }
}
