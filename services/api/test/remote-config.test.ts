import { test } from "node:test";
import assert from "node:assert/strict";

// Fixed secrets + in-memory DB, set before importing anything that reads config.
process.env.ANDSV_DB = ":memory:";
process.env.ANDSV_JWT_SECRET = "test-secret-test-secret-test-secret";
process.env.ANDSV_ENCRYPTION_KEY =
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

const { buildServer } = await import("../src/server.ts");
const app = await buildServer();

async function setup() {
  const email = `rc${Math.random().toString(36).slice(2)}@example.com`;
  const signup = await app.inject({ method: "POST", url: "/v1/accounts", payload: { email, password: "supersecret" } });
  const accountToken = signup.json().token as string;
  const created = await app.inject({
    method: "POST", url: "/v1/devices",
    headers: { authorization: `Bearer ${accountToken}` }, payload: { name: "Kid phone" },
  });
  const { deviceId, pairCode } = created.json() as { deviceId: string; pairCode: string };
  const paired = await app.inject({
    method: "POST", url: "/v1/pairing",
    payload: { pairCode, deviceName: "Kid phone", platform: "android", appVersion: "0.9.0", consentAcceptedAt: new Date().toISOString() },
  });
  return { accountToken, deviceId, deviceToken: paired.json().deviceToken as string };
}

const parent = (token: string) => ({ authorization: `Bearer ${token}` });

test("config defaults via parent GET and device rules; legacy flat media mirrored", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const got = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}/config`, headers: parent(accountToken) });
  assert.equal(got.statusCode, 200);
  const cs = got.json().captureSettings;
  assert.equal(cs.version, 0);
  assert.deepEqual(cs.notifications, {
    filteringEnabled: false, allApps: true, apps: [],
    captureSummaries: true, captureGeneric: true, dedupWindowMs: 2000,
  });
  assert.deepEqual(cs.reader, { apps: [] });
  assert.equal(cs.media.captureVideo, true);
  assert.equal(cs.location.intervalSec, 60);
  assert.equal(cs.upload.batchSize, 100);
  assert.deepEqual(cs.features, {
    notifications: true, chatReader: true, media: true, location: true, usage: true, calls: true,
  });
  // Legacy flat fields for old child versions.
  assert.equal(cs.mediaWifiOnly, cs.media.mediaWifiOnly);
  assert.equal(cs.maxMediaMb, cs.media.maxMediaMb);

  const rules = await app.inject({ method: "GET", url: "/v1/rules", headers: parent(deviceToken) });
  assert.equal(rules.statusCode, 200);
  assert.deepEqual(rules.json().captureSettings, cs);
});

test("config PUT merges partial, clamps, bumps version; supplied higher version kept", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const put = (payload: object) =>
    app.inject({ method: "PUT", url: `/v1/devices/${deviceId}/config`, headers: parent(accountToken), payload });

  const first = await put({
    notifications: { filteringEnabled: true, apps: ["com.whatsapp", "com.whatsapp", " com.snapchat "], dedupWindowMs: 999_999 },
    media: { captureVideo: false, maxMediaMb: 500 },
    upload: { batchSize: 9999 },
    location: { intervalSec: 1 },
  });
  assert.equal(first.statusCode, 200);
  const cs = first.json().captureSettings;
  assert.equal(cs.version, 1);
  assert.equal(cs.notifications.filteringEnabled, true);
  assert.deepEqual(cs.notifications.apps, ["com.whatsapp", "com.snapchat"]);
  assert.equal(cs.notifications.dedupWindowMs, 60_000); // clamped
  assert.equal(cs.media.captureVideo, false);
  assert.equal(cs.captureVideo, false); // flat mirror
  assert.equal(cs.media.maxMediaMb, 100); // hard cap
  assert.equal(cs.upload.batchSize, 200); // batch endpoint max
  assert.equal(cs.location.intervalSec, 10); // clamped up
  // Untouched sections keep defaults / prior values.
  assert.equal(cs.media.capturePhotos, true);
  assert.equal(cs.watchdog.alertAfterMin, 30);

  // Lower/equal supplied version still auto-increments.
  const second = await put({ version: 1, features: { usage: false } });
  assert.equal(second.json().captureSettings.version, 2);
  assert.equal(second.json().captureSettings.features.usage, false);
  assert.equal(second.json().captureSettings.notifications.filteringEnabled, true);

  // Higher supplied version is kept; wrapped body form works.
  const third = await put({ captureSettings: { version: 10, reader: { apps: ["com.whatsapp"] } } });
  assert.equal(third.json().captureSettings.version, 10);
  assert.deepEqual(third.json().captureSettings.reader.apps, ["com.whatsapp"]);

  // Device sees the same config in /v1/rules.
  const rules = await app.inject({ method: "GET", url: "/v1/rules", headers: parent(deviceToken) });
  assert.equal(rules.json().captureSettings.version, 10);
  assert.equal(rules.json().captureSettings.features.usage, false);
});

test("config PUT rejects bad types and other accounts; GET requires parent auth", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const put = (payload: object, token = accountToken) =>
    app.inject({ method: "PUT", url: `/v1/devices/${deviceId}/config`, headers: parent(token), payload });
  assert.equal((await put({ notifications: { filteringEnabled: "yes" } })).statusCode, 400);
  assert.equal((await put({ notifications: { apps: [42] } })).statusCode, 400);
  assert.equal((await put({ upload: { batchSize: "100" } })).statusCode, 400);
  assert.equal((await put({ version: -1 })).statusCode, 400);
  assert.equal((await put({ media: true })).statusCode, 400);
  // Device token is not a parent token; no token at all is denied too.
  assert.equal((await put({}, deviceToken)).statusCode, 401);
  const noAuth = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}/config` });
  assert.equal(noAuth.statusCode, 401);
  const other = await setup();
  const foreign = await app.inject({
    method: "GET", url: `/v1/devices/${deviceId}/config`, headers: parent(other.accountToken),
  });
  assert.equal(foreign.statusCode, 404);
});

