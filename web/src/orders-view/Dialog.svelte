<script lang="ts">
  import type {OrdersState} from './state.svelte.ts'
  import History from './History.svelte'
  import Detail from './Detail.svelte'
  import Review from './Review.svelte'
  import Route from './Route.svelte'
  import Delivery from './Delivery.svelte'
  import Payment from './Payment.svelte'
  import PickupPlace from './PickupPlace.svelte'

  let {orders: s}: {orders: OrdersState} = $props()

  const heading = $derived(s.view === 'delivery' ? 'Book a courier' : s.view === 'payment' ? 'Request payment' : s.view === 'review' ? 'Checkout'
    : s.view === 'pickup-place' ? 'Pickup address' : s.view === 'route' ? 'Delivery details' : s.view === 'detail' ? 'Order details' : s.tab === 'deliveries' ? 'Transport' : 'Orders')
  const sections = $derived.by(() => { void s.renders; return s.sections() })
  const transport = $derived.by(() => { void s.renders; return s.tab === 'deliveries' && !!s.data.ownerPubkey })
  const unreadTabs = $derived.by(() => { void s.renders; return new Set(sections.map(([key]) => key).filter(key => s.tabUnread(key))) })
</script>

<button type="button" class="dialog-close icon-button" aria-label="Close orders" onclick={() => s.dialog.close()}>×</button>
<button type="button" class="text-button orders-back" hidden={s.view === 'history' && !transport} onclick={() => transport && s.view === 'history' ? s.showTab('purchases') : s.showHistory()}>← {transport && s.view !== 'history' ? 'Transport' : 'Orders'}</button>
<!-- An order's own page opens with its status and item, so the title is only read aloud. -->
<h2 id="orders-title" class:sr-only={s.view === 'detail'}>{heading}</h2>
<nav class="orders-tabs" aria-label="Order history" hidden={!sections.length || s.view !== 'history' || !!s.courier && s.tab === 'deliveries'}>
  {#each sections as [key, label] (key)}
    <button type="button" aria-pressed={s.tab === key} onclick={() => s.showTab(key)}>{label}{#if unreadTabs.has(key)}<span class="unread-dot" aria-hidden="true"></span><span class="sr-only"> · new</span>{/if}</button>
  {/each}
</nav>
<!-- Checkout shows it beside its button, at the end of a long page. -->
<p class="error orders-error" role="alert">{s.view === 'review' ? '' : s.error}</p>
<div class="orders-body">
  {#if s.view === 'detail'}
    <Detail orders={s} />
  {:else if s.view === 'history'}
    <History orders={s} />
  {:else}
    {#key s.renders}
      {#if s.view === 'review'}<Review orders={s} />
      {:else if s.view === 'route'}<Route orders={s} />
      {:else if s.view === 'pickup-place'}<PickupPlace orders={s} />
      {:else if s.view === 'delivery'}<Delivery orders={s} />
      {:else if s.view === 'payment'}<Payment orders={s} />{/if}
    {/key}
  {/if}
</div>
<p class="orders-announcement sr-only" role="status">{s.announcement}</p>
