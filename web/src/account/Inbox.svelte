<script lang="ts">
  import {createUserRow} from '../people.ts'
  import {isInvitation, onWholePaste} from '../pasted.ts'
  import {messageTime} from '../message-time.ts'
  import {place} from '../svelte/place.ts'
  import ChatMessage from './ChatMessage.svelte'
  import DeviceHistory from './DeviceHistory.svelte'
  import PhotoView from '../photo-view/PhotoView.svelte'
  import type {AccountController, ChatRowView} from './controller.svelte.ts'

  let {c}: {c: AccountController} = $props()
  const view = $derived(c.inboxView)
  /** Search filters the conversation list without tearing down the open message thread. */
  const filteredRows = $derived.by(() => {
    const query = c.chatSearch.trim().toLowerCase()
    return query ? view.rows.filter(row => row.searchText.includes(query)) : view.rows
  })
  /** Pictures from somebody you never answered wait for a tap. */
  const known = $derived(view.messages.some(message => message.mine))
  const pressed = (value: boolean) => view.revision === 0 ? undefined : value

  function text(tag: 'span', value: string | undefined, className: string) {
    const node = document.createElement(tag); if (value !== undefined) node.textContent = value; node.className = className; return node
  }
  function chatRowAction(anchor: HTMLElement, initial: ChatRowView) {
    let current = initial
    const node = createUserRow(initial.pubkey, {size: 36, className: 'chat-row', labelled: false, onClick: () => c.chooseRow(current)})
    let timeEl: HTMLSpanElement | null = null
    let dotEl: HTMLSpanElement | null = null
    let unreadLabelEl: HTMLSpanElement | null = null
    let titleEl: HTMLSpanElement | null = null
    let previewEl: HTMLSpanElement | null = null
    function sync(row: ChatRowView) {
      current = row
      node.setAttribute('aria-pressed', String(row.pressed))
      const when = messageTime(row.at)
      if (when) {
        if (!timeEl) { timeEl = text('span', when, 'chat-row-time'); node.append(timeEl) }
        else timeEl.textContent = when
      } else if (timeEl) { timeEl.remove(); timeEl = null }
      node.classList.toggle('unread', row.unread)
      if (row.unread) {
        if (!dotEl) {
          dotEl = text('span', undefined, 'unread-dot'); dotEl.setAttribute('aria-hidden', 'true')
          unreadLabelEl = text('span', 'Unread messages', 'unread-label')
          node.append(dotEl, unreadLabelEl)
        }
      } else if (dotEl) {
        dotEl.remove(); dotEl = null; unreadLabelEl?.remove(); unreadLabelEl = null
      }
      if (row.title !== undefined) {
        if (!titleEl) { titleEl = text('span', row.title, 'chat-thread-title'); node.append(titleEl) }
        else titleEl.textContent = row.title
      } else if (titleEl) { titleEl.remove(); titleEl = null }
      if (row.preview) {
        if (!previewEl) { previewEl = text('span', row.preview, 'chat-row-preview'); node.append(previewEl) }
        else previewEl.textContent = row.preview
      } else if (previewEl) { previewEl.remove(); previewEl = null }
    }
    sync(initial)
    anchor.before(node)
    return {
      update(next: ChatRowView) { sync(next) },
      destroy() { node.remove() },
    }
  }
  /** Escrow trades render through the shared escrow helper at this position. */
  function escrow(anchor: HTMLElement, [peer, listing]: [string | undefined, string | undefined]) {
    let alive = true
    const nodes: ChildNode[] = []
    const scratch = document.createElement('div')
    const place = () => {
      if (!alive || !anchor.isConnected) return
      const added = [...scratch.childNodes]
      nodes.push(...added)
      anchor.before(...added)
      // The open chat shows its own payment, so the list leaves that one out.
      const shown = new Set([...c.inbox.querySelectorAll<HTMLElement>('#chat-person [data-trade]')].map(row => row.dataset.trade))
      for (const row of c.inbox.querySelectorAll<HTMLElement>(':scope > [data-escrow-trades] > [data-trade]')) row.hidden = shown.has(row.dataset.trade)
    }
    const pending = c.options.renderEscrowTrades(scratch, peer, listing)
    place()
    if (pending && typeof (pending as Promise<unknown>).then === 'function') {
      void (pending as Promise<unknown>).then(place, () => {})
    }
    return {destroy() { alive = false; for (const node of nodes) node.parentNode?.removeChild(node) }}
  }
  function choose(event: Event) { const input = event.currentTarget as HTMLInputElement; c.addPhotos(input.files ?? []); input.value = ''; c.textInput?.focus() }
  function paste(event: ClipboardEvent) {
    const files = [...event.clipboardData?.files ?? []].filter(file => file.type.startsWith('image/'))
    if (files.length) { event.preventDefault(); c.addPhotos(files) }
  }
  function submit(event: SubmitEvent, action: () => void) { event.preventDefault(); action() }
  /** Enter sends with a real keyboard; on a phone's own keyboard it is the only way to start a new line. */
  function sendOnEnter(event: KeyboardEvent) {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || !matchMedia('(hover: hover) and (pointer: fine)').matches) return
    event.preventDefault()
    if (!c.sendDisabled && (c.chatText.trim() || c.chatPhotos.length)) (event.currentTarget as HTMLTextAreaElement).form?.requestSubmit()
  }
</script>

