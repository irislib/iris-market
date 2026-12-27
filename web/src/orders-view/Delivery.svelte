<script lang="ts">
  import {enterSendsNothing} from '../dom.ts'
  import {courierListingType} from '../transport-type.ts'
  import type {CourierListing} from '../courier-ui.ts'
  import type {OrderListing} from '../orders.ts'
  import {createUserRow, isConnected} from '../people.ts'
  import {place} from '../svelte/place.ts'
  import type {OrdersState} from './state.svelte.ts'

  let {orders: s}: {orders: OrdersState} = $props()
  const {courier} = s
  const order = s.current()
  const pickup = order?.shipment.stops[0]
  const merchant = order?.seller === s.owner()
  const places = [...s.editors]
  let selectedId = $state('')
  let failedAt = $state(-1)
  let loadingMore = $state(false)
  let carried = $state(order && s.lastDelivery(order)?.note || (order?.items.map(item => (item.quantity > 1 ? item.quantity + ' × ' : '') + item.title).join(', ').slice(0, 300) ?? ''))
  const pagination = $derived.by(() => { void s.providers; return courier.pagination?.() })

  // Re-read when the public feed changes; the destination editor stays as typed.
  const offers = $derived.by(() => {
    void s.providers
    return courier.getListings().filter((value): value is CourierListing & OrderListing => value.price != null && !!value.currency && value.side === 'offer' && value.author !== order.buyer && value.author !== order.seller && value.status !== 'sold'
      && (!value.expiration || value.expiration > Date.now() / 1000) && ['parcel', 'both'].includes(courierListingType(value) || ''))
      .sort((a, b) => rank(a.author) - rank(b.author))
  })

  const dropped = s.dropped().people
  /** People you know come first, but every courier is listed, so a new one can get work too. Whoever just dropped a trip comes last. */
  function rank(author: string) { return dropped.includes(author) ? 3 : s.usedCourier(author) ? 0 : isConnected(author) ? 1 : 2 }

  const service = $derived(offers.find(value => value.id === selectedId))
  /** Looked up for the one that was picked, as a list of strangers would ask for everybody’s. */
  let ratings = $state<Record<string, string>>({})
  $effect(() => {
    const author = service?.author
    if (author && !(author in ratings)) void s.options.ratingOf?.(author).then(line => { ratings[author] = line || 'No reviews yet' }, () => {})
  })
  function editor(anchor: HTMLElement, input: typeof places[number]) {
    anchor.before(input.element)
    return {destroy() { input.destroy(); input.element.remove() }}
  }
  async function more() {
    if (loadingMore || pagination?.loading) return
    loadingMore = true
    try { await courier.loadMore(); s.providers++ }
    catch { failedAt = s.providers }
    finally { loadingMore = false }
  }
  function submit(event: SubmitEvent) {
    event.preventDefault()
    if (!service) return
    void s.perform(async () => {
      const result = await s.account.messaging.requestDelivery(order.id, service, places.at(-1).read(), merchant ? places[0].read() : undefined, carried.trim())
      s.data = s.account.state(); s.showDetail(result); s.announce('Delivery requested')
    })
  }
</script>

{#if order && courier && places.length}
  <form class="order-delivery-form" onsubmit={submit} onkeydown={enterSendsNothing}>
    {#if !merchant}<h3>Pickup</h3><p>{pickup.address}</p>{/if}
    {#each places as input}<span hidden use:editor={input}></span>{/each}
    <label class="order-field"><span>What they carry</span><input name="carried" type="text" maxlength="500" autocomplete="off" bind:value={carried}><span class="small muted">Only the courier you choose sees this. Add how big or heavy it is.</span></label>
    <h3>Choose a courier</h3>
    <div class="order-service-options">
      {#each offers as value (value.id)}
        <div class="order-service-row" class:chosen={service?.id === value.id}>
          <button type="button" class="order-service-option" data-order-action disabled={s.busy} aria-pressed={service?.id === value.id} onclick={() => { selectedId = value.id }}>
            <span hidden use:place={() => createUserRow(value.author, {size: 40})}></span>
            <strong>{s.price(value)}</strong>
            <span class="small muted">{value.title} · {dropped.includes(value.author) ? 'Couldn’t do it last time' : s.usedCourier(value.author) ? 'Delivered for you before' : isConnected(value.author) ? 'In your network' : s.askedCourier(value.author) ? 'Asked before' : 'New to you'}</span>
          </button>
          {#if service?.id === value.id}<button type="button" class="text-button" onclick={() => s.openProfile(value.author)}>{ratings[value.author] ? ratings[value.author] + ' · ' : ''}View profile</button>{/if}
        </div>
      {/each}
    </div>
    {#if loadingMore || pagination?.loading}<p class="small muted" role="status">Looking for couriers…</p>
    {:else if failedAt === s.providers || pagination?.error}<p class="small muted" role="status">Couldn’t load more couriers.</p>
    {:else if !offers.length}<p class="small muted" role="status">No couriers found yet.</p>{/if}
    {#if courier.loadMore}<button type="button" class="button secondary" disabled={s.busy || loadingMore || pagination?.loading} onclick={more}>Show more couriers</button>{/if}
    {#if merchant && !offers.length}{@render action('Use my own carrier', () => s.openRoute(true))}{/if}
    <p class="small muted">You pay the courier directly, apart from the order. Protected payment doesn’t cover the delivery.</p>
    {#if service}<p class="small muted">{merchant ? 'This courier will receive the pickup and destination. Your buyer receives the courier’s identity and pickup code.' : 'Only this courier receives your destination. The merchant receives their identity and a pickup reference.'}</p>{/if}
    <button type="submit" class="button primary" data-order-action disabled={!service || s.busy}>Request delivery</button>
    {@render action('Back to order', () => s.showDetail(order))}
  </form>
{/if}

{#snippet action(label: string, run: () => void)}
  <button type="button" class="button secondary" data-order-action disabled={s.busy} onclick={run}>{label}</button>
{/snippet}
