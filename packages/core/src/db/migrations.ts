/**
 * Ordered schema migrations (§4). Each entry upgrades from version i to i+1;
 * the current version is stored in PRAGMA user_version. Never edit an entry
 * that has shipped; append a new one.
 */
export const migrations: readonly string[] = [
  // 1: initial schema
  `
  CREATE TABLE projects (
    id              TEXT PRIMARY KEY,
    path            TEXT UNIQUE NOT NULL,
    name            TEXT NOT NULL,
    parent_id       TEXT REFERENCES projects(id) ON DELETE SET NULL, -- monorepo root (§6)
    framework       TEXT,
    package_manager TEXT,
    scripts_json    TEXT,
    status          TEXT NOT NULL CHECK (status IN ('discovered','enabled','hidden','missing')),
    assigned_port   INTEGER UNIQUE,
    discovered_at   INTEGER,
    last_seen_at    INTEGER
  );

  CREATE TABLE runs (
    id          INTEGER PRIMARY KEY,
    project_id  TEXT NOT NULL,
    started_at  INTEGER NOT NULL,
    stopped_at  INTEGER,
    exit_code   INTEGER,
    stop_reason TEXT CHECK (stop_reason IN ('user','idle','crash','profile','shutdown'))
  );
  CREATE INDEX runs_project ON runs(project_id, started_at);

  CREATE TABLE metrics (
    project_id TEXT NOT NULL,
    ts         INTEGER NOT NULL,
    cpu_avg    REAL,
    mem_avg    INTEGER,
    mem_max    INTEGER,
    PRIMARY KEY (project_id, ts)
  ) WITHOUT ROWID;
  CREATE INDEX metrics_ts ON metrics(ts);

  CREATE TABLE activity (
    project_id TEXT NOT NULL,
    ts         INTEGER NOT NULL,
    requests   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, ts)
  ) WITHOUT ROWID;
  CREATE INDEX activity_ts ON activity(ts);

  CREATE TABLE events (
    id           INTEGER PRIMARY KEY,
    ts           INTEGER NOT NULL,
    project_id   TEXT,
    type         TEXT NOT NULL,
    source       TEXT NOT NULL DEFAULT 'core',
    payload_json TEXT
  );
  CREATE INDEX events_ts ON events(ts);
  CREATE INDEX events_project ON events(project_id, ts);
  `,
  // 2: remember the pre-"missing" status; small key-value store (active profile etc.)
  `
  ALTER TABLE projects ADD COLUMN prev_status TEXT;
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  // 3: non-Node projects (Python, Rojo): the detected run command and discovery hints
  `
  ALTER TABLE projects ADD COLUMN detected_command TEXT;
  ALTER TABLE projects ADD COLUMN hints_json TEXT;
  `,
];
