<script lang="ts">
  // The result of the hand that just ended: who won, and what this player won or lost.
  import type { ResultSummary } from "./handState";

  let { result }: { result: ResultSummary } = $props();
</script>

<div class="result" data-testid="hand-result" data-hand={result.handNumber} role="status">
  <p class="winners" data-testid="hand-result-winners">{result.winners}</p>
  {#if result.mine}
    <p class="mine {result.mine.outcome}" data-testid="hand-result-mine" data-outcome={result.mine.outcome}>{result.mine.text}</p>
  {/if}
</div>

<style>
  .result {
    padding: 0.6rem 0.8rem;
    background: var(--bg-raised);
    border: 2px solid var(--pink);
    border-radius: 0.6rem;
    overflow-wrap: anywhere;
  }
  p {
    margin: 0;
  }
  .winners {
    color: var(--muted);
  }
  .mine {
    font-size: 1.4rem;
    font-weight: 700;
  }
  .won {
    color: #7dffb2;
  }
  .lost {
    color: #ff8f8f;
  }
  .even {
    color: var(--cream);
  }
</style>
