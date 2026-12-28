<script lang="ts">
  /** Text that changes in place. It keeps room for the other text too, so nothing around it moves. */
  let {text, other}: {text: string; other: string} = $props()
</script>

<span class="steady" data-other={other}><span>{text}</span></span>
