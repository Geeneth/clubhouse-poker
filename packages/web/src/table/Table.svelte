<script lang="ts">
  import { onMount } from "svelte";
  import Brand from "../lib/Brand.svelte";
  import { GameConnection } from "../lib/connection";
  import { SCREEN_TITLES } from "../screens";

  // The table screen is the host: its connection keeps the host token.
  const connection = new GameConnection({ role: "host" });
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

<Brand title={SCREEN_TITLES.table} kind="table" state={status} {stopped} />
