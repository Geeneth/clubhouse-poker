<script lang="ts">
  // The live game on the shared screen. It shows what the server's table view says and decides nothing.
  // Hole cards are never in a table view, so none can be drawn here (they appear only at showdown).
  import { onMount } from "svelte";
  import FitText from "../lib/FitText.svelte";
  import type { HandResultView, TableView } from "@clubhouse/server/protocol";
  import type { ServerClock } from "../lib/clock";
  import { CONFIRM_MS, END_NIGHT, pauseLabel, sameTarget, stillValid, tap, type Armed } from "./hostControls";
  import {
    blindClock,
    cardIsRed,
    cardRank,
    cardText,
    formatClock,
    potLabels,
    resultDisplay,
    seatDisplay,
    SUIT_SYMBOLS,
    seatBadges,
    seatPosition,
    statusText,
    totalPot,
    turnMsLeft,
  } from "./gameState";

  let {
    view,
    result = null,
    roomCode,
    clock,
    connected,
    hostError = null,
    onPause = () => {},
    onResume = () => {},
    onKick = () => {},
    onEndNight = () => {},
  }: {
    view: TableView;
    result?: HandResultView | null;
    roomCode: string;
    clock: ServerClock;
    connected: boolean;
    hostError?: string | null;
    onPause?: () => void;
    onResume?: () => void;
    onKick?: (playerId: string) => void;
    onEndNight?: () => void;
  } = $props();

  // Kick and End night need a second tap on the same button; the first tap only arms it.
  let armed = $state<Armed>(null);
  let armTimer: ReturnType<typeof setTimeout> | undefined;
  function press(target: Armed) {
    const next = tap(armed, target);
    armed = next.armed;
    clearTimeout(armTimer);
    if (next.fire) {
      if (target?.kind === "kick") onKick(target.playerId);
      else onEndNight();
    } else {
      armTimer = setTimeout(() => (armed = null), CONFIRM_MS);
    }
  }
  const cancelArmed = () => {
    clearTimeout(armTimer);
    armed = null;
  };
  $effect(() => {
    const ids = view.players.map((p) => p.id);
    if (stillValid(armed, ids) !== armed) armed = null;
  });

  // Re-render the countdowns a few times a second; the time itself always comes from the server clock.
  let tick = $state(0);
  onMount(() => {
    const id = setInterval(() => tick++, 250);
    return () => {
      clearInterval(id);
      clearTimeout(armTimer);
    };
  });

  const timeLeft = (deadline: number) => {
    void tick; // read so the countdowns re-render on every tick
    return clock.timeLeft(deadline);
  };
  const turnLeft = $derived(turnMsLeft(view, timeLeft));
  const blinds = $derived(blindClock(view, timeLeft));
  const pots = $derived(potLabels(view.pots));
  const total = $derived(totalPot(view));
  const count = $derived(view.players.length);
  const names = $derived(new Map(view.players.map((p) => [p.id, p.nickname])));

  const display = $derived(result && result.handNumber === view.handNumber ? resultDisplay(result, names) : null);
</script>

