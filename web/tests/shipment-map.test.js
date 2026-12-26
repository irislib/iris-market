import test from 'node:test'
import assert from 'node:assert/strict'
import './support/dom.mjs'
import { createShipmentOverlay, routeFeatures, shipmentStops } from '../src/map/shipment.ts'

const shipment = () => ({
  stops: [
    { id: 'pickup', label: 'Pickup', address: 'Private address', coordinates: [24.93, 60.17], status: 'completed' },
    { id: 'b', label: 'Handoff', coordinates: [24.95, 60.18], status: 'pending' },
    { id: 'c', label: 'Delivery', coordinates: [24.97, 60.2], status: 'pending' },
  ],
  location: { coordinates: [24.94, 60.175], at: 1000, courierPubkey: 'a'.repeat(64) },
})
const legs = data => data.features.map(item => [item.id, item.properties.kind])
const ends = item => [item.geometry.coordinates[0], item.geometry.coordinates.at(-1)]

function setup({ still = false } = {}) {
  const handlers = new Map(), sources = new Map(), layers = new Map(), attributes = new Map([['aria-label', 'Original map']])
  let now = 1000, sequence = 0, writes = 0, zoom = 13, place = () => ({ x: 200, y: 150 })
  const timers = new Map(), frames = new Map(), fits = [], markers = [], controls = []
  const map = {
    on(name, fn) { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name).add(fn) },
    off(name, fn) { handlers.get(name)?.delete(fn) },
    getCanvas: () => ({ getAttribute: key => attributes.get(key) ?? null, setAttribute: (key, value) => attributes.set(key, value), removeAttribute: key => attributes.delete(key) }),
    getContainer: () => ({ clientWidth: 400, clientHeight: 300 }),
    project: point => place(point), getZoom: () => zoom,
    getSource: id => sources.get(id),
    addSource(id, value) { assert(!sources.has(id)); sources.set(id, { ...value, setData(data) { this.data = data; writes++ } }) },
    getLayer: id => layers.get(id),
    addLayer(value) { assert(!layers.has(value.id)); layers.set(value.id, value) },
    setPaintProperty(id, key, value) { layers.get(id).paint[key] = value },
    fitBounds(bounds, options) { fits.push({ bounds, options }) },
    addControl(value) { controls.push(value) }, removeControl(value) { controls.splice(controls.indexOf(value), 1) },
  }
  const overlay = createShipmentOverlay(map, {
    now: () => now, clock: () => now * 1000, still: () => still,
    setTimer(callback, milliseconds) { const id = ++sequence; timers.set(id, { callback, at: now + milliseconds / 1000 }); return id },
    clearTimer: id => timers.delete(id),
    nextFrame(callback) { const id = ++sequence; frames.set(id, callback); return id }, cancelFrame: id => frames.delete(id),
    createMarker(element, at) { const marker = { element, at, setLngLat(value) { marker.at = value }, remove() { markers.splice(markers.indexOf(marker), 1) } }; markers.push(marker); return marker },
  })
  const recenter = controls[0].onAdd().querySelector('button')
  return {
    map, overlay, fits, markers, timers, frames, layers, attributes, recenter,
    emit(name, event) { for (const fn of handlers.get(name) ?? []) fn(event) },
    route: () => sources.get('shipment-route')?.data, writes: () => writes,
    courier: () => markers.find(marker => marker.element.className.startsWith('delivery-courier')),
    stops: () => markers.filter(marker => marker.element.className.startsWith('delivery-stop')).map(marker => marker.element.className),
    project(value) { place = value }, zoom(value) { zoom = value }, listeners: () => [...handlers.values()].reduce((sum, values) => sum + values.size, 0),
    resetStyle() { sources.clear(); layers.clear() },
    advance(seconds) {
      now += seconds
      for (const [id, frame] of [...frames]) { frames.delete(id); frame() }
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.callback() }
    },
  }
}

