<script lang="ts">
  import { onMount } from "svelte";
  import Brand from "../lib/Brand.svelte";
  import { GameConnection, clearSession } from "../lib/connection";
  import { ServerClock } from "../lib/clock";
  import { initialFx, trackFx } from "../lib/liveFx";
  import { initialBetFx, trackBets } from "./betFx";
  import Game from "./Game.svelte";
  import GameOver from "./GameOver.svelte";
  import { SCREEN_TITLES } from "../screens";
  import Lobby from "./Lobby.svelte";
  import { tableFxKeys } from "./gameState";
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

  onMount(() => {
    const offState = connection.onState(() => {
      status = connection.state;
      stopped = connection.stopped;
    });
    const offMessage = connection.onMessage((message) => {
      if (message.type === "tableView") clock.sync(message.serverNow);
      view = reduce(view, message);
      fx = trackFx(fx, message, view.game ? tableFxKeys(view.game, view.result, message.type === "tableView") : null);
      bets = trackBets(bets, message, view.game);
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
    if (code) clearSession(localStorage, "host", code);
    location.reload();
  }
  const live = $derived(status === "connected");
</script>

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
      sweep={bets.sweep}
      {clock}
      connected={live}
      hostError={view.hostError}
      onPause={() => hostAction({ type: "pause" })}
      onResume={() => hostAction({ type: "resume" })}
      onKick={(playerId) => hostAction({ type: "kickPlayer", playerId })}
      onEndNight={() => hostAction({ type: "endNight" })}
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
