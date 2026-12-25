<script lang="ts">
  import {onMount} from 'svelte'
  import type {PrivateFile} from '../private-photos.ts'
  import type {AccountController} from './controller.svelte.ts'

  /** `open` is false for pictures from somebody you never answered: they wait for a tap. */
  let {c, file, open}: {c: AccountController; file: PrivateFile; open: boolean} = $props()
  let url = $state(c.photoUrls.get(file.nhash)), status = $state<'waiting' | 'opening' | 'failed'>('waiting')
  let alive = true

  async function show() {
    status = 'opening'
    try { const found = await c.openPhoto(file.nhash); if (alive) url = found } catch { if (alive) status = 'failed' }
  }
  onMount(() => { if (!url && open && file.image) void show(); return () => { alive = false } })
</script>

{#if !file.image}<button type="button" class="button secondary chat-file" onclick={() => c.saveFile(file.nhash, file.name)}>Save {file.name}</button>
{:else if url}<button type="button" class="chat-photo" aria-label="Open photo" onclick={() => { c.photoShown = url! }}><img src={url} alt="" decoding="async" onerror={() => { url = undefined; status = 'failed' }}></button>
{:else if status === 'opening'}<div class="chat-photo" role="status">Opening photo…</div>
{:else}<button type="button" class="chat-photo" onclick={show}>{status === 'failed' ? 'Photo not available. Try again' : 'Show photo'}</button>{/if}
