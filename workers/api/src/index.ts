import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  encryptJson,
  decryptJson,
  hashPassword,
  verifyPassword,
  hashToken,
  randomToken,
  randomPairCode,
} from "./crypto.ts";
import { signAccountToken, verifyAccountToken, bearer } from "./auth.ts";
import {
  ENROLLMENT_CODE_TTL_MS,
  findServerByUrl,
  resolveSignedServerList,
} from "../../../packages/shared/src/server-list.ts";

import { ASSETS } from "./assets.ts";

interface Env {
  DB: D1Database;
  RELAY: DurableObjectNamespace;
  ANDSV_JWT_SECRET: string;
  ANDSV_ENCRYPTION_KEY: string;
  // TESTING ONLY. "1" stores message events as readable plaintext instead of encrypting them, so
  // we can inspect exactly what each app's capture looks like and build de-dup from real data.
  // Flip back to "0" (or remove) before any real user — while on, message text is readable to
  // anyone with database access. Location and call events are always encrypted regardless.
  MESSAGES_PLAINTEXT?: string;
  // Daily D1 rows-read budget for Andsv alone (default 3.5M = 70% of the 5M free-tier
  // account-wide allowance, leaving headroom for other projects in the account).
  D1_DAILY_READ_BUDGET?: string;
  // Single-device diagnostic exemption from the read-budget guard: comma-separated
  // device IDs whose uploads (POST /v1/events[/batch], /v1/media) are allowed past
  // the guard. Each entry may carry its own cap ("<id>:<rows>"); entries without
  // one use D1_BUDGET_EXEMPT_CAP (default 500,000 guard-counted rows per UTC day).
  // The dashboard and every other device stay blocked while the guard is tripped.
  // Use only to test whether a quiet phone is alive and retrying uploads; remove
  // the device from the list when the test is done.
  D1_BUDGET_EXEMPT_DEVICES?: string;
  D1_BUDGET_EXEMPT_CAP?: string;
  // Dashboard-read exemption from the same guard: comma-separated device IDs
  // whose dashboard GET reads (/v1/devices/:id/events, /sync, /watch-matches,
  // /media/:id) are allowed past the guard, up to a SEPARATE per-device cap
  // ("<id>:<rows>"; entries without one use D1_BUDGET_EXEMPT_READ_CAP,
  // default 100,000 guard-counted rows per UTC day). Read usage is tracked
  // under "<utc-day>:exempt-read:<device-id>" so dashboard reads can never
  // eat into the phones' upload allowance, and uploads are unaffected.
  // Only the devices listed here are affected; every other device and every
  // write route stay blocked while the guard is tripped.
  D1_BUDGET_EXEMPT_READ_DEVICES?: string;
  D1_BUDGET_EXEMPT_READ_CAP?: string;
  // Temporary kill-switch for dashboard reads (D1 budget emergency): "1"
  // refuses every account-authenticated dashboard GET read with 503 before
  // touching D1, so the day's rows-read budget is spent only on phone
  // uploads. It wins over the dashboard-read exemption above. It never
  // touches phone routes (uploads, rules/commands GETs, stream source) or
  // the signed server list. Re-enable by setting it to "0" (or removing
  // it) and redeploying.
  DASHBOARD_READS_BLOCKED?: string;
  // Temporary freeze for debugging (D1 budget emergency, 2026-12-10): "1"
  // refuses every guarded D1 route — phone uploads (POST /v1/events,
  // /v1/events/batch, /v1/media), device reads and commands/rules GETs —
  // with 503 before touching D1, so no upload, download, send or receive
  // reaches D1 while we debug. It wins over the device exemptions. The
  // signed server list and /health are unaffected (they never touch D1).
  // Re-enable by setting it to "0" (or removing it) and redeploying.
  D1_TRAFFIC_BLOCKED?: string;
  // R2 hold pipeline (2026-12-12): when D1 writes are exhausted for the
  // day, phone uploads are saved as files in R2 instead of D1, so the
  // phone queue keeps draining and nothing is lost. "1" turns hold on.
  // The phone sends exactly as before (100 events per batch, no new APK);
  // the Worker saves the raw batch JSON under hold/<device>/<time>.json
  // and returns the same acceptedClientIds, so the phone clears its
  // outbox. Held files are imported into D1 after the 01:00 UTC reset
  // via POST /v1/devices/:id/hold/import. The dashboard only reads D1,
  // so held events do not appear there until imported.
  D1_HOLD_TO_R2?: string;
  // Drain pause (2026-12-29, RealDiamond's order): "1" keeps the R2
  // hold drain PAUSED even while D1_HOLD_TO_R2 is "1" and D1 is frozen:
  // hold uploads fall through to the freeze 503, the phone keeps its
  // queue, nothing drains. Flip to "0" (var-only redeploy) to start or
  // resume the drain; flip back to "1" to pause again mid-drain.
  D1_HOLD_DRAIN_PAUSED?: string;
  // Read stop for the hold pipeline (2026-12-12, RealDiamond's limit):
  // when the shared D1 read counter reaches this many rows in a day,
  // hold batches are refused with 503 (hold_read_limit_reached) so the
  // phone KEEPS the data and retries tomorrow — nothing is accepted or
  // deleted from the queue. Default 4,500,000, leaving 500,000 of the
  // 5,000,000 account-wide daily allowance for his other project.
  // NOTE: the counter only sees Andsv's own guard-counted reads (it
  // cannot see the other project's usage), and it is persisted in
  // batches, so it lags real usage slightly — the stop is a safety
  // brake, not a precise account-wide meter. The hold path itself costs
  // ~2 D1 rows per batch, so it barely moves the counter.
  D1_HOLD_READ_STOP?: string;
  // Owner-signed server list override (JSON from tools/owner-server-list.mjs).
  // Unset/invalid = bundled v1. Clients verify the signature, so a bad value
  // here cannot redirect phones to an unsigned server.
  ANDSV_SERVER_LIST_JSON?: string;
  // TESTS/LOCAL ONLY, never production: replaces the enrollment callback base
  // URL (the main server) so a local main can be called back.
  ANDSV_ENROLL_MAIN_OVERRIDE?: string;
  // Object storage for captured media (photos, voice notes, call recordings). Optional at the type
  // level so the Worker still type-checks and runs before the bucket is provisioned; the media
  // endpoints return 503 when it is absent.
  MEDIA?: R2Bucket;
}

/**
 * Per-device relay for live screen view and remote control. The monitored device connects as the
 * "source" (sends screen frames); the parent dashboard connects as a "viewer" (receives frames,
 * sends control commands). Frames go source→viewers; control messages go viewer→source.
 */
export class StreamRelay implements DurableObject {
  private source: WebSocket | null = null;
  private viewers = new Set<WebSocket>();
  // The source sends its screen size ("meta") once on connect; cache it so a viewer that joins
  // later still gets it — without it the dashboard can't turn a click into a phone coordinate.
  private meta: string | null = null;

