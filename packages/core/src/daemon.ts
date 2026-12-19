#!/usr/bin/env node
import { listen } from "./api.js";
import { App } from "./app.js";
import { ConfigStore } from "./config/store.js";
import { openDb } from "./db/index.js";
import { createLogger } from "./logger.js";
import { resolvePaths } from "./paths.js";
import { ensureToken } from "./token.js";

/** devdock-core entry point; normally run by PM2 as "devdock-core". */
async function main(): Promise<void> {
  const paths = resolvePaths();
  const log = createLogger({ file: process.env.DEVDOCK_LOG_STDOUT ? undefined : paths.coreLogFile });
  process.on("uncaughtException", (err) => log.error({ err }, "uncaught exception"));
  process.on("unhandledRejection", (err) => log.error({ err }, "unhandled rejection"));

  const config = new ConfigStore(paths.configFile, log.child({ c: "config" }));
  const loaded = config.load();
  if (!loaded.ok) log.warn({ errors: loaded.errors }, "config.yaml is invalid; using defaults until it is fixed");
  await config.watch();

  const db = openDb(paths.stateDb);
  const token = ensureToken(paths.tokenFile);
  const app = new App(paths, config, db, token, log);

  const server = await listen(app);
  log.info({ port: config.current.settings.apiPort }, "API listening");
  await app.start();
  log.info("devdock-core ready");

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ sig }, "shutting down (dev servers keep running under PM2)");
    server.close();
    await app.stop().catch(() => undefined);
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("devdock-core failed to start:", err);
  process.exit(1);
});
