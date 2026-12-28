<script lang="ts">
  import {fiatMethodLabel} from '../escrow-offer.ts'
  import {renderDescription} from '../description.ts'
  import {translationFields} from '../translation.ts'
  import {listingURL, validListingId} from '../routes.ts'
  import {listingPublishedAt} from '../listing-dates.ts'
  import {relativeExpiry} from '../expiry.ts'
  import {courierListingType, isTransportCategory, isTransportService, transportRequestLabel} from '../transport-type.ts'
  import {offersOrderEscrow} from '../orders.ts'
  import {deliveryLabel} from '../delivery-cost.ts'
  import {listingVariationAxes} from '../listing-variations.ts'
  import {place} from '../svelte/place.ts'
  import {heroImage} from './hero.ts'
  import Photos from './Photos.svelte'
  import {imageUrl} from '../media.ts'
  import {art} from '../art.ts'
  import {withoutPhotos} from '../photos.ts'
  import Share from './Share.svelte'
  import type {ListingPageOptions, ListingPresentation} from './types.ts'

  let {listing, options}: {listing: ListingPresentation; options: ListingPageOptions} = $props()
  const saved = $derived(options.saved ?? false)
  const {onSave = () => {}, onBuy = () => {}, onMessage = undefined, onAddToBasket = undefined, onViewBasket = undefined, variations = [], onSelectVariation = undefined, priceNode, priceText = undefined, authorRow = () => null, isPreview = false, owner = undefined, onEdit = undefined, onClose = undefined, onToast = () => {}, draftPreview = false, localImage = undefined, discoverable = undefined} = options

  const hero = heroImage(listing, {draftPreview, localImage})
  let showingOriginal = $state(false)
  let inBasket = $state(options.inBasket ?? false)
  function selectImage(original: boolean) {
    showingOriginal = original
    hero.select(original, () => { showingOriginal = false })
  }
  selectImage(false)

  const pictures = draftPreview ? [] : [listing.imageUrl, ...listing.photos ?? []].filter(url => !!imageUrl(url, {width: 1200}))
  /** Fills the window with a photo. Gives back the one that was looked at last. */
  async function fullSize(url: string) {
    const {openPhotos} = await import('../photo-view.ts')
    return pictures[await openPhotos({sources: pictures, title, index: pictures.indexOf(url), fallback: art(listing)})]
  }

  const transport = isTransportCategory(listing) ? courierListingType(listing) : null
  const service = listing.side === 'offer' && isTransportService(listing)
  const category = transport ? ({parcel: 'Delivery', passenger: 'Passenger ride', both: 'Delivery and passenger rides'}[transport]) : listing.category
  const bitcoin = listing.escrow?.trade === 'bitcoin_fiat' ? listing.escrow : undefined
  const quoteOnly = !!(bitcoin || listing.externalOrder) && !hero.local && !listing.imageUrl
  const context = listing.externalOrder ? listing.externalOrder.platform : bitcoin ? (listing.side === 'request' ? 'Buying bitcoin' : 'Selling bitcoin') : draftPreview ? `${listing.side === 'request' ? 'Buying' : 'Selling'} · ${category}` : listing.side === 'request' ? `Buying${transport ? ` · ${category}` : ''}` : category
  const author = !draftPreview && !isPreview && listing.author && !listing.externalOrder ? authorRow(listing) : null

  const variationAxes = variations.length && listing.id && listing.author ? listingVariationAxes(listing as ListingPresentation & {id:string;author:string}, variations as readonly {listing:ListingPresentation & {id:string;author:string};label:string}[]) : []
  const added = listingPublishedAt(listing)
  const hasAdded = !draftPreview && added !== undefined
  const expiry = relativeExpiry(listing.expiration)
  const addedAt = hasAdded ? new Date(added * 1000) : null

  // Translation replaces the visible title and description prose, never literal values.
  let title = $state(listing.title)
  const prose: Text[] = []
  const description = listing.externalOrder && !draftPreview ? null : renderDescription(withoutPhotos(listing.description, [listing.imageUrl, ...listing.photos ?? []]), draftPreview ? {} : {prose})
  const translation = () => translationFields([listing.title, ...prose.map(text => text.textContent)], values => {
    title = values[0]
    prose.forEach((text, index) => { text.textContent = values[index + 1] })
    hero.setAlt(values[0])
  })

  const showBuy = !isPreview && !listing.externalOrder && listing.author !== owner
  const own = !isPreview && !!owner && listing.author === owner
  /** What protected payment means for whoever looks at this listing, its owner included. */
  const protection = $derived.by(() => {
    const locked = `Your money stays locked until ${service || transport ? 'the job is done' : 'you have your order'}.`
    if (!own) return showBuy && offersOrderEscrow(listing) ? locked : ''
    if (listing.externalOrder || listing.status === 'sold' || listing.escrow?.trade !== 'goods') return ''
    if (listing.side === 'request') return locked
    return service ? 'The customer’s money is locked before you start.' : 'The buyer’s money is locked before you hand anything over.'
  })
  const showEdit = !isPreview && !listing.externalOrder && listing.author === owner && !!onEdit
  // Nostr accounts are free, so feeds only show followed accounts; tell a new poster how people will find them.
  const undiscovered = showEdit && !!discoverable && !discoverable(listing.author)
  const showClose = !isPreview && !draftPreview && !listing.externalOrder && listing.author === owner && !!onClose
  let closing = $state(false)
  let problem = $state('')
  async function closeOffer() {
    closing = true
    try { await onClose(listing) } catch (error) { problem = error.message; closing = false }
  }

  const terms = listing.externalOrder ? [
    ['Payment method', listing.externalOrder.methods], ['Settlement', listing.externalOrder.layer],
    ['Bitcoin amount', listing.externalOrder.quantity === null ? '' : listing.externalOrder.quantity.toLocaleString() + ' sats'],
    ['Premium', listing.externalOrder.premium === null ? '' : listing.externalOrder.premium + '%'],
  ].filter(([, value]) => value) : []

  // Only the verified public wire event is exported, never the listing view
  // model, account state, private messages or computed relationship data.
  const raw = !isPreview && !draftPreview && listing.rawEvent ? (({id, pubkey, created_at, kind, tags, content, sig}) => JSON.stringify({id, pubkey, created_at, kind, tags, content, sig}, null, 2))(listing.rawEvent) : ''
  let copyStatus = $state('')
  async function copyEvent() {
    try { await navigator.clipboard.writeText(raw); copyStatus = 'Copied' } catch { copyStatus = 'Could not copy. Select the text below.' }
  }
  const dateLabel = (value: Date) => value.toLocaleDateString(undefined, {year: 'numeric', month: 'short', day: 'numeric'})
