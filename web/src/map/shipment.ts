import * as maplibre from 'maplibre-gl'
import { createMarketMap, ensureMapStyles } from './index.ts'
import { LOCATION_TTL, isCurrent } from '../live-delivery.ts'

type Point = [number, number]
export interface ShipmentStop { id?: string; label?: string; coordinates?: readonly number[]; status?: string }
export interface Shipment { /** People go, not a parcel. */ ride?: boolean; stops?: ShipmentStop[]; location?: { coordinates?: readonly number[]; at: number } }
export interface ShipmentMapOptions { dark?: boolean; onError?: (error: Error) => void }

const SOURCE = 'shipment-route'
const MAX_STOPS = 12
/** Phones share every 15 seconds, so a longer gap means the courier may be somewhere else by now. */
const QUIET_AFTER_SECONDS = 45
const FARTHEST_GLIDE_METERS = 20_000
const ROUTE_REDRAW_MS = 120
const ICONS = {
  courier: 'M12 2.6 20 20.4 12 16.6 4 20.4z',
  pickup: 'M12 2 3 6.4 12 10.8 21 6.4zM2.4 8.2v9L11 21.6v-9.2zM13 12.4v9.2l8.6-4.4v-9z',
  person: 'M12 11.6a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zm0 1.9c-4.7 0-8.6 2.5-8.6 5.7v2h17.2v-2c0-3.2-3.9-5.7-8.6-5.7z',
  home: 'M12 3 2.5 11.2h2.7V20h5v-5.6h3.6V20h5v-8.8h2.7z',
  destination: 'M5 2.5h2V4h11.5l-3 4 3 4H7v9.5H5z',
  completed: 'm9.4 18.6-6-6 2.2-2.2 3.8 3.8 9-9 2.2 2.2z',
}
const valid = (value): value is Point => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite) && Math.abs(value[0]) <= 180 && Math.abs(value[1]) <= 90
const wrap = (longitude: number) => ((longitude + 180) % 360 + 360) % 360 - 180
/** The same place counted the short way round from another one, also across the date line. */
const near = (longitude: number, from: number) => longitude + 360 * Math.round((from - longitude) / 360)
const eastward = (from: number, to: number) => near(to, from) - from
const radians = Math.PI / 180
const metersBetween = (from: Point, to: Point) => 111_195 * Math.hypot(eastward(from[0], to[0]) * Math.cos((from[1] + to[1]) / 2 * radians), to[1] - from[1])
const between = (from: Point, to: Point, part: number): Point => part >= 1 ? [...to] : [wrap(from[0] + eastward(from[0], to[0]) * part), from[1] + (to[1] - from[1]) * part]
/** Degrees clockwise from north. */
const heading = (from: Point, to: Point) => (Math.atan2(eastward(from[0], to[0]) * Math.cos(from[1] * radians), to[1] - from[1]) / radians + 360) % 360

export function shipmentStops(shipment: Shipment | null | undefined) {
  const stops = (Array.isArray(shipment?.stops) ? shipment.stops : []).slice(0, MAX_STOPS).map((stop, index) => ({
    id: typeof stop?.id === 'string' ? stop.id.slice(0, 160) : String(index),
    label: typeof stop?.label === 'string' ? stop.label.slice(0, 160) : '',
    status: ['pending', 'arrived', 'completed'].includes(stop?.status) ? stop.status : 'pending',
    coordinates: valid(stop?.coordinates) ? [...stop.coordinates] as Point : null,
  }))
  const arrived = stops.findIndex(stop => stop.status === 'arrived')
  const current = arrived >= 0 ? arrived : stops.findIndex(stop => stop.status !== 'completed')
  return { stops, current }
}
function freshLocation(shipment: Shipment | null | undefined, now: number) {
  const location = shipment?.location
  if (!location || !valid(location.coordinates) || !Number.isFinite(now) || !Number.isSafeInteger(location.at) || location.at < 0) return null
  return isCurrent(location.at, now) ? { coordinates: [...location.coordinates] as Point, at: location.at } : null
}

