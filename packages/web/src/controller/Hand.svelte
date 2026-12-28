<script lang="ts">
  // The in-hand phone screen (CLB-100 layout): your big cards, the gold pot bar, your chips and what you
  // need to call, then at the bottom either your actions or a message (waiting for someone, paused, folded, all-in).
  // On your own turn (CLB-101) the cards, pot and boxes are smaller and the actions are one bet slider
  // (big-blind steps from the minimum raise to all-in), the Bet button, and Fold / Check or Call.
  import { onMount } from "svelte";
  import type { PlayerAction } from "@clubhouse/server/protocol";
  import type { ServerClock } from "../lib/clock";
  import { initialFx, liveIndex, type FxState } from "../lib/liveFx";
  import HandResult from "./HandResult.svelte";
  import HoleCards from "./HoleCards.svelte";
  import PotBar from "./PotBar.svelte";
  import StatBox from "./StatBox.svelte";
  import { formatClock, turnMsLeft, turnWarning } from "../table/gameState";
  import {
    amountToCall,
    betButton,
    footerFor,
    handMode,
    isMyTurn,
    me,
    myTurnKey,
    noWarnBuzz,
    warnBuzz,
    potSize,
    sliderMaxLabel,
    sliderPercent,
    turnControls,
    waitingText,
    type HandState,
    type TurnButton,
  } from "./handState";

  let {
    hand,
    clock,
    fx = initialFx,
    offline = false,
    onAct,
    onWarn = () => {},
  }: {
    hand: HandState;
    clock: ServerClock;
    /** Whether your cards arrived live and flip (CLB-109). */
    fx?: FxState;
    /** The connection is down: nothing can be sent. */
    offline?: boolean;
    onAct: (action: PlayerAction) => void;
    /** Your turn just reached its last 10 seconds (at most once per turn): the phone buzzes (CLB-111). */
    onWarn?: () => void;
  } = $props();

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
  const controls = $derived(turnControls(hand.actions, table.blinds.big));
  const slider = $derived(controls.slider);
  const timeLeft = (deadline: number) => {
    void tick; // read so the countdown re-renders
    return clock.timeLeft(deadline);
  };
  const left = $derived(myTurn && !paused ? turnMsLeft(table, timeLeft) : null);

  // The edge glow on your turn (CLB-111): pink, orange in the last 10 seconds (frozen while paused, like the clock).
  const edgeWarn = $derived(myTurn && turnWarning(turnMsLeft(table, timeLeft)));
  // It lights up 6px and fades to 3px when a turn starts live (not when the page opens mid-turn), and
  // again when it turns orange at 10 seconds left, if that was seen live.
  const turnLive = $derived(table.turnId !== null && liveIndex(fx, table.handNumber, `turn:${table.turnId}`) !== null);
  let warnFlash = $state<string | null>(null);
  const edgeFlash = $derived(edgeWarn ? warnFlash === myTurnKey(view) : turnLive);
  // The 10-seconds-left buzz, once per turn.
  let warned = noWarnBuzz;
  $effect(() => {
    const next = warnBuzz(warned, myTurnKey(view), left);
    warned = next.state;
    if (next.buzz) {
      warnFlash = next.state.turn;
      onWarn();
    }
  });

  // The slider starts at the minimum for every new turn; `stop` is an index into its stops.
  let chosen = $state<number | null>(null);
  let chosenFor = $state("");
  const turnKey = $derived(`${table.handNumber}:${table.turnId}:${slider?.type}:${slider?.min}:${slider?.max}`);
  $effect(() => {
    if (chosenFor !== turnKey) {
      chosenFor = turnKey;
      chosen = null;
    }
  });
  const stop = $derived(slider ? Math.min(slider.stops.length - 1, Math.max(0, chosen ?? 0)) : 0);
  const bet = $derived(slider ? betButton(slider, stop) : controls.allIn);
  const hasActions = $derived(bet !== null || controls.fold !== null || controls.checkCall !== null);
  const locked = $derived(paused || offline);
  const mode = $derived(handMode(view));
  const footer = $derived(footerFor(view));
  const waiting = $derived(waitingText(footer));
</script>

