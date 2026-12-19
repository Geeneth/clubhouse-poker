<script lang="ts">
  // One of the Chips / To Call boxes (CLB-100): label on the left, number on the right. A long number
  // shrinks to fit rather than overflowing the box.
  import FitText from "../lib/FitText.svelte";

  let {
    label,
    value,
    testid,
    compact = false,
  }: { label: string; value: number; testid: string; /** Your own turn (CLB-101): 56px tall, number at 28px. */ compact?: boolean } = $props();
</script>

<div class="stat-box" class:compact data-testid="{testid}-box">
  <span class="label">{label}</span>
  <strong class="value"><FitText text={String(value)} min={16} {testid} /></strong>
</div>

<style>
  .stat-box {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    height: 64px;
    padding: 0 14px;
    background: #17102a;
    border: 1px solid #3a2856;
    border-radius: 14px;
  }
  .stat-box.compact {
    height: 56px;
  }
  .stat-box.compact .value {
    font-size: 28px;
  }
  .label {
    flex: none;
    font-size: 13px;
    font-weight: 700;
    color: var(--muted);
    white-space: nowrap;
  }
  .value {
    flex: 1;
    min-width: 0;
    text-align: right;
    font-size: 30px;
    font-weight: 700;
    line-height: 1;
    color: var(--cream);
    font-variant-numeric: tabular-nums;
  }
</style>
