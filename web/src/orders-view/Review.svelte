<script lang="ts">
  import {enterSendsNothing} from '../dom.ts'
  import {translateListingTitle} from '../translation-content.ts'
  import {imageUrl, readImageSettings} from '../media.ts'
  import {art} from '../art.ts'
  import type {createDeliveryPlaceInput} from '../delivery-place-ui.ts'
  import {place} from '../svelte/place.ts'
  import {courierListingType, isTransportService, transportRequestLabel} from '../transport-type.ts'
  import Person from './Person.svelte'
  import {goodsCheckout, offersOrderEscrow, peopleLabel, type Fulfillment} from '../orders.ts'
  import {deliveryCostOf} from '../delivery-cost.ts'
  import {linePrice, orderPrice} from './summary.ts'
  import {profileURL} from '../routes.ts'
  import {asks} from '../basket.ts'
  import type {OrdersState} from './state.svelte.ts'

  let {orders: s}: {orders: OrdersState} = $props()
  const {account, escrow} = s
  // A fresh form per render; later listing changes never reset what was typed.
  let listing = $state.raw(s.listing)
  const selection = s.basketSelection
  let lines = $state.raw(selection?.items ?? [])
  const typed = s.typed(), form = s.typedForm
  const firstQuantity = lines[0]?.quantity ?? typed?.quantity ?? 1
  const extra = $derived(lines.slice(1))
  const places = [...s.editors]
  const escrowable = !!(escrow && !extra.length && listing && listing.author !== s.owner() && offersOrderEscrow(listing))
  const service = !!listing && isTransportService(listing)
  const physical = listing && goodsCheckout(listing) && extra.every(item => goodsCheckout(item.listing))
  /** Somebody who takes both has to know what to come with. */
  const either = service && courierListingType(listing) === 'both'
  /** Somebody looking for another driver has said this before. */
  const dropped = service ? s.tripBefore() : undefined, before = dropped?.trip
  let cargo = $state<string | undefined>(!either ? undefined : typed?.cargo ?? (before ? before.passengers ? 'People' : 'A parcel' : undefined))
  /** A minibus. Whoever needs more agrees on it in messages. */
  const mostPeople = 20
  let people = $state(Math.min(typed?.people ?? before?.passengers ?? 1, mostPeople))
  const riding = $derived(service && (either ? cargo === 'People' : courierListingType(listing) === 'passenger'))
  let addressMissing = $state(false)
  /** Empty leaves it to the chat with the seller. */
  let fulfillment = $state<Fulfillment | ''>(typed?.fulfillment ?? 'merchant-delivery')
  const named = $derived(physical ? deliveryCostOf([listing, ...extra.map(item => item.listing)]) : undefined)
  /** What the seller changed since this page opened. */
  let changed = $state.raw<string[]>([])
  /** Nobody orders at a price they have not seen: a change shows here first, and sending again accepts it. */
  function moved() {
    const before = lines.length ? lines.map(item => item.listing) : [listing], now = before.map(value => s.latest(value))
    changed = now.flatMap((value, index) => asks(value) === asks(before[index]) ? [] : [value.price === before[index].price && value.currency === before[index].currency ? 'The seller just changed the delivery cost. Check it before you send.' : `The seller just changed the price${lines.length > 1 ? ` of ${value.title}` : ''}. It’s now ${s.price(value)}.`])
    if (!changed.length) return false
    listing = now[0]; lines = lines.map((item, index) => ({...item, listing: now[index]}))
    return true
  }
  /** What the seller charges to bring it, once that is how the buyer wants it. */
  const delivery = $derived(fulfillment === 'merchant-delivery' ? named : undefined)
  const imageConfig = readImageSettings()
  let image = $state(listing ? (imageUrl(listing.imageUrl, {width: 160, static: true}, imageConfig) || (imageConfig.useProxy ? null : imageUrl(listing.imageUrl, {width: 160}, imageConfig)) || art(listing)) : '')
  let fellBack = false
  const provider = escrowable ? escrow.suggestedProvider(listing) : null
  // With nobody to suggest yet, the buyer chooses: paying directly is never the silent default.
  let protect = $state<boolean | undefined>(escrowable ? s.withEscrow || escrow.canCheckout(listing) || undefined : false)
  let undecided = $state(false)
  let otherProvider = $state(false)
  // Stays the same for this form, so trying again never creates a second order.
  const tradeId = escrowable ? escrow.newId() : ''
  let quantity = $state<number | undefined>(firstQuantity)
  let note: HTMLTextAreaElement, title: HTMLElement
  const counted = $derived(Number.isInteger(quantity) && quantity! > 0)
  // Rates can arrive while checkout is open.
  let looked = $state(0)
  const total = $derived.by(() => { void looked; return escrowable && counted ? escrow.total(listing, {quantity, ...(physical && fulfillment ? {fulfillment} : {})}) : null })
  $effect(() => { if (!escrowable || !counted || total) return; const timer = setInterval(() => { looked++ }, 2000); return () => clearInterval(timer) })
  let opened = false
  $effect(() => {
    const now = {quantity, fulfillment, cargo, people}
    if (opened) s.keepTyped(now)
    opened = true
  })
  const inOneStep = $derived(!!provider && !otherProvider && !!total)

  function editor(anchor: HTMLElement, value: ReturnType<typeof createDeliveryPlaceInput>) {
    anchor.before(value.element)
    return {destroy() { value.destroy(); value.element.remove() }}
  }

  function submit(event: SubmitEvent) {
    event.preventDefault()
    const count = Number(quantity), message = [cargo === 'A parcel' && cargo, note.value.trim()].filter(Boolean).join('. ')
    if (!Number.isInteger(count) || count < 1 || count > 999) { (event.currentTarget as HTMLFormElement).reportValidity(); return }
    // The browser cannot check this itself: the field is hidden, not gone, for the other choices.
    const delivered = physical && fulfillment === 'merchant-delivery', address = delivered ? places[0]?.readOptional() : undefined
    addressMissing = delivered && !address
    undecided = protect === undefined
    if (undecided) (event.currentTarget as HTMLFormElement).querySelector<HTMLInputElement>('[name=protection]')?.focus()
    if (undecided && !addressMissing) return
    if (addressMissing) { places[0]?.element.querySelector('input')?.focus(); return }
    if (moved()) return
    void s.perform(async () => {
      const draft = {quantity: count, note: message, ...(physical && fulfillment ? {fulfillment} : {}), ...(address ? {deliverTo: address} : {}), ...(extra.length ? {basket: extra.map(item => ({listing: item.listing, quantity: item.quantity}))} : {}), ...(places.length === 2 ? {deliveryRequest: {pickup: places[0].read(), destination: places[1].read(), ...(riding ? {passengers: people} : {})}} : {})}
      const saved = order => {
        if (selection) {
          s.basket?.consume([{id: listing.id, quantity: count}, ...extra.map(item => ({id: item.listing.id, quantity: item.quantity}))], selection.owner)
          s.basketChanged()
        }
        s.forgetTyped(form)
        s.data = account.state()
        s.showDetail(order)
        s.announce('Order requested')
      }
      if (protect) {
        if (inOneStep) return void await escrow.request(listing, draft, saved, tradeId)
        if (!escrow.canCheckout(listing)) escrow.enableCheckout(listing)
        await escrow.checkout(listing, {...draft, ...(otherProvider ? {choose: true} : {})}, saved)
      } else saved(await account.messaging.requestOrder(listing, draft))
    })
  }
