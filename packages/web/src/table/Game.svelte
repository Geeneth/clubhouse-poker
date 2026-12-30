<script lang="ts">
  // The live game on the shared screen. It shows what the server's table view says and decides nothing.
  // Hole cards are never in a table view, so none can be drawn here (they appear only at showdown).
  import { onMount, tick as nextFrame } from "svelte";
  import FitText from "../lib/FitText.svelte";
  import type { HandResultView, TableView } from "@clubhouse/server/protocol";
  import type { ServerClock } from "../lib/clock";
  import type { SoundSettings } from "../lib/audio";
  import { DEFAULT_SOUND } from "../lib/soundSettings";
  import { initialFx, liveIndex, type FxState } from "../lib/liveFx";
  import type { Sweep } from "./betFx";
  import { RUN_OUT_FX_KEY, runOutDims, runOutFor, runOutHole, runOutWait, type RunOutState } from "./runOut";
  import { CONFIRM_MS, END_NIGHT, pauseLabel, sameTarget, seatOpens, seatStillThere, stillValid, tap, toggleSeat, type Armed, type OpenSeat } from "./hostControls";
  import {
    betFxKey,
    blindClock,
    cardIsRed,
    cardKey,
    cardRank,
    formatChips,
    formatClock,
    heldStack,
    POT_POINT,
    potFlyOffset,
    MIDDLE,
    OVAL,
    potLabels,
    resultDisplay,
    seatDisplay,
    SUIT_SYMBOLS,
    seatBadges,
    seatLayout,
    seatOptionsLabel,
    seatPanelRect,
    sidePotLine,
    statusText,
    sweepOffset,
    tableNames,
    totalPot,
    turnMsLeft,
    turnShare,
    turnWarning,
    warnSecond,
    WIN_FX_KEY,
    winCardState,
    winMoment,
    winStart,
    winTimeline,
  } from "./gameState";

  let {
    view,
    result = null,
    roomCode,
    clock,
    fx = initialFx,
    sweep = null,
    runOut = null,
    connected,
    hostError = null,
    onPause = () => {},
    onResume = () => {},
    onKick = () => {},
    onEndNight = () => {},
    sound = DEFAULT_SOUND,
    onSound = () => {},
  }: {
    view: TableView;
    result?: HandResultView | null;
    roomCode: string;
    clock: ServerClock;
    /** Which cards arrived live and get their effect (CLB-109). */
    fx?: FxState;
    /** The bets sliding to the pot at the end of the last betting round seen live (CLB-110). */
    sweep?: Sweep | null;
    /** This hand's all-in run-out as last seen (CLB-118), kept through the river. */
    runOut?: RunOutState | null;
    connected: boolean;
    hostError?: string | null;
    onPause?: () => void;
    onResume?: () => void;
    onKick?: (playerId: string) => void;
    onEndNight?: () => void;
    /** The TV's mute and volume (CLB-114). */
    sound?: SoundSettings;
    onSound?: (settings: SoundSettings) => void;
  } = $props();
  const soundOff = $derived(sound.muted || sound.volume === 0);

  // End night needs a second tap on the same button; the first tap only arms it.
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
    if (seatStillThere(openSeat, view.players) !== openSeat) openSeat = null;
  });

  // Clicking a seat opens a small panel under it with "Kick NAME" and "Cancel"; only one is open at a time.
  let openSeat = $state<OpenSeat>(null);
  let cancelButton = $state<HTMLButtonElement | undefined>();
  const seatButtons: Record<string, HTMLButtonElement> = {};
  async function clickSeat(player: { readonly id: string; readonly kicked: boolean }) {
    // A kicked seat (CLB-105) opens no panel: they can't be kicked twice.
    if (!seatOpens(player)) return;
    openSeat = toggleSeat(openSeat, player);
    if (openSeat !== null) {
      // Move focus into the panel (onto Cancel, the safe choice) so a keyboard user can reach it.
      await nextFrame();
      cancelButton?.focus();
    }
  }
  /** Close the panel; `refocus` gives focus back to its seat (after Cancel, Escape or Kick). */
  function closePanel(refocus: boolean) {
    const id = openSeat;
    openSeat = null;
    if (refocus && id !== null) seatButtons[id]?.focus();
  }
  function kick(playerId: string) {
    onKick(playerId);
    closePanel(true);
  }
  function onWindowKeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && openSeat !== null) {
      event.preventDefault();
      closePanel(true);
    }
  }
  function onWindowClick(event: MouseEvent) {
    if (openSeat === null) return;
    const target = event.target instanceof Element ? event.target : null;
    // Clicks on a seat are the seat's own business (it opens its panel or closes it); the panel handles its buttons.
    if (target?.closest('[data-testid="seat"], [data-testid="seat-panel"]')) return;
    closePanel(false);
  }
  const panelPlayer = $derived(openSeat === null ? null : (view.players.find((p) => p.id === openSeat) ?? null));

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
  // The turn bar under the acting seat's chips box (CLB-111): its scaleX is the share of the turn left,
  // straight from the server's deadline (frozen while paused). The last 10 seconds turn it orange and
  // nudge the chips box once each second (no nudge under reduced motion: brand.css stops animations).
  const warn = $derived(turnWarning(turnLeft));
  const nudge = $derived(warnSecond(turnLeft));
  const blinds = $derived(blindClock(view, timeLeft));
  // Bets sliding to the pot (CLB-110). While the pills slide, the pot shows what it showed before the
  // round ended; the moment they land it shows the view's own amounts and bumps. Under reduced motion
  // there's no slide: the pills just disappear and the pot updates at once.
  let reducedMotion = $state(false);
  onMount(() => {
    const query = matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotion = query.matches;
    const changed = () => (reducedMotion = query.matches);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  });
  /** The last sweep that has landed, and the one whose landing bumps the pot. */
  let landed = $state(0);
  let bump = $state(0);
  const sliding = $derived(sweep !== null && sweep.hand === view.handNumber && sweep.id > landed && !reducedMotion ? sweep : null);
  function land(id: number) {
    if (id <= landed) return;
    landed = id;
    bump = id;
  }
  /** An effect's length from brand.css (like --fx-sweep), so nothing waits on an animation that doesn't run. */
  function cssMs(name: string, fallback: number): number {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const n = parseFloat(value);
    if (!Number.isFinite(n)) return fallback;
    return value.endsWith("ms") ? n : n * 1000;
  }
  const sweepMs = () => cssMs("--fx-sweep", 600);
  $effect(() => {
    if (sliding === null) return;
    const id = sliding.id;
    const timer = setTimeout(() => land(id), sweepMs() + 100);
    return () => clearTimeout(timer);
  });

  const shownPots = $derived(sliding ? sliding.held.pots : view.pots);
  const pots = $derived(potLabels(shownPots));
  const sideLine = $derived(sidePotLine(shownPots));
  const total = $derived(sliding ? sliding.held.total : totalPot(view));
  const slots = $derived(seatLayout(view.players.length));
  /** Board slots: the dealt cards, then dashed outlines for the cards still to come. */
  const undealt = $derived(Math.max(0, 5 - view.board.length));
  /** Design px to screen: positions come from the pure layout in gameState.ts. */
  const px = (n: number) => `calc(${n} * var(--s))`;
  // Kicked players too (CLB-126): a kicked winner keeps their name on the banner.
  const names = $derived(tableNames(view));

  /** The key's place in its batch if it arrived live (it gets its effect), or null: it just appears. */
  const fxAt = (key: string) => liveIndex(fx, view.handNumber, key);
  /** Where dealt cards fly in from: the dealer button's seat. */
  const dealer = $derived(slots[Math.max(0, view.players.findIndex((p) => p.id === view.button))]);

  const display = $derived(result && result.handNumber === view.handNumber ? resultDisplay(result, names) : null);

  // The all-in run-out (CLB-118): the ALL IN banner slams in above the board, the seats no longer in the
  // hand dim, the hands still in are face up, and each new board card shakes, lifts and flips slowly.
  // The banner slam and the dimming play only for a run-out seen start live; a reload shows them at once.
  // No odds or percentages: the TV only shows the cards the server sent.
  const runOutNow = $derived(runOutFor(runOut, view.handNumber));
  const runOutLive = $derived(runOutNow !== null && fxAt(RUN_OUT_FX_KEY) !== null);
  const runOutTimings = () => ({ card: cssMs("--fx-runout-card", 1000), flip: cssMs("--fx-runout-flip", 700), gap: cssMs("--fx-runout-gap", 150) });
  /** In a run-out, how long the showdown waits after the result for the river's flip to finish. */
  const riverWait = $derived(runOutNow === null ? 0 : runOutWait(fxAt(`board:${view.board.length - 1}`), runOutTimings()));

  // The winner moment (CLB-112), all from the server's result: the winning five lift and every other
  // shown card dims, the gold banner pops in, then a gold pill per winner flies from the pot to their
  // seat, whose chips box flashes a gold ring as it lands. A result seen live plays it in that order;
  // a reload's snapshot, or reduced motion, shows the final state at once.
  const moment = $derived(display && result ? winMoment(result, names) : null);
  const winLive = $derived(moment !== null && fxAt(WIN_FX_KEY) !== null);
  const won = $derived(new Map((moment?.lines ?? []).map((l) => [l.playerId, l.amount])));
  /** When each step starts (ms after the result came), from brand.css's lengths; null when it doesn't play. */
  const timeline = $derived.by(() => {
    if (!winLive || result === null) return null;
    // Hands already face up from a run-out don't flip again at the showdown.
    const liveFlips = result.revealed.filter((r) => fxAt(`show:${r.playerId}`) !== null && runOutHole(runOutNow, r.playerId) === null).length;
    const start = winStart(liveFlips, cssMs("--fx-card", 400), cssMs("--fx-fast", 250), sweepMs(), riverWait);
    return winTimeline({ start, lift: cssMs("--fx-win-lift", 300), banner: cssMs("--fx-win-banner", 400), fly: cssMs("--fx-win-fly", 700), ring: cssMs("--fx-win-ring", 500) });
  });
  /** The hand whose pot pills have landed. Until then the winners' chips boxes show their stacks before the win. */
  let landedWin = $state(0);
  const flying = $derived(timeline !== null && !reducedMotion && landedWin !== view.handNumber && won.size > 0);
  function landWin(hand: number) {
    landedWin = hand;
  }
  $effect(() => {
    if (!flying || timeline === null) return;
    const hand = view.handNumber;
    const timer = setTimeout(() => landWin(hand), timeline.ring + 100);
    return () => clearTimeout(timer);
  });
  const winVars = $derived(
    timeline === null
      ? ""
      : `--fx-win-lift-at: ${timeline.lift}ms; --fx-win-banner-at: ${timeline.banner}ms; --fx-win-fly-at: ${timeline.fly}ms; --fx-win-ring-at: ${timeline.ring}ms`,
  );
