<script lang="ts">
  import {onMount} from 'svelte'
  import {defaultEscrowProvider, marketplaceToolEnabled} from '../marketplace-flags.ts'
  import type {EscrowOffer} from '../escrow-offer.ts'

  let {form, subject = () => 'goods', wanted = () => false}: {form: HTMLFormElement; subject?: () => 'goods' | 'transport' | 'escrow'; wanted?: () => boolean} = $props()
  let edit = $state(false)
  let editingOffer = $state.raw<EscrowOffer | undefined>()
  // Buyers trust protected listings more, so new listings offer it once a provider is suggested.
  let protect = $state(!!defaultEscrowProvider())
  let trade = $state('goods')
  let sats = $state('')
  let method = $state('bank_transfer')
  let version = $state(0)
  let tradeSelect: HTMLSelectElement
  let box: HTMLInputElement

  // An escrow provider’s own listing is not something to buy.
  const kind = $derived.by(() => { void version; return subject() })
  const buying = $derived.by(() => { void version; return wanted() })
  const enabled = $derived.by(() => { void version; return kind !== 'escrow' && marketplaceToolEnabled('escrow') && (!edit || !editingOffer || editingOffer.trade === 'bitcoin_fiat') })
  const bitcoin = $derived(edit ? editingOffer?.trade === 'bitcoin_fiat' : enabled && protect && trade === 'bitcoin_fiat')

  /** Also re-applies what the composer changes directly: the shared price field and busy-disabled controls. */
  export function sync(editing = edit) {
    // What an edited listing offers says nothing about the next one.
    if (edit && !editing) { editingOffer = undefined; protect = !!defaultEscrowProvider(); trade = 'goods'; sats = '' }
    edit = editing; version++
    const price = form.elements.namedItem('price') as HTMLInputElement
    const isBitcoin = editing ? editingOffer?.trade === 'bitcoin_fiat' : marketplaceToolEnabled('escrow') && protect && trade === 'bitcoin_fiat'
    price.parentElement.firstChild.textContent = isBitcoin ? 'Total fiat price' : wanted() ? 'Budget' : 'Price'
    price.placeholder = isBitcoin ? '0.00' : 'Negotiable'
    if (tradeSelect) tradeSelect.disabled = editing
    // Emptying the form also unticks the box, which must not say something else than what is published.
    if (box) box.checked = protect
  }
  /** A listing without protection stays that way until its seller ticks it. */
  export function setEditingOffer(offer?: any) {
    edit = true; editingOffer = offer; protect = !!offer; trade = offer?.trade ?? 'goods'
    sats = offer?.trade === 'bitcoin_fiat' ? String(offer.sats) : ''; method = offer?.method ?? 'bank_transfer'
  }
  export function choices() {
    const on = subject() !== 'escrow' && marketplaceToolEnabled('escrow') && (!edit || !editingOffer || editingOffer.trade === 'bitcoin_fiat') && protect
    return {escrow: on ? (trade === 'goods' ? {trade: 'goods'} : {trade: 'bitcoin_fiat', sats: Number(sats), method}) : undefined}
  }
  /** What was chosen here, for a listing that is finished later. */
  export function written() { return {protect, trade, sats, method} }
  export function restore(kept: any) { if (kept) { ({protect, trade, sats, method} = kept); sync() } }
  onMount(() => {
    const changed = () => sync()
    window.addEventListener('market-tools-change', changed)
    return () => window.removeEventListener('market-tools-change', changed)
  })
  // Direct listeners: this component sits inside the composer's own Svelte form, so it avoids a second delegated root there.
  const onChange = (node: HTMLElement, handler: (event: Event) => void) => {
    node.addEventListener('change', handler)
    return {destroy() { node.removeEventListener('change', handler) }}
  }
  const onInput = (node: HTMLElement, handler: (event: Event) => void) => {
    node.addEventListener('input', handler)
    return {destroy() { node.removeEventListener('input', handler) }}
  }
  function tradeChanged() {
    if (trade === 'bitcoin_fiat' && !edit) {
      const expiry = form.elements.namedItem('expiration') as HTMLSelectElement
      if (expiry && !expiry.value) expiry.value = '1w'
    }
    sync()
  }
</script>

<fieldset class="post-trade-tools" hidden={!enabled}><legend>Payment</legend><label class="checkbox-label" hidden={!enabled || edit && !!editingOffer}><input bind:this={box} type="checkbox" checked={protect} use:onChange={e => { protect = (e.currentTarget as HTMLInputElement).checked; sync() }}>Offer protected payment</label><p class="small muted" hidden={!enabled || edit && !!editingOffer || !protect}>{buying ? kind === 'transport' ? 'You lock the money first. The driver gets it when the job is done.' : 'You lock the money first. The seller gets it when you have your order.' : kind === 'transport' ? 'The customer’s money is locked before you start. You approve each job. Someone who books you to deliver an order they sold pays you directly, so you can ask for the money first.' : 'The buyer’s money is locked before you hand anything over. You approve each order.'}</p><details class="post-bitcoin" open={bitcoin} hidden={!enabled || !protect || kind === 'transport' && trade === 'goods' || edit && !editingOffer}><summary>{buying ? 'Buying bitcoin?' : 'Selling bitcoin?'}</summary><label>Trade<select bind:this={tradeSelect} value={trade} use:onChange={e => { trade = (e.currentTarget as HTMLSelectElement).value; tradeChanged() }}><option value="goods">Goods or services</option><option value="bitcoin_fiat">Bitcoin for fiat</option></select></label></details><label hidden={!enabled || !bitcoin}>Bitcoin amount in sats<input value={sats} use:onInput={e => sats = (e.currentTarget as HTMLInputElement).value} inputmode="numeric" placeholder="100000"></label><label hidden={!enabled || !bitcoin}>Fiat payment method<select value={method} use:onChange={e => method = (e.currentTarget as HTMLSelectElement).value}><option value="bank_transfer">Bank transfer</option><option value="cash">Cash in person</option></select></label></fieldset>
