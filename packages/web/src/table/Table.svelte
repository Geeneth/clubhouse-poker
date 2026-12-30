<script lang="ts">
  import { onMount } from "svelte";
  import Brand from "../lib/Brand.svelte";
  import { GameConnection, clearSession } from "../lib/connection";
  import { safeStorage } from "../lib/safeStorage";
  import { ServerClock } from "../lib/clock";
  import { initialFx, liveIndex, trackFx } from "../lib/liveFx";
  import { runOutFor, trackRunOut } from "./runOut";
  import { initialBetFx, trackBets } from "./betFx";
  import Game from "./Game.svelte";
  import GameOver from "./GameOver.svelte";
  import { SCREEN_TITLES } from "../screens";
  import Lobby from "./Lobby.svelte";
  import { tableFxKeys, turnMsLeft } from "./gameState";
  import { SoundBoard, type SoundSettings } from "../lib/audio";
  import { loadSoundSettings, saveSoundSettings } from "../lib/soundSettings";
  import { newLiveKeys, shouldTick, soundCues, tickSecond, trackHandEnd, type HandEnd, type SoundTimings } from "./sound";
  import { initialState, reduce, sentHostAction, sentSetting, type SettingField } from "./lobbyState";
  import type { BlindSpeed } from "@clubhouse/server/protocol";

  // The table screen is the host: its connection keeps the host token and rejoins the room on reload.
  const connection = new GameConnection({ role: "host" });
  let status = $state(connection.state);
  let stopped = $state(connection.stopped);
  let view = $state(initialState(connection.roomCode !== null));
  let creating = $state(false);
  const clock = new ServerClock();
  // Which cards arrived live and get their effect (CLB-109); a reload's snapshot just appears.
  let fx = $state.raw(initialFx);
  // Bets sliding to the pot when a betting round ends (CLB-110); a reload's snapshot doesn't replay it.
  let bets = $state.raw(initialBetFx);
  // This hand's all-in run-out (CLB-118): its hands stay face up through the river, which comes without it.
  let runOut = $state.raw<ReturnType<typeof trackRunOut>>(null);
  // How the current hand ended, until its result says whether the last action was a call or a raise (CLB-130).
  let handEnd: HandEnd | null = null;

  // Sound on the TV (CLB-114). Silent until the host's first click (browsers block sound before one).
  const savedSound = loadSoundSettings();
  let sound = $state<SoundSettings>(savedSound);
  const board = new SoundBoard({ settings: savedSound });
  function setSound(next: SoundSettings) {
    sound = next;
    board.setSettings(next);
    saveSoundSettings(next);
  }
  const unlockSound = () => board.unlock();
  /** An effect's length from brand.css in ms (0 under reduced motion), so each sound lands with its effect. */
  function cssMs(name: string, fallback: number): number {
    try {
      const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      const n = parseFloat(value);
      if (!Number.isFinite(n)) return fallback;
      return value.endsWith("ms") ? n : n * 1000;
    } catch {
      return fallback;
    }
  }
  const timings = (): SoundTimings => ({
    card: cssMs("--fx-card", 400),
    dealGap: cssMs("--fx-deal-gap", 200),
    flopGap: cssMs("--fx-flop-gap", 400),
    fast: cssMs("--fx-fast", 250),
    sweep: cssMs("--fx-sweep", 600),
    winLift: cssMs("--fx-win-lift", 300),
    runOutCard: cssMs("--fx-runout-card", 1000),
    runOutFlip: cssMs("--fx-runout-flip", 700),
    runOutGap: cssMs("--fx-runout-gap", 150),
  });
  // The last 5 seconds of a turn tick once a second, from the server's deadline (silent while paused).
  let lastTick: number | null = null;
  onMount(() => {
    const id = setInterval(() => {
      const game = view.screen === "game" ? view.game : null;
      const second = game ? tickSecond(turnMsLeft(game, (d) => clock.timeLeft(d)), game.paused) : null;
      if (shouldTick(lastTick, second)) board.play("tick");
      lastTick = second;
    }, 100);
    return () => clearInterval(id);
  });

  onMount(() => {
    const offState = connection.onState(() => {
      status = connection.state;
      stopped = connection.stopped;
    });
    const offMessage = connection.onMessage((message) => {
      if (message.type === "tableView") clock.sync(message.serverNow);
      const fxBefore = fx, betsBefore = bets, handEndBefore = handEnd;
      view = reduce(view, message);
      fx = trackFx(fx, message, view.game ? tableFxKeys(view.game, view.result, message.type === "tableView") : null);
      bets = trackBets(bets, message, view.game);
      handEnd = trackHandEnd(handEnd, message, betsBefore.prev, message.type === "tableView" ? view.game : null);
      if (message.type === "tableView") runOut = trackRunOut(runOut, view.game);
      const game = view.game;
      const inRunOut = game !== null && runOutFor(runOut, game.handNumber) !== null;
      for (const cue of soundCues({
        prev: betsBefore.prev,
        next: message.type === "tableView" ? view.game : null,
        live: newLiveKeys(fxBefore, fx),
        sweepStarted: bets.sweep !== null && bets.sweep !== betsBefore.sweep,
        runOut: inRunOut,
        runOutRiver: inRunOut && game ? liveIndex(fx, game.handNumber, `board:${game.board.length - 1}`) : null,
        result: message.type === "handResult" ? message.result : null,
        handEnd: handEndBefore,
        timings: timings(),
      })) board.play(cue.sound, cue.delayMs, cue.durationMs);
      if (message.type === "error" || message.type === "roomCreated") creating = false;
    });
    connection.connect();
    return () => {
      offState();
      offMessage();
      connection.close();
    };
  });

  function createRoom() {
    creating = connection.send({ type: "createRoom" });
  }
  function setSetting(field: SettingField, value: number | BlindSpeed) {
    view = sentSetting(view, field);
    connection.send({ type: "updateSettings", settings: { [field]: value } });
  }
  function hostAction(message: { type: "pause" } | { type: "resume" } | { type: "endNight" } | { type: "kickPlayer"; playerId: string }) {
    view = sentHostAction(view);
    connection.send(message);
  }
  function newNight() {
    const code = view.roomCode ?? connection.roomCode;
    if (code) clearSession(safeStorage(), "host", code);
    location.reload();
  }
  const live = $derived(status === "connected");
