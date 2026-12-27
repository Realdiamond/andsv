-- D1 schema for the Andsv API. Apply with:
--   wrangler d1 execute monitor --file=./schema.sql            (local)
--   wrangler d1 execute monitor --remote --file=./schema.sql   (deployed)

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
  -- JSON remote config the phone reads in GET /v1/rules (extended
  -- captureSettings: notifications/reader/media/location/upload/watchdog/
  -- features + version, legacy flat media fields mirrored at the top level).
  -- Pre-existing flat-only rows parse with defaults for the new sections.
  capture_settings     TEXT,
  -- JSON mirror destinations for the dynamic server pipeline.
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
  -- For message events: a plaintext tag ("chat" from the accessibility reader, "notification"
  -- from the notification listener) so the dashboard can load chats and alerts as separate,
  -- independently-paginated lists without decrypting every row to tell them apart.
  source      TEXT,
  -- Content fingerprint for message events (device|app|conversation|sender|direction|text|day).
  -- The accessibility reader re-reads the visible screen on every scroll/restart and re-captures
  -- the same lines; identical content within the same day is collapsed to one stored row.
  dedup_key   TEXT,
  -- Content fingerprint WITHOUT the conversation name or sender, stored only on
  -- "Unknown chat" rows: lets a later titled re-read of the same message find and
  -- re-attribute the unknown row instead of storing a duplicate. (Live D1 predates
  -- this column; the Worker adds it lazily on first request, see ensureContentKeyColumn.)
  content_key TEXT,
  -- Plaintext app tag (payload app/package) for tab/app-filtered loading.
  -- (Live D1 predates this column; the Worker adds it lazily, see ensureAppColumn.)
  app         TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_device_kind_time
  ON events(device_id, kind, captured_at DESC);
-- Offline sync de-duplication: a re-sent event (same device + client_id) is ignored.
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_client
  ON events(device_id, client_id) WHERE client_id IS NOT NULL;
-- Chats and alerts load as separate source-filtered, time-paginated lists.
CREATE INDEX IF NOT EXISTS idx_events_device_kind_source_time
  ON events(device_id, kind, source, captured_at DESC);
-- Content de-duplication lookup for message re-captures.
CREATE INDEX IF NOT EXISTS idx_events_device_received
  ON events(device_id, received_at, id);
CREATE INDEX IF NOT EXISTS idx_events_dedup
  ON events(device_id, dedup_key) WHERE dedup_key IS NOT NULL;
-- Unknown-chat merge lookup: a titled re-read finds its unknown row by content alone.
CREATE INDEX IF NOT EXISTS idx_events_content_key
  ON events(device_id, content_key) WHERE content_key IS NOT NULL;
-- Tab/app-filtered loading pages only its own rows.
CREATE INDEX IF NOT EXISTS idx_events_device_kind_source_app_time
  ON events(device_id, kind, source, app, captured_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_events_device_kind_source_app_received
  ON events(device_id, kind, source, app, received_at, id);
CREATE INDEX IF NOT EXISTS idx_events_device_kind_source_received
  ON events(device_id, kind, source, received_at, id);

-- Watchlist: per-device names / numbers / keywords the parent collects.
CREATE TABLE IF NOT EXISTS watch_terms (
  id         TEXT PRIMARY KEY,
  device_id  TEXT NOT NULL REFERENCES devices(id),
  term       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watch_device ON watch_terms(device_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_watch_unique ON watch_terms(device_id, term);

-- Geofences ("safe zones"): a named circle (centre + radius) per device. Entering/leaving one is
-- detected server-side from the location stream and logged as a `geofence` event.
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

-- Last known inside/outside state per (device, zone), so a new location fix can tell whether the
-- phone just crossed a boundary. First fix for a zone only seeds the state (no spurious event).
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
-- typing a code. Only the hash is stored; single use, 15-minute expiry. The
-- Worker also creates this lazily, so live D1 does not need a manual migration.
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
-- lives at an external https URL uploaded by the owner; only the owner-signed
-- manifest (versionCode/versionName/url/sha256/signature/notes) is stored.
-- The Worker also creates this lazily in the app-update handlers, so live D1
-- does not need a manual migration.
CREATE TABLE IF NOT EXISTS app_updates (
  app        TEXT PRIMARY KEY,
  manifest   TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Estimated Andsv D1 rows read per UTC day, for the daily read-budget guard.
CREATE TABLE IF NOT EXISTS d1_read_budget (
  day       TEXT PRIMARY KEY,
  rows_read INTEGER NOT NULL
);
