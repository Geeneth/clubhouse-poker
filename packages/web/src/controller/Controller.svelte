<script lang="ts">
  import { onMount } from "svelte";
  import type { ClientMessage, GameOverMessage, PlayerAction } from "@clubhouse/server/protocol";
  import Brand from "../lib/Brand.svelte";
  import { ServerClock } from "../lib/clock";
  import FitText from "../lib/FitText.svelte";
  import { connectionStatusText } from "../lib/status";
  import GameOver from "./GameOver.svelte";
  import Hand from "./Hand.svelte";
  import PhoneHeader from "./PhoneHeader.svelte";
  import Spectator from "./Spectator.svelte";
  import {
    RESULT_MS,
    actMessage,
    applyError,
    applyResult,
    applyView,
    clearError,
    clearResult,
    emptyHand,
    phoneFxKeys,
    rebuyMessage,
    standingsFor,
  } from "./handState";
  import { GameConnection } from "../lib/connection";
  import { safeStorage } from "../lib/safeStorage";
  import { initialFx, trackFx } from "../lib/liveFx";
  import { SCREEN_TITLES } from "../screens";
  import {
    RATE_LIMIT_COOLDOWN_MS,
    canSubmit,
    codeFromSearch,
    cooldownOver,
    initialState,
    joinAgain,
    loadMemory,
    reduce,
    saveMemory,
    submitted,
    typed,
  } from "./joinState";

  // Blocked or full storage fails quietly instead of breaking the page (CLB-121).
  const storage = safeStorage();
  // A phone is a player: its connection keeps the player token.
  let connection = new GameConnection({ role: "player" });
  let status = $state(connection.state);
  let stopped = $state(connection.stopped);
  let view = $state(
    initialState(connection.roomCode !== null, codeFromSearch(globalThis.location.search), loadMemory(storage)),
  );

  // The in-hand screen: the latest playerView and what to show from it.
  const clock = new ServerClock();
  let hand = $state(emptyHand);
  // Whether your cards arrived live and flip (CLB-109); a reload's snapshot just appears.
  let fx = $state.raw(initialFx);
  // Set when the night ends: the final standings replace the hand screen.
  let over = $state<GameOverMessage | null>(null);
  let resultTimer: ReturnType<typeof setTimeout> | null = null;

  let pendingJoin: ClientMessage | null = null;
  let cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: Array<() => void> = [];
  let destroyed = false;

  function startConnection() {
    unsubscribe.forEach((off) => off());
    const conn = connection;
    unsubscribe = [
      conn.onState(() => {
        status = conn.state;
        stopped = conn.stopped;
        if (conn.state === "connected" && pendingJoin) {
          const message = pendingJoin;
          pendingJoin = null;
          conn.send(message);
        }
      }),
      conn.onMessage((message) => {
        if (message.type === "joined") {
          saveMemory(storage, { code: message.roomCode, nickname: message.nickname });
        }
        if (message.type === "error" || message.type === "joined") pendingJoin = null;
        if (message.type === "playerView") {
          clock.sync(message.serverNow);
          const result = applyView(hand, message.view);
          hand = result.state;
          if (result.startsTurn) buzz();
        } else if (message.type === "handResult") {
          const before = hand;
          hand = applyResult(hand, message.result);
          if (hand !== before) startResultTimer(message.result.handNumber);
        } else if (message.type === "gameOver") {
          over = message;
        } else if (message.type === "error") {
          hand = applyError(hand, message);
        } else if (message.type === "kicked" || message.type === "replaced") {
          // Kicked or replaced: the connection stops for good and nothing of the game stays on screen.
          hand = emptyHand;
          over = null;
        }
        fx = trackFx(fx, message, hand.view ? phoneFxKeys(hand.view, message.type === "playerView") : null);
        const before = view.rateLimited;
        view = reduce(view, message);
        if (view.rateLimited && !before) startCooldown();
      }),
    ];
    conn.connect();
  }

  function startResultTimer(handNumber: number) {
    if (resultTimer !== null) clearTimeout(resultTimer);
    resultTimer = setTimeout(() => {
      resultTimer = null;
      hand = clearResult(hand, handNumber);
    }, RESULT_MS);
  }

  function startCooldown() {
    if (cooldownTimer !== null) clearTimeout(cooldownTimer);
    cooldownTimer = setTimeout(() => {
      cooldownTimer = null;
      view = cooldownOver(view);
    }, RATE_LIMIT_COOLDOWN_MS);
  }

  /** Open a new connection when the old one has stopped for good (kicked, replaced, rate limited). */
  function ensureConnection() {
    if (connection.state !== "closed" || destroyed) return;
    connection = new GameConnection({ role: "player" });
    status = connection.state;
    stopped = connection.stopped;
    startConnection();
  }

  function submit(event: Event) {
    event.preventDefault();
    const result = submitted(view);
    view = result.state;
    if (!result.send) return;
    const message: ClientMessage = { type: "joinRoom", ...result.send };
    ensureConnection();
    if (!connection.send(message)) pendingJoin = message;
  }

  /** Vibrate (about 200ms) when the turn starts and at 10 seconds left, where the browser allows it (not on iPhones). */
  function buzz() {
    try {
      globalThis.navigator?.vibrate?.(200);
    } catch {
      // Vibration is optional.
    }
  }

  function act(action: PlayerAction) {
    const current = hand.view;
    if (!current) return;
    hand = clearError(hand);
    connection.send(actMessage(current, action));
  }

  function rebuy() {
    hand = clearError(hand);
    connection.send(rebuyMessage());
  }

  function again() {
    hand = emptyHand;
    over = null;
    view = joinAgain(view);
  }

  onMount(() => {
    startConnection();
    return () => {
      destroyed = true;
      if (cooldownTimer !== null) clearTimeout(cooldownTimer);
      if (resultTimer !== null) clearTimeout(resultTimer);
      unsubscribe.forEach((off) => off());
      connection.close();
    };
  });

  const stoppedStatus = $derived(stopped ? "Not connected" : undefined);
  const offline = $derived(status !== "connected");
  const standings = $derived(over ? standingsFor(over, view.me?.playerId ?? null) : null);
  // During a hand (playing or watching after busting) the compact header replaces the big logo and title.
  const inHand = $derived(view.screen === "waiting" && !standings && hand.view !== null);
  const others = $derived((view.lobby?.players ?? []).filter((p) => p.id !== view.me?.playerId));