  constructor(
    _state: DurableObjectState,
    _env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const role = new URL(request.url).searchParams.get("role");
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();

    if (role === "source") {
      this.source?.close(1000, "replaced");
      this.source = server;
      this.meta = null;
      this.notifySource();
      server.addEventListener("message", (e) => {
        // Remember the latest screen-size meta so late-joining viewers can be caught up.
        if (typeof e.data === "string") {
          try {
            const m = JSON.parse(e.data);
            if (m && m.type === "meta") this.meta = e.data;
          } catch {
            /* not a control message */
          }
        }
        for (const v of this.viewers) {
          try {
            v.send(e.data);
          } catch {
            this.viewers.delete(v);
          }
        }
      });
      server.addEventListener("close", () => {
        if (this.source === server) {
          this.source = null;
          this.meta = null;
        }
      });
    } else {
      this.viewers.add(server);
      // Catch a late-joining viewer up with the phone's screen size right away.
      if (this.meta) {
        try {
          server.send(this.meta);
        } catch {
          /* ignore */
        }
      }
      this.notifySource();
      server.addEventListener("message", (e) => {
        try {
          this.source?.send(e.data);
        } catch {
          /* source gone */
        }
      });
      server.addEventListener("close", () => {
        this.viewers.delete(server);
        this.notifySource();
      });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  private notifySource() {
    try {
      this.source?.send(JSON.stringify({ type: "viewers", count: this.viewers.size }));
    } catch {
      /* ignore */
    }
  }
}

const EVENT_KINDS = ["location", "app_usage", "message", "call", "screen", "control", "status", "geofence", "media", "contact", "calendar", "apps"];
// contact/calendar/apps carry private content: encrypted at rest like messages.
const SENSITIVE_KINDS = new Set(["location", "message", "call", "geofence", "media", "contact", "calendar", "apps"]);
const PAIR_CODE_TTL_MS = 15 * 60 * 1000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const app = new Hono<{
  Bindings: Env;
  Variables: {
    // Set by the budget-guard middleware when this request is running under a
    // device exemption: the device's already-used rows, its per-day cap, and
    // the isolate counter at the moment the request started, so the batch
    // handler can stop mid-batch when the exemption itself runs out.
    budgetExempt?: { used: number; cap: number; rowsBefore: number };
  };
}>();
app.use("*", cors({ origin: "*" }));


// --- D1 daily read-budget guard ---------------------------------------------
// Estimates Andsv's own rows read from D1 result meta (first() exposes no meta, so it
// counts as 1). The counter lives in-isolate and is persisted occasionally to a tiny
// table so restarts do not reset it fully. It cannot see other projects' usage.
const budgetState = { day: "", rows: 0, persisted: 0, loaded: false };
const utcDay = () => new Date().toISOString().slice(0, 10);
const nextUtcMidnight = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.toISOString(); };
const readBudget = (env: Env) => {
  const n = parseInt(env.D1_DAILY_READ_BUDGET ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 3_500_000;
};
// Devices exempted from the guard (see Env), and their shared per-day cap in
// guard-counted rows. The cap is tracked per device in the same d1_read_budget
// table under a "<utc-day>:exempt:<device-id>" key (uploads) or
// "<utc-day>:exempt-read:<device-id>" (dashboard reads), so it resets with the
// daily budget. Each list entry is a device ID, optionally with its own cap
// ("<id>:<rows>"); entries without one use the list's default cap.
const parseExemptList = (
  list: string | undefined,
  capEnv: string | undefined,
  fallback: number,
): Map<string, number> => {
  const fallbackCap = (() => {
    const n = parseInt(capEnv ?? "", 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  })();
  const out = new Map<string, number>();
  for (const entry of (list ?? "").split(",")) {
    const [id, cap] = entry.split(":").map((s) => s.trim());
    if (!id) continue;
    const n = parseInt(cap ?? "", 10);
    out.set(id, Number.isFinite(n) && n > 0 ? n : fallbackCap);
  }
  return out;
};
const exemptCaps = (env: Env): Map<string, number> =>
  parseExemptList(env.D1_BUDGET_EXEMPT_DEVICES, env.D1_BUDGET_EXEMPT_CAP, 500_000);
const exemptReadCaps = (env: Env): Map<string, number> =>
  parseExemptList(env.D1_BUDGET_EXEMPT_READ_DEVICES, env.D1_BUDGET_EXEMPT_READ_CAP, 100_000);
const exemptDayKey = (day: string, deviceId: string, prefix = "exempt") => `${day}:${prefix}:${deviceId}`;
async function exemptUsage(db: D1Database, deviceId: string, prefix = "exempt"): Promise<number> {
  try {
    const row = await db
      .prepare("SELECT rows_read FROM d1_read_budget WHERE day = ?")
      .bind(exemptDayKey(utcDay(), deviceId, prefix))
      .first<{ rows_read: number }>();
    return row?.rows_read ?? 0;
  } catch {
    return 0;
  }
}
async function recordExemptUsage(db: D1Database, deviceId: string, used: number, prefix = "exempt") {
  try {
    await db
      .prepare(
        "INSERT INTO d1_read_budget (day, rows_read) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET rows_read = MAX(rows_read, excluded.rows_read)",
      )
      .bind(exemptDayKey(utcDay(), deviceId, prefix), used)
      .run();
  } catch {
    /* best effort */
  }
}
// When the guard is tripped, decide whether this upload request comes from an
// exempt device with cap room left. Only device upload routes qualify; the
// dashboard and other devices stay blocked. The device is identified
// server-side from its stored token hash, never from anything the client
// claims. The two lookups below run on the raw DB (1 row each, uncounted by
// the guard) so checking the exemption cannot itself trip the budget.
async function exemptUploadAllowance(
  c: { req: { url: string; method: string; header: (n: string) => string | undefined }; env: Env },
  rawDb: D1Database,
): Promise<{ allowed: boolean; used: number; deviceId: string; cap: number }> {
  const path = new URL(c.req.url).pathname;
  if (
    c.req.method !== "POST" ||
    (path !== "/v1/events" && path !== "/v1/events/batch" && path !== "/v1/media")
  ) {
    return { allowed: false, used: 0, deviceId: "", cap: 0 };
  }
  const list = exemptCaps(c.env);
  if (list.size === 0) return { allowed: false, used: 0, deviceId: "", cap: 0 };
  const token = bearer(c.req.header("authorization"));
  if (!token) return { allowed: false, used: 0, deviceId: "", cap: 0 };
  const row = await rawDb
    .prepare("SELECT id FROM devices WHERE device_token_hash = ?")
    .bind(await hashToken(token))
    .first<{ id: string }>();
  if (!row || !list.has(row.id)) return { allowed: false, used: 0, deviceId: "", cap: 0 };
  const cap = list.get(row.id)!;
  const used = await exemptUsage(rawDb, row.id);
  if (used >= cap) return { allowed: false, used, deviceId: row.id, cap };
  return { allowed: true, used, deviceId: row.id, cap };
}
// When the guard is tripped, decide whether this dashboard GET read is for a
// read-exempt device with cap room left. Only device-scoped dashboard read
// routes qualify (events, sync, watch-matches, one media file); writes, the
// phone's own commands/rules routes and every other device stay blocked. The
// device id comes from the URL path. The route handler still requires the
// account token and ownership, so the exemption only decides whether the
// guard 503s — it grants no access by itself. Read usage is tracked under a
// separate "<day>:exempt-read:<device-id>" key (see recordExemptUsage), so
// dashboard reads can never eat into the upload allowance. The one lookup
// runs on the raw DB (1 row, uncounted by the guard).
const READ_DEVICE_ROUTES = [
  /^\/v1\/devices\/([^/]+)\/(events|sync|watch-matches)$/,
  /^\/v1\/devices\/([^/]+)\/media\/[^/]+$/,
];
// Dashboard read routes blocked by the DASHBOARD_READS_BLOCKED kill-switch:
// the devices list/detail, all device-scoped reads, and the live stream
// viewer (account-authenticated). The phone-side stream source is a separate
// route and is never blocked.
const DASHBOARD_READ_ROUTES = [
  /^\/v1\/devices(\/[^/]+)?$/,
  /^\/v1\/devices\/[^/]+\/(events|sync|watch-matches|watch-terms|geofences|config)$/,
  /^\/v1\/devices\/[^/]+\/media\/[^/]+$/,
  /^\/v1\/stream\/viewer$/,
];
async function exemptReadAllowance(
  c: { req: { url: string; method: string }; env: Env },
  rawDb: D1Database,
): Promise<{ allowed: boolean; used: number; deviceId: string; cap: number }> {
  if (c.req.method !== "GET") return { allowed: false, used: 0, deviceId: "", cap: 0 };
  const path = new URL(c.req.url).pathname;
  const match = READ_DEVICE_ROUTES.map((re) => re.exec(path)).find(Boolean);
  if (!match) return { allowed: false, used: 0, deviceId: "", cap: 0 };
  const list = exemptReadCaps(c.env);
  if (list.size === 0 || !list.has(match[1])) return { allowed: false, used: 0, deviceId: "", cap: 0 };
  const cap = list.get(match[1])!;
  const used = await exemptUsage(rawDb, match[1], "exempt-read");
  if (used >= cap) return { allowed: false, used, deviceId: match[1], cap };
  return { allowed: true, used, deviceId: match[1], cap };
}
function countMeta(r: unknown) {
  const m = (r as { meta?: { rows_read?: number } } | null)?.meta;
  if (m && typeof m.rows_read === "number") budgetState.rows += m.rows_read;
}
const rawStatements = new WeakMap<object, D1PreparedStatement>();
function wrapStatement(stmt: D1PreparedStatement): D1PreparedStatement {
  const wrapped = {
    bind: (...a: unknown[]) => wrapStatement(stmt.bind(...a)),
    first: async (...a: unknown[]) => { budgetState.rows += 1; return (stmt.first as (...x: unknown[]) => Promise<unknown>)(...a); },
    all: async (...a: unknown[]) => { const r = await (stmt.all as (...x: unknown[]) => Promise<unknown>)(...a); countMeta(r); return r; },
    run: async (...a: unknown[]) => { const r = await (stmt.run as (...x: unknown[]) => Promise<unknown>)(...a); countMeta(r); return r; },
    raw: async (...a: unknown[]) => { const r = await (stmt.raw as (...x: unknown[]) => Promise<unknown[]>)(...a); budgetState.rows += r.length; return r; },
  } as D1PreparedStatement;
  rawStatements.set(wrapped, stmt);
  return wrapped;
}
function wrapDb(db: D1Database): D1Database {
  return {
    prepare: (q: string) => wrapStatement(db.prepare(q)),
    batch: async (stmts: D1PreparedStatement[]) => {
      const out = await db.batch(stmts.map((st) => rawStatements.get(st) ?? st));
      for (const r of out) countMeta(r);
      return out;
    },
    exec: (q: string) => db.exec(q),
    dump: () => db.dump(),
  } as D1Database;
}
async function loadBudget(db: D1Database) {
  const day = utcDay();
  if (budgetState.day !== day) { budgetState.day = day; budgetState.rows = 0; budgetState.persisted = 0; budgetState.loaded = false; }
  if (budgetState.loaded) return;
  budgetState.loaded = true;
  try {
    await db.prepare("CREATE TABLE IF NOT EXISTS d1_read_budget (day TEXT PRIMARY KEY, rows_read INTEGER NOT NULL)").run();
    const row = await db.prepare("SELECT rows_read FROM d1_read_budget WHERE day = ?").bind(day).first<{ rows_read: number }>();
    if (row) { budgetState.rows = Math.max(budgetState.rows, row.rows_read); budgetState.persisted = budgetState.rows; }
  } catch { /* counter still works in-isolate */ }
}
async function persistBudget(db: D1Database, force = false) {
  if (!force && budgetState.rows - budgetState.persisted < 5000) return;
  try {
    await db.prepare(
      "INSERT INTO d1_read_budget (day, rows_read) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET rows_read = MAX(rows_read, excluded.rows_read)",
    ).bind(budgetState.day, budgetState.rows).run();
    budgetState.persisted = budgetState.rows;
  } catch { /* best effort */ }
}
// Shared-counter read (2026-12-11): the in-isolate counter alone cannot trip
// the guard. Each Worker isolate keeps its own count, loads the persisted
// total once at startup, and persists only after its own count moves 5,000
// rows or when the guard trips — so on 2026-12-10 real usage hit 12.9M rows
// while the guard never tripped. The d1_read_budget day row is the one total
// every isolate writes to, so a guarded request re-reads it (one primary-key
// lookup = 1 real D1 row) and takes the max of the shared total and this
// isolate's own count. The shared value is authoritative: a stale isolate can
// never let traffic through once the shared total is at the cap. The read runs
// on the raw DB, so it is not counted into the guard counter itself — the same
// as the exemption lookups — but it is a real row read against the account's
// 5M daily limit.
async function sharedBudgetRows(db: D1Database): Promise<number> {
  try {
    const row = await db
      .prepare("SELECT rows_read FROM d1_read_budget WHERE day = ?")
      .bind(utcDay())
      .first<{ rows_read: number }>();
    return row?.rows_read ?? 0;
  } catch {
    return -1; // D1 error: keep the in-isolate count (fail open, as before).
  }
}
// Refresh this isolate's count from the shared persisted total. The count
// never goes down within a day: it also holds this isolate's own rows that
// have not been persisted yet.
async function refreshSharedBudget(db: D1Database): Promise<void> {
  const shared = await sharedBudgetRows(db);
  if (shared >= 0) budgetState.rows = Math.max(budgetState.rows, shared);
}
// Live D1 predates mirror_destinations; add the column once per isolate.
let mirrorColumnReady: Promise<unknown> | null = null;
function ensureMirrorColumn(db: D1Database) {
  mirrorColumnReady ??= db.prepare("ALTER TABLE devices ADD COLUMN mirror_destinations TEXT").run().catch(() => null);
  return mirrorColumnReady;
}
// Live D1 predates the unknown-chat merge key; add the column once per isolate.
let contentKeyColumnReady: Promise<unknown> | null = null;
function ensureContentKeyColumn(db: D1Database) {
  contentKeyColumnReady ??= db.prepare("ALTER TABLE events ADD COLUMN content_key TEXT").run().catch(() => null);
  return contentKeyColumnReady;
}
// Live D1 also predates the index on that column, so the merge lookup scanned
// the device's rows on every titled message upload — which is what burned the
// D1 daily read budget. Create it once per isolate, after the column it covers
// (same definition as schema.sql). A failed attempt clears the cache so a later
// request retries, e.g. while D1 is over its daily limit.
let contentKeyIndexReady: Promise<unknown> | null = null;
function ensureContentKeyIndex(db: D1Database) {
  contentKeyIndexReady ??= ensureContentKeyColumn(db)
    .then(() =>
      db
        .prepare(
          "CREATE INDEX IF NOT EXISTS idx_events_content_key ON events(device_id, content_key) WHERE content_key IS NOT NULL",
        )
        .run(),
    )
    .catch(() => {
      contentKeyIndexReady = null;
    });
  return contentKeyIndexReady;
}
// Live D1 also predates the indexes the dedup lookups need, so a re-sent
// event scanned the device's whole table on every upload — the same pattern
// as the missing content_key index (2026-12-08) and the suspected cause of
// the 2026-12-10 burn. Create them once per isolate (same definitions as
// schema.sql). A failed attempt clears the cache so a later request retries.
// Filtered loading (2026-12-24): plaintext app tag so a tab/filter pages only
// its own events. Live D1 predates the column; add it once per isolate. The
// filtered indexes are created only when a filtered request actually arrives
// (first such load after unfreeze), not on every isolate start.
let appColumnReady: Promise<unknown> | null = null;
function ensureAppColumn(db: D1Database) {
  appColumnReady ??= db.prepare("ALTER TABLE events ADD COLUMN app TEXT").run().catch(() => null);
  return appColumnReady;
}
let appIndexReady: Promise<unknown> | null = null;
function ensureAppIndexes(db: D1Database) {
  appIndexReady ??= ensureAppColumn(db)
    .then(async () => {
      await db.prepare(
        "CREATE INDEX IF NOT EXISTS idx_events_device_kind_source_app_time ON events(device_id, kind, source, app, captured_at DESC, id DESC)",
      ).run();
      await db.prepare(
        "CREATE INDEX IF NOT EXISTS idx_events_device_kind_source_app_received ON events(device_id, kind, source, app, received_at, id)",
      ).run();
      await db.prepare(
        "CREATE INDEX IF NOT EXISTS idx_events_device_kind_source_received ON events(device_id, kind, source, received_at, id)",
      ).run();
    })
    .catch(() => { appIndexReady = null; });
  return appIndexReady;
}
/** Plaintext app tag from a payload, exactly as the phone sent it. */
function appOf(payload: unknown): string | null {
  const p = (payload ?? {}) as Record<string, unknown>;
  for (const key of ["app", "package", "packageName"]) {
    const v = p[key];
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 120);
  }
  return null;
}
/** Parse a comma-separated app filter (one app can be stored under several values). */
function parseAppFilter(raw: string | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(",").map((v) => v.trim()).filter(Boolean))].slice(0, 20);
}
let clientIndexReady: Promise<unknown> | null = null;
function ensureClientIndex(db: D1Database) {
  clientIndexReady ??= db
    .prepare(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_events_client ON events(device_id, client_id) WHERE client_id IS NOT NULL",
    )
    .run()
    .catch(() => {
      clientIndexReady = null;
    });
  return clientIndexReady;
}
let dedupIndexReady: Promise<unknown> | null = null;
function ensureDedupIndex(db: D1Database) {
  dedupIndexReady ??= db
    .prepare(
      "CREATE INDEX IF NOT EXISTS idx_events_dedup ON events(device_id, dedup_key) WHERE dedup_key IS NOT NULL",
    )
    .run()
    .catch(() => {
      dedupIndexReady = null;
    });
  return dedupIndexReady;
}
// Auto-enrollment codes table; create once per isolate (also in schema.sql).
let enrollmentTableReady: Promise<unknown> | null = null;
function ensureEnrollmentTable(db: D1Database) {
  enrollmentTableReady ??= db
    .prepare(
      `CREATE TABLE IF NOT EXISTS enrollment_codes (
         id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE,
         device_id TEXT NOT NULL REFERENCES devices(id),
         account_id TEXT NOT NULL REFERENCES accounts(id),
         email TEXT NOT NULL, device_name TEXT, consent_accepted_at TEXT,
         expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL)`,
    )
    .run()
    .catch(() => null);
  return enrollmentTableReady;
}
// Child OTA manifest table; created lazily by the app-update handlers only
// (also in schema.sql), so unrelated routes never touch it and the freeze /
// budget guard below can refuse app-update traffic before any D1 access.
let appUpdateTableReady: Promise<unknown> | null = null;
function ensureAppUpdateTable(db: D1Database) {
  appUpdateTableReady ??= db
    .prepare(
      `CREATE TABLE IF NOT EXISTS app_updates (
         app TEXT PRIMARY KEY, manifest TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    )
    .run()
    .catch(() => {
      appUpdateTableReady = null;
    });
  return appUpdateTableReady;
}
const GUARDED = [
  /^POST \/v1\/events(\/batch)?$/,
  /^POST \/v1\/media$/,
  /^GET \/v1\/devices\/[^/]+\/(events|sync|watch-matches)$/,
  /^GET \/v1\/devices\/[^/]+\/media\/[^/]+$/,
  /^GET \/v1\/(commands|rules)$/,
  // Remote config + OTA manifest: guarded like rules/commands so the D1
  // freeze and budget guard cover them too (device app-update polling is a
  // phone route; the parent config/manifest writes are rare).
  /^(GET|PUT) \/v1\/devices\/[^/]+\/config$/,
  /^(GET|PUT) \/v1\/app-update$/,
];
app.use("*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (!path.startsWith("/v1/")) return next();
  // The signed server list must never be blocked by the D1 budget guard (or a
  // D1 outage): it is served from config/bundled constant, no DB touch at all.
  if (c.req.method === "GET" && path === "/v1/server-list") return next();
  // Dashboard-read kill-switch (D1 budget emergency): refuse before any D1
  // touch — no budget load, no lazy migrations — so a blocked read costs
  // zero rows. Wins over the read exemption below; phone routes never match
  // these patterns.
  if (c.env.DASHBOARD_READS_BLOCKED === "1" && c.req.method === "GET" &&
      DASHBOARD_READ_ROUTES.some((re) => re.test(path))) {
    return c.json({ error: "dashboard_reads_blocked", retryAfter: nextUtcMidnight() }, 503);
  }
  // R2 hold mode (2026-12-12, extended 2026-12-29): phone uploads bypass
  // the D1 budget guard AND the D1 freeze — no budget load, no lazy
  // migrations, no guard check — so a hold batch costs zero D1 rows
  // except the 1-row device-token lookup in the handler, and writes
  // nothing to D1: batches and media land in R2 hold files instead.
  // This is how the phone queue drains while D1 stays frozen. Every
  // other guarded route still hits the freeze below.
  if (c.env.D1_HOLD_TO_R2 === "1" && c.env.D1_HOLD_DRAIN_PAUSED !== "1" &&
      c.req.method === "POST" &&
      (path === "/v1/events" || path === "/v1/events/batch" || path === "/v1/media")) {
    return next();
  }
  // D1 traffic freeze for debugging (2026-12-10): refuse every guarded D1
  // route before any D1 touch — no budget load, no lazy migrations — so a
  // frozen upload/download costs zero rows. Wins over the device
  // exemptions; server list and /health never reach this check. The only
  // exception is the R2 hold upload path above, which writes no D1.
  if (c.env.D1_TRAFFIC_BLOCKED === "1" &&
      GUARDED.some((re) => re.test(`${c.req.method} ${path}`))) {
    return c.json({ error: "d1_traffic_blocked", retryAfter: nextUtcMidnight() }, 503);
  }
  const rawDb = c.env.DB;
  await loadBudget(rawDb);
  await ensureMirrorColumn(rawDb);
  await ensureContentKeyColumn(rawDb);
  await ensureContentKeyIndex(rawDb);
  await ensureClientIndex(rawDb);
  await ensureDedupIndex(rawDb);
  await ensureEnrollmentTable(rawDb);
  const key = `${c.req.method} ${path}`;
  const isGuarded = GUARDED.some((re) => re.test(key));
  let exemptDeviceId = "";
  let exemptUsed = 0;
  let exemptCap = 0;
  let exemptPrefix = "exempt";
  if (isGuarded) {
    // Shared-counter check (see refreshSharedBudget): re-read the one
    // persisted total before letting guarded traffic through, so what other
    // isolates already burned counts here too. Costs 1 real D1 row per
    // guarded request; the kill-switches above already returned, so a frozen
    // or dashboard-blocked request still costs zero rows.
    await refreshSharedBudget(rawDb);
  }
  if (isGuarded && budgetState.rows >= readBudget(c.env)) {
    const allowance = await exemptUploadAllowance(c, rawDb);
    if (allowance.allowed) {
      exemptDeviceId = allowance.deviceId;
      exemptUsed = allowance.used;
      exemptCap = allowance.cap;
    } else {
      const readAllowance = await exemptReadAllowance(c, rawDb);
      if (!readAllowance.allowed) {
        return c.json({ error: "d1_budget_reached", retryAfter: nextUtcMidnight() }, 503);
      }
      exemptDeviceId = readAllowance.deviceId;
      exemptUsed = readAllowance.used;
      exemptCap = readAllowance.cap;
      exemptPrefix = "exempt-read";
    }
  }
  const rowsBefore = budgetState.rows;
  if (exemptDeviceId) {
    c.set("budgetExempt", { used: exemptUsed, cap: exemptCap, rowsBefore });
  }
  c.env.DB = wrapDb(rawDb);
  await next();
  c.env.DB = rawDb;
  // Charge this request's counted rows against the exemption's daily cap, so
  // one exempt device cannot burn the account-wide allowance unchecked.
  // Dashboard reads charge the separate "exempt-read" key, never the upload key.
  if (exemptDeviceId) {
    await recordExemptUsage(rawDb, exemptDeviceId, exemptUsed + (budgetState.rows - rowsBefore), exemptPrefix);
  }
  await persistBudget(rawDb, budgetState.rows >= readBudget(c.env));
});

app.get("/health", (c) => c.json({ ok: true }));

// --- Accounts ---------------------------------------------------------------

app.post("/v1/accounts", async (c) => {
  const body = await c.req.json().catch(() => null);
  const email = String(body?.email ?? "").toLowerCase().trim();
  const password = String(body?.password ?? "");
  if (!EMAIL_RE.test(email) || password.length < 8) return c.json({ error: "invalid_body" }, 400);

  const existing = await c.env.DB.prepare("SELECT id FROM accounts WHERE email = ?").bind(email).first();
  if (existing) return c.json({ error: "email_taken" }, 409);

  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    "INSERT INTO accounts (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind(id, email, await hashPassword(password), new Date().toISOString())
    .run();

  return c.json({ accountId: id, token: await signAccountToken(id, c.env.ANDSV_JWT_SECRET) }, 201);
});

app.post("/v1/sessions", async (c) => {
  const body = await c.req.json().catch(() => null);
  const email = String(body?.email ?? "").toLowerCase().trim();
  const password = String(body?.password ?? "");
  if (!EMAIL_RE.test(email) || password.length < 8) return c.json({ error: "invalid_body" }, 400);

  const row = await c.env.DB.prepare("SELECT id, password_hash FROM accounts WHERE email = ?")
    .bind(email)
    .first<{ id: string; password_hash: string }>();
  if (!row || !(await verifyPassword(password, row.password_hash))) {
    return c.json({ error: "invalid_credentials" }, 401);
  }
  return c.json({ accountId: row.id, token: await signAccountToken(row.id, c.env.ANDSV_JWT_SECRET) });
});

// --- Helpers ----------------------------------------------------------------

async function requireAccount(c: { req: { header: (n: string) => string | undefined }; env: Env }) {
  const token = bearer(c.req.header("authorization"));
  if (!token) return null;
  return verifyAccountToken(token, c.env.ANDSV_JWT_SECRET);
}

interface DeviceRow {
  id: string;
  name: string | null;
  platform: string | null;
  paired_at: string | null;
  consent_accepted_at: string | null;
  last_seen_at: string | null;
  blocked_apps: string | null;
  capture_settings: string | null;
  mirror_destinations: string | null;
}

function parseBlocked(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

interface MirrorDestination { id: string; name: string; url: string; pairCode?: string }
// Legacy parent-managed mirrors are ignored; servers come from the owner-signed list.

// Per-device remote config (the extended captureSettings the child reads from
// GET /v1/rules) and the child OTA update manifest contract. Identical logic
// to services/api/src/remote-config.ts — keep the two in sync.
//
// Storage: the full config JSON lives in the existing devices.capture_settings
// column. Migration-safe both ways: a pre-existing flat settings row parses
// into the extended shape with defaults filling the new sections (stored
// media values preserved), and an older server/child reading a new row still
// sees the legacy flat media fields mirrored at the top level and ignores the
// nested sections. No column migration on live D1, no second source of truth
// that could diverge from the flat fields on rollback.
interface CaptureSettings {
  version: number;
  notifications: {
    filteringEnabled: boolean;
    allApps: boolean;
    apps: string[];
    captureSummaries: boolean;
    captureGeneric: boolean;
    dedupWindowMs: number;
  };
  reader: { apps: string[] };
  media: {
    capturePhotos: boolean;
    captureVoice: boolean;
    captureVideo: boolean;
    captureCalls: boolean;
    captureDocuments: boolean;
    limitMediaSize: boolean;
    maxMediaMb: number;
    mediaWifiOnly: boolean;
  };
  location: { intervalSec: number };
  upload: { batchSize: number; retryBaseSec: number };
  watchdog: { alertAfterMin: number };
  sms: { captureSms: boolean; backfillLimit: number; reconcileIntervalMin: number };
  contacts: { captureContacts: boolean; syncIntervalMin: number };
  calendar: { captureCalendar: boolean; syncIntervalMin: number; pastDays: number; futureDays: number };
  apps: { captureInstalledApps: boolean; syncIntervalMin: number };
  features: {
    notifications: boolean;
    chatReader: boolean;
    media: boolean;
    location: boolean;
    usage: boolean;
    calls: boolean;
  };
  // Dashboard-only hide rules for Alerts. Capture/upload are unaffected:
  // the phone keeps sending everything; matching alerts are only hidden in
  // the dashboard view. Stored here so rules survive browser/device change.
  hiddenNotifications: { id: string; app: string; pattern: string }[];
  // Legacy flat mirror of `media`, for child versions that predate the nested
  // config. Always kept in sync with `media` by finalize() below.
  mediaWifiOnly: boolean;
  capturePhotos: boolean;
  captureVoice: boolean;
  captureVideo: boolean;
  captureCalls: boolean;
  captureDocuments: boolean;
  limitMediaSize: boolean;
  maxMediaMb: number;
}

// The largest media file stored no matter what the parent sets (matches
// MEDIA_HARD_CAP_MB in packages/shared).
const MEDIA_HARD_CAP_MB = 100;

function defaultCapture(): CaptureSettings {
  return finalize({
    // 0 = no config pushed yet; the child applies these defaults. The first
    // parent PUT bumps it to 1.
    version: 0,
    notifications: {
      filteringEnabled: false,
      allApps: true,
      apps: [],
      captureSummaries: true,
      captureGeneric: true,
      dedupWindowMs: 2000,
    },
    reader: { apps: [] },
    media: {
      capturePhotos: true,
      captureVoice: true,
      captureVideo: true,
      captureCalls: true,
      captureDocuments: true,
      limitMediaSize: true,
      maxMediaMb: 20,
      mediaWifiOnly: true,
    },
    location: { intervalSec: 60 },
    // batchSize is capped at 200 because POST /v1/events/batch accepts at
    // most 200 events; a larger config value would make every upload fail.
    upload: { batchSize: 100, retryBaseSec: 30 },
    watchdog: { alertAfterMin: 30 },
    // SMS / contacts / calendar / installed-apps capture: all ON by default;
    // each section toggle is authoritative for its kind.
    sms: { captureSms: true, backfillLimit: 5000, reconcileIntervalMin: 60 },
    contacts: { captureContacts: true, syncIntervalMin: 360 },
    calendar: { captureCalendar: true, syncIntervalMin: 360, pastDays: 30, futureDays: 90 },
    apps: { captureInstalledApps: true, syncIntervalMin: 1440 },
    features: {
      notifications: true,
      chatReader: true,
      media: true,
      location: true,
      usage: true,
      calls: true,
    },
    hiddenNotifications: [],
    mediaWifiOnly: true,
    capturePhotos: true,
    captureVoice: true,
    captureVideo: true,
    captureCalls: true,
    captureDocuments: true,
    limitMediaSize: true,
    maxMediaMb: 20,
  });
}

/** Mirror `media` into the legacy flat fields (nested wins) and return cfg. */
function finalize(cfg: CaptureSettings): CaptureSettings {
  cfg.mediaWifiOnly = cfg.media.mediaWifiOnly;
  cfg.capturePhotos = cfg.media.capturePhotos;
  cfg.captureVoice = cfg.media.captureVoice;
  cfg.captureVideo = cfg.media.captureVideo;
  cfg.captureCalls = cfg.media.captureCalls;
  cfg.captureDocuments = cfg.media.captureDocuments;
  cfg.limitMediaSize = cfg.media.limitMediaSize;
  cfg.maxMediaMb = cfg.media.maxMediaMb;
  return cfg;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);
const clampInt = (v: unknown, fallback: number, min: number, max: number): number =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.min(max, Math.max(min, Math.round(v)))
    : fallback;
function appList(v: unknown, fallback: string[]): string[] {
  if (!Array.isArray(v)) return [...fallback];
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== "string") continue;
    const s = x.trim().slice(0, 200);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 200) break;
  }
  return out;
}

/**
 * Parse stored config JSON (or an update object) over `base`: fields present
 * and valid in the input win, everything else keeps the base value. Legacy
 * flat media fields are applied first, then the nested `media` section, so a
 * row written by an old server (flat only) and a row written by a new one
 * (nested + mirrored flat) both parse to the same media values.
 */
function parseCapture(
  raw: string | unknown | null | undefined,
  base: CaptureSettings = defaultCapture(),
): CaptureSettings {
  let v: unknown = raw;
  if (typeof raw === "string") {
    if (!raw) return finalize(structuredClone(base));
    try {
      v = JSON.parse(raw);
    } catch {
      return finalize(structuredClone(base));
    }
  }
  if (!isObj(v)) return finalize(structuredClone(base));
  const cfg = structuredClone(base);

  if (typeof v.version === "number" && Number.isInteger(v.version) && v.version >= 0) {
    cfg.version = Math.min(v.version, 2_147_483_647);
  }
  // Legacy flat media fields.
  cfg.media.mediaWifiOnly = bool(v.mediaWifiOnly, cfg.media.mediaWifiOnly);
  cfg.media.capturePhotos = bool(v.capturePhotos, cfg.media.capturePhotos);
  cfg.media.captureVoice = bool(v.captureVoice, cfg.media.captureVoice);
  cfg.media.captureVideo = bool(v.captureVideo, cfg.media.captureVideo);
  cfg.media.captureCalls = bool(v.captureCalls, cfg.media.captureCalls);
  cfg.media.captureDocuments = bool(v.captureDocuments, cfg.media.captureDocuments);
  cfg.media.limitMediaSize = bool(v.limitMediaSize, cfg.media.limitMediaSize);
  cfg.media.maxMediaMb = clampInt(v.maxMediaMb, cfg.media.maxMediaMb, 1, MEDIA_HARD_CAP_MB);

  const n = isObj(v.notifications) ? v.notifications : {};
  cfg.notifications.filteringEnabled = bool(n.filteringEnabled, cfg.notifications.filteringEnabled);
  cfg.notifications.allApps = bool(n.allApps, cfg.notifications.allApps);
  cfg.notifications.apps = appList(n.apps, cfg.notifications.apps);
  cfg.notifications.captureSummaries = bool(n.captureSummaries, cfg.notifications.captureSummaries);
  cfg.notifications.captureGeneric = bool(n.captureGeneric, cfg.notifications.captureGeneric);
  cfg.notifications.dedupWindowMs = clampInt(n.dedupWindowMs, cfg.notifications.dedupWindowMs, 0, 60_000);

  const r = isObj(v.reader) ? v.reader : {};
  cfg.reader.apps = appList(r.apps, cfg.reader.apps);

  const m = isObj(v.media) ? v.media : {};
  cfg.media.capturePhotos = bool(m.capturePhotos, cfg.media.capturePhotos);
  cfg.media.captureVoice = bool(m.captureVoice, cfg.media.captureVoice);
  cfg.media.captureVideo = bool(m.captureVideo, cfg.media.captureVideo);
  cfg.media.captureCalls = bool(m.captureCalls, cfg.media.captureCalls);
  cfg.media.captureDocuments = bool(m.captureDocuments, cfg.media.captureDocuments);
  cfg.media.limitMediaSize = bool(m.limitMediaSize, cfg.media.limitMediaSize);
  cfg.media.maxMediaMb = clampInt(m.maxMediaMb, cfg.media.maxMediaMb, 1, MEDIA_HARD_CAP_MB);
  cfg.media.mediaWifiOnly = bool(m.mediaWifiOnly, cfg.media.mediaWifiOnly);

  const l = isObj(v.location) ? v.location : {};
  cfg.location.intervalSec = clampInt(l.intervalSec, cfg.location.intervalSec, 10, 86_400);

  const u = isObj(v.upload) ? v.upload : {};
  cfg.upload.batchSize = clampInt(u.batchSize, cfg.upload.batchSize, 1, 200);
  cfg.upload.retryBaseSec = clampInt(u.retryBaseSec, cfg.upload.retryBaseSec, 5, 3600);

  const w = isObj(v.watchdog) ? v.watchdog : {};
  cfg.watchdog.alertAfterMin = clampInt(w.alertAfterMin, cfg.watchdog.alertAfterMin, 5, 1440);

  const sms = isObj(v.sms) ? v.sms : {};
  cfg.sms.captureSms = bool(sms.captureSms, cfg.sms.captureSms);
  cfg.sms.backfillLimit = clampInt(sms.backfillLimit, cfg.sms.backfillLimit, 0, 50_000);
  cfg.sms.reconcileIntervalMin = clampInt(sms.reconcileIntervalMin, cfg.sms.reconcileIntervalMin, 5, 1440);

  const ct = isObj(v.contacts) ? v.contacts : {};
  cfg.contacts.captureContacts = bool(ct.captureContacts, cfg.contacts.captureContacts);
  cfg.contacts.syncIntervalMin = clampInt(ct.syncIntervalMin, cfg.contacts.syncIntervalMin, 15, 10_080);

  const cal = isObj(v.calendar) ? v.calendar : {};
  cfg.calendar.captureCalendar = bool(cal.captureCalendar, cfg.calendar.captureCalendar);
  cfg.calendar.syncIntervalMin = clampInt(cal.syncIntervalMin, cfg.calendar.syncIntervalMin, 15, 10_080);
  cfg.calendar.pastDays = clampInt(cal.pastDays, cfg.calendar.pastDays, 0, 365);
  cfg.calendar.futureDays = clampInt(cal.futureDays, cfg.calendar.futureDays, 0, 730);

  const ap = isObj(v.apps) ? v.apps : {};
  cfg.apps.captureInstalledApps = bool(ap.captureInstalledApps, cfg.apps.captureInstalledApps);
  cfg.apps.syncIntervalMin = clampInt(ap.syncIntervalMin, cfg.apps.syncIntervalMin, 60, 10_080);

  const f = isObj(v.features) ? v.features : {};
  cfg.features.notifications = bool(f.notifications, cfg.features.notifications);
  cfg.features.chatReader = bool(f.chatReader, cfg.features.chatReader);
  cfg.features.media = bool(f.media, cfg.features.media);
  cfg.features.location = bool(f.location, cfg.features.location);
  cfg.features.usage = bool(f.usage, cfg.features.usage);
  cfg.features.calls = bool(f.calls, cfg.features.calls);

  if (Array.isArray(v.hiddenNotifications)) {
    cfg.hiddenNotifications = v.hiddenNotifications
      .filter((r): r is Record<string, unknown> => isObj(r))
      .map((r) => ({
        id: typeof r.id === "string" ? r.id.slice(0, 64) : "",
        app: typeof r.app === "string" ? r.app.slice(0, 200) : "",
        pattern: typeof r.pattern === "string" ? r.pattern.slice(0, 500) : "",
      }))
      .filter((r) => r.id && r.pattern)
      .slice(0, 200);
  }

  return finalize(cfg);
}

/**
 * Strict shape check for a parent config PUT: known fields, when present,
 * must have the right type (numbers are clamped by parseCapture, not
 * rejected for being out of range). Unknown fields are ignored/stripped.
 * The legacy PUT /v1/devices/:id/rules path stays lenient as before.
 */
function validateRemoteConfigUpdate(v: unknown): boolean {
  if (!isObj(v)) return false;
  const boolFields = (o: Record<string, unknown>, keys: string[]) =>
    keys.every((k) => o[k] === undefined || typeof o[k] === "boolean");
  const numFields = (o: Record<string, unknown>, keys: string[]) =>
    keys.every((k) => o[k] === undefined || (typeof o[k] === "number" && Number.isFinite(o[k])));
  const appsField = (o: Record<string, unknown>) =>
    o.apps === undefined ||
    (Array.isArray(o.apps) && o.apps.length <= 200 && o.apps.every((x) => typeof x === "string" && x.length <= 200));
  const section = (k: string): Record<string, unknown> | null =>
    v[k] === undefined ? {} : isObj(v[k]) ? v[k] : null;

  if (
    v.version !== undefined &&
    !(typeof v.version === "number" && Number.isInteger(v.version) && v.version >= 0 && v.version <= 2_147_483_647)
  ) {
    return false;
  }
  const flatBools = [
    "mediaWifiOnly", "capturePhotos", "captureVoice", "captureVideo",
    "captureCalls", "captureDocuments", "limitMediaSize",
  ];
  if (!boolFields(v, flatBools) || !numFields(v, ["maxMediaMb"])) return false;

  const n = section("notifications");
  if (!n || !boolFields(n, ["filteringEnabled", "allApps", "captureSummaries", "captureGeneric"]) ||
      !numFields(n, ["dedupWindowMs"]) || !appsField(n)) return false;
  const r = section("reader");
  if (!r || !appsField(r)) return false;
  const m = section("media");
  if (!m || !boolFields(m, flatBools) || !numFields(m, ["maxMediaMb"])) return false;
  const l = section("location");
  if (!l || !numFields(l, ["intervalSec"])) return false;
  const u = section("upload");
  if (!u || !numFields(u, ["batchSize", "retryBaseSec"])) return false;
  const w = section("watchdog");
  if (!w || !numFields(w, ["alertAfterMin"])) return false;
  const sms = section("sms");
  if (!sms || !boolFields(sms, ["captureSms"]) ||
      !numFields(sms, ["backfillLimit", "reconcileIntervalMin"])) return false;
  const ct = section("contacts");
  if (!ct || !boolFields(ct, ["captureContacts"]) || !numFields(ct, ["syncIntervalMin"])) return false;
  const cal = section("calendar");
  if (!cal || !boolFields(cal, ["captureCalendar"]) ||
      !numFields(cal, ["syncIntervalMin", "pastDays", "futureDays"])) return false;
  const ap = section("apps");
  if (!ap || !boolFields(ap, ["captureInstalledApps"]) || !numFields(ap, ["syncIntervalMin"])) return false;
  const f = section("features");
  if (!f || !boolFields(f, ["notifications", "chatReader", "media", "location", "usage", "calls"])) return false;
  if (v.hiddenNotifications !== undefined) {
    if (!Array.isArray(v.hiddenNotifications) || v.hiddenNotifications.length > 200) return false;
    for (const r of v.hiddenNotifications) {
      if (!isObj(r)) return false;
      if (typeof r.id !== "string" || !r.id || r.id.length > 64) return false;
      if (typeof r.app !== "string" || r.app.length > 200) return false;
      if (typeof r.pattern !== "string" || !r.pattern || r.pattern.length > 500) return false;
    }
  }
  return true;
}

/**
 * Apply a parent update over the current config and set the version: a
 * supplied version higher than the current one is kept, otherwise the
 * version auto-increments so the child can tell the config changed.
 */
function applyRemoteConfigUpdate(current: CaptureSettings, update: unknown): CaptureSettings {
  const merged = parseCapture(update, current);
  // Precedence for UPDATES (not stored-row parsing): explicit flat media
  // fields win over the nested media section. The dashboard Capture panel
  // edits the flat fields; if a payload also carries a stale nested media{}
  // (older dashboard seeded from the full config), nested must not silently
  // override the user's explicit flat change. finalize() then mirrors the
  // winning values back into both shapes, so stored rows stay consistent
  // and /v1/rules output is unchanged. (Mirror of services/api.)
  if (isObj(update)) {
    merged.media.mediaWifiOnly = bool(update.mediaWifiOnly, merged.media.mediaWifiOnly);
    merged.media.capturePhotos = bool(update.capturePhotos, merged.media.capturePhotos);
    merged.media.captureVoice = bool(update.captureVoice, merged.media.captureVoice);
    merged.media.captureVideo = bool(update.captureVideo, merged.media.captureVideo);
    merged.media.captureCalls = bool(update.captureCalls, merged.media.captureCalls);
    merged.media.captureDocuments = bool(update.captureDocuments, merged.media.captureDocuments);
    merged.media.limitMediaSize = bool(update.limitMediaSize, merged.media.limitMediaSize);
    merged.media.maxMediaMb = clampInt(update.maxMediaMb, merged.media.maxMediaMb, 1, MEDIA_HARD_CAP_MB);
  }
  const supplied = isObj(update) && typeof update.version === "number" && Number.isInteger(update.version)
    ? update.version
    : null;
  merged.version = supplied !== null && supplied > current.version ? supplied : current.version + 1;
  return finalize(merged);
}

// --- Remote commands ---------------------------------------------------------

const COMMAND_TYPES = [
  "lock",
  "unlock",
  "capture_now",
  "status_now",
  "sync_now",
] as const;
type CommandType = (typeof COMMAND_TYPES)[number];

// --- Child OTA update manifest ----------------------------------------------
// The APK itself is hosted at an external https URL (uploaded by the owner);
// the server only stores and serves this manifest. `signature` is the owner's
// Ed25519 signature over "child|{versionCode}|{versionName}|{url}|{sha256}",
// produced by the owner signing step — the server never holds the private key
// and does not verify it; the child verifies before installing.

interface AppUpdateManifest {
  app: "child";
  versionCode: number;
  versionName: string;
  url: string;
  sha256: string;
  signature: string;
  notes: string;
}

function validateAppUpdateManifest(
  body: unknown,
): { ok: true; manifest: AppUpdateManifest } | { ok: false } {
  if (!isObj(body)) return { ok: false };
  const app = body.app === undefined ? "child" : body.app;
  if (app !== "child") return { ok: false };
  const { versionCode, versionName, url, sha256, signature } = body;
  const notes = body.notes === undefined ? "" : body.notes;
  if (
    typeof versionCode !== "number" || !Number.isInteger(versionCode) ||
    versionCode < 1 || versionCode > 2_147_483_647
  ) return { ok: false };
  if (typeof versionName !== "string" || !versionName.trim() || versionName.length > 64) return { ok: false };
  if (typeof url !== "string" || url.length > 2048) return { ok: false };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return { ok: false };
  if (typeof sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(sha256)) return { ok: false };
  // Base64 / base64url / hex encodings of an Ed25519 signature all fit this.
  if (typeof signature !== "string" || !/^[A-Za-z0-9+/=_-]{32,512}$/.test(signature)) return { ok: false };
  if (typeof notes !== "string" || notes.length > 2000) return { ok: false };
  return {
    ok: true,
    manifest: {
      app: "child",
      versionCode,
      versionName: versionName.trim(),
      url,
      sha256: sha256.toLowerCase(),
      signature,
      notes,
    },
  };
}

function toSummary(r: DeviceRow) {
  return {
    id: r.id,
    name: r.name,
    platform: r.platform,
    pairedAt: r.paired_at,
    consentAcceptedAt: r.consent_accepted_at,
    lastSeenAt: r.last_seen_at,
    blockedApps: parseBlocked(r.blocked_apps),
    captureSettings: parseCapture(r.capture_settings),
    // Legacy field: servers come from the owner-signed list now, parents cannot
    // add/remove them. Always [] (column kept for backward compatibility).
    mirrorDestinations: [] as MirrorDestination[],
  };
}

const DEVICE_COLS =
  "id, name, platform, paired_at, consent_accepted_at, last_seen_at, blocked_apps, capture_settings, mirror_destinations";

// --- Devices ----------------------------------------------------------------

app.post("/v1/devices", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const name = body?.name == null ? null : String(body.name).slice(0, 100);

  const id = crypto.randomUUID();
  const pairCode = randomPairCode();
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO devices (id, account_id, name, pair_code, pair_code_expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, accountId, name, pairCode, new Date(now + PAIR_CODE_TTL_MS).toISOString(), new Date(now).toISOString())
    .run();

  return c.json({ deviceId: id, pairCode, pairCodeExpiresInMs: PAIR_CODE_TTL_MS }, 201);
});

app.get("/v1/devices", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const { results } = await c.env.DB.prepare(
    `SELECT ${DEVICE_COLS} FROM devices WHERE account_id = ? ORDER BY created_at DESC`,
  )
    .bind(accountId)
    .all<DeviceRow>();
  return c.json({ devices: results.map(toSummary) });
});

app.get("/v1/devices/:id", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const row = await c.env.DB.prepare(
    `SELECT ${DEVICE_COLS} FROM devices WHERE id = ? AND account_id = ?`,
  )
    .bind(c.req.param("id"), accountId)
    .first<DeviceRow>();
  if (!row) return c.json({ error: "not_found" }, 404);
  return c.json({ device: toSummary(row) });
});

// Regenerate a pairing code for an existing device, so the parent can re-link the same device
// entry (e.g. after reinstalling the app on the phone). Resets the paired state and old token.
app.post("/v1/devices/:id/pair-code", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const id = c.req.param("id");
  const owned = await c.env.DB.prepare("SELECT id FROM devices WHERE id = ? AND account_id = ?")
    .bind(id, accountId)
    .first();
  if (!owned) return c.json({ error: "not_found" }, 404);
  const pairCode = randomPairCode();
  const now = Date.now();
  await c.env.DB.prepare(
    `UPDATE devices
       SET pair_code = ?, pair_code_expires_at = ?, paired_at = NULL, device_token_hash = NULL
     WHERE id = ?`,
  )
    .bind(pairCode, new Date(now + PAIR_CODE_TTL_MS).toISOString(), id)
    .run();
  return c.json({ pairCode, pairCodeExpiresInMs: PAIR_CODE_TTL_MS });
});

// Delete a device and everything it reported (events + queued commands).
app.delete("/v1/devices/:id", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const id = c.req.param("id");
  const owned = await c.env.DB.prepare("SELECT id FROM devices WHERE id = ? AND account_id = ?")
    .bind(id, accountId)
    .first();
  if (!owned) return c.json({ error: "not_found" }, 404);
  // Children before parents (foreign keys): geofence state references both the
  // device and the zone, so it must go first or the delete fails.
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM geofence_state WHERE device_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM geofences WHERE device_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM events WHERE device_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM commands WHERE device_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM watch_terms WHERE device_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM enrollment_codes WHERE device_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(id),
  ]);
  // Remove the device's uploaded media from R2 too, so files are not orphaned.
  if (c.env.MEDIA) {
    let cursor: string | undefined;
    do {
      const listed = await c.env.MEDIA.list({ prefix: `media/${id}/`, cursor });
      if (listed.objects.length) await c.env.MEDIA.delete(listed.objects.map((o) => o.key));
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
  return c.json({ deleted: true });
});

// --- Pairing ----------------------------------------------------------------

app.post("/v1/pairing", async (c) => {
  const body = await c.req.json().catch(() => null);
  const pairCode = String(body?.pairCode ?? "");
  const deviceName = String(body?.deviceName ?? "").slice(0, 100);
  const platform = body?.platform;
  const appVersion = String(body?.appVersion ?? "");
  const consentAcceptedAt = String(body?.consentAcceptedAt ?? "");

  if (!pairCode || !deviceName || platform !== "android" || !appVersion) {
    return c.json({ error: "invalid_body" }, 400);
  }
  if (!consentAcceptedAt || Number.isNaN(new Date(consentAcceptedAt).getTime())) {
    return c.json({ error: "consent_required" }, 400);
  }

  const device = await c.env.DB.prepare(
    "SELECT id, pair_code_expires_at, paired_at FROM devices WHERE pair_code = ?",
  )
    .bind(pairCode)
    .first<{ id: string; pair_code_expires_at: string | null; paired_at: string | null }>();

  if (!device) return c.json({ error: "invalid_pair_code" }, 404);
  if (device.paired_at) return c.json({ error: "already_paired" }, 409);
  if (!device.pair_code_expires_at || new Date(device.pair_code_expires_at).getTime() < Date.now()) {
    return c.json({ error: "pair_code_expired" }, 410);
  }

  const token = randomToken();
  const now = new Date().toISOString();
  await c.env.DB.prepare(
    `UPDATE devices
       SET name = ?, platform = ?, app_version = ?, device_token_hash = ?,
           paired_at = ?, consent_accepted_at = ?, last_seen_at = ?,
           pair_code = NULL, pair_code_expires_at = NULL
     WHERE id = ?`,
  )
    .bind(deviceName, platform, appVersion, await hashToken(token), now, consentAcceptedAt, now, device.id)
    .run();

  return c.json({ deviceId: device.id, deviceToken: token }, 201);
});

// --- Owner-signed server list + auto-enrollment ------------------------------
// GET /v1/server-list serves the signed list (bundled v1 or the operator's
// ANDSV_SERVER_LIST_JSON override). No auth: the signature is the trust anchor
// and clients verify it. A phone paired on main gets a one-time enrollment
// code and presents it to a mirror, which calls back to main to verify
// (peek first, so 409 account_required does not consume the code), then
// consumes it and creates its own paired device row.

app.get("/v1/server-list", (c) => {
  c.header("cache-control", "public, max-age=300");
  return c.json(resolveSignedServerList(c.env.ANDSV_SERVER_LIST_JSON));
});

interface EnrollmentRow {
  id: string;
  email: string;
  device_name: string | null;
  consent_accepted_at: string | null;
  expires_at: string;
  used_at: string | null;
}

type VerifyResult =
  | { ok: true; email: string; deviceName: string | null; consentAcceptedAt: string | null }
  | { ok: false; status: 401 | 410 | 502; error: string };

async function verifyEnrollmentCode(env: Env, code: string, peek: boolean): Promise<VerifyResult> {
  const row = await env.DB.prepare(
    "SELECT id, email, device_name, consent_accepted_at, expires_at, used_at FROM enrollment_codes WHERE code_hash = ?",
  )
    .bind(await hashToken(code))
    .first<EnrollmentRow>();
  if (!row) return { ok: false, status: 401, error: "invalid_enrollment_code" };
  if (row.used_at) return { ok: false, status: 410, error: "enrollment_code_used" };
  const now = new Date().toISOString();
  if (row.expires_at <= now) return { ok: false, status: 410, error: "enrollment_code_expired" };
  if (!peek) {
    // Atomic single-use consume: only the first caller flips used_at.
    const res = await env.DB.prepare(
      "UPDATE enrollment_codes SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?",
    )
      .bind(now, row.id, now)
      .run();
    if (res.meta.changes !== 1) return { ok: false, status: 410, error: "enrollment_code_used" };
  }
  return { ok: true, email: row.email, deviceName: row.device_name, consentAcceptedAt: row.consent_accepted_at };
}

async function callMainVerify(env: Env, mainUrl: string, code: string, peek: boolean): Promise<VerifyResult> {
  const base = (env.ANDSV_ENROLL_MAIN_OVERRIDE || mainUrl).replace(/\/+$/, "");
  let res: Response;
  try {
    res = await fetch(`${base}/v1/enrollment-codes/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, peek }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, status: 502, error: "main_unreachable" };
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    if (res.status === 401 || res.status === 410) {
      return {
        ok: false,
        status: res.status,
        error: typeof body?.error === "string" ? body.error : "invalid_enrollment_code",
      };
    }
    return { ok: false, status: 502, error: "main_verify_failed" };
  }
  if (!body || typeof body.email !== "string" || !body.email) {
    return { ok: false, status: 502, error: "main_verify_failed" };
  }
  return {
    ok: true,
    email: body.email,
    deviceName: typeof body.deviceName === "string" ? body.deviceName : null,
    consentAcceptedAt: typeof body.consentAcceptedAt === "string" ? body.consentAcceptedAt : null,
  };
}

