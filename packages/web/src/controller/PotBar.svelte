<script lang="ts">
  // The gold pot bar (CLB-100): "POT" on the left, the amount in gold on the right.
  let { amount }: { amount: number } = $props();
</script>

<div class="pot-bar" data-testid="pot-bar">
  <span class="label">POT</span>
  <strong class="amount" data-testid="pot">{amount}</strong>
</div>

<style>
  .pot-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    height: 68px;
    padding: 0 20px;
    background: #17102a;
    border: 1px solid #e8b931;
    border-radius: 14px;
  }
  .label {
    font-size: 14px;
    font-weight: 700;
    letter-spacing: 0.18em;
    color: var(--muted);
  }
  .amount {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 36px;
    font-weight: 700;
    line-height: 1;
    color: #f5c542;
    font-variant-numeric: tabular-nums;
  }
</style>
