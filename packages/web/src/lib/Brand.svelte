<script lang="ts">
  // The logo, title and connection status shared by both pages. A page can pass its own compact `header`
  // instead (the phone during a hand), which replaces the big logo, title and status line.
  import type { Snippet } from "svelte";
  import type { ConnectionState, StopReason } from "./connection";
  import { connectionStatusText } from "./status";

  let {
    title,
    kind,
    state = "connecting",
    stopped = null,
    statusOverride,
    header,
    children,
  }: {
    title: string;
    kind: "table" | "phone";
    state?: ConnectionState;
    stopped?: StopReason | null;
    /** Shown instead of the standard status line (a page that explains the stop in its own words). */
    statusOverride?: string;
    /** A compact header shown instead of the logo, title and status line. */
    header?: Snippet;
    children?: Snippet;
  } = $props();

  const statusText = $derived(connectionStatusText(state, stopped, statusOverride));
</script>

{#if header}
  <main class="brand-page brand-page--{kind} brand-page--compact">
    <h1 class="visually-hidden">{title}</h1>
    {@render header()}
    {@render children?.()}
  </main>
{:else}
  <main class="brand-page brand-page--{kind}">
    <img class="brand-logo" src="/logo.png" alt="Clubhouse Poker logo" />
    <h1>{title}</h1>
    <p class="brand-tagline" data-testid="connection-status" data-state={stopped ?? state}>{statusText}</p>
    {@render children?.()}
  </main>
{/if}
