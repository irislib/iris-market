<script lang="ts">
  import {onMount} from 'svelte'
  import {SHARED_WALLET_PROTOCOL} from '@iris/wallet'
  import {formFields} from '../dom.ts'
  import HandoffCode from '../orders-view/HandoffCode.svelte'
  import LostDevice from './LostDevice.svelte'
  import BackupReminder from '../orders-view/BackupReminder.svelte'
  import {paymentCodeImage} from '../wallet/lightning-presentation.ts'
  import {mintName, type WalletView} from './state.svelte.ts'

  let {wallet: w}: {wallet: WalletView} = $props()
  const view = $derived(w.view)
  const tokenImage = $derived(paymentCodeImage(w.tokenText))
  const hasShare = !!w.options.onShareMessage
  const page = {dialog: w.dialog, render() {}}
  let embedFrame = $state<HTMLIFrameElement | null>(null)
  let told = $state<HTMLElement>(), problem = $state<HTMLElement>()
  // What came of a press stands at the top, where somebody who scrolled down to the camera doesn't see it.
  let covered = $state(false)
  $effect(() => { if (view.ready && !view.shared) void w.wordsCoverMoney().then(value => { covered = value }) })
  /** Money that the words bring back is worth writing them down for. */
  const toLose = $derived.by(() => { void view; return covered && !view.shared && Number(w.wallet.balance) > 0 ? w.options.profile?.() : undefined })
  $effect(() => { const news = w.errorText ? problem : w.statusNote ? told : undefined; news?.scrollIntoView?.({block: 'nearest'}) })

  const submit = (action: (form: HTMLFormElement) => void) => (event: SubmitEvent) => { event.preventDefault(); action(event.currentTarget as HTMLFormElement) }
  // Passwords go straight from the field to the wallet and never into component state.
  const unlock = submit(form => { const fields = formFields(form), password = fields.password.value; fields.password.value = ''; void w.unlock(password) })
  let differs = $state(false)
  const backup = submit(form => {
    const fields = formFields(form), password = fields.password.value
    differs = password !== fields.repeat.value
    if (differs) { fields.repeat.focus(); return }
    fields.password.value = fields.repeat.value = ''; void w.backup(password)
  })
  const restore = submit(form => { const fields = formFields(form), file = fields.backup.files[0], password = fields.password.value; fields.password.value = ''; void w.importBackup(file, password, () => form.reset()) })

  function pushThemeToEmbed() {
    if (!view.shared || !embedFrame?.contentWindow || !w.sharedOrigin) return
    const theme = w.syncTheme()
    embedFrame.contentWindow.postMessage(
      {protocol: SHARED_WALLET_PROTOCOL, type: 'embed-theme', theme},
      w.sharedOrigin,
    )
  }

  onMount(() => {
    if (!view.hasShared) return
    const onMessage = (event: MessageEvent) => w.handleEmbedMessage(event)
    const onTheme = () => pushThemeToEmbed()
    const media = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null
    window.addEventListener('message', onMessage)
    window.addEventListener('market-themechange', onTheme)
    media?.addEventListener('change', onTheme)
    return () => {
      window.removeEventListener('message', onMessage)
      window.removeEventListener('market-themechange', onTheme)
      media?.removeEventListener('change', onTheme)
    }
  })
</script>

