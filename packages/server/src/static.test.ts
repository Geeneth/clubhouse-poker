import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { startServer, type RunningServer } from "./server";
import { resolveStaticPath } from "./static";

let server: RunningServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

function makeSite(): string {
  const root = mkdtempSync(join(tmpdir(), "static-"));
  mkdirSync(join(root, "play"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "index.html"), "<h1>table</h1>");
  writeFileSync(join(root, "play", "index.html"), "<h1>phone</h1>");
  writeFileSync(join(root, "assets", "a.js"), "1");
  return root;
}

test("resolveStaticPath maps folders to index.html and refuses to leave the root", () => {
  expect(resolveStaticPath("/site", "/")).toBe("/site/index.html");
  expect(resolveStaticPath("/site", "/play/")).toBe("/site/play/index.html");
  expect(resolveStaticPath("/site", "/../etc/passwd")).toBeNull();
  expect(resolveStaticPath("/site", "/%2e%2e/etc/passwd")).toBeNull();
  expect(resolveStaticPath("/site", "/a%00")).toBeNull();
  expect(resolveStaticPath("/site", "/%E0%A4%A")).toBeNull();
  expect(resolveStaticPath("/site", "/../site2/x")).toBeNull();
});

test("the server serves the built pages, health and 404s on one port", async () => {
  server = await startServer({ port: 0, host: "127.0.0.1", staticDir: makeSite() });
  const base = `http://127.0.0.1:${server.port}`;
  expect(await (await fetch(`${base}/`)).text()).toBe("<h1>table</h1>");
  const play = await fetch(`${base}/play/`);
  expect(await play.text()).toBe("<h1>phone</h1>");
  expect(play.headers.get("content-type")).toContain("text/html");
  const redirect = await fetch(`${base}/play`, { redirect: "manual" });
  expect(redirect.status).toBe(301);
  expect(redirect.headers.get("location")).toBe("/play/");
  expect((await fetch(`${base}/assets/a.js`)).headers.get("cache-control")).toContain("immutable");
  expect((await fetch(`${base}/health`)).status).toBe(200);
  expect((await fetch(`${base}/nope.html`)).status).toBe(404);
  expect((await fetch(`${base}/`, { method: "POST" })).status).toBe(404);
});

test("redirecting /play to /play/ keeps the query string (CLB-124)", async () => {
  server = await startServer({ port: 0, host: "127.0.0.1", staticDir: makeSite() });
  const base = `http://127.0.0.1:${server.port}`;
  for (const method of ["GET", "HEAD"]) {
    const withCode = await fetch(`${base}/play?code=WXYZ`, { method, redirect: "manual" });
    expect(withCode.status).toBe(301);
    expect(withCode.headers.get("location")).toBe("/play/?code=WXYZ");
    const bare = await fetch(`${base}/play`, { method, redirect: "manual" });
    expect(bare.headers.get("location")).toBe("/play/");
    const emptyQuery = await fetch(`${base}/play?`, { method, redirect: "manual" });
    expect(emptyQuery.headers.get("location")).toBe("/play/");
  }
  const followed = await fetch(`${base}/play?code=WXYZ`);
  expect(followed.url).toBe(`${base}/play/?code=WXYZ`);
  expect(await followed.text()).toBe("<h1>phone</h1>");
});

test("without a staticDir only /health is served", async () => {
  server = await startServer({ port: 0, host: "127.0.0.1" });
  expect((await fetch(`http://127.0.0.1:${server.port}/`)).status).toBe(404);
});