</script>

{#snippet still(open: (url: string) => unknown)}
    {#each hero.nodes as node}<span hidden use:place={() => node}></span>{/each}
    {#if pictures.includes(listing.imageUrl)}<button type="button" class="detail-open" aria-label="Open photo in full size" onclick={() => void open(listing.imageUrl)}></button>{/if}
    {#if hero.canToggle}
      <button type="button" class="image-original-toggle" aria-pressed={showingOriginal} aria-label={showingOriginal ? 'Pause image' : 'Show original image'} title={showingOriginal ? 'Pause image' : 'Show original'} onclick={() => selectImage(!showingOriginal)}></button>
    {/if}
{/snippet}

<article class={['detail-layout', quoteOnly && 'detail-quote-only']}>
  {#if listing.photos?.length && !draftPreview}<Photos {listing} first={still} {fullSize} />
  {:else}<div class="detail-media" hidden={quoteOnly}>{@render still(fullSize)}</div>{/if}
  <div class="detail-copy">
    <div class="eyebrow">{context}</div>
    <h1>{title}</h1>
    <span hidden use:place={() => priceNode(listing, 'detail-price')}></span>
    {#if !listing.externalOrder}<p class="detail-place">{listing.location || (listing.geohash || listing.serviceAreas ? 'On the map' : 'Anywhere')}</p>{/if}
    {#if listing.deliveryCost && priceText && !service && listing.side !== 'request'}<p class="detail-place">{deliveryLabel(listing.deliveryCost, priceText)}</p>{/if}
    {#if bitcoin}<p class="detail-quote">{bitcoin.sats.toLocaleString() + ' sats · ' + fiatMethodLabel(bitcoin.method)}</p>{/if}
    {#if author}<span hidden use:place={() => author}></span>{/if}
    {#if hasAdded || expiry !== null}
      <p class="listing-dates small muted">{#if hasAdded}<time datetime={addedAt.toISOString()} title={addedAt.toLocaleString()}>{`Added ${dateLabel(addedAt)}`}</time>{/if}{#if hasAdded && expiry !== null}{' · '}{/if}{#if expiry !== null}<time datetime={new Date(listing.expiration * 1000).toISOString()}>{expiry}</time>{/if}</p>
    {/if}
    {#if !draftPreview && variations.length && onSelectVariation}
      {#if variationAxes.length}
        {#each variationAxes as axis (axis.name)}
          <div class="detail-variants" role="group" aria-label={axis.name}>
            <span class="detail-variants-label small muted">{axis.name}</span>
            <div class="detail-variants-list">
              {#each axis.options as option (option.value)}
                <button type="button" class="variant-chip" aria-pressed={option.selected} onclick={() => onSelectVariation(option.listing)}>{option.value}</button>
              {/each}
            </div>
          </div>
        {/each}
      {:else}
        <div class="detail-variants" role="group" aria-label="Options">
          <span class="detail-variants-label small muted">Options</span>
          <div class="detail-variants-list">
            {#each variations as option (option.listing.id)}
              <button type="button" class="variant-chip" aria-pressed={option.listing.id === listing.id} onclick={() => onSelectVariation(option.listing)}>{option.label}</button>
            {/each}
          </div>
        </div>
      {/if}
    {/if}
    {#if draftPreview}
      <span hidden use:place={() => description}></span>
    {:else}
      {#snippet actions()}
        <div class="detail-actions">
          {#if showBuy}<button class="button primary" onclick={() => onBuy(listing)}>{bitcoin ? (listing.side === 'request' ? 'Message buyer' : 'Message seller') : listing.side === 'request' ? 'Respond' : service ? transportRequestLabel(listing) : 'Buy'}</button>{/if}
          {#if showBuy && onAddToBasket && !bitcoin && !service && listing.side === 'offer' && String(listing.price ?? '') !== ''}
            {#if inBasket && onViewBasket}<button class="button secondary" onclick={() => onViewBasket()}>View basket</button>
            {:else}<button class="button secondary" onclick={() => { inBasket = onAddToBasket(listing) !== false }}>Add to basket</button>{/if}
          {/if}
          {#if showBuy && onMessage && !bitcoin && listing.side !== 'request'}<button class="button secondary" onclick={() => onMessage(listing)}>{service ? 'Message' : 'Message seller'}</button>{/if}
          {#if showEdit}<button class="button primary" onclick={() => onEdit(listing)}>Edit listing</button>{/if}
          <button class="button secondary" aria-pressed={saved} onclick={() => onSave(listing)}>{saved ? '♥ Saved' : '♡ Save'}</button>
          {#if validListingId(listing.id)}<Share url={listingURL(listing.id)} {onToast} />{/if}
        </div>
        {#if showClose}
          <details class="account-option">
            <summary>{bitcoin ? 'Close offer' : 'Mark as unavailable'}</summary>
            <p class="small muted">{bitcoin ? 'People will no longer be able to take this quote.' : 'People can no longer order it. Orders you already have stay open.'}</p>
            <button class="button secondary" type="button" disabled={closing} onclick={closeOffer}>{bitcoin ? 'Close offer' : 'Mark as unavailable'}</button>
            <p class="error small" role="alert">{problem}</p>
          </details>
        {/if}
        {#if protection && !draftPreview}<p class="small detail-protection"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 4 5v6c0 5 3.4 9.3 8 11 4.6-1.7 8-6 8-11V5l-8-3Zm-1.2 14.2-3.5-3.5 1.5-1.5 2 2 4.4-4.4 1.5 1.5-5.9 5.9Z"/></svg><span><strong>{own ? 'You offer protected payment.' : 'Protected payment available.'}</strong> {protection}</span></p>{/if}
        {#if undiscovered}<p class="small muted detail-discovery-hint">People see listings from accounts followed in their network. Until someone follows you, share this listing’s link with the people you want to reach.</p>{/if}
      {/snippet}
      {#if listing.externalOrder}
        <dl class="order-terms">{#each terms as [label, value]}<dt>{label}</dt><dd>{value}</dd>{/each}</dl>
        {@render actions()}
      {:else}
        <span hidden use:place={translation}></span>
        {@render actions()}
        <span hidden use:place={() => description}></span>
      {/if}
    {/if}
    {#if isPreview && !draftPreview}<p class="small muted">Sample listing</p>{/if}
  </div>
  {#if raw}
    <details class="listing-raw-event">
      <summary>Public data</summary>
      <div class="listing-raw-tools"><button class="text-button" type="button" onclick={copyEvent}>Copy data</button><span class="small muted" role="status">{copyStatus}</span></div>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <pre tabindex="0" aria-label="Public data"><code>{raw}</code></pre>
    </details>
  {/if}
</article>
