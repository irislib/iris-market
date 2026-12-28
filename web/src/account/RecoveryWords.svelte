<script lang="ts">
  import {onDestroy, onMount} from 'svelte'
  import {wordsToCheck} from '../recovery-words.ts'
  import Steady from '../svelte/Steady.svelte'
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
  let timer: ReturnType<typeof setTimeout> | undefined
  onDestroy(() => clearTimeout(timer))
  async function copy() { try { await navigator.clipboard.writeText(phrase); copied = true; clearTimeout(timer); timer = setTimeout(() => { copied = false }, 2000) } catch { error = 'The words could not be copied. Write them down instead.' } }
</script>

<dialog bind:this={dialog} class="composer-dialog recovery-words" aria-label="Your 12 words" onclose={() => onclose(done)}>
  <button type="button" class="dialog-close icon-button" aria-label="Close" onclick={() => dialog.close()}>×</button>
  <h2>Your {words.length} words</h2>
  <form onsubmit={event => { event.preventDefault(); check() }}>
    <!-- Checking happens in the same list, so nothing moves and the places are clear. -->
    <div class="word-steps">
      <p class:away={checking} aria-hidden={checking}>{money ? 'They bring your profile and your money back on any device.' : 'They bring your profile back on any device.'} {saved ? '' : 'Write them on paper, in this order. Nobody can reset them for you.'}</p>
      {#if checking}<p>Type the two missing words from your paper.</p>{/if}
    </div>
    <ol class="word-list" translate="no">
      {#each words as word, index (index)}
        {@const place = asked.indexOf(index)}
        {#if !checking}<li>{word}</li>
        {:else if place < 0}<li class="word-hidden" aria-label="hidden">••••••</li>
        {:else}<li class="word-asked">
          <!-- svelte-ignore a11y_autofocus -->
          <input bind:value={typed[place]} oninput={typing} autofocus={place === 0} aria-label={`Word ${index + 1}`} autocomplete="off" autocapitalize="off" spellcheck="false" required>
        </li>{/if}
      {/each}
    </ol>
    <p class="small muted">Whoever has these words can use your profile{money ? ' and your money' : ''}, so never share them.{money ? '' : ' Money has its own backup, which you find in Wallet.'}{orders ? '' : ' To get your orders and messages back too, turn on their copy in your profile.'}</p>
    <div class="order-actions">
      {#if saved}<button type="button" class="button primary" onclick={() => dialog.close()}>Done</button>
        <button type="button" class="button secondary" onclick={copy}><Steady text={copied ? 'Copied' : 'Copy'} other={copied ? 'Copy' : 'Copied'} /></button>
      {:else}
        <button type={checking ? 'submit' : 'button'} class="button primary" onclick={event => { if (!checking) { event.preventDefault(); checking = true; error = '' } }}><Steady text={checking ? 'Done' : 'I wrote them down'} other={checking ? 'I wrote them down' : 'Done'} /></button>
        <button type="button" class="button secondary" onclick={() => { if (checking) { checking = false; error = '' } else void copy() }}><Steady text={checking ? 'Show the words' : copied ? 'Copied' : 'Copy'} other={checking ? 'Copy' : 'Show the words'} /></button>
      {/if}
    </div>
  </form>
  {#if error}<p class="error small" role="alert">{error}</p>{/if}
</dialog>
