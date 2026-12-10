// "Shrink to fit, then cut off": a one-line piece of text that first gets smaller (down to a readable
// minimum) so a long name fits its box, and only then is cut off with "…" (plain CSS, see FitText.svelte).

/** The font size (px) that makes `needed` px of text fit `available` px, never below `min` and never above `base`. */
export function fitFontSize(base: number, needed: number, available: number, min: number): number {
  if (!(base > 0) || !(needed > 0) || !(available > 0) || needed <= available) return base;
  const floor = Math.min(base, min);
  return Math.max(floor, Math.floor((base * available) / needed * 100) / 100);
}

export interface FitOptions {
  /** The smallest readable size in px. Below this the text is cut off with an ellipsis instead. */
  min: number;
  /** The text being shown; passing it makes the action refit when it changes. */
  text: string;
}

/** Svelte action: refit the element's font size whenever its text or its width changes. */
export function fit(node: HTMLElement, options: FitOptions) {
  let min = options.min;
  const refit = () => {
    node.style.fontSize = "";
    const base = parseFloat(getComputedStyle(node).fontSize);
    let size = fitFontSize(base, node.scrollWidth, node.clientWidth, min);
    if (size < base) node.style.fontSize = `${size}px`;
    // Text width isn't exactly proportional to font size (hinting, emoji fonts, rounding), so step down until it fits.
    const floor = Math.min(base, min);
    while (node.scrollWidth > node.clientWidth && size > floor) {
      size = Math.max(floor, size - 0.5);
      node.style.fontSize = `${size}px`;
    }
  };
  refit();
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(refit);
  observer?.observe(node);
  if (node.parentElement) observer?.observe(node.parentElement);
  // A web font that arrives after the first fit changes the text's width without changing any box, so refit then too.
  let gone = false;
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  fonts?.ready.then(() => !gone && refit());
  fonts?.addEventListener?.("loadingdone", refit);
  return {
    update(next: FitOptions) {
      min = next.min;
      refit();
    },
    destroy() {
      gone = true;
      fonts?.removeEventListener?.("loadingdone", refit);
      observer?.disconnect();
    },
  };
}