// A paired phone (device-token auth) asks main for a one-time enrollment code
// bound to device + account email + device name + consent. A new code
// supersedes unused older ones for the same device.
app.post("/v1/enrollment-codes", async (c) => {
  const token = bearer(c.req.header("authorization"));
  if (!token) return c.json({ error: "invalid_device_token" }, 401);
  const device = await c.env.DB.prepare(
    `SELECT d.id, d.account_id, d.name, d.consent_accepted_at, a.email
       FROM devices d JOIN accounts a ON a.id = d.account_id
      WHERE d.device_token_hash = ?`,
  )
    .bind(await hashToken(token))
    .first<{ id: string; account_id: string; name: string | null; consent_accepted_at: string | null; email: string }>();
  if (!device) return c.json({ error: "invalid_device_token" }, 401);
  if (!device.consent_accepted_at) return c.json({ error: "consent_not_recorded" }, 403);

  const code = randomToken(32); // 256-bit, stored only as a hash
  const now = Date.now();
  const expiresAt = new Date(now + ENROLLMENT_CODE_TTL_MS).toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE enrollment_codes SET used_at = ? WHERE device_id = ? AND used_at IS NULL")
      .bind(new Date(now).toISOString(), device.id),
    c.env.DB.prepare(
      `INSERT INTO enrollment_codes
         (id, code_hash, device_id, account_id, email, device_name, consent_accepted_at, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      await hashToken(code),
      device.id,
      device.account_id,
      device.email,
      device.name,
      device.consent_accepted_at,
      expiresAt,
      new Date(now).toISOString(),
    ),
  ]);
  return c.json({ code, expiresAt }, 201);
});

// Server-to-server: a mirror verifies a code against main. { peek: true }
// returns the bound identity WITHOUT consuming; without peek it consumes.
app.post("/v1/enrollment-codes/verify", async (c) => {
  const body = await c.req.json().catch(() => null);
  const code = typeof body?.code === "string" ? body.code : "";
  if (!code || code.length > 200) return c.json({ error: "invalid_body" }, 400);
  const result = await verifyEnrollmentCode(c.env, code, body?.peek === true);
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json({
    email: result.email,
    deviceName: result.deviceName,
    consentAcceptedAt: result.consentAcceptedAt,
  });
});

// The phone enrolls itself on this (mirror) server: mainUrl must exactly match
// a server in the signed list (the code issuer; main normally, old main after a role swap), which is also the only URL this server
// will call back to (no SSRF via a phone-supplied URL).
app.post("/v1/enroll", async (c) => {
  const body = await c.req.json().catch(() => null);
  const code = typeof body?.code === "string" ? body.code : "";
  const mainUrl = typeof body?.mainUrl === "string" ? body.mainUrl : "";
  if (!code || code.length > 200 || !mainUrl || mainUrl.length > 300) {
    return c.json({ error: "invalid_body" }, 400);
  }
  const main = findServerByUrl(resolveSignedServerList(c.env.ANDSV_SERVER_LIST_JSON), mainUrl);
  if (!main) return c.json({ error: "invalid_main_url" }, 400);

  // Peek first: no local account yet -> 409 WITHOUT consuming the code.
  const peeked = await callMainVerify(c.env, mainUrl, code, true);
  if (!peeked.ok) return c.json({ error: peeked.error }, peeked.status);
  if (!peeked.consentAcceptedAt || Number.isNaN(Date.parse(peeked.consentAcceptedAt))) {
    return c.json({ error: "main_verify_failed" }, 502);
  }
  const account = await c.env.DB.prepare("SELECT id FROM accounts WHERE email = ?")
    .bind(peeked.email.toLowerCase())
    .first<{ id: string }>();
  if (!account) return c.json({ error: "account_required" }, 409);

  const consumed = await callMainVerify(c.env, mainUrl, code, false);
  if (!consumed.ok) return c.json({ error: consumed.error }, consumed.status);
  if (consumed.email.toLowerCase() !== peeked.email.toLowerCase()) {
    return c.json({ error: "main_verify_failed" }, 502);
  }

  const deviceId = crypto.randomUUID();
  const token = randomToken();
  const now = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO devices
       (id, account_id, name, platform, app_version, device_token_hash, paired_at,
        consent_accepted_at, last_seen_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      deviceId,
      account.id,
      typeof body?.deviceName === "string" && body.deviceName ? body.deviceName.slice(0, 100) : consumed.deviceName,
      typeof body?.platform === "string" && body.platform ? body.platform.slice(0, 32) : "android",
      typeof body?.appVersion === "string" && body.appVersion ? body.appVersion.slice(0, 64) : null,
      await hashToken(token),
      now,
      consumed.consentAcceptedAt,
      now,
      now,
    )
    .run();
  return c.json({ deviceId, deviceToken: token }, 201);
});

// --- Events -----------------------------------------------------------------

async function authDevice(
  c: { req: { header: (n: string) => string | undefined }; env: Env },
): Promise<{ id: string; consent: string | null } | null> {
  const token = bearer(c.req.header("authorization"));
  if (!token) return null;
  const device = await c.env.DB.prepare(
    "SELECT id, consent_accepted_at FROM devices WHERE device_token_hash = ?",
  )
    .bind(await hashToken(token))
    .first<{ id: string; consent_accepted_at: string | null }>();
  return device ? { id: device.id, consent: device.consent_accepted_at } : null;
}

interface InEvent {
  kind: string;
  capturedAt: string;
  payload?: unknown;
  clientId?: string;
  // Source tag ("sms", "contacts", ...); may also ride inside the payload.
  source?: string;
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Derive the plaintext source tag and content fingerprint (dedup_key). Messages: "chat" (on-screen
 * accessibility reader), "sms" (SMS provider), "raw" (testing-only), else "notification", so each
 * can be queried as its own list; the fingerprint folds the day so the reader re-reading the same
 * visible screen is collapsed, but a genuine repeat on another day is kept. Contact/calendar/apps
 * events get their canonical source ("contacts"/"calendar"/"installed") and a fingerprint over the
 * whole payload (minus sync-meta keys), so unchanged re-syncs collapse while edits store as new
 * rows. Other kinds get no source/dedup (locations and usage are legitimately dense). clientId
 * dedup applies to every kind.
 *
 * The content key is the same fingerprint WITHOUT the conversation name or sender: for incoming
 * messages the sender IS the conversation name, so neither can be part of the match. It is stored
 * only on "Unknown chat" rows, so a later titled re-read of the same message can find the row it
 * belongs to and re-attribute it instead of storing a duplicate.
 */
type EventMeta = { source: string | null; dedupKey: string | null; contentKey: string | null };

function normalizeEvent(input: InEvent, now: string): InEvent {
  const kind = input.kind.trim().slice(0, 80) || "unknown";
  const capturedAt = Number.isFinite(Date.parse(input.capturedAt)) ? input.capturedAt : now;
  return { ...input, kind, capturedAt };
}

/**
 * Batch dedup (2026-12-11): one batched lookup per key replaces the
 * per-event lookups. A 200-event batch used to run up to 3 lookups per
 * event (client_id, dedup_key, content_key) — 600 queries, each of which
 * could scan the device's table when an index was missing. The batch
 * handler now pre-fetches every row the batch could collide with in three
 * IN queries (one per key, chunked at 50 bound values so D1's per-statement
 * parameter cap is never near), then works from those maps. The guard
 * still counts the batched lookups' real meta.rows_read, so a scan still
 * trips it — there are just far fewer scans.
 *
 * The maps are authoritative for the batch: rows inserted earlier in the
 * batch are added as the loop runs, and a merge consumes its content-key
 * entry, so a later copy in the same batch sees exactly what the old
 * sequential per-event lookups would have seen — no duplicates slip
 * through, and nothing stored before is stored twice.
 */
interface BatchDedup {
  byClient: Map<string, string>;
  byDedup: Map<string, string>;
  // Unknown-chat rows a later titled copy can re-attribute, keyed by
  // content key: the earliest-received row per key (the old lookup's
  // ORDER BY received_at ASC LIMIT 1). dedupKey is the row's current
  // fingerprint, so a merge can retire it from byDedup when the row is
  // re-attributed under a new fingerprint.
  byContent: Map<string, { id: string; dedupKey: string | null; receivedAt: string }>;
}

const BATCH_LOOKUP_CHUNK = 50;

async function lookupKeyBatch(
  db: D1Database,
  deviceId: string,
  column: "client_id" | "dedup_key" | "content_key",
  keys: string[],
): Promise<{ id: string; key: string; dedupKey: string | null; receivedAt: string }[]> {
  // No ORDER BY here on purpose: with one, SQLite preferred the
  // (device_id, received_at) index to avoid a sort and scanned the
  // device's whole table per chunk instead of seeking the (device_id, key)
  // index — measured at ~6,000 rows per 50-key chunk even with the key
  // index present. The content-key caller picks the earliest row per key
  // in JS instead (see preloadBatchDedup).
  const out: { id: string; key: string; dedupKey: string | null; receivedAt: string }[] = [];
  const extra = column === "content_key" ? ", dedup_key, received_at" : ", received_at";
  for (let i = 0; i < keys.length; i += BATCH_LOOKUP_CHUNK) {
    const chunk = keys.slice(i, i + BATCH_LOOKUP_CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    const { results } = await db
      .prepare(
        `SELECT id, ${column} AS k${extra} FROM events WHERE device_id = ? AND ${column} IN (${placeholders})`,
      )
      .bind(deviceId, ...chunk)
      .all<{ id: string; k: string; dedup_key?: string | null; received_at: string }>();
    for (const r of results) {
      out.push({ id: r.id, key: r.k, dedupKey: r.dedup_key ?? null, receivedAt: r.received_at });
    }
  }
  return out;
}

async function preloadBatchDedup(
  env: Env,
  deviceId: string,
  items: { event: InEvent; meta: EventMeta }[],
  testing: boolean,
): Promise<BatchDedup> {
  const byClient = new Map<string, string>();
  const byDedup = new Map<string, string>();
  const byContent = new Map<string, { id: string; dedupKey: string | null; receivedAt: string }>();
  const clientIds = [...new Set(items.map((it) => it.event.clientId).filter((x): x is string => !!x))];
  if (clientIds.length) {
    for (const row of await lookupKeyBatch(env.DB, deviceId, "client_id", clientIds)) {
      if (!byClient.has(row.key)) byClient.set(row.key, row.id);
    }
  }
  if (!testing) {
    const dedupKeys = [...new Set(items.map((it) => it.meta.dedupKey).filter((x): x is string => !!x))];
    if (dedupKeys.length) {
      for (const row of await lookupKeyBatch(env.DB, deviceId, "dedup_key", dedupKeys)) {
        if (!byDedup.has(row.key)) byDedup.set(row.key, row.id);
      }
    }
    // Only titled chat messages can merge, so only their content keys are
    // worth preloading — unknown rows are the only ones that carry one.
    const contentKeys = [
      ...new Set(
        items
          .filter((it) => {
            if (it.event.kind !== "message" || it.meta.source !== "chat" || !it.meta.contentKey) return false;
            const conv = String(((it.event.payload ?? {}) as Record<string, unknown>).conversation ?? "");
            return !!conv && !conv.startsWith("Unknown chat");
          })
          .map((it) => it.meta.contentKey as string),
      ),
    ];
    if (contentKeys.length) {
      for (const row of await lookupKeyBatch(env.DB, deviceId, "content_key", contentKeys)) {
        // Earliest received_at per key, like the old ORDER BY received_at
        // ASC LIMIT 1 lookup; ties keep the first row seen.
        const prev = byContent.get(row.key);
        if (!prev || row.receivedAt < prev.receivedAt) {
          byContent.set(row.key, { id: row.id, dedupKey: row.dedupKey, receivedAt: row.receivedAt });
        }
      }
    }
  }
  return { byClient, byDedup, byContent };
}

// Kinds added with SMS/contacts/calendar/installed-apps capture, mapped to
// their canonical plaintext source tag. The tag is stored whatever the child
// sent (payload.source, top-level source, or neither), so kind/source filters
// always find these rows under the contract values.
const NEW_KIND_SOURCE: Record<string, string> = {
  contact: "contacts",
  calendar: "calendar",
  apps: "installed",
};

// Payload keys that describe the sync itself, not the captured content; they
// are left out of the dedup fingerprint so a periodic re-sync of unchanged
// contacts/calendar/apps collapses instead of storing a copy every time.
// Everything else counts: an edited contact or calendar event fingerprints
// differently and is stored as a new row (history kept, nothing dropped).
const VOLATILE_PAYLOAD_KEYS = new Set(["syncedAt", "syncAt", "reportedAt", "generatedAt", "capturedAt"]);

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${canonicalJson(val)}`).join(",")}}`;
}

function dedupPayload(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return payload ?? null;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(payload as Record<string, unknown>)) {
    if (!VOLATILE_PAYLOAD_KEYS.has(k)) out[k] = val;
  }
  return out;
}

/** First present, non-empty payload field among `keys`, as a string. */
function firstVal(p: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = p[k];
    if (v !== undefined && v !== null && v !== "") return String(v);
  }
  return "";
}

async function eventMeta(
  deviceId: string,
  e: InEvent,
): Promise<EventMeta> {
  const newSource = NEW_KIND_SOURCE[e.kind];
  if (newSource) {
    const parts = [deviceId, e.kind, newSource, canonicalJson(dedupPayload(e.payload))].join("\u0000");
    return { source: newSource, dedupKey: await sha256Hex(parts), contentKey: null };
  }
  if (e.kind !== "message") return { source: null, dedupKey: null, contentKey: null };
  const p = (e.payload ?? {}) as Record<string, unknown>;
  // "raw" is the testing-only unfiltered capture; keep it as its own source so it never mixes into
  // the chat or alert lists. "sms" is the SMS provider capture, its own list too.
  const rawSource = typeof p.source === "string" ? p.source : typeof e.source === "string" ? e.source : undefined;
  const source =
    rawSource === "chat" ? "chat" : rawSource === "raw" ? "raw" : rawSource === "sms" ? "sms" : "notification";
  let parts: string;
  let timeKey: string;
  if (source === "sms") {
    // SMS payloads may use provider field names (address/body/date, a stable
    // message id) instead of the chat-reader shape; fold both spellings in so
    // a backfill/reconcile repeat of the same SMS collapses, while distinct
    // SMS (different id, address, body or date) never collide and drop.
    timeKey =
      firstVal(p, ["appTime", "date", "timestamp", "sentAt", "receivedAt", "time"]) ||
      String(e.capturedAt).slice(0, 10);
    parts = [
      deviceId,
      source,
      firstVal(p, ["smsId", "messageId", "id", "_id"]),
      String(p.app ?? ""),
      firstVal(p, ["conversation", "threadId", "thread", "address", "number", "phone"]),
      firstVal(p, ["sender", "address", "number", "phone", "name"]),
      firstVal(p, ["direction", "type"]),
      firstVal(p, ["text", "body", "message"]),
      timeKey,
      String(p.occurrence ?? 0),
    ].join("\u0000");
  } else {
    // Prefer the message's own in-app time as its identity (stable across re-reads and across days);
    // fall back to the capture day only when the app didn't expose a time.
    // (Unchanged from the original fingerprint so stored rows still dedup.)
    timeKey = p.appTime ? String(p.appTime) : String(e.capturedAt).slice(0, 10);
    parts = [
      deviceId,
      source,
      String(p.app ?? ""),
      String(p.conversation ?? ""),
      String(p.sender ?? ""),
      String(p.direction ?? ""),
      String(p.text ?? ""),
      timeKey,
      String(p.occurrence ?? 0),
    ].join("\u0000");
  }
  const contentParts = [
    deviceId,
    source,
    String(p.app ?? ""),
    String(p.direction ?? ""),
    String(p.text ?? ""),
    timeKey,
    String(p.occurrence ?? 0),
  ].join("\u0000");
  return { source, dedupKey: await sha256Hex(parts), contentKey: await sha256Hex(contentParts) };
}

/**
 * Insert one event, de-duplicating on clientId and on message content. No-loss rule: an event
 * from an authenticated, consented device is never silently skipped. A missing/invalid timestamp
 * falls back to server receipt time, and an unknown/missing kind is preserved under that kind
 * (or "unknown") instead of being dropped.
 *
 * When `opts.dedup` is passed (the batch endpoint), the preloaded maps
 * replace the three per-event lookups: the maps are authoritative for the
 * batch, and rows stored earlier in the batch are added to them, so
 * behaviour matches the old sequential lookups exactly. Without it (the
 * single-event endpoint) the per-event lookups run as before.
 */
async function insertEvent(
  env: Env,
  deviceId: string,
  input: InEvent,
  now: string,
  opts?: { dedup?: BatchDedup; meta?: EventMeta },
): Promise<{ id: string; deduped: boolean }> {
  const e = normalizeEvent(input, now);
  const dedup = opts?.dedup;
  if (e.clientId) {
    // With a batch context the preloaded map is authoritative (rows stored
    // earlier in the batch were added to it); without one, the per-event
    // lookup below runs exactly as before.
    const known = dedup?.byClient.get(e.clientId);
    if (known) return { id: known, deduped: true };
    if (!dedup) {
      // .all(), not .first(): the guard counts this lookup from meta.rows_read,
      // and .first() exposes no meta, so it counted as 1 row even when the
      // lookup scanned the device's whole table (index missing) — which is how
      // the daily budget burned through on 2026-12-10 while the guard never
      // tripped. Same fix as the unknown-chat merge lookup (2026-12-09).
      const found = await env.DB.prepare("SELECT id FROM events WHERE device_id = ? AND client_id = ?")
        .bind(deviceId, e.clientId)
        .all<{ id: string }>();
      const ex = found.results[0];
      if (ex) return { id: ex.id, deduped: true };
    }
  }
  const { source, dedupKey, contentKey } = opts?.meta ?? (await eventMeta(deviceId, e));
  // The raw-capture study is done. Stop STORING the heavy raw stream (it was a row per screen node,
  // which is what neared the D1 daily write cap) — but ack it so the phone clears its backlog of raw
  // events without us writing any of them.
  if (source === "raw") return { id: crypto.randomUUID(), deduped: true };
  // During the testing window, keep every capture (raw stream) so we can study the real re-capture
  // pattern; the dedup_key is still recorded for later analysis. Outside testing, drop re-captures.
  const testing = env.MESSAGES_PLAINTEXT === "1";
  if (dedupKey && !testing) {
    // Batch context: the preloaded map is authoritative, as above.
    const known = dedup?.byDedup.get(dedupKey);
    if (known) return { id: known, deduped: true };
    if (!dedup) {
      // .all(), not .first(): same guard-counting reason as the client_id
      // lookup above — .first() counted as 1 row no matter how much it scanned.
      const found = await env.DB.prepare("SELECT id FROM events WHERE device_id = ? AND dedup_key = ?")
        .bind(deviceId, dedupKey)
        .all<{ id: string }>();
      const dup = found.results[0];
      if (dup) return { id: dup.id, deduped: true };
    }
  }
  // During the testing window, message events are stored as plaintext so their real structure is
  // visible; everything else sensitive stays encrypted.
  const encrypt =
    (!EVENT_KINDS.includes(e.kind) || SENSITIVE_KINDS.has(e.kind)) && !(e.kind === "message" && env.MESSAGES_PLAINTEXT === "1");
  const stored = encrypt
    ? await encryptJson(e.payload, env.ANDSV_ENCRYPTION_KEY)
    : JSON.stringify(e.payload ?? null);
  // Unknown-chat merge: a message first saved under an "Unknown chat" session and later re-read
  // with its real title would otherwise be stored twice (the dedup key includes the conversation
  // name). If a titled chat message matches an unknown row on content alone — device, app,
  // direction, text, in-app time, occurrence — re-attribute that row instead of inserting a
  // duplicate. The original capture time is kept (it is when the message was first seen);
  // received_at is bumped so incremental sync picks up the change. Only unknown rows carry a
  // content key, so the lookup can never match a titled row from another chat.
  const conversation = String(((e.payload ?? {}) as Record<string, unknown>).conversation ?? "");
  if (
    e.kind === "message" &&
    source === "chat" &&
    contentKey &&
    !testing &&
    conversation &&
    !conversation.startsWith("Unknown chat")
  ) {
    // Batch context: the preloaded map is authoritative — rows inserted
    // earlier in this batch were added to it, and a consumed entry is
    // removed, so a miss means no unknown row exists for this content key
    // and no per-event lookup is needed. Without a batch context, the
    // per-event lookup below runs exactly as before.
    let prior: { id: string; dedupKey: string | null } | null = null;
    if (dedup) {
      prior = dedup.byContent.get(contentKey) ?? null;
    } else {
      try {
        // .all(), not .first(): the guard counts this lookup from meta.rows_read,
        // and .first() exposes no meta, so it counted as 1 row even when the
        // lookup scanned the device's whole table — which is how the daily
        // budget burned through on 2026-12-09 while the guard never tripped.
        const found = await env.DB.prepare(
          "SELECT id, dedup_key FROM events WHERE device_id = ? AND content_key = ? ORDER BY received_at ASC LIMIT 1",
        )
          .bind(deviceId, contentKey)
          .all<{ id: string; dedup_key: string | null }>();
        const row = found.results[0];
        prior = row ? { id: row.id, dedupKey: row.dedup_key ?? null } : null;
      } catch {
        // Column not ready yet (migration still running) — fall through to a plain insert.
        prior = null;
      }
    }
    if (prior) {
      await env.DB.prepare(
        "UPDATE events SET payload = ?, dedup_key = ?, content_key = NULL, received_at = ? WHERE id = ?",
      )
        .bind(stored, dedupKey, now, prior.id)
        .run();
      if (dedup) {
        // The merged row no longer carries its old fingerprint, so a later
        // copy of the unknown version must not dedup against it; the row
        // now carries this message's fingerprint instead.
        if (prior.dedupKey && dedup.byDedup.get(prior.dedupKey) === prior.id) {
          dedup.byDedup.delete(prior.dedupKey);
        }
        if (dedupKey) dedup.byDedup.set(dedupKey, prior.id);
        if (e.clientId) dedup.byClient.set(e.clientId, prior.id);
        dedup.byContent.delete(contentKey);
      }
      return { id: prior.id, deduped: true };
    }
  }
  const id = crypto.randomUUID();
  const isUnknownChat =
    e.kind === "message" && source === "chat" && conversation.startsWith("Unknown chat");
  await ensureAppColumn(env.DB);
  await env.DB.prepare(
    `INSERT INTO events (id, device_id, kind, captured_at, received_at, payload, encrypted, client_id, source, dedup_key, content_key, app)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, deviceId, e.kind, e.capturedAt, now, stored, encrypt ? 1 : 0, e.clientId ?? null, source, dedupKey, isUnknownChat ? contentKey : null, appOf(e.payload))
    .run();
  if (dedup) {
    // Record the new row so later events in this batch dedup against it,
    // exactly as the old sequential lookups would have. A fresh unknown row
    // is a merge candidate for a titled copy later in the batch; keep the
    // earliest one per content key, like the ORDER BY received_at ASC
    // LIMIT 1 lookup.
    if (e.clientId) dedup.byClient.set(e.clientId, id);
    if (dedupKey) dedup.byDedup.set(dedupKey, id);
    if (isUnknownChat && contentKey && !dedup.byContent.has(contentKey)) {
      dedup.byContent.set(contentKey, { id, dedupKey, receivedAt: now });
    }
  }
  return { id, deduped: false };
}