</script>

{#snippet myName()}
  {#if view.me}
    <p class="my-name" data-testid="phone-name"><FitText text={view.me.nickname} min={14} testid="phone-name-text" /></p>
  {/if}
{/snippet}

{#snippet compactHeader()}
  <PhoneHeader state={status} status={connectionStatusText(status, null, stoppedStatus)} code={view.code} nickname={view.me?.nickname ?? ""} />
{/snippet}

<Brand title={SCREEN_TITLES.controller} kind="phone" state={status} statusOverride={stoppedStatus} header={inHand ? compactHeader : undefined}>
  {#if status === "reconnecting" && (view.screen === "waiting" || view.screen === "resuming")}
    <p class="reconnecting" data-testid="reconnecting-banner" role="status">Connection lost. Reconnecting…</p>
  {/if}
  {#if view.screen === "resuming"}
    <p class="note" data-testid="resuming">Getting your seat back…</p>
  {:else if view.screen === "join"}
    <form class="join" onsubmit={submit} novalidate data-testid="join-form">
      <label for="join-code">Room code</label>
      <input
        id="join-code"
        data-testid="join-code"
        value={view.code}
        oninput={(e) => (view = typed(view, "code", e.currentTarget.value))}
        autocomplete="off"
        autocapitalize="characters"
        autocorrect="off"
        spellcheck="false"
        maxlength="8"
        aria-invalid={view.codeError ? "true" : undefined}
        aria-describedby={view.codeError ? "join-code-error" : undefined}
      />
      {#if view.codeError}<p class="error" id="join-code-error" data-testid="code-error" role="alert">{view.codeError}</p>{/if}

      <label for="join-nickname">Nickname</label>
      <input
        id="join-nickname"
        data-testid="join-nickname"
        value={view.nickname}
        oninput={(e) => (view = typed(view, "nickname", e.currentTarget.value))}
        autocomplete="off"
        spellcheck="false"
        aria-invalid={view.nicknameError ? "true" : undefined}
        aria-describedby={view.nicknameError ? "join-nickname-error" : undefined}
      />
      {#if view.nicknameError}<p class="error" id="join-nickname-error" data-testid="nickname-error" role="alert">{view.nicknameError}</p>{/if}

      {#if view.formError}<p class="error" data-testid="form-error" role="alert">{view.formError}</p>{/if}
      <button type="submit" class="primary" data-testid="join" disabled={!canSubmit(view)}>Join</button>
    </form>
  {:else if view.screen === "waiting" && standings}
    {@render myName()}
    <GameOver {standings} />
  {:else if view.screen === "waiting" && hand.view && hand.view.busted}
    <Spectator {hand} {offline} onRebuy={rebuy} />
  {:else if view.screen === "waiting" && hand.view}
    <Hand {hand} {clock} {fx} {offline} onAct={act} onWarn={buzz} />
  {:else if view.screen === "waiting"}
    <section class="waiting" data-testid="waiting">
      <p class="you">You're in as <strong data-testid="my-name">{view.me?.nickname}</strong></p>
      <p class="note" data-testid="waiting-note">
        {#if view.lobby?.phase === "playing"}The game has started.{:else if view.lobby?.phase === "over"}The night is over.{:else}Waiting for the host to start the game…{/if}
      </p>
      <p class="room">Room <span data-testid="room-code">{view.code}</span></p>
      <h2>Players ({view.lobby?.players.length ?? 1})</h2>
      <ul class="players" data-testid="players">
        <li data-testid="player" class="me"><span class="name">{view.me?.nickname}</span> <span class="tag">you</span></li>
        {#each others as player (player.id)}
          <li data-testid="player" class:away={!player.connected}>
            <span class="name">{player.nickname}</span>
            {#if !player.connected}<span class="tag">reconnecting…</span>{/if}
          </li>
        {/each}
      </ul>
    </section>
  {:else if view.screen === "kicked"}
    <section class="stopped" data-testid="kicked">
      <p class="headline">The host removed you from the game</p>
      <button type="button" class="primary" data-testid="join-again" onclick={again}>Join again</button>
    </section>
  {:else if view.screen === "replaced"}
    <section class="stopped" data-testid="replaced">
      <p class="headline">You opened this seat on another device</p>
    </section>
  {/if}
</Brand>

<style>
  .join,
  .waiting,
  .stopped {
    width: min(100%, 24rem);
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    text-align: left;
  }
  .stopped {
    text-align: center;
    align-items: stretch;
  }
  label {
    color: var(--muted);
    font-size: 0.95rem;
  }
  input {
    min-height: 3rem;
    padding: 0.5rem 0.9rem;
    font: inherit;
    font-size: 1.1rem; /* 16px or more so phones don't zoom in */
    color: var(--cream);
    background: var(--bg-raised);
    border: 2px solid #3a2a5c;
    border-radius: 0.6rem;
  }
  input:focus-visible {
    outline: 2px solid var(--pink);
    border-color: var(--pink);
  }
  input[aria-invalid="true"] {
    border-color: #ff6b6b;
  }
  #join-code {
    letter-spacing: 0.2em;
    text-transform: uppercase;
  }
  .primary {
    min-height: 3rem;
    margin-top: 0.4rem;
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
  .error {
    margin: 0;
    color: #ff8f8f;
    font-size: 0.95rem;
  }
  .reconnecting {
    width: min(100%, 24rem);
    margin: 0 0 0.6rem;
    padding: 0.6rem 0.8rem;
    font-weight: 700;
    text-align: center;
    color: #1a0b2e;
    background: #ffd166;
    border-radius: 0.6rem;
  }
  .note,
  .room {
    margin: 0;
    color: var(--muted);
    text-align: center;
  }
  .my-name {
    width: min(100%, 24rem);
    margin: 0 0 0.2rem;
    font-size: 1.1rem;
    line-height: 1.3;
    font-weight: 700;
    color: var(--pink);
    text-align: center;
  }
  .you {
    margin: 0;
    font-size: 1.2rem;
    text-align: center;
  }
  .headline {
    margin: 0;
    font-size: 1.3rem;
    font-weight: 700;
  }
  h2 {
    font-size: 1.1rem;
    color: var(--pink);
  }
  .players {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }
  .players li {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 2.75rem;
    padding: 0.4rem 0.8rem;
    background: var(--bg-raised);
    border-radius: 0.6rem;
  }
  .players li.me {
    border: 1px solid var(--pink);
  }
  .players li.away {
    opacity: 0.6;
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
