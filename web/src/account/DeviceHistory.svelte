<script lang="ts">
  import type {DeviceHistory} from '../messaging/device-sync.ts'

  /** Asks whether this person's other devices get what came before they joined. */
  let {history, reading = false, share}: {history?: DeviceHistory; /** They are coming in from the copy online. */ reading?: boolean; share: (device: string, share: boolean) => Promise<void>} = $props()
  const count = $derived(history?.asking.length ?? 0)
  let busy = $state(false), error = $state('')

  async function answer(yes: boolean) {
    busy = true; error = ''
    try { for (const device of [...history!.asking]) await share(device, yes) }
    catch { error = 'That did not work. Try again.' }
    finally { busy = false }
  }
</script>

{#if count}
  <section class="order-next device-history" aria-label="Your other devices">
    <h3>{count === 1 ? 'You’re also signed in on another device' : `You’re also signed in on ${count} other devices`}</h3>
    <p class="small muted">Send {count === 1 ? 'it' : 'them'} your earlier orders and messages? They include addresses, so say yes only if you signed in there yourself.</p>
    <div class="order-actions">
      <button type="button" class="button primary" disabled={busy} onclick={() => answer(true)}>Send them</button>
      <button type="button" class="button secondary" disabled={busy} onclick={() => answer(false)}>Not now</button>
    </div>
    {#if error}<p class="error small" role="alert">{error}</p>{/if}
  </section>
{:else if reading || history?.receiving}
  <p class="small muted device-history" role="status">Getting your earlier orders and messages…</p>
{/if}
