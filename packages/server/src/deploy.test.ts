// CLB-93: the deploy check. Builds the web app, then starts the server the way Render does
// (`pnpm start` runs this same entry) with only PORT and TRUST_PROXY=true set, and checks /healthz,
// both pages, the cache headers and a WebSocket connection.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import { WebSocket } from "ws";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = join(packageDir, "..", "..");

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

let child: ChildProcess | undefined;
let base = "";
let port = 0;

beforeAll(async () => {
  execFileSync("pnpm", ["build"], { cwd: repoDir, stdio: "pipe" });
  const require = createRequire(join(packageDir, "package.json"));
  const cli = join(dirname(require.resolve("vite-node/package.json")), "vite-node.mjs");
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), TRUST_PROXY: "true" };
  delete env.STATIC_DIR;
  const proc = spawn(process.execPath, [cli, "src/main.ts"], { cwd: packageDir, env, stdio: ["ignore", "pipe", "pipe"] });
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
}, 120_000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child!.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  }
});

test("/healthz answers 200 with a tiny body and no game data", async () => {
  const res = await fetch(`${base}/healthz`);
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text.length).toBeLessThan(50);
  expect(JSON.parse(text)).toEqual({ status: "ok" });
});

test("serves the table page and the phone page, HTML uncached", async () => {
  for (const path of ["/", "/play/"]) {
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(await res.text()).toContain("<html");
  }
});

test("hashed assets are cached for a year", async () => {
  const html = await (await fetch(`${base}/`)).text();
  const asset = /(?:src|href)="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
  expect(asset).toBeDefined();
  const res = await fetch(`${base}${asset}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
});

test("accepts a WebSocket connection at /ws, also through a proxy header", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { "x-forwarded-for": "203.0.113.7" } });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.close();
});

test("listens on all interfaces", async () => {
  // 127.0.0.1 works for both a wildcard and a loopback-only bind, so also check the
  // machine's non-loopback address when it has one.
  const { networkInterfaces } = await import("node:os");
  const external = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === "IPv4" && !i.internal);
  if (!external) return;
  const res = await fetch(`http://${external.address}:${port}/healthz`);
  expect(res.status).toBe(200);
});
