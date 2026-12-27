import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { db } from "../db.ts";
import { requireAccount, bearerToken } from "../auth.ts";
import { hashToken, encryptJson, decryptJson } from "../crypto.ts";

// Dev-server stand-in for the Worker's R2 bucket: media files are written under a temp directory.
// Production uses R2; this keeps the upload/download pipeline exercisable in local tests.
export const MEDIA_DIR = join(tmpdir(), "andsv-media-dev");
const MEDIA_MAX_BYTES = 100 * 1024 * 1024;
// Raw-buffer parsers for every content type the child can send: any
// video/image/audio/text subtype (video/mp4, video/3gpp, image/heic,
// audio/wav, text/plain documents, ...) plus application/* documents
// (pdf, docx, zip, apk, octet-stream). An explicit allowlist here silently
// rejected WhatsApp videos (415) and documents; the route itself enforces
// auth, consent and the 100 MB cap.
const BINARY_TYPE_PATTERNS = [
  /^(video|image|audio|text)\/[\w.+-]+$/,
  /^application\/[\w.+-]+$/,
];

function authDevice(req: FastifyRequest): { id: string; consent: string | null } | null {
  const token = bearerToken(req);
  if (!token) return null;
  const row = db
    .prepare("SELECT id, consent_accepted_at FROM devices WHERE device_token_hash = ?")
    .get(hashToken(token)) as { id: string; consent_accepted_at: string | null } | undefined;
  return row ? { id: row.id, consent: row.consent_accepted_at } : null;
}

export function registerMediaRoutes(app: FastifyInstance): void {
  mkdirSync(MEDIA_DIR, { recursive: true });
  // Collect raw bytes for the binary content types the phone uploads.
  for (const ct of BINARY_TYPE_PATTERNS) {
    try {
      app.addContentTypeParser(ct, { parseAs: "buffer", bodyLimit: MEDIA_MAX_BYTES }, (_req, body, done) =>
        done(null, body),
      );
    } catch {
      // parser already registered — fine
    }
  }

  // The monitored device uploads a captured file.
  app.post("/v1/media", async (req, reply) => {
    const device = authDevice(req);
    if (!device) return reply.code(401).send({ error: "invalid_device_token" });
    if (!device.consent) return reply.code(403).send({ error: "consent_not_recorded" });

    const clientId = (req.headers["x-client-id"] as string) || undefined;
    if (clientId) {
      const ex = db
        .prepare("SELECT id FROM events WHERE device_id = ? AND client_id = ?")
        .get(device.id, clientId) as { id: string } | undefined;
      if (ex) return reply.code(200).send({ id: ex.id, deduped: true });
    }

    const buf = req.body as Buffer;
    if (!buf || buf.length === 0 || buf.length > MEDIA_MAX_BYTES) {
      return reply.code(400).send({ error: "invalid_body" });
    }

    const contentType = (req.headers["content-type"] as string) || "application/octet-stream";
    const key = `media/${device.id}/${randomUUID()}`;
    const safe = key.replace(/[^a-zA-Z0-9/_-]/g, "_");
    const dest = join(MEDIA_DIR, safe);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);

    const num = (h: string | undefined) => (h && Number(h) ? Number(h) : undefined);
    const payload = {
      key,
      mediaType: ((req.headers["x-media-type"] as string) || "file").slice(0, 24),
      contentType,
      size: buf.length,
      app: (req.headers["x-app"] as string) || undefined,
      name: (req.headers["x-name"] as string) || undefined,
      durationSec: num(req.headers["x-duration-sec"] as string),
    };
    const capturedAt = (req.headers["x-captured-at"] as string) || new Date().toISOString();
    const now = new Date().toISOString();
    const id = randomUUID();
    db.prepare(
      `INSERT INTO events (id, device_id, kind, captured_at, received_at, payload, encrypted, client_id, source, dedup_key, app)
       VALUES (?, ?, 'media', ?, ?, ?, 1, ?, NULL, NULL, ?)`,
    ).run(id, device.id, capturedAt, now, encryptJson(payload), clientId ?? null,
      typeof payload.app === "string" && payload.app.trim() ? payload.app.trim().slice(0, 120) : null);
    db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(now, device.id);
    return reply.code(201).send({ id, deduped: false });
  });

  // The parent streams a captured file back.
  app.get("/v1/devices/:id/media/:mediaId", async (req, reply) => {
    const accountId = await requireAccount(req, reply);
    if (!accountId) return;
    const { id, mediaId } = req.params as { id: string; mediaId: string };
    const owned = db.prepare("SELECT id FROM devices WHERE id = ? AND account_id = ?").get(id, accountId);
    if (!owned) return reply.code(404).send({ error: "not_found" });

    const row = db
      .prepare("SELECT payload, encrypted FROM events WHERE id = ? AND device_id = ? AND kind = 'media'")
      .get(mediaId, id) as { payload: string; encrypted: number } | undefined;
    if (!row) return reply.code(404).send({ error: "not_found" });
    let meta: Record<string, unknown>;
    try {
      meta = (row.encrypted ? decryptJson(row.payload) : JSON.parse(row.payload)) as Record<string, unknown>;
    } catch {
      return reply.code(404).send({ error: "not_found" });
    }
    const key = meta.key;
    if (typeof key !== "string" || !key.startsWith(`media/${id}/`)) return reply.code(404).send({ error: "not_found" });
    const safe = key.replace(/[^a-zA-Z0-9/_-]/g, "_");
    const path = join(MEDIA_DIR, safe);
    if (!existsSync(path)) return reply.code(404).send({ error: "not_found" });
    reply.header("content-type", typeof meta.contentType === "string" ? meta.contentType : "application/octet-stream");
    reply.header("cache-control", "private, max-age=3600");
    return reply.send(readFileSync(path));
  });
}
