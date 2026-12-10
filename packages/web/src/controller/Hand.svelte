<script lang="ts">
  // The in-hand phone screen: your cards, chips, whose turn it is and the legal actions the server sent.
  import { onMount } from "svelte";
  import type { PlayerAction } from "@clubhouse/server/protocol";
  import type { ServerClock } from "../lib/clock";
  import HandResult from "./HandResult.svelte";
  import { cardIsRed, cardRank, formatClock, SUIT_SYMBOLS, turnMsLeft } from "../table/gameState";
  import {
    amountToCall,
    clampAmount,
    handMode,
    isMyTurn,
    me,
    nameOf,
    potSize,
    quickAmounts,
    simpleButtons,
    sizedAction,
    type HandState,
  } from "./handState";

  let {
    hand,
    clock,
    offline = false,
    onAct,
  }: { hand: HandState; clock: ServerClock; /** The connection is down: nothing can be sent. */ offline?: boolean; onAct: (action: PlayerAction) => void } = $props();

  let tick = $state(0);
  onMount(() => {
    const id = setInterval(() => tick++, 250);
    return () => clearInterval(id);
  });

  const view = $derived(hand.view!);
  const table = $derived(view.table);
  const mine = $derived(me(view));
  const myTurn = $derived(isMyTurn(view));
  const paused = $derived(table.paused);
  const turnName = $derived(nameOf(view, table.toAct));
  const buttons = $derived(simpleButtons(hand.actions));
  const sized = $derived(sizedAction(hand.actions));
  const timeLeft = (deadline: number) => {
    void tick; // read so the countdown re-renders
    return clock.timeLeft(deadline);
  };
  const left = $derived(myTurn && !paused ? turnMsLeft(table, timeLeft) : null);

  // The amount control starts at the minimum for every new turn and can't leave the legal range.
  let chosen = $state<number | null>(null);
  let chosenFor = $state("");
  const turnKey = $derived(`${table.handNumber}:${table.turnId}:${sized?.type}`);
  $effect(() => {
    if (chosenFor !== turnKey) {
      chosenFor = turnKey;
      chosen = null;
    }
  });
  const amount = $derived(sized ? clampAmount(chosen ?? sized.min, sized.min, sized.max) : 0);
  const quick = $derived(sized ? quickAmounts(view, sized) : []);
  const locked = $derived(paused || offline);
  const mode = $derived(handMode(view));
</script>