</script>

<svelte:window onkeydown={onWindowKeydown} onclick={onWindowClick} />

<main class="game" data-testid="game" data-paused={view.paused} style={winVars}>
  <header class="game-bar">
    <div class="bar-side" data-testid="host-controls" aria-label="Host controls">
      <span class="bar-item" data-testid="room-label">Room <strong>{roomCode}</strong></span>
      <button type="button" class="hc-btn" data-testid="pause-toggle" onclick={() => (view.paused ? onResume() : onPause())} disabled={!connected}>
        {pauseLabel(view.paused)}
      </button>
      {#if sameTarget(armed, END_NIGHT)}
        <button type="button" class="hc-btn hc-danger" data-testid="end-night-confirm" onclick={() => press(END_NIGHT)}>Tap again to end the night</button>
        <button type="button" class="hc-btn" data-testid="cancel-confirm" onclick={cancelArmed}>Cancel</button>
      {:else}
        <button type="button" class="hc-btn" data-testid="end-night" onclick={() => press(END_NIGHT)} disabled={!connected}>End night</button>
      {/if}
      <!-- Sound on the TV (CLB-114): mute and volume, remembered on this TV. -->
      <span class="sound-controls" data-testid="sound-controls">
        <button
          type="button"
          class="hc-btn sound-btn"
          data-testid="sound-mute"
          data-muted={sound.muted}
          aria-label={sound.muted ? "Unmute sound" : "Mute sound"}
          aria-pressed={sound.muted}
          onclick={() => onSound({ ...sound, muted: !sound.muted })}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path class="speaker" d="M3 9h4l5-4v14l-5-4H3z" />
            {#if soundOff}
              <path d="M16 9l6 6M22 9l-6 6" />
            {:else}
              <path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" />
            {/if}
          </svg>
        </button>
        <input
          type="range"
          class="sound-volume"
          data-testid="sound-volume"
          min="0"
          max="100"
          step="5"
          aria-label="Volume"
          value={Math.round(sound.volume * 100)}
          oninput={(e) => onSound({ ...sound, volume: Number(e.currentTarget.value) / 100 })}
        />
      </span>
    </div>
    <div class="bar-side bar-right">
      <span class="bar-item" data-testid="hand-number">Hand {view.handNumber}</span>
      <span class="bar-item" data-testid="blind-level">
        Level {view.blindLevel} · Blinds <strong data-testid="blinds">{view.blinds.small}/{view.blinds.big}</strong>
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
    </div>
  </header>

  {#if !connected}
    <p class="conn-banner" role="status" data-testid="connection-status">Reconnecting…</p>
  {/if}

  <section class="stage" aria-label="Table">
    {#if hostError}<p class="error host-error" role="alert" data-testid="host-error">{hostError}</p>{/if}
    <div
      class="felt"
      style="left: {px(OVAL.cx - OVAL.rx)}; top: {px(OVAL.cy - OVAL.ry)}; width: {px(OVAL.rx * 2)}; height: {px(OVAL.ry * 2)}"
    ></div>
    <div class="middle" style="left: {px(MIDDLE.x)}; top: {px(MIDDLE.y)}; width: {px(MIDDLE.width)}; max-height: {px(MIDDLE.height)}">
      {#if view.paused}
        <div class="banner paused" role="status" data-testid="paused-banner">PAUSED</div>
      {:else if view.waitingForRebuy}
        <div class="banner waiting" role="status" data-testid="waiting-rebuy">
          Waiting for a rebuy, or for the host to end the night
        </div>
      {/if}
      <!-- The ALL IN banner hands over to the gold winner banner (CLB-126): seen live, it fades out as the
           gold one pops in; otherwise (a reload's snapshot) only the gold one shows. -->
      {#if runOutNow && (moment === null || winLive)}
        <div
          class="banner run-out-banner"
          class:fx-slam={runOutLive}
          class:fx-handoff={moment !== null}
          aria-hidden={moment !== null}
          data-testid="run-out-banner"
          data-handoff={moment !== null}
        >ALL IN</div>
      {/if}
      <ol class="board" data-testid="board" aria-label="Community cards">
        {#each view.board as card, i (`${view.handNumber}:${i}`)}
          {@const at = fxAt(`board:${i}`)}
          {@const win = display ? winCardState(moment, card) : null}
          <li
            class="card fx-flip"
            class:red={cardIsRed(card)}
            class:fx-drop-flip={at !== null && runOutNow === null}
            class:fx-runout-card={at !== null && runOutNow !== null}
            class:win-lift={win === "lift"}
            class:win-dim={win === "dim"}
            class:win-fx={win !== null && winLive}
            style:--fx-i={at}
            data-testid="board-card"
            data-card={cardKey(card)}
            data-win={win}
          >
            <span class="fx-face card-front"><span class="card-rank">{cardRank(card)}</span><span class="card-suit">{SUIT_SYMBOLS[card.suit]}</span></span>
            <span class="fx-face fx-back back-face" aria-hidden="true"><img src="/logo.png" alt="" /></span>
          </li>
        {/each}
        {#each { length: undealt } as _}
          <li class="card card-slot" data-testid="board-slot" aria-hidden="true"></li>
        {/each}
      </ol>
      {#if display}
        <section class="result" data-testid="hand-result" data-ended-by={display.endedBy} aria-label="Hand result">
          {#if moment}
            <div class="win-banner" class:win-fx={winLive} data-testid="win-banner" data-lines={moment.lines.length}>
              {#each moment.lines as line (line.playerId)}
                <p class="win-line" data-testid="win-line" data-player={line.playerId}><FitText text={line.text} testid="win-line-text" /></p>
              {:else}
                <p class="win-line" data-testid="win-line"><FitText text={display.headline} testid="win-line-text" /></p>
              {/each}
            </div>
          {/if}
          <!-- Each pot's winners, only when that says more than the banner: side pots, or chips given back. -->
          {#if display.pots.length > 1 || display.returned}
          <div class="result-details" data-testid="result-details">
          <div class="result-pots">
            {#each display.pots as pot}
              <p class="result-pot" data-testid="result-pot">
                <span class="pot-label">{pot.label} {formatChips(pot.amount)}:</span>
                <FitText text={pot.winners} />
              </p>
            {/each}
          </div>
          {#if display.returned}<p class="result-returned"><FitText text={display.returned} testid="result-returned" /></p>{/if}
          </div>
          {/if}
        </section>
      {:else}
        <p class="pot-total" data-testid="pot-total" data-sliding={sliding !== null}>POT {#key bump}<strong class:fx-bump={bump > 0 && !reducedMotion}>{formatChips(total)}</strong>{/key}</p>
        {#if sideLine}
          <p class="pots" data-testid="pots" aria-label={sideLine}>
            {#each pots as pot, i}{#if i > 0}<span class="pot-sep" aria-hidden="true">{" · "}</span>{/if}<span class="pot" data-testid="pot" data-label={pot.label}>{pot.label} <strong>{formatChips(pot.amount)}</strong></span>{/each}
          </p>
        {/if}
      {/if}
    </div>

    {#each view.players as player, i (player.id)}
      {@const slot = slots[i]!}
      {#if player.bet > 0}
        <!-- A new amount is a new pill, so a raise pops it again (CLB-110). -->
        {#key player.bet}
        <span
          class="bet bet-{slot.bet.anchor}"
          class:fx-pop={fxAt(betFxKey(view, player.id, player.bet)) !== null}
          style="left: {px(slot.bet.x)}; top: {px(slot.bet.y)}"
          data-testid="seat-bet"
          data-player={player.id}
        >
          <span class="chip-icon" aria-hidden="true"></span>
          <span class="visually-hidden">{player.nickname} bet </span><span data-testid="bet-amount">{formatChips(player.bet)}</span>
        </span>
        {/key}
      {/if}
    {/each}

    <!-- The last round's bets sliding to the pot: copies of the pills, gone once they land. -->
    {#if sliding}
      {#each sliding.pills as pill (`${sliding.id}:${pill.playerId}`)}
        {@const i = view.players.findIndex((p) => p.id === pill.playerId)}
        {#if i >= 0}
          {@const bet = slots[i]!.bet}
          {@const to = sweepOffset(bet)}
          <span
            class="bet bet-{bet.anchor} fx-sweep"
            style="left: {px(bet.x)}; top: {px(bet.y)}"
            style:--fx-to-x={px(to.x)}
            style:--fx-to-y={px(to.y)}
            aria-hidden="true"
            data-testid="sweep-bet"
            data-player={pill.playerId}
            onanimationend={() => land(sliding.id)}
          >
            <span class="chip-icon"></span><span>{formatChips(pill.amount)}</span>
          </span>
        {/if}
      {/each}
    {/if}

    <!-- The pot flying to each winner (CLB-112): a gold pill per winner, gone once it lands. -->
    {#if flying && moment}
      {#each moment.lines as line (`${view.handNumber}:${line.playerId}`)}
        {@const i = view.players.findIndex((p) => p.id === line.playerId)}
        {#if i >= 0}
          {@const to = potFlyOffset(slots[i]!)}
          <span
            class="bet win-pill fx-fly"
            style="left: {px(POT_POINT.x)}; top: {px(POT_POINT.y)}"
            style:--fx-to-x={px(to.x)}
            style:--fx-to-y={px(to.y)}
            aria-hidden="true"
            data-testid="win-pill"
            data-player={line.playerId}
            onanimationend={() => landWin(view.handNumber)}
          >
            <span class="chip-icon win-chip"></span><span>{formatChips(line.amount)}</span>
          </span>
        {/if}
      {/each}
    {/if}

    {#each view.players as player, i (player.id)}
      {@const slot = slots[i]!}
      {@const turn = view.toAct === player.id}
      {@const status = statusText(player, view)}
      {@const seat = seatDisplay(player, view, display, runOutHole(runOutNow, player.id))}
      <button
        type="button"
        class="seat"
        class:turn
        class:muted={seat.muted}
        class:out={seat.out}
        class:selected={openSeat === player.id}
        class:run-out-dim={runOutDims(runOutNow, player.id)}
        class:fx-dim={runOutLive}
        style="left: {px(slot.x)}; top: {px(slot.y)}"
        aria-label={seatOptionsLabel(player.nickname, player.kicked)}
        aria-describedby="seat-info-{i}"
        aria-disabled={player.kicked ? "true" : undefined}
        aria-expanded={player.kicked ? undefined : openSeat === player.id}
        aria-controls={openSeat === player.id ? "seat-panel" : undefined}
        bind:this={seatButtons[player.id]}
        onclick={() => clickSeat(player)}
        data-testid="seat"
        data-player={player.id}
        data-side={slot.side}
        data-turn={turn}
        data-status={player.status}
        data-connected={player.connected}
        data-kicked={player.kicked}
        data-cards={seat.cards.kind}
        data-run-out-dim={runOutDims(runOutNow, player.id)}
      >
        <span class="seat-cards">
          <!-- A new hand gets new cards, so each hand's effects play from the start (CLB-109). -->
          {#key view.handNumber}
          {#if seat.cards.kind === "faceUp"}
            {@const at = fxAt(`show:${player.id}`)}
            {#each seat.cards.hole as card}
              {@const win = winCardState(moment, card)}
              <span
                class="hole fx-flip"
                class:red={cardIsRed(card)}
                class:fx-flip-in={at !== null}
                class:win-lift={win === "lift"}
                class:win-dim={win === "dim"}
                class:win-fx={win !== null && winLive}
                style:--fx-i={at}
                data-testid="seat-hole-card"
                data-card={cardKey(card)}
                data-win={win}
              >
                <span class="fx-face hole-front"><span>{cardRank(card)}</span><span>{SUIT_SYMBOLS[card.suit]}</span></span>
                <span class="fx-face fx-back back-face" aria-hidden="true"><img src="/logo.png" alt="" /></span>
              </span>
            {/each}
            {#if seat.cards.handName !== null}
              <!-- In a run-out the hand's name comes with the showdown, once the river has flipped. -->
              <span class="cards-banner hand-banner" class:fx-late={winLive && runOutNow !== null} data-testid="seat-hand-name">{seat.cards.handName}</span>
            {/if}
          {:else if seat.cards.kind === "empty"}
            <span class="hole empty" data-testid="seat-empty-card"></span>
            <span class="hole empty" data-testid="seat-empty-card"></span>
          {:else}
            {#each [0, 1] as c}
              {@const at = fxAt(`deal:${player.id}:${c}`)}
              <span
                class="hole back"
                class:fx-deal={at !== null}
                style:--fx-i={at}
                style:--fx-from-x={px(dealer!.x - slot.x)}
                style:--fx-from-y={px(dealer!.y - slot.y)}
                style:--fx-tilt={c === 0 ? "-7deg" : "7deg"}
                data-testid="seat-card-back"><img src="/logo.png" alt="" /></span>
            {/each}
          {/if}
          {/key}
          {#if seat.allInBanner}<span class="cards-banner all-in-banner" data-testid="seat-all-in-banner">ALL IN</span>{/if}
          <span class="badges">
            {#each seatBadges(view, player.id) as badge}
              <span class="badge badge-{badge}" data-testid="badge-{badge}">{badge}</span>
            {/each}
          </span>
        </span>
        <span class="seat-name-row">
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
        </span>
        <span class="seat-chips-wrap">
          <!-- A new second of the warning is a new box, so it nudges again. -->
          {#key turn ? nudge : null}
          <span
            class="seat-chips"
            class:fx-nudge={turn && nudge !== null && !view.paused}
            class:fx-ring={winLive && won.has(player.id)}
            data-testid="seat-chips"
            data-warn={turn && warn}
            data-won={won.has(player.id) ? won.get(player.id) : undefined}
          >
            {#if seat.chips.kind === "amount"}
              <span data-testid="seat-stack" data-held={flying && won.has(player.id)}>{flying && won.has(player.id) ? heldStack(seat.chips.amount, won.get(player.id)!) : seat.chips.amount}</span>
            {:else}
              <span class="chips-label" data-testid="seat-chips-label">{seat.chips.text}</span>
            {/if}
          </span>
          {/key}
          {#if turn && turnLeft !== null}
            <span class="turn-bar" class:warn data-testid="turn-bar" data-warn={warn} aria-hidden="true">
              <span class="turn-bar-fill" data-testid="turn-bar-fill" style:transform="scaleX({turnShare(turnLeft, view.turnMs)})"></span>
            </span>
          {/if}
        </span>
        <!-- The button's name is "Options for NAME"; what the seat shows is read as its description. -->
        <span class="visually-hidden" id="seat-info-{i}">
          {seat.chips.kind === "amount" ? `${seat.chips.amount} chips` : seat.chips.text}{#if status}. <span data-testid="seat-status">{status}</span>{/if}{#if turn}. Their turn{/if}
        </span>
      </button>
    {/each}

    {#if panelPlayer}
      {@const rect = seatPanelRect(slots[view.players.indexOf(panelPlayer)]!)}
      <div
        id="seat-panel"
        class="seat-panel"
        role="group"
        aria-label={seatOptionsLabel(panelPlayer.nickname)}
        style="left: {px(rect.x)}; top: {px(rect.y)}; width: {px(rect.width)}; height: {px(rect.height)}"
        data-testid="seat-panel"
        data-player={panelPlayer.id}
        data-placement={rect.placement}
      >
        <button type="button" class="panel-kick" data-testid="kick" onclick={() => kick(panelPlayer.id)} disabled={!connected}>
          Kick {panelPlayer.nickname}
        </button>
        <button type="button" class="panel-cancel" data-testid="seat-panel-cancel" bind:this={cancelButton} onclick={() => closePanel(true)}>
          Cancel
        </button>
      </div>
    {/if}
  </section>
</main>

<style>
  .game {
    /* One design pixel at 1920x1080. Everything on this screen is a multiple of it, so the whole table
       (bar, oval, cards, seats, bets) keeps the same shape at 1440x900 and nothing can come to overlap. */
    --s: min(calc(100vw / 1920), calc(100vh / 1080));
    position: relative;
    height: 100vh;
    display: flex;
    flex-direction: column;
    align-items: center;
    overflow: hidden;
  }
  .game-bar {
    box-sizing: border-box;
    flex: none;
    width: calc(1920 * var(--s));
    height: calc(64 * var(--s));
    padding: 0 calc(32 * var(--s));
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: calc(24 * var(--s));
    font-size: calc(24 * var(--s));
    color: var(--muted);
    white-space: nowrap;
  }
  .bar-side {
    display: flex;
    align-items: center;
    gap: calc(16 * var(--s));
  }
  .sound-controls {
    display: flex;
    align-items: center;
    gap: calc(10 * var(--s));
  }
  .sound-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: calc(4 * var(--s)) calc(10 * var(--s));
  }
  .sound-btn svg {
    width: calc(24 * var(--s));
    height: calc(24 * var(--s));
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .sound-btn .speaker {
    fill: currentColor;
  }
  .sound-btn[data-muted="true"] {
    color: var(--muted);
  }
  .sound-volume {
    width: calc(140 * var(--s));
    accent-color: var(--pink);
    cursor: pointer;
  }
  .bar-right {
    gap: calc(32 * var(--s));
  }
  .game-bar strong {
    color: var(--cream);
  }
  .hc-btn {
    font: inherit;
    font-size: calc(20 * var(--s));
    font-weight: 700;
    padding: calc(4 * var(--s)) calc(18 * var(--s));
    border-radius: 999px;
    border: calc(2 * var(--s)) solid var(--pink);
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
  .stage {
    /* The table area under the bar: 1920x1016 design px, centred in what is left of the screen. */
    position: relative;
    flex: none;
    width: calc(1920 * var(--s));
    height: calc(1016 * var(--s));
    margin: auto 0;
  }
  .host-error {
    /* In the top-left corner, outside the oval, where no seat ever sits. */
    position: absolute;
    left: calc(32 * var(--s));
    top: calc(8 * var(--s));
    max-width: calc(440 * var(--s));
    min-height: 0;
    margin: 0;
    font-size: calc(20 * var(--s));
  }
  .felt {
    position: absolute;
    box-sizing: border-box;
    border-radius: 50%;
    background: radial-gradient(ellipse at center, #34175a 0%, #22103d 100%);
    border: calc(3 * var(--s)) solid rgb(255 102 196 / 55%);
    box-shadow: 0 0 calc(48 * var(--s)) calc(4 * var(--s)) rgb(255 102 196 / 22%);
  }
  .middle {
    position: absolute;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: calc(8 * var(--s));
  }
  .banner {
    /* Over the community cards, so it never covers a seat or a bet. */
    position: absolute;
    left: 50%;
    top: calc(92 * var(--s));
    transform: translate(-50%, -50%);
    z-index: 3;
    margin: 0;
    padding: calc(8 * var(--s)) calc(36 * var(--s));
    border-radius: calc(16 * var(--s));
    font-weight: 800;
    letter-spacing: 0.1em;
    font-size: calc(32 * var(--s));
    text-align: center;
    white-space: nowrap;
  }
  .paused {
    background: var(--pink);
    color: var(--bg);
    font-size: calc(56 * var(--s));
  }
  /* The all-in run-out's banner (CLB-118), just above the board. */
  .run-out-banner {
    top: calc(-44 * var(--s));
    background: var(--pink);
    color: #1a0b22;
    font-size: calc(34 * var(--s));
    font-weight: 900;
    letter-spacing: 0.18em;
    line-height: 1;
    padding: calc(4 * var(--s)) calc(28 * var(--s));
    box-shadow: 0 0 calc(32 * var(--s)) rgb(255 102 196 / 55%);
  }
  .waiting {
    background: var(--bg-raised);
    border: calc(2 * var(--s)) solid var(--pink);
    letter-spacing: 0;
  }
  .board {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    gap: calc(16 * var(--s));
  }
  .card {
    box-sizing: border-box;
    position: relative;
    width: calc(132 * var(--s));
    height: calc(184 * var(--s));
    color: #1b0b30;
    border-radius: calc(12 * var(--s));
    font-weight: 800;
    line-height: 1;
  }
  .card-front {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    background: var(--cream);
  }
  /* The back of a card that flips face up (board cards, showdown hands): the same look as a seat's card backs. */
  .back-face {
    display: flex;
    align-items: center;
    justify-content: center;
    background: #2a1247;
    border: calc(2 * var(--s)) solid #7a3a9e;
  }
  .back-face img {
    width: 62%;
    opacity: 0.3;
  }
  .card-rank {
    font-size: calc(44 * var(--s));
  }
  .card-suit {
    font-size: calc(76 * var(--s));
  }
  .card.red {
    color: #d6246e;
  }
  .card-slot {
    background: none;
    border: calc(3 * var(--s)) dashed rgb(255 102 196 / 55%);
  }
  .pot-total {
    margin: 0;
    font-size: calc(52 * var(--s));
    font-weight: 900;
    line-height: 1.1;
    letter-spacing: 0.02em;
    color: var(--cream);
  }
  .pot-total strong {
    color: var(--pink);
  }
  .pots {
    margin: 0;
    font-size: calc(22 * var(--s));
    line-height: 1.3;
    color: var(--muted);
    white-space: nowrap;
  }
  .pot-sep {
    white-space: pre;
  }
  .pots strong {
    font-weight: 700;
  }
  .pot-label {
    color: var(--muted);
  }
  .result {
    /* Takes the pot's place under the cards (the pot has been paid out by then): the gold winner
       banner (CLB-112), then each pot's winners. */
    box-sizing: border-box;
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: calc(4 * var(--s));
    font-size: calc(20 * var(--s));
    line-height: 1.3;
    text-align: center;
  }
  .result-details {
    box-sizing: border-box;
    width: 100%;
    padding: calc(4 * var(--s)) calc(16 * var(--s));
    background: rgb(27 11 48 / 85%);
    border: calc(2 * var(--s)) solid var(--pink);
    border-radius: calc(14 * var(--s));
  }
  .win-banner {
    /* Gold, dark text, 28px heavy (CLB-112). One line per winner. */
    position: relative;
    z-index: 2;
    box-sizing: border-box;
    max-width: 100%;
    padding: calc(4 * var(--s)) calc(28 * var(--s));
    border-radius: calc(14 * var(--s));
    background: var(--fx-gold);
    color: #1a0b22;
    font-size: calc(28 * var(--s));
    font-weight: 800;
    line-height: 1.15;
    box-shadow: 0 0 calc(24 * var(--s)) rgb(245 197 66 / 45%);
  }
  .result .win-line {
    margin: 0;
  }
  .bet.win-pill {
    /* The pot on its way to a winner: a gold pill, centred on the pot, above the seats. */
    z-index: 5;
    transform: translate(-50%, -50%);
    background: var(--fx-gold);
    border-color: var(--fx-gold);
    color: #1a0b22;
  }
  .win-chip {
    background:
      radial-gradient(circle, #1a0b22 0 34%, var(--fx-gold) 35% 44%, transparent 45%),
      repeating-conic-gradient(#1a0b22 0 30deg, var(--fx-gold) 30deg 45deg);
    box-shadow: 0 0 0 calc(2 * var(--s)) #1a0b22;
  }
  .result p {
    margin: 0;
  }
  .result-pots {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0 calc(20 * var(--s));
  }
  .result-pot {
    display: flex;
    justify-content: center;
    gap: calc(6 * var(--s));
    min-width: 0;
    max-width: 100%;
  }
  .result-pot .pot-label {
    flex: none;
  }
  .seat {
    /* Sizes are the design's px at 1920x1080, times --s, so the seat scales with the screen.
       It is a button for the host (it opens the seat's panel), so the browser's button look is reset. */
    margin: 0;
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    color: inherit;
    text-align: inherit;
    cursor: pointer;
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
  .seat:focus-visible {
    outline: calc(3 * var(--s)) solid var(--cream);
    outline-offset: calc(6 * var(--s));
    border-radius: calc(12 * var(--s));
  }
  .seat.out {
    opacity: 0.4;
  }
  /* During an all-in run-out (CLB-118) the seats no longer in the hand dim; seen live, they fade down. */
  .seat.run-out-dim {
    opacity: 0.3;
  }
  .seat.run-out-dim.fx-dim {
    transition: opacity var(--fx-allin-banner) ease-out;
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
  .hole.fx-flip-in {
    /* Showdown: the seats' hands flip one after another. */
    --fx-gap: var(--fx-fast);
  }
  .hole-front {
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
  .hole.red .hole-front {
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
    /* Between the seat and the centre; the layout gives the anchor point, the pill grows away from its seat. */
    position: absolute;
    z-index: 1;
    box-sizing: border-box;
    height: calc(40 * var(--s));
    display: flex;
    align-items: center;
    gap: calc(8 * var(--s));
    padding: 0 calc(16 * var(--s)) 0 calc(8 * var(--s));
    border-radius: 999px;
    background: #1a0b22;
    border: calc(2 * var(--s)) solid #3a2856;
    color: var(--cream);
    font-weight: 800;
    font-size: calc(22 * var(--s));
    white-space: nowrap;
  }
  .bet-top {
    transform: translateX(-50%);
  }
  .bet-bottom {
    transform: translate(-50%, -100%);
  }
  .bet-left {
    transform: translateY(-50%);
  }
  .bet-right {
    transform: translate(-100%, -50%);
  }
  .chip-icon {
    /* A pink poker chip: a ring with notches. */
    flex: none;
    width: calc(24 * var(--s));
    height: calc(24 * var(--s));
    border-radius: 50%;
    background:
      radial-gradient(circle, var(--pink) 0 34%, #1a0b22 35% 44%, transparent 45%),
      repeating-conic-gradient(var(--pink) 0 30deg, var(--cream) 30deg 45deg);
    box-shadow: 0 0 0 calc(2 * var(--s)) var(--pink);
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
    /* Weight 800, as in the spec (CLB-106), in the page font, which has real bold faces (CLB-107). */
    font-weight: 800;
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
  .seat-chips-wrap {
    /* The turn bar hangs just under the chips box without changing the seat's size or place. */
    position: relative;
    display: block;
  }
  .turn-bar {
    position: absolute;
    left: 0;
    right: 0;
    top: calc(100% + 6 * var(--s));
    height: 6px;
    border-radius: 3px;
    overflow: hidden;
    background: #3a2856;
  }
  .turn-bar-fill {
    /* Shrinks from the right: scaleX is the share of the turn left (set inline from the server's deadline). */
    position: absolute;
    inset: 0;
    background: var(--cream);
    transform-origin: left center;
  }
  .turn-bar.warn .turn-bar-fill {
    background: var(--fx-warn);
  }
  .seat.turn .seat-chips {
    background: var(--pink);
    border-color: var(--pink);
    color: #1a0b22;
  }
  .seat.turn .chips-label {
    color: #1a0b22;
  }
  .seat.selected .seat-chips {
    /* The seat whose panel is open. */
    border-color: var(--cream);
  }
  .seat-panel {
    /* Just below its seat (above it for the bottom row), placed by seatPanelRect() in gameState.ts. */
    position: absolute;
    z-index: 4;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    gap: calc(10 * var(--s));
    padding: calc(12 * var(--s));
    background: var(--cream);
    border-radius: calc(14 * var(--s));
    box-shadow: 0 calc(8 * var(--s)) calc(24 * var(--s)) rgb(0 0 0 / 45%);
  }
  .seat-panel button {
    box-sizing: border-box;
    height: 100%;
    padding: 0 calc(18 * var(--s));
    border-radius: calc(10 * var(--s));
    font: inherit;
    font-size: calc(22 * var(--s));
    font-weight: 800;
    white-space: nowrap;
    cursor: pointer;
  }
  .seat-panel button:focus-visible {
    outline: calc(3 * var(--s)) solid #1a0b22;
    outline-offset: calc(2 * var(--s));
  }
  .panel-kick {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    border: 0;
    background: #c2185b;
    color: #fff;
  }
  .panel-kick:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .panel-cancel {
    flex: none;
    border: calc(2 * var(--s)) solid #1a0b22;
    background: transparent;
    color: #1a0b22;
  }
  .seat.muted .seat-name,
  .seat.muted .seat-chips,
  .seat.muted .chips-label {
    color: var(--muted);
  }
  /* A kicked seat (CLB-105) has no panel to open. */
  .seat[aria-disabled="true"] {
    cursor: default;
  }
</style>
