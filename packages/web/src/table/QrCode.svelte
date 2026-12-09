<script lang="ts">
  // A QR code drawn as one SVG path (no HTML injection), on a white square with the quiet zone QR
  // readers need. Small client-side library: qrcode-generator.
  import qrcode from "qrcode-generator";

  let { value, label }: { value: string; label: string } = $props();

  const code = $derived.by(() => {
    const qr = qrcode(0, "M");
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    let path = "";
    for (let row = 0; row < count; row++) {
      for (let col = 0; col < count; col++) {
        if (qr.isDark(row, col)) path += `M${col} ${row}h1v1h-1z`;
      }
    }
    return { count, path };
  });
  const margin = 4;
</script>

<svg
  class="qr"
  role="img"
  aria-label={label}
  viewBox="{-margin} {-margin} {code.count + margin * 2} {code.count + margin * 2}"
  shape-rendering="crispEdges"
>
  <rect x={-margin} y={-margin} width={code.count + margin * 2} height={code.count + margin * 2} fill="#fff" />
  <path d={code.path} fill="#0b0714" />
</svg>
