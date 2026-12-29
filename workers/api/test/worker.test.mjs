// Worker test suite: runs the real Worker in Miniflare with local D1 + R2,
// so the deployed code path (not just the Node mirror) is exercised.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { createPublicKey, verify as cryptoVerify } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
let mf;

before(async () => {
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    conditions: ["worker", "browser"],
    external: ["node:*"],
    outfile: out,
    logLevel: "silent",
  });
  mf = new Miniflare({
    script: readFileSync(out, "utf8"),
    modules: true,
    compatibilityDate: "2024-11-01",
    d1Databases: ["DB"],
    r2Buckets: ["MEDIA"],
    durableObjects: { RELAY: "StreamRelay" },
    bindings: {
      ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
      ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
      MESSAGES_PLAINTEXT: "0",
    },
    // Enrollment enroll-callbacks to the main server are routed back to this
    // same Worker (it plays both main and mirror in tests).
    outboundService: async (request) => mf.dispatchFetch(request),
  });
  const db = await mf.getD1Database("DB");
  const schema = readFileSync(join(here, "../schema.sql"), "utf8");
  await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
});

after(async () => { await mf?.dispose(); });

async function req(path, { method = "GET", token, body, headers = {} } = {}) {
  const res = await mf.dispatchFetch(`http://localhost${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? (typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body)) : undefined,
  });
  return res;
}
const json = async (res) => JSON.parse(await res.text());

async function setup() {
  const email = `w${Math.random().toString(36).slice(2)}@example.com`;
  const signup = await req("/v1/accounts", { method: "POST", body: { email, password: "supersecret" } });
  assert.equal(signup.status, 201);
  const accountToken = (await json(signup)).token;
  const created = await req("/v1/devices", { method: "POST", token: accountToken, body: { name: "Kid phone" } });
  assert.equal(created.status, 201);
  const { deviceId, pairCode } = await json(created);
  const paired = await req("/v1/pairing", {
    method: "POST",
    body: { pairCode, deviceName: "Kid phone", platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() },
  });
  assert.equal(paired.status, 201);
  const deviceToken = (await json(paired)).deviceToken;
  return { email, accountToken, deviceId, deviceToken };
}

test("health", async () => {
  const res = await req("/health");
  assert.equal(res.status, 200);
  assert.deepEqual(await json(res), { ok: true });
});

test("full flow: signup -> pair -> location event -> parent reads it back", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const reported = await req("/v1/events", {
    method: "POST", token: deviceToken,
    body: { kind: "location", capturedAt: new Date().toISOString(), payload: { lat: 6.5244, lon: 3.3792, accuracyM: 12 } },
  });
  assert.equal(reported.status, 201);
  const read = await req(`/v1/devices/${deviceId}/events?kind=location`, { token: accountToken });
  assert.equal(read.status, 200);
  const { events } = await json(read);
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.lat, 6.5244);
});

test("partial capture-settings update keeps other stored values", async () => {
  const { accountToken, deviceId } = await setup();
  const put = (captureSettings) => req(`/v1/devices/${deviceId}/rules`, { method: "PUT", token: accountToken, body: { captureSettings } });
  assert.equal((await put({ mediaWifiOnly: false, capturePhotos: false, captureVoice: false, maxMediaMb: 5 })).status, 200);
  const partial = await put({ captureCalls: false });
  assert.equal(partial.status, 200);
  // Extended config: legacy flat media fields still mirror `media`, the new
  // sections carry defaults, and each PUT bumps the version.
  const cs = (await json(partial)).captureSettings;
  assert.equal(cs.version, 2);
  assert.deepEqual(
    {
      mediaWifiOnly: cs.mediaWifiOnly, capturePhotos: cs.capturePhotos,
      captureVoice: cs.captureVoice, captureCalls: cs.captureCalls,
      captureDocuments: cs.captureDocuments, limitMediaSize: cs.limitMediaSize,
      maxMediaMb: cs.maxMediaMb,
    },
    {
      mediaWifiOnly: false, capturePhotos: false, captureVoice: false,
      captureCalls: false, captureDocuments: true, limitMediaSize: true, maxMediaMb: 5,
    },
  );
  assert.equal(cs.media.captureCalls, false);
  assert.equal(cs.media.maxMediaMb, 5);
  assert.equal(cs.notifications.filteringEnabled, false);
  assert.equal(cs.upload.batchSize, 100);
});

test("media upload is stored in R2 and streamed back to the parent", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const bytes = new TextEncoder().encode("fake-jpeg-bytes");
  const up = await req("/v1/media", {
    method: "POST", token: deviceToken, body: bytes,
    headers: { "content-type": "image/jpeg", "x-media-type": "photo", "content-length": String(bytes.length), "x-captured-at": new Date().toISOString() },
  });
  assert.equal(up.status, 201);
  const { id } = await json(up);
  const down = await req(`/v1/devices/${deviceId}/media/${id}`, { token: accountToken });
  assert.equal(down.status, 200);
  assert.equal(await down.text(), "fake-jpeg-bytes");
});

test("video/mp4 2MB upload is accepted and streamed back; unauth rejected", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const bytes = new Uint8Array(2 * 1024 * 1024).fill(7);
  const up = await req("/v1/media", {
    method: "POST", token: deviceToken, body: bytes,
    headers: { "content-type": "video/mp4", "x-media-type": "video", "content-length": String(bytes.length) },
  });
  assert.equal(up.status, 201);
  const { id } = await json(up);
  const down = await req(`/v1/devices/${deviceId}/media/${id}`, { token: accountToken });
  assert.equal(down.status, 200);
  assert.equal(down.headers.get("content-type"), "video/mp4");
  assert.equal((await down.arrayBuffer()).byteLength, bytes.length);
  const unauth = await req("/v1/media", {
    method: "POST", body: bytes,
    headers: { "content-type": "video/mp4", "x-media-type": "video", "content-length": String(bytes.length) },
  });
  assert.equal(unauth.status, 401);
});

test("unauthenticated and wrong-account access is denied", async () => {
  const { deviceId } = await setup();
  assert.equal((await req(`/v1/devices/${deviceId}/events`)).status, 401);
  const other = await setup();
  assert.equal((await req(`/v1/devices/${deviceId}/events`, { token: other.accountToken })).status, 404);
});

test("deleting a device with geofences and media removes rows and R2 objects", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const zone = await req(`/v1/devices/${deviceId}/geofences`, {
    method: "POST", token: accountToken, body: { name: "School", lat: 6.5244, lon: 3.3792, radiusM: 200 },
  });
  assert.equal(zone.status, 201);
  await req("/v1/events", {
    method: "POST", token: deviceToken,
    body: { kind: "location", capturedAt: new Date().toISOString(), payload: { lat: 6.5244, lon: 3.3792 } },
  });
  const bytes = new TextEncoder().encode("fake-jpeg-bytes");
  const up = await req("/v1/media", {
    method: "POST", token: deviceToken, body: bytes,
    headers: { "content-type": "image/jpeg", "x-media-type": "photo", "content-length": String(bytes.length) },
  });
  assert.equal(up.status, 201);
  const del = await req(`/v1/devices/${deviceId}`, { method: "DELETE", token: accountToken });
  assert.equal(del.status, 200);
  assert.equal((await req(`/v1/devices/${deviceId}`, { token: accountToken })).status, 404);
  const bucket = await mf.getR2Bucket("MEDIA");
  const listed = await bucket.list({ prefix: `media/${deviceId}/` });
  assert.equal(listed.objects.length, 0);
});

test("deleting a geofence with tracked state succeeds", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const zone = await req(`/v1/devices/${deviceId}/geofences`, {
    method: "POST", token: accountToken, body: { name: "School", lat: 6.5244, lon: 3.3792, radiusM: 200 },
  });
  const zoneId = (await json(zone)).zone.id;
  await req("/v1/events", {
    method: "POST", token: deviceToken,
    body: { kind: "location", capturedAt: new Date().toISOString(), payload: { lat: 6.5244, lon: 3.3792 } },
  });
  const del = await req(`/v1/devices/${deviceId}/geofences/${zoneId}`, { method: "DELETE", token: accountToken });
  assert.equal(del.status, 200);
});

test("legitimate repeated message with a different occurrence is kept", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const payload = { app: "com.whatsapp", text: "ok", conversation: "Jake", sender: "Jake", direction: "in", source: "chat", appTime: "1:00 PM" };
  const at = new Date().toISOString();
  for (const [clientId, p] of [["ok-1", payload], ["ok-2", { ...payload, occurrence: 1 }], ["ok-3", { ...payload, occurrence: 1 }]]) {
    const r = await req("/v1/events", { method: "POST", token: deviceToken, body: { kind: "message", capturedAt: at, payload: p, clientId } });
    assert.equal(r.status, 201);
  }
  const list = await json(await req(`/v1/devices/${deviceId}/events?kind=message`, { token: accountToken }));
  assert.equal(list.events.length, 2);
});

test("unknown-chat message is re-attributed when its titled copy arrives", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const unknownAt = "2026-12-07T06:00:00.000Z";
  const titledAt = "2026-12-07T08:00:00.000Z";
  const unknown = { app: "com.whatsapp", text: "see you at six", conversation: "Unknown chat · 7 Dec 03:02", sender: "Unknown chat · 7 Dec 03:02", direction: "in", source: "chat", appTime: "3:02 PM" };
  const titled = { ...unknown, conversation: "Ada", sender: "Ada" };
  const r1 = await req("/v1/events", { method: "POST", token: deviceToken, body: { kind: "message", capturedAt: unknownAt, payload: unknown, clientId: "u-1" } });
  assert.equal(r1.status, 201);
  const r2 = await req("/v1/events", { method: "POST", token: deviceToken, body: { kind: "message", capturedAt: titledAt, payload: titled, clientId: "u-2" } });
  assert.equal(r2.status, 201);
  assert.equal((await json(r2)).deduped, true);
  // A second re-read of the titled copy still dedups instead of inserting again.
  const r3 = await req("/v1/events", { method: "POST", token: deviceToken, body: { kind: "message", capturedAt: titledAt, payload: titled, clientId: "u-3" } });
  assert.equal((await json(r3)).deduped, true);
  const list = await json(await req(`/v1/devices/${deviceId}/events?kind=message`, { token: accountToken }));
  assert.equal(list.events.length, 1);
  assert.equal(list.events[0].payload.conversation, "Ada");
  assert.equal(list.events[0].payload.sender, "Ada");
  assert.equal(list.events[0].payload.text, "see you at six");
  // The original capture time is kept (when the message was first seen).
  assert.equal(list.events[0].capturedAt, unknownAt);
});

test("titled message with no matching unknown row inserts normally", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const r = await req("/v1/events", { method: "POST", token: deviceToken, body: { kind: "message", capturedAt: new Date().toISOString(), payload: { app: "com.whatsapp", text: "hello", conversation: "Ada", sender: "Ada", direction: "in", source: "chat", appTime: "3:02 PM" }, clientId: "t-1" } });
  assert.equal(r.status, 201);
  assert.equal((await json(r)).deduped, false);
  const list = await json(await req(`/v1/devices/${deviceId}/events?kind=message`, { token: accountToken }));
  assert.equal(list.events.length, 1);
  assert.equal(list.events[0].payload.conversation, "Ada");
});

test("titled message with different content does not merge into an unknown row", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const at = new Date().toISOString();
  const unknown = { app: "com.whatsapp", text: "see you at six", conversation: "Unknown chat · 7 Dec 03:02", sender: "Unknown chat · 7 Dec 03:02", direction: "in", source: "chat", appTime: "3:02 PM" };
  const post = (clientId, p) => req("/v1/events", { method: "POST", token: deviceToken, body: { kind: "message", capturedAt: at, payload: p, clientId } });
  await post("m-1", unknown);
  await post("m-2", { ...unknown, conversation: "Ada", sender: "Ada", text: "see you at seven" }); // different text
  await post("m-3", { ...unknown, conversation: "Ada", sender: "Ada", appTime: "3:03 PM" }); // different in-app time
  await post("m-4", { ...unknown, conversation: "Ada", sender: "Ada", occurrence: 1 }); // different occurrence
  const list = await json(await req(`/v1/devices/${deviceId}/events?kind=message`, { token: accountToken }));
  assert.equal(list.events.length, 4);
  assert.equal(list.events.filter((e) => e.payload.conversation.startsWith("Unknown chat")).length, 1);
});

test("identical messages in two unknown sessions are both kept", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const at = new Date().toISOString();
  const base = { app: "com.whatsapp", text: "ok", direction: "in", source: "chat", appTime: "3:02 PM" };
  const post = (clientId, conversation) => req("/v1/events", { method: "POST", token: deviceToken, body: { kind: "message", capturedAt: at, payload: { ...base, conversation, sender: conversation }, clientId } });
  await post("k-1", "Unknown chat · 7 Dec 03:02");
  await post("k-2", "Unknown chat · 7 Dec 04:15");
  const list = await json(await req(`/v1/devices/${deviceId}/events?kind=message`, { token: accountToken }));
  assert.equal(list.events.length, 2);
});

test("lazy migration creates the content_key column and index on a database that predates them", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-content-key-index-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const mf3 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings: {
      ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
      ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
      MESSAGES_PLAINTEXT: "0",
    },
  });
  try {
    const db = await mf3.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    // Simulate live D1 before the merge: no content_key column, no index.
    await db.exec("DROP INDEX IF EXISTS idx_events_content_key");
    await db.exec("ALTER TABLE events DROP COLUMN content_key");
    const r3 = async (path, { method = "GET", token, body } = {}) => mf3.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    // The first request runs the lazy migrations.
    const signup = await r3("/v1/accounts", { method: "POST", body: { email: "ckindex@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const cols = await db.prepare("PRAGMA table_info(events)").all();
    assert.ok(cols.results.some((c) => c.name === "content_key"), "content_key column should be created lazily");
    const idx = await db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_content_key'").first();
    assert.ok(idx, "content_key index should be created lazily");
    assert.match(idx.sql, /ON events\(device_id, content_key\) WHERE content_key IS NOT NULL/);
    // And the merge lookup works against the lazily-created index.
    const accountToken = (await json(signup)).token;
    const created = await r3("/v1/devices", { method: "POST", token: accountToken, body: { name: "Index phone" } });
    const { deviceId, pairCode } = await json(created);
    const paired = await r3("/v1/pairing", { method: "POST", body: { pairCode, deviceName: "Index phone", platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
    const deviceToken = (await json(paired)).deviceToken;
    const at = new Date().toISOString();
    const unknown = { app: "com.whatsapp", text: "see you at six", conversation: "Unknown chat · 7 Dec 03:02", sender: "Unknown chat · 7 Dec 03:02", direction: "in", source: "chat", appTime: "3:02 PM" };
    const r1 = await r3("/v1/events", { method: "POST", token: deviceToken, body: { kind: "message", capturedAt: at, payload: unknown, clientId: "i-1" } });
    assert.equal(r1.status, 201);
    const r2 = await r3("/v1/events", { method: "POST", token: deviceToken, body: { kind: "message", capturedAt: at, payload: { ...unknown, conversation: "Ada", sender: "Ada" }, clientId: "i-2" } });
    assert.equal(r2.status, 201);
    assert.equal((await json(r2)).deduped, true);
    const list = await json(await r3(`/v1/devices/${deviceId}/events?kind=message`, { token: accountToken }));
    assert.equal(list.events.length, 1);
    assert.equal(list.events[0].payload.conversation, "Ada");
  } finally { await mf3.dispose(); }
});

test("batch preserves unknown kind and missing timestamp, naming accepted clientIds", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const res = await req("/v1/events/batch", {
    method: "POST", token: deviceToken,
    body: { events: [
      { kind: "message", capturedAt: new Date().toISOString(), payload: { app: "WhatsApp", text: "ok", conversation: "X" }, clientId: "w1" },
      { kind: "bogus", payload: { note: "keep me" }, clientId: "w2" },
      { kind: "call", capturedAt: "not-a-date", payload: { number: "123", direction: "in", durationSec: 5 }, clientId: "w3" },
    ] },
  });
  assert.equal(res.status, 201);
  const body = await json(res);
  assert.equal(body.stored, 3);
  assert.deepEqual(body.acceptedClientIds, ["w1", "w2", "w3"]);
  const list = await json(await req(`/v1/devices/${deviceId}/events`, { token: accountToken }));
  assert.equal(list.events.length, 3);
  assert.ok(list.events.some((e) => e.kind === "bogus"));
  assert.ok(list.events.every((e) => Number.isFinite(Date.parse(e.capturedAt))));
});

test("incremental sync returns only events after the received cursor", async () => {
  const { accountToken: token, deviceId, deviceToken } = await setup();
  const post = (clientId, text) => req("/v1/events/batch", {
    method: "POST", token: deviceToken,
    body: { events: [{ clientId, kind: "message", capturedAt: "2026-06-01T10:00:00.000Z",
      payload: { app: "com.whatsapp", sender: "Sis", text, source: "chat", direction: "in", conversation: "Sis" } }] },
  });
  await post("ws1", "first");
  const cpRes = await req(`/v1/devices/${deviceId}/sync?checkpoint=1`, { token });
  assert.equal(cpRes.status, 200);
  const cp = { body: await json(cpRes) };
  assert.ok(cp.body.nextAfter);
  await post("ws2", "second");
  const syncRes = await req(
    `/v1/devices/${deviceId}/sync?after=${encodeURIComponent(cp.body.nextAfter)}&afterId=${cp.body.nextAfterId}`,
    { token },
  );
  assert.equal(syncRes.status, 200);
  const sync = await json(syncRes);
  assert.equal(sync.events.length, 1);
  assert.equal(sync.events[0].payload.text, "second");
  assert.equal(sync.events[0].source, "chat");
});

test("server-list: bundled v1, signature verifies with owner key, tamper fails", async () => {
  const res = await req("/v1/server-list");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control"), /public/);
  const list = await json(res);
  assert.equal(list.version, 1);
  assert.deepEqual(list.servers.map((s) => [s.id, s.role]), [["cloudflare", "main"], ["aws", "mirror"]]);
  const canonical = (l) => JSON.stringify({
    version: l.version,
    servers: l.servers.map((s) => ({ id: s.id, name: s.name, url: s.url, role: s.role })),
  });
  const raw = Buffer.from("DpacGyBxsOx53VzEUJQjgpV6/rY7m32BLTGfpqx+s1Q=", "base64");
  const pub = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]),
    format: "der", type: "spki",
  });
  const sig = Buffer.from(list.signature, "base64");
  assert.equal(cryptoVerify(null, Buffer.from(canonical(list)), pub, sig), true);
  const tampered = structuredClone(list);
  tampered.servers[1].url = "https://evil.example.test";
  assert.equal(cryptoVerify(null, Buffer.from(canonical(tampered)), pub, sig), false);
});

test("enrollment flow: code issue -> peek -> enroll (callback to main) -> single use", async () => {
  const { email, accountToken, deviceToken } = await setup();
  const issued = await req("/v1/enrollment-codes", { method: "POST", token: deviceToken, body: {} });
  assert.equal(issued.status, 201);
  const { code, expiresAt } = await json(issued);
  assert.ok(code.length >= 32 && Date.parse(expiresAt) > Date.now());

  const peek = await req("/v1/enrollment-codes/verify", { method: "POST", body: { code, peek: true } });
  assert.equal(peek.status, 200);
  assert.equal((await json(peek)).email, email);

  // mainUrl must exactly match the signed main; callback routes back to this Worker.
  const badMain = await req("/v1/enroll", { method: "POST", body: { code, mainUrl: "https://evil.example.test" } });
  assert.equal(badMain.status, 400);
  const enrolled = await req("/v1/enroll", {
    method: "POST",
    body: { code, mainUrl: "https://andsv-api.homegoing.workers.dev", deviceName: "Kid phone", platform: "android", appVersion: "1.0.0" },
  });
  assert.equal(enrolled.status, 201);
  const { deviceId: enrolledId, deviceToken: enrolledToken } = await json(enrolled);
  assert.ok(enrolledId && enrolledToken);
  const devices = await json(await req("/v1/devices", { token: accountToken }));
  assert.ok(devices.devices.some((d) => d.id === enrolledId && d.pairedAt));
  const rules = await req("/v1/rules", { token: enrolledToken });
  assert.equal(rules.status, 200);
  assert.deepEqual((await json(rules)).mirrorDestinations, []);

  const replay = await req("/v1/enroll", {
    method: "POST", body: { code, mainUrl: "https://andsv-api.homegoing.workers.dev" },
  });
  assert.equal(replay.status, 410);
});

test("parent mirrorDestinations writes are ignored; rules always []", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const put = await req(`/v1/devices/${deviceId}/rules`, {
    method: "PUT", token: accountToken,
    body: { mirrorDestinations: [{ id: "evil", name: "Evil", url: "https://evil.example.test", pairCode: "12345678" }] },
  });
  assert.equal(put.status, 200);
  assert.deepEqual((await json(put)).mirrorDestinations, []);
  const rules = await json(await req("/v1/rules", { token: deviceToken }));
  assert.deepEqual(rules.mirrorDestinations, []);
});

test("D1 read budget: ingestion and sync stop with 503, health stays up", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-budget-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings: {
      ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
      ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
      MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "1",
      ANDSV_SERVER_LIST_JSON: JSON.stringify({
        version: 9,
        servers: [
          { id: "main-test", name: "Main (test)", url: "https://main.example.test", role: "main" },
          { id: "mirror-test", name: "Mirror (test)", url: "https://mirror.example.test", role: "mirror" },
        ],
        signature: Buffer.alloc(64, 1).toString("base64"),
      }),
    },
  });
  try {
    const db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const r2 = async (path, { method = "GET", token, body } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "budget@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name: "Kid phone" } });
    const { deviceId, pairCode } = await json(created);
    const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: "Kid phone", platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
    const deviceToken = (await json(paired)).deviceToken;
    // Setup reads already exceed the 1-row budget, so ingestion must now refuse
    // (phone keeps its queue) and dashboard sync must 503 (cache shows stale).
    const batch = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: { events: [{ clientId: "b1", kind: "message", capturedAt: new Date().toISOString(), payload: { text: "hi" } }] } });
    assert.equal(batch.status, 503);
    const bb = await json(batch);
    assert.equal(bb.error, "d1_budget_reached");
    assert.ok(Date.parse(bb.retryAfter) > Date.now());
    assert.equal((await r2(`/v1/devices/${deviceId}/sync`, { token: accountToken })).status, 503);
    assert.equal((await r2("/health")).status, 200);
    // The signed server list is never budget-blocked, and the env override wins.
    const listRes = await r2("/v1/server-list");
    assert.equal(listRes.status, 200);
    assert.equal((await json(listRes)).version, 9);
  } finally { await mf2.dispose(); }
});

test("D1 read budget: exempt device uploads past the guard up to its cap", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-budget-exempt-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const bindings = {
      ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
    ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "1",
  };
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings,
  });
  try {
    const db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const r2 = async (path, { method = "GET", token, body } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "exempt@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const pairOne = async (name) => {
      const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name } });
      const { deviceId, pairCode } = await json(created);
      const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: name, platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
      return { deviceId, deviceToken: (await json(paired)).deviceToken };
    };
    const a = await pairOne("Exempt phone");
    const b = await pairOne("Control phone");
    const batch = (token, clientId) => r2("/v1/events/batch", { method: "POST", token, body: { events: [{ clientId, kind: "message", capturedAt: new Date().toISOString(), payload: { text: "hi" } }] } });
    // Guard is tripped (budget 1): both phones are refused before any exemption.
    assert.equal((await batch(a.deviceToken, "e0")).status, 503);
    assert.equal((await batch(b.deviceToken, "e0")).status, 503);
    // Exempt only phone A, with a tiny per-device cap so the cap can be observed too.
    await mf2.setOptions({ script: readFileSync(out, "utf8"), modules: true, d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" }, bindings: { ...bindings, D1_BUDGET_EXEMPT_DEVICES: `${a.deviceId}:10` } });
    // The guard still blocks the control phone (proves the budget state survived
    // the reload and the exemption is per-device, not a guard reset).
    assert.equal((await batch(b.deviceToken, "e1")).status, 503);
    // Phone A uploads past the guard...
    let successes = 0;
    let capped = false;
    for (let i = 0; i < 12; i++) {
      const res = await batch(a.deviceToken, `e-a${i}`);
      if (res.status === 201) { successes++; continue; }
      assert.equal(res.status, 503);
      assert.equal((await json(res)).error, "d1_budget_reached");
      capped = true;
      break;
    }
    assert.ok(successes >= 1, "exempt device should upload at least once past the guard");
    assert.ok(capped, "exempt device should hit its cap and be refused again");
  } finally { await mf2.dispose(); }
});

test("D1 read budget: read-exempt device's dashboard reads pass the guard up to a separate cap", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-budget-read-exempt-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const bindings = {
    ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
    ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "1",
  };
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings,
  });
  try {
    const db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const r2 = async (path, { method = "GET", token, body } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "readexempt@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const pairOne = async (name) => {
      const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name } });
      const { deviceId, pairCode } = await json(created);
      const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: name, platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
      return { deviceId, deviceToken: (await json(paired)).deviceToken };
    };
    const a = await pairOne("Read-exempt phone");
    const b = await pairOne("Control phone");
    const sync = (deviceId) => r2(`/v1/devices/${deviceId}/sync`, { token: accountToken });
    // Guard is tripped (budget 1): dashboard reads are refused for both phones.
    assert.equal((await sync(a.deviceId)).status, 503);
    assert.equal((await sync(b.deviceId)).status, 503);
    // Exempt only phone A for reads, with a tiny per-device cap.
    await mf2.setOptions({ script: readFileSync(out, "utf8"), modules: true, d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" }, bindings: { ...bindings, D1_BUDGET_EXEMPT_READ_DEVICES: `${a.deviceId}:10` } });
    // The control phone's reads stay blocked (per-device, not a guard reset).
    assert.equal((await sync(b.deviceId)).status, 503);
    // Phone A's dashboard reads pass the guard...
    let successes = 0;
    let capped = false;
    for (let i = 0; i < 12; i++) {
      const res = await sync(a.deviceId);
      if (res.status === 200) { successes++; continue; }
      assert.equal(res.status, 503);
      assert.equal((await json(res)).error, "d1_budget_reached");
      capped = true;
      break;
    }
    assert.ok(successes >= 1, "read-exempt device should read at least once past the guard");
    assert.ok(capped, "read-exempt device should hit its read cap and be refused again");
    // Uploads are unaffected by the read exemption (no upload exemption set).
    const batch = await r2("/v1/events/batch", { method: "POST", token: a.deviceToken, body: { events: [{ clientId: "r1", kind: "message", capturedAt: new Date().toISOString(), payload: { text: "hi" } }] } });
    assert.equal(batch.status, 503);
    // A non-device route stays blocked even for the read-exempt phone.
    assert.equal((await r2("/v1/commands", { token: a.deviceToken })).status, 503);
    // Read usage is tracked under its own key, and nothing was charged to the
    // upload-exemption key for this device. (The D1 handle must be re-fetched
    // after setOptions: the old one is poisoned by Miniflare.)
    const db2 = await mf2.getD1Database("DB");
    const keys = await db2.prepare("SELECT day, rows_read FROM d1_read_budget").all();
    const readKey = keys.results.find((r) => r.day.endsWith(`:exempt-read:${a.deviceId}`));
    assert.ok(readKey, "read usage should be tracked under the exempt-read key");
    assert.ok(readKey.rows_read > 0 && readKey.rows_read <= 10, "read usage should be within the cap");
    assert.equal(keys.results.filter((r) => r.day.endsWith(`:exempt:${a.deviceId}`)).length, 0);
  } finally { await mf2.dispose(); }
});

test("D1 read budget: dashboard-reads kill-switch blocks all dashboard reads, phones keep sending", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-blocked-reads-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const bindings = {
    ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
    ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "1",
  };
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings: {
      ...bindings,
      DASHBOARD_READS_BLOCKED: "1",
      D1_BUDGET_EXEMPT_DEVICES: "placeholder:10",
      D1_BUDGET_EXEMPT_READ_DEVICES: "placeholder:10",
    },
  });
  try {
    const db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const r2 = async (path, { method = "GET", token, body } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "blockedreads@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const pairOne = async (name) => {
      const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name } });
      const { deviceId, pairCode } = await json(created);
      const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: name, platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
      return { deviceId, deviceToken: (await json(paired)).deviceToken };
    };
    const a = await pairOne("Blocked-reads phone");
    // Point both exemptions at the real device id now that pairing is done.
    await mf2.setOptions({ script: readFileSync(out, "utf8"), modules: true, d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" }, bindings: { ...bindings, DASHBOARD_READS_BLOCKED: "1", D1_BUDGET_EXEMPT_DEVICES: `${a.deviceId}:10`, D1_BUDGET_EXEMPT_READ_DEVICES: `${a.deviceId}:10` } });
    const blocked = async (res) => {
      assert.equal(res.status, 503);
      assert.equal((await json(res)).error, "dashboard_reads_blocked");
    };
    // Every dashboard read is refused with the block error — even for the
    // read-exempt device, so the block wins over the read exemption.
    await blocked(await r2(`/v1/devices/${a.deviceId}/sync`, { token: accountToken }));
    await blocked(await r2(`/v1/devices/${a.deviceId}/events`, { token: accountToken }));
    await blocked(await r2(`/v1/devices/${a.deviceId}/watch-matches`, { token: accountToken }));
    await blocked(await r2(`/v1/devices/${a.deviceId}/watch-terms`, { token: accountToken }));
    await blocked(await r2(`/v1/devices/${a.deviceId}/geofences`, { token: accountToken }));
    await blocked(await r2(`/v1/devices/${a.deviceId}/media/some-id`, { token: accountToken }));
    await blocked(await r2("/v1/devices", { token: accountToken }));
    await blocked(await r2(`/v1/devices/${a.deviceId}`, { token: accountToken }));
    // The phone still uploads past the guard through its upload exemption.
    const batch = await r2("/v1/events/batch", { method: "POST", token: a.deviceToken, body: { events: [{ clientId: "blk1", kind: "message", capturedAt: new Date().toISOString(), payload: { text: "hi" } }] } });
    assert.equal(batch.status, 201);
    // The phone's own rules/commands GETs are refused by the guard, not the
    // block — proving the kill-switch never touches phone routes.
    const rules = await r2("/v1/rules", { token: a.deviceToken });
    assert.equal(rules.status, 503);
    assert.equal((await json(rules)).error, "d1_budget_reached");
    const commands = await r2("/v1/commands", { token: a.deviceToken });
    assert.equal(commands.status, 503);
    assert.equal((await json(commands)).error, "d1_budget_reached");
    // Health and the signed server list stay up.
    assert.equal((await r2("/health")).status, 200);
    assert.equal((await r2("/v1/server-list")).status, 200);
    // Flip the flag off: the read exemption works again, so the dashboard
    // read for the exempt device passes the guard once more.
    await mf2.setOptions({ script: readFileSync(out, "utf8"), modules: true, d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" }, bindings: { ...bindings, DASHBOARD_READS_BLOCKED: "0", D1_BUDGET_EXEMPT_DEVICES: `${a.deviceId}:10`, D1_BUDGET_EXEMPT_READ_DEVICES: `${a.deviceId}:10` } });
    assert.equal((await r2(`/v1/devices/${a.deviceId}/sync`, { token: accountToken })).status, 200);
  } finally { await mf2.dispose(); }
});

test("D1 traffic freeze: every guarded route is refused before touching D1", async () => {
  // Freeze for debugging (2026-12-10): when D1_TRAFFIC_BLOCKED is "1", no
  // upload, download, send or receive reaches D1. The freeze refuses
  // before any D1 touch (no budget load, no lazy migrations), so a frozen
  // request costs zero rows, and it wins over the device exemptions.
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-frozen-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const bindings = {
    ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
    ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "3500000",
  };
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings: {
      ...bindings,
      DASHBOARD_READS_BLOCKED: "0",
      D1_TRAFFIC_BLOCKED: "1",
      D1_BUDGET_EXEMPT_DEVICES: "placeholder:10",
      D1_BUDGET_EXEMPT_READ_DEVICES: "placeholder:10",
    },
  });
  try {
    const db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const r2 = async (path, { method = "GET", token, body } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    // Signup, device creation and pairing are not guarded routes, so setup
    // works even with the freeze on.
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "frozen@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name: "Frozen phone" } });
    const { deviceId, pairCode } = await json(created);
    const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: "Frozen phone", platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
    const deviceToken = (await json(paired)).deviceToken;
    // Point the upload exemption at the real device, so the freeze winning
    // over it is proven, not assumed.
    await mf2.setOptions({ script: readFileSync(out, "utf8"), modules: true, d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" }, bindings: { ...bindings, DASHBOARD_READS_BLOCKED: "0", D1_TRAFFIC_BLOCKED: "1", D1_BUDGET_EXEMPT_DEVICES: `${deviceId}:10`, D1_BUDGET_EXEMPT_READ_DEVICES: `${deviceId}:10` } });
    const frozen = async (res) => {
      assert.equal(res.status, 503);
      assert.equal((await json(res)).error, "d1_traffic_blocked");
    };
    // Uploads are refused, even for the upload-exempt device.
    await frozen(await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: { events: [{ clientId: "frz1", kind: "message", capturedAt: new Date().toISOString(), payload: { text: "hi" } }] } }));
    await frozen(await r2("/v1/events", { method: "POST", token: deviceToken, body: { clientId: "frz2", kind: "message", capturedAt: new Date().toISOString(), payload: { text: "hi" } } }));
    // Device reads and the phone's own commands/rules GETs are refused too.
    await frozen(await r2(`/v1/devices/${deviceId}/sync`, { token: accountToken }));
    await frozen(await r2(`/v1/devices/${deviceId}/events`, { token: accountToken }));
    await frozen(await r2("/v1/rules", { token: deviceToken }));
    await frozen(await r2("/v1/commands", { token: deviceToken }));
    // Remote config and OTA manifest routes are guarded the same way.
    await frozen(await r2("/v1/app-update?app=child", { token: deviceToken }));
    await frozen(await r2("/v1/app-update", { method: "PUT", token: accountToken, body: {} }));
    await frozen(await r2(`/v1/devices/${deviceId}/config`, { token: accountToken }));
    await frozen(await r2(`/v1/devices/${deviceId}/config`, { method: "PUT", token: accountToken, body: {} }));
    // Health and the signed server list stay up.
    assert.equal((await r2("/health")).status, 200);
    assert.equal((await r2("/v1/server-list")).status, 200);
    // Flip the flag off: the upload goes through again.
    await mf2.setOptions({ script: readFileSync(out, "utf8"), modules: true, d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" }, bindings: { ...bindings, DASHBOARD_READS_BLOCKED: "0", D1_TRAFFIC_BLOCKED: "0", D1_BUDGET_EXEMPT_DEVICES: `${deviceId}:10`, D1_BUDGET_EXEMPT_READ_DEVICES: `${deviceId}:10` } });
    const batch = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: { events: [{ clientId: "frz3", kind: "message", capturedAt: new Date().toISOString(), payload: { text: "hi" } }] } });
    assert.equal(batch.status, 201);
  } finally { await mf2.dispose(); }
});

test("D1 read budget: the merge lookup counts its real scanned rows, so the guard trips", async () => {
  // Regression test for 2026-12-09: the unknown-chat merge lookup used
  // .first(), which the guard counted as 1 row even when the lookup scanned
  // the device's whole table (index missing), so real usage hit 7.6M rows
  // while the guard never tripped. The lookup now uses .all(), so the guard
  // sees meta.rows_read and trips at the real cost.
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-budget-merge-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings: {
      ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
      ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
      MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "1000",
    },
  });
  try {
    const db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const r2 = async (path, { method = "GET", token, body } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "merge-budget@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name: "Merge phone" } });
    const { deviceId, pairCode } = await json(created);
    const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: "Merge phone", platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
    const deviceToken = (await json(paired)).deviceToken;
    // Seed 6000 rows for this device straight into the table (no worker
    // involvement, so no guard rows). Each carries a distinct content key,
    // so the titled message below matches none of them and the lookup scans
    // the whole device table — the Dec 9 shape.
    await db.prepare(
      "INSERT INTO events (id, device_id, kind, captured_at, received_at, payload, encrypted, client_id, source, dedup_key, content_key) " +
      "SELECT 'seed-' || n, ?, 'message', '2026-12-07T06:00:00.000Z', '2026-12-07T06:00:00.000Z', '{}', 0, 'seed-client-' || n, 'chat', NULL, 'seed-key-' || n " +
      "FROM (WITH RECURSIVE cnt(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM cnt WHERE n < 6000) SELECT n FROM cnt)",
    ).bind(deviceId).run();
    assert.equal((await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c, 6000);
    // Drop the content_key index the first request just created, to match
    // live D1 before the lazy migration. The worker's per-isolate cache
    // keeps it from being recreated mid-test.
    await db.exec("DROP INDEX IF EXISTS idx_events_content_key");
    // One titled message with no matching unknown row. It is accepted (the
    // guard is still under budget at the start of the request), and the
    // merge lookup scans the 6000 seeded rows.
    const titled = await r2("/v1/events", {
      method: "POST", token: deviceToken,
      body: { kind: "message", capturedAt: "2026-12-07T08:00:00.000Z",
        payload: { app: "com.whatsapp", text: "see you at six", conversation: "Ada", sender: "Ada", direction: "in", source: "chat", appTime: "3:02 PM" }, clientId: "g-1" },
    });
    assert.equal(titled.status, 201);
    assert.equal((await json(titled)).deduped, false);
    assert.equal((await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c, 6001);
    // The persisted guard counter must show the real scan, not 1 row.
    const today = new Date().toISOString().slice(0, 10);
    const counter = await db.prepare("SELECT rows_read FROM d1_read_budget WHERE day = ?").bind(today).first();
    assert.ok(counter, "guard counter should have been persisted");
    assert.ok(counter.rows_read >= 5000, `guard should have counted the merge scan (got ${counter.rows_read})`);
    // And the guard now trips: the next upload is refused with 503, so a
    // backlog burst can no longer burn past the budget unnoticed.
    const next = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: { events: [{ clientId: "g-2", kind: "message", capturedAt: "2026-12-07T08:01:00.000Z", payload: { text: "hi" } }] } });
    assert.equal(next.status, 503);
    assert.equal((await json(next)).error, "d1_budget_reached");
  } finally { await mf2.dispose(); }
});

test("D1 read budget: the dedup lookups count their real scanned rows, so the guard trips", async () => {
  // Regression test for 2026-12-10: the two dedup lookups in insertEvent
  // (client_id and dedup_key) and the media client_id lookup used .first(),
  // which the guard counted as 1 row even when a lookup scanned the
  // device's whole table (index missing), so real usage hit 12.9M rows
  // while the guard never tripped. The lookups now use .all(), so the guard
  // sees meta.rows_read and trips at the real cost.
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-budget-dedup-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings: {
      ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
      ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
      MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "1000",
    },
  });
  try {
    const db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const r2 = async (path, { method = "GET", token, body } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "dedup-budget@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name: "Dedup phone" } });
    const { deviceId, pairCode } = await json(created);
    const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: "Dedup phone", platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
    const deviceToken = (await json(paired)).deviceToken;
    // Seed 6000 rows for this device straight into the table (no worker
    // involvement, so no guard rows). Each carries a distinct client_id, so
    // a new client_id below matches none of them and the lookup scans the
    // whole device table — the Dec 10 shape.
    await db.prepare(
      "INSERT INTO events (id, device_id, kind, captured_at, received_at, payload, encrypted, client_id, source, dedup_key, content_key) " +
      "SELECT 'seed-' || n, ?, 'message', '2026-12-07T06:00:00.000Z', '2026-12-07T06:00:00.000Z', '{}', 0, 'seed-client-' || n, 'chat', NULL, NULL " +
      "FROM (WITH RECURSIVE cnt(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM cnt WHERE n < 6000) SELECT n FROM cnt)",
    ).bind(deviceId).run();
    assert.equal((await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c, 6000);
    // Drop the dedup indexes the first request just created, to match live
    // D1 before the lazy migration. The worker's per-isolate cache keeps
    // them from being recreated mid-test.
    await db.exec("DROP INDEX IF EXISTS idx_events_client");
    await db.exec("DROP INDEX IF EXISTS idx_events_dedup");
    // One new event whose client_id matches nothing. It is accepted (the
    // guard is still under budget at the start of the request), and the
    // client_id lookup scans the 6000 seeded rows.
    const first = await r2("/v1/events", {
      method: "POST", token: deviceToken,
      body: { kind: "message", capturedAt: "2026-12-07T08:00:00.000Z",
        payload: { text: "hello" }, clientId: "dup-1" },
    });
    assert.equal(first.status, 201);
    assert.equal((await json(first)).deduped, false);
    assert.equal((await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c, 6001);
    // The persisted guard counter must show the real scan, not 1 row.
    const today = new Date().toISOString().slice(0, 10);
    const counter = await db.prepare("SELECT rows_read FROM d1_read_budget WHERE day = ?").bind(today).first();
    assert.ok(counter, "guard counter should have been persisted");
    assert.ok(counter.rows_read >= 5000, `guard should have counted the dedup scan (got ${counter.rows_read})`);
    // And the guard now trips: the next upload is refused with 503, so a
    // backlog burst can no longer burn past the budget unnoticed.
    const next = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: { events: [{ clientId: "dup-2", kind: "message", capturedAt: "2026-12-07T08:01:00.000Z", payload: { text: "hi" } }] } });
    assert.equal(next.status, 503);
    assert.equal((await json(next)).error, "d1_budget_reached");
  } finally { await mf2.dispose(); }
});


test("D1 read budget: a persisted total from another isolate trips the guard even when this isolate's count is low", async () => {
  // Regression test for 2026-12-10: the guard only ever saw its own
  // isolate's count (loaded once at startup), so a total other isolates had
  // already persisted never tripped it — real usage hit 12.9M rows while the
  // guard never fired. Every guarded request now re-reads the one shared day
  // row before letting traffic through, and the shared total is authoritative.
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-budget-shared-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings: {
      ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
      ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
      MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "1000",
    },
  });
  try {
    const db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const r2 = async (path, { method = "GET", token, body } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "shared-budget@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name: "Shared phone" } });
    const { deviceId, pairCode } = await json(created);
    const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: "Shared phone", platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
    const deviceToken = (await json(paired)).deviceToken;
    // This isolate counted only a few dozen rows during setup. Pretend other
    // isolates already burned the whole budget and persisted it: write the
    // shared day row straight into D1, the way another isolate's
    // persistBudget would.
    const today = new Date().toISOString().slice(0, 10);
    await db.prepare("INSERT INTO d1_read_budget (day, rows_read) VALUES (?, ?)").bind(today, 1000).run();
    // The next guarded request must refuse, even though this isolate's own
    // count is far under the cap — the shared total is the authority.
    const batch = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: { events: [{ clientId: "s1", kind: "message", capturedAt: new Date().toISOString(), payload: { text: "hi" } }] } });
    assert.equal(batch.status, 503);
    assert.equal((await json(batch)).error, "d1_budget_reached");
    assert.equal((await r2(`/v1/devices/${deviceId}/sync`, { token: accountToken })).status, 503);
    // Health and the signed server list stay up.
    assert.equal((await r2("/health")).status, 200);
    assert.equal((await r2("/v1/server-list")).status, 200);
    // The shared counter was not clobbered downward by the stale isolate.
    const counter = await db.prepare("SELECT rows_read FROM d1_read_budget WHERE day = ?").bind(today).first();
    assert.ok(counter.rows_read >= 1000, `shared counter should stay at the cap (got ${counter.rows_read})`);
  } finally { await mf2.dispose(); }
});

test("D1 read budget: a batch that burns past the cap mid-batch stops early", async () => {
  // Regression test for 2026-12-10: the guard was checked once per request,
  // so a single batch could burn far past the cap before anything noticed.
  // The batch loop now re-checks after every event and stops with 503,
  // listing the events already accepted so the phone can keep the rest of
  // its queue without losing what got in.
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-budget-midbatch-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings: {
      ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
      ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
      MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "1000",
    },
  });
  try {
    const db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const r2 = async (path, { method = "GET", token, body } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "midbatch-budget@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name: "Mid-batch phone" } });
    const { deviceId, pairCode } = await json(created);
    const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: "Mid-batch phone", platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
    const deviceToken = (await json(paired)).deviceToken;
    // Seed 6000 rows for this device straight into the table (no worker
    // involvement, so no guard rows). Each carries a distinct client_id, so
    // a new client_id below matches none of them and the lookup scans the
    // whole device table — the Dec 10 shape.
    await db.prepare(
      "INSERT INTO events (id, device_id, kind, captured_at, received_at, payload, encrypted, client_id, source, dedup_key, content_key) " +
      "SELECT 'seed-' || n, ?, 'message', '2026-12-07T06:00:00.000Z', '2026-12-07T06:00:00.000Z', '{}', 0, 'seed-client-' || n, 'chat', NULL, NULL " +
      "FROM (WITH RECURSIVE cnt(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM cnt WHERE n < 6000) SELECT n FROM cnt)",
    ).bind(deviceId).run();
    assert.equal((await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c, 6000);
    // Drop the dedup indexes the first request just created, to match live
    // D1 before the lazy migration. The worker's per-isolate cache keeps
    // them from being recreated mid-test.
    await db.exec("DROP INDEX IF EXISTS idx_events_client");
    await db.exec("DROP INDEX IF EXISTS idx_events_dedup");
    // Ten new events in one batch. The guard is under budget when the batch
    // starts, but the first event's dedup lookups scan the 6000 seeded rows,
    // so the batch must stop after that one event — not process all ten.
    const events = Array.from({ length: 10 }, (_, i) => ({
      clientId: `mb-${i}`, kind: "message", capturedAt: new Date().toISOString(), payload: { text: "hi" },
    }));
    const batch = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: { events } });
    assert.equal(batch.status, 503);
    const bb = await json(batch);
    assert.equal(bb.error, "d1_budget_reached");
    assert.equal(bb.accepted, 1);
    assert.equal(bb.stored, 1);
    assert.equal(bb.ids.length, 1);
    assert.deepEqual(bb.acceptedClientIds, ["mb-0"]);
    // Only the first event got in; the other nine were never processed.
    assert.equal((await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c, 6001);
    // The persisted guard counter must show the real scan, not 1 row.
    const today = new Date().toISOString().slice(0, 10);
    const counter = await db.prepare("SELECT rows_read FROM d1_read_budget WHERE day = ?").bind(today).first();
    assert.ok(counter, "guard counter should have been persisted");
    assert.ok(counter.rows_read >= 5000, `guard should have counted the dedup scan (got ${counter.rows_read})`);
  } finally { await mf2.dispose(); }
});

test("batch dedup: duplicates inside one batch and across batches store once", async () => {
  // The batch endpoint pre-fetches every row the batch could collide with
  // in three IN queries, then works from those maps — so a re-send inside
  // the same batch, a re-send in a later batch, and a titled copy of an
  // unknown message sent in the same batch must all dedup exactly like
  // the old sequential per-event lookups did.
  const { accountToken, deviceId, deviceToken } = await setup();
  const at = new Date().toISOString();
  const chatA = { app: "com.whatsapp", text: "hello", conversation: "Ada", sender: "Ada", direction: "in", source: "chat", appTime: "3:02 PM" };
  const chatB = { ...chatA, text: "see you later" };
  const unknown = { app: "com.whatsapp", text: "see you at six", conversation: "Unknown chat · 7 Dec 03:02", sender: "Unknown chat · 7 Dec 03:02", direction: "in", source: "chat", appTime: "4:00 PM" };
  const titled = { ...unknown, conversation: "Ada", sender: "Ada" };
  const events = [
    { kind: "message", capturedAt: at, payload: chatA, clientId: "bd-a" },
    { kind: "message", capturedAt: at, payload: chatA, clientId: "bd-a" }, // same clientId again
    { kind: "message", capturedAt: at, payload: chatA, clientId: "bd-a2" }, // same content, new clientId
    { kind: "message", capturedAt: at, payload: chatB, clientId: "bd-b" },
    { kind: "location", capturedAt: at, payload: { lat: 6.5, lon: 3.3 }, clientId: "bd-loc" },
    { kind: "location", capturedAt: at, payload: { lat: 6.5, lon: 3.3 }, clientId: "bd-loc" }, // same clientId again
    { kind: "message", capturedAt: at, payload: unknown, clientId: "bd-u" },
    { kind: "message", capturedAt: at, payload: titled, clientId: "bd-t" }, // merges into the unknown row above
  ];
  const first = await req("/v1/events/batch", { method: "POST", token: deviceToken, body: { events } });
  assert.equal(first.status, 201);
  const f = await json(first);
  assert.equal(f.accepted, 8);
  assert.equal(f.stored, 4); // A, B, location, unknown (titled merges into it)
  assert.equal(f.ids[0], f.ids[1]);
  assert.equal(f.ids[0], f.ids[2]);
  assert.equal(f.ids[4], f.ids[5]);
  assert.equal(f.ids[6], f.ids[7]); // titled copy re-attributes the unknown row
  assert.deepEqual(f.acceptedClientIds, events.map((e) => e.clientId));
  const db = await mf.getD1Database("DB");
  assert.equal((await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c, 4);
  // Re-sending the whole batch stores nothing and returns the same ids.
  const second = await req("/v1/events/batch", { method: "POST", token: deviceToken, body: { events } });
  assert.equal(second.status, 201);
  const s = await json(second);
  assert.equal(s.accepted, 8);
  assert.equal(s.stored, 0);
  assert.deepEqual(s.ids, f.ids);
  assert.equal((await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c, 4);
  // The merged row carries the titled conversation.
  const list = await json(await req(`/v1/devices/${deviceId}/events?kind=message`, { token: accountToken }));
  assert.equal(list.events.length, 3);
  const merged = list.events.find((e) => e.payload.text === "see you at six");
  assert.equal(merged.payload.conversation, "Ada");
});

test("batch dedup: one batched lookup costs far fewer rows than per-event lookups", async () => {
  // Dec 10 shape, with the dedup indexes dropped: each per-event lookup
  // scans the device's whole table, so 200 single events cost ~200 x 2
  // scans while one 200-event batch costs 8 chunk scans (4 client_id +
  // 4 dedup_key). With the indexes present the same batch costs ~0 rows;
  // the dropped-index case is the one that has to stay bounded.
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-batch-dedup-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings: {
      ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
      ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
      MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "10000000",
    },
  });
  try {
    const db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const r2 = async (path, { method = "GET", token, body } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "batch-dedup@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name: "Batch phone" } });
    const { deviceId, pairCode } = await json(created);
    const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: "Batch phone", platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
    const deviceToken = (await json(paired)).deviceToken;
    // Warm-up so the lazy migrations run and the per-isolate caches are set.
    const warm = await r2("/v1/events", {
      method: "POST", token: deviceToken,
      body: { kind: "message", capturedAt: new Date().toISOString(), payload: { text: "warm" }, clientId: "warm-1" },
    });
    assert.equal(warm.status, 201);
    // Seed 6000 rows for this device straight into the table, then drop the
    // dedup indexes the warm-up created. The worker's per-isolate cache
    // keeps them from being recreated mid-test.
    await db.prepare(
      "INSERT INTO events (id, device_id, kind, captured_at, received_at, payload, encrypted, client_id, source, dedup_key, content_key) " +
      "SELECT 'seed-' || n, ?, 'message', '2026-12-07T06:00:00.000Z', '2026-12-07T06:00:00.000Z', '{}', 0, 'seed-client-' || n, 'chat', NULL, NULL " +
      "FROM (WITH RECURSIVE cnt(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM cnt WHERE n < 6000) SELECT n FROM cnt)",
    ).bind(deviceId).run();
    assert.equal((await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c, 6001);
    await db.exec("DROP INDEX IF EXISTS idx_events_client");
    await db.exec("DROP INDEX IF EXISTS idx_events_dedup");
    await db.exec("DROP INDEX IF EXISTS idx_events_content_key");
    const today = new Date().toISOString().slice(0, 10);
    const counter = async () =>
      (await db.prepare("SELECT rows_read FROM d1_read_budget WHERE day = ?").bind(today).first())?.rows_read ?? 0;
    // Path A: 200 fresh events, one per request (per-event lookups).
    const beforeA = await counter();
    for (let i = 0; i < 200; i++) {
      const r = await r2("/v1/events", {
        method: "POST", token: deviceToken,
        body: { kind: "message", capturedAt: new Date().toISOString(), payload: { text: `single ${i}` }, clientId: `s-${i}` },
      });
      assert.equal(r.status, 201);
    }
    const deltaA = (await counter()) - beforeA;
    assert.equal((await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c, 6201);
    // Path B: 200 fresh events in one batch (batched lookups).
    const batchEvents = Array.from({ length: 200 }, (_, i) => ({
      clientId: `b-${i}`, kind: "message", capturedAt: new Date().toISOString(), payload: { text: `batch ${i}` },
    }));
    const beforeB = await counter();
    const batch = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: { events: batchEvents } });
    assert.equal(batch.status, 201);
    assert.equal((await json(batch)).stored, 200);
    const deltaB = (await counter()) - beforeB;
    assert.equal((await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c, 6401);
    // Same 200 rows stored either way; the batch costs far fewer rows.
    assert.ok(deltaA > 1_000_000, `per-event path should scan millions of rows (got ${deltaA})`);
    assert.ok(deltaB < 100_000, `batched path should scan well under 100k rows (got ${deltaB})`);
    assert.ok(deltaB * 10 < deltaA, `batched path (${deltaB}) should cost under a tenth of per-event (${deltaA})`);
  } finally { await mf2.dispose(); }
});

test("R2 hold: batch is saved to R2 with no D1 write, import stores it once; read-stop refuses and queue is kept", async () => {
  // 2026-12-12: while D1 writes are exhausted, phone uploads are held as
  // files in R2 (no new APK — the phone sends exactly as before) and
  // imported into D1 after the reset. At 4,500,000 reads the hold stops
  // accepting, so the phone keeps its queue for tomorrow.
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-hold-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const bindings = {
    ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
    ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "3500000",
  };
  const holdOn = { ...bindings, D1_HOLD_TO_R2: "1", D1_HOLD_READ_STOP: "4500000" };
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings: holdOn,
  });
  const setOpts = (b) => mf2.setOptions({
    script: readFileSync(out, "utf8"), modules: true, d1Databases: ["DB"],
    r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" }, bindings: b,
  });
  try {
    let db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const bucket = await mf2.getR2Bucket("MEDIA");
    const r2 = async (path, { method = "GET", token, body } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "hold@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name: "Hold phone" } });
    const { deviceId, pairCode } = await json(created);
    const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: "Hold phone", platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
    const deviceToken = (await json(paired)).deviceToken;
    const countEvents = async () =>
      (await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c;

    // Hold on: a 3-event batch is accepted, saved to R2, and NOT in D1.
    const batchBody = { events: [
      { clientId: "h1", kind: "message", capturedAt: "2026-12-03T10:00:00.000Z", payload: { app: "WhatsApp", sender: "Sis", text: "held one", conversation: "Sis" } },
      { clientId: "h2", kind: "message", capturedAt: "2026-12-03T10:01:00.000Z", payload: { app: "WhatsApp", sender: "Sis", text: "held two", conversation: "Sis" } },
      { clientId: "h3", kind: "call", capturedAt: "2026-12-03T10:02:00.000Z", payload: { number: "123", direction: "in", durationSec: 5 } },
    ] };
    const held = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: batchBody });
    assert.equal(held.status, 201);
    const heldBody = await json(held);
    assert.equal(heldBody.held, true);
    assert.equal(heldBody.stored, 0);
    assert.equal(heldBody.accepted, 3);
    assert.deepEqual(heldBody.acceptedClientIds, ["h1", "h2", "h3"]);
    assert.ok(String(heldBody.holdKey).startsWith(`hold/${deviceId}/`));
    assert.equal(await countEvents(), 0);
    const storedFile = await bucket.get(heldBody.holdKey);
    assert.ok(storedFile, "hold file should exist in R2");
    const storedText = await storedFile.text();
    // The file must be byte-for-byte what the phone sent: that is what
    // the Worker verifies before answering 201, and what the phone relies
    // on when it deletes its copy.
    assert.equal(storedText, JSON.stringify(batchBody));
    const storedJson = JSON.parse(storedText);
    assert.equal(storedJson.events.length, 3);
    assert.deepEqual(storedJson.events.map((e) => e.clientId), ["h1", "h2", "h3"]);
    // A single live event is held the same way (the phone only checks 2xx).
    const single = await r2("/v1/events", { method: "POST", token: deviceToken, body: { kind: "status", capturedAt: new Date().toISOString(), payload: { appVersion: "0.8.0" } } });
    assert.equal(single.status, 201);
    assert.equal((await json(single)).held, true);
    // The list endpoint sees both files and the total event count.
    const list = await json(await r2(`/v1/devices/${deviceId}/hold`, { token: accountToken }));
    assert.equal(list.fileCount, 2);
    assert.equal(list.totalEvents, 4);

    // Import with hold off: everything lands in D1 once, re-import stores nothing twice.
    await setOpts({ ...bindings, D1_HOLD_TO_R2: "0", D1_HOLD_READ_STOP: "4500000" });
    db = await mf2.getD1Database("DB"); // setOptions poisons the old D1 stub; re-fetch it.
    const imp = await r2(`/v1/devices/${deviceId}/hold/import`, { method: "POST", token: accountToken });
    assert.equal(imp.status, 200);
    const impBody = await json(imp);
    assert.equal(impBody.files, 2);
    assert.equal(impBody.imported, 4);
    assert.equal(impBody.deduped, 0);
    assert.deepEqual(impBody.failed, []);
    assert.equal(await countEvents(), 4);
    const again = await json(await r2(`/v1/devices/${deviceId}/hold/import`, { method: "POST", token: accountToken }));
    // The 3 batched events dedup on clientId; the single status event has
    // no clientId and no content fingerprint, so it has no identity to
    // dedup against and is stored again. In production the phone's batched
    // events all carry clientIds, and each file is imported once.
    assert.equal(again.imported, 1);
    assert.equal(again.deduped, 3);
    assert.equal(await countEvents(), 5);

    // Read stop: with the shared counter already past 4.5M, a hold batch
    // is refused with 503 and no new file appears — the phone keeps its queue.
    const today = new Date().toISOString().slice(0, 10);
    await db.prepare("INSERT INTO d1_read_budget (day, rows_read) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET rows_read = excluded.rows_read")
      .bind(today, 4_600_000).run();
    await setOpts({ ...holdOn });
    db = await mf2.getD1Database("DB"); // setOptions poisons the old D1 stub; re-fetch it.
    const stopped = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: { events: [{ clientId: "h9", kind: "message", capturedAt: new Date().toISOString(), payload: { text: "too late" } }] } });
    assert.equal(stopped.status, 503);
    assert.equal((await json(stopped)).error, "hold_read_limit_reached");
    const listAfter = await json(await r2(`/v1/devices/${deviceId}/hold`, { token: accountToken }));
    assert.equal(listAfter.fileCount, 2);
    assert.equal(await countEvents(), 5);
    // Below the stop the same batch is held again.
    await db.prepare("INSERT INTO d1_read_budget (day, rows_read) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET rows_read = excluded.rows_read")
      .bind(today, 4_000_000).run();
    const resumed = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: { events: [{ clientId: "h9", kind: "message", capturedAt: new Date().toISOString(), payload: { text: "too late" } }] } });
    assert.equal(resumed.status, 201);
    assert.equal((await json(resumed)).held, true);
  } finally { await mf2.dispose(); }
});

test("R2 hold: empty batch rejected, 100-event batch held, duplicate batch dedups on import, no R2 binding refuses", async () => {
  // 2026-12-12: the phone deletes its outbox rows on a 2xx, so every
  // hold path must fail closed — an error, never a success, when the save
  // did not happen. Empty batches are rejected, a full 100-event batch is
  // held like any other, a re-sent batch becomes a second file but
  // imports once, and a Worker with no R2 binding refuses with 503.
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-hold2-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const bindings = {
    ANDSV_JWT_SECRET: "test-secret-for-worker-tests",
    ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "3500000",
    D1_HOLD_TO_R2: "1", D1_HOLD_READ_STOP: "4500000",
  };
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings,
  });
  try {
    let db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const r2 = async (path, { method = "GET", token, body } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "hold2@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name: "Hold2 phone" } });
    const { deviceId, pairCode } = await json(created);
    const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: "Hold2 phone", platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
    const deviceToken = (await json(paired)).deviceToken;
    const countEvents = async () =>
      (await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c;

    // Empty batch: rejected, nothing held.
    assert.equal((await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: { events: [] } })).status, 400);
    // Full 100-event batch: held, then the identical re-send is held as a second file.
    const big = { events: Array.from({ length: 100 }, (_, i) => ({
      clientId: `d${i}`, kind: "message", capturedAt: "2026-12-03T11:00:00.000Z",
      payload: { app: "WhatsApp", sender: "Sis", text: `big ${i}`, conversation: "Sis" },
    })) };
    const first = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: big });
    assert.equal(first.status, 201);
    const firstBody = await json(first);
    assert.equal(firstBody.held, true);
    const second = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: big });
    assert.equal(second.status, 201);
    const secondBody = await json(second);
    assert.equal(secondBody.held, true);
    assert.notEqual(secondBody.holdKey, firstBody.holdKey);
    const list = await json(await r2(`/v1/devices/${deviceId}/hold`, { token: accountToken }));
    assert.equal(list.fileCount, 2);
    assert.equal(list.totalEvents, 200);
    assert.equal(await countEvents(), 0);
    // Import: the duplicate stores nothing twice.
    await mf2.setOptions({
      script: readFileSync(out, "utf8"), modules: true, d1Databases: ["DB"],
      r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
      bindings: { ...bindings, D1_HOLD_TO_R2: "0" },
    });
    db = await mf2.getD1Database("DB"); // setOptions poisons the old D1 stub; re-fetch it.
    const imp = await json(await r2(`/v1/devices/${deviceId}/hold/import`, { method: "POST", token: accountToken }));
    assert.equal(imp.files, 2);
    assert.equal(imp.imported, 100);
    assert.equal(imp.deduped, 100);
    assert.deepEqual(imp.failed, []);
    assert.equal(await countEvents(), 100);
  } finally { await mf2.dispose(); }

  // No R2 binding at all: the hold path refuses with 503 and the phone keeps its queue.
  const mf3 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], durableObjects: { RELAY: "StreamRelay" },
    bindings,
  });
  try {
    const db3 = await mf3.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db3.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    const r3 = async (path, { method = "GET", token, body } = {}) => mf3.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r3("/v1/accounts", { method: "POST", body: { email: "hold3@example.com", password: "supersecret" } });
    assert.equal(signup.status, 201);
    const accountToken = (await json(signup)).token;
    const created = await r3("/v1/devices", { method: "POST", token: accountToken, body: { name: "Hold3 phone" } });
    const { deviceId, pairCode } = await json(created);
    const paired = await r3("/v1/pairing", { method: "POST", body: { pairCode, deviceName: "Hold3 phone", platform: "android", appVersion: "0.8.0", consentAcceptedAt: new Date().toISOString() } });
    const deviceToken = (await json(paired)).deviceToken;
    const refused = await r3("/v1/events/batch", { method: "POST", token: deviceToken, body: { events: [{ clientId: "x1", kind: "message", capturedAt: new Date().toISOString(), payload: { text: "hi" } }] } });
    assert.equal(refused.status, 503);
    assert.equal((await json(refused)).error, "media_unavailable");
    assert.equal((await db3.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c, 0);
  } finally { await mf3.dispose(); }
});

test("remote config: defaults, PUT merge/clamp/version, rules delivery, validation, auth", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const got = await req(`/v1/devices/${deviceId}/config`, { token: accountToken });
  assert.equal(got.status, 200);
  const cs0 = (await json(got)).captureSettings;
  assert.equal(cs0.version, 0);
  assert.deepEqual(cs0.notifications, {
    filteringEnabled: false, allApps: true, apps: [],
    captureSummaries: true, captureGeneric: true, dedupWindowMs: 2000,
  });
  assert.deepEqual(cs0.reader, { apps: [] });
  assert.equal(cs0.media.captureVideo, true);
  assert.equal(cs0.location.intervalSec, 60);
  assert.equal(cs0.upload.batchSize, 100);
  assert.equal(cs0.mediaWifiOnly, cs0.media.mediaWifiOnly); // legacy flat mirror
  assert.equal(cs0.maxMediaMb, cs0.media.maxMediaMb);

  const put = (body, token = accountToken) =>
    req(`/v1/devices/${deviceId}/config`, { method: "PUT", token, body });
  const first = await put({
    notifications: { filteringEnabled: true, apps: ["com.whatsapp", "com.whatsapp", " com.snapchat "], dedupWindowMs: 999999 },
    media: { captureVideo: false, maxMediaMb: 500 },
    upload: { batchSize: 9999 },
    location: { intervalSec: 1 },
  });
  assert.equal(first.status, 200);
  const cs = (await json(first)).captureSettings;
  assert.equal(cs.version, 1);
  assert.deepEqual(cs.notifications.apps, ["com.whatsapp", "com.snapchat"]);
  assert.equal(cs.notifications.dedupWindowMs, 60000); // clamped
  assert.equal(cs.media.captureVideo, false);
  assert.equal(cs.captureVideo, false); // flat mirror
  assert.equal(cs.media.maxMediaMb, 100); // hard cap
  assert.equal(cs.upload.batchSize, 200); // batch endpoint max
  assert.equal(cs.location.intervalSec, 10); // clamped up
  assert.equal(cs.media.capturePhotos, true); // untouched keeps value
  assert.equal(cs.watchdog.alertAfterMin, 30);

  // Lower/equal supplied version still auto-increments; higher is kept.
  const second = await put({ version: 1, features: { usage: false } });
  assert.equal((await json(second)).captureSettings.version, 2);
  const third = await put({ captureSettings: { version: 10, reader: { apps: ["com.whatsapp"] } } });
  const cs3 = (await json(third)).captureSettings;
  assert.equal(cs3.version, 10);
  assert.deepEqual(cs3.reader.apps, ["com.whatsapp"]);
  assert.equal(cs3.features.usage, false);

  // Device sees the same config in /v1/rules.
  const rules = await req("/v1/rules", { token: deviceToken });
  assert.equal(rules.status, 200);
  const rulesCs = (await json(rules)).captureSettings;
  assert.equal(rulesCs.version, 10);
  assert.equal(rulesCs.notifications.filteringEnabled, true);

  // Validation + auth.
  assert.equal((await put({ notifications: { filteringEnabled: "yes" } })).status, 400);
  assert.equal((await put({ notifications: { apps: [42] } })).status, 400);
  assert.equal((await put({ upload: { batchSize: "100" } })).status, 400);
  assert.equal((await put({ version: -1 })).status, 400);
  assert.equal((await put({}, deviceToken)).status, 401);
  assert.equal((await req(`/v1/devices/${deviceId}/config`)).status, 401);
  const other = await setup();
  assert.equal((await req(`/v1/devices/${deviceId}/config`, { token: other.accountToken })).status, 404);
});

test("commands capture_now/status_now/sync_now accepted and delivered; unknown rejected", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  for (const type of ["capture_now", "status_now", "sync_now", "lock"]) {
    const enq = await req(`/v1/devices/${deviceId}/commands`, { method: "POST", token: accountToken, body: { type } });
    assert.equal(enq.status, 201, type);
    assert.equal((await json(enq)).type, type);
  }
  const bad = await req(`/v1/devices/${deviceId}/commands`, { method: "POST", token: accountToken, body: { type: "wipe" } });
  assert.equal(bad.status, 400);
  const fetched = await req("/v1/commands", { token: deviceToken });
  assert.deepEqual(
    (await json(fetched)).commands.map((c) => c.type),
    ["capture_now", "status_now", "sync_now", "lock"],
  );
});

test("OTA manifest: 204 when none, parent PUT validates, device GET serves it", async () => {
  const { accountToken, deviceToken } = await setup();
  assert.equal((await req("/v1/app-update?app=child", { token: deviceToken })).status, 204);
  assert.equal((await req("/v1/app-update?app=child")).status, 401);
  assert.equal((await req("/v1/app-update?app=parent", { token: deviceToken })).status, 404);

  const manifest = {
    versionCode: 42,
    versionName: "0.9.1",
    url: "https://example.com/andsv-child-42.apk",
    sha256: "A".repeat(64),
    signature: "c2lnbmF0dXJlLXBsYWNlaG9sZGVyLWZvci10ZXN0cw==",
    notes: "Notification capture fix",
  };
  assert.equal((await req("/v1/app-update", { method: "PUT", token: deviceToken, body: manifest })).status, 401);
  const put = await req("/v1/app-update", { method: "PUT", token: accountToken, body: manifest });
  assert.equal(put.status, 200);
  const putBody = await json(put);
  assert.equal(putBody.app, "child");
  assert.equal(putBody.sha256, "a".repeat(64)); // normalized lowercase

  const got = await req("/v1/app-update?app=child", { token: deviceToken });
  assert.equal(got.status, 200);
  const gotBody = await json(got);
  assert.equal(gotBody.versionCode, 42);
  assert.equal(gotBody.url, manifest.url);
  assert.equal(gotBody.signature, manifest.signature);
  assert.ok(gotBody.updatedAt);

  for (const badBody of [
    { ...manifest, url: "http://example.com/x.apk" },
    { ...manifest, sha256: "xyz" },
    { ...manifest, versionCode: 0 },
    { ...manifest, versionCode: 1.5 },
    { ...manifest, signature: "" },
    { ...manifest, app: "parent" },
  ]) {
    const res = await req("/v1/app-update", { method: "PUT", token: accountToken, body: badBody });
    assert.equal(res.status, 400, JSON.stringify(badBody));
  }
  const still = await req("/v1/app-update?app=child", { token: deviceToken });
  assert.equal((await json(still)).versionCode, 42);
});

test("status payload passes through opaque: configVersion/appVersion/foreground kept", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const payload = {
    configVersion: 10, appVersion: "0.9.1", foregroundApp: "com.whatsapp",
    foregroundSince: "2026-12-27T10:00:00.000Z", battery: 0.8,
  };
  const posted = await req("/v1/events", {
    method: "POST", token: deviceToken,
    body: { kind: "status", capturedAt: new Date().toISOString(), payload },
  });
  assert.equal(posted.status, 201);
  const read = await req(`/v1/devices/${deviceId}/events?kind=status`, { token: accountToken });
  assert.deepEqual((await json(read)).events[0].payload, payload);
});

test("sms/contacts/calendar/apps config: defaults ON, toggle/clamp, partial merge, validation", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const got = await req(`/v1/devices/${deviceId}/config`, { token: accountToken });
  assert.equal(got.status, 200);
  const cs0 = (await json(got)).captureSettings;
  assert.deepEqual(cs0.sms, { captureSms: true, backfillLimit: 5000, reconcileIntervalMin: 60 });
  assert.deepEqual(cs0.contacts, { captureContacts: true, syncIntervalMin: 360 });
  assert.deepEqual(cs0.calendar, { captureCalendar: true, syncIntervalMin: 360, pastDays: 30, futureDays: 90 });
  assert.deepEqual(cs0.apps, { captureInstalledApps: true, syncIntervalMin: 1440 });

  const put = (body) => req(`/v1/devices/${deviceId}/config`, { method: "PUT", token: accountToken, body });
  const first = await put({
    sms: { captureSms: false, backfillLimit: 999999, reconcileIntervalMin: 1 },
    calendar: { pastDays: -5, futureDays: 9999, syncIntervalMin: 1 },
  });
  assert.equal(first.status, 200);
  const cs = (await json(first)).captureSettings;
  assert.deepEqual(cs.sms, { captureSms: false, backfillLimit: 50000, reconcileIntervalMin: 5 }); // clamped
  assert.deepEqual(cs.calendar, { captureCalendar: true, syncIntervalMin: 15, pastDays: 0, futureDays: 730 });
  // Untouched new sections and old sections keep their values.
  assert.deepEqual(cs.contacts, { captureContacts: true, syncIntervalMin: 360 });
  assert.deepEqual(cs.apps, { captureInstalledApps: true, syncIntervalMin: 1440 });
  assert.equal(cs.notifications.allApps, true);
  assert.equal(cs.media.capturePhotos, true);

  const second = await put({
    contacts: { captureContacts: false, syncIntervalMin: 999999 },
    apps: { captureInstalledApps: false, syncIntervalMin: 1 },
    sms: { backfillLimit: 0 },
  });
  const cs2 = (await json(second)).captureSettings;
  assert.deepEqual(cs2.contacts, { captureContacts: false, syncIntervalMin: 10080 }); // clamped
  assert.deepEqual(cs2.apps, { captureInstalledApps: false, syncIntervalMin: 60 }); // clamped up
  assert.equal(cs2.sms.backfillLimit, 0);
  assert.equal(cs2.sms.captureSms, false); // preserved from first PUT
  assert.equal(cs2.calendar.futureDays, 730); // preserved

  // Wrong types are rejected, like the existing sections.
  for (const bad of [
    { sms: { captureSms: "yes" } },
    { sms: { backfillLimit: "5000" } },
    { contacts: { syncIntervalMin: "360" } },
    { calendar: true },
    { calendar: { pastDays: "30" } },
    { apps: { captureInstalledApps: 1 } },
  ]) {
    assert.equal((await put(bad)).status, 400, JSON.stringify(bad));
  }

  // Delivered to the child via /v1/rules captureSettings.
  const rules = await req("/v1/rules", { token: deviceToken });
  const rulesCs = (await json(rules)).captureSettings;
  assert.deepEqual(rulesCs.sms, cs2.sms);
  assert.deepEqual(rulesCs.contacts, cs2.contacts);
  assert.deepEqual(rulesCs.calendar, cs2.calendar);
  assert.deepEqual(rulesCs.apps, cs2.apps);
});

test("ingest sms/contact/calendar/apps: stored, source-tagged, filtered, deduped", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const post = async (body) => {
    const res = await req("/v1/events", { method: "POST", token: deviceToken, body });
    assert.equal(res.status, 201);
    return json(res);
  };
  const now = new Date().toISOString();
  const smsPayload = { source: "sms", app: "SMS", conversation: "+234800", sender: "+234800", direction: "in", text: "hello sms", appTime: "2026-12-27T09:00:00.000Z" };
  const first = await post({ kind: "message", capturedAt: now, clientId: "sms-1", payload: smsPayload });
  assert.equal(first.deduped, false);
  // Reconcile repeat (no clientId) collapses on the content fingerprint.
  const repeat = await post({ kind: "message", capturedAt: now, payload: smsPayload });
  assert.equal(repeat.deduped, true);
  assert.equal(repeat.id, first.id);
  // Provider-shaped SMS (address/body/date/id) dedups the same way.
  const provider = { source: "sms", smsId: 42, address: "+234900", body: "provider shape", date: 1766826000000 };
  assert.equal((await post({ kind: "message", capturedAt: now, payload: provider })).deduped, false);
  assert.equal((await post({ kind: "message", capturedAt: now, payload: provider })).deduped, true);
  // A distinct SMS (same sender/text, later time) is kept.
  assert.equal(
    (await post({ kind: "message", capturedAt: now, payload: { ...smsPayload, appTime: "2026-12-27T10:00:00.000Z" } })).deduped,
    false,
  );

  const contact = { source: "contacts", contactId: "c1", name: "Ada", phones: ["+234801"] };
  assert.equal((await post({ kind: "contact", capturedAt: now, payload: contact })).deduped, false);
  // Unchanged re-sync (only the sync timestamp differs) collapses.
  assert.equal((await post({ kind: "contact", capturedAt: now, payload: { ...contact, syncedAt: now } })).deduped, true);
  // An edited contact stores as a new row.
  assert.equal((await post({ kind: "contact", capturedAt: now, payload: { ...contact, phones: ["+234802"] } })).deduped, false);
  // Top-level source tag is accepted too.
  assert.equal((await post({ kind: "contact", capturedAt: now, source: "contacts", payload: { contactId: "c2", name: "Bola" } })).deduped, false);

  const cal = { source: "calendar", eventId: "e1", title: "Dentist", start: "2026-12-28T09:00:00.000Z", end: "2026-12-28T10:00:00.000Z" };
  assert.equal((await post({ kind: "calendar", capturedAt: now, payload: cal })).deduped, false);
  assert.equal((await post({ kind: "calendar", capturedAt: now, payload: cal })).deduped, true);
  assert.equal((await post({ kind: "calendar", capturedAt: now, payload: { ...cal, title: "Dentist (moved)" } })).deduped, false);

  const snapshot = { source: "installed", apps: [{ package: "com.example.a", label: "A" }], hash: "h1" };
  assert.equal((await post({ kind: "apps", capturedAt: now, payload: snapshot })).deduped, false);
  assert.equal((await post({ kind: "apps", capturedAt: now, payload: snapshot })).deduped, true);
  // No source sent at all: canonical "installed" is stored anyway.
  assert.equal((await post({ kind: "apps", capturedAt: now, payload: { apps: [{ package: "com.example.b" }], hash: "h2" } })).deduped, false);

  // Batch ingest dedups the new kinds against stored rows too.
  const batch = await req("/v1/events/batch", {
    method: "POST", token: deviceToken,
    body: { events: [
      { kind: "message", capturedAt: now, payload: smsPayload },
      { kind: "contact", capturedAt: now, payload: contact },
      { kind: "apps", capturedAt: now, payload: snapshot },
      { kind: "calendar", capturedAt: now, payload: { ...cal, eventId: "e2", title: "Flight" } },
    ] },
  });
  assert.equal(batch.status, 201);
  const batchBody = await json(batch);
  assert.equal(batchBody.accepted, 4);
  assert.equal(batchBody.stored, 1); // only the new calendar event

  const read = async (qs) => {
    const res = await req(`/v1/devices/${deviceId}/events?${qs}`, { token: accountToken });
    assert.equal(res.status, 200, qs);
    return (await json(res)).events;
  };
  assert.equal((await read("kind=message&source=sms")).length, 3);
  assert.equal((await read("source=sms")).length, 3);
  assert.equal((await read("kind=message&source=sms&app=SMS")).length, 2);
  assert.equal((await read("kind=contact")).length, 3);
  assert.equal((await read("kind=contact&source=contacts")).length, 3);
  assert.equal((await read("kind=calendar&source=calendar")).length, 3);
  const appEvents = await read("kind=apps&source=installed");
  assert.equal(appEvents.length, 2);
  assert.deepEqual(appEvents.map((e) => e.payload.hash).sort(), ["h1", "h2"]);

  // Sync endpoint filters the same way and exposes the source tag.
  const sync = await req(`/v1/devices/${deviceId}/sync?kind=contact&limit=100`, { token: accountToken });
  assert.equal(sync.status, 200);
  const syncEvents = (await json(sync)).events;
  assert.equal(syncEvents.length, 3);
  assert.ok(syncEvents.every((e) => e.source === "contacts"));
  const syncSms = await req(`/v1/devices/${deviceId}/sync?source=sms&limit=100`, { token: accountToken });
  assert.equal((await json(syncSms)).events.length, 3);
});

test("flat media fields win over stale nested media in an update (capture panel save)", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const put = await req(`/v1/devices/${deviceId}/rules`, {
    method: "PUT", token: accountToken,
    body: {
      captureSettings: {
        version: 0,
        mediaWifiOnly: false, capturePhotos: true, captureVideo: true, captureVoice: true,
        captureCalls: true, captureDocuments: true, limitMediaSize: true, maxMediaMb: 100,
        media: {
          mediaWifiOnly: true, capturePhotos: true, captureVideo: true, captureVoice: true,
          captureCalls: true, captureDocuments: true, limitMediaSize: true, maxMediaMb: 20,
        },
      },
    },
  });
  assert.equal(put.status, 200);
  const cs = (await json(put)).captureSettings;
  assert.equal(cs.mediaWifiOnly, false);
  assert.equal(cs.media.mediaWifiOnly, false);
  assert.equal(cs.maxMediaMb, 100);
  assert.equal(cs.media.maxMediaMb, 100);
  const got = await req(`/v1/devices/${deviceId}/config`, { token: accountToken });
  assert.equal((await json(got)).captureSettings.mediaWifiOnly, false); // persists after re-read
  const rules = await req("/v1/rules", { token: deviceToken });
  assert.equal((await json(rules)).captureSettings.media.maxMediaMb, 100);
});

test("batch: long hash clientIds accepted; one invalid event does not poison the batch", async () => {
  const { deviceToken } = await setup();
  const hash = "a".repeat(64);
  const res = await req("/v1/events/batch", {
    method: "POST", token: deviceToken,
    body: { events: [
      { kind: "calendar", source: "calendar", capturedAt: new Date().toISOString(),
        clientId: `calendar-12345-1767000000000-${hash}`, payload: { title: "x" } },
      { kind: "message", source: "sms", capturedAt: new Date().toISOString(),
        clientId: "sms-1-1767000000000", payload: { body: "hi" } },
      { kind: "message", capturedAt: new Date().toISOString(),
        clientId: "x".repeat(201), payload: { body: "too long id" } },
    ] },
  });
  assert.equal(res.status, 201);
  const body = await json(res);
  assert.equal(body.accepted, 2);
  assert.equal(body.rejected.length, 1);
});

test("hidden notification rules: CRUD via config, survive other config saves", async () => {
  const { accountToken, deviceId } = await setup();
  const put = (body) => req(`/v1/devices/${deviceId}/config`, { method: "PUT", token: accountToken, body });
  const rule = { id: "hide-1", app: "com.android.systemui", pattern: "Network speed * down, * up" };
  const created = await put({ hiddenNotifications: [rule] });
  assert.equal(created.status, 200);
  assert.deepEqual((await json(created)).captureSettings.hiddenNotifications, [rule]);
  const other = await put({ media: { captureVideo: false } });
  assert.deepEqual((await json(other)).captureSettings.hiddenNotifications, [rule]);
  const removed = await put({ hiddenNotifications: [] });
  assert.deepEqual((await json(removed)).captureSettings.hiddenNotifications, []);
  assert.equal((await put({ hiddenNotifications: [{ id: "", app: "x", pattern: "y" }] })).status, 400);
});

test("R2 hold while D1 frozen: batch and media drain to R2, other D1 routes still 503, auth required", async () => {
  // 2026-12-29: drain the phone's Cloudflare queue into R2 hold while
  // the D1 freeze stays on. Hold uploads are the only exception; every
  // other guarded route still refuses before touching D1.
  const out = join(mkdtempSync(join(tmpdir(), "andsv-worker-frozen-hold-")), "worker.mjs");
  await build({
    entryPoints: [join(here, "../src/index.ts")], bundle: true, format: "esm",
    platform: "neutral", conditions: ["worker", "browser"], external: ["node:*"],
    outfile: out, logLevel: "silent",
  });
  const bindings = {
    ANDSV_JWT_SECRET: "test-secret",
    ANDSV_ENCRYPTION_KEY: "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
    MESSAGES_PLAINTEXT: "0", D1_DAILY_READ_BUDGET: "3500000",
  };
  const mf2 = new Miniflare({
    script: readFileSync(out, "utf8"), modules: true, compatibilityDate: "2024-11-01",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" },
    bindings,
  });
  const setOpts = (b) => mf2.setOptions({
    script: readFileSync(out, "utf8"), modules: true, d1Databases: ["DB"],
    r2Buckets: ["MEDIA"], durableObjects: { RELAY: "StreamRelay" }, bindings: b,
  });
  try {
    let db = await mf2.getD1Database("DB");
    const schema = readFileSync(join(here, "../schema.sql"), "utf8");
    await db.exec(schema.replace(/--.*$/gm, "").replace(/\s+/g, " "));
    let bucket = await mf2.getR2Bucket("MEDIA");
    const r2 = async (path, { method = "GET", token, body, headers = {}, raw } = {}) => mf2.dispatchFetch(`http://localhost${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
    });
    const signup = await r2("/v1/accounts", { method: "POST", body: { email: "frozenhold@example.com", password: "supersecret" } });
    const accountToken = (await json(signup)).token;
    const created = await r2("/v1/devices", { method: "POST", token: accountToken, body: { name: "Frozen hold phone" } });
    const { deviceId, pairCode } = await json(created);
    const paired = await r2("/v1/pairing", { method: "POST", body: { pairCode, deviceName: "Frozen hold phone", platform: "android", appVersion: "0.9.1", consentAcceptedAt: new Date().toISOString() } });
    const deviceToken = (await json(paired)).deviceToken;
    const countEvents = async () =>
      (await db.prepare("SELECT COUNT(*) c FROM events WHERE device_id = ?").bind(deviceId).first()).c;

    // Freeze + hold + drain PAUSED (2026-12-29): uploads refused with
    // the freeze 503, phone keeps its queue, nothing drains.
    await setOpts({ ...bindings, D1_TRAFFIC_BLOCKED: "1", D1_HOLD_TO_R2: "1", D1_HOLD_DRAIN_PAUSED: "1", D1_HOLD_READ_STOP: "4500000" });
    db = await mf2.getD1Database("DB");
    bucket = await mf2.getR2Bucket("MEDIA");
    const pausedBatch = { events: [{ clientId: "paused1", kind: "message", capturedAt: "2026-12-28T09:00:00.000Z", payload: { text: "not yet" } }] };
    const paused = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: pausedBatch });
    assert.equal(paused.status, 503);
    assert.equal((await json(paused)).error, "d1_traffic_blocked");
    const pausedMedia = await r2("/v1/media", { method: "POST", token: deviceToken, headers: { "content-type": "video/mp4", "content-length": "5", "x-client-id": "paused-media" }, raw: new Uint8Array([1, 2, 3, 4, 5]) });
    assert.equal(pausedMedia.status, 503);
    assert.equal(await countEvents(), 0);
    assert.equal((await bucket.list({ prefix: `hold/${deviceId}/` })).objects.length, 0);
    // Freeze + hold, drain resumed: batch accepted into R2, no D1 write.
    await setOpts({ ...bindings, D1_TRAFFIC_BLOCKED: "1", D1_HOLD_TO_R2: "1", D1_HOLD_DRAIN_PAUSED: "0", D1_HOLD_READ_STOP: "4500000" });
    db = await mf2.getD1Database("DB");
    bucket = await mf2.getR2Bucket("MEDIA");
    const batchBody = { events: [
      { clientId: "fh1", kind: "message", capturedAt: "2026-12-28T10:00:00.000Z", payload: { app: "WhatsApp", sender: "Sis", text: "drain me", conversation: "Sis" } },
      { clientId: "fh2", kind: "location", capturedAt: "2026-12-28T10:01:00.000Z", payload: { lat: 7.1, lon: 5.1 } },
    ] };
    const held = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: batchBody });
    assert.equal(held.status, 201);
    const heldBody = await json(held);
    assert.equal(heldBody.held, true);
    assert.equal(heldBody.stored, 0);
    assert.deepEqual(heldBody.acceptedClientIds, ["fh1", "fh2"]);
    assert.equal(await countEvents(), 0);
    const storedFile = await bucket.get(heldBody.holdKey);
    assert.equal(await storedFile.text(), JSON.stringify(batchBody));
    // Retry of the same batch: second hold file, still no D1 write
    // (import dedups on clientId later).
    const retry = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: batchBody });
    assert.equal(retry.status, 201);
    assert.notEqual((await json(retry)).holdKey, heldBody.holdKey);
    assert.equal(await countEvents(), 0);
    // Auth still required on the hold path.
    const unauth = await r2("/v1/events/batch", { method: "POST", body: batchBody });
    assert.equal(unauth.status, 401);
    const badToken = await r2("/v1/events/batch", { method: "POST", token: "nope", body: batchBody });
    assert.equal(badToken.status, 401);
    // Media drains to R2 with a hold event, no D1 row; retry reuses the
    // same object key.
    const mediaHeaders = { "content-type": "video/mp4", "x-client-id": "media-fh1", "x-media-type": "video", "x-app": "com.whatsapp", "x-captured-at": "2026-12-28T10:02:00.000Z", "content-length": "5" };
    const media = await r2("/v1/media", { method: "POST", token: deviceToken, headers: mediaHeaders, raw: new Uint8Array([1, 2, 3, 4, 5]) });
    assert.equal(media.status, 201);
    const mediaBody = await json(media);
    assert.equal(mediaBody.held, true);
    assert.equal(await countEvents(), 0);
    const mediaHold = JSON.parse(await (await bucket.get(mediaBody.holdKey)).text());
    assert.equal(mediaHold.events[0].kind, "media");
    assert.equal(mediaHold.events[0].clientId, "media-fh1");
    const mediaKey = mediaHold.events[0].payload.key;
    assert.ok(mediaKey.startsWith(`media/${deviceId}/hold-`));
    assert.equal((await bucket.head(mediaKey)).size, 5);
    const mediaRetry = await r2("/v1/media", { method: "POST", token: deviceToken, headers: mediaHeaders, raw: new Uint8Array([1, 2, 3, 4, 5]) });
    assert.equal(mediaRetry.status, 201);
    const mediaRetryHold = JSON.parse(await (await bucket.get((await json(mediaRetry)).holdKey)).text());
    assert.equal(mediaRetryHold.events[0].payload.key, mediaKey);
    // Other guarded D1 routes still frozen.
    const read = await r2(`/v1/devices/${deviceId}/events`, { token: accountToken });
    assert.equal(read.status, 503);
    assert.equal((await json(read)).error, "d1_traffic_blocked");
    const rules = await r2("/v1/rules", { token: deviceToken });
    assert.equal(rules.status, 503);
    // Frozen without hold: uploads refused again.
    await setOpts({ ...bindings, D1_TRAFFIC_BLOCKED: "1", D1_HOLD_TO_R2: "0" });
    db = await mf2.getD1Database("DB");
    const refused = await r2("/v1/events/batch", { method: "POST", token: deviceToken, body: batchBody });
    assert.equal(refused.status, 503);
    assert.equal((await json(refused)).error, "d1_traffic_blocked");
    assert.equal(await countEvents(), 0);
  } finally { await mf2.dispose(); }
});