<main class="game" data-testid="game" data-paused={view.paused}>
  <header class="game-bar">
    <span class="bar-item" data-testid="room-label">Room <strong>{roomCode}</strong></span>
    <span class="bar-item" data-testid="hand-number">Hand {view.handNumber}</span>
    <span class="bar-item" data-testid="blind-level">
      Level {view.blindLevel}: blinds <strong data-testid="blinds">{view.blinds.small}/{view.blinds.big}</strong>
    </span>
    <span class="bar-item" data-testid="blind-clock">
      {#if blinds.kind === "stopped"}
        Blinds have stopped rising
      {:else if blinds.kind === "nextHand"}
        Next level starts with the next hand
      {:else}
        Next level in <strong data-testid="blind-countdown">{formatClock(blinds.msLeft)}</strong>
      {/if}
    </span>
  </header>

  <div class="host-controls" data-testid="host-controls" aria-label="Host controls">
    <button type="button" class="hc-btn" data-testid="pause-toggle" onclick={() => (view.paused ? onResume() : onPause())} disabled={!connected}>
      {pauseLabel(view.paused)}
    </button>
    {#if sameTarget(armed, END_NIGHT)}
      <button type="button" class="hc-btn hc-danger" data-testid="end-night-confirm" onclick={() => press(END_NIGHT)}>Tap again to end the night</button>
      <button type="button" class="hc-btn" data-testid="cancel-confirm" onclick={cancelArmed}>Cancel</button>
    {:else}
      <button type="button" class="hc-btn" data-testid="end-night" onclick={() => press(END_NIGHT)} disabled={!connected}>End night</button>
    {/if}
    {#if hostError}<p class="error host-error" role="alert" data-testid="host-error">{hostError}</p>{/if}
  </div>

  {#if !connected}
    <p class="conn-banner" role="status" data-testid="connection-status">Reconnecting…</p>
  {/if}

  <section class="stage" aria-label="Table">
    <div class="felt"></div>
    <div class="middle">
    {#if view.paused}
      <div class="banner paused" role="status" data-testid="paused-banner">PAUSED</div>
    {:else if view.waitingForRebuy}
      <div class="banner waiting" role="status" data-testid="waiting-rebuy">
        Waiting for a rebuy, or for the host to end the night
      </div>
    {/if}
      <ol class="board" data-testid="board" aria-label="Community cards">
        {#each view.board as card}
          <li class="card" class:red={cardIsRed(card)} data-testid="board-card">
            <span>{cardRank(card)}</span><span>{SUIT_SYMBOLS[card.suit]}</span>
          </li>
        {:else}
          <li class="board-empty muted">No community cards yet</li>
        {/each}
      </ol>
      <p class="pot-total" data-testid="pot-total">Pot <strong>{total}</strong></p>
      <ul class="pots" data-testid="pots" aria-label="Pots">
        {#each pots as pot}
          <li class="pot" data-testid="pot" data-label={pot.label}>
            <span class="pot-label">{pot.label}</span> <strong>{pot.amount}</strong>
          </li>
        {/each}
      </ul>
      {#if display}
        <section class="result" data-testid="hand-result" data-ended-by={display.endedBy} aria-label="Hand result">
          <h2 class="result-headline"><FitText text={display.headline} min={16} testid="result-headline" /></h2>
          {#each display.pots as pot}
            <p class="result-pot" data-testid="result-pot">
              <span class="pot-label">{pot.label} {pot.amount}:</span>
              <FitText text={pot.winners} />
            </p>
          {/each}
          {#each display.hands as hand (hand.playerId)}
            <div class="result-hand" data-testid="result-hand" data-player={hand.playerId}>
              <FitText class="result-name" text={hand.name} testid="result-name" />
              <strong data-testid="result-category">{hand.category}</strong>
              <span class="result-cards" data-testid="result-cards">
                {#each hand.cards as card}
                  <span class="mini" class:red={cardIsRed(card)}>{cardText(card)}</span>
                {/each}
              </span>
            </div>
          {/each}
          {#if display.returned}<p class="result-returned"><FitText text={display.returned} testid="result-returned" /></p>{/if}
        </section>
      {/if}
    </div>

    {#each view.players as player, i (player.id)}
      {@const pos = seatPosition(i, count)}
      {@const turn = view.toAct === player.id}
      {@const status = statusText(player, view)}
      {@const seat = seatDisplay(player, view, display)}
      <div
        class="seat"
        class:turn
        class:muted={seat.muted}
        class:out={seat.out}
        style="left: {pos.x}%; top: {pos.y}%"
        data-testid="seat"
        data-player={player.id}
        data-turn={turn}
        data-status={player.status}
        data-connected={player.connected}
        data-cards={seat.cards.kind}
      >
        <div class="seat-cards">
          {#if seat.cards.kind === "faceUp"}
            {#each seat.cards.hole as card}
              <span class="hole face" class:red={cardIsRed(card)} data-testid="seat-hole-card">
                <span>{cardRank(card)}</span><span>{SUIT_SYMBOLS[card.suit]}</span>
              </span>
            {/each}
            <span class="cards-banner hand-banner" data-testid="seat-hand-name">{seat.cards.handName}</span>
          {:else if seat.cards.kind === "empty"}
            <span class="hole empty" data-testid="seat-empty-card"></span>
            <span class="hole empty" data-testid="seat-empty-card"></span>
          {:else}
            {#each [0, 1] as _}
              <span class="hole back" data-testid="seat-card-back"><img src="/logo.png" alt="" /></span>
            {/each}
          {/if}
          {#if seat.allInBanner}<span class="cards-banner all-in-banner" data-testid="seat-all-in-banner">ALL IN</span>{/if}
          {#if player.bet > 0}<span class="bet" data-testid="seat-bet">Bet {player.bet}</span>{/if}
          <span class="badges">
            {#each seatBadges(view, player.id) as badge}
              <span class="badge badge-{badge}" data-testid="badge-{badge}">{badge}</span>
            {/each}
          </span>
        </div>
        <div class="seat-name-row">
          <span class="seat-name-box" data-testid="seat-name-box">
            <span class="seat-name" data-testid="seat-name">{player.nickname}</span>
            {#if !player.connected}
              <span class="away-mark" data-testid="seat-away">
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M2 2l20 20M8.5 16.5a5 5 0 0 1 7 0M5 13a10 10 0 0 1 5.2-2.8M19 13a10 10 0 0 0-2.2-1.6M1.5 9.5a15 15 0 0 1 4.3-2.8M22.5 9.5A15 15 0 0 0 10.7 5.1" />
                  <circle cx="12" cy="20" r="1.2" />
                </svg>
                <span class="visually-hidden">Phone disconnected</span>
              </span>
            {/if}
          </span>
          {#if turn && turnLeft !== null}
            <strong class="turn-timer" data-testid="turn-timer" data-frozen={view.paused}>
              <span class="visually-hidden">Time left: </span><span data-testid="turn-countdown">{formatClock(turnLeft)}</span>
            </strong>
          {/if}
        </div>
        <div class="seat-chips" data-testid="seat-chips">
          {#if seat.chips.kind === "amount"}
            <span data-testid="seat-stack">{seat.chips.amount}</span>
          {:else}
            <span class="chips-label" data-testid="seat-chips-label">{seat.chips.text}</span>
          {/if}
        </div>
        {#if status}<span class="visually-hidden" data-testid="seat-status">{status}</span>{/if}
        {#if turn}<span class="visually-hidden">Their turn</span>{/if}
      </div>
    {/each}
  </section>
</main>

<style>
  .game {
    position: relative;
    height: 100vh;
    display: flex;
    flex-direction: column;
    padding: 0.75rem 1.5rem 1rem;
    gap: 0.5rem;
    overflow: hidden;
    /* One design pixel at 1920x1080; seat sizes are multiples of it so they scale with the screen. */
    --s: min(calc(100vw / 1920), calc(100vh / 1080));
  }
  .game-bar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.25rem 1.5rem;
    font-size: 1.25rem;
    color: var(--muted);
  }
  .game-bar strong {
    color: var(--cream);
  }
  .host-controls {
    /* A thin row under the bar, outside the table area, so it never covers a seat. */
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
  }
  .host-error {
    min-height: 0;
    font-size: 1.1rem;
  }
  .hc-btn {
    font: inherit;
    font-size: 1rem;
    font-weight: 700;
    padding: 0.25rem 0.9rem;
    border-radius: 999px;
    border: 2px solid var(--pink);
    background: var(--bg-raised);
    color: var(--cream);
    cursor: pointer;
  }
  .hc-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .hc-danger {
    background: var(--pink);
    color: var(--bg);
  }
  .banner {
    /* In the middle of the felt, above the board, so it never covers a seat. */
    margin: 0;
    padding: 0.3rem 1.5rem;
    border-radius: 0.75rem;
    font-weight: 800;
    letter-spacing: 0.1em;
    font-size: 1.5rem;
    text-align: center;
  }
  .paused {
    background: var(--pink);
    color: var(--bg);
    font-size: 2.25rem;
  }
  .waiting {
    background: var(--bg-raised);
    border: 2px solid var(--pink);
    letter-spacing: 0;
  }
  .stage {
    position: relative;
    flex: 1;
    min-height: 0;
  }
  .felt {
    position: absolute;
    inset: 12% 8%;
    border-radius: 50%;
    background: radial-gradient(ellipse, #3a1560 0%, #1b0b30 80%);
    box-shadow: 0 0 3rem rgb(255 102 196 / 25%) inset, 0 0 2rem rgb(255 102 196 / 20%);
    border: 3px solid rgb(255 102 196 / 45%);
  }
  .middle {
    position: absolute;
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    width: 42%;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.3rem;
  }
  .board {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    gap: 0.5rem;
  }
  .card {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    width: clamp(2.8rem, 5vw, 4.5rem);
    aspect-ratio: 5 / 7;
    background: var(--cream);
    color: #1b0b30;
    border-radius: 0.4rem;
    font-weight: 800;
    font-size: clamp(1.2rem, 2.2vw, 2rem);
    line-height: 1.1;
  }
  .card.red {
    color: #d6246e;
  }
  .pot-total {
    margin: 0;
    font-size: 1.75rem;
    line-height: 1.2;
  }
  .pot-total strong {
    color: var(--pink);
  }
  .pots {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.4rem 1rem;
    font-size: 1.25rem;
  }
  .pot-label {
    color: var(--muted);
  }
  .result {
    width: 100%;
    padding: 0.35rem 0.6rem;
    background: rgb(27 11 48 / 85%);
    border: 2px solid var(--pink);
    border-radius: 0.75rem;
    font-size: 1rem;
    text-align: center;
  }
  .result p {
    margin: 0;
  }
  .result-pot {
    display: flex;
    justify-content: center;
    gap: 0.4rem;
    min-width: 0;
  }
  .result-pot .pot-label {
    flex: none;
  }
  .result-headline {
    margin: 0 0 0.1rem;
    font-size: 1.3rem;
    color: var(--pink);
  }
  .result-hand {
    /* One line per hand, however many hands there are: name (shrinks), hand name, five small cards. */
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 0 0.6rem;
    /* Tight rows so eight shown hands fit between the full-size top and bottom seats at 1440x900. */
    line-height: 1.35;
  }
  .result-hand :global(.result-name) {
    font-weight: 700;
    text-align: left;
  }
  .result-cards {
    display: inline-flex;
    gap: 0.2rem;
  }
  .mini {
    padding: 0 0.25rem;
    font-size: 0.9rem;
    white-space: nowrap;
    background: var(--cream);
    color: #1b0b30;
    border-radius: 0.25rem;
    font-weight: 800;
  }
  .mini.red {
    color: #d6246e;
  }
  .seat {
    /* Sizes are the design's px at 1920x1080, times --s, so the seat scales with the screen. */
    position: absolute;
    transform: translate(-50%, -50%);
    width: calc(240 * var(--s));
    display: flex;
    flex-direction: column;
    gap: calc(8 * var(--s));
  }
  .seat.turn {
    z-index: 2;
  }
  .seat.out {
    opacity: 0.4;
  }
  .seat-cards {
    position: relative;
    display: flex;
    justify-content: center;
    gap: calc(10 * var(--s));
    height: calc(140 * var(--s));
  }
  .hole {
    position: relative;
    box-sizing: border-box;
    width: calc(100 * var(--s));
    height: calc(140 * var(--s));
    border-radius: calc(10 * var(--s));
    flex: none;
  }
  .hole.back {
    display: flex;
    align-items: center;
    justify-content: center;
    background: #2a1247;
    border: calc(2 * var(--s)) solid #7a3a9e;
  }
  .hole.back::after {
    /* The thin pink line inside the border, like a printed card back. */
    content: "";
    position: absolute;
    inset: calc(6 * var(--s));
    border: 1px solid rgb(255 102 196 / 55%);
    border-radius: calc(6 * var(--s));
  }
  .hole.back img {
    width: 62%;
    opacity: 0.3;
  }
  .hole.empty {
    border: calc(2 * var(--s)) dashed rgb(185 169 204 / 45%);
  }
  .hole.face {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-start;
    padding-top: calc(10 * var(--s));
    background: var(--cream);
    color: #1b0b30;
    font-weight: 800;
    font-size: calc(36 * var(--s));
    line-height: 1;
  }
  .hole.face.red {
    color: #d6246e;
  }
  .cards-banner {
    position: absolute;
    left: calc(-6 * var(--s));
    right: calc(-6 * var(--s));
    top: 50%;
    transform: translateY(-50%);
    padding: calc(6 * var(--s)) 0;
    text-align: center;
    font-weight: 800;
    letter-spacing: 0.06em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    border-radius: calc(6 * var(--s));
  }
  .all-in-banner {
    background: var(--pink);
    color: #1a0b22;
    font-size: calc(28 * var(--s));
    transform: translateY(-50%) rotate(-6deg);
  }
  .hand-banner {
    top: auto;
    bottom: calc(8 * var(--s));
    transform: none;
    background: #1a0b22;
    color: var(--cream);
    border: calc(2 * var(--s)) solid var(--pink);
    font-size: calc(20 * var(--s));
  }
  .bet {
    position: absolute;
    left: calc(-8 * var(--s));
    bottom: calc(-6 * var(--s));
    padding: calc(2 * var(--s)) calc(10 * var(--s));
    border-radius: 999px;
    background: #1a0b22;
    border: calc(2 * var(--s)) solid var(--pink);
    color: var(--pink);
    font-weight: 800;
    font-size: calc(20 * var(--s));
    white-space: nowrap;
  }
  .badges {
    /* On the top-right corner of the cards; heads-up the dealer can also hold a blind. */
    position: absolute;
    top: calc(-12 * var(--s));
    right: calc(-12 * var(--s));
    display: flex;
    gap: calc(4 * var(--s));
  }
  .badge {
    display: flex;
    align-items: center;
    justify-content: center;
    width: calc(40 * var(--s));
    height: calc(40 * var(--s));
    border-radius: 50%;
    font-size: calc(16 * var(--s));
    font-weight: 800;
    background: var(--cream);
    color: #1a0b22;
    box-shadow: 0 0 0 calc(2 * var(--s)) #1a0b22;
  }
  .badge-D {
    background: var(--pink);
  }
  .seat-name-row {
    display: flex;
    align-items: center;
    gap: calc(8 * var(--s));
    min-width: 0;
    height: calc(32 * var(--s));
  }
  .seat-name-box {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: calc(8 * var(--s));
  }
  .seat-name {
    /* Only as wide as the name, so the disconnected icon sits right after it; the timer is pushed to the end. */
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: calc(24 * var(--s));
    font-weight: 700;
    color: var(--cream);
  }
  .away-mark {
    flex: none;
    display: flex;
    color: #ff9f43;
  }
  .away-mark svg {
    width: calc(24 * var(--s));
    height: calc(24 * var(--s));
    fill: currentColor;
    stroke: currentColor;
    stroke-width: 2.4;
    stroke-linecap: round;
  }
  .away-mark path {
    fill: none;
  }
  .turn-timer {
    flex: none;
    margin-left: auto;
    font-size: calc(26 * var(--s));
    font-weight: 800;
    color: var(--pink);
  }
  .turn-timer[data-frozen="true"] {
    opacity: 0.7;
  }
  .seat-chips {
    box-sizing: border-box;
    width: 100%;
    height: calc(52 * var(--s));
    display: flex;
    align-items: center;
    justify-content: center;
    background: #17102a;
    border: calc(2 * var(--s)) solid #3a2856;
    border-radius: calc(12 * var(--s));
    font-size: calc(26 * var(--s));
    font-weight: 800;
    color: var(--cream);
  }
  .chips-label {
    color: var(--pink);
  }
  .seat.turn .seat-chips {
    background: var(--pink);
    border-color: var(--pink);
    color: #1a0b22;
  }
  .seat.turn .chips-label {
    color: #1a0b22;
  }
  .seat.muted .seat-name,
  .seat.muted .seat-chips {
    color: var(--muted);
  }
</style>
