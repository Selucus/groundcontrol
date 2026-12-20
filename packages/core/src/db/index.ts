import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { migrations } from "./migrations.js";

export type Db = Database.Database;

/** Open (creating if needed) state.db and bring its schema up to date. */
export function openDb(file: string): Db {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  migrate(db);
  return db;
}

export function schemaVersion(db: Db): number {
  return db.pragma("user_version", { simple: true }) as number;
}

/** Apply pending migrations, each in its own transaction. */
export function migrate(db: Db, list: readonly string[] = migrations): number {
  const from = schemaVersion(db);
  if (from > list.length) {
    throw new Error(
      `state.db is at schema version ${from}, newer than this Ground Control build supports (${list.length}). Upgrade Ground Control.`,
    );
  }
  for (let v = from; v < list.length; v++) {
    db.transaction(() => {
      db.exec(list[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
  return schemaVersion(db);
}
