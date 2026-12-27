import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { db } from "../db.ts";
import { requireAccount, bearerToken } from "../auth.ts";
import { hashToken, encryptJson, decryptJson } from "../crypto.ts";
import { isEventKind, isSensitiveKind } from "../shared.ts";
import { parseRemoteConfig } from "../remote-config.ts";
import type { EventKind } from "../shared.ts";
import { parseBlocked, toSummary, SELECT_COLS } from "./devices.ts";

interface AuthedDevice {
  id: string;
  consent: string | null;
}

function authenticateDevice(req: FastifyRequest): AuthedDevice | null {
  const token = bearerToken(req);
  if (!token) return null;
  const row = db
    .prepare("SELECT id, consent_accepted_at FROM devices WHERE device_token_hash = ?")
    .get(hashToken(token)) as { id: string; consent_accepted_at: string | null } | undefined;
  if (!row) return null;
  return { id: row.id, consent: row.consent_accepted_at };
}

const eventSchema = z.object({
  // No-loss rule: kind/timestamp may be missing; insertEvent preserves the event anyway.
  kind: z.string().optional().nullable(),
  capturedAt: z.string().optional().nullable(),
  payload: z.unknown(),
  // Source tag ("sms", "contacts", ...); may also ride inside the payload.
  source: z.string().max(80).optional().nullable(),
  // Offline sync: a stable id the device assigns so a re-sent event is de-duplicated, not stored twice.
  // 200: child ids embed hashes (calendar-<id>-<beginMs>-<64hex> exceeds 80).
  clientId: z.string().min(1).max(200).optional(),
});

// Batch envelope only; each event is validated individually in the handler
// so one invalid event can never poison-pill the whole batch (FIFO head-of-
// line blocking froze a real queue at 400 invalid_body). Valid events are
// accepted, invalid ones returned in `rejected` with a reason.
const batchSchema = z.object({
  events: z.array(z.unknown()).min(1).max(200),
});

/**
 * Plaintext app tag for filtered loading: the payload's app/package value, kept
 * exactly as the phone sent it (the parent filter values come from the same
 * field). Null when the payload carries none (location, status, ...).
 */
export function appOf(payload: unknown): string | null {
  const p = (payload ?? {}) as Record<string, unknown>;
  for (const key of ["app", "package", "packageName"]) {
    const v = p[key];
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 120);
  }
  return null;
}

/** Parse a comma-separated app filter (one app can be stored under several values). */
export function parseAppFilter(raw: string | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(",").map((v) => v.trim()).filter(Boolean))].slice(0, 20);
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

/**
 * Derive the plaintext source tag and content fingerprint (dedup_key) for an
 * event. Messages: "chat" (on-screen reader), "sms", "raw" (testing-only
 * unfiltered capture), else "notification"; the fingerprint folds the capture
 * day so the reader re-reading the same visible screen collapses while a
 * genuine repeat on another day is kept. Contact/calendar/apps events get
 * their canonical source and a fingerprint over the whole payload (minus
 * sync-meta keys), so unchanged re-syncs and repeat SMS reconciles collapse
 * while edits store as new rows. Other kinds get neither (locations and
 * usage are legitimately dense). clientId dedup applies to every kind.
 */