interface GeofenceRow {
  id: string;
  name: string;
  lat: number;
  lon: number;
  radius_m: number;
}

/** Great-circle distance between two points, in metres. */
function metersBetween(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const R = 6_371_000;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLon = toRad(bLon - aLon);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Check a new location fix against the device's geofences and log an enter/leave `geofence` event
 * whenever the inside/outside state for a zone changes. The first fix for a zone only seeds the
 * state, so adding a zone doesn't fire a spurious "entered". Never throws into the ingest path.
 */
async function evaluateGeofences(
  env: Env,
  deviceId: string,
  lat: number,
  lon: number,
  capturedAt: string,
  now: string,
): Promise<void> {
  try {
    if (typeof lat !== "number" || typeof lon !== "number") return;
    const { results: zones } = await env.DB.prepare(
      "SELECT id, name, lat, lon, radius_m FROM geofences WHERE device_id = ?",
    )
      .bind(deviceId)
      .all<GeofenceRow>();
    if (!zones || zones.length === 0) return;

    for (const z of zones) {
      const inside = metersBetween(lat, lon, z.lat, z.lon) <= z.radius_m;
      const prior = await env.DB.prepare(
        "SELECT inside FROM geofence_state WHERE device_id = ? AND zone_id = ?",
      )
        .bind(deviceId, z.id)
        .first<{ inside: number }>();

      if (!prior) {
        await env.DB.prepare(
          "INSERT INTO geofence_state (device_id, zone_id, inside, updated_at) VALUES (?, ?, ?, ?)",
        )
          .bind(deviceId, z.id, inside ? 1 : 0, now)
          .run();
        continue;
      }
      const wasInside = prior.inside === 1;
      if (wasInside === inside) continue;

      // Crossed a boundary — log it and update the stored state.
      const transition = inside ? "enter" : "leave";
      const payload = { zoneId: z.id, zoneName: z.name, transition, lat, lon };
      const stored = await encryptJson(payload, env.ANDSV_ENCRYPTION_KEY);
      await env.DB.prepare(
        `INSERT INTO events (id, device_id, kind, captured_at, received_at, payload, encrypted, client_id, source, dedup_key, app)
         VALUES (?, ?, 'geofence', ?, ?, ?, 1, NULL, NULL, NULL, NULL)`,
      )
        .bind(crypto.randomUUID(), deviceId, capturedAt, now, stored)
        .run();
      await env.DB.prepare(
        "UPDATE geofence_state SET inside = ?, updated_at = ? WHERE device_id = ? AND zone_id = ?",
      )
        .bind(inside ? 1 : 0, now, deviceId, z.id)
        .run();
    }
  } catch {
    // Geofence evaluation must never break location ingestion.
  }
}

/** Pull lat/lon out of a location event payload for geofence evaluation. */
function locationLatLon(payload: unknown): { lat: number; lon: number } | null {
  const p = (payload ?? {}) as Record<string, unknown>;
  if (typeof p.lat === "number" && typeof p.lon === "number") return { lat: p.lat, lon: p.lon };
  return null;
}

// --- R2 hold pipeline (2026-12-12) ------------------------------------------
// When D1 writes are exhausted for the day, phone uploads are saved as
// files in R2 instead of D1, so the phone queue keeps draining and nothing
// is lost. The phone sends exactly as before (100 events per batch, no new
// APK); the Worker saves the raw request body verbatim — the encrypted
// payloads are never decrypted or re-encrypted here — and answers with
// the same acceptedClientIds, so the phone clears its outbox. Held files
// are imported into D1 after the 01:00 UTC reset via
// POST /v1/devices/:id/hold/import. The dashboard only reads D1, so held
// events do not appear there until imported.
const HOLD_PREFIX = "hold/";
const holdReadStop = (env: Env): number => {
  const n = parseInt(env.D1_HOLD_READ_STOP ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 4_500_000;
};
// The read stop: refuse the batch BEFORE saving anything, with a 503 the
// phone treats as "not accepted", so it keeps the data in its outbox and
// retries tomorrow. Costs 1 D1 row (the shared-counter lookup); returns
// false (proceed) when the counter cannot be read, so a D1 outage never
// blocks the hold path by itself.
async function holdReadLimitReached(env: Env): Promise<boolean> {
  // While D1 is frozen the hold path must not touch D1 at all beyond the
  // device-token lookup, so the read stop (which reads the shared
  // counter) does not apply: draining to R2 is the point of the freeze
  // exception, and each batch costs ~1 D1 read, nowhere near the stop.
  if (env.D1_TRAFFIC_BLOCKED === "1") return false;
  const shared = await sharedBudgetRows(env.DB);
  return shared >= 0 && shared >= holdReadStop(env);
}
function holdKey(deviceId: string, now: string, count: number): string {
  // The event count rides in the key itself (…-123e-<rand>.json) so the
  // list endpoint can total held events without opening every file —
  // R2 list results do not reliably carry customMetadata.
  const stamp = now.replace(/[:.]/g, "-");
  return `${HOLD_PREFIX}${deviceId}/${stamp}-${count}e-${crypto.randomUUID().slice(0, 8)}.json`;
}
// Event count for one held file: from the key first, then the upload-time
// metadata, else null (a file predating both cannot be counted blind).
function holdFileCount(key: string, customMetadata?: Record<string, string>): number | null {
  const fromKey = /-(\d+)e-[0-9a-f]{8}\.json$/.exec(key);
  if (fromKey) return parseInt(fromKey[1], 10);
  const n = customMetadata?.count ? parseInt(customMetadata.count, 10) : NaN;
  return Number.isFinite(n) ? n : null;
}
// The phone deletes its copy on a 2xx, so a 201 must mean the exact bytes
// are in R2. Read the file back and compare byte-for-byte before
// accepting; any failure returns false and the caller answers 503, so the
// phone keeps the batch and retries. A retry may leave a duplicate hold
// file (new random key) — the import dedups on clientId, so D1 never
// stores it twice.
async function verifyHoldFile(bucket: R2Bucket, key: string, rawText: string): Promise<boolean> {
  try {
    const saved = await bucket.get(key);
    if (!saved) return false;
    if (saved.size !== new TextEncoder().encode(rawText).length) return false;
    return (await saved.text()) === rawText;
  } catch {
    return false;
  }
}

app.post("/v1/events", async (c) => {
  const device = await authDevice(c);
  if (!device) return c.json({ error: "invalid_device_token" }, 401);
  if (!device.consent) return c.json({ error: "consent_not_recorded" }, 403);

  const rawText = await c.req.text().catch(() => "");
  const body = (() => {
    try {
      return JSON.parse(rawText);
    } catch {
      return null;
    }
  })();
  const e: InEvent = {
    kind: String(body?.kind ?? ""),
    capturedAt: String(body?.capturedAt ?? ""),
    payload: body?.payload,
    clientId: typeof body?.clientId === "string" ? body.clientId : undefined,
    source: typeof body?.source === "string" ? body.source : undefined,
  };
  const now = new Date().toISOString();
  // Hold mode: save the raw event to R2 instead of D1. The phone only
  // checks for 2xx, so 201 means "delivered" to it; the event is imported
  // into D1 after the reset. Refusals below are 503s, so the phone retries.
  if (c.env.D1_HOLD_TO_R2 === "1" && c.env.D1_HOLD_DRAIN_PAUSED !== "1") {
    if (await holdReadLimitReached(c.env)) {
      return c.json({ error: "hold_read_limit_reached", retryAfter: nextUtcMidnight() }, 503);
    }
    if (!c.env.MEDIA) return c.json({ error: "media_unavailable" }, 503);
    const key = holdKey(device.id, now, 1);
    await c.env.MEDIA.put(key, rawText, {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { deviceId: device.id, receivedAt: now, count: "1" },
    });
    // Never accept before the save is verified (see verifyHoldFile).
    if (!(await verifyHoldFile(c.env.MEDIA, key, rawText))) {
      return c.json({ error: "hold_verify_failed", retryAfter: nextUtcMidnight() }, 503);
    }
    return c.json({ id: crypto.randomUUID(), deduped: false, held: true, holdKey: key }, 201);
  }
  const r = await insertEvent(c.env, device.id, e, now);
  if (e.kind === "location" && !r.deduped) {
    const ll = locationLatLon(e.payload);
    if (ll) await evaluateGeofences(c.env, device.id, ll.lat, ll.lon, e.capturedAt, now);
  }
  await c.env.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(now, device.id).run();
  return c.json({ id: r.id, deduped: r.deduped }, 201);
});

// Offline sync: the monitored device flushes a batch of buffered events. Each is de-duplicated
// on its clientId, so re-sending after a dropped connection never stores anything twice.
app.post("/v1/events/batch", async (c) => {
  const device = await authDevice(c);
  if (!device) return c.json({ error: "invalid_device_token" }, 401);
  if (!device.consent) return c.json({ error: "consent_not_recorded" }, 403);

  const rawText = await c.req.text().catch(() => "");
  const body = (() => {
    try {
      return JSON.parse(rawText);
    } catch {
      return null;
    }
  })();
  const list: unknown = body?.events;
  if (!Array.isArray(list) || list.length === 0 || list.length > 200) {
    return c.json({ error: "invalid_body" }, 400);
  }
  const now = new Date().toISOString();
  // Hold mode: save the raw batch to R2 instead of D1 and answer exactly
  // like the normal path, so the phone deletes exactly these clientIds
  // from its outbox. stored is 0 (nothing went into D1 yet). Refusals
  // below are 503s with no acceptedClientIds, so the phone keeps the
  // whole batch queued and retries tomorrow.
  if (c.env.D1_HOLD_TO_R2 === "1" && c.env.D1_HOLD_DRAIN_PAUSED !== "1") {
    if (await holdReadLimitReached(c.env)) {
      return c.json({ error: "hold_read_limit_reached", retryAfter: nextUtcMidnight() }, 503);
    }
    if (!c.env.MEDIA) return c.json({ error: "media_unavailable" }, 503);
    const key = holdKey(device.id, now, list.length);
    await c.env.MEDIA.put(key, rawText, {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { deviceId: device.id, receivedAt: now, count: String(list.length) },
    });
    // Never accept before the save is verified (see verifyHoldFile).
    if (!(await verifyHoldFile(c.env.MEDIA, key, rawText))) {
      return c.json({ error: "hold_verify_failed", retryAfter: nextUtcMidnight() }, 503);
    }
    const heldIds = (list as Record<string, unknown>[]).map(() => crypto.randomUUID());
    const acceptedClientIds = (list as Record<string, unknown>[])
      .map((raw) => (typeof raw?.clientId === "string" ? raw.clientId : undefined))
      .filter((x): x is string => !!x);
    return c.json(
      { accepted: list.length, stored: 0, held: true, holdKey: key, ids: heldIds, acceptedClientIds },
      201,
    );
  }
  const ids: string[] = [];
  const acceptedClientIds: string[] = [];
  let stored = 0;
  const fixes: { lat: number; lon: number; capturedAt: string }[] = [];
  // Per-event validation, mirroring services/api: one invalid event must
  // never poison-pill the batch. clientId up to 200 chars (child ids embed
  // hashes: calendar-<id>-<beginMs>-<64hex> exceeds 80). Invalid events are
  // returned in `rejected`; valid ones are accepted.
  const rejected: { index: number; clientId: string | null; error: string }[] = [];
  const validRaw: Record<string, unknown>[] = [];
  (list as Record<string, unknown>[]).forEach((raw, index) => {
    const cid = typeof raw?.clientId === "string" ? raw.clientId : null;
    const bad =
      !raw || typeof raw !== "object" ? "event: not an object"
      : cid !== null && (cid.length < 1 || cid.length > 200) ? "clientId: length must be 1..200"
      : typeof raw.source === "string" && raw.source.length > 200 ? "source: too long"
      : null;
    if (bad) rejected.push({ index, clientId: cid ? cid.slice(0, 200) : null, error: bad });
    else validRaw.push(raw);
  });
  if (validRaw.length === 0) {
    return c.json({ error: "invalid_body", accepted: 0, acceptedClientIds: [], rejected }, 400);
  }
  const events = validRaw.map((raw) =>
    normalizeEvent(
      {
        kind: String(raw?.kind ?? ""),
        capturedAt: String(raw?.capturedAt ?? ""),
        payload: raw?.payload,
        clientId: typeof raw?.clientId === "string" ? raw.clientId : undefined,
        source: typeof raw?.source === "string" ? raw.source : undefined,
      },
      now,
    ),
  );
  // One batched dedup lookup for the whole batch replaces the per-event
  // client_id / dedup_key / content_key lookups (up to 3 per event, 600 per
  // full batch). The guard still counts the batched lookups' real
  // rows_read, and the mid-batch re-checks below are unchanged.
  const testing = c.env.MESSAGES_PLAINTEXT === "1";
  const metas = await Promise.all(events.map((e) => eventMeta(device.id, e)));
  const dedup = await preloadBatchDedup(
    c.env,
    device.id,
    events.map((e, i) => ({ event: e, meta: metas[i] })),
    testing,
  );
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    const r = await insertEvent(c.env, device.id, e, now, { dedup, meta: metas[i] });
    ids.push(r.id);
    if (e.clientId) acceptedClientIds.push(e.clientId);
    if (!r.deduped) stored += 1;
    if (e.kind === "location" && !r.deduped) {
      const ll = locationLatLon(e.payload);
      if (ll) fixes.push({ ...ll, capturedAt: e.capturedAt });
    }
    // Re-check the guard inside the batch, not just once at the door: one
    // 200-event batch can burn far past the cap on its own, and other
    // isolates keep burning while this batch runs. The in-isolate count is
    // checked after every event (free — the wrapped DB updates it live as
    // each lookup runs); the shared persisted total is re-read every 25
    // events (1 row per re-read, at most 8 per full batch). On trip, stop
    // here and refuse with 503 so the phone keeps the rest of its queue;
    // the events already accepted are listed in the body, and a re-send
    // dedups on clientId, so nothing accepted is lost or stored twice.
    // Geofence evaluation and last_seen are skipped: both would burn more
    // D1 rows after the guard has tripped. An exempt device is measured
    // against its own per-day cap, not the account-wide budget, so its
    // batches keep working past a tripped guard until the exemption runs out.
    if ((i + 1) % 25 === 0) await refreshSharedBudget(c.env.DB);
    const exempt = c.get("budgetExempt");
    const tripped = exempt
      ? exempt.used + (budgetState.rows - exempt.rowsBefore) >= exempt.cap
      : budgetState.rows >= readBudget(c.env);
    if (tripped) {
      return c.json(
        { error: "d1_budget_reached", retryAfter: nextUtcMidnight(), accepted: ids.length, stored, ids, acceptedClientIds },
        503,
      );
    }
  }
  // Evaluate geofences in chronological order so a buffered backlog produces correct enter/leave
  // transitions rather than firing on whichever fix happened to be last in the batch.
  fixes.sort((a, b) => (a.capturedAt < b.capturedAt ? -1 : 1));
  for (const f of fixes) await evaluateGeofences(c.env, device.id, f.lat, f.lon, f.capturedAt, now);
  await c.env.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(now, device.id).run();
  return c.json({ accepted: ids.length, stored, ids, acceptedClientIds, rejected }, 201);
});

// --- R2 hold: list + import -------------------------------------------------
// GET /v1/devices/:id/hold — account-scoped list of held batch files for
// one device, newest first. totalEvents sums the per-file counts recorded
// at upload time; it is null if any file predates that metadata.
app.get("/v1/devices/:id/hold", async (c) => {
  const deviceId = await ownDeviceId(c);
  if (!deviceId) return c.json({ error: "not_found" }, 404);
  if (!c.env.MEDIA) return c.json({ error: "media_unavailable" }, 503);
  const files: { key: string; size: number; uploadedAt: string; events: number | null }[] = [];
  let cursor: string | undefined;
  let totalEvents = 0;
  let totalKnown = true;
  do {
    const listed = await c.env.MEDIA.list({ prefix: `${HOLD_PREFIX}${deviceId}/`, cursor });
    for (const o of listed.objects) {
      const n = holdFileCount(o.key, o.customMetadata);
      if (n !== null) totalEvents += n;
      else totalKnown = false;
      files.push({
        key: o.key,
        size: o.size,
        uploadedAt: o.uploaded.toISOString(),
        events: n,
      });
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  files.sort((a, b) => (a.key < b.key ? 1 : -1));
  return c.json({ deviceId, fileCount: files.length, totalEvents: totalKnown ? totalEvents : null, files });
});

// POST /v1/devices/:id/hold/import — account-scoped: read held batch files
// in received order (the key starts with the received timestamp) and
// insert them through the normal dedup path, so re-imports store nothing
// twice. Runs after the 01:00 UTC reset, when D1 writes are available
// again. Held files are KEPT by default (they are the backup until
// RealDiamond says otherwise); pass ?delete=1 to remove files that
// imported cleanly. ?limit caps the number of files per call so a huge
// backlog can be imported in chunks.
app.post("/v1/devices/:id/hold/import", async (c) => {
  const deviceId = await ownDeviceId(c);
  if (!deviceId) return c.json({ error: "not_found" }, 404);
  if (!c.env.MEDIA) return c.json({ error: "media_unavailable" }, 503);
  const del = c.req.query("delete") === "1";
  const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "100", 10) || 100, 1), 1000);
  const listed = await c.env.MEDIA.list({ prefix: `${HOLD_PREFIX}${deviceId}/`, limit });
  const keys = listed.objects.map((o) => o.key).sort();
  const now = new Date().toISOString();
  const testing = c.env.MESSAGES_PLAINTEXT === "1";
  let files = 0;
  let imported = 0;
  let deduped = 0;
  let deleted = 0;
  const failed: string[] = [];
  for (const key of keys) {
    const obj = await c.env.MEDIA.get(key);
    if (!obj) {
      failed.push(key);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await obj.text());
    } catch {
      failed.push(key);
      continue;
    }
    const raw = (parsed as Record<string, unknown>)?.events;
    const rawEvents: Record<string, unknown>[] = Array.isArray(raw)
      ? (raw as Record<string, unknown>[])
      : (parsed as Record<string, unknown>)?.kind
        ? [parsed as Record<string, unknown>]
        : [];
    if (!rawEvents.length) {
      failed.push(key);
      continue;
    }
    const events = rawEvents.map((o) =>
      normalizeEvent(
        {
          kind: String(o?.kind ?? ""),
          capturedAt: String(o?.capturedAt ?? ""),
          payload: o?.payload,
          clientId: typeof o?.clientId === "string" ? o.clientId : undefined,
          source: typeof o?.source === "string" ? o.source : undefined,
        },
        now,
      ),
    );
    const metas = await Promise.all(events.map((e) => eventMeta(deviceId, e)));
    const dedup = await preloadBatchDedup(
      c.env,
      deviceId,
      events.map((e, i) => ({ event: e, meta: metas[i] })),
      testing,
    );
    for (let i = 0; i < events.length; i++) {
      const r = await insertEvent(c.env, deviceId, events[i], now, { dedup, meta: metas[i] });
      if (r.deduped) deduped += 1;
      else imported += 1;
    }
    files += 1;
    if (del) {
      await c.env.MEDIA.delete(key);
      deleted += 1;
    }
  }
  await c.env.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(now, deviceId).run();
  return c.json({ deviceId, files, imported, deduped, deleted, failed });
});

