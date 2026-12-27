<script lang="ts">
  import {EXPIRY_CHOICES} from '../expiry.ts'
  import {LISTING_CATEGORIES, LEGACY_CATEGORIES} from '../categories.ts'
  import {COUNTRY_CODES} from '../shipping.ts'
  import {place} from '../svelte/place.ts'
  import type {ComposerState} from './state.svelte.ts'
  import Preview from './Preview.svelte'

  let {composer: c}: {composer: ComposerState} = $props()
  const countryNames = new Intl.DisplayNames([navigator.language || 'en'], {type: 'region'})
  const sides = [['offer', 'Selling'], ['request', 'Buying']]
  let sideButtons: HTMLButtonElement[] = $state([])

  /** Appends a node built elsewhere after this element's own children. */
  function append(node: HTMLElement, child: HTMLElement) { node.append(child) }

  function sideKey(event: KeyboardEvent, index: number) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - index
    c.chooseSide(sides[next][0]); sideButtons[next].focus()
  }
  /** Shows a chosen photo from this device; nothing is uploaded yet. */
  function thumbnail(node: HTMLImageElement, file: File) {
    const url = URL.createObjectURL(file)
    node.src = url
    return {destroy() { URL.revokeObjectURL(url) }}
  }
  const hint = $derived(c.escrowService ? 'How you settle disputes, how fast you answer and what you charge'
    : c.side === 'request' ? 'What you need, and anything a seller should know'
    : c.category === 'transport' ? 'When you’re available, what you can take and how you charge' : 'Condition, size and anything a buyer should know')
  function submit(event: SubmitEvent) { event.preventDefault(); void c.publish() }
  /** Publishing is a tap on its button, never the Enter key in a half-filled form. */
  function onKey(event: KeyboardEvent) { if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault() }
</script>