test("legacy flat settings stored by an old server parse with values preserved", async () => {
  const { accountToken, deviceId } = await setup();
  // Simulate a pre-existing row: only flat fields, as an old server wrote it.
  const { db } = await import("../src/db.ts");
  db.prepare("UPDATE devices SET capture_settings = ? WHERE id = ?").run(
    JSON.stringify({ mediaWifiOnly: false, capturePhotos: true, captureVoice: true, captureCalls: true, captureDocuments: true, limitMediaSize: false, maxMediaMb: 100 }),
    deviceId,
  );
  const got = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}/config`, headers: parent(accountToken) });
  const cs = got.json().captureSettings;
  assert.equal(cs.version, 0);
  assert.equal(cs.media.mediaWifiOnly, false);
  assert.equal(cs.media.limitMediaSize, false);
  assert.equal(cs.media.maxMediaMb, 100);
  assert.equal(cs.notifications.allApps, true);
});

test("commands capture_now/status_now/sync_now accepted and delivered; unknown rejected", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  for (const type of ["capture_now", "status_now", "sync_now", "lock"]) {
    const enq = await app.inject({
      method: "POST", url: `/v1/devices/${deviceId}/commands`,
      headers: parent(accountToken), payload: { type },
    });
    assert.equal(enq.statusCode, 201, type);
    assert.equal(enq.json().type, type);
  }
  const bad = await app.inject({
    method: "POST", url: `/v1/devices/${deviceId}/commands`,
    headers: parent(accountToken), payload: { type: "wipe" },
  });
  assert.equal(bad.statusCode, 400);
  const fetched = await app.inject({ method: "GET", url: "/v1/commands", headers: parent(deviceToken) });
  assert.deepEqual(
    fetched.json().commands.map((c: { type: string }) => c.type),
    ["capture_now", "status_now", "sync_now", "lock"],
  );
});

test("OTA manifest: 204 when none, parent PUT validates, device GET serves it", async () => {
  const { accountToken, deviceToken } = await setup();
  const none = await app.inject({ method: "GET", url: "/v1/app-update?app=child", headers: parent(deviceToken) });
  assert.equal(none.statusCode, 204);
  const noAuth = await app.inject({ method: "GET", url: "/v1/app-update?app=child" });
  assert.equal(noAuth.statusCode, 401);
  const unknownApp = await app.inject({ method: "GET", url: "/v1/app-update?app=parent", headers: parent(deviceToken) });
  assert.equal(unknownApp.statusCode, 404);

  const manifest = {
    versionCode: 42,
    versionName: "0.9.1",
    url: "https://example.com/andsv-child-42.apk",
    sha256: "A".repeat(64),
    signature: "c2lnbmF0dXJlLXBsYWNlaG9sZGVyLWZvci10ZXN0cw==",
    notes: "Notification capture fix",
  };
  // Device token cannot set the manifest; parent token can.
  const byDevice = await app.inject({ method: "PUT", url: "/v1/app-update", headers: parent(deviceToken), payload: manifest });
  assert.equal(byDevice.statusCode, 401);
  const put = await app.inject({ method: "PUT", url: "/v1/app-update", headers: parent(accountToken), payload: manifest });
  assert.equal(put.statusCode, 200);
  assert.equal(put.json().app, "child");
  assert.equal(put.json().sha256, "a".repeat(64)); // normalized lowercase

  const got = await app.inject({ method: "GET", url: "/v1/app-update?app=child", headers: parent(deviceToken) });
  assert.equal(got.statusCode, 200);
  assert.equal(got.json().versionCode, 42);
  assert.equal(got.json().url, manifest.url);
  assert.equal(got.json().signature, manifest.signature);
  assert.ok(got.json().updatedAt);

  // Invalid manifests are rejected and do not replace the stored one.
  for (const badBody of [
    { ...manifest, url: "http://example.com/x.apk" },
    { ...manifest, sha256: "xyz" },
    { ...manifest, versionCode: 0 },
    { ...manifest, versionCode: 1.5 },
    { ...manifest, signature: "" },
    { ...manifest, app: "parent" },
  ]) {
    const res = await app.inject({ method: "PUT", url: "/v1/app-update", headers: parent(accountToken), payload: badBody });
    assert.equal(res.statusCode, 400, JSON.stringify(badBody));
  }
  const still = await app.inject({ method: "GET", url: "/v1/app-update?app=child", headers: parent(deviceToken) });
  assert.equal(still.json().versionCode, 42);
});

test("status payload passes through opaque: configVersion/appVersion/foreground kept", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const payload = {
    configVersion: 10, appVersion: "0.9.1", foregroundApp: "com.whatsapp",
    foregroundSince: "2026-12-27T10:00:00.000Z", battery: 0.8,
  };
  const posted = await app.inject({
    method: "POST", url: "/v1/events", headers: parent(deviceToken),
    payload: { kind: "status", capturedAt: new Date().toISOString(), payload },
  });
  assert.equal(posted.statusCode, 201);
  const read = await app.inject({
    method: "GET", url: `/v1/devices/${deviceId}/events?kind=status`, headers: parent(accountToken),
  });
  assert.deepEqual(read.json().events[0].payload, payload);
});

test("sms/contacts/calendar/apps config: defaults ON, toggle/clamp, partial merge, validation", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const got = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}/config`, headers: parent(accountToken) });
  const cs0 = got.json().captureSettings;
  assert.deepEqual(cs0.sms, { captureSms: true, backfillLimit: 5000, reconcileIntervalMin: 60 });
  assert.deepEqual(cs0.contacts, { captureContacts: true, syncIntervalMin: 360 });
  assert.deepEqual(cs0.calendar, { captureCalendar: true, syncIntervalMin: 360, pastDays: 30, futureDays: 90 });
  assert.deepEqual(cs0.apps, { captureInstalledApps: true, syncIntervalMin: 1440 });

  const put = (payload: object) =>
    app.inject({ method: "PUT", url: `/v1/devices/${deviceId}/config`, headers: parent(accountToken), payload });
  const first = await put({
    sms: { captureSms: false, backfillLimit: 999_999, reconcileIntervalMin: 1 },
    calendar: { pastDays: -5, futureDays: 9999, syncIntervalMin: 1 },
  });
  assert.equal(first.statusCode, 200);
  const cs = first.json().captureSettings;
  assert.deepEqual(cs.sms, { captureSms: false, backfillLimit: 50_000, reconcileIntervalMin: 5 }); // clamped
  assert.deepEqual(cs.calendar, { captureCalendar: true, syncIntervalMin: 15, pastDays: 0, futureDays: 730 });
  // Untouched new sections and old sections keep their values.
  assert.deepEqual(cs.contacts, { captureContacts: true, syncIntervalMin: 360 });
  assert.deepEqual(cs.apps, { captureInstalledApps: true, syncIntervalMin: 1440 });
  assert.equal(cs.notifications.allApps, true);
  assert.equal(cs.media.capturePhotos, true);

  const second = await put({
    contacts: { captureContacts: false, syncIntervalMin: 999_999 },
    apps: { captureInstalledApps: false, syncIntervalMin: 1 },
    sms: { backfillLimit: 0 },
  });
  const cs2 = second.json().captureSettings;
  assert.deepEqual(cs2.contacts, { captureContacts: false, syncIntervalMin: 10_080 }); // clamped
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
    assert.equal((await put(bad)).statusCode, 400, JSON.stringify(bad));
  }

  // Delivered to the child via /v1/rules captureSettings.
  const rules = await app.inject({ method: "GET", url: "/v1/rules", headers: parent(deviceToken) });
  assert.deepEqual(rules.json().captureSettings.sms, cs2.sms);
  assert.deepEqual(rules.json().captureSettings.contacts, cs2.contacts);
  assert.deepEqual(rules.json().captureSettings.calendar, cs2.calendar);
  assert.deepEqual(rules.json().captureSettings.apps, cs2.apps);
});

