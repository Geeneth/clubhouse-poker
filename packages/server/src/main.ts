// Entry point: start the game server on PORT (default 3000).
import { portFromEnv, startServer } from "./server";

const server = await startServer({ port: portFromEnv(process.env.PORT) });
console.log(`Clubhouse Poker server listening on port ${server.port}`);

const shutdown = () => {
  server.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
