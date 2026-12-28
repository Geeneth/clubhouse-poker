<script lang="ts">
  // The player's two hole cards, big (CLB-100): a 2-column grid with a 14px gap, each card filling its
  // column at 5:7. When the screen is short the row gets shorter and the cards shrink with it, keeping
  // their shape and as much width as the height allows.
  import type { CardView } from "@clubhouse/server/protocol";
  import { cardIsRed, cardRank, SUIT_SYMBOLS } from "../table/gameState";

  // They flip face up when they arrive live (CLB-109): a reload just shows them.
  let {
    hole,
    handNumber = 0,
    flip = false,
    dim = false,
    small = false,
  }: {
    hole: readonly CardView[] | null;
    /** A new hand gets new cards, so the flip plays again. */
    handNumber?: number;
    /** The cards arrived live: they flip face up. */
    flip?: boolean;
    dim?: boolean;
    /** Your own turn (CLB-101): cards at most 140x196. */
    small?: boolean;
  } = $props();
</script>

<div class="cards" class:dim class:small data-testid="hole-cards" aria-label="Your cards">
  {#if hole}
    {#each hole as card, i (`${handNumber}:${i}`)}
      <span class="card fx-flip" class:fx-flip-in={flip} class:red={cardIsRed(card)} data-testid="hole-card"
        ><span class="fx-face front"><span class="rank">{cardRank(card)}</span><span class="suit" aria-label={card.suit}>{SUIT_SYMBOLS[card.suit]}</span></span
        ><span class="fx-face fx-back back" aria-hidden="true"></span></span
      >
    {/each}
  {:else}
    <p class="note" data-testid="no-cards">You're not in this hand.</p>
  {/if}
</div>

<style>
  .cards {
    /* The row is as tall as a full-width card (a column at 5:7), but may shrink when space runs out. */
    container-type: size;
    flex: 0 1 auto;
    height: calc((100cqw - 14px) / 2 * 7 / 5);
    /* Hand.svelte lowers this on your own turn so the action buttons fit on short phones. */
    min-height: var(--cards-min-height, 7rem);
    display: flex;
    justify-content: center;
    align-items: flex-start;
    gap: 14px;
  }
  .card {
    /* The card's width: its column, or less if the row has shrunk. Text sizes follow it (56px rank and 104px suit at 168px). */
    --cw: min(calc((100cqw - 14px) / 2), calc(100cqh * 5 / 7));
    position: relative;
    width: var(--cw);
    aspect-ratio: 5 / 7;
    color: #1a1026;
    border-radius: 16px;
    font-weight: 700;
    line-height: 1;
    /* Both cards flip together: one flip. */
    --fx-gap: 0s;
  }
  .front,
  .back {
    box-shadow: 0 10px 24px rgb(0 0 0 / 45%);
  }
  .front {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    padding: calc(var(--cw) * 0.08) calc(var(--cw) * 0.1);
    background: var(--cream);
  }
  .back {
    background: #2a1247;
    border: 3px solid var(--pink);
  }
  /* Your own turn (CLB-101): each card at most 140x196, rank 44px and suit 80px at full size. */
  .cards.small {
    height: 196px;
  }
  .cards.small .card {
    --cw: min(140px, calc((100cqw - 14px) / 2), calc(100cqh * 5 / 7));
  }
  .cards.small .rank {
    font-size: calc(var(--cw) * 44 / 140);
  }
  .cards.small .suit {
    font-size: calc(var(--cw) * 80 / 140);
    margin-top: calc(var(--cw) * 0.04);
  }
  .card.red {
    color: #c2185b;
  }
  .rank {
    font-size: calc(var(--cw) * 56 / 168);
  }
  .suit {
    font-size: calc(var(--cw) * 104 / 168);
    margin-top: calc(var(--cw) * 0.06);
  }
  .cards.dim {
    opacity: 0.35;
    filter: grayscale(1);
  }
  .note {
    margin: auto 0;
    color: var(--muted);
  }
</style>
