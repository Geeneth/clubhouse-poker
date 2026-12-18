<script lang="ts">
  // The in-hand phone screen (CLB-100 layout): your big cards, the gold pot bar, your chips and what you
  // need to call, then at the bottom either your actions or a message (waiting for someone, paused, folded, all-in).
  import { onMount } from "svelte";
  import type { PlayerAction } from "@clubhouse/server/protocol";
  import type { ServerClock } from "../lib/clock";
  import HandResult from "./HandResult.svelte";
  import HoleCards from "./HoleCards.svelte";
  import PotBar from "./PotBar.svelte";
  import StatBox from "./StatBox.svelte";
  import { formatClock, turnMsLeft } from "../table/gameState";
  import {
    amountToCall,
    clampAmount,
    footerFor,
    handMode,
    isMyTurn,
    me,
    potSize,
    quickAmounts,
    simpleButtons,
    sizedAction,
    waitingText,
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
  const footer = $derived(footerFor(view));
  const waiting = $derived(waitingText(footer));
</script>

<section class="hand" data-testid="hand" data-paused={paused} data-mode={mode} data-footer={footer.kind}>
  <HoleCards hole={view.hole} dim={mode === "folded"} />

  <PotBar amount={potSize(view)} />

  <div class="boxes">
    <StatBox label="Chips" value={mine?.stack ?? 0} testid="my-chips" />
    <StatBox label="To Call" value={amountToCall(view)} testid="to-call" />
  </div>

  <div class="foot" data-testid="foot">
    {#if hand.result}<HandResult result={hand.result} />{/if}

    {#if footer.kind === "myTurn"}
      <p class="turn mine" data-testid="turn">Your turn</p>
      {#if left !== null}
        <p class="countdown" data-testid="countdown">{formatClock(left)}</p>
      {/if}
      {#if buttons.length > 0 || sized}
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
    {:else if footer.kind === "paused"}
      <div class="message paused-box" data-testid="state-paused" role="status">
        <p class="headline paused" data-testid="paused-label">Paused</p>
        <p class="sub">The host paused the game.</p>
        {@render turnLine()}
      </div>
    {:else if footer.kind === "folded"}
      <div class="message folded" data-testid="state-folded" role="status">
        <p class="headline">You folded</p>
        <p class="sub">Sit tight until the next hand.</p>
        {@render turnLine()}
      </div>
    {:else if footer.kind === "allIn"}
      <div class="message allin" data-testid="state-allin" role="status">
        <p class="headline">You're all-in</p>
        <p class="sub">Nothing left to do but hope.</p>
        {@render turnLine()}
      </div>
    {:else}
      <div class="message waiting" data-testid="state-waiting">
        <p class="headline" data-testid="turn">{waiting.lead}{#if waiting.name}<span class="who" data-testid="turn-name">{waiting.name}</span>{/if}</p>
        <p class="sub" data-testid="my-bet">Your bet this round: {footer.myBet}</p>
      </div>
    {/if}

    {#if hand.error}<p class="error" data-testid="hand-error" role="alert">{hand.error}</p>{/if}
  </div>
</section>

{#snippet turnLine()}
  <p class="sub" data-testid="turn">{waiting.lead}{#if waiting.name}<span class="who" data-testid="turn-name">{waiting.name}</span>{/if}</p>
{/snippet}

<style>
  .hand {
    container-type: inline-size;
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }
  /* On your own turn the actions need the room: tighter gaps, and the cards may shrink further
     (CLB-100: Fold / Call stay on screen at 375x667). */
  .hand[data-footer="myTurn"] {
    gap: 12px;
    --cards-min-height: 4rem;
  }
  .hand > :global(*) {
    flex-shrink: 0;
  }
  .hand > :global(.cards) {
    flex-shrink: 1;
  }
  .boxes {
    display: flex;
    gap: 12px;
  }
  .foot {
    margin-top: auto;
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    text-align: center;
  }
  .message {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 16px;
    text-align: center;
    border: 2px dashed #3a2856;
    border-radius: 16px;
    overflow-wrap: anywhere;
  }
  .message p {
    margin: 0;
  }
  .headline {
    font-size: 22px;
    font-weight: 700;
    line-height: 1.25;
    color: var(--cream);
  }
  .sub {
    font-size: 15px;
    color: var(--muted);
  }
  .who {
    color: var(--pink);
  }
  .message.folded .headline {
    color: var(--muted);
  }
  .message.allin {
    background: #3a1030;
    border: 2px solid var(--pink);
    box-shadow: 0 0 1rem #ff66c455;
  }
  .message.allin .headline {
    color: var(--pink);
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
  .headline.paused {
    font-size: 22px;
  }
  .error {
    margin: 0;
    color: #ff8f8f;
  }
</style>
