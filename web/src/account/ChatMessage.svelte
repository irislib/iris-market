<script lang="ts">
  import {revealChatPicker} from '../chat-picker-state.ts'
  import {translatedParagraph} from '../translation-content.ts'
  import {containsCashu, copiedPayment, parsePaymentNote, renderPaymentNote, renderCashuContent} from '../cashu-content.ts'
  import {leastRefund} from '../order-money.ts'
  import {messageMoment} from '../message-time.ts'
  import {splitFiles} from '../private-photos.ts'
  import ChatPhoto from './ChatPhoto.svelte'
  import type {AccountController} from './controller.svelte.ts'

  let {c, message, revision, nearBottom, canSend, known}: {c: AccountController; message: any; revision: number; nearBottom: boolean; canSend: boolean; known: boolean} = $props()

  const reactionChoices = [['👍', 'Thumbs up'], ['❤️', 'Heart'], ['😂', 'Laugh'], ['🎉', 'Celebrate'], ['😮', 'Surprised'], ['🙏', 'Thanks']]
  const labels = {queued: 'Queued', sent: 'Sent', delivered: 'Delivered', seen: 'Seen', failed: 'Not sent'}
  const delivery = $derived(labels[message.delivery] || 'Sent')
  const notice = $derived(message.id.startsWith('notice-'))
  const payment = $derived(parsePaymentNote(message.text))
  const cashu = $derived(!payment && containsCashu(message.text))
  const words = $derived(payment || cashu ? {text: message.text, files: []} : splitFiles(copiedPayment(message.text)))
  const translated = $derived(!!words.text && !payment && !cashu && !message.mine && !message.system && !notice)
  const rawDate = $derived(Number.isFinite(message.createdAt) ? new Date(message.createdAt * 1000) : null)
  const date = $derived(rawDate && Number.isFinite(rawDate.getTime()) ? rawDate : null)
  const orderLink = $derived(typeof message.orderId === 'string' && message.orderId.length <= 160
    // The chat's own heading already leads there.
    && message.orderId !== c.selectedContext?.order_id)
  /** The seller of a cancelled order sent this back. */
  const refund = ({amount, mint}: {amount: string; mint: string}) => {
    const order = c.state.orders?.find(order => order.id === (message.context?.order_id ?? message.orderId)), due = order?.payment
    return !message.mine && order?.status === 'cancelled' && order.buyer === c.state.ownerPubkey && !!due && mint === due.mint.replace(/\/+$/, '') && BigInt(amount) >= BigInt(leastRefund(Number(due.amount)))
  }
  let item: HTMLElement, picker: HTMLDetailsElement, options: HTMLElement
  const active = () => c.active(revision)

  /** Payment notes, tokens and translatable prose come from their existing renderers. */
  function body(node: HTMLElement, initial: {text: string; money: unknown; payment: ReturnType<typeof parsePaymentNote>; cashu: boolean; translated: boolean; wordsText: string}) {
    let lastKey = ''
    let ticket = 0
    function paint(state: typeof initial) {
      const key = `${state.text}\0${String(state.money ?? '')}\0${state.payment ? 1 : 0}\0${state.cashu ? 1 : 0}\0${state.translated ? 1 : 0}`
      if (key === lastKey) return
      lastKey = key
      const current = ++ticket
      if (state.payment) { node.replaceChildren(renderPaymentNote(state.payment)); return }
      if (state.translated) { node.replaceChildren(c.prose(message, () => translatedParagraph(state.wordsText))); return }
      if (!state.cashu) return
      const placeholder = document.createElement('p'); placeholder.className = 'muted'; placeholder.textContent = 'Payment code'; node.replaceChildren(placeholder)
      void Promise.resolve(state.money ?? c.collected(message)).then(found => { if (!found && !c.again(message)) c.lookForSent(message); return renderCashuContent(state.text, {mine: message.mine, found: found as any, arrived: !state.money, refund, again: c.again(message), isActive: () => current === ticket && active(), onToken: token => { if (current !== ticket || !active()) return; c.inbox.hide(); return c.options.onToken(token) }}) })
        .then(content => { if (current === ticket && active()) { node.replaceChildren(content); if (nearBottom) c.area.scrollTop = c.area.scrollHeight } })
        .catch(() => { if (current === ticket && active()) { const p = document.createElement('p'); p.className = 'muted'; p.textContent = 'Token unavailable. Reopen this conversation to retry.'; node.replaceChildren(p) } })
    }
    paint(initial)
    return {
      update(next: typeof initial) { paint(next) },
      destroy() { ticket++ },
    }
  }
  function react(emoji: string) { c.react(revision, item, message.id, emoji) }
  function toggled() { if (picker.open && active()) requestAnimationFrame(() => { if (picker.open && active()) revealChatPicker(c.area, options) }) }
</script>

<div class="chat-message {message.mine ? 'mine' : ''}" data-message-id={message.id} data-mine={String(message.mine)} bind:this={item}><div use:body={{text: message.text, money: message.money, payment, cashu, translated, wordsText: words.text}}>{#if words.text && !payment && !cashu && !translated}<p>{words.text}</p>{/if}</div>{#if words.files.length}<div class="chat-photos">{#each words.files as file, index (file.nhash + ':' + index)}<ChatPhoto {c} {file} open={message.mine || known} />{/each}</div>{/if}{#if orderLink}<button type="button" class="button secondary chat-order-link" onclick={() => { if (active()) c.showOrder(message.orderId) }}>View order</button>{/if}<div class="chat-message-meta">{#if notice}<span>Anonymous notice</span>{/if}{#if date}<time datetime={date.toISOString()} title={date.toLocaleString()}>{messageMoment(message.createdAt)}</time>{/if}{#if message.mine}<span class="chat-delivery" aria-label={'Message ' + delivery.toLowerCase()}>{delivery}</span>{/if}{#if !notice}<details class="chat-reaction-picker" data-message-id={message.id} open={c.pickerState.isOpen(message.id)} bind:this={picker} ontoggle={toggled}><summary aria-label="React to message">☺</summary><div class="chat-reaction-options" role="group" aria-label="Choose a reaction" bind:this={options}>{#each reactionChoices as [emoji, label]}<button type="button" aria-label={label} disabled={!canSend} onclick={() => { picker.open = false; react(emoji) }}>{emoji}</button>{/each}</div></details>{/if}</div>{#if !notice && message.reactions?.length}<div class="chat-reactions" role="group" aria-label="Message reactions">{#each message.reactions as reaction (reaction.emoji)}<button type="button" class="chat-reaction-chip" aria-pressed={!!reaction.reacted_by_me} aria-label={`${reaction.emoji}, ${reaction.count} ${reaction.count === 1 ? 'reaction' : 'reactions'}${reaction.reacted_by_me ? ', including yours' : ''}`} disabled={!canSend} onclick={() => react(reaction.emoji)}>{reaction.emoji + ' ' + reaction.count}</button>{/each}</div>{/if}</div>
