import { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";

// Storage starts on SQLite (built into Node 22) so the backbone runs anywhere. All access goes
// through this module; moving to PostgreSQL at scale is a contained change.
export const db = new DatabaseSync(config.dbFile);

db.exec("PRAGMA foreign_keys = ON;");
if (config.dbFile !== ":memory:") {
  db.exec("PRAGMA journal_mode = WAL;");
}

db.exec(`
  CREATE TABLE IF NOT EXISTS accounts (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS devices (
    id                   TEXT PRIMARY KEY,
    account_id           TEXT NOT NULL REFERENCES accounts(id),
    name                 TEXT,
    platform             TEXT,
    app_version          TEXT,
    pair_code            TEXT,
    pair_code_expires_at TEXT,
    device_token_hash    TEXT,
    paired_at            TEXT,
    consent_accepted_at  TEXT,
    last_seen_at         TEXT,
    blocked_apps         TEXT,
    capture_settings     TEXT,
    mirror_destinations  TEXT,
    created_at           TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_devices_account ON devices(account_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_paircode
    ON devices(pair_code) WHERE pair_code IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_token
    ON devices(device_token_hash) WHERE device_token_hash IS NOT NULL;

  CREATE TABLE IF NOT EXISTS events (
    id          TEXT PRIMARY KEY,
    device_id   TEXT NOT NULL REFERENCES devices(id),
    kind        TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    payload     TEXT NOT NULL,
    encrypted   INTEGER NOT NULL,
    client_id   TEXT,
    -- message events: plaintext "chat" / "notification" tag so chats and alerts load separately.
    source      TEXT,
    -- plaintext app tag (package/label from the payload) so a tab/filter loads only its own
    -- events server-side instead of downloading every kind and filtering on the phone.
    app         TEXT,
    -- message events: content fingerprint that collapses same-day screen re-captures.
    dedup_key   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_events_device_kind_time
    ON events(device_id, kind, captured_at DESC);
  -- Offline sync: the device tags each buffered event with a stable client_id, so a re-send
  -- (after a dropped connection) is ignored instead of stored twice.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_events_client
    ON events(device_id, client_id) WHERE client_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_events_device_kind_source_time
    ON events(device_id, kind, source, captured_at DESC);
  CREATE INDEX IF NOT EXISTS idx_events_device_received
  ON events(device_id, received_at, id);
CREATE INDEX IF NOT EXISTS idx_events_dedup
    ON events(device_id, dedup_key) WHERE dedup_key IS NOT NULL;

  -- Watchlist: per-device names / numbers / keywords the parent wants collected.
  CREATE TABLE IF NOT EXISTS watch_terms (
    id         TEXT PRIMARY KEY,
    device_id  TEXT NOT NULL REFERENCES devices(id),
    term       TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_watch_device ON watch_terms(device_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_watch_unique ON watch_terms(device_id, term);

  -- Geofences ("safe zones"): a named circle per device; enter/leave is detected from locations.
  CREATE TABLE IF NOT EXISTS geofences (
    id         TEXT PRIMARY KEY,
    device_id  TEXT NOT NULL REFERENCES devices(id),
    name       TEXT NOT NULL,
    lat        REAL NOT NULL,
    lon        REAL NOT NULL,
    radius_m   REAL NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_geofences_device ON geofences(device_id);

  CREATE TABLE IF NOT EXISTS geofence_state (
    device_id   TEXT NOT NULL REFERENCES devices(id),
    zone_id     TEXT NOT NULL REFERENCES geofences(id),
    inside      INTEGER NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (device_id, zone_id)
  );

  CREATE TABLE IF NOT EXISTS commands (
    id         TEXT PRIMARY KEY,
    device_id  TEXT NOT NULL REFERENCES devices(id),
    type       TEXT NOT NULL,
    created_at TEXT NOT NULL,
    done_at    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_commands_pending
    ON commands(device_id) WHERE done_at IS NULL;

  -- Auto-enrollment codes: issued by the main server to a paired phone so a mirror
  -- server (from the owner-signed list) can pair the same phone without a parent
  -- typing a code. Only the hash is stored; single use, 15-minute expiry.
  CREATE TABLE IF NOT EXISTS enrollment_codes (
    id                  TEXT PRIMARY KEY,
    code_hash           TEXT NOT NULL UNIQUE,
    device_id           TEXT NOT NULL REFERENCES devices(id),
    account_id          TEXT NOT NULL REFERENCES accounts(id),
    email               TEXT NOT NULL,
    device_name         TEXT,
    consent_accepted_at TEXT,
    expires_at          TEXT NOT NULL,
    used_at             TEXT,
    created_at          TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_enrollment_device ON enrollment_codes(device_id);

  -- Child OTA update manifest (one row per app, "child" only for now). The APK
  -- lives at an external https URL; only the owner-signed manifest is stored.
  CREATE TABLE IF NOT EXISTS app_updates (
    app        TEXT PRIMARY KEY,
    manifest   TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

// Back-fill the offline-sync column on a pre-existing dev database (a no-op on a fresh one, where
// the CREATE TABLE above already includes it).
try {
  db.exec("ALTER TABLE events ADD COLUMN client_id TEXT");
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_events_client ON events(device_id, client_id) WHERE client_id IS NOT NULL",
  );
} catch {
  /* column already present */
}
// Back-fill the source / dedup_key columns on a pre-existing dev database.
for (const col of ["source", "dedup_key", "app"]) {
  try {
    db.exec(`ALTER TABLE events ADD COLUMN ${col} TEXT`);
  } catch {
    /* column already present */
  }
}
// Back-fill the capture_settings column on a pre-existing dev database.
try {
  db.exec("ALTER TABLE devices ADD COLUMN capture_settings TEXT");
} catch {
  /* column already present */
}
// Back-fill mirror destinations (dynamic server pipeline config) on existing databases.
try {
  db.exec("ALTER TABLE devices ADD COLUMN mirror_destinations TEXT");
} catch {
  /* column already present */
}
try {
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_events_device_kind_source_time ON events(device_id, kind, source, captured_at DESC)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_events_dedup ON events(device_id, dedup_key) WHERE dedup_key IS NOT NULL",
  );
  // Filtered loading: a tab (kind+source) or app filter pages only its own rows.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_events_device_kind_source_app_time ON events(device_id, kind, source, app, captured_at DESC, id DESC)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_events_device_kind_source_app_received ON events(device_id, kind, source, app, received_at, id)",
  );
  // Tab sync without an app filter orders by received_at within kind+source;
  // without this the planner scans the whole received stream filtering.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_events_device_kind_source_received ON events(device_id, kind, source, received_at, id)",
  );
} catch {
  /* indexes already present */
}
