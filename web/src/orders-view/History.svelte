<script lang="ts">
  import {deliveryCostOf, deliveryLabel} from '../delivery-cost.ts'
  import {insert, collect} from './actions.ts'
  import type {OrderView} from '../orders.ts'
  import type {OrdersState} from './state.svelte.ts'
  import {ORDER_PERIODS, ORDER_STATUS_FILTERS, orderTotals} from './summary.ts'
  import {linePrice, orderPrice} from './summary.ts'
  import {offersOrderEscrow} from '../orders.ts'
  import Person from './Person.svelte'
  import BackupReminder from './BackupReminder.svelte'
  import CopyOffer from '../account/CopyOffer.svelte'
  import DeviceHistory from '../account/DeviceHistory.svelte'

  let {orders: s}: {orders: OrdersState} = $props()

  const all = $derived.by(() => { void s.renders; return s.filteredOrders() })
  const rows = $derived.by(() => { void s.renders; void s.period; void s.statusFilter; return s.visibleOrders() })
  const totals = $derived(orderTotals(rows.filter(order => s.counts(order))))
  const tab = $derived(s.tab)
  const history = $derived.by(() => { void s.renders; return s.data.deviceHistory }), reading = $derived.by(() => { void s.renders; return !!s.data.serverCopy?.reading })
  const offer = $derived.by(() => { void s.renders; return !!s.data.serverCopy?.offer }), copied = $derived.by(() => { void s.renders; return !!s.data.serverCopy?.on })
  /** Without anything to lose, nobody needs to be asked. */
  const toLose = $derived.by(() => { void s.renders; return !!s.data.orders?.length || !!s.options.hasListings?.() })
  const backup = $derived.by(() => { void s.renders; return toLose ? s.account.backup?.() ?? null : null })
  const groups = $derived.by(() => { void s.renders; void s.basketVersion; return tab === 'purchases' ? s.basketGroups() : [] })
  const gone = $derived.by(() => { void s.renders; void s.basketVersion; return tab === 'purchases' ? s.basketGone() : [] })
  // A handful of orders needs no filters or export.
  const filterable = $derived(['purchases', 'sales', 'archived'].includes(tab) && all.length > 5)

  function courierWorkspace(anchor: HTMLElement) {
    const ui = s.courierUI!
    anchor.before(ui.element)
    ui.show()
    return {destroy() { ui.element.remove() }}
  }

  function cardSignature(order: OrderView, currentTab: string) {
    const step = s.openStep(order)
    const first = order.items?.[0]
    const shownPrice = first ? s.shownPrice(order, first) : ''
    return [
      s.owner(), currentTab === 'deliveries' ? '1' : '0', order.id, order.updatedAt, order.status,
      order.items?.length ?? 0, first?.title ?? '', first?.quantity ?? 0, shownPrice,
      order.payment?.status ?? '', order.payment?.amount ?? '', order.escrowTradeId ?? '',
      step?.key ?? '', step?.title ?? '', step?.yours ? '1' : '0',
      s.trip(order) ?? '', s.unread.unread(order.id) ? '1' : '0',
      first?.image ?? s.imageFor(first) ?? '',
    ].join('\0')
  }

  function orderCard(anchor: HTMLElement, initial: {order: OrderView; rev: number; tab: string}) {
    let current: HTMLElement | null = null
    let lastSig = ''
    function draw(order: OrderView, currentTab: string) {
      const sig = cardSignature(order, currentTab)
      if (current && sig === lastSig) return
      lastSig = sig
      const next = s.card(order)
      if (current) current.replaceWith(next)
      else anchor.before(next)
      current = next
    }
    draw(initial.order, initial.tab)
    return {
      update(next: {order: OrderView; rev: number; tab: string}) { draw(next.order, next.tab) },
      destroy() { current?.remove(); current = null },
    }
  }
</script>

