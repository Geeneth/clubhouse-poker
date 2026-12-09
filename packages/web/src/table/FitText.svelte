<script lang="ts">
  // One line of text (a nickname, or a line that has nicknames in it) that shrinks to fit its box, down to a
  // readable minimum, and is only then cut off with "…". No tooltips: the table is a TV, nobody hovers.
  import { fit } from "./fitText";

  let { text, min = 14, testid, class: className = "" }: { text: string; min?: number; testid?: string; class?: string } = $props();
</script>

<span class="fit-text {className}" data-testid={testid} use:fit={{ min, text }}>{text}</span>

<style>
  .fit-text {
    display: block;
    max-width: 100%;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
