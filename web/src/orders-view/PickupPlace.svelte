<script lang="ts">
  import {enterSendsNothing} from '../dom.ts'
  import type {OrdersState} from './state.svelte.ts'

  let {orders: s}: {orders: OrdersState} = $props()
  const order = s.current()
  // Empty for the moment between opening this form and its first full render.
  const places = [...s.editors]

  function editor(anchor: HTMLElement, place: typeof places[number]) {
    anchor.before(place.element)
    return {destroy() { place.destroy(); place.element.remove() }}
  }
  function submit(event: SubmitEvent) {
    event.preventDefault()
    void s.perform(async () => {
      const {address, coordinates} = places[0].read()
      await s.account.messaging.updateOrder(order.id, {shipment: {stops: [{id: crypto.randomUUID(), label: 'Pickup', address, status: 'pending', ...(coordinates ? {coordinates} : {})}]}})
      s.view = 'detail'; s.announce('Pickup address saved')
    })
  }
</script>

<form class="order-route-form" onsubmit={submit} onkeydown={enterSendsNothing}>
  {#each places as place}<span hidden use:editor={place}></span>{/each}
  <p class="small muted">Only {order.fulfillment === 'pickup' ? 'the buyer sees' : 'the buyer and their courier see'} this. Add opening hours or directions to the same line.</p>
  <button type="submit" class="button primary" data-order-action disabled={s.busy}>Save address</button>
  <button type="button" class="button secondary" data-order-action disabled={s.busy} onclick={() => s.showDetail(order)}>Back to order</button>
</form>