<button class="dialog-close icon-button" id="post-close" aria-label="Close listing editor" onclick={() => c.dialog.close()}>×</button>
<h2 bind:this={c.headingNode}>{c.heading}</h2>
{#if c.resumed}
  <p class="post-resumed"><span>{c.editing ? 'You haven’t saved these changes yet.' : 'We kept what you wrote.'}</span> <button type="button" class="text-button" id="post-start-over" disabled={c.busy} onclick={() => c.startOver()}>{c.editing ? 'New listing instead' : 'Start over'}</button></p>
{/if}
<form id="post-form" bind:this={c.form} hidden={c.reviewing} onsubmit={submit} onkeydown={onKey} oninput={event => c.input(event)}>
  <div class="post-side-tabs" hidden={c.escrowService} role="radiogroup" aria-label="Listing type">
    {#each sides as [value, label], index}
      <button type="button" role="radio" data-post-side={value} aria-checked={c.side === value} tabindex={c.side === value ? 0 : -1} disabled={c.busy}
        bind:this={sideButtons[index]} onclick={() => c.chooseSide(value)} onkeydown={event => sideKey(event, index)}>{label}</button>
    {/each}
  </div>
  <input type="hidden" name="side" value={c.side} disabled={c.busy}>
  <div class="post-photos">
    <ul id="post-file-list" class="post-file-list">
      {#each c.files as entry, index (entry.file)}
        <li>
          {#if entry.file.type.startsWith('image/')}<img alt={entry.file.name} use:thumbnail={entry.file}>{:else}<span>{entry.file.name}</span>{/if}
          <button type="button" disabled={c.busy} aria-label="Remove {entry.file.name}" onclick={() => c.removeFile(index)}>×</button>
        </li>
      {/each}
      <li class="post-photo-add"><label><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3 7.2 5H4a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3.2L15 3H9Zm3 5.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9Zm0 2a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z"/></svg><span>{c.files.length ? 'Add more' : 'Add photos'}</span><input id="post-files" class="sr-only" type="file" multiple aria-describedby="post-file-help" disabled={c.busy} onchange={event => c.addFiles(event.currentTarget)}></label></li>
    </ul>
    <p id="post-file-help" class="small muted">The first photo is the cover. Up to 8 photos or files, 8 MB each.{#if !c.files.length && !c.editing && c.side === 'offer' && !c.escrowService && c.category !== 'transport'}{' Home shows listings with photos. People find others by searching.'}{/if}</p>
  </div>
  <label>Title<input name="title" maxlength="160" required autocomplete="off" disabled={c.busy}></label>
  <div class="form-pair"><label>Price<input name="price" inputmode="decimal" placeholder="Negotiable" disabled={c.busy}></label><label>Currency<input name="currency" maxlength="12" autocapitalize="characters" disabled={c.busy}></label></div>
  <label>Description<textarea name="description" rows="4" maxlength="12000" placeholder={hint} disabled={c.busy}></textarea></label>
  <label hidden={c.escrowService}>Category<select name="category" disabled={c.busy} onchange={() => c.syncAreaEditor()}>{#each LISTING_CATEGORIES as [value, label]}<option {value}>{label}</option>{/each}{#each LEGACY_CATEGORIES as value}<option {value} hidden>{value[0].toUpperCase() + value.slice(1)}</option>{/each}</select></label>
  <label id="post-transport-type" hidden={c.category !== 'transport'}>Transport type<select name="transportType" disabled={c.controls.transportDisabled} onchange={() => c.changeTransport()}><option value="">Not specified</option><option value="parcel">Delivery</option><option value="passenger">Passenger ride</option><option value="both">Both</option></select></label>
  <label hidden={c.escrowService}>Location <span class="muted">· optional</span><input name="location" maxlength="160" placeholder="e.g. Lisbon, Portugal" autocomplete="off" disabled={c.busy} oninput={() => c.searchPlace()}></label>
  {#if c.placeSuggestions.length}
    <ul class="post-place-suggestions" aria-label="Places">
      {#each c.placeSuggestions as place (place.label + place.lat + place.lng)}<li><button type="button" class="text-button" onclick={() => c.choosePlace(place)}>{place.label}</button></li>{/each}
    </ul>
  {/if}
  <details class="post-service-areas" hidden={c.areaHidden} bind:this={c.areaEditor} ontoggle={() => c.syncAreaEditor()} use:append={c.areaPicker.element}><summary>Transport areas</summary></details>
  <details id="post-map-pin" hidden={c.escrowService} bind:this={c.mapPin}>
    <summary>Map location</summary>
    <label>Show on the map<select name="pinPrecision" disabled={c.busy} onchange={() => c.changePrecision()}><option value="4" selected>Approximate area</option><option value="exact">Exact place</option></select></label>
    <label>Coordinates<input name="pinCoordinates" maxlength="80" placeholder="Latitude, longitude" autocomplete="off" disabled={c.busy} oninput={() => c.changePin()}></label>
    <button id="post-add-area" class="text-button" type="button" disabled={c.busy} onclick={() => c.useLocation()}>Use my location</button>
    <p class="small muted" id="post-pin-hint">{c.pinHint}</p>
  </details>
  <details hidden={c.escrowService}>
    <summary>Delivery</summary>
    <label><input type="checkbox" name="shippingEnabled" disabled={c.busy} onchange={() => c.toggleDelivery()}> Offer delivery</label>
    <p class="small muted" id="post-delivery-hint">{c.deliveryHint}</p>
    <button type="button" id="post-remove-delivery" class="text-button" hidden={!c.canRemoveDelivery} disabled={c.busy} onclick={() => c.removeDelivery()}>Remove existing delivery</button>
    <fieldset id="post-delivery-fields" hidden={!c.shippingEnabled} disabled={c.controls.deliveryDisabled}>
      <legend class="sr-only">Delivery destinations and cost</legend>
      <label>Delivery cost<input name="shippingPrice" inputmode="decimal" placeholder="0 for free delivery" required={c.shippingEnabled} disabled={c.busy}></label>
      <p class="small muted">For the whole order, in the listing currency.</p>
      <label>Delivers to <span class="muted">· optional</span><select id="post-country-add" disabled={c.busy} onchange={event => c.addCountry(event.currentTarget)}><option value="">Add a country…</option>{#each COUNTRY_CODES as code}<option value={code} disabled={c.countries.includes(code)}>{countryNames.of(code)} ({code})</option>{/each}</select></label>
      <div id="post-delivery-countries">
        {#each c.countries as code (code)}
          <button type="button" class="text-button" aria-label="Remove {countryNames.of(code)}" disabled={c.busy} onclick={() => c.removeCountry(code)}>{countryNames.of(code)} ×</button>
        {/each}
      </div>
    </fieldset>
  </details>
  <details class="post-more"><summary>More options</summary>
    <label>Expires in<select name="expiration" disabled={c.busy} onchange={() => { c.expiryChosen = true }}>{#each EXPIRY_CHOICES as option}<option value={option.value}>{option.label}</option>{/each}<option value="keep" hidden={!c.editing} disabled={c.controls.keepDisabled}>{c.keepLabel}</option></select></label>
    <label>Tags <span class="muted">· optional</span><input name="tags" maxlength="488" autocomplete="off" disabled={c.busy}></label>
    <details class="post-image-link"><summary>Image link</summary><label><span class="sr-only">Image link</span><input name="image" type="url" placeholder="https://…" autocomplete="off" disabled={c.busy}></label></details>
  </details>
  {@render reach()}
  <button id="post-submit" class="button primary" disabled={c.busy}>{c.publishLabel}</button>
  <button id="post-look" type="button" class="text-button" disabled={c.busy} onclick={() => c.review()}>Preview</button>
</form>
<section id="post-preview" hidden={!c.reviewing}>
  <div id="post-preview-content">
    {#if c.preview}
      {#key c.preview}
        {#if c.preview.delivery}<p class="small muted">{c.preview.delivery}</p>{/if}
        <Preview draft={c.preview.draft} files={c.preview.files} priceNode={c.options.priceNode} mediaArea={c.preview.areaInMedia ? c.preview.area?.element : undefined} areaReused={c.preview.areaReused} />
        {#if c.preview.area && !c.preview.areaInMedia}<span hidden use:place={() => c.preview.area.element}></span>{/if}
      {/key}
    {/if}
  </div>
  {@render reach()}
  <div class="post-preview-actions">
    <button id="post-edit" type="button" class="button secondary" disabled={c.busy} onclick={() => c.editDraft()}>Edit</button>
    <button id="post-publish" type="button" class="button primary" disabled={c.busy} onclick={() => c.publish()}>{c.publishLabel}</button>
  </div>
</section>
{#snippet reach()}
  <p class="small muted post-public">Your listing and its photos will be public.</p>
  {#if c.unfollowed}<p class="small muted post-public">People see listings from accounts followed in their network. Until someone follows you, share your listing’s link with the people you want to reach.</p>{/if}
{/snippet}
<p id="post-progress" class="small muted" role="status">{c.progress}</p>
<p id="post-error" class="error" role="alert">{c.error}</p>

<style>
  /* Rarely used choices are quiet rows below the fields everyone fills in. */
  .post-resumed { display:flex; align-items:center; justify-content:space-between; gap:12px; margin:0 0 16px; color:var(--muted); }
  :global(#post-form > details, #post-form .post-bitcoin) { border-top:1px solid var(--line); margin:0; }
  :global(#post-form > details > summary, #post-form .post-bitcoin > summary) { padding:15px 2px; font-size:15px; font-weight:500; cursor:pointer; }
  :global(#post-form > details[open], #post-form .post-bitcoin[open]) { padding-bottom:10px; }
  :global(#post-form .post-trade-tools) { margin:18px 0 0; }
  :global(#post-submit) { width:100%; margin-top:12px; }
  #post-look { display:block; margin:12px auto 0; }
  .post-public { margin:18px 0 0; }
  .post-public + .post-public { margin-top:6px; }
  .post-photos { margin:14px 0 6px; }
  .post-file-list { display:grid; grid-template-columns:repeat(auto-fill,minmax(96px,1fr)); gap:10px; list-style:none; margin:0; padding:0; }
  .post-file-list li { position:relative; aspect-ratio:1; border-radius:14px; background:var(--soft); overflow:hidden; display:grid; place-items:center; padding:0; border:0; }
  .post-file-list img { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; }
  .post-file-list li > span { padding:8px; font-size:12px; overflow-wrap:anywhere; }
  .post-file-list li > button { position:absolute; top:6px; right:6px; width:28px; height:28px; padding:0; border-radius:50%; background:var(--bg); color:var(--ink); font-size:18px; line-height:1; }
  .post-photo-add label { position:absolute; inset:0; display:grid; place-content:center; justify-items:center; gap:6px; margin:0; cursor:pointer; font-size:13px; font-weight:600; border:2px dashed var(--line); border-radius:14px; }
  .post-photo-add label:hover { background:var(--hover); }
  .post-photo-add label:focus-within { outline:2px solid var(--accent); outline-offset:2px; }
  .post-photo-add svg { width:26px; height:26px; fill:currentColor; }
</style>
