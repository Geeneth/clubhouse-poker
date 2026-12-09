<script lang="ts">
  import { onMount } from "svelte";
  import Brand from "../lib/Brand.svelte";
  import { GameConnection } from "../lib/connection";
  import { SCREEN_TITLES } from "../screens";

  // A phone is a player: its connection keeps the player token.
  const connection = new GameConnection({ role: "player" });
  let status = $state(connection.state);
  let stopped = $state(connection.stopped);

  onMount(() => {
    const off = connection.onState(() => {
      status = connection.state;
      stopped = connection.stopped;
    });
    connection.connect();
    return () => {
      off();
      connection.close();
    };
  });
</script>

<Brand title={SCREEN_TITLES.controller} kind="phone" state={status} {stopped} />