/** A soft arc: it shows what comes next without pretending to know the streets. */
function arc(from: Point, to: Point) {
  const scale = Math.max(0.05, Math.cos((from[1] + to[1]) / 2 * radians)), east = eastward(from[0], to[0]) * scale, north = to[1] - from[1]
  const side = east >= 0 ? 0.3 : -0.3, bend = [-north * side / scale, east * side], steps = 32
  const line = Array.from({ length: steps + 1 }, (_, index): Point => {
    if (index === 0) return [...from]
    if (index === steps) return [near(to[0], from[0]), to[1]]
    const t = index / steps, pull = 2 * t * (1 - t)
    return [from[0] + east / scale * t + bend[0] * pull, Math.max(-90, Math.min(90, from[1] + north * t + bend[1] * pull))]
  })
  // Split at the date line instead of drawing across the world.
  const parts: Point[][] = [[]]
  let previous: Point | null = null
  for (const [longitude, latitude] of line) {
    const world = longitude > 180 ? 360 : longitude < -180 ? -360 : 0
    if (previous && world !== (previous[0] > 180 ? 360 : previous[0] < -180 ? -360 : 0)) {
      const edge = longitude > previous[0] ? 180 : -180, share = (edge - previous[0]) / (longitude - previous[0]), crossing = previous[1] + (latitude - previous[1]) * share
      parts.at(-1)!.push([edge, crossing]); parts.push([[-edge, crossing]])
    }
    parts.at(-1)!.push([longitude - world, latitude]); previous = [longitude, latitude]
  }
  const drawn = parts.filter(part => part.length > 1)
  return drawn.length === 1 ? { type: 'LineString', coordinates: drawn[0] } : { type: 'MultiLineString', coordinates: drawn }
}

/** Travelled, current and coming legs. The order reducer owns participant authorization. */
export function routeFeatures(shipment: Shipment | null | undefined, courier: Point | null = null) {
  const { stops, current } = shipmentStops(shipment), features = []
  const add = (id: string, kind: 'done' | 'now' | 'next', from: Point | null | undefined, to: Point | null | undefined) => {
    if (from && to) features.push({ type: 'Feature', id, properties: { kind }, geometry: arc(from, to) })
  }
  const there = current >= 0 && stops[current].status === 'arrived', reached = current < 0 ? stops.length : there ? current : current - 1
  for (let index = 1; index < stops.length; index++) {
    if (index === current && !there && courier) continue
    add(`leg-${index}`, index <= reached ? 'done' : index === current ? 'now' : 'next', stops[index - 1].coordinates, stops[index].coordinates)
  }
  if (courier && current >= 0 && !there) add('leg-courier', 'now', courier, stops[current].coordinates)
  return { type: 'FeatureCollection', features }
}

function icon(path: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), shape = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  svg.setAttribute('viewBox', '0 0 24 24'); shape.setAttribute('d', path); shape.setAttribute('fill', 'currentColor'); svg.append(shape)
  return svg
}
const element = (className: string, ...children: (Node | string)[]) => { const value = document.createElement('div'); value.className = className; value.append(...children); return value }
function stopMarker(stop, index: number, count: number, state: string, ride?: boolean) {
  const kind = state === 'done' ? 'completed' : stop.id === 'deliver-to' ? 'home' : index === 0 && count > 1 && /^pick ?up$/i.test(stop.label || stop.id) ? ride ? 'person' : 'pickup' : index === count - 1 && count < 4 ? 'destination' : null
  const pin = element('delivery-stop-pin', kind ? icon(ICONS[kind]) : String(index + 1))
  return element(`delivery-stop is-${state}`, pin, ...(stop.label ? [element('delivery-stop-label', stop.label)] : []))
}
const courierMarker = () => element('delivery-courier', element('delivery-courier-pulse'), element('delivery-courier-disc', icon(ICONS.courier)))

interface OverlayOptions {
  dark?: boolean
  now?: () => number
  setTimer?: (callback: () => void, milliseconds: number) => any
  clearTimer?: (id: any) => void
  /** Milliseconds for movement, and the next drawn frame. */
  clock?: () => number
  nextFrame?: (callback: () => void) => number
  cancelFrame?: (id: number) => void
  still?: () => boolean
  createMarker?: (element: HTMLElement, at: Point) => { setLngLat(at: Point): unknown; remove(): unknown }
}

