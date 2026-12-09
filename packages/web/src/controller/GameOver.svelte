<script lang="ts">
  // The night is over: the final standings, with this player's own place highlighted.
  import { ordinal, type Standings } from "./handState";

  let { standings }: { standings: Standings } = $props();
</script>

<section class="over" data-testid="game-over">
  <h2 data-testid="over-headline">{standings.headline}</h2>
  {#if standings.subline}<p class="sub" data-testid="over-subline">{standings.subline}</p>{/if}
  <ol class="rows" data-testid="standings">
    {#each standings.rows as row (row.standing.playerId)}
      <li data-testid="standing" class:me={row.mine} aria-current={row.mine ? "true" : undefined}>
        <span class="place">{ordinal(row.standing.place)}</span>
        <span class="name">{row.standing.nickname}{#if row.mine}<span class="tag" data-testid="standing-me"> (you)</span>{/if}</span>
        {#if row.standing.kicked}<span class="tag">removed</span>{:else}<span class="chips">{row.standing.chips}</span>{/if}
      </li>
    {/each}
  </ol>
</section>

<style>
  .over {
    width: min(100%, 24rem);
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    text-align: center;
  }
  h2 {
    margin: 0;
    font-size: 1.8rem;
    color: var(--pink);
  }
  .sub {
    margin: 0;
    color: var(--muted);
  }
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    text-align: left;
  }
  .rows li {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    min-height: 2.75rem;
    padding: 0.4rem 0.8rem;
    background: var(--bg-raised);
    border: 2px solid transparent;
    border-radius: 0.6rem;
  }
  .rows li.me {
    border-color: var(--pink);
    background: #3a1030;
    font-weight: 700;
  }
  .place {
    min-width: 2.6rem;
    color: var(--pink);
    font-weight: 700;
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
    font-weight: 400;
  }
  .chips {
    font-variant-numeric: tabular-nums;
  }
</style>
