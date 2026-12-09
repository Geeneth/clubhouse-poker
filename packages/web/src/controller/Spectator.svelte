<script lang="ts">
  // A busted player's screen: "You're out", the rebuy while it's unused, and the table without anyone's
  // hole cards. It never reads `view.hole`, so no cards can show here (invariant 23).
  import { cardIsRed, cardRank, SUIT_SYMBOLS } from "../table/gameState";
  import HandResult from "./HandResult.svelte";
  import { nameOf, potSize, type HandState } from "./handState";

  let {
    hand,
    offline = false,
    onRebuy,
  }: { hand: HandState; offline?: boolean; onRebuy: () => void } = $props();

  const view = $derived(hand.view!);
  const table = $derived(view.table);
  const locked = $derived(table.paused || offline);
  const turnName = $derived(nameOf(view, table.toAct));
</script>

<section class="spectator" data-testid="spectator" data-paused={table.paused}>
  {#if hand.result}<HandResult result={hand.result} />{/if}

  <h2 class="out" data-testid="spectator-title">You're out</h2>

  {#if view.rebuyPending}
    <p class="back" data-testid="rebuy-pending" role="status">You're back in from the next hand</p>
  {:else if view.canRebuy}
    <button type="button" class="primary" data-testid="rebuy" disabled={locked} onclick={onRebuy}>Rebuy</button>
    {#if table.paused}<p class="note" data-testid="paused-label">Paused</p>{/if}
    {#if table.waitingForRebuy}<p class="note" data-testid="waiting-rebuy">The game is waiting for a rebuy.</p>{/if}
  {:else}
    <p class="note" data-testid="no-rebuy">No rebuy left. Stay and watch the table.</p>
  {/if}
  {#if hand.error}<p class="error" data-testid="hand-error" role="alert">{hand.error}</p>{/if}

  <div class="table" data-testid="spectator-table">
    <div class="board" data-testid="board" aria-label="Community cards">
      {#each table.board as card}
        <span class="card" class:red={cardIsRed(card)} data-testid="board-card"><span>{cardRank(card)}</span><span>{SUIT_SYMBOLS[card.suit]}</span></span>
      {/each}
    </div>
    <p class="pot">Pot <strong data-testid="pot">{potSize(view)}</strong></p>
    <p class="turn" data-testid="turn">{turnName ? `${turnName}'s turn` : "Waiting…"}</p>
    <ul class="players" data-testid="spectator-players">
      {#each table.players as p (p.id)}
        <li data-testid="spectator-player" data-status={p.status} class:acting={p.id === table.toAct}>
          <span class="name">{p.nickname}</span>
          <span class="chips">{p.stack}</span>
          {#if p.status === "folded" || p.status === "allIn" || p.status === "out"}
            <span class="tag">{p.status === "allIn" ? "all-in" : p.status}</span>
          {/if}
        </li>
      {/each}
    </ul>
  </div>
</section>

<style>
  .spectator {
    width: min(100%, 24rem);
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
    text-align: center;
  }
  h2.out {
    margin: 0;
    font-size: 1.8rem;
    color: var(--pink);
  }
  .back {
    margin: 0;
    padding: 0.6rem 0.8rem;
    font-weight: 700;
    background: #3a1030;
    border: 2px solid var(--pink);
    border-radius: 0.6rem;
  }
  .note,
  .pot,
  .turn {
    margin: 0;
    color: var(--muted);
  }
  .pot strong {
    color: var(--cream);
  }
  .error {
    margin: 0;
    color: #ff8f8f;
  }
  .primary {
    min-height: 3rem;
    padding: 0.5rem 1rem;
    font: inherit;
    font-weight: 700;
    font-size: 1.1rem;
    color: #1a0b2e;
    background: var(--pink);
    border: 0;
    border-radius: 0.6rem;
  }
  .primary:disabled {
    opacity: 0.45;
  }
  .board {
    display: flex;
    justify-content: center;
    gap: 0.3rem;
    min-height: 3.6rem;
  }
  .card {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    width: 2.6rem;
    height: 3.6rem;
    font-weight: 700;
    color: #1a0b2e;
    background: var(--cream);
    border-radius: 0.35rem;
  }
  .card.red {
    color: #d6246e;
  }
  .players {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    text-align: left;
  }
  .players li {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 2.5rem;
    padding: 0.3rem 0.8rem;
    background: var(--bg-raised);
    border-radius: 0.6rem;
  }
  .players li.acting {
    border: 1px solid var(--pink);
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tag {
    color: var(--muted);
    font-size: 0.85rem;
  }
</style>