{#snippet orderPayment(order: NonNullable<typeof view.order>)}
  <section id="wallet-order-payment" class="wallet-flow">
    <p id="wallet-order-title">{order.title}</p>
    <p id="wallet-order-amount">{order.amount}</p>
    {#if order.unfinished}<p id="wallet-order-unfinished" role="status">{order.unfinished}</p>{/if}
    {#if order.changed}<p id="wallet-order-changed" role="status">{order.changed}</p>{/if}
    {#if order.warning}<p id="wallet-order-warning" class="error" role="alert">{order.warning}</p>{/if}
    {#if order.less}<p id="wallet-order-less" class="small muted">{order.less}</p>{/if}
    <p id="wallet-order-mint" class="small muted">{order.mint}</p>
    {#if order.fee}<p id="wallet-order-fee" class="small muted">{order.fee}</p>{/if}
    {#if order.short}
      <p id="wallet-order-short">You need {order.missing} more to {order.returning ? 'send this back. If you collected their payment on another device, send it back from there.' : 'pay this.'}</p>
      {#if order.moved}<p id="wallet-order-moved" class="small muted">Some of this wallet’s money was used on another device.</p>{/if}
      <button id="wallet-order-add" class="button primary" disabled={view.disabled} onclick={() => void w.addMoney({sats: order.short, mint: order.mintUrl})}>Add money</button>
    {:else}
      <button id="wallet-order-pay" class="button primary" disabled={view.disabled} onclick={() => void w.payCurrentOrder()}>{order.action}</button>
    {/if}
    <button id="wallet-order-back" class="text-button" onclick={() => w.backToOrder()}>Back to order</button>
  </section>
{/snippet}

<button class="dialog-close icon-button" id="wallet-close" aria-label="Close wallet" onclick={() => w.dialog.close()}>×</button>
<div class="wallet-head">
  <h2>{w.adding ? 'Add money' : view.order ? view.order.returning ? 'Send money back' : 'Pay order' : 'Wallet'}</h2>
  {#if view.shared}
    <div class="wallet-head-actions">
      {#if w.legacyLocalExists}
        <button id="wallet-legacy-toggle" type="button" class="text-button" onclick={() => void w.switchToLegacyLocal()}>Legacy wallet</button>
      {/if}
      <a id="wallet-open-external" class="text-button" href={w.sharedManageUrl} target="_blank" rel="noopener noreferrer">Open wallet.iris.to ↗</a>
    </div>
  {:else if view.hasShared && w.showLegacyLocal}
    <div class="wallet-head-actions">
      <button id="wallet-shared-toggle" type="button" class="text-button" onclick={() => w.switchToShared()}>Back to shared wallet</button>
    </div>
  {/if}
</div>
<p id="wallet-error" class="error" role="alert" bind:this={problem}>{view.order?.short ? '' : w.errorText}</p>
<p id="wallet-status" class="small muted" role="status" bind:this={told}>{w.statusNote || view.status}</p>

{#if !w.adding && !view.order && !w.previewNotice && !view.locked}<LostDevice {w} disabled={view.disabled} asking />{/if}
{#if view.shared && !w.previewNotice}
  <div id="wallet-shared">
    {#if w.adding || w.topUpShown}
      <section id="wallet-top-up" class="wallet-flow">
        {#if w.adding}<p id="wallet-adding">You need {w.reviewedAmount(String(w.adding.sats), w.adding.mint)} more, payment fees included. Once it arrives, you go straight on with your payment.</p>{/if}
        {#if w.topUp?.expired}
          <p>This code has run out.</p>
          <button class="button primary" disabled={view.disabled} onclick={() => void w.createTopUp()}>Get a new code</button>
        {:else if w.topUp}
          {#if !w.adding}<p><strong>{w.reviewedAmount(String(w.topUp.sats), w.topUp.mint)}</strong></p>{/if}
          <p>Pay this from any bitcoin wallet that supports Lightning.</p>
          {#if w.topUp.image}<img class="wallet-invoice-qr" alt="Payment code" src={w.topUp.image}>{/if}
          <div class="wallet-actions">
            {#if w.topUp.uri}<a class="button primary" href={w.topUp.uri}>Open wallet app</a>{/if}
            <button type="button" class="button secondary" onclick={() => w.copyTopUp()}>{w.copied ? 'Copied' : 'Copy invoice'}</button>
          </div>
          <p class="small muted" role="status">Waiting for the money. You’ll see here when it arrives.</p>
          <p class="small muted">No bitcoin yet? People sell it here: search for “bitcoin” on Home.</p>
        {:else if w.adding && view.disabled}
          <p class="small muted" role="status">Getting your invoice…</p>
        {:else}
          <form id="wallet-top-up-form" onsubmit={submit(() => void w.createTopUp())}>
            {#if !w.adding}<label>Amount in sats<input name="amount" inputmode="numeric" pattern="[0-9]+" autocomplete="off" required bind:value={w.topUpAmount}></label>{/if}
            <button class="button primary" disabled={view.disabled}>Continue</button>
          </form>
          <p class="small muted">Next you get an invoice to pay from any bitcoin wallet that supports Lightning. No bitcoin yet? People sell it here: search for “bitcoin” on Home.</p>
        {/if}
        <p class="small muted">{mintName(w.topUp?.mint ?? w.topUpMint)} holds the balance until you spend it.</p>
        <button type="button" class="text-button" onclick={() => { if (w.adding) w.finishAdding(); else { w.topUp = undefined; w.topUpShown = false } }}>Back</button>
      </section>
    {:else if view.order}
      {@render orderPayment(view.order)}
    {:else if !w.receiveShown}
      <button id="wallet-add-money" type="button" class="button primary" onclick={() => w.showTopUp()}>Add money</button>
    {/if}

    {#if w.receiveShown && w.receiveToken}
      <section id="wallet-shared-receive" class="wallet-flow">
        <h3>Receive a payment code</h3>
        {#if w.receivePreviewShown}
          <p id="wallet-receive-summary">{w.receiveSummary}</p>
        {:else}
          <p class="small muted">Checking the code…</p>
        {/if}
        <div class="wallet-actions">
          <button id="wallet-receive-confirm" type="button" class="button primary" hidden={w.receiveConfirmHidden || !w.receivePreviewShown} disabled={view.disabled} onclick={() => void w.confirmReceive()}>{w.receiveConfirmLabel}</button>
          <button id="wallet-receive-cancel" type="button" class="button secondary" onclick={() => w.dismissSharedReceive()}>Cancel</button>
        </div>
      </section>
    {/if}

    {#if w.embedUrl}
      <iframe
        bind:this={embedFrame}
        src={w.embedUrl}
        title="Iris Wallet"
        allow="clipboard-write"
        class="wallet-embed-frame"
        hidden={!!w.adding || w.topUpShown}
        data-testid="wallet-embed-frame"
        onload={pushThemeToEmbed}
      ></iframe>
    {/if}
  </div>
{:else}
  <div id="wallet-disabled" hidden={w.previewNotice || view.ready || view.locked}>
    <p id="wallet-enable-intro" class="muted">{w.enableIntro}</p>
    <form id="wallet-enable" onsubmit={submit(() => void w.enable())}><label>Service that holds your balance<input name="mint" type="url" autocomplete="off" required bind:value={w.enableMint} readonly={w.enableReadOnly}></label><p class="small muted">Your wallet stays on this device.</p><button class="button primary" disabled={view.disabled}>Enable wallet</button></form>
    <details class="wallet-settings"><summary>Restore a backup</summary><form id="wallet-import" onsubmit={restore}><label>Backup file<input name="backup" type="file" accept="application/json,.json" required></label><label>Backup password<input name="password" type="password" autocomplete="off" required></label><label class="wallet-check"><input name="stopped" type="checkbox" required> I have stopped using the original wallet.</label><p class="small muted">Use your newest backup. An older copy can miss later payments.</p><button class="button secondary" disabled={view.disabled}>Restore wallet</button></form></details>
  </div>
  <form id="wallet-unlock" hidden={!view.locked} onsubmit={unlock}><label id="wallet-password-label" hidden={view.passwordHidden}>Password<input name="password" type="password" autocomplete="current-password"></label><button class="button primary" disabled={view.disabled}>Unlock wallet</button></form>
  <div id="wallet-ready" hidden={w.previewNotice || !view.ready}>
    {#if view.order && !w.adding}{@render orderPayment(view.order)}{/if}
    {#if w.adding}<p id="wallet-adding">You need {w.reviewedAmount(String(w.adding.sats), w.adding.mint)} more, payment fees included. Once it arrives, you go straight on with your payment. <button class="text-button" onclick={() => w.finishAdding()}>Back</button></p>{/if}
    <div hidden={!!view.order && !w.adding}>
    <p id="wallet-test-money" class="small muted" hidden={!view.testMoney}>Test money · no bitcoin value</p>
    <label class="sr-only" for="wallet-mint">Service that holds your balance</label><select id="wallet-mint" value={view.selectedMint} onchange={event => void w.selectMint(event.currentTarget.value)}>{#each view.mints as mint (mint.url)}<option value={mint.url}>{mint.label}</option>{/each}</select>
    <div class="wallet-balance"><strong id="wallet-balance">{view.balance}</strong><span id="wallet-estimate" class="muted">{view.estimate}</span></div>
    {#each view.notices as notice, idx (idx + ':' + notice)}<p class="wallet-notice">{notice}</p>{/each}
    <div class="wallet-actions" hidden={!!w.adding}><button id="wallet-receive-tab" class="button primary" onclick={() => w.toggleReceive()}>Add money</button><button id="wallet-send-tab" class="button secondary" onclick={() => w.toggleSend()}>Send</button></div>
    <div id="wallet-pending">{#each view.pending as row (row.item.id)}<div class="wallet-pending-row"><div><span>{row.label}</span>{#if row.item.error}<p class="small muted">{row.item.error}</p>{/if}</div><button class="text-button" onclick={() => void w.recover(row.item.id)}>Check status</button>{#if row.reclaim}<button class="text-button" onclick={() => void w.cancelPayment(row.item.id)}>Take back</button>{/if}</div>{/each}{#if view.aside}<p id="wallet-aside" class="small muted">{view.aside}</p>{/if}</div>
  <section id="wallet-receive" class="wallet-flow" hidden={!w.receiveShown}>
    <h3 hidden={!!w.adding}>Add money</h3>
    <div class="segments">{#each [['lightning', 'From a bitcoin wallet'], ['cashu', 'With a payment code']] as [mode, label] (mode)}<button data-receive={mode} class:selected={w.receiveMode === mode} aria-pressed={w.receiveMode === mode} onclick={() => w.setReceiveMode(mode)}>{label}</button>{/each}</div>
    <form id="wallet-invoice-form" hidden={w.invoiceFormHidden || view.invoiceMade} onsubmit={submit(() => void w.createInvoice())}><label>Amount in sats<input name="amount" inputmode="numeric" pattern="[0-9]+" required bind:value={w.invoiceAmount}></label><button class="button primary" disabled={view.disabled}>Continue</button><p class="small muted">Next you get an invoice to pay from any bitcoin wallet that supports Lightning. No bitcoin yet? People sell it here: search for “bitcoin” on Home.</p></form>
    <div id="wallet-invoice" hidden={!w.invoiceShown}>
      <img id="wallet-invoice-qr" class="wallet-invoice-qr" alt="Invoice" hidden={!w.invoicePresented} src={w.invoiceImage || undefined}>
      {#if w.copyByHand}<label>Invoice<textarea id="wallet-invoice-text" readonly rows="3" value={view.invoice?.request ?? ''}></textarea></label>{/if}
      <div class="wallet-actions"><a id="wallet-open-invoice" class="button primary" hidden={!w.invoicePresented} href={w.invoiceUri || undefined}>Open wallet app</a><button id="wallet-copy-invoice" class="button secondary" onclick={() => void w.copy(view.invoice?.request ?? '')}>Copy invoice</button><button id="wallet-check-invoice" class="text-button" disabled={view.disabled} onclick={() => void w.checkInvoice()}>Check payment</button></div>
      <p id="wallet-invoice-state" class="small muted" role="status">{view.invoiceLabel}</p>
      {#if !view.testMoney}<p class="small muted">No bitcoin yet? People sell it here: search for “bitcoin” on Home.</p>{/if}
    </div>
    <div id="wallet-saved-invoices">{#each view.invoices as row (row.item.id)}<button class="text-button" onclick={() => w.openSavedInvoice(row.item.id)}>{row.label}</button>{/each}</div>
    <form id="wallet-receive-form" hidden={w.receiveFormHidden} oninput={() => void w.receiveEdited()} onsubmit={submit(() => void w.receiveEdited())}>
      {#if !w.receiveToken}
        <label>Payment code<textarea name="token" rows="2" autocomplete="off" spellcheck="false" placeholder="Paste it here" bind:value={w.receiveText}></textarea></label>
        <p class="small muted" id="wallet-receive-hint" role={w.receiveProblem ? 'alert' : undefined}>{w.receiveProblem || 'The money goes straight into your wallet.'}</p>
      {:else if w.receivePreviewShown}
        <div class="wallet-actions"><button id="wallet-receive-confirm" type="button" class="button primary" disabled={view.disabled} onclick={() => void w.confirmReceive()}>Try again</button><button id="wallet-receive-other" type="button" class="text-button" disabled={view.disabled} onclick={() => w.anotherCode()}>Use another code</button></div>
      {:else}<p class="small muted">Adding the money to your wallet…</p>{/if}
    </form>
    {#if w.receiveShown && !w.receiveFormHidden && !w.receiveToken}<HandoffCode orders={page} label="Scan a payment code" readCode={code => w.scanned(code)} />{/if}
  </section>
  <section id="wallet-send" class="wallet-flow" hidden={!w.sendShown}>
    <h3>Send</h3>
    <div class="segments">{#each [['cashu', 'As a payment code'], ['lightning', 'Pay an invoice']] as [mode, label] (mode)}<button data-send={mode} class:selected={w.sendMode === mode} aria-pressed={w.sendMode === mode} onclick={() => w.setSendMode(mode)}>{label}</button>{/each}</div>
    <form id="wallet-send-form" hidden={w.sendMode !== 'cashu'} oninput={() => w.amountEdited()} onsubmit={submit(() => void w.reviewSend())}><label>Amount in sats<input name="amount" inputmode="numeric" pattern="[0-9]+" required bind:value={w.sendAmount}></label>{#if w.sendProblem}<p id="wallet-send-problem" class="small muted" role="alert">{w.sendProblem}</p>{/if}{#if !w.sendPreviewShown}<button class="button primary" disabled={view.disabled || !!w.sendProblem}>Create code</button>{/if}</form>
    <form id="wallet-pay-form" hidden={w.sendMode !== 'lightning'} oninput={() => w.invoiceEdited()} onsubmit={submit(() => w.invoiceEdited())}>
      {#if !w.payingInvoice}
        <label>Lightning invoice<textarea name="invoice" rows="2" autocomplete="off" spellcheck="false" placeholder="Paste it here" bind:value={w.payInvoice}></textarea></label>
        <p class="small muted" id="wallet-pay-hint" role={w.payProblem ? 'alert' : undefined}>{w.payProblem || 'You see the amount and the fee before you pay.'}</p>
      {:else}
        {#if !w.sendPreviewShown && !view.disabled}<button id="wallet-pay-again" type="button" class="button primary" onclick={() => void w.reviewPayment()}>Try again</button>{/if}
        <button id="wallet-pay-other" type="button" class="text-button" disabled={view.disabled} onclick={() => w.anotherInvoice()}>Use another code</button>
      {/if}
    </form>
    {#if w.sendShown && w.sendMode === 'lightning' && !w.payingInvoice}<HandoffCode orders={page} label="Scan an invoice" readCode={code => w.scannedInvoice(code)} />{/if}
    <div id="wallet-send-preview" hidden={!w.sendPreviewShown}><p id="wallet-send-summary">{w.sendSummary}</p><button id="wallet-send-confirm" class="button primary" disabled={view.disabled} onclick={() => void w.confirmSend()}>{w.sendConfirmLabel}</button></div>
    {#if w.tokenShown && w.tokenCollected}<p id="wallet-token-collected" role="status"><strong>They have the money now.</strong></p>{/if}
    <div id="wallet-token" hidden={!w.tokenShown || w.tokenCollected}>
      {#if tokenImage}<img id="wallet-token-qr" class="wallet-invoice-qr wallet-token-qr" alt="Payment code" src={tokenImage}><p class="small muted">The other person can scan this, or you can send it to them.</p>{/if}
      {#if w.copyByHand}<label>Payment code<textarea id="wallet-token-text" readonly rows="3" value={w.tokenText}></textarea></label>{/if}<p class="small muted">Anyone who has this code can take the money.</p>
      <div class="wallet-actions"><button id="wallet-copy-token" class="button primary" onclick={() => void w.copy(w.tokenText)}>Copy payment code</button><button id="wallet-share-token" class="button secondary" hidden={!hasShare} onclick={() => w.shareToken()}>Add to message</button></div>
    </div>
  </section>
  <section id="wallet-reclaim" class="wallet-flow" hidden={!w.reclaimShown}>
    <h3>Take the money back</h3><p id="wallet-reclaim-summary">{w.reclaimSummary}</p><p class="small muted">If nobody has collected it, it returns to your wallet and the code you shared stops working.</p>
    <div class="wallet-actions"><button id="wallet-reclaim-confirm" class="button primary" disabled={view.disabled} onclick={() => void w.confirmReclaim()}>Take it back</button><button id="wallet-reclaim-cancel" class="button secondary" onclick={() => w.cancelReclaim()}>Cancel</button></div>
  </section>
  <div class="wallet-history" hidden={!!w.adding}>
    {#if toLose && !w.adding}<BackupReminder owner={toLose.owner} backup={toLose.backup} copied={toLose.copied} covers={async () => covered} />{/if}
    <div class="wallet-history-head"><h3>Activity</h3><button id="wallet-refresh" class="text-button" disabled={view.disabled} onclick={() => void w.refresh()}>Refresh</button></div>
    <div id="wallet-history">{#each view.history as row (row.item.id)}<div class="wallet-history-row"><div><strong>{row.label}</strong><span class="small muted">{[row.detail, row.fee].filter(Boolean).join(' · ')}</span></div><div class="wallet-history-amount">{row.amount}{#if row.showToken}<button class="text-button" onclick={() => void w.showSavedToken(row.item.id)}>Show code</button>{/if}{#if row.reclaim}<button class="text-button" onclick={() => void w.reviewReclaim(row.item.id)}>Take back</button>{/if}{#if row.share}<button class="text-button" type="button" aria-label="Share payment note" onclick={() => w.sharePayment(row.item)}>Share</button>{/if}</div></div>{:else}{#if view.rendered}<p class="muted small">No payments yet.</p>{/if}{/each}</div>
  </div>
  <details class="wallet-settings" hidden={!!w.adding}>
    <summary>Wallet settings</summary><p class="small muted">{covered ? 'Your 12 words bring this money back. A backup file is one more way, and also keeps the list of payments.' : 'Save a backup after you add or receive money. Your profile key doesn’t bring this money back. The backup opens in a browser and in the apps.'}</p>
    <form id="wallet-backup" onsubmit={backup} oninput={() => { differs = false }}><label>Backup password<input name="password" type="password" minlength="12" autocomplete="new-password" required></label><label>Repeat password<input name="repeat" type="password" minlength="12" autocomplete="new-password" required></label>{#if differs}<p class="error" role="alert">The two passwords are not the same.</p>{/if}<button class="button secondary" disabled={view.disabled}>Save backup</button>{#if w.backedUp}<p id="wallet-backed-up" class="small" role="status">Your backup is in your downloads. Keep it and its password in different safe places.</p>{/if}</form>
    <form id="wallet-add-mint" hidden={w.addMintHidden} onsubmit={submit(() => void w.addMint())}><label>Another service to hold your balance<input name="mint" type="url" placeholder="https://…" autocomplete="off" required bind:value={w.addMintUrl}></label><button class="button secondary" disabled={view.disabled}>Add service</button></form>
    <button id="wallet-lock" class="text-button" onclick={() => void w.lock()}>Lock wallet</button>
  </details>
  </div>
  </div>
{/if}
{#if !w.adding && !view.order && !w.previewNotice && !view.locked}<LostDevice {w} disabled={view.disabled} />{/if}
