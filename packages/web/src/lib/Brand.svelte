<script lang="ts">
  // The logo, title and connection status shared by both pages.
  import type { Snippet } from "svelte";
  import type { ConnectionState, StopReason } from "./connection";

  let {
    title,
    kind,
    state = "connecting",
    stopped = null,
    children,
  }: {
    title: string;
    kind: "table" | "phone";
    state?: ConnectionState;
    stopped?: StopReason | null;
    children?: Snippet;
  } = $props();

  const stoppedText: Record<StopReason, string> = {
    replaced: "This page was opened somewhere else.",
    rateLimited: "Too many tries. Wait a minute and reload.",
    kicked: "The host removed you from the game.",
  };
  const statusText = $derived(
    stopped
      ? stoppedText[stopped]
      : state === "connected"
        ? "Connected"
        : state === "reconnecting"
          ? "Reconnecting…"
          : state === "closed"
            ? "Disconnected"
            : "Connecting…",
  );
</script>

<main class="brand-page brand-page--{kind}">
  <img class="brand-logo" src="/logo.png" alt="Clubhouse Poker logo" />
  <h1>{title}</h1>
  <p class="brand-tagline" data-testid="connection-status" data-state={stopped ?? state}>{statusText}</p>
  {@render children?.()}
</main>
