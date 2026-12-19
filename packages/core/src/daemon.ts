#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { listen } from "./api.js";
import { App } from "./app.js";
import { ConfigStore } from "./config/store.js";
import { openDb } from "./db/index.js";
import { createLogger } from "./logger.js";
import { resolvePaths } from "./paths.js";
import { rotateIfLarge } from "./supervisor.js";
import { ensureToken } from "./token.js";

/** groundcontrol-core entry point; normally run by launchd/systemd (or `gctl core start`). */
async function main(): Promise<void> {
  const paths = resolvePaths();
  // Config holds the API token and the local CA's private key; state holds logs
  // and the database. Neither should be readable by other users on the machine.
  for (const dir of [paths.configDir, paths.stateDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* not ours to change (e.g. a shared mount); carry on */
    }
  }
  // Copy-truncate core's own logs (pino and the service manager append to them).
  const rotate = () => {
    rotateIfLarge(paths.coreLogFile);
    rotateIfLarge(paths.coreOutFile);
  };
  rotate();
  setInterval(rotate, 10 * 60_000).unref();
  const log = createLogger({ file: process.env.GROUNDCONTROL_LOG_STDOUT ? undefined : paths.coreLogFile });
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
  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ sig }, "shutting down (dev servers keep running; the next core re-adopts them)");
    server.close();
    await app.stop().catch(() => undefined);
    db.close();
    removePidFile(paths.corePidFile);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  writePidFile(paths.corePidFile);
  await app.start();
  log.info("groundcontrol-core ready");
}

function writePidFile(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${process.pid}\n`);
}

function removePidFile(file: string): void {
  try {
    if (fs.readFileSync(file, "utf8").trim() === String(process.pid)) fs.rmSync(file);
  } catch {
    /* already gone */
  }
}

main().catch((err) => {
  console.error("groundcontrol-core failed to start:", err);
  process.exit(1);
});
