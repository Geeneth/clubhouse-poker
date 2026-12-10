<script lang="ts">
  // The host's lobby: room code, QR code, players, kick, settings and Start.
  import type { BlindSpeed, LobbySettings } from "@clubhouse/server/protocol";
  import QrCode from "./QrCode.svelte";
  import {
    MAX_PLAYERS,
    canStart,
    joinUrl,
    startHint,
    type SettingField,
    type TableState,
  } from "./lobbyState";

  let {
    view,
    connected,
    onSetting,
    onKick,
    onStart,
  }: {
    view: TableState;
    connected: boolean;
    onSetting: (field: SettingField, value: number | BlindSpeed) => void;
    onKick: (playerId: string) => void;
    onStart: () => void;
  } = $props();

  const lobby = $derived(view.lobby);
  const roomCode = $derived(view.roomCode ?? lobby?.roomCode ?? "");
  const url = $derived(joinUrl(location.origin, roomCode));
  const players = $derived(lobby?.players ?? []);
  const hint = $derived(startHint(lobby));

  // What's typed in the fields. A field the host is editing is never overwritten by a lobby update.
  let draft = $state<{ startingStack: string; turnTimerSeconds: string }>({ startingStack: "", turnTimerSeconds: "" });
  const dirty = new Set<SettingField>();
  let localErrors = $state<Partial<Record<SettingField, string>>>({});

  $effect(() => {
    const s = lobby?.settings;
    if (!s) return;
    if (!dirty.has("startingStack") && !view.settingErrors.startingStack) draft.startingStack = String(s.startingStack);
    if (!dirty.has("turnTimerSeconds") && !view.settingErrors.turnTimerSeconds) draft.turnTimerSeconds = String(s.turnTimerSeconds);
  });

  function commit(field: "startingStack" | "turnTimerSeconds") {
    dirty.delete(field);
    const text = draft[field].trim();
    if (!/^\d+$/.test(text)) {
      localErrors[field] = "Enter a whole number.";
      return;
    }
    delete localErrors[field];
    if (lobby && Number(text) === lobby.settings[field]) return;
    onSetting(field, Number(text));
  }
  function edit(field: "startingStack" | "turnTimerSeconds") {
    dirty.add(field);
    delete localErrors[field];
  }
  const fieldError = (f: SettingField) => localErrors[f] ?? view.settingErrors[f] ?? null;

  const speeds: { value: BlindSpeed; label: string; hint: string }[] = [
    { value: "slow", label: "Slow", hint: "doubles every 20 min" },
    { value: "normal", label: "Normal", hint: "doubles every 15 min" },
    { value: "fast", label: "Fast", hint: "doubles every 10 min" },
  ];

  // Kick needs a second tap on the same button; it backs out by itself after a few seconds.
  let confirming = $state<string | null>(null);
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;
  function kick(id: string) {
    clearTimeout(confirmTimer);
    if (confirming === id) {
      confirming = null;
      onKick(id);
      return;
    }
    confirming = id;
    confirmTimer = setTimeout(() => (confirming = null), 4000);
  }
  $effect(() => {
    if (confirming && !players.some((p) => p.id === confirming)) confirming = null;
  });
</script>

<main class="lobby" data-testid="lobby">
  <header class="lobby-join">
    <img class="lobby-logo" src="/logo.png" alt="Clubhouse Poker logo" />
    <p class="lobby-label">Join at this address with the code</p>
    <p class="room-code" data-testid="room-code" aria-label="Room code {roomCode}">{roomCode}</p>
    <QrCode value={url} label="QR code to join room {roomCode}" />
    <p class="lobby-url" data-testid="join-url">{url}</p>
  </header>

  <section class="lobby-players" aria-label="Players">
    <h2>Players <span class="count" data-testid="player-count">{players.length}/{MAX_PLAYERS}</span></h2>
    {#if players.length === 0}
      <p class="muted">Nobody yet. Scan the code to join.</p>
    {/if}
    <ol class="players">
      {#each players as player (player.id)}
        <li class="player" class:away={!player.connected} data-testid="player" data-connected={player.connected}>
          <span class="player-name" data-testid="player-name">{player.nickname}</span>
          {#if !player.connected}
            <span class="away-badge" data-testid="away">Phone disconnected</span>
          {/if}
          <button
            type="button"
            class="kick"
            class:confirm={confirming === player.id}
            data-testid="kick"
            onclick={() => kick(player.id)}
            disabled={!connected}
          >
            {confirming === player.id ? "Tap again to kick" : "Kick"}
          </button>
        </li>
      {/each}
    </ol>
    {#if view.kickError}<p class="error" role="alert" data-testid="kick-error">{view.kickError}</p>{/if}
  </section>

  <section class="lobby-settings" aria-label="Settings">
    <h2>Settings</h2>
    <div class="field">
      <label for="stack">Starting stack</label>
      <input
        id="stack"
        data-testid="setting-stack"
        inputmode="numeric"
        bind:value={draft.startingStack}
        oninput={() => edit("startingStack")}
        onchange={() => commit("startingStack")}
        onblur={() => dirty.has("startingStack") && commit("startingStack")}
        aria-invalid={fieldError("startingStack") ? "true" : undefined}
        aria-describedby="stack-error"
      />
      <p class="error" id="stack-error" role="alert" data-testid="error-stack">{fieldError("startingStack") ?? ""}</p>
    </div>
    <div class="field">
      <span class="label" id="speed-label">Blind speed</span>
      <div class="speeds" role="radiogroup" aria-labelledby="speed-label">
        {#each speeds as speed}
          <button
            type="button"
            role="radio"
            aria-checked={lobby?.settings.blindSpeed === speed.value}
            class:selected={lobby?.settings.blindSpeed === speed.value}
            data-testid="speed-{speed.value}"
            onclick={() => onSetting("blindSpeed", speed.value)}
          >
            <strong>{speed.label}</strong>
            <small>{speed.hint}</small>
          </button>
        {/each}
      </div>
      <p class="error" role="alert" data-testid="error-speed">{fieldError("blindSpeed") ?? ""}</p>
    </div>
    <div class="field">
      <label for="timer">Turn timer (seconds)</label>
      <input
        id="timer"
        data-testid="setting-timer"
        inputmode="numeric"
        bind:value={draft.turnTimerSeconds}
        oninput={() => edit("turnTimerSeconds")}
        onchange={() => commit("turnTimerSeconds")}
        onblur={() => dirty.has("turnTimerSeconds") && commit("turnTimerSeconds")}
        aria-invalid={fieldError("turnTimerSeconds") ? "true" : undefined}
        aria-describedby="timer-error"
      />
      <p class="error" id="timer-error" role="alert" data-testid="error-timer">{fieldError("turnTimerSeconds") ?? ""}</p>
    </div>

    <button
      type="button"
      class="start"
      data-testid="start"
      onclick={onStart}
      disabled={!connected || !canStart(lobby)}
    >
      Start game
    </button>
    {#if view.startError}
      <p class="error" role="alert" data-testid="start-error">{view.startError}</p>
    {:else if hint}
      <p class="muted" data-testid="start-hint">{hint}</p>
    {/if}
  </section>
</main>
