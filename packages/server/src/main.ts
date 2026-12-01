// Entry point: start the game server on PORT (default 3000). Behind Render's proxy (or with
// TRUST_PROXY=true) client IPs come from X-Forwarded-For: the entry TRUST_PROXY_HOPS (default 1)
// from the right, the one the proxy added.
import { proxyHopsFromEnv, trustProxyFromEnv } from "./client-ip";
import { portFromEnv, startServer } from "./server";

const server = await startServer({
  port: portFromEnv(process.env.PORT),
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
