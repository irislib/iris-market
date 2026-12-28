<script lang="ts">
  import type {Snippet} from 'svelte'
  import {createStaticImage} from '../media.ts'
  import {art} from '../art.ts'
  import {place} from '../svelte/place.ts'
  import type {ListingPresentation} from './types.ts'

  /** Swipe or tap through a listing's photos. The first keeps its own controls. */
  let {listing, first, fullSize}: {listing: ListingPresentation; first: Snippet<[(url: string) => unknown]>; fullSize: (url: string) => Promise<string>} = $props()
  const count = $derived((listing.photos?.length ?? 0) + 1)
  let strip: HTMLDivElement
  let current = $state(0)

  const photo = (url: string, number: number) => createStaticImage(url, {width: 1200, className: 'detail-art', alt: `${listing.title}, photo ${number} of ${count}`, fallback: art(listing)})
  const thumbnail = (url: string) => createStaticImage(url, {width: 160, height: 160, square: true, alt: '', fallback: art(listing)})
  /** The page then shows the photo that was looked at last. */
  async function open(url: string) { const index = [listing.imageUrl, ...listing.photos].indexOf(await fullSize(url)); if (index >= 0) show(index, true) }
  function show(index: number, atOnce = false) {
    current = index
    strip.scrollTo({left: index * strip.clientWidth, behavior: atOnce || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'})
  }
  function scrolled() { if (strip.clientWidth) current = Math.min(count - 1, Math.max(0, Math.round(strip.scrollLeft / strip.clientWidth))) }
</script>

<div class="detail-photos">
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="detail-photo-strip" bind:this={strip} onscroll={scrolled} tabindex="0" role="group" aria-label="Photos">
    <div class="detail-media">{@render first(open)}</div>
    {#each listing.photos as url, index (url)}<div class="detail-media"><span hidden use:place={() => photo(url, index + 2)}></span><button type="button" class="detail-open" aria-label="Open photo {index + 2} in full size" onclick={() => void open(url)}></button></div>{/each}
  </div>
  <div class="detail-thumbnails">
    {#each [listing.imageUrl, ...listing.photos] as url, index (index)}
      <button type="button" aria-label="Photo {index + 1} of {count}" aria-pressed={current === index} onclick={() => show(index)}><span hidden use:place={() => thumbnail(url)}></span></button>
    {/each}
  </div>
</div>

<style>
  .detail-photos { min-width:0; display:grid; gap:10px; }
  .detail-photo-strip { display:flex; overflow-x:auto; scroll-snap-type:x mandatory; scrollbar-width:none; border-radius:22px; }
  .detail-photo-strip::-webkit-scrollbar { display:none; }
  .detail-photo-strip > :global(.detail-media) { flex:0 0 100%; scroll-snap-align:start; border-radius:0; }
  .detail-thumbnails { display:flex; gap:8px; overflow-x:auto; scrollbar-width:none; padding:2px; }
  .detail-thumbnails button { flex:0 0 60px; height:60px; padding:0; border-radius:12px; overflow:hidden; background:var(--soft); opacity:.65; }
  .detail-thumbnails button[aria-pressed=true] { opacity:1; box-shadow:0 0 0 2px var(--accent, var(--ink)); }
  .detail-thumbnails :global(img), .detail-thumbnails :global(canvas) { width:100%; height:100%; object-fit:cover; display:block; }
</style>
