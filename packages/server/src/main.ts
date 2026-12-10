// Entry point: start the game server on PORT (default 3000). Behind Render's proxy (or with
// TRUST_PROXY=true) client IPs come from X-Forwarded-For: the entry TRUST_PROXY_HOPS (default 1)
// from the right, the one the proxy added.
import { proxyHopsFromEnv, trustProxyFromEnv } from "./client-ip";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { portFromEnv, startServer } from "./server";

// Serve the built web app (`pnpm build`) when it exists; STATIC_DIR overrides where it is.
const builtWeb = fileURLToPath(new URL("../../web/dist", import.meta.url));
const staticDir = resolve(process.env.STATIC_DIR || builtWeb);

const server = await startServer({
  staticDir: existsSync(staticDir) ? staticDir : undefined,
  port: portFromEnv(process.env.PORT),
  host: "0.0.0.0", // all interfaces, as Render requires
  trustProxy: trustProxyFromEnv(process.env),
  proxyHops: proxyHopsFromEnv(process.env),
});
console.log(`Clubhouse Poker server listening on port ${server.port}`);

const shutdown = () => {
  server.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