test("ingest sms/contact/calendar/apps: stored, source-tagged, filtered, deduped", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const post = (payload: object) =>
    app.inject({ method: "POST", url: "/v1/events", headers: parent(deviceToken), payload });
  const now = new Date().toISOString();
  const sms = {
    kind: "message", capturedAt: now, clientId: "sms-1",
    payload: { source: "sms", app: "SMS", conversation: "+234800", sender: "+234800", direction: "in", text: "hello sms", appTime: "2026-12-27T09:00:00.000Z" },
  };
  const first = await post(sms);
  assert.equal(first.statusCode, 201);
  assert.equal(first.json().deduped, false);
  // Reconcile repeat (no clientId) collapses on the content fingerprint.
  const repeat = await post({ kind: sms.kind, capturedAt: now, payload: sms.payload });
  assert.equal(repeat.json().deduped, true);
  assert.equal(repeat.json().id, first.json().id);
  // Provider-shaped SMS (address/body/date/id) dedups the same way.
  const provider = { source: "sms", smsId: 42, address: "+234900", body: "provider shape", date: 1766826000000 };
  assert.equal((await post({ kind: "message", capturedAt: now, payload: provider })).json().deduped, false);
  assert.equal((await post({ kind: "message", capturedAt: now, payload: provider })).json().deduped, true);
  // A distinct SMS (same sender/text, later time) is kept.
  const distinct = await post({
    kind: "message", capturedAt: now,
    payload: { ...sms.payload, appTime: "2026-12-27T10:00:00.000Z" },
  });
  assert.equal(distinct.json().deduped, false);

  const contact = { source: "contacts", contactId: "c1", name: "Ada", phones: ["+234801"] };
  assert.equal((await post({ kind: "contact", capturedAt: now, payload: contact })).json().deduped, false);
  // Unchanged re-sync (only the sync timestamp differs) collapses.
  assert.equal(
    (await post({ kind: "contact", capturedAt: now, payload: { ...contact, syncedAt: now } })).json().deduped,
    true,
  );
  // An edited contact stores as a new row.
  assert.equal(
    (await post({ kind: "contact", capturedAt: now, payload: { ...contact, phones: ["+234802"] } })).json().deduped,
    false,
  );
  // Top-level source tag is accepted too.
  assert.equal(
    (await post({ kind: "contact", capturedAt: now, source: "contacts", payload: { contactId: "c2", name: "Bola" } })).json().deduped,
    false,
  );

  const cal = { source: "calendar", eventId: "e1", title: "Dentist", start: "2026-12-28T09:00:00.000Z", end: "2026-12-28T10:00:00.000Z" };
  assert.equal((await post({ kind: "calendar", capturedAt: now, payload: cal })).json().deduped, false);
  assert.equal((await post({ kind: "calendar", capturedAt: now, payload: cal })).json().deduped, true);
  assert.equal((await post({ kind: "calendar", capturedAt: now, payload: { ...cal, title: "Dentist (moved)" } })).json().deduped, false);

  const snapshot = { source: "installed", apps: [{ package: "com.example.a", label: "A" }], hash: "h1" };
  assert.equal((await post({ kind: "apps", capturedAt: now, payload: snapshot })).json().deduped, false);
  assert.equal((await post({ kind: "apps", capturedAt: now, payload: snapshot })).json().deduped, true);
  // No source sent at all: canonical "installed" is stored anyway.
  assert.equal(
    (await post({ kind: "apps", capturedAt: now, payload: { apps: [{ package: "com.example.b" }], hash: "h2" } })).json().deduped,
    false,
  );

  // Batch ingest dedups the new kinds against stored rows too.
  const batch = await app.inject({
    method: "POST", url: "/v1/events/batch", headers: parent(deviceToken),
    payload: { events: [
      { kind: "message", capturedAt: now, payload: sms.payload },
      { kind: "contact", capturedAt: now, payload: contact },
      { kind: "apps", capturedAt: now, payload: snapshot },
      { kind: "calendar", capturedAt: now, payload: { ...cal, eventId: "e2", title: "Flight" } },
    ] },
  });
  assert.equal(batch.statusCode, 201);
  assert.equal(batch.json().accepted, 4);
  assert.equal(batch.json().stored, 1); // only the new calendar event

  const read = async (qs: string) => {
    const res = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}/events?${qs}`, headers: parent(accountToken) });
    assert.equal(res.statusCode, 200, qs);
    return res.json().events as { kind: string; payload: Record<string, unknown> }[];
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
  const sync = await app.inject({
    method: "GET", url: `/v1/devices/${deviceId}/sync?kind=contact&limit=100`, headers: parent(accountToken),
  });
  assert.equal(sync.statusCode, 200);
  assert.equal(sync.json().events.length, 3);
  assert.ok(sync.json().events.every((e: { source?: string }) => e.source === "contacts"));
  const syncSms = await app.inject({
    method: "GET", url: `/v1/devices/${deviceId}/sync?source=sms&limit=100`, headers: parent(accountToken),
  });
  assert.equal(syncSms.json().events.length, 3);
});

test("flat media fields win over stale nested media in an update (capture panel save)", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  // Reproduce the dashboard bug: panel seeded from full config, user turns
  // wifi-only OFF and raises max MB in the FLAT fields, but the payload also
  // carries the stale nested media{} with the old values.
  const put = await app.inject({
    method: "PUT", url: `/v1/devices/${deviceId}/rules`, headers: parent(accountToken),
    payload: {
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
  assert.equal(put.statusCode, 200);
  assert.equal(put.json().captureSettings.mediaWifiOnly, false);
  assert.equal(put.json().captureSettings.media.mediaWifiOnly, false);
  assert.equal(put.json().captureSettings.maxMediaMb, 100);
  assert.equal(put.json().captureSettings.media.maxMediaMb, 100);
  // Persists after re-read (the refresh case) and reaches the child rules.
  const got = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}/config`, headers: parent(accountToken) });
  assert.equal(got.json().captureSettings.mediaWifiOnly, false);
  assert.equal(got.json().captureSettings.maxMediaMb, 100);
  const rules = await app.inject({ method: "GET", url: "/v1/rules", headers: parent(deviceToken) });
  assert.equal(rules.json().captureSettings.mediaWifiOnly, false);
  assert.equal(rules.json().captureSettings.media.maxMediaMb, 100);
  // Nested-only update (Remote panel JSON) still applies when no flat fields.
  const nested = await app.inject({
    method: "PUT", url: `/v1/devices/${deviceId}/config`, headers: parent(accountToken),
    payload: { media: { mediaWifiOnly: true, maxMediaMb: 50 } },
  });
  assert.equal(nested.json().captureSettings.mediaWifiOnly, true);
  assert.equal(nested.json().captureSettings.maxMediaMb, 50);
});