interface EventRow {
  id: string;
  kind: string;
  captured_at: string;
  received_at: string;
  payload: string;
  encrypted: number;
  source?: string;
  app?: string | null;
}

app.get("/v1/devices/:id/events", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const deviceId = c.req.param("id");

  const owned = await c.env.DB.prepare("SELECT id FROM devices WHERE id = ? AND account_id = ?")
    .bind(deviceId, accountId)
    .first();
  if (!owned) return c.json({ error: "not_found" }, 404);

  const kind = c.req.query("kind");
  const source = c.req.query("source"); // "chat" | "notification" (message events only)
  const apps = parseAppFilter(c.req.query("app"));
  if (apps.length > 0) await ensureAppIndexes(c.env.DB);
  const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "100", 10) || 100, 1), 4000);
  // Keyset pagination: give back the (capturedAt,id) of the last row as a cursor; the next page
  // asks for everything strictly older than it. This never skips or repeats a row even when many
  // share the same captured_at, so "load older" can walk the entire history a page at a time.
  const before = c.req.query("before");
  const beforeId = c.req.query("beforeId");

  const conds = ["device_id = ?"];
  const args: unknown[] = [deviceId];
  if (kind) {
    conds.push("kind = ?");
    args.push(kind);
  }
  if (source) {
    conds.push("source = ?");
    args.push(source);
  }
  if (apps.length > 0) {
    conds.push(`app IN (${apps.map(() => "?").join(", ")})`);
    args.push(...apps);
  }
  if (before) {
    conds.push("(captured_at < ? OR (captured_at = ? AND id < ?))");
    args.push(before, before, beforeId ?? "");
  }
  args.push(limit);
  const { results } = await c.env.DB.prepare(
    `SELECT id, kind, captured_at, received_at, payload, encrypted FROM events
       WHERE ${conds.join(" AND ")} ORDER BY captured_at DESC, id DESC LIMIT ?`,
  )
    .bind(...args)
    .all<EventRow>();

  const key = c.env.ANDSV_ENCRYPTION_KEY;
  const events = await Promise.all(
    results.map(async (r) => ({
      id: r.id,
      deviceId,
      kind: r.kind,
      capturedAt: r.captured_at,
      receivedAt: r.received_at,
      payload: r.encrypted ? await decryptJson(r.payload, key) : JSON.parse(r.payload),
    })),
  );
  // When a full page came back there may be more; hand the caller the cursor for the next page.
  const last = results.length === limit ? results[results.length - 1] : null;
  return c.json({
    events,
    nextBefore: last ? last.captured_at : null,
    nextBeforeId: last ? last.id : null,
  });
});


