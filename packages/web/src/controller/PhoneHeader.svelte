<script lang="ts">
  // The phone's compact header during a hand (CLB-100): the club logo, the connection state with the
  // room code, and the player's own nickname on the right (cut off with … past 140px).
  import type { ConnectionState } from "../lib/connection";

  let {
    state,
    status,
    code,
    nickname,
  }: { state: ConnectionState; /** For example "Connected". */ status: string; code: string; nickname: string } = $props();
</script>

<header class="phone-header" data-testid="phone-header">
  <span class="logo"><img src="/logo.png" alt="" /></span>
  <p class="status" data-testid="connection-status" data-state={state}>
    {status}{#if code}{" · "}<strong data-testid="header-room-code">{code}</strong>{/if}
  </p>
  <p class="name" data-testid="phone-name"><span data-testid="phone-name-text">{nickname}</span></p>
</header>

<style>
  .phone-header {
    display: flex;
    align-items: center;
    gap: 10px;
    height: 40px;
  }
  .logo {
    flex: none;
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border-radius: 10px;
    background: var(--bg-raised);
    border: 1px solid #3a2856;
    overflow: hidden;
  }
  .logo img {
    width: 28px;
    height: 28px;
    object-fit: contain;
  }
  .status {
    flex: 1;
    min-width: 0;
    margin: 0;
    font-size: 14px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .status strong {
    font-weight: 700;
    color: var(--cream);
  }
  .name {
    flex: none;
    max-width: 140px;
    margin: 0 0 0 auto;
    font-size: 17px;
    font-weight: 700;
    color: var(--pink);
  }
  .name span {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