test('the route shows what is done, where the courier heads now and what comes next', () => {
  const input = shipment(), here = input.location.coordinates
  const data = routeFeatures(input, here)
  assert.deepEqual(legs(data), [['leg-2', 'next'], ['leg-courier', 'now']])
  assert.deepEqual(ends(data.features[1]), [here, [24.95, 60.18]])
  assert(data.features.every(item => item.geometry.coordinates.length > 20), 'soft arcs, not straight street claims')
  assert.deepEqual(legs(routeFeatures(input)), [['leg-1', 'now'], ['leg-2', 'next']])
  input.stops[1].status = 'arrived'
  assert.deepEqual(legs(routeFeatures(input, here)), [['leg-1', 'done'], ['leg-2', 'next']])
  for (const stop of input.stops) stop.status = 'completed'
  assert.deepEqual(legs(routeFeatures(input, here)), [['leg-1', 'done'], ['leg-2', 'done']])
  assert(!JSON.stringify(data).includes('Private address'))
})

test('an unknown place breaks the line, and bad input cannot create unbounded map data', () => {
  const input = shipment(); input.stops[1].coordinates = null
  assert.deepEqual(routeFeatures(input, input.location.coordinates).features, [])
  for (const coordinates of [undefined, null, [181, 0], [0, 91], [NaN, 0], [Infinity, 0], ['24', 60], [0, 0, 0]]) assert.equal(shipmentStops({ stops: [{ coordinates }] }).stops[0].coordinates, null)
  assert.equal(shipmentStops({ stops: Array.from({ length: 100 }, (_, index) => ({ id: String(index), coordinates: [index, 0] })) }).stops.length, 12)
  assert.deepEqual(routeFeatures(null).features, [])
})

test('a route across the date line is split rather than drawn across the world', () => {
  const [line] = routeFeatures({ stops: [{ coordinates: [179, 10] }, { coordinates: [-179, 12] }] }).features
  assert.equal(line.geometry.type, 'MultiLineString')
  const [west, east] = line.geometry.coordinates
  assert.deepEqual([west[0], west.at(-1)[0], east[0][0], east.at(-1)], [[179, 10], 180, -180, [-179, 12]])
  assert(line.geometry.coordinates.flat().every(([longitude]) => Math.abs(longitude) <= 180))
  const [edge] = routeFeatures({ stops: [{ coordinates: [179, 10] }, { coordinates: [-180, 12] }] }).features
  assert.equal(edge.geometry.type, 'LineString')
})

test('the courier glides to each new position and points the way', () => {
  const view = setup(), input = shipment()
  view.overlay.setShipment(input); view.emit('load')
  assert.deepEqual(view.courier().at, [24.94, 60.175]); assert.equal(view.frames.size, 0, 'nothing is drawn while nothing moves')
  assert(!view.courier().element.className.includes('is-moving'))
  view.advance(10); input.location = { coordinates: [24.95, 60.175], at: 1010 }; view.overlay.setShipment(input)
  view.advance(5)
  assert(Math.abs(view.courier().at[0] - 24.945) < 1e-9, 'halfway after half the time')
  assert.deepEqual(ends(view.route().features.at(-1))[0], view.courier().at, 'the line starts at the courier')
  assert(view.courier().element.className.includes('is-moving'))
  view.advance(5); assert.deepEqual(view.courier().at, [24.95, 60.175]); assert.equal(view.frames.size, 0)
  view.overlay.destroy()
})

test('the courier jumps when the person prefers less motion or the position is far away', () => {
  const calm = setup({ still: true }), input = shipment()
  calm.overlay.setShipment(input); calm.emit('load')
  input.location = { coordinates: [24.95, 60.176], at: 1000 }; calm.overlay.setShipment(input)
  assert.deepEqual(calm.courier().at, [24.95, 60.176]); assert.equal(calm.frames.size, 0)
  const far = setup(), other = shipment()
  far.overlay.setShipment(other); far.emit('load')
  other.location = { coordinates: [30, 62], at: 1000 }; far.overlay.setShipment(other)
  assert.deepEqual(far.courier().at, [30, 62])
  calm.overlay.destroy(); far.overlay.destroy()
})

