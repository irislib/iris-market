<script lang="ts">
  import {onMount} from 'svelte'
  import type {ServerCopy} from '../messaging/server-copy.ts'

  /** Lets somebody keep a locked copy of their orders and messages online, or turn that off again. */
  let {copy, set, look, remove}: {copy: ServerCopy; set: (on: boolean) => Promise<void>; look: () => Promise<void>; remove: (entry: string) => Promise<void>} = $props()
  let error = $state(''), removing = $state('')
  const day = (seconds: number) => new Date(seconds * 1000).toLocaleDateString(undefined, {day: 'numeric', month: 'long', year: 'numeric'})

  onMount(() => { void look().catch(() => { /* The list is not needed to turn the copy on or off. */ }) })
  async function change(event: Event) {
    error = ''
    try { await set((event.currentTarget as HTMLInputElement).checked) } catch { error = 'That did not work. Try again.' }
  }
  async function forget(entry: string) {
    error = ''; removing = entry
    try { await remove(entry) } catch { error = 'It could not be turned off. Check your connection and try again.' } finally { removing = '' }
  }
</script>

<div class="server-copy" id="account-server-copy">
  <label><input type="checkbox" checked={copy.on} onchange={change}> Keep a locked copy of my orders and messages online</label>
  <p class="small muted">Your 12 words then bring those back too, even if you lose this device. Only your words open it. Servers see that you keep a copy, its size and when it changes. Turning it off throws away the key: the locked files may stay online, but nobody can open them.</p>
  <p class="small" role="status">{#if copy.on && copy.failed}The copy could not be saved yet. This device tries again by itself.{:else if copy.saving}Saving the copy…{:else if copy.on && copy.savedAt}Saved. New orders and messages are added by themselves.{:else if copy.leaving}{copy.failed ? 'The copy is turned off as soon as a server answers.' : 'Turning the copy off…'}{/if}</p>
  {#each copy.others as other (other.entry)}
    <p class="small copy-other">Another device saved a copy on {day(other.at)}. <button type="button" class="text-button" disabled={!!removing} onclick={() => forget(other.entry)}>{removing === other.entry ? 'Turning it off…' : 'Turn it off'}</button></p>
  {/each}
  {#if error}<p class="error small" role="alert">{error}</p>{/if}
</div>
