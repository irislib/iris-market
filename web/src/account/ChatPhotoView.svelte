<script lang="ts">
  import {onMount} from 'svelte'

  let {url, onclose}: {url: string; onclose: () => void} = $props()
  let dialog: HTMLDialogElement
  onMount(() => dialog.showModal())
</script>

<dialog bind:this={dialog} class="chat-photo-view" aria-label="Photo" {onclose} onclick={() => dialog.close()}><button type="button" class="dialog-close icon-button" aria-label="Close photo">×</button><img src={url} alt=""></dialog>
