<script lang="ts">
  // The end of the night: who won (or that the host ended it) and the final standings. Plain on purpose;
  // the celebration comes later with effects.
  import type { Snippet } from "svelte";
  import type { GameOverMessage } from "@clubhouse/server/protocol";
  import type { ConnectionState } from "../lib/connection";
  import Brand from "../lib/Brand.svelte";
  import FitText from "../lib/FitText.svelte";
  import { gameOverDisplay, placeLabel } from "./gameOverState";

  let { over, state, children }: { over: GameOverMessage | null; state: ConnectionState; children?: Snippet } = $props();
  const display = $derived(gameOverDisplay(over));
</script>

<Brand title="The night is over" kind="table" {state}>
  <section class="game-over" data-testid="game-over" data-reason={over?.reason ?? "unknown"}>
    <h2 class="over-headline" data-testid="over-headline">{display.headline}</h2>
    {#if display.winnerName !== null}
      <p class="over-winner"><FitText text={display.winnerName} min={24} testid="over-winner" /></p>
    {/if}
    <ol class="standings" data-testid="standings">
      {#each display.standings as standing (standing.playerId)}
        <li class="standing" class:kicked={standing.kicked} data-testid="standing" data-player={standing.playerId}>
          <span class="standing-place" data-testid="standing-place">{placeLabel(standing)}</span>
          <FitText class="standing-name" text={standing.nickname} min={14} testid="standing-name" />
          {#if standing.kicked}<span class="standing-kicked" data-testid="standing-kicked">Kicked</span>{/if}
          <span class="standing-chips" data-testid="standing-chips">{standing.chips}</span>
        </li>
      {/each}
    </ol>
  </section>
  {@render children?.()}
</Brand>

<style>
  /* Eight standings, the headline and the button have to fit a 1440x900 screen: shrink the logo. */
  :global(.brand-page--table:has(.game-over) .brand-logo) {
    height: 12vh;
    width: auto;
  }
  .game-over {
    width: min(48rem, 92vw);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
  }
  .over-headline {
    margin: 0;
    font-size: clamp(1.5rem, 4vh, 2.25rem);
    color: var(--cream);
  }
  .over-winner {
    margin: 0;
    width: 100%;
    font-size: clamp(1.75rem, 5vh, 3rem);
    font-weight: 800;
    text-align: center;
    color: var(--pink, #ff66c4);
  }
  .standings {
    list-style: none;
    margin: 0;
    padding: 0;
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }
  .standing {
    display: grid;
    grid-template-columns: 3rem minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 0.75rem;
    padding: 0.2rem 1rem;
    border-radius: 0.75rem;
    background: rgba(255, 255, 255, 0.06);
    font-size: clamp(1rem, 2.6vh, 1.5rem);
  }
  .standing.kicked {
    opacity: 0.7;
  }
  .standing-place {
    font-weight: 800;
    color: var(--muted);
  }
  .standing-kicked {
    font-size: 1rem;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    padding: 0.1rem 0.5rem;
    border-radius: 0.5rem;
    border: 1px solid var(--muted);
    color: var(--muted);
  }
  .standing-chips {
    min-width: 4rem;
    text-align: right;
    font-weight: 800;
    color: var(--cream);
  }
</style>
