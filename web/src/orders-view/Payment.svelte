<script lang="ts">
  import {onMount} from 'svelte'
  import {isTestMint} from '../wallet/mints.ts'
  import {baseMints, closedNow, testPriced, usualMint, walletMints} from '../wallet/usual-mint.ts'
  import type {OrdersState} from './state.svelte.ts'
  import {askedLess, askedMore, orderSats} from '../order-money.ts'
  import {orderPrice} from './summary.ts'
  import {nameFor} from '../people.ts'

  let {orders: s}: {orders: OrdersState} = $props()
  const order = s.current()
  const allowed = !!order && !order.escrowTradeId && order.seller === s.owner()
  const item = order?.items[0]
  const base = baseMints()
  let mints = $state<string[]>([...base])
  /** Services that take no new money now; a payment there could not arrive. */
  let closed = $state<string[]>([])
  const usual = (urls: string[]) => usualMint(urls, !!order && testPriced(order), closed)

  onMount(() => {
    if (!allowed) return
    let active = true
    void closedNow().then(urls => {
      if (!active) return
      const first = usual(mints)
      closed = urls
      if (mint === first) mint = usual(mints)
    })
    void walletMints().then(urls => {
      if (!active) return
      mints = urls
      // The wallet's own first choice, unless the seller already picked one.
      if (mint === usual(base)) mint = usual(mints)
    }).catch(() => {})
    return () => { active = false }
  })
  // Suggest the listing total in sats; the seller can still change it.
  // A basket suggests the sum of its items, when each converts.
  const suggested = allowed ? orderSats(order, line => s.satsFor(line)) : undefined
  let typed = $state(order?.payment?.amount ?? (suggested ? String(suggested) : ''))
  const more = $derived(allowed && askedMore(order, Number(typed), line => s.satsFor(line)) !== undefined)
  const less = $derived(allowed && askedLess(order, Number(typed), line => s.satsFor(line)) !== undefined)
  const agreed = allowed && order.items.every(line => Number(line.price) > 0) ? orderPrice(order, value => s.price(value)) : ''
  const converts = agreed && !['SAT', 'SATS', 'TESTSAT', 'TESTSATS'].includes(String(item?.currency).toUpperCase())
  let mint = $state(base.find(url => url === order?.payment?.mint) ?? usual(base))
  const testMoney = $derived(isTestMint(mint))
  const payer = order ? nameFor(order.buyer) : ''

  function submit(event: SubmitEvent) {
    event.preventDefault()
    void s.perform(async () => {
      await s.account.messaging.updateOrder(order.id, {payment: {amount: String(typed), mint, unit: 'sat', status: 'requested'}})
      s.view = 'detail'
    })
  }
</script>

{#if allowed}
  <form class="order-payment-form" onsubmit={submit}>
    {#if agreed}<p class="order-basket-row"><span>Agreed price</span><span>{agreed}</span></p>{/if}
    <label class="order-field"><span>{testMoney ? 'Amount in test sats' : 'Amount in sats'}</span><input type="number" inputmode="numeric" bind:value={typed} required min="1" step="1"></label>
    {#if converts}<p class="small muted">{suggested ? 'Converted at today’s rate.' : 'Today’s exchange rate isn’t available right now, so enter the amount yourself.'}</p>{/if}
    {#if more}<p class="small" role="status">This is more than the agreed price. {payer} is warned before paying, so tell them why in messages.</p>{/if}
    {#if less}<p class="small" role="status">This is less than the agreed price. {payer} won’t owe you the rest.</p>{/if}
    <p class="small muted">{payer} sees the amount and pays from their wallet. You collect the money on this order.</p>
    {#if closed.includes(mint)}<p class="error" role="alert">{new URL(mint).hostname} takes no new money right now. Choose another service under More options, or agree on another way to pay.</p>{/if}
    <button type="submit" class="button primary" data-order-action disabled={s.busy || closed.includes(mint)}>{order.payment ? 'Change the amount' : 'Request payment'}</button>
    <button type="button" class="button secondary" data-order-action disabled={s.busy} onclick={() => s.showDetail(order)}>Cancel</button>
    <details class="order-payment-options"><summary>More options</summary>
      <label class="order-field"><span>Wallet service</span><select bind:value={mint} aria-label="Wallet service">
        {#each mints as url}<option value={url}>{new URL(url).hostname + (isTestMint(url) ? ' · Test money' : '')}</option>{/each}
      </select></label>
      <p class="small muted">This service holds the money until you spend it or move it out.</p>
    </details>
  </form>
{/if}