// Incremental dashboard sync: only events received after the browser cache cursor. Received-time
// (not captured-time) ordering means late offline uploads are never missed. The received index
// keeps this to roughly the new rows instead of scanning device history on every refresh.
let syncIndexReady: Promise<unknown> | null = null;
app.get("/v1/devices/:id/sync", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const deviceId = c.req.param("id");
  const row = await c.env.DB.prepare(
    `SELECT ${DEVICE_COLS} FROM devices WHERE id = ? AND account_id = ?`,
  ).bind(deviceId, accountId).first<DeviceRow>();
  if (!row) return c.json({ error: "not_found" }, 404);
  syncIndexReady ??= c.env.DB.prepare(
    "CREATE INDEX IF NOT EXISTS idx_events_device_received ON events(device_id, received_at, id)",
  ).run();
  await syncIndexReady;
  // Optional tab/filter scoping (kind/source/app): a page is 500 of that
  // tab's events, not 500 of everything. Absent = full stream as before.
  const fKind = c.req.query("kind");
  const fSource = c.req.query("source");
  const fApps = parseAppFilter(c.req.query("app"));
  const filterConds: string[] = [];
  const filterArgs: unknown[] = [];
  if (fKind) { filterConds.push("kind = ?"); filterArgs.push(fKind); }
  if (fSource) { filterConds.push("source = ?"); filterArgs.push(fSource); }
  if (fApps.length > 0) {
    filterConds.push(`app IN (${fApps.map(() => "?").join(", ")})`);
    filterArgs.push(...fApps);
  }
  if (filterConds.length > 0) await ensureAppIndexes(c.env.DB);
  const filterSql = filterConds.length ? ` AND ${filterConds.join(" AND ")}` : "";
  if (c.req.query("checkpoint") === "1") {
    const last = await c.env.DB.prepare(
      `SELECT received_at, id FROM events WHERE device_id = ?${filterSql} ORDER BY received_at DESC, id DESC LIMIT 1`,
    ).bind(deviceId, ...filterArgs).first<{ received_at: string; id: string }>();
    return c.json({ device: toSummary(row), events: [], nextAfter: last?.received_at ?? null, nextAfterId: last?.id ?? null });
  }
  const after = c.req.query("after") ?? "";
  const afterId = c.req.query("afterId") ?? "";
  const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "500", 10) || 500, 1), 4000);
  const { results } = await c.env.DB.prepare(
    `SELECT id, kind, captured_at, received_at, payload, encrypted, source, app FROM events
      WHERE device_id = ?${filterSql} AND (received_at > ? OR (received_at = ? AND id > ?))
      ORDER BY received_at ASC, id ASC LIMIT ?`,
  ).bind(deviceId, ...filterArgs, after, after, afterId, limit).all<EventRow>();
  const key = c.env.ANDSV_ENCRYPTION_KEY;
  const events = await Promise.all(results.map(async (r) => ({
    id: r.id, deviceId, kind: r.kind, capturedAt: r.captured_at, receivedAt: r.received_at,
    source: r.source ?? undefined,
    app: r.app ?? undefined,
    payload: r.encrypted ? await decryptJson(r.payload, key) : JSON.parse(r.payload),
  })));
  const last = results.length === limit ? results[results.length - 1] : null;
  return c.json({ device: toSummary(row), events, nextAfter: last?.received_at ?? null, nextAfterId: last?.id ?? null });
});