function eventMeta(
  deviceId: string,
  e: { kind: string; capturedAt: string; payload?: unknown; source?: string | null },
): { source: string | null; dedupKey: string | null } {
  const newSource = NEW_KIND_SOURCE[e.kind];
  if (newSource) {
    const parts = [deviceId, e.kind, newSource, canonicalJson(dedupPayload(e.payload))].join("\u0000");
    return { source: newSource, dedupKey: createHash("sha256").update(parts).digest("hex") };
  }
  if (e.kind !== "message") return { source: null, dedupKey: null };
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const rawSource = typeof p.source === "string" ? p.source : typeof e.source === "string" ? e.source : undefined;
  const source =
    rawSource === "chat" ? "chat" : rawSource === "raw" ? "raw" : rawSource === "sms" ? "sms" : "notification";
  let parts: string;
  if (source === "sms") {
    // SMS payloads may use provider field names (address/body/date, a stable
    // message id) instead of the chat-reader shape; fold both spellings in so
    // a backfill/reconcile repeat of the same SMS collapses, while distinct
    // SMS (different id, address, body or date) never collide and drop.
    const timeKey =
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
    // Prefer the message's own in-app time as its identity; fall back to the capture day.
    // (Unchanged from the original fingerprint so stored rows still dedup.)
    const timeKey = p.appTime ? String(p.appTime) : String(e.capturedAt).slice(0, 10);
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
  const dedupKey = createHash("sha256").update(parts).digest("hex");
  return { source, dedupKey };
}

/**
 * Insert one event for a device, de-duplicating on clientId and on message content. No-loss rule:
 * a missing/invalid timestamp falls back to receipt time and an unknown/missing kind is preserved
 * instead of silently skipped.
 */
function insertEvent(
  deviceId: string,
  input: { kind?: string | null; capturedAt?: string | null; payload?: unknown; clientId?: string; source?: string | null },
  now: string,
): { id: string; deduped: boolean } {
  const e = {
    ...input,
    kind: input.kind?.trim().slice(0, 80) || "unknown",
    capturedAt:
      input.capturedAt && Number.isFinite(Date.parse(input.capturedAt)) ? input.capturedAt : now,
  };
  if (e.clientId) {
    const existing = db
      .prepare("SELECT id FROM events WHERE device_id = ? AND client_id = ?")
      .get(deviceId, e.clientId) as { id: string } | undefined;
    if (existing) return { id: existing.id, deduped: true };
  }
  const { source, dedupKey } = eventMeta(deviceId, e);
  if (dedupKey) {
    const dup = db
      .prepare("SELECT id FROM events WHERE device_id = ? AND dedup_key = ?")
      .get(deviceId, dedupKey) as { id: string } | undefined;
    if (dup) return { id: dup.id, deduped: true };
  }
  const app = appOf(e.payload);
  // contact/calendar/apps carry private content and stay encrypted even if
  // the shared kind list learns them without marking them sensitive.
  const sensitive =
    e.kind === "contact" || e.kind === "calendar" || e.kind === "apps" ||
    !isEventKind(e.kind) || isSensitiveKind(e.kind as EventKind);
  const stored = sensitive ? encryptJson(e.payload) : JSON.stringify(e.payload ?? null);
  const id = randomUUID();
  db.prepare(
    `INSERT INTO events (id, device_id, kind, captured_at, received_at, payload, encrypted, client_id, source, dedup_key, app)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, deviceId, e.kind, e.capturedAt, now, stored, sensitive ? 1 : 0, e.clientId ?? null, source, dedupKey, app);
  return { id, deduped: false };
}

interface EventRow {
  id: string;
  kind: string;
  captured_at: string;
  received_at: string;
  payload: string;
  encrypted: number;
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

/** Check a location fix against the device's geofences and log enter/leave transitions. */
function evaluateGeofences(deviceId: string, lat: number, lon: number, capturedAt: string, now: string): void {
  if (typeof lat !== "number" || typeof lon !== "number") return;
  const zones = db
    .prepare("SELECT id, name, lat, lon, radius_m FROM geofences WHERE device_id = ?")
    .all(deviceId) as { id: string; name: string; lat: number; lon: number; radius_m: number }[];
  if (zones.length === 0) return;
  for (const z of zones) {
    const inside = metersBetween(lat, lon, z.lat, z.lon) <= z.radius_m;
    const prior = db
      .prepare("SELECT inside FROM geofence_state WHERE device_id = ? AND zone_id = ?")
      .get(deviceId, z.id) as { inside: number } | undefined;
    if (!prior) {
      db.prepare("INSERT INTO geofence_state (device_id, zone_id, inside, updated_at) VALUES (?, ?, ?, ?)").run(
        deviceId,
        z.id,
        inside ? 1 : 0,
        now,
      );
      continue;
    }
    if ((prior.inside === 1) === inside) continue;
    const transition = inside ? "enter" : "leave";
    const stored = encryptJson({ zoneId: z.id, zoneName: z.name, transition, lat, lon });
    db.prepare(
      `INSERT INTO events (id, device_id, kind, captured_at, received_at, payload, encrypted, client_id, source, dedup_key, app)
       VALUES (?, ?, 'geofence', ?, ?, ?, 1, NULL, NULL, NULL, NULL)`,
    ).run(randomUUID(), deviceId, capturedAt, now, stored);
    db.prepare("UPDATE geofence_state SET inside = ?, updated_at = ? WHERE device_id = ? AND zone_id = ?").run(
      inside ? 1 : 0,
      now,
      deviceId,
      z.id,
    );
  }
}

function fixFromPayload(payload: unknown): { lat: number; lon: number } | null {
  const p = (payload ?? {}) as Record<string, unknown>;
  if (typeof p.lat === "number" && typeof p.lon === "number") return { lat: p.lat, lon: p.lon };
  return null;
}

export function registerEventRoutes(app: FastifyInstance): void {
  // The monitored device reports an event.
  app.post("/v1/events", async (req, reply) => {
    const device = authenticateDevice(req);
    if (!device) return reply.code(401).send({ error: "invalid_device_token" });
    // Consent gate: a device with no recorded consent cannot report anything.
    if (!device.consent) return reply.code(403).send({ error: "consent_not_recorded" });

    const parsed = eventSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_body" });
    const now = new Date().toISOString();
    const result = insertEvent(device.id, parsed.data, now);
    if (parsed.data.kind === "location" && !result.deduped) {
      const ll = fixFromPayload(parsed.data.payload);
      if (ll) evaluateGeofences(device.id, ll.lat, ll.lon, parsed.data.capturedAt ?? now, now);
    }
    db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(now, device.id);

    return reply.code(201).send({ id: result.id, deduped: result.deduped });
  });

  // Offline sync: the monitored device flushes a batch of buffered events at once. Each is
  // de-duplicated on its clientId, so re-sending after a dropped connection never doubles data.
  app.post("/v1/events/batch", async (req, reply) => {
    const device = authenticateDevice(req);
    if (!device) return reply.code(401).send({ error: "invalid_device_token" });
    if (!device.consent) return reply.code(403).send({ error: "consent_not_recorded" });

    const parsed = batchSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_body" });

    const now = new Date().toISOString();
    const ids: string[] = [];
    const acceptedClientIds: string[] = [];
    const rejected: { index: number; clientId: string | null; error: string }[] = [];
    const valid: z.infer<typeof eventSchema>[] = [];
    parsed.data.events.forEach((raw, index) => {
      const one = eventSchema.safeParse(raw);
      if (one.success) valid.push(one.data);
      else {
        const cid = (raw as { clientId?: unknown } | null)?.clientId;
        rejected.push({
          index,
          clientId: typeof cid === "string" ? cid.slice(0, 200) : null,
          error: one.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 300),
        });
      }
    });
    if (valid.length === 0) {
      return reply.code(400).send({ error: "invalid_body", accepted: 0, acceptedClientIds, rejected });
    }
    let stored = 0;
    const fixes: { lat: number; lon: number; capturedAt: string }[] = [];
    db.exec("BEGIN");
    try {
      for (const e of valid) {
        const r = insertEvent(device.id, e, now);
        ids.push(r.id);
        if (e.clientId) acceptedClientIds.push(e.clientId);
        if (!r.deduped) stored += 1;
        if (e.kind === "location" && !r.deduped) {
          const ll = fixFromPayload(e.payload);
          if (ll) fixes.push({ ...ll, capturedAt: e.capturedAt ?? now });
        }
      }
      // Evaluate geofences chronologically so a buffered backlog yields correct transitions.
      fixes.sort((a, b) => (a.capturedAt < b.capturedAt ? -1 : 1));
      for (const f of fixes) evaluateGeofences(device.id, f.lat, f.lon, f.capturedAt, now);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(now, device.id);

    return reply.code(201).send({ accepted: ids.length, stored, ids, acceptedClientIds, rejected });
  });

  // The parent reads a device's events.
  app.get("/v1/devices/:id/events", async (req, reply) => {
    const accountId = await requireAccount(req, reply);
    if (!accountId) return;
    const { id } = req.params as { id: string };

    const query = z
      .object({
        kind: z.string().max(80).optional(),
        source: z.string().max(80).optional(),
        // Comma-separated app values; absent = every app (old clients unchanged).
        app: z.string().max(2500).optional(),
        limit: z.coerce.number().int().min(1).max(4000).default(100),
        before: z.string().optional(),
        beforeId: z.string().optional(),
      })
      .safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_query" });

    const owned = db
      .prepare("SELECT id FROM devices WHERE id = ? AND account_id = ?")
      .get(id, accountId);
    if (!owned) return reply.code(404).send({ error: "not_found" });

    const { kind, source, limit, before, beforeId } = query.data;
    const apps = parseAppFilter(query.data.app);
    // Keyset pagination on (captured_at, id): the next page is everything strictly older than the
    // cursor, so "load older" walks the whole history without ever skipping or repeating a row.
    const conds = ["device_id = ?"];
    const args: unknown[] = [id];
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
    const rows = db
      .prepare(
        `SELECT id, kind, captured_at, received_at, payload, encrypted FROM events
           WHERE ${conds.join(" AND ")} ORDER BY captured_at DESC, id DESC LIMIT ?`,
      )
      .all(...(args as never[])) as unknown as EventRow[];

    const events = rows.map((r) => ({
      id: r.id,
      deviceId: id,
      kind: r.kind,
      capturedAt: r.captured_at,
      receivedAt: r.received_at,
      payload: r.encrypted ? decryptJson(r.payload) : JSON.parse(r.payload),
    }));
    const last = rows.length === limit ? rows[rows.length - 1] : null;
    return reply.send({
      events,
      nextBefore: last ? last.captured_at : null,
      nextBeforeId: last ? last.id : null,
    });
  });


  // Incremental dashboard sync by received-time cursor (see Worker mirror).
  app.get("/v1/devices/:id/sync", async (req, reply) => {
    const accountId = await requireAccount(req, reply);
    if (!accountId) return;
    const { id } = req.params as { id: string };
    const query = z.object({
      after: z.string().optional(), afterId: z.string().optional(),
      checkpoint: z.string().optional(),
      // Optional tab/filter scoping: kind/source/app restrict the stream so a
      // page is 500 of that tab's events, not 500 of everything. Absent = the
      // full stream exactly as before (old clients unchanged). The cursor is
      // a position in arrival order, so a filtered page after an unfiltered
      // cursor (or vice versa) still skips nothing the filter matches.
      kind: z.string().max(80).optional(),
      source: z.string().max(80).optional(),
      app: z.string().max(2500).optional(),
      limit: z.coerce.number().int().min(1).max(4000).default(500),
    }).safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_query" });
    const row = db.prepare(`SELECT ${SELECT_COLS} FROM devices WHERE id = ? AND account_id = ?`)
      .get(id, accountId) as Parameters<typeof toSummary>[0] | undefined;
    if (!row) return reply.code(404).send({ error: "not_found" });
    const apps = parseAppFilter(query.data.app);
    const filterConds: string[] = [];
    const filterArgs: unknown[] = [];
    if (query.data.kind) { filterConds.push("kind = ?"); filterArgs.push(query.data.kind); }
    if (query.data.source) { filterConds.push("source = ?"); filterArgs.push(query.data.source); }
    if (apps.length > 0) {
      filterConds.push(`app IN (${apps.map(() => "?").join(", ")})`);
      filterArgs.push(...apps);
    }
    const filterSql = filterConds.length ? ` AND ${filterConds.join(" AND ")}` : "";
    if (query.data.checkpoint === "1") {
      const last = db.prepare(
        `SELECT received_at, id FROM events WHERE device_id = ?${filterSql} ORDER BY received_at DESC, id DESC LIMIT 1`,
      ).get(id, ...(filterArgs as never[])) as { received_at: string; id: string } | undefined;
      return reply.send({ device: toSummary(row), events: [], nextAfter: last?.received_at ?? null, nextAfterId: last?.id ?? null });
    }
    const after = query.data.after ?? "";
    const rows = db.prepare(
      `SELECT id, kind, captured_at, received_at, payload, encrypted, source, app FROM events
        WHERE device_id = ?${filterSql} AND (received_at > ? OR (received_at = ? AND id > ?))
        ORDER BY received_at ASC, id ASC LIMIT ?`,
    ).all(id, ...(filterArgs as never[]), after, after, query.data.afterId ?? "", query.data.limit) as unknown as (EventRow & { source?: string; app?: string | null })[];
    const events = rows.map((r) => ({
      id: r.id, deviceId: id, kind: r.kind, capturedAt: r.captured_at, receivedAt: r.received_at,
      source: r.source ?? undefined,
      app: r.app ?? undefined,
      payload: r.encrypted ? decryptJson(r.payload) : JSON.parse(r.payload),
    }));
    const last = rows.length === query.data.limit ? rows[rows.length - 1] : null;
    return reply.send({ device: toSummary(row), events, nextAfter: last?.received_at ?? null, nextAfterId: last?.id ?? null });
  });

  // The monitored device fetches its own block list.
  app.get("/v1/rules", async (req, reply) => {
    const device = authenticateDevice(req);
    if (!device) return reply.code(401).send({ error: "invalid_device_token" });
    const row = db.prepare("SELECT blocked_apps, capture_settings FROM devices WHERE id = ?").get(device.id) as
      | { blocked_apps: string | null; capture_settings: string | null }
      | undefined;
    return reply.send({
      blockedApps: parseBlocked(row?.blocked_apps ?? null),
      // Full remote config (extended captureSettings, legacy flat media
      // fields mirrored at the top level for older child versions).
      captureSettings: parseRemoteConfig(row?.capture_settings ?? null),
      // Legacy: servers come from the owner-signed list (GET /v1/server-list),
      // never from parent-managed rules. Always [].
      mirrorDestinations: [],
    });
  });

  // The monitored device fetches and acknowledges remote commands.
  app.get("/v1/commands", async (req, reply) => {
    const device = authenticateDevice(req);
    if (!device) return reply.code(401).send({ error: "invalid_device_token" });
    const rows = db
      .prepare(
        "SELECT id, type FROM commands WHERE device_id = ? AND done_at IS NULL ORDER BY created_at ASC LIMIT 20",
      )
      .all(device.id);
    return reply.send({ commands: rows });
  });

  app.post("/v1/commands/ack", async (req, reply) => {
    const device = authenticateDevice(req);
    if (!device) return reply.code(401).send({ error: "invalid_device_token" });
    const body = z.object({ ids: z.array(z.string()).max(50) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_body" });
    const now = new Date().toISOString();
    const stmt = db.prepare("UPDATE commands SET done_at = ? WHERE id = ? AND device_id = ?");
    for (const id of body.data.ids) stmt.run(now, id, device.id);
    return reply.send({ acked: body.data.ids.length });
  });
}
