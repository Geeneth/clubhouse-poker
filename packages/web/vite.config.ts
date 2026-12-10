import { resolve } from "node:path";
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

// Where `pnpm dev` finds the game server (it starts on this port too).
const serverPort = Number(process.env.PORT ?? 3000);

// Two entry pages so phones never download table-only code:
// "/" is the table screen, "/play/" is the phone controller.
export default defineConfig({
  plugins: [svelte()],
  // The brand folder is served at the root, so /logo.png is the logo and the favicon.
  publicDir: resolve(__dirname, "../../assets/brand"),
  server: {
    host: "0.0.0.0",
    proxy: { "/ws": { target: `http://127.0.0.1:${serverPort}`, ws: true } },
  },
  build: {
    rollupOptions: {
      input: {
        table: resolve(__dirname, "index.html"),
        play: resolve(__dirname, "play/index.html"),
      },
    },
  },
});