</script>

{#if listing}
  <form class="order-review" onsubmit={submit} onkeydown={enterSendsNothing}>
    <div class="order-review-item">
      <img alt="" referrerpolicy="no-referrer" src={image} onerror={() => { if (fellBack) return; fellBack = true; image = art(listing) }}>
      <div>
        {#if extra.length}
          <h3>{lines.reduce((sum, item) => sum + item.quantity, 0)} items</h3>
          <p class="order-review-price">{orderPrice({items: lines.map(item => ({...item.listing, quantity: item.quantity}))}, value => s.price(value))}</p>
        {:else}
          <h3 bind:this={title}>{listing.title}</h3>
          <p class="order-review-price">{quantity && quantity > 1 ? linePrice({...listing, quantity}, value => s.price(value)) : s.price(listing)}</p>
          <span hidden use:place={() => translateListingTitle(listing, title)}></span>
        {/if}
      </div>
    </div>
    <Person orders={s} pubkey={listing.author} label={!service ? 'Seller' : riding ? 'Driver' : 'Courier'} />
    {#if places.length === 2}{#each places as value}<span hidden use:editor={value}></span>{/each}{/if}
    <label class="order-field" hidden={extra.length > 0 || service}><span>Quantity</span><input bind:value={quantity} type="number" inputmode="numeric" required min="1" max="999" step="1"></label>
    {#if extra.length}
      <div class="order-basket-items">
        {#each lines as item (item.listing.id)}<p class="order-basket-row"><span>{item.quantity} × {item.listing.title}</span><span>{linePrice({...item.listing, quantity: item.quantity}, value => s.price(value))}</span></p>{/each}
      </div>
    {/if}
    {#if physical}
      <label class="order-field"><span>How would you like to receive your order?</span>
        <select bind:value={fulfillment}><option value="merchant-delivery">Seller arranges delivery{named ? ` · ${Number(named.price) > 0 ? s.price(named) : 'free'}` : ''}</option><option value="pickup">I’ll pick it up</option><option value="buyer-courier">I’ll arrange my own delivery</option><option value="">Agree in chat</option></select>
      </label>
      <div class="order-address" hidden={fulfillment !== 'merchant-delivery'} oninput={() => { addressMissing = false }}>
        {#if places.length === 1}<span hidden use:editor={places[0]}></span>{/if}
        {#if addressMissing}<p class="error" role="alert">Add your delivery address, or choose another way to get your order.</p>{/if}
        <p class="small muted">Only the seller, and the courier they book, see your address.{delivery ? '' : ' Agree on the delivery cost with them in messages.'}</p>
      </div>
      {#if fulfillment === 'pickup'}<p class="small muted">The seller adds the pickup address here after they accept.</p>{/if}
      {#if fulfillment === 'buyer-courier'}<p class="small muted">Share the destination only with your delivery provider.</p>{/if}
    {/if}
    {#if delivery && Number(delivery.price) > 0}
      <p class="order-basket-row order-basket-total"><span>Total with delivery</span><span>{orderPrice({items: [{...listing, quantity: counted ? quantity! : 1}, ...extra.map(item => ({...item.listing, quantity: item.quantity}))], deliveryCost: delivery}, value => s.price(value))}</span></p>
    {/if}
    {#if either}
      <fieldset class="order-protection">
        <legend>Who or what is going?</legend>
        {#each ['People', 'A parcel'] as kind (kind)}<label class="order-choice"><input type="radio" name="cargo" value={kind} required bind:group={cargo}><span>{kind}</span></label>{/each}
      </fieldset>
    {/if}
    {#if riding}
      <div class="order-basket-row order-people">
        <span>How many people are going?</span>
        <span class="order-basket-quantity" role="group" aria-label="How many people are going?">
          <button type="button" class="icon-button" aria-label="One person fewer" disabled={people <= 1} onclick={() => { people-- }}>−</button>
          <span aria-live="polite" aria-label={peopleLabel(people)}>{people}</span>
          <button type="button" class="icon-button" aria-label="One person more" disabled={people >= mostPeople} onclick={() => { people++ }}>+</button>
        </span>
      </div>
    {/if}
    <label class="order-field"><span>{service ? 'Notes' : 'Message to the seller'}</span><textarea bind:this={note} value={typed?.note ?? dropped?.note ?? ''} oninput={() => s.keepTyped({note: note.value})} maxlength="2000" placeholder={service ? 'Optional. When, and anything they should know, like what you’re sending or the door code' : 'Optional'} rows="3"></textarea></label>
    {#if escrowable}
      <fieldset class="order-protection">
        <legend>Payment</legend>
        <label class="order-choice"><input type="radio" name="protection" value={true} bind:group={protect}><span><strong>Protected payment</strong><span class="small muted">Your money is locked until {service ? 'the job is done' : 'you have your order'}. Something wrong? {provider && !otherProvider ? provider.name : 'An escrow provider'} helps settle it.</span></span></label>
        {#if protect && provider && !otherProvider}
          <div class="order-provider">
            {#if provider.notice}<p class="small muted">{provider.notice}</p>{/if}
            <a class="link-button" href={profileURL(provider.profile)} target="_blank" rel="noopener">About {provider.name}</a>
            <button type="button" class="link-button" onclick={() => { otherProvider = true }}>Use another escrow provider</button>
          </div>
        {:else if protect && provider}
          <div class="order-provider"><p class="small muted">You choose the provider next.</p><button type="button" class="link-button" onclick={() => { otherProvider = false }}>Use {provider.name}</button></div>
        {/if}
        <label class="order-choice"><input type="radio" name="protection" value={false} bind:group={protect}><span><strong>{service ? 'Pay them directly' : 'Pay the seller directly'}</strong><span class="small muted">Choose this only if you trust {service ? 'them' : 'the seller'}. Nobody can help you get the money back.</span></span></label>
        {#if undecided && protect === undefined}<p class="error" role="alert">Choose how you want to pay.</p>{/if}
      </fieldset>
    {/if}
    {#if protect && inOneStep && total && !['SAT', 'SATS', 'TESTSAT', 'TESTSATS'].includes(String(listing.currency).toUpperCase())}<p class="small muted">You will lock {total.toLocaleString()} sats at today’s rate.</p>{/if}
    {#if protect && provider && !otherProvider && counted && !total}<p class="small muted">{Number(listing.price) > 0 ? 'Today’s exchange rate isn’t available right now.' : 'This has no fixed price.'} Next, you set the amount in sats.</p>{/if}
    {#if protect !== undefined}<p class="small muted">{protect ? `You pay only after ${service ? 'they accept' : 'the seller accepts'}.` : service ? 'They confirm first. No payment is taken now.' : 'The seller confirms your request first. No payment is taken here.'}</p>{/if}
    {#if !escrowable}<p class="small muted">You pay {service ? 'them' : 'the seller'} directly{extra.length ? ' for several items in one order' : ''}. Order only if you trust them: nobody can help you get the money back.</p>{/if}
    {#each changed as text (text)}<p role="alert"><strong>{text}</strong></p>{/each}
    {#if s.error}<p class="error" role="alert">{s.error}</p>{/if}
    <button type="submit" class="button primary" data-order-action disabled={s.busy || listing.author === s.owner()}>{protect && !inOneStep ? (provider && !otherProvider ? 'Continue' : 'Choose escrow provider') : service ? transportRequestLabel(listing) : 'Send order request'}</button>
  </form>
{/if}