// One-time maintenance: tag existing message rows (captured before the source/dedup columns
// existed) with their source and content fingerprint, so chats and alerts split correctly for
// historical data too. Account-scoped and idempotent — call repeatedly until remaining is 0.
app.post("/v1/maint/backfill", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const batch = Math.min(Math.max(parseInt(c.req.query("batch") ?? "400", 10) || 400, 1), 1000);
  const key = c.env.ANDSV_ENCRYPTION_KEY;

  const { results } = await c.env.DB.prepare(
    `SELECT e.id, e.device_id, e.captured_at, e.payload, e.encrypted
       FROM events e JOIN devices d ON d.id = e.device_id
      WHERE d.account_id = ? AND e.kind = 'message' AND e.source IS NULL
      LIMIT ?`,
  )
    .bind(accountId, batch)
    .all<{ id: string; device_id: string; captured_at: string; payload: string; encrypted: number }>();

  const upd = c.env.DB.prepare("UPDATE events SET source = ?, dedup_key = ? WHERE id = ?");
  const writes = [];
  for (const r of results) {
    let payload: unknown;
    try {
      payload = r.encrypted ? await decryptJson(r.payload, key) : JSON.parse(r.payload);
    } catch {
      payload = {};
    }
    const { source, dedupKey } = await eventMeta(r.device_id, {
      kind: "message",
      capturedAt: r.captured_at,
      payload,
    });
    writes.push(upd.bind(source, dedupKey, r.id));
  }
  // One round-trip for the whole batch instead of one per row, so the first-load repair is quick.
  if (writes.length) await c.env.DB.batch(writes);
  const processed = writes.length;

  const rem = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM events e JOIN devices d ON d.id = e.device_id
      WHERE d.account_id = ? AND e.kind = 'message' AND e.source IS NULL`,
  )
    .bind(accountId)
    .first<{ n: number }>();
  return c.json({ processed, remaining: rem?.n ?? 0 });
});

// --- Watchlist --------------------------------------------------------------
// A term matches as a case-insensitive substring (so it hits even inside a word); numbers match
// on digits only. Matching runs over decrypted message/call payloads, grouped per chat/contact.

function digitsOf(s: string): string {
  return s.replace(/\D/g, "");
}

function eventMatchesTerm(kind: string, payload: unknown, term: string): boolean {
  const lower = term.trim().toLowerCase();
  if (!lower) return false;
  const digits = digitsOf(term);
  const p = (payload ?? {}) as Record<string, unknown>;
  const texts: unknown[] = [];
  const numbers: unknown[] = [];
  if (kind === "message") texts.push(p.text, p.sender, p.conversation, p.app);
  else if (kind === "call") {
    texts.push(p.name);
    numbers.push(p.number);
  }
  const textHit = texts.some((t) => typeof t === "string" && t.toLowerCase().includes(lower));
  const numHit =
    digits.length >= 3 && numbers.some((n) => typeof n === "string" && digitsOf(n).includes(digits));
  return textHit || numHit;
}

function watchGroupKey(kind: string, p: Record<string, unknown>): { key: string; title: string; app: string } {
  if (kind === "call") {
    const name = typeof p.name === "string" && p.name ? p.name : null;
    const number = typeof p.number === "string" && p.number ? p.number : null;
    return { key: `call:${name ?? number ?? "unknown"}`, title: name ?? number ?? "Unknown", app: "Calls" };
  }
  const app = typeof p.app === "string" ? p.app : "App";
  const conv =
    (typeof p.conversation === "string" && p.conversation) ||
    (typeof p.sender === "string" && p.sender) ||
    app;
  return { key: `msg:${app}:${conv}`, title: conv, app };
}

async function ownDeviceId(c: { req: { param: (n: string) => string; header: (n: string) => string | undefined }; env: Env }): Promise<string | null> {
  const accountId = await requireAccount(c);
  if (!accountId) return null;
  const id = c.req.param("id");
  const owned = await c.env.DB.prepare("SELECT id FROM devices WHERE id = ? AND account_id = ?")
    .bind(id, accountId)
    .first();
  return owned ? id : null;
}

app.get("/v1/devices/:id/watch-terms", async (c) => {
  const deviceId = await ownDeviceId(c);
  if (!deviceId) return c.json({ error: "not_found" }, 404);
  const { results } = await c.env.DB.prepare(
    "SELECT id, term, created_at FROM watch_terms WHERE device_id = ? ORDER BY created_at DESC",
  )
    .bind(deviceId)
    .all<{ id: string; term: string; created_at: string }>();
  return c.json({ terms: results.map((r) => ({ id: r.id, term: r.term, createdAt: r.created_at })) });
});

app.post("/v1/devices/:id/watch-terms", async (c) => {
  const deviceId = await ownDeviceId(c);
  if (!deviceId) return c.json({ error: "not_found" }, 404);
  const body = await c.req.json().catch(() => null);
  const term = String(body?.term ?? "").trim().slice(0, 100);
  if (!term) return c.json({ error: "invalid_body" }, 400);

  const existing = await c.env.DB.prepare(
    "SELECT id, term, created_at FROM watch_terms WHERE device_id = ? AND term = ? COLLATE NOCASE",
  )
    .bind(deviceId, term)
    .first<{ id: string; term: string; created_at: string }>();
  if (existing) {
    return c.json({ term: { id: existing.id, term: existing.term, createdAt: existing.created_at } });
  }
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await c.env.DB.prepare("INSERT INTO watch_terms (id, device_id, term, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, deviceId, term, now)
    .run();
  return c.json({ term: { id, term, createdAt: now } }, 201);
});

app.delete("/v1/devices/:id/watch-terms/:termId", async (c) => {
  const deviceId = await ownDeviceId(c);
  if (!deviceId) return c.json({ error: "not_found" }, 404);
  await c.env.DB.prepare("DELETE FROM watch_terms WHERE id = ? AND device_id = ?")
    .bind(c.req.param("termId"), deviceId)
    .run();
  return c.json({ deleted: true });
});

// --- Geofences ("safe zones") ----------------------------------------------
app.get("/v1/devices/:id/geofences", async (c) => {
  const deviceId = await ownDeviceId(c);
  if (!deviceId) return c.json({ error: "not_found" }, 404);
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, lat, lon, radius_m, created_at FROM geofences WHERE device_id = ? ORDER BY created_at DESC",
  )
    .bind(deviceId)
    .all<GeofenceRow & { created_at: string }>();
  return c.json({
    zones: results.map((r) => ({
      id: r.id,
      name: r.name,
      lat: r.lat,
      lon: r.lon,
      radiusM: r.radius_m,
      createdAt: r.created_at,
    })),
  });
});

app.post("/v1/devices/:id/geofences", async (c) => {
  const deviceId = await ownDeviceId(c);
  if (!deviceId) return c.json({ error: "not_found" }, 404);
  const body = await c.req.json().catch(() => null);
  const name = String(body?.name ?? "").trim().slice(0, 60);
  const lat = Number(body?.lat);
  const lon = Number(body?.lon);
  const radiusM = Number(body?.radiusM);
  if (
    !name ||
    !Number.isFinite(lat) || lat < -90 || lat > 90 ||
    !Number.isFinite(lon) || lon < -180 || lon > 180 ||
    !Number.isFinite(radiusM) || radiusM < 20 || radiusM > 20_000
  ) {
    return c.json({ error: "invalid_body" }, 400);
  }
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await c.env.DB.prepare(
    "INSERT INTO geofences (id, device_id, name, lat, lon, radius_m, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, deviceId, name, lat, lon, radiusM, now)
    .run();
  return c.json({ zone: { id, name, lat, lon, radiusM, createdAt: now } }, 201);
});

app.delete("/v1/devices/:id/geofences/:zoneId", async (c) => {
  const deviceId = await ownDeviceId(c);
  if (!deviceId) return c.json({ error: "not_found" }, 404);
  const zoneId = c.req.param("zoneId");
  // State references the zone, so delete it first or the zone delete fails on the FK.
  await c.env.DB.prepare("DELETE FROM geofence_state WHERE zone_id = ? AND device_id = ?")
    .bind(zoneId, deviceId)
    .run();
  await c.env.DB.prepare("DELETE FROM geofences WHERE id = ? AND device_id = ?").bind(zoneId, deviceId).run();
  return c.json({ deleted: true });
});

// --- Media (photos, voice notes, call recordings) --------------------------
// The phone streams a file in; it is stored in R2 and recorded as a `media` event whose (encrypted)
// payload holds the object key + metadata. The dashboard streams it back out through the Worker,
// which checks the parent owns the device. The raw bytes never pass through D1.
const MEDIA_MAX_BYTES = MEDIA_HARD_CAP_MB * 1024 * 1024;

app.post("/v1/media", async (c) => {
  const device = await authDevice(c);
  if (!device) return c.json({ error: "invalid_device_token" }, 401);
  if (!device.consent) return c.json({ error: "consent_not_recorded" }, 403);
  if (!c.env.MEDIA) return c.json({ error: "media_unavailable" }, 503);

  const clientId = c.req.header("x-client-id") || undefined;
  // Hold mode (incl. while D1 is frozen): the file goes to R2 and its
  // media event goes into an R2 hold file, so pending media drains with
  // zero D1 writes. The object key is deterministic per clientId, so a
  // retry overwrites the same bytes instead of duplicating the file;
  // the duplicate hold event dedups on clientId at import. Accept only
  // after the object size and the hold file verify in R2.
  if (c.env.D1_HOLD_TO_R2 === "1" && c.env.D1_HOLD_DRAIN_PAUSED !== "1") {
    if (await holdReadLimitReached(c.env)) {
      return c.json({ error: "hold_read_limit_reached", retryAfter: nextUtcMidnight() }, 503);
    }
    const size = Number(c.req.header("content-length") || "0");
    if (!Number.isFinite(size) || size <= 0 || size > MEDIA_MAX_BYTES || !c.req.raw.body) {
      return c.json({ error: "invalid_body" }, 400);
    }
    const contentType = c.req.header("content-type") || "application/octet-stream";
    const key = clientId
      ? `media/${device.id}/hold-${await sha256Hex(clientId)}`
      : `media/${device.id}/${crypto.randomUUID()}`;
    await c.env.MEDIA.put(key, c.req.raw.body, { httpMetadata: { contentType } });
    const head = await c.env.MEDIA.head(key).catch(() => null);
    if (!head || head.size !== size) {
      return c.json({ error: "hold_verify_failed", retryAfter: nextUtcMidnight() }, 503);
    }
    const now = new Date().toISOString();
    const payload = {
      key,
      mediaType: (c.req.header("x-media-type") || "file").slice(0, 24),
      contentType,
      size,
      app: c.req.header("x-app") || undefined,
      name: c.req.header("x-name") || undefined,
      durationSec: Number(c.req.header("x-duration-sec") || "") || undefined,
    };
    const heldEvent = {
      kind: "media",
      capturedAt: c.req.header("x-captured-at") || now,
      payload,
      clientId,
    };
    const rawText = JSON.stringify({ events: [heldEvent] });
    const holdFileKey = holdKey(device.id, now, 1);
    await c.env.MEDIA.put(holdFileKey, rawText, {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { deviceId: device.id, receivedAt: now, count: "1" },
    });
    if (!(await verifyHoldFile(c.env.MEDIA, holdFileKey, rawText))) {
      return c.json({ error: "hold_verify_failed", retryAfter: nextUtcMidnight() }, 503);
    }
    return c.json({ id: crypto.randomUUID(), deduped: false, held: true, holdKey: holdFileKey }, 201);
  }
  if (clientId) {
    // .all(), not .first(): same guard-counting reason as the dedup lookups
    // in insertEvent — .first() counted as 1 row no matter how much it scanned.
    const found = await c.env.DB.prepare("SELECT id FROM events WHERE device_id = ? AND client_id = ?")
      .bind(device.id, clientId)
      .all<{ id: string }>();
    const ex = found.results[0];
    if (ex) return c.json({ id: ex.id, deduped: true }, 200);
  }

  // Reject oversize/unknown-length uploads up front (the phone sends a fixed content length), then
  // stream the body straight into R2 rather than buffering the whole file in Worker memory.
  const size = Number(c.req.header("content-length") || "0");
  if (!Number.isFinite(size) || size <= 0 || size > MEDIA_MAX_BYTES || !c.req.raw.body) {
    return c.json({ error: "invalid_body" }, 400);
  }

  const contentType = c.req.header("content-type") || "application/octet-stream";
  const key = `media/${device.id}/${crypto.randomUUID()}`;
  await c.env.MEDIA.put(key, c.req.raw.body, { httpMetadata: { contentType } });

  const payload = {
    key,
    mediaType: (c.req.header("x-media-type") || "file").slice(0, 24), // photo | voice | call | file
    contentType,
    size,
    app: c.req.header("x-app") || undefined,
    name: c.req.header("x-name") || undefined,
    durationSec: Number(c.req.header("x-duration-sec") || "") || undefined,
  };
  const capturedAt = c.req.header("x-captured-at") || new Date().toISOString();
  const now = new Date().toISOString();
  const stored = await encryptJson(payload, c.env.ANDSV_ENCRYPTION_KEY);
  const id = crypto.randomUUID();
  await ensureAppColumn(c.env.DB);
  await c.env.DB.prepare(
    `INSERT INTO events (id, device_id, kind, captured_at, received_at, payload, encrypted, client_id, source, dedup_key, app)
     VALUES (?, ?, 'media', ?, ?, ?, 1, ?, NULL, NULL, ?)`,
  )
    .bind(id, device.id, capturedAt, now, stored, clientId ?? null, appOf(payload))
    .run();
  await c.env.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(now, device.id).run();
  return c.json({ id, deduped: false }, 201);
});

app.get("/v1/devices/:id/media/:mediaId", async (c) => {
  const deviceId = await ownDeviceId(c);
  if (!deviceId) return c.json({ error: "not_found" }, 404);
  if (!c.env.MEDIA) return c.json({ error: "media_unavailable" }, 503);
  const row = await c.env.DB.prepare(
    "SELECT payload, encrypted FROM events WHERE id = ? AND device_id = ? AND kind = 'media'",
  )
    .bind(c.req.param("mediaId"), deviceId)
    .first<{ payload: string; encrypted: number }>();
  if (!row) return c.json({ error: "not_found" }, 404);
  let meta: Record<string, unknown>;
  try {
    meta = (row.encrypted
      ? await decryptJson(row.payload, c.env.ANDSV_ENCRYPTION_KEY)
      : JSON.parse(row.payload)) as Record<string, unknown>;
  } catch {
    return c.json({ error: "not_found" }, 404);
  }
  const key = meta.key;
  // The key must live under this device's own prefix — never trust it to point elsewhere.
  if (typeof key !== "string" || !key.startsWith(`media/${deviceId}/`)) return c.json({ error: "not_found" }, 404);
  const obj = await c.env.MEDIA.get(key);
  if (!obj) return c.json({ error: "not_found" }, 404);
  const headers = new Headers();
  headers.set("content-type", typeof meta.contentType === "string" ? meta.contentType : "application/octet-stream");
  headers.set("cache-control", "private, max-age=3600");
  return new Response(obj.body, { headers });
});

app.get("/v1/devices/:id/watch-matches", async (c) => {
  const deviceId = await ownDeviceId(c);
  if (!deviceId) return c.json({ error: "not_found" }, 404);
  const one = String(c.req.query("term") ?? "").trim().slice(0, 100);

  // With a ?term= it's that single term; without, it matches against every watch term on the device
  // (the "all terms" view, used for the badge and the browse-by-day list).
  let terms: string[];
  if (one) {
    terms = [one];
  } else {
    const tr = await c.env.DB.prepare("SELECT term FROM watch_terms WHERE device_id = ?")
      .bind(deviceId)
      .all<{ term: string }>();
    terms = tr.results.map((t) => t.term);
  }
  if (terms.length === 0) return c.json({ term: one, totalMatches: 0, groups: [] });

  const { results } = await c.env.DB.prepare(
    `SELECT id, kind, captured_at, source, payload, encrypted FROM events
       WHERE device_id = ? AND kind IN ('message','call')
       ORDER BY captured_at DESC LIMIT 5000`,
  )
    .bind(deviceId)
    .all<EventRow>();

  const key = c.env.ANDSV_ENCRYPTION_KEY;
  const groups = new Map<string, { key: string; title: string; app: string; kind: string; matches: unknown[] }>();
  let total = 0;
  for (const r of results) {
    let payload: Record<string, unknown>;
    try {
      payload = (r.encrypted ? await decryptJson(r.payload, key) : JSON.parse(r.payload)) as Record<string, unknown>;
    } catch {
      continue;
    }
    const matched = terms.find((t) => eventMatchesTerm(r.kind, payload, t));
    if (!matched) continue;
    total += 1;
    const g0 = watchGroupKey(r.kind, payload);
    let g = groups.get(g0.key);
    if (!g) {
      g = { key: g0.key, title: g0.title, app: g0.app, kind: r.kind, matches: [] };
      groups.set(g0.key, g);
    }
    g.matches.push({
      id: r.id,
      capturedAt: r.captured_at,
      kind: r.kind,
      term: matched,
      // Where it came from, so the dashboard can label it (chat vs alert) and jump to it.
      source: typeof r.source === "string" ? r.source : undefined,
      direction: typeof payload.direction === "string" ? payload.direction : undefined,
      text: typeof payload.text === "string" ? payload.text : undefined,
      number: typeof payload.number === "string" ? payload.number : undefined,
      name: typeof payload.name === "string" ? payload.name : undefined,
      app: typeof payload.app === "string" ? payload.app : undefined,
    });
  }
  const out = [...groups.values()]
    .map((g) => ({ ...g, count: g.matches.length }))
    .sort((a, b) => {
      const am = a.matches[0] as { capturedAt: string };
      const bm = b.matches[0] as { capturedAt: string };
      return am.capturedAt < bm.capturedAt ? 1 : -1;
    });
  return c.json({ term: one, totalMatches: total, groups: out });
});

// --- App limits (rules) -----------------------------------------------------

// Parent sets which app packages are blocked on a device.
app.put("/v1/devices/:id/rules", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const deviceId = c.req.param("id");

  const owned = await c.env.DB.prepare(
    "SELECT id, capture_settings FROM devices WHERE id = ? AND account_id = ?",
  )
    .bind(deviceId, accountId)
    .first<{ id: string; capture_settings: string | null }>();
  if (!owned) return c.json({ error: "not_found" }, 404);

  const body = await c.req.json().catch(() => null);
  // Blocked apps and capture settings can be updated together or independently.
  if (Array.isArray(body?.blockedApps)) {
    const blocked = body.blockedApps.filter((x: unknown) => typeof x === "string").slice(0, 200);
    await c.env.DB.prepare("UPDATE devices SET blocked_apps = ? WHERE id = ?")
      .bind(JSON.stringify(blocked), deviceId)
      .run();
  }
  if (body?.captureSettings && typeof body.captureSettings === "object") {
    // Partial update: merge over the stored config so omitted fields keep
    // their current values instead of resetting to defaults. The version
    // bumps (unless a higher one is supplied) so the child re-applies.
    const merged = applyRemoteConfigUpdate(parseCapture(owned.capture_settings), body.captureSettings);
    await c.env.DB.prepare("UPDATE devices SET capture_settings = ? WHERE id = ?")
      .bind(JSON.stringify(merged), deviceId)
      .run();
  }
  // mirrorDestinations writes are IGNORED: parents cannot add/remove servers.
  // The phone takes its servers from the owner-signed list (GET /v1/server-list).
  const row = await c.env.DB.prepare("SELECT blocked_apps, capture_settings FROM devices WHERE id = ?")
    .bind(deviceId)
    .first<{ blocked_apps: string | null; capture_settings: string | null }>();
  return c.json({
    blockedApps: parseBlocked(row?.blocked_apps ?? null),
    captureSettings: parseCapture(row?.capture_settings ?? null),
    mirrorDestinations: [],
  });
});

// Parent reads a device's full remote config (the extended captureSettings
// the child receives in GET /v1/rules).
app.get("/v1/devices/:id/config", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const deviceId = c.req.param("id");
  const owned = await c.env.DB.prepare(
    "SELECT id, capture_settings FROM devices WHERE id = ? AND account_id = ?",
  )
    .bind(deviceId, accountId)
    .first<{ id: string; capture_settings: string | null }>();
  if (!owned) return c.json({ error: "not_found" }, 404);
  const captureSettings = parseCapture(owned.capture_settings);
  return c.json({ deviceId, captureSettings, config: captureSettings });
});

// Parent updates a device's remote config. Partial updates merge over the
// stored config; values are validated (types) and clamped server-side. The
// version auto-increments unless a higher version is supplied. Accepts the
// config bare, or wrapped as { captureSettings: {...} } / { config: {...} }.
app.put("/v1/devices/:id/config", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const deviceId = c.req.param("id");
  const owned = await c.env.DB.prepare(
    "SELECT id, capture_settings FROM devices WHERE id = ? AND account_id = ?",
  )
    .bind(deviceId, accountId)
    .first<{ id: string; capture_settings: string | null }>();
  if (!owned) return c.json({ error: "not_found" }, 404);
  const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return c.json({ error: "invalid_body" }, 400);
  const update =
    raw.captureSettings && typeof raw.captureSettings === "object"
      ? raw.captureSettings
      : raw.config && typeof raw.config === "object"
        ? raw.config
        : raw;
  if (!validateRemoteConfigUpdate(update)) return c.json({ error: "invalid_body" }, 400);
  const merged = applyRemoteConfigUpdate(parseCapture(owned.capture_settings), update);
  await c.env.DB.prepare("UPDATE devices SET capture_settings = ? WHERE id = ?")
    .bind(JSON.stringify(merged), deviceId)
    .run();
  return c.json({ deviceId, captureSettings: merged, config: merged });
});

// The monitored device fetches its own block list + remote config (extended
// captureSettings, legacy flat media fields mirrored for older children).
app.get("/v1/rules", async (c) => {
  const token = bearer(c.req.header("authorization"));
  if (!token) return c.json({ error: "invalid_device_token" }, 401);
  const row = await c.env.DB.prepare(
    "SELECT blocked_apps, capture_settings FROM devices WHERE device_token_hash = ?",
  )
    .bind(await hashToken(token))
    .first<{ blocked_apps: string | null; capture_settings: string | null }>();
  if (!row) return c.json({ error: "invalid_device_token" }, 401);
  return c.json({
    blockedApps: parseBlocked(row.blocked_apps),
    captureSettings: parseCapture(row.capture_settings),
    // Legacy: servers come from the owner-signed list (GET /v1/server-list),
    // never from parent-managed rules. Always [].
    mirrorDestinations: [],
  });
});

// --- Remote commands (lock / unlock / capture_now / status_now / sync_now) --

app.post("/v1/devices/:id/commands", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const deviceId = c.req.param("id");
  const owned = await c.env.DB.prepare("SELECT id FROM devices WHERE id = ? AND account_id = ?")
    .bind(deviceId, accountId)
    .first();
  if (!owned) return c.json({ error: "not_found" }, 404);
  const body = await c.req.json().catch(() => null);
  const type = String(body?.type ?? "");
  if (!(COMMAND_TYPES as readonly string[]).includes(type)) return c.json({ error: "invalid_body" }, 400);
  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    "INSERT INTO commands (id, device_id, type, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind(id, deviceId, type, new Date().toISOString())
    .run();
  return c.json({ id, type }, 201);
});

app.get("/v1/commands", async (c) => {
  const token = bearer(c.req.header("authorization"));
  if (!token) return c.json({ error: "invalid_device_token" }, 401);
  const dev = await c.env.DB.prepare("SELECT id FROM devices WHERE device_token_hash = ?")
    .bind(await hashToken(token))
    .first<{ id: string }>();
  if (!dev) return c.json({ error: "invalid_device_token" }, 401);
  const { results } = await c.env.DB.prepare(
    "SELECT id, type FROM commands WHERE device_id = ? AND done_at IS NULL ORDER BY created_at ASC LIMIT 20",
  )
    .bind(dev.id)
    .all<{ id: string; type: string }>();
  return c.json({ commands: results });
});

app.post("/v1/commands/ack", async (c) => {
  const token = bearer(c.req.header("authorization"));
  if (!token) return c.json({ error: "invalid_device_token" }, 401);
  const dev = await c.env.DB.prepare("SELECT id FROM devices WHERE device_token_hash = ?")
    .bind(await hashToken(token))
    .first<{ id: string }>();
  if (!dev) return c.json({ error: "invalid_device_token" }, 401);
  const body = await c.req.json().catch(() => null);
  const ids: string[] = Array.isArray(body?.ids)
    ? body.ids.filter((x: unknown): x is string => typeof x === "string").slice(0, 50)
    : [];
  const now = new Date().toISOString();
  for (const id of ids) {
    await c.env.DB.prepare("UPDATE commands SET done_at = ? WHERE id = ? AND device_id = ?")
      .bind(now, id, dev.id)
      .run();
  }
  return c.json({ acked: ids.length });
});

// --- Child OTA update manifest ----------------------------------------------
// The APK is hosted at an external https URL (uploaded by the owner); this
// server only stores/serves the owner-signed manifest (see
// validateAppUpdateManifest). One manifest per app ("child" only).

// Parent sets/replaces the child update manifest.
app.put("/v1/app-update", async (c) => {
  const accountId = await requireAccount(c);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const body = await c.req.json().catch(() => null);
  const checked = validateAppUpdateManifest(body);
  if (!checked.ok) return c.json({ error: "invalid_body" }, 400);
  await ensureAppUpdateTable(c.env.DB);
  const updatedAt = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO app_updates (app, manifest, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(app) DO UPDATE SET manifest = excluded.manifest, updated_at = excluded.updated_at`,
  )
    .bind(checked.manifest.app, JSON.stringify(checked.manifest), updatedAt)
    .run();
  return c.json({ ...checked.manifest, updatedAt });
});

