import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { liveDelivery } from '../src/live-delivery.ts'

const { cases } = JSON.parse(readFileSync(new URL('../../shared/live-delivery/vectors.json', import.meta.url), 'utf8'))
const [buyer, seller, courier] = ['1', '2', '3'].map(digit => digit.repeat(64))

test('everyone sees the same estimate as in the apps', () => {
  const place = coordinates => ({ label: '', address: 'Home street 1', ...(coordinates ? { coordinates } : {}) })
  const order = (value, seller, job) => ({
    status: value.status, seller, ...('deliverTo' in value ? { deliverTo: place(value.deliverTo) } : {}), ...(value.request ? { deliveryRequest: { pickup: place(value.request[0]), destination: place(value.request[1]), ...(value.passengers ? { passengers: value.passengers } : {}) } } : job ? { deliveryRequest: { pickup: place([1, 1]), destination: place([1, 1]) } } : {}),
    shipment: {
      stops: (value.stops ?? []).map(([id, label, status, coordinates]) => ({ id, label, address: 'Secret street 2', status, ...(coordinates ? { coordinates } : {}) })),
      ...(value.location ? { location: { coordinates: value.location.slice(0, 2), at: value.location[2], courierPubkey: seller, stopId: 'x', ...(value.destination ? { destination: value.destination } : {}) } } : {}),
    },
  })
  for (const { name, viewer, order: goods, job, live } of cases) {
    const found = liveDelivery(order(goods, seller, viewer === 'driver'), job && order(job, courier, true), viewer === 'buyer' ? buyer : seller, 1000)
    assert.deepEqual(found && {
      stops: found.map.stops.map(stop => `${stop.id}:${stop.status}`), located: !!found.map.location, ...(found.map.ride ? { ride: true } : {}), ...(found.title ? { title: found.title } : {}), ...(found.detail ? { detail: found.detail } : {}),
    }, live, name)
    assert(!/street|333/.test(JSON.stringify(found)), 'the map never learns an address or a person')
  }
})
