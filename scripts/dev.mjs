// `pnpm dev`: start the game server and the Vite dev server together. Vite proxies /ws to the game
// server, so open http://localhost:5173/ (table) and http://localhost:5173/play/ (phone).
import { spawn } from "node:child_process";

const children = [
  spawn("pnpm", ["--filter", "@clubhouse/server", "start"], { stdio: "inherit" }),
  spawn("pnpm", ["--filter", "@clubhouse/web", "dev"], { stdio: "inherit" }),
];

let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => process.exit(code), 200);
}
for (const child of children) child.on("exit", (code) => stop(code ?? 1));
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
