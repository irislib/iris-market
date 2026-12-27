<script lang="ts">
  import type {WalletView} from './state.svelte.ts'

  /** Brings the money of a lost device here, found with nothing but the person's words. */
  let {w, disabled, asking = false}: {w: WalletView; disabled: boolean; /** The question at the top, or else the line below the wallet. */ asking?: boolean} = $props()
  const source = $derived(w.wordsHere())
  const asks = $derived(!!source && !source.madeHere && !w.moneyAnswered(source.owner))
</script>

{#snippet search()}
  <p class="small muted">Your 12 words can bring the money of a lost device here. If you still use that device, leave the money there. A payment that nobody has collected yet comes back too, so pay it again.</p>
  {#if w.useShared}<p class="small muted">The wallet itself has its own 12 words. Open wallet.iris.to to write them down too.</p>{/if}
  {#if w.searching}<p class="small" role="status">Looking for your money. This can take a minute…</p>{/if}
  <div class="wallet-actions">
    <button id="wallet-words-bring" type="button" class="button {asks ? 'primary' : 'secondary'}" disabled={disabled || w.searching} onclick={() => void w.bringMoney()}>Bring my money here</button>
    {#if asks}<button type="button" class="button secondary" disabled={w.searching} onclick={() => w.answerMoney()}>I still use it</button>{/if}
  </div>
{/snippet}

{#if asks && asking}
  <section id="wallet-lost-device" class="wallet-flow" aria-label="Money on your other device"><h3>Did you lose your other device?</h3>{@render search()}</section>
{:else if source && !asks && !asking}
  <details class="wallet-settings" id="wallet-lost-device"><summary>Lost a device?</summary>{@render search()}</details>
{/if}
