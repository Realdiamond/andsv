import type { FastifyInstance } from "fastify";
import { db } from "../db.ts";
import { requireAccount, bearerToken } from "../auth.ts";
import { hashToken } from "../crypto.ts";
import { validateAppUpdateManifest } from "../remote-config.ts";

// Child OTA update manifest. The APK is hosted at an external https URL
// (uploaded by the owner); this server only stores/serves the signed manifest
// (see validateAppUpdateManifest). One manifest per app ("child" only).
export function registerAppUpdateRoutes(app: FastifyInstance): void {
  // Parent sets/replaces the child update manifest.
  app.put("/v1/app-update", async (req, reply) => {
    const accountId = await requireAccount(req, reply);
    if (!accountId) return;
    const checked = validateAppUpdateManifest(req.body);
    if (!checked.ok) return reply.code(400).send({ error: "invalid_body" });
    const updatedAt = new Date().toISOString();
    db.prepare(
      `INSERT INTO app_updates (app, manifest, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(app) DO UPDATE SET manifest = excluded.manifest, updated_at = excluded.updated_at`,
    ).run(checked.manifest.app, JSON.stringify(checked.manifest), updatedAt);
    return reply.send({ ...checked.manifest, updatedAt });
  });

  // The monitored device polls for an update. 204 = no manifest set.
  app.get("/v1/app-update", async (req, reply) => {
    const token = bearerToken(req);
    const device = token
      ? (db.prepare("SELECT id FROM devices WHERE device_token_hash = ?").get(hashToken(token)) as
          | { id: string }
          | undefined)
      : undefined;
    if (!device) return reply.code(401).send({ error: "invalid_device_token" });
    const appName = (req.query as { app?: string } | undefined)?.app ?? "child";
    if (appName !== "child") return reply.code(404).send({ error: "unknown_app" });
    const row = db.prepare("SELECT manifest, updated_at FROM app_updates WHERE app = ?").get(appName) as
      | { manifest: string; updated_at: string }
      | undefined;
    if (!row) return reply.code(204).send();
    return reply.send({ ...JSON.parse(row.manifest), updatedAt: row.updated_at });
  });
}