</script>

<!-- Any click or key on the TV starts the audio (creating the room or starting the game counts). -->
<svelte:window onclickcapture={unlockSound} onkeydowncapture={unlockSound} />

{#if stopped}
  <Brand title={SCREEN_TITLES.table} kind="table" state={status} {stopped} />
{:else if view.screen === "lobby"}
  <Lobby
    {view}
    connected={live}
    onSetting={setSetting}
    onKick={(playerId) => connection.send({ type: "kickPlayer", playerId })}
    onStart={() => connection.send({ type: "startGame" })}
  />
  {#if !live}
    <p class="conn-banner" role="status" data-testid="connection-status" data-state={status}>Reconnecting…</p>
  {/if}
{:else if view.screen === "game"}
  {#if view.game}
    <Game view={view.game} result={view.result} roomCode={view.roomCode ?? ""}
      {fx}
      {runOut}
      sweep={bets.sweep}
      {clock}
      connected={live}
      hostError={view.hostError}
      onPause={() => hostAction({ type: "pause" })}
      onResume={() => hostAction({ type: "resume" })}
      onKick={(playerId) => hostAction({ type: "kickPlayer", playerId })}
      onEndNight={() => hostAction({ type: "endNight" })}
      {sound}
      onSound={setSound}
    />
  {:else}
    <Brand title="Game in progress" kind="table" state={status}>
      <p class="muted">Room {view.roomCode}</p>
    </Brand>
  {/if}
{:else if view.screen === "over"}
  <GameOver over={view.gameOver} state={status}>
    <button type="button" class="start" data-testid="new-night" onclick={newNight}>Start a new night</button>
  </GameOver>
{:else if view.screen === "resuming"}
  <Brand title={SCREEN_TITLES.table} kind="table" state={status}>
    <p class="muted" data-testid="resuming">Rejoining your room…</p>
  </Brand>
{:else}
  <Brand title={SCREEN_TITLES.table} kind="table" state={status}>
    <button type="button" class="start" data-testid="create-room" onclick={createRoom} disabled={!live || creating}>
      Create room
    </button>
    {#if view.createError}<p class="error" role="alert" data-testid="create-error">{view.createError}</p>{/if}
  </Brand>
{/if}
