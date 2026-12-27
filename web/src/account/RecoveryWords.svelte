<script lang="ts">
  import {onMount} from 'svelte'
  import {wordsToCheck} from '../recovery-words.ts'
  import type {RecoveryWordsView} from './recovery-words-ui.ts'

  let {config, onclose}: {config: RecoveryWordsView; onclose: (saved: boolean) => void} = $props()
  // The dialog is opened for one set of words and removed when it closes.
  const initial = config
  const {saved, money, orders, words: phrase} = initial
  const words = phrase.split(' ')
  const asked = wordsToCheck(words.length)
  let checking = $state(false), copied = $state(false), error = $state(''), done = $state(false)
  let typed = $state(['', ''])
  let dialog: HTMLDialogElement
  const right = (text: string, place: number) => text.trim().toLowerCase() === words[asked[place]]

  onMount(() => dialog.showModal())

  function check() {
    typed = [...typed]
    if (right(typed[0], 0) && right(typed[1], 1)) { done = true; dialog.close(); return }
    const wrong = right(typed[0], 0) ? asked[1] : asked[0]
    error = `Word ${wrong + 1} is different on your paper. Look at the words again.`
  }
  /** The second right word finishes it. */
  function typing() { error = ''; if (right(typed[0], 0) && right(typed[1], 1)) check() }
  async function copy() { try { await navigator.clipboard.writeText(phrase); copied = true } catch { error = 'The words could not be copied. Write them down instead.' } }
</script>

<dialog bind:this={dialog} class="composer-dialog recovery-words" aria-label="Your 12 words" onclose={() => onclose(done)}>
  <button type="button" class="dialog-close icon-button" aria-label="Close" onclick={() => dialog.close()}>×</button>
  {#if !checking}
    <h2>Your {words.length} words</h2>
    <p>{money ? 'They bring your profile and your money back on any device.' : 'They bring your profile back on any device.'} {saved ? '' : 'Write them on paper, in this order. Nobody can reset them for you.'}</p>
    <ol class="word-list" translate="no">{#each words as word, index (index)}<li>{word}</li>{/each}</ol>
    <p class="small muted">Whoever has these words can use your profile{money ? ' and your money' : ''}, so never share them.{money ? '' : ' Money has its own backup, which you find in Wallet.'}{orders ? '' : ' To get your orders and messages back too, turn on their copy in your profile.'}</p>
    <div class="order-actions">
      {#if saved}<button type="button" class="button primary" onclick={() => dialog.close()}>Done</button>
      {:else}<button type="button" class="button primary" onclick={() => { checking = true; error = '' }}>I wrote them down</button>{/if}
      <button type="button" class="button secondary" onclick={copy}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  {:else}
    <h2>Check your paper</h2>
    <form onsubmit={event => { event.preventDefault(); check() }}>
      <p class="small muted">Type two of the words from what you wrote down.</p>
      {#each asked as place, index (place)}
        <label>Word {place + 1}
          <!-- svelte-ignore a11y_autofocus -->
          <input bind:value={typed[index]} oninput={typing} autofocus={index === 0} autocomplete="off" autocapitalize="off" spellcheck="false" required>
        </label>
      {/each}
      <div class="order-actions"><button class="button primary">Done</button><button type="button" class="button secondary" onclick={() => { checking = false; error = '' }}>Show the words</button></div>
    </form>
  {/if}
  {#if error}<p class="error small" role="alert">{error}</p>{/if}
</dialog>