{#if ['purchases', 'sales', 'deliveries'].includes(tab)}
  <DeviceHistory {history} {reading} share={s.account.shareHistory} />
  {#if offer}<CopyOffer set={s.account.setServerCopy} decline={s.account.declineServerCopy} />
  {:else if !history?.asking.length && toLose}<BackupReminder owner={s.owner()} {backup} alone={!history} {copied} covers={s.account.wordsCoverMoney} />{/if}
{/if}
{#if groups.length || gone.length}
  <section class="order-basket" aria-label="Basket">
    <h3>Basket</h3>
    {#each gone as listing (listing.id)}
      <p class="order-basket-row"><span>{listing.title} is no longer available.</span><button type="button" class="text-button" onclick={() => { s.basket!.remove(listing.id); s.basketChanged() }}>Remove</button></p>
    {/each}
    {#each groups as group (group.seller)}
      <div class="order-basket-group">
        <Person orders={s} pubkey={group.seller} label="Seller" />
        {#each group.items as item (item.listing.id)}
          <div class="order-basket-row">
            <span>{item.listing.title}</span>
            <span class="order-basket-quantity">
              <button type="button" class="icon-button" aria-label="One fewer {item.listing.title}" onclick={() => { s.basket!.setQuantity(item.listing.id, item.quantity - 1); s.basketChanged() }}>−</button>
              <span>{item.quantity}</span>
              <button type="button" class="icon-button" aria-label="One more {item.listing.title}" onclick={() => { s.basket!.setQuantity(item.listing.id, item.quantity + 1); s.basketChanged() }}>+</button>
            </span>
            <span>{linePrice({...item.listing, quantity: item.quantity}, value => s.price(value))}</span>
          </div>
          <!-- A protected payment covers one item; checkout already offers it when the basket holds only that. -->
          {#if group.items.length > 1 && s.escrow && item.listing.author !== s.owner() && offersOrderEscrow(item.listing)}
            <button type="button" class="text-button" onclick={() => s.buy(item.listing, {items:[item], owner:s.owner() || ''}, true)}>Buy {item.listing.title} with protected payment</button>
          {/if}
        {/each}
        {#if deliveryCostOf(group.items.map(item => item.listing))}<p class="small muted">{deliveryLabel(deliveryCostOf(group.items.map(item => item.listing))!, value => s.price(value))}, if the seller brings it</p>{/if}
        {#if group.items.length > 1}<p class="order-basket-row order-basket-total"><span>Total</span><span>{orderPrice({items: group.items.map(item => ({...item.listing, quantity: item.quantity}))}, value => s.price(value))}</span></p>{/if}
        <button type="button" class="button primary" onclick={() => s.checkoutBasket(group.seller)}>Check out</button>
      </div>
    {/each}
  </section>
{/if}
{#if tab === 'escrow' && s.escrow}
  {#key s.renders}<span hidden use:insert={() => collect(host => s.escrow.jobs(host))}></span>{/key}
{:else if tab === 'deliveries' && s.courierUI}
  <span hidden use:courierWorkspace></span>
{:else if filterable && !rows.length}
  {@render tools()}
  <div class="orders-empty"><h3>No orders match</h3><p class="muted">Try another period or status.</p></div>
{:else if !rows.length}
  <div class="orders-empty">
    <h3>{tab === 'archived' ? 'Nothing archived' : tab === 'deliveries' ? 'No deliveries yet' : tab === 'sales' ? 'No sales yet' : 'No purchases yet'}</h3>
    <p class="muted">{(tab === 'sales' || tab === 'purchases') && history?.waiting ? 'New orders will appear here. If you used Iris Market on another device, open it there to bring your earlier ones over.' : tab === 'deliveries' ? 'Deliveries you handle appear here.' : tab === 'archived' ? 'Finished orders can be archived without removing their history.' : tab === 'sales' ? 'Order requests for your listings will appear here.' : 'Your orders will appear here.'}</p>
  </div>
{:else}
  {#if filterable}{@render tools()}{/if}
  <div class="orders-list">
    {#each rows as order (order.id)}<span hidden use:orderCard={{order, rev: s.renders, tab}}></span>{/each}
  </div>
{/if}

{#snippet tools()}
  <div class="orders-tools">
    <label><span class="sr-only">Period</span><select bind:value={s.period}>{#each ORDER_PERIODS as [value, label]}<option {value}>{label}</option>{/each}</select></label>
    <label><span class="sr-only">Status</span><select bind:value={s.statusFilter}>{#each ORDER_STATUS_FILTERS as [value, label]}<option {value}>{label}</option>{/each}</select></label>
    <button type="button" class="text-button" disabled={!rows.length} onclick={() => s.exportCsv()}>Export CSV</button>
  </div>
  <p class="small muted orders-summary">{rows.length} {rows.length === 1 ? 'order' : 'orders'}{totals.length ? ' · ' + totals.map(total => s.price({price: String(total.amount), currency: total.currency})).join(' · ') : ''}</p>
{/snippet}
