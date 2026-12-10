// Launches the server the way `pnpm start` does (the package's "start" script, run as a child
// process with PORT set), then checks GET /health and the WebSocket endpoint, and stops it.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { WebSocket } from "ws";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Ask the OS for a free port, then release it so the child can take it. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** The start script's command split into the bin name and its arguments. */
function startScript(): { bin: string; args: string[] } {
  const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const [bin, ...args] = pkg.scripts.start!.trim().split(/\s+/);
  return { bin: bin!, args };
}

let child: ChildProcess | undefined;

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child!.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  }
  child = undefined;
});

test("the start script launches the server on PORT with /health and the WebSocket endpoint", async () => {
  const { bin, args } = startScript();
  expect(bin).toBe("vite-node");
  // Run vite-node's CLI with this Node directly (not through a shell wrapper), so SIGTERM reaches it.
  const require = createRequire(join(packageDir, "package.json"));
  const pkgJson = require.resolve("vite-node/package.json");
  const cli = join(dirname(pkgJson), "vite-node.mjs");

  const port = await freePort();
  const proc = spawn(process.execPath, [cli, ...args], {
    cwd: packageDir,
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = proc;

  let output = "";
  await new Promise<void>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(`listening on port ${port}`)) resolve();
    };
    proc.stdout!.on("data", onData);
    proc.stderr!.on("data", onData);
    proc.once("exit", (code) => reject(new Error(`server exited early (${code}):\n${output}`)));
  });

  const health = await fetch(`http://127.0.0.1:${port}/health`);
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({ status: "ok" });

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.close();

  // SIGTERM shuts it down cleanly.
  const exitCode = new Promise<number | null>((resolve) => proc.once("exit", (code) => resolve(code)));
  proc.kill("SIGTERM");
  expect(await exitCode).toBe(0);
}, 30_000);
