<script lang="ts">
  import {onMount} from 'svelte'
  import {imageUrl} from '../media.ts'
  import type {PhotoViewOptions} from '../photo-view.ts'
  import {fitted, kept, WHOLE, zoomed, type Place} from './zoom.ts'

  let {sources, title = '', index = 0, fallback = '', onclose}: PhotoViewOptions & {onclose: (index: number) => void} = $props()
  // Opened for one set of photos and removed when it closes.
  const first = index
  let current = $state(first), place = $state<Place>(WHOLE), moving = $state(false), ready = $state(false), broken = $state(false)
  let dialog: HTMLDialogElement, stage: HTMLDivElement
  let natural = {width: 0, height: 0}
  const several = $derived(sources.length > 1)
  /** The page already has this one, so it shows at once while the large photo loads. */
  const preview = $derived(imageUrl(sources[current], {width: 1200, static: true}))
  const large = $derived(imageUrl(sources[current], {width: 1600}))

  onMount(() => {
    dialog.showModal()
    const close = () => dialog.close()
    window.addEventListener('popstate', close)
    // Svelte adds wheel listeners that can't stop the page or its zoom.
    stage.addEventListener('wheel', wheel, {passive: false})
    return () => window.removeEventListener('popstate', close)
  })

  const size = () => { const {width, height} = stage.getBoundingClientRect(); return {width, height} }
  const fromMiddle = (point: {clientX: number; clientY: number}) => { const box = stage.getBoundingClientRect(); return {x: point.clientX - box.left - box.width / 2, y: point.clientY - box.top - box.height / 2} }
  function zoom(scale: number, at = {x: 0, y: 0}) { place = zoomed(place, scale, at, natural, size()) }
  const toggle = (at?: {x: number; y: number}) => zoom(place.scale > 1 ? 1 : 2.5, at)
  function show(next: number) {
    if (next < 0 || next >= sources.length || next === current) return
    current = next; place = WHOLE; ready = broken = false; natural = {width: 0, height: 0}
  }
  function loaded(event: Event) { const image = event.currentTarget as HTMLImageElement; natural = {width: image.naturalWidth, height: image.naturalHeight} }

  function keydown(event: KeyboardEvent) {
    const step = 80, by: Record<string, [number, number]> = {ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step]}
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === '+' || event.key === '=') zoom(place.scale * 1.5)
    else if (event.key === '-') zoom(place.scale / 1.5)
    else if (event.key === '0') place = WHOLE
    else if (by[event.key] && place.scale > 1) place = kept({...place, x: place.x + by[event.key][0], y: place.y + by[event.key][1]}, natural, size())
    else if (event.key === 'ArrowLeft') show(current - 1)
    else if (event.key === 'ArrowRight') show(current + 1)
    else return
    event.preventDefault()
  }
  function wheel(event: WheelEvent) {
    event.preventDefault()
    moving = true
    zoom(place.scale * Math.exp(-event.deltaY * (event.deltaMode ? 16 : 1) * (event.ctrlKey ? .01 : .002)), fromMiddle(event))
    moving = false
  }

  // One finger moves a zoomed photo or swipes to the next, two fingers zoom.
  const fingers = new Map<number, {x: number; y: number}>()
  let start = WHOLE, from = {x: 0, y: 0}, moved = false, pinched = false, apart = 0, lastTap = {at: -1000, x: 0, y: 0}
  const middle = () => { const all = [...fingers.values()]; return {x: all.reduce((sum, p) => sum + p.x, 0) / all.length, y: all.reduce((sum, p) => sum + p.y, 0) / all.length} }
  const distance = () => { const [a, b] = [...fingers.values()]; return Math.hypot(a.x - b.x, a.y - b.y) }
  function grip() { start = place; from = middle(); apart = fingers.size > 1 ? distance() : 0 }
  function down(event: PointerEvent) {
    if (event.button || (event.target as HTMLElement).closest('button')) return
    if (!fingers.size) moved = pinched = false
    if (fingers.size > 1) return
    fingers.set(event.pointerId, fromMiddle(event)); try { stage.setPointerCapture(event.pointerId) } catch { /* The pointer is already gone. */ }
    pinched ||= fingers.size > 1; grip()
  }
  function move(event: PointerEvent) {
    if (!fingers.has(event.pointerId)) return
    fingers.set(event.pointerId, fromMiddle(event))
    const now = middle(), dx = now.x - from.x, dy = now.y - from.y
    if (!moved && !pinched && Math.hypot(dx, dy) < 8) return
    moved = moving = true
    if (fingers.size > 1) {
      const wide = zoomed(start, start.scale * distance() / Math.max(1, apart), from, natural, size())
      place = kept({...wide, x: wide.x + dx, y: wide.y + dy}, natural, size())
    } else if (start.scale > 1) place = kept({...start, x: start.x + dx, y: start.y + dy}, natural, size())
    else if (!pinched) place = {scale: 1, x: Math.abs(dx) > Math.abs(dy) ? dx : 0, y: Math.abs(dy) > Math.abs(dx) ? dy : 0}
  }
  function up(event: PointerEvent) {
    if (!fingers.delete(event.pointerId)) return
    if (fingers.size) { grip(); return }
    moving = false
    const at = fromMiddle(event)
    if (moved) {
      const {x, y, scale} = place
      if (scale > 1 || pinched) return
      place = WHOLE
      if (event.type === 'pointercancel') return
      if (Math.abs(x) > 60) show(current + (x < 0 ? 1 : -1))
      else if (Math.abs(y) > 110) dialog.close()
      return
    }
    if (event.type === 'pointercancel' || pinched) return
    const shown = fitted(natural, size())
    if (place.scale === 1 && (Math.abs(at.x) > shown.width / 2 || Math.abs(at.y) > shown.height / 2)) { dialog.close(); return }
    if (event.pointerType === 'mouse') { toggle(at); return }
    const twice = event.timeStamp - lastTap.at < 320 && Math.hypot(at.x - lastTap.x, at.y - lastTap.y) < 40
    lastTap = twice ? {at: -1000, x: 0, y: 0} : {at: event.timeStamp, ...at}
    if (twice) toggle(at)
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<dialog bind:this={dialog} class="photo-view" aria-label={title ? `Photos of ${title}` : 'Photo'} onclose={() => onclose(current)} onkeydown={keydown}>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class={['photo-stage', place.scale > 1 && 'zoomed']} bind:this={stage} onpointerdown={down} onpointermove={move} onpointerup={up} onpointercancel={up}>
    {#key current}
      <div class={['photo-place', moving && 'moving']} style:transform={`translate(${place.x}px,${place.y}px) scale(${place.scale})`}>
        {#if !ready && (broken ? fallback : preview)}<img src={broken ? fallback : preview} alt={broken ? `${title} (photo could not be loaded)` : ''} draggable="false" onload={loaded}>{/if}
        {#if large && !broken}<img class:waiting={!ready} src={large} alt={several ? `${title || 'Photo'}, photo ${current + 1} of ${sources.length}` : title || 'Photo'} draggable="false" referrerpolicy="no-referrer" decoding="async" onload={event => { loaded(event); ready = true }} onerror={() => { broken = !preview }}>{/if}
      </div>
    {/key}
  </div>
  <button type="button" class="photo-button photo-close" aria-label="Close" onclick={() => dialog.close()}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6.4 5 5.6 5.6L17.6 5 19 6.4 13.4 12l5.6 5.6-1.4 1.4-5.6-5.6L6.4 19 5 17.6l5.6-5.6L5 6.4 6.4 5Z"/></svg></button>
  <button type="button" class="photo-button photo-zoom" aria-label={place.scale > 1 ? 'Show whole photo' : 'Zoom in'} onclick={() => toggle()}><svg viewBox="0 0 24 24" aria-hidden="true"><path d={place.scale > 1 ? 'M10.5 3a7.5 7.5 0 0 1 5.9 12.1l4.9 4.8-1.4 1.4-4.8-4.9A7.5 7.5 0 1 1 10.5 3ZM7 9.5v2h7v-2H7Z' : 'M10.5 3a7.5 7.5 0 0 1 5.9 12.1l4.9 4.8-1.4 1.4-4.8-4.9A7.5 7.5 0 1 1 10.5 3Zm-1 4v2.5H7v2h2.5V14h2v-2.5H14v-2h-2.5V7h-2Z'}/></svg></button>
  {#if several}
    <button type="button" class="photo-button photo-back" aria-label="Previous photo" disabled={current === 0} onclick={() => show(current - 1)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.4 5 17 6.6 11.6 12l5.4 5.4-1.6 1.6L8.4 12l7-7Z"/></svg></button>
    <button type="button" class="photo-button photo-next" aria-label="Next photo" disabled={current === sources.length - 1} onclick={() => show(current + 1)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.6 5 7 6.6 12.4 12 7 17.4 8.6 19l7-7-7-7Z"/></svg></button>
    <p class="photo-count" role="status"><span class="sr-only">Photo </span>{current + 1} / {sources.length}</p>
  {/if}
</dialog>

<style>
  .photo-view { position:fixed; inset:0; width:100vw; height:100dvh; max-width:none; max-height:none; margin:0; padding:0; border:0; border-radius:0; overflow:hidden; background:#0b0b0b; color:#fff; box-shadow:none; }
  .photo-stage { position:absolute; inset:0; overflow:hidden; touch-action:none; user-select:none; cursor:zoom-in; }
  .photo-stage.zoomed { cursor:zoom-out; }
  .photo-stage:has(.moving) { cursor:grabbing; }
  .photo-place { position:absolute; inset:0; will-change:transform; }
  .photo-place:not(.moving) { transition:transform .18s ease-out; }
  .photo-place img { position:absolute; inset:0; width:100%; height:100%; object-fit:contain; pointer-events:none; }
  .photo-place .waiting { opacity:0; }
  .photo-button { position:absolute; display:grid; place-items:center; width:44px; height:44px; padding:0; border:0; border-radius:50%; background:#000a; color:#fff; cursor:pointer; }
  .photo-button svg { width:22px; height:22px; fill:currentColor; }
  .photo-button:hover { background:#333c; }
  .photo-button:disabled { opacity:.3; cursor:default; }
  .photo-close { top:max(14px, env(safe-area-inset-top)); right:14px; }
  .photo-zoom { top:max(14px, env(safe-area-inset-top)); right:68px; }
  .photo-back { left:14px; top:calc(50% - 22px); }
  .photo-next { right:14px; top:calc(50% - 22px); }
  .photo-count { position:absolute; bottom:max(16px, env(safe-area-inset-bottom)); left:50%; transform:translateX(-50%); margin:0; padding:5px 13px; border-radius:16px; background:#000a; font-size:13px; pointer-events:none; }
  @media (pointer:coarse) { .photo-back, .photo-next { top:auto; bottom:max(10px, env(safe-area-inset-bottom)); } }
  @media (prefers-reduced-motion:reduce) { .photo-place:not(.moving) { transition:none; } }
</style>
