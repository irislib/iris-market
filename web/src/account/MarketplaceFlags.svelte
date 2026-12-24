<script lang="ts">
  import {marketplaceToolEnabled, type MarketplaceTool} from '../marketplace-flags.ts'

  let {onchange, signedIn, onoffer}: {onchange: (id: MarketplaceTool, enabled: boolean) => string, signedIn: () => boolean, onoffer: () => void} = $props()
  const tools = [['escrow', 'Protected payments', 'Money stays locked until the buyer has the order. An escrow provider helps if something goes wrong.']] as const
  let version = $state(0)
  let error = $state<string | undefined>()
  const enabled = (id: MarketplaceTool) => { void version; return marketplaceToolEnabled(id) }

  const canOffer = () => { void version; return signedIn() && marketplaceToolEnabled('escrow') }

  /** Settings live in localStorage, outside Svelte; read them again. */
  export function refresh() { version++ }
</script>

<details class="settings-section"><summary>Payments</summary>{#each tools as [id, title, detail] (id)}<label class="checkbox-label"><input type="checkbox" checked={enabled(id)} onchange={e => { error = onchange(id, e.currentTarget.checked); e.currentTarget.checked = enabled(id) }}>{title}</label><p class="small muted">{detail}</p>{/each}{#if canOffer()}<button type="button" class="text-button" onclick={onoffer}>Offer escrow services</button>{/if}<p class="error small" role="alert">{error}</p></details>