/** Route geometry is private local state; it is never sent to a relay or geocoder. */
export function createShipmentOverlay(map, {
  dark = false, now = () => Date.now() / 1000, setTimer = setTimeout, clearTimer = clearTimeout,
  clock = () => performance.now(), nextFrame = callback => requestAnimationFrame(callback), cancelFrame = id => cancelAnimationFrame(id),
  still = () => matchMedia('(prefers-reduced-motion: reduce)').matches,
  createMarker = (value, at) => new maplibre.Marker({ element: value }).setLngLat(at).addTo(map),
}: OverlayOptions = {}) {
  let ready = false, destroyed = false, shipment: Shipment | null = null, currentDark = !!dark, routeKey: string, stopsKey: string, timer
  let following = true, framed = false
  let stopMarkers: ReturnType<typeof createMarker>[] = []
  let courier: { marker: ReturnType<typeof createMarker>; body: HTMLElement; at: number; shown: Point; from: Point; to: Point; started: number; duration: number } | null = null
  let frame: number | undefined, drawnAt = -Infinity
  const canvas = map.getCanvas?.(), previousLabel = canvas?.getAttribute('aria-label')
  canvas?.setAttribute('aria-label', 'Delivery map. The lines join the stops and are not driving directions. The stops are listed below the map.')

  const recenter = document.createElement('button')
  recenter.type = 'button'; recenter.className = 'delivery-recenter'; recenter.hidden = true; recenter.setAttribute('aria-label', 'Show the whole delivery'); recenter.title = 'Show the whole delivery'
  recenter.append(icon('M11 1.5h2v2.6a8 8 0 0 1 6.9 6.9h2.6v2h-2.6a8 8 0 0 1-6.9 6.9v2.6h-2v-2.6A8 8 0 0 1 4.1 13H1.5v-2h2.6A8 8 0 0 1 11 4.1zM12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z'))
  recenter.onclick = () => { follow(true); show(true) }
  const control = { onAdd: () => { const host = element('maplibregl-ctrl maplibregl-ctrl-group'); host.append(recenter); return host }, onRemove: () => recenter.parentElement?.remove() }
  map.addControl(control, 'bottom-left')
  function follow(value: boolean) { following = value; recenter.hidden = value }

  /** What still matters: the courier and the stops ahead, or the whole route when nobody is on the way. */
  function ahead(): Point[] {
    const { stops, current } = shipmentStops(shipment), left = courier && current >= 0 ? stops.slice(current) : stops
    return [...left.flatMap(stop => stop.coordinates ? [stop.coordinates] : []), ...(courier ? [courier.shown, courier.to] : [])]
  }
  function comfortable(points: Point[]) {
    const { clientWidth: width, clientHeight: height } = map.getContainer(), places = points.map(point => map.project(point))
    if (places.some(({ x, y }) => x < 32 || y < 44 || x > width - 32 || y > height - 24)) return false
    const span = axis => Math.max(...places.map(place => place[axis])) - Math.min(...places.map(place => place[axis]))
    return map.getZoom() >= 14.5 || Math.max(span('x') / width, span('y') / height) > 0.35
  }
  function show(force = false) {
    const points = ready && !destroyed ? ahead() : []
    if (!points.length || !force && framed && (!following || comfortable(points))) return
    const first = points[0][0], xs = points.map(point => near(point[0], first)), ys = points.map(point => point[1])
    map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: { top: 44, right: 52, bottom: 48, left: 52 }, maxZoom: 15.5, duration: framed && !still() ? 900 : 0 })
    framed = true
  }

  function drawRoute() {
    if (!ready || destroyed) return
    const data = routeFeatures(shipment, courier?.shown ?? null), source = map.getSource(SOURCE)
    if (source) source.setData(data); else map.addSource(SOURCE, { type: 'geojson', data })
    const color = currentDark ? '#7aa7f7' : '#2f6fde', casing = currentDark ? '#1b1e22' : '#ffffff', quiet = currentDark ? '#8a9099' : '#8d949d'
    const line = (id, kind, paint) => ({ id, type: 'line', source: SOURCE, filter: ['==', ['get', 'kind'], kind], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint })
    for (const layer of [
      line('shipment-done', 'done', { 'line-color': quiet, 'line-width': 4, 'line-opacity': 0.55 }),
      line('shipment-next', 'next', { 'line-color': color, 'line-width': 4, 'line-opacity': 0.75, 'line-dasharray': [0, 2.2] }),
      line('shipment-now-casing', 'now', { 'line-color': casing, 'line-width': 9 }),
      line('shipment-now', 'now', { 'line-color': color, 'line-width': 5 }),
    ]) {
      if (!map.getLayer(layer.id)) map.addLayer(layer)
      else for (const [key, value] of Object.entries(layer.paint)) map.setPaintProperty(layer.id, key, value)
    }
    drawnAt = clock()
  }
  function drawStops() {
    const { stops, current } = shipmentStops(shipment), ride = !!shipment?.ride, key = JSON.stringify([stops, current, ride])
    if (key === stopsKey) return
    stopsKey = key
    for (const marker of stopMarkers) marker.remove()
    stopMarkers = stops.flatMap((stop, index) => stop.coordinates ? [createMarker(stopMarker(stop, index, stops.length, stop.status === 'completed' ? 'done' : index === current ? 'now' : 'next', ride), stop.coordinates)] : [])
  }
  function stopGlide() { if (frame !== undefined) cancelFrame(frame); frame = undefined }
  function glide() {
    frame = undefined
    if (!courier || destroyed) return
    const part = Math.min(1, (clock() - courier.started) / courier.duration)
    courier.shown = between(courier.from, courier.to, part)
    courier.marker.setLngLat(courier.shown)
    if (part >= 1 || clock() - drawnAt >= ROUTE_REDRAW_MS) drawRoute()
    if (part < 1) frame = nextFrame(glide)
  }
  function moveCourier() {
    const location = freshLocation(shipment, now())
    if (!location) {
      if (courier) { stopGlide(); courier.marker.remove(); courier = null; drawRoute() }
      return
    }
    if (!courier) {
      const body = courierMarker(), at = location.coordinates
      courier = { body, marker: createMarker(body, at), at: location.at, shown: at, from: at, to: at, started: 0, duration: 1 }
      drawRoute()
    } else if (location.at !== courier.at || String(location.coordinates) !== String(courier.to)) {
      const away = metersBetween(courier.shown, location.coordinates), seconds = location.at - courier.at
      // A few metres are GPS noise, not a turn.
      if (away > 8) { courier.body.classList.add('is-moving'); (courier.body.querySelector('svg') as SVGElement | null)?.style.setProperty('transform', `rotate(${Math.round(heading(courier.shown, location.coordinates))}deg)`) }
      stopGlide()
      // Move for as long as the courier took, so the marker keeps going until the next position.
      Object.assign(courier, { at: location.at, from: courier.shown, to: location.coordinates, started: clock(), duration: still() || away > FARTHEST_GLIDE_METERS ? 1e-6 : Math.max(1, Math.min(16, seconds)) * 1000 })
      if (courier.duration < 1) { courier.started -= 1; glide() } else frame = nextFrame(glide)
    }
    courier.body.classList.toggle('is-quiet', now() - location.at >= QUIET_AFTER_SECONDS)
  }
  function watchAge() {
    clearTimer(timer); timer = undefined
    const location = freshLocation(shipment, now())
    if (!location) return
    const age = now() - location.at, next = age < QUIET_AFTER_SECONDS ? QUIET_AFTER_SECONDS : LOCATION_TTL
    timer = setTimer(() => { timer = undefined; moveCourier(); show(); watchAge() }, Math.max(1, Math.ceil((next - age) * 1000)))
  }
  const loaded = () => { ready = true; drawRoute(); show() }
  const moved = event => { if (event?.originalEvent) follow(false) }
  map.on('style.load', loaded); map.on('load', loaded); map.on('movestart', moved)
  return {
    setShipment(value: Shipment) {
      if (destroyed) return
      // Copy only display fields so later mutations cannot change the map silently.
      shipment = { ...(value?.ride ? { ride: true } : {}), stops: shipmentStops(value).stops, location: value?.location && { coordinates: valid(value.location.coordinates) ? [...value.location.coordinates] : undefined, at: value.location.at } }
      const key = JSON.stringify(shipment.stops.map(stop => [stop.id, stop.coordinates]))
      if (key !== routeKey) { routeKey = key; framed = false; follow(true) }
      drawStops(); moveCourier(); drawRoute(); show(); watchAge()
    },
    beginStyleChange(value: boolean) { ready = false; currentDark = !!value },
    destroy() {
      destroyed = true; clearTimer(timer); stopGlide(); map.off('style.load', loaded); map.off('load', loaded); map.off('movestart', moved)
      for (const marker of stopMarkers) marker.remove()
      courier?.marker.remove(); courier = null; stopMarkers = []; map.removeControl(control)
      if (canvas) { if (previousLabel == null) canvas.removeAttribute('aria-label'); else canvas.setAttribute('aria-label', previousLabel) }
      shipment = null
    },
  }
}

/** Only public basemap blocks are fetched. Shipment fields never leave this adapter. */
export async function setupShipmentMap(container: HTMLElement, { dark = false, onError = () => {} }: ShipmentMapOptions = {}) {
  ensureMapStyles(container?.ownerDocument)
  let overlay: ReturnType<typeof createShipmentOverlay>
  const map = await createMarketMap(container, { dark, onError, createOverlay: (instance, appearance) => overlay = createShipmentOverlay(instance, { dark: appearance }) })
  return { setShipment: (value: Shipment) => overlay.setShipment(value), setDark: value => map.setDark(value), resize: () => map.resize(), destroy: () => map.destroy() }
}