test('a silent courier fades and then leaves the map without another update', () => {
  const view = setup(); view.overlay.setShipment(shipment()); view.emit('load')
  view.advance(44); assert(!view.courier().element.className.includes('is-quiet'))
  view.advance(1); assert(view.courier().element.className.includes('is-quiet'))
  view.advance(75); assert.equal(view.courier(), undefined); assert.equal(view.timers.size, 0)
  assert.deepEqual(legs(view.route()), [['leg-1', 'now'], ['leg-2', 'next']])
  // Two devices rarely agree on the second; far ahead is no position.
  for (const at of [1241, 1120.5, NaN, Infinity, -1]) { view.overlay.setShipment({ ...shipment(), location: { coordinates: [0, 0], at } }); assert.equal(view.courier(), undefined) }
  view.overlay.destroy()
})

test('stops show their state and keep their place in the route', () => {
  const view = setup(), input = shipment(); view.overlay.setShipment(input); view.emit('load')
  assert.deepEqual(view.stops(), ['delivery-stop is-done', 'delivery-stop is-now', 'delivery-stop is-next'])
  assert(!view.markers.some(marker => marker.element.textContent.includes('Private address')))
  input.stops[1].status = 'completed'; view.overlay.setShipment(input)
  assert.deepEqual(view.stops(), ['delivery-stop is-done', 'delivery-stop is-done', 'delivery-stop is-now'])
  view.overlay.destroy()
})

test('a ride picks up a person, not a parcel', () => {
  const view = setup(), input = shipment(); input.stops[0].status = 'pending'; view.overlay.setShipment(input); view.emit('load')
  const parcel = view.markers.map(marker => marker.element.innerHTML).join()
  view.overlay.destroy()
  const ride = setup(); ride.overlay.setShipment({ ...input, ride: true }); ride.emit('load')
  assert.notEqual(ride.markers.map(marker => marker.element.innerHTML).join(), parcel)
  ride.overlay.destroy()
})

test('the view follows the delivery until the person moves the map', () => {
  const view = setup(), input = shipment()
  view.overlay.setShipment(input); view.emit('load')
  assert.equal(view.fits.length, 1); assert.deepEqual(view.fits[0].bounds, [[24.94, 60.175], [24.97, 60.2]], 'the courier and what is left')
  view.project(([longitude]) => ({ x: 100 + (longitude - 24.94) * 6000, y: 150 }))
  const move = (longitude, at = 1000) => { input.location = { coordinates: [longitude, 60.176], at }; view.overlay.setShipment(input) }
  move(24.941); assert.equal(view.fits.length, 1, 'a comfortable view stays still')
  move(24.90); assert.equal(view.fits.length, 2, 'the courier left the picture'); assert.equal(view.fits[1].options.duration, 900)
  view.emit('movestart', {}); assert(view.recenter.hidden)
  view.emit('movestart', { originalEvent: {} }); assert(!view.recenter.hidden)
  move(24.89); assert.equal(view.fits.length, 2, 'never against the person')
  view.recenter.onclick(); assert.equal(view.fits.length, 3); assert(view.recenter.hidden)
  input.stops[2].coordinates = [25, 60.3]; view.overlay.setShipment(input); assert.equal(view.fits.length, 4, 'a new route is shown')
  view.overlay.destroy()
})

test('a private overlay adds only its own route, survives a style change and cleans up', () => {
  const view = setup(); view.zoom(15); view.overlay.setShipment(shipment()); assert.equal(view.route(), undefined)
  view.emit('style.load'); assert(view.route()); assert.equal(view.map.getSource('market-listings'), undefined)
  assert.match(view.attributes.get('aria-label'), /not driving directions/)
  const light = view.layers.get('shipment-now').paint['line-color']
  view.overlay.beginStyleChange(true); view.resetStyle(); view.emit('style.load')
  assert.equal(legs(view.route()).length, 2); assert.notEqual(view.layers.get('shipment-now').paint['line-color'], light); assert.equal(view.fits.length, 1)
  view.overlay.destroy()
  assert.deepEqual([view.markers.length, view.timers.size, view.frames.size, view.listeners(), view.attributes.get('aria-label')], [0, 0, 0, 0, 'Original map'])
  const writes = view.writes(); view.advance(120); view.emit('load'); view.overlay.setShipment(shipment()); assert.equal(view.writes(), writes)
})