test("batch: long hash clientIds accepted; one invalid event does not poison the batch", async () => {
  const { deviceToken } = await setup();
  const hash = "a".repeat(64);
  const events = [
    { kind: "calendar", source: "calendar", capturedAt: new Date().toISOString(),
      clientId: `calendar-12345-1767000000000-${hash}`, payload: { title: "x" } },
    { kind: "contact", source: "contacts", capturedAt: new Date().toISOString(),
      clientId: `contact-999-removed-${hash}`, payload: { name: "y" } },
    { kind: "message", source: "sms", capturedAt: new Date().toISOString(),
      clientId: "sms-1-1767000000000", payload: { body: "hi" } },
    { kind: "message", capturedAt: new Date().toISOString(),
      clientId: "x".repeat(201), payload: { body: "too long id" } },
  ];
  const res = await app.inject({
    method: "POST", url: "/v1/events/batch",
    headers: { authorization: `Bearer ${deviceToken}` }, payload: { events },
  });
  assert.equal(res.statusCode, 201);
  const body = res.json();
  assert.equal(body.accepted, 3);
  assert.equal(body.acceptedClientIds.length, 3);
  assert.equal(body.rejected.length, 1);
  assert.match(body.rejected[0].error, /clientId/);
});

test("hidden notification rules: CRUD via config, survive other config saves", async () => {
  const { accountToken, deviceId } = await setup();
  const put = (payload: object) =>
    app.inject({ method: "PUT", url: `/v1/devices/${deviceId}/config`, headers: parent(accountToken), payload });
  const rule = { id: "hide-1", app: "com.android.systemui", pattern: "Network speed * down, * up" };
  const created = await put({ hiddenNotifications: [rule] });
  assert.equal(created.statusCode, 200);
  assert.deepEqual(created.json().captureSettings.hiddenNotifications, [rule]);
  // A later unrelated config save must not drop the rules.
  const other = await put({ media: { captureVideo: false } });
  assert.deepEqual(other.json().captureSettings.hiddenNotifications, [rule]);
  // Edit pattern, then remove.
  const edited = await put({ hiddenNotifications: [{ ...rule, pattern: "Network speed *" }] });
  assert.equal(edited.json().captureSettings.hiddenNotifications[0].pattern, "Network speed *");
  const removed = await put({ hiddenNotifications: [] });
  assert.deepEqual(removed.json().captureSettings.hiddenNotifications, []);
  // Bad rule rejected.
  assert.equal((await put({ hiddenNotifications: [{ id: "", app: "x", pattern: "y" }] })).statusCode, 400);
});
