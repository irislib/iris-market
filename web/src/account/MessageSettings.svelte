<script lang="ts">
  import type {AccountController} from './controller.svelte.ts'
  let {c}: {c: AccountController} = $props()
  const view = $derived(c.accountView)
  const declined = $derived(view.history?.declined ?? [])
  let error = $state('')
  async function send() {
    error = ''
    try { for (const device of [...declined]) await c.shareHistory(device, true) } catch { error = 'That did not work. Try again.' }
  }
  const receipts = [['delivered', 'Send delivery receipts'], ['seen', 'Send read receipts']] as const
</script>

<details class="settings-section"><summary>Messages</summary>{#each receipts as [key, title] (key)}<label class="checkbox-label">{title}<input type="checkbox" checked={view.receipts[key]} disabled={view.receiptsDisabled} onchange={e => c.setReceipt(key, e.currentTarget)}></label>{/each}<button class="button secondary" type="button" disabled={view.retentionDisabled} onclick={() => c.editRetention()}>{view.retentionText}</button><p class="error small" role="alert">{c.receiptError}</p><p class="small muted">Let people know when their messages reach you or are visible on your screen. Saved per profile on this device.</p>{#if declined.length}<button class="button secondary" type="button" onclick={send}>Send earlier orders and messages to your other {declined.length === 1 ? 'device' : 'devices'}</button>{#if error}<p class="error small" role="alert">{error}</p>{/if}{/if}</details>
