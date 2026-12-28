<script lang="ts">
  import {backupReminder} from '../backup-reminder.ts'
  import Steady from '../svelte/Steady.svelte'
  import type {ProfileBackup} from '../account/controller.svelte.ts'

  /** Shown to somebody who has something to lose and has not saved their profile's key yet. */
  let {owner, backup, alone = false, copied = false, covers}: {
    owner: string; backup: ProfileBackup | null
    /** No other device of theirs has the orders. */
    alone?: boolean
    /** A copy of the orders is online. */
    copied?: boolean
    /** Whether the words also bring back the money that is here. */
    covers?: () => Promise<boolean>
  } = $props()
  /** The key was copied, or its page was opened. The card itself stays as it was. */
  let answered = $state(''), saving = $state(false), justCopied = $state(false), timer: ReturnType<typeof setTimeout> | undefined
  let error = $state(''), money = $state(false)
  const shown = $derived(!!backup && !!owner && answered !== owner && backupReminder.due(owner))
  const brings = $derived.by(() => {
    const things = ['name', 'listings', 'reviews', ...copied ? ['orders'] : [], ...money ? ['money'] : []]
    return things.slice(0, -1).join(', ') + ' and ' + things.at(-1)
  })
  $effect(() => { if (shown && backup && 'words' in backup) void covers?.().then(value => { money = value }, () => {}) })

  $effect(() => () => clearTimeout(timer))

  function answer(saved: boolean) { backupReminder[saved ? 'saved' : 'later'](owner); answered = owner; saving = false }
  async function copy() {
    error = ''
    try { if (backup && 'words' in backup) { if (await backup.words()) answer(true); return } if (backup && 'copy' in backup) await backup.copy(); saving = justCopied = true; clearTimeout(timer); timer = setTimeout(() => { justCopied = false }, 2000) } catch { error = 'That did not work. Try again.' }
  }
</script>

{#if shown && backup}
  <section class="ask-card backup-reminder" aria-label="Back up your profile">
    <h3>{money ? 'Don’t lose your profile and money' : 'Don’t lose your profile'}</h3>
    <p class="small muted">{'words' in backup ? `Nobody can reset it for you. Your 12 words bring back your ${brings}.${copied ? '' : ' You can keep a locked copy of your orders online too: turn it on in your profile.'}` : `Nobody can reset it for you. ${'url' in backup ? 'A backup' : 'Your backup key'} brings back your name, listings and reviews, but not your orders. ${alone ? 'Sign in on a second device to keep a copy of those. ' : ''}Money has its own backup in Wallet.${'url' in backup ? '' : ' Paste the key somewhere private, such as a password manager. Anyone who has it can act as you.'}`}</p>
    <div class="ask-actions">
      {#if 'url' in backup}<a class="button primary" href={backup.url} target="_blank" rel="noopener noreferrer" onclick={() => { saving = true }}>Back up on {new URL(backup.url).host}</a>
      {:else if 'words' in backup}<button type="button" class="button primary" onclick={copy}>Save my 12 words</button>
      {:else}<button type="button" class="button primary" onclick={copy}><Steady text={justCopied ? 'Copied' : 'Copy backup key'} other={justCopied ? 'Copy backup key' : 'Copied'} /></button>{/if}
      <button type="button" class="button secondary" onclick={() => answer(saving)}><Steady text={saving ? 'I saved it' : 'Later'} other={saving ? 'Later' : 'I saved it'} /></button>
    </div>
    {#if error}<p class="error small" role="alert">{error}</p>{/if}
  </section>
{/if}
