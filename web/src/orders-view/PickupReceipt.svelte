<script lang="ts">
  import type {OrderView} from '../orders.ts'
  import type {OrdersState} from './state.svelte.ts'
  import {dateTime} from './format.ts'
  import {nameFor} from '../people.ts'
  import HandoffCode from './HandoffCode.svelte'
  /** `action` is what the person does at the handover; `receipt` keeps the signed record, folded away. `later`: something else comes first. */
  let {orders,order,part,later=false}:{orders:OrdersState;order:OrderView;part:'action'|'receipt';later?:boolean}=$props()
  const receipt=$derived(order.pickupReceipt),role=$derived(order.pickupReceiptRole)
  // Releasing protected money already says the buyer has the order, and so does the shop’s scan for a courier.
  // The signed receipt is an extra then.
  const folded=$derived(role==='collector' && (!!order.escrowTradeId || !!order.deliveryRequest && order.status==='in-transit' && !receipt))
  const scanned=$derived(!!order.handoffs?.some(item=>item.kind==='pickup' && item.action==='checked'))
  const active=$derived(order.status==='accepted'||order.status==='in-transit')
  let busy=$state(false),error=$state(''),stale=$state(false)
  $effect(()=>{
    const until=receipt && receipt.confirmedAt==null?(receipt.collectedAt+120)*1000-Date.now():undefined
    stale=until!=null && until<=0
    if(until>0 && part==='action'){const timer=setTimeout(()=>{stale=true;orders.render()},until);return ()=>clearTimeout(timer)}
  })
  async function act(confirm=false) {
    if(busy)return
    busy=true;error=''
    try{
      if(confirm)await orders.account.messaging.confirmOrderPickup(order.id)
      else await orders.account.messaging.acknowledgeOrderPickup(order.id)
      orders.render()
    }catch(cause){error=cause.message}
    finally{busy=false}
  }
</script>
{#if part==='action'}
  {#if active && receipt?.state!=='confirmed' && (role==='merchant' && (!scanned || receipt) || (role==='collector' && !folded && (!receipt || !order.deliveryRequest)))}
    <div class="order-actions pickup-receipt">
      {#if role==='merchant' && receipt && !stale}
        <button class="button primary" type="button" disabled={busy} onclick={()=>act(true)}>Confirm handover</button>
      {:else if role==='merchant'}
        <HandoffCode {orders} label="Scan pickup code" readCode={value=>orders.account.messaging.checkOrderHandoff(order.id,'pickup',value)} />
      {:else if !receipt}
        <button class="button {later?'secondary':'primary'}" type="button" disabled={busy} onclick={()=>act()}>I’ve picked it up</button>
      {:else}{@render unconfirmed()}{/if}
    </div>
  {/if}
{:else}
  {#if receipt?.state==='confirmed' || (role && role!=='merchant' && active)}
    <details class="pickup-receipt-fold"><summary>Pickup receipt</summary>
      {#if receipt?.state==='confirmed'}
        <p role="status"><strong>Pickup confirmed</strong></p>
        <p class="small">Collected · {dateTime(receipt.collectedAt)}</p>
        <p class="small">Handed over · {dateTime(receipt.confirmedAt)}</p>
        <HandoffCode {orders} label="Show receipt QR" imageLabel="Signed pickup receipt"
          description="Share this signed receipt only with someone involved in this pickup."
          showCode={()=>orders.account.messaging.showPickupReceipt(order.id)} />
      {:else}
        <p class="small">{receipt?`Waiting for ${nameFor(order.deliveryRequest?.collection?.merchant ?? order.seller)} to confirm the handover.`:'It appears here after the handover. If a phone is offline, scan it from the other person’s screen.'}</p>
        {#if role==='collector' && receipt}{@render unconfirmed()}
        {:else if folded}<button class="button secondary" type="button" disabled={busy} onclick={()=>act()}>I’ve picked it up</button>{/if}
        <HandoffCode {orders} label="Scan receipt QR" readCode={value=>orders.account.messaging.verifyPickupReceipt(order.id,value)} />
      {/if}
    </details>
  {/if}
  {#each order.previousPickupReceipts??[] as previous (previous.reference)}
    <details class="pickup-receipt-fold"><summary>Earlier pickup · {dateTime(previous.confirmedAt)}</summary>
      <p class="small">Collected · {dateTime(previous.collectedAt)}</p>
      <p class="small">Handed over · {dateTime(previous.confirmedAt)}</p>
      <HandoffCode {orders} label="Show earlier receipt QR" imageLabel="Earlier signed pickup receipt"
        showCode={()=>orders.account.messaging.showPickupReceipt(order.id,previous.reference)} />
    </details>
  {/each}
{/if}
{#if error}<p class="error" role="alert">{error}</p>{/if}

{#snippet unconfirmed()}
  {#if stale}<button class="button secondary" type="button" disabled={busy} onclick={()=>act()}>Ask for the receipt again</button>
  {:else}
    <HandoffCode {orders} label="Show pickup receipt" imageLabel="Signed pickup acknowledgment" expires
      description="Only needed if a phone is offline. Valid for two minutes."
      showCode={()=>orders.account.messaging.acknowledgeOrderPickup(order.id)} />
  {/if}
{/snippet}
