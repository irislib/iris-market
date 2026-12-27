<script lang="ts">
  import {backupReminder} from '../backup-reminder.ts'
  import type {OrdersState} from './state.svelte.ts'

  /** Shown with the orders of someone who has not saved their profile's key yet. */
  let {orders: s}: {orders: OrdersState} = $props()
  const owner = $derived.by(() => { void s.renders; return s.owner() })
  const backup = $derived.by(() => { void s.renders; return s.data.orders?.length ? s.account.backup?.() ?? null : null })
  const alone = $derived.by(() => { void s.renders; return !s.data.deviceHistory })
  const copied = $derived.by(() => { void s.renders; return !!s.data.serverCopy?.on })
  let answered = $state(''), saving = $state(false), error = $state('')

  function answer(saved: boolean) { backupReminder[saved ? 'saved' : 'later'](owner); answered = owner; saving = false }
  async function copy() {
    error = ''
    try { if (backup && 'words' in backup) { if (await backup.words()) answer(true); return } if (backup && 'copy' in backup) await backup.copy(); saving = true } catch { error = 'That did not work. Try again.' }
  }
</script>

{#if backup && answered !== owner && backupReminder.due(owner)}
  <section class="order-next backup-reminder" aria-label="Back up your profile">
    <h3>Don’t lose your profile</h3>
    <p class="small muted">{'words' in backup ? copied ? 'Nobody can reset it for you. Your 12 words bring back your name, listings, reviews and orders.' : 'Nobody can reset it for you. Your 12 words bring back your name, listings and reviews. You can keep a locked copy of your orders online too: turn it on in your profile.' : !saving ? `Nobody can reset it for you. A backup brings back your name, listings and reviews, but not your orders. ${alone ? 'Sign in on a second device to keep a copy of those. ' : ''}Money has its own backup in Wallet.` : 'url' in backup ? 'Finish the backup on the page that opened, then come back.' : 'Paste the key somewhere private now, such as a password manager. Anyone who has it can act as you.'}</p>
    <div class="order-actions">
      {#if saving}
        <button type="button" class="button primary" onclick={() => answer(true)}>I saved it</button>
        {#if 'copy' in backup}<button type="button" class="button secondary" onclick={copy}>Copy again</button>
        {:else}<button type="button" class="button secondary" onclick={() => answer(false)}>Later</button>{/if}
      {:else}
        {#if 'url' in backup}<a class="button primary" href={backup.url} target="_blank" rel="noopener noreferrer" onclick={() => { saving = true }}>Back up</a>
        {:else}<button type="button" class="button primary" onclick={copy}>{'words' in backup ? 'Save my 12 words' : 'Copy backup key'}</button>{/if}
        <button type="button" class="button secondary" onclick={() => answer(false)}>Later</button>
      {/if}
    </div>
    {#if error}<p class="error small" role="alert">{error}</p>{/if}
  </section>
{/if}