<section class="hand" data-testid="hand" data-paused={paused} data-mode={mode}>
  {#if hand.result}<HandResult result={hand.result} />{/if}

  {#if mode === "folded"}
    <p class="state folded" data-testid="state-folded" role="status">
      <strong>You folded</strong>
      <span>Sit tight until the next hand.</span>
    </p>
  {:else if mode === "allIn"}
    <p class="state allin" data-testid="state-allin" role="status">
      <strong>You're all-in</strong>
      <span>Nothing left to do but hope.</span>
    </p>
  {/if}

  <div class="cards" class:dim={mode === "folded"} data-testid="hole-cards" aria-label="Your cards">
    {#if view.hole}
      {#each view.hole as card}
        <span class="card" class:red={cardIsRed(card)} data-testid="hole-card"><span>{cardRank(card)}</span><span>{SUIT_SYMBOLS[card.suit]}</span></span>
      {/each}
    {:else}
      <p class="note" data-testid="no-cards">You're not in this hand.</p>
    {/if}
  </div>

  <div class="stats">
    <p>Chips <strong data-testid="my-chips">{mine?.stack ?? 0}</strong></p>
    <p>Pot <strong data-testid="pot">{potSize(view)}</strong></p>
    <p>To call <strong data-testid="to-call">{amountToCall(view)}</strong></p>
  </div>

  <p class="turn" class:mine={myTurn} data-testid="turn">
    {#if myTurn}Your turn{:else if turnName}{turnName}'s turn{:else}Waiting…{/if}
  </p>

  {#if left !== null}
    <p class="countdown" data-testid="countdown">{formatClock(left)}</p>
  {/if}

  {#if myTurn && (buttons.length > 0 || sized)}
    <div class="actions" data-testid="actions">
      {#if paused}<p class="paused" data-testid="paused-label">Paused</p>{/if}
      {#if sized}
        <div class="sizer" data-testid="sizer">
          <label for="amount-range">{sized.label} <strong data-testid="amount-label">{amount}</strong></label>
          <input
            id="amount-range"
            data-testid="amount-range"
            type="range"
            min={sized.min}
            max={sized.max}
            step="1"
            value={amount}
            disabled={locked}
            oninput={(e) => (chosen = clampAmount(Number(e.currentTarget.value), sized.min, sized.max))}
          />
          <div class="quick">
            {#each quick as q (q.id)}
              <button type="button" data-testid="quick-{q.id}" disabled={locked} onclick={() => (chosen = q.amount)}>{q.label}</button>
            {/each}
          </div>
          <button type="button" class="primary" data-testid="act-{sized.type}" disabled={locked} onclick={() => onAct({ type: sized.type, amount })}>
            {sized.label} {amount}
          </button>
        </div>
      {/if}
      <div class="simple">
        {#each buttons as b (b.kind)}
          <button type="button" class="act-{b.kind}" data-testid="act-{b.kind}" disabled={locked} onclick={() => onAct(b.action)}>{b.label}</button>
        {/each}
      </div>
    </div>
  {:else if paused}
    <p class="paused" data-testid="paused-label">Paused</p>
  {/if}

  {#if hand.error}<p class="error" data-testid="hand-error" role="alert">{hand.error}</p>{/if}
</section>

<style>
  .hand {
    width: min(100%, 24rem);
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    text-align: center;
  }
  .cards {
    display: flex;
    justify-content: center;
    gap: 0.8rem;
    min-height: 5rem;
  }
  .card {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    width: 4.2rem;
    height: 5rem;
    font-size: 1.8rem;
    font-weight: 700;
    color: #1a0b2e;
    background: var(--cream);
    border-radius: 0.5rem;
  }
  .cards.dim {
    opacity: 0.35;
    filter: grayscale(1);
  }
  .state {
    margin: 0;
    padding: 0.6rem 0.8rem;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    border-radius: 0.6rem;
  }
  .state strong {
    font-size: 1.3rem;
  }
  .state span {
    color: var(--muted);
  }
  .state.folded {
    background: var(--bg-raised);
    border: 2px dashed #5a4a7c;
    color: var(--muted);
  }
  .state.allin {
    background: #3a1030;
    border: 2px solid var(--pink);
    color: var(--pink);
    box-shadow: 0 0 1rem #ff66c455;
  }
  .card.red {
    color: #d6246e;
  }
  .stats {
    display: flex;
    justify-content: space-around;
  }
  .stats p {
    margin: 0;
    color: var(--muted);
    display: flex;
    flex-direction: column;
  }
  .stats strong {
    color: var(--cream);
    font-size: 1.3rem;
  }
  .turn {
    margin: 0;
    color: var(--muted);
  }
  .turn.mine {
    color: var(--pink);
    font-weight: 700;
    font-size: 1.3rem;
  }
  .countdown {
    margin: 0;
    font-size: 1.6rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  .actions,
  .sizer {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }
  .simple,
  .quick {
    display: flex;
    gap: 0.5rem;
  }
  .simple button,
  .quick button {
    flex: 1;
  }
  button {
    min-height: 3rem;
    min-width: 3rem;
    padding: 0.4rem 0.6rem;
    font: inherit;
    font-weight: 700;
    color: var(--cream);
    background: var(--bg-raised);
    border: 2px solid #3a2a5c;
    border-radius: 0.6rem;
  }
  button.primary {
    color: #1a0b2e;
    background: var(--pink);
    border: 0;
    font-size: 1.1rem;
  }
  button:disabled {
    opacity: 0.4;
  }
  input[type="range"] {
    width: 100%;
    min-height: 2.75rem;
    accent-color: var(--pink);
  }
  label {
    color: var(--muted);
  }
  label strong {
    color: var(--cream);
  }
  .paused {
    margin: 0;
    font-weight: 700;
    letter-spacing: 0.15em;
    text-transform: uppercase;
    color: var(--pink);
  }
  .error,
  .note {
    margin: 0;
    color: #ff8f8f;
  }
  .note {
    color: var(--muted);
  }
</style>