// The monitored device polls for an update. 204 = no manifest set.
app.get("/v1/app-update", async (c) => {
  const token = bearer(c.req.header("authorization"));
  if (!token) return c.json({ error: "invalid_device_token" }, 401);
  const dev = await c.env.DB.prepare("SELECT id FROM devices WHERE device_token_hash = ?")
    .bind(await hashToken(token))
    .first<{ id: string }>();
  if (!dev) return c.json({ error: "invalid_device_token" }, 401);
  const appName = c.req.query("app") ?? "child";
  if (appName !== "child") return c.json({ error: "unknown_app" }, 404);
  await ensureAppUpdateTable(c.env.DB);
  const row = await c.env.DB.prepare("SELECT manifest, updated_at FROM app_updates WHERE app = ?")
    .bind(appName)
    .first<{ manifest: string; updated_at: string }>();
  if (!row) return c.body(null, 204);
  return c.json({ ...JSON.parse(row.manifest), updatedAt: row.updated_at });
});

// --- Live screen relay (WebSocket) ------------------------------------------
// WebSocket clients can't set Authorization headers, so the token is a query param.

app.get("/v1/stream/source", async (c) => {
  const token = c.req.query("token") ?? "";
  const row = await c.env.DB.prepare("SELECT id FROM devices WHERE device_token_hash = ?")
    .bind(await hashToken(token))
    .first<{ id: string }>();
  if (!row) return c.json({ error: "unauthorized" }, 401);
  return relayFetch(c.env, row.id, "source", c.req.raw);
});

app.get("/v1/stream/viewer", async (c) => {
  const accountId = await verifyAccountToken(c.req.query("token") ?? "", c.env.ANDSV_JWT_SECRET);
  if (!accountId) return c.json({ error: "unauthorized" }, 401);
  const deviceId = c.req.query("deviceId") ?? "";
  const owned = await c.env.DB.prepare("SELECT id FROM devices WHERE id = ? AND account_id = ?")
    .bind(deviceId, accountId)
    .first();
  if (!owned) return c.json({ error: "not_found" }, 404);
  return relayFetch(c.env, deviceId, "viewer", c.req.raw);
});

function relayFetch(env: Env, deviceId: string, role: string, req: Request): Promise<Response> {
  const stub = env.RELAY.get(env.RELAY.idFromName(deviceId));
  const url = new URL(req.url);
  url.searchParams.set("role", role);
  return stub.fetch(new Request(url.toString(), req));
}

// Everything that isn't an API route is served from the bundled dashboard.
// Static assets + SPA fallback.
// - Hashed files under assets/ are immutable: their name changes when content changes, so they can
//   be cached forever.
// - index.html (and any client route that falls back to it) must NOT be cached, or a browser keeps
//   an old page that points at a JS bundle that no longer exists after a deploy — which then gets
//   served the HTML fallback as JavaScript and renders a blank page.
// - A missing file under assets/ returns a real 404 instead of the HTML fallback, so a stale asset
//   request fails cleanly rather than being handed HTML with the wrong content-type.
app.all("*", (c) => {
  const path = new URL(c.req.url).pathname.replace(/^\/+/, "") || "index.html";
  const direct = ASSETS[path];
  if (direct) {
    const immutable = path.startsWith("assets/");
    return new Response(direct.body, {
      headers: {
        "content-type": direct.type,
        "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      },
    });
  }
  if (path.startsWith("assets/")) {
    return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
  }
  const index = ASSETS["index.html"];
  return new Response(index.body, {
    headers: { "content-type": index.type, "cache-control": "no-cache" },
  });
});

export default app;
