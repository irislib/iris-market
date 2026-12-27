<script lang="ts">
  /** Somebody who kept a copy on another device is asked once whether this one goes on with it. */
  let {set, decline}: {set: (on: boolean) => Promise<void>; decline: () => Promise<void>} = $props()
  let error = $state('')
  async function answer(action: () => Promise<void>) { error = ''; try { await action() } catch { error = 'That did not work. Try again.' } }
</script>

<section class="ask-card copy-offer" aria-label="Copy of your orders and messages">
  <h3>Keep your copy going?</h3>
  <p class="small muted">Your other device kept a locked copy of your orders and messages online. This device doesn’t yet.</p>
  <div class="ask-actions">
    <button type="button" class="button primary" onclick={() => answer(() => set(true))}>Keep a copy</button>
    <button type="button" class="button secondary" onclick={() => answer(decline)}>Not now</button>
  </div>
  {#if error}<p class="error small" role="alert">{error}</p>{/if}
</section>