<section class="hand" data-testid="hand" data-paused={paused} data-mode={mode} data-footer={footer.kind}>
  <HoleCards hole={view.hole} handNumber={table.handNumber} flip={liveIndex(fx, table.handNumber, "hole:cards") !== null} dim={mode === "folded"} small={footer.kind === "myTurn"} />

  <PotBar amount={potSize(view)} compact={footer.kind === "myTurn"} />

  <div class="boxes">
    <StatBox label="Chips" value={mine?.stack ?? 0} testid="my-chips" compact={footer.kind === "myTurn"} />
    <StatBox label="To Call" value={amountToCall(view)} testid="to-call" compact={footer.kind === "myTurn"} />
  </div>

  <div class="foot" data-testid="foot">
    {#if hand.result}<HandResult result={hand.result} />{/if}

    {#if footer.kind === "myTurn"}
      <div class="turn-row">
        <p class="turn mine" data-testid="turn">Your turn</p>
        {#if paused}
          <p class="paused" data-testid="paused-label">Paused</p>
        {:else if left !== null}
          <p class="countdown" data-testid="countdown">{formatClock(left)}</p>
        {/if}
      </div>
      {#if hasActions}
        <div class="actions" data-testid="actions">
          {#if slider}
            <div class="sizer" data-testid="sizer" data-type={slider.type}>
              <label class="visually-hidden" for="amount-range">Bet amount</label>
              <input
                id="amount-range"
                data-testid="amount-range"
                type="range"
                min="0"
                max={slider.stops.length - 1}
                step="1"
                value={stop}
                aria-valuetext={bet?.label}
                data-amount={slider.stops[stop]}
                style="--fill: {sliderPercent(slider, stop)}%"
                disabled={locked}
                oninput={(e) => (chosen = Number(e.currentTarget.value))}
              />
              <div class="ends" aria-hidden="true">
                <span data-testid="slider-min">Min {slider.min}</span>
                <span data-testid="slider-max">{sliderMaxLabel(slider)}</span>
              </div>
            </div>
          {/if}
          {#if bet}
            <button type="button" class="primary" data-testid={bet.testid} disabled={locked} onclick={() => onAct(bet.action)}>{bet.label}</button>
          {/if}
          <div class="simple">
            {#if controls.fold}{@render action(controls.fold)}{/if}
            {#if controls.checkCall}{@render action(controls.checkCall)}{/if}
          </div>
        </div>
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

{#if footer.kind === "myTurn"}
  <!-- Outside the section: its container query would make it the box a fixed element is placed in. -->
  {#key `${table.turnId}:${edgeWarn}`}
    <div class="turn-edge" class:warn={edgeWarn} class:flash={edgeFlash} data-testid="turn-edge" data-warn={edgeWarn} aria-hidden="true"></div>
  {/key}
{/if}

{#snippet action(b: TurnButton)}
  <button type="button" data-testid={b.testid} disabled={locked} onclick={() => onAct(b.action)}>{b.label}</button>
{/snippet}

{#snippet turnLine()}
  <p class="sub" data-testid="turn">{waiting.lead}{#if waiting.name}<span class="who" data-testid="turn-name">{waiting.name}</span>{/if}</p>
{/snippet}

<style>
  .turn-edge {
    /* An inset glow around the whole screen on your turn: 3px, flashing in from 6px (no flash under reduced motion). */
    /* Sized explicitly: with only inset: 0 it collapsed to no height inside the compact phone page. */
    --edge: var(--pink);
    position: fixed;
    top: 0;
    left: 0;
    width: 100vw;
    height: 100dvh;
    max-width: none;
    margin: 0;
    z-index: 20;
    pointer-events: none;
    box-shadow: inset 0 0 0 3px var(--edge), inset 0 0 10px 3px var(--edge);
  }
  .turn-edge.flash {
    animation: turn-edge var(--fx-glow-pulse) ease-out;
  }
  .turn-edge.warn {
    --edge: var(--fx-warn);
  }
  @keyframes turn-edge {
    from {
      box-shadow: inset 0 0 0 6px var(--edge), inset 0 0 18px 6px var(--edge);
    }
  }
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
    gap: 14px;
    --cards-min-height: 4rem;
  }
  .hand[data-footer="myTurn"] .foot {
    gap: 14px;
  }
  .turn-row .paused {
    font-size: 22px;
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
  /* Your own turn (CLB-101): 22px of extra space, then "YOUR TURN" on the left and the timer on the right. */
  .turn-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-height: 36px;
    margin-top: 22px;
  }
  .turn.mine {
    color: var(--pink);
    font-weight: 700;
    font-size: 24px;
    text-transform: uppercase;
  }
  .countdown {
    margin: 0;
    font-size: 30px;
    font-weight: 700;
    line-height: 1;
    font-variant-numeric: tabular-nums;
  }
  .actions {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .sizer {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .ends {
    display: flex;
    justify-content: space-between;
    font-size: 13px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .simple {
    display: flex;
    gap: 12px;
  }
  .simple button {
    flex: 1;
  }
  button {
    min-height: 56px;
    min-width: 44px;
    padding: 0 12px;
    font: inherit;
    font-size: 18px;
    font-weight: 700;
    color: var(--cream);
    background: var(--bg-raised);
    border: 2px solid #3a2856;
    border-radius: 14px;
  }
  button.primary {
    min-height: 64px;
    color: #1a0b2e;
    background: var(--pink);
    border: 0;
    font-size: 22px;
  }
  button:disabled {
    opacity: 0.4;
  }
  /* One thick slider: a 20px track, pink up to the thumb and #3a2856 after it, and a 40px cream thumb
     with a pink ring. The input itself is 44px tall so it's easy to grab. */
  input[type="range"] {
    -webkit-appearance: none;
    appearance: none;
    width: 100%;
    height: 44px;
    margin: 0;
    background: transparent;
    cursor: pointer;
  }
  input[type="range"]::-webkit-slider-runnable-track {
    height: 20px;
    border-radius: 10px;
    background: linear-gradient(to right, var(--pink) 0 var(--fill), #3a2856 var(--fill) 100%);
  }
  input[type="range"]::-moz-range-track {
    height: 20px;
    border-radius: 10px;
    background: linear-gradient(to right, var(--pink) 0 var(--fill), #3a2856 var(--fill) 100%);
  }
  input[type="range"]::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 40px;
    height: 40px;
    margin-top: -10px;
    border-radius: 50%;
    background: var(--cream);
    border: 4px solid var(--pink);
    box-shadow: 0 2px 8px rgb(0 0 0 / 45%);
  }
  input[type="range"]::-moz-range-thumb {
    box-sizing: border-box;
    width: 40px;
    height: 40px;
    border-radius: 50%;
    background: var(--cream);
    border: 4px solid var(--pink);
  }
  input[type="range"]:focus-visible {
    outline: 2px solid var(--cream);
    outline-offset: 2px;
    border-radius: 22px;
  }
  input[type="range"]:disabled {
    opacity: 0.4;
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