<button data-close class="dialog-close icon-button" aria-label="Close messages" onclick={() => c.inbox.close()}>×</button><h2>Messages</h2><DeviceHistory history={view.history} reading={view.reading} share={c.shareHistory} />{#key view.escrowKey}{#if view.trades}<span hidden use:escrow={[undefined, view.person ? undefined : c.selectedContext?.listing]}></span>{/if}{/key}<div class="chat-grouping" role="group" aria-label="Group conversations"><button type="button" id="chat-threads" aria-pressed={pressed(view.threadMode)} onclick={() => c.setThreadMode(true)}>Threads</button><button type="button" id="chat-people" aria-pressed={pressed(!view.threadMode)} onclick={() => c.setThreadMode(false)}>People</button></div><div class="chat-shell"><aside class="chat-sidebar"><button type="button" class="button secondary chat-new-toggle" hidden={c.chatNewHidden} aria-expanded={c.newChat} onclick={() => c.showInvitePanel()}>New chat</button>{#if c.invitePanel}<div class="chat-invite"><strong>Invite someone</strong><p class="small muted">Let them scan this code, or send them the link. Your chat stays private.</p><img src={c.invitePanel.qr} alt="Invitation QR code" width="200" height="200"><div class="chat-invite-actions"><button type="button" class="button primary" onclick={() => c.shareInvite()}>Share</button><button type="button" class="button secondary" onclick={() => c.copyInvite()}>Copy link</button></div></div>{/if}<form id="chat-new" hidden={c.chatNewHidden || !c.newChat} onsubmit={e => submit(e, () => c.startChat())}><label for="chat-recipient">Have an invitation?</label><input id="chat-recipient" bind:value={c.chatRecipient} placeholder="Paste invitation link or user ID" autocomplete="off" onpaste={onWholePaste(isInvitation, link => { c.chatRecipient = link; c.startChat() })}><button class="button secondary" aria-label="Start conversation">Join</button></form><label class="sr-only" for="chat-search">Search messages</label><input id="chat-search" class="chat-search" type="search" placeholder="Search people and messages" autocomplete="off" bind:value={c.chatSearch}><div id="chat-list">{#each filteredRows as row (row.pubkey + '|' + row.key)}<span hidden use:chatRowAction={row}></span>{/each}{#if view.revision && !filteredRows.length}<p class="small muted chat-none">{c.chatSearch.trim() ? 'No conversations match your search.' : view.history?.waiting ? 'New messages will appear here. If you used Iris Market on another device, open it there to bring your earlier ones over.' : 'No conversations yet. Message a seller from a listing, or invite someone with New chat.'}</p>{/if}</div></aside><section class="chat-main"><div id="chat-person">{#if view.person}{@const person = view.person}<button type="button" class="icon-button chat-back" aria-label="Back to messages" onclick={() => c.leaveChat()}>←</button>{#key person.pubkey}<span hidden use:place={() => createUserRow(person.pubkey, {size: 36, onClick: () => c.showPerson(person.pubkey)})}></span>{/key}{#if person.order}<button type="button" class="text-button chat-context" onclick={() => c.showOrder(person.order.id)}>{person.order.label}</button>{:else if person.listingNote !== undefined}<p class="small muted">{person.listingNote}</p>{/if}{#key view.escrowKey}{#if view.escrow}<span hidden use:escrow={[person.pubkey, c.selectedContext?.listing]}></span>{/if}{/key}{#if person.noticeOnly}<p class="small muted">New chat messages use your Market profile.</p>{/if}{#if person.timer}<button type="button" class="text-button chat-timer" disabled={person.timer.disabled} onclick={() => c.editConversationTimer(person.pubkey, person.timer.seconds)}>{person.timer.label}</button>{#if person.timer.description}<p class="small muted">{person.timer.description}</p>{/if}{/if}{/if}</div><div id="chat-messages" role="log" aria-live="polite" bind:this={c.area} onscroll={c.scheduleSeen}>{#each view.messages as message, index (view.threadKey + '|' + (message.id ?? index))}<ChatMessage {c} {message} revision={view.revision} nearBottom={view.nearBottom} canSend={view.canSend} {known} />{/each}{#if view.empty}<p class="muted chat-empty">Choose a conversation.</p>{/if}</div><p id="chat-status" class="small muted" role="status">{c.chatStatus}</p><p id="chat-error" class="error" role="alert">{c.chatError}</p><form id="chat-send" hidden={c.sendHidden} onsubmit={e => submit(e, () => c.send())}>{#if c.chatPhotos.length}<ul class="chat-photo-draft" aria-label="Photos to send">{#each c.chatPhotos as photo, index (photo.url)}<li><img src={photo.url} alt={`Photo ${index + 1}`}><button type="button" aria-label={`Remove photo ${index + 1}`} disabled={c.sendingPhotos} onclick={() => c.clearPhotos([photo])}>×</button></li>{/each}</ul>{/if}<label class="button secondary chat-photo-add" title="Add photos"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M9 3 7.2 5H4a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3.2L15 3H9Zm3 5.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9Z"/></svg><span class="sr-only">Add photos</span><input class="sr-only" id="chat-photos" type="file" accept="image/jpeg,image/png,image/webp" multiple disabled={c.sendingPhotos} onchange={choose}></label><label class="sr-only" for="chat-text">Message</label><textarea id="chat-text" bind:this={c.textInput} bind:value={c.chatText} oninput={() => c.keepWords()} onkeydown={sendOnEnter} onpaste={paste} placeholder="Message" rows="2"></textarea><button id="chat-send-button" class="button primary" disabled={c.sendDisabled}>{c.sendingPhotos ? 'Sending…' : 'Send'}</button></form>{#if c.photoShown}<PhotoView sources={[c.photoShown]} onclose={() => { c.photoShown = null }} />{/if}</section></div>
