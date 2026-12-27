import { test } from "node:test";
import assert from "node:assert/strict";

// Fixed secrets + in-memory DB, set before importing anything that reads config.
process.env.ANDSV_DB = ":memory:";
process.env.ANDSV_JWT_SECRET = "test-secret-value-test-secret-value";
process.env.ANDSV_ENCRYPTION_KEY =
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

const { buildServer } = await import("../src/server.ts");
const app = await buildServer();

/** Sign up, create a device, pair it with consent. Returns the tokens/ids. */
async function setup() {
  const email = `p${Math.random().toString(36).slice(2)}@example.com`;
  const signup = await app.inject({ method: "POST", url: "/v1/accounts", payload: { email, password: "supersecret" } });
  const accountToken = signup.json().token as string;
  const created = await app.inject({
    method: "POST",
    url: "/v1/devices",
    headers: { authorization: `Bearer ${accountToken}` },
    payload: { name: "Kid phone" },
  });
  const { deviceId, pairCode } = created.json() as { deviceId: string; pairCode: string };
  const paired = await app.inject({
    method: "POST",
    url: "/v1/pairing",
    payload: { pairCode, deviceName: "Kid phone", platform: "android", appVersion: "0.4.0", consentAcceptedAt: new Date().toISOString() },
  });
  const deviceToken = paired.json().deviceToken as string;
  return { accountToken, deviceId, deviceToken };
}

function ev(deviceToken: string, body: unknown) {
  return app.inject({ method: "POST", url: "/v1/events", headers: { authorization: `Bearer ${deviceToken}` }, payload: body as object });
}

async function readEvents(accountToken: string, deviceId: string, kind?: string) {
  const res = await app.inject({
    method: "GET",
    url: `/v1/devices/${deviceId}/events${kind ? `?kind=${kind}` : ""}`,
    headers: { authorization: `Bearer ${accountToken}` },
  });
  return res.json().events as { id: string; kind: string; payload: Record<string, unknown> }[];
}

async function readEventsQ(accountToken: string, deviceId: string, qs: string) {
  const res = await app.inject({
    method: "GET",
    url: `/v1/devices/${deviceId}/events?${qs}`,
    headers: { authorization: `Bearer ${accountToken}` },
  });
  return res.json() as {
    events: { id: string; kind: string; payload: Record<string, unknown> }[];
    nextBefore: string | null;
    nextBeforeId: string | null;
  };
}

// --- Offline sync: de-duplication ------------------------------------------

test("same clientId is stored once, even re-sent many times", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const payload = { kind: "message", capturedAt: new Date().toISOString(), payload: { app: "WhatsApp", text: "hi", conversation: "Jake" }, clientId: "dup-1" };
  const a = await ev(deviceToken, payload);
  const b = await ev(deviceToken, payload);
  const c = await ev(deviceToken, payload);
  assert.equal(a.statusCode, 201);
  assert.equal(b.json().deduped, true);
  assert.equal(c.json().deduped, true);
  // all three returned the same stored id
  assert.equal(a.json().id, b.json().id);
  const events = await readEvents(accountToken, deviceId, "message");
  assert.equal(events.length, 1);
});

test("incremental sync returns only events after the received cursor", async () => {
  const { accountToken: token, deviceId, deviceToken } = await setup();
  const post = (clientId: string, text: string) => app.inject({
    method: "POST", url: "/v1/events/batch",
    headers: { authorization: `Bearer ${deviceToken}` },
    payload: { events: [{ clientId, kind: "message", capturedAt: "2026-06-01T10:00:00.000Z",
      payload: { app: "com.whatsapp", sender: "Sis", text, source: "chat", direction: "in", conversation: "Sis" } }] },
  });
  await post("s1", "first");
  const cp = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}/sync?checkpoint=1`,
    headers: { authorization: `Bearer ${token}` } });
  assert.equal(cp.statusCode, 200);
  const cursor = cp.json();
  assert.ok(cursor.nextAfter);
  await post("s2", "second");
  const sync = await app.inject({ method: "GET",
    url: `/v1/devices/${deviceId}/sync?after=${encodeURIComponent(cursor.nextAfter)}&afterId=${cursor.nextAfterId}`,
    headers: { authorization: `Bearer ${token}` } });
  assert.equal(sync.statusCode, 200);
  const body = sync.json();
  assert.equal(body.events.length, 1);
  assert.equal(body.events[0].payload.text, "second");
  assert.equal(body.events[0].source, "chat");
});

test("legitimate repeated message with a different occurrence is kept", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const base = { kind: "message", capturedAt: new Date().toISOString(), payload: { app: "com.whatsapp", text: "ok", conversation: "Jake", sender: "Jake", direction: "in", source: "chat", appTime: "1:00 PM" } };
  await ev(deviceToken, { ...base, clientId: "ok-1" });
  await ev(deviceToken, { ...base, clientId: "ok-2", payload: { ...base.payload, occurrence: 1 } });
  const again = await ev(deviceToken, { ...base, clientId: "ok-3", payload: { ...base.payload, occurrence: 1 } });
  assert.equal(again.json().deduped, true);
  const events = await readEvents(accountToken, deviceId, "message");
  assert.equal(events.length, 2);
});

// --- Offline sync: batch flush ---------------------------------------------

test("batch flush stores all events, and re-flushing the same batch stores nothing new", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const base = Date.now();
  const batch = {
    events: [
      { kind: "message", capturedAt: new Date(base).toISOString(), payload: { app: "WhatsApp", text: "one", conversation: "Jake" }, clientId: "b1" },
      { kind: "call", capturedAt: new Date(base + 1).toISOString(), payload: { number: "+1 647-555-0192", name: "Jake", direction: "in", durationSec: 30 }, clientId: "b2" },
      { kind: "location", capturedAt: new Date(base + 2).toISOString(), payload: { lat: 6.5, lon: 3.3 }, clientId: "b3" },
      { kind: "status", capturedAt: new Date(base + 3).toISOString(), payload: { appVersion: "0.4.0" }, clientId: "b4" },
    ],
  };
  const first = await app.inject({ method: "POST", url: "/v1/events/batch", headers: { authorization: `Bearer ${deviceToken}` }, payload: batch });
  assert.equal(first.statusCode, 201);
  assert.equal(first.json().accepted, 4);
  assert.equal(first.json().stored, 4);

  const again = await app.inject({ method: "POST", url: "/v1/events/batch", headers: { authorization: `Bearer ${deviceToken}` }, payload: batch });
  assert.equal(again.json().accepted, 4);
  assert.equal(again.json().stored, 0); // all de-duplicated

  const all = await readEvents(accountToken, deviceId);
  assert.equal(all.length, 4); // not 8
});

test("partial re-delivery: a batch mixing already-sent and new events stores only the new ones", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const t = (n: number) => new Date(Date.now() + n).toISOString();
  const first = {
    events: [
      { kind: "message", capturedAt: t(1), payload: { app: "WhatsApp", text: "a", conversation: "X" }, clientId: "p1" },
      { kind: "message", capturedAt: t(2), payload: { app: "WhatsApp", text: "b", conversation: "X" }, clientId: "p2" },
    ],
  };
  await app.inject({ method: "POST", url: "/v1/events/batch", headers: { authorization: `Bearer ${deviceToken}` }, payload: first });
  // second flush re-includes p2 (server didn't confirm before a retry) plus a new p3
  const second = {
    events: [
      { kind: "message", capturedAt: t(2), payload: { app: "WhatsApp", text: "b", conversation: "X" }, clientId: "p2" },
      { kind: "message", capturedAt: t(3), payload: { app: "WhatsApp", text: "c", conversation: "X" }, clientId: "p3" },
    ],
  };
  const res = await app.inject({ method: "POST", url: "/v1/events/batch", headers: { authorization: `Bearer ${deviceToken}` }, payload: second });
  assert.equal(res.json().accepted, 2);
  assert.equal(res.json().stored, 1); // only p3 is new
  const all = await readEvents(accountToken, deviceId, "message");
  assert.equal(all.length, 3); // a, b, c — no duplicate b
});

test("batch preserves unknown kind and missing timestamp instead of skipping", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const res = await app.inject({
    method: "POST",
    url: "/v1/events/batch",
    headers: { authorization: `Bearer ${deviceToken}` },
    payload: {
      events: [
        { kind: "message", capturedAt: new Date().toISOString(), payload: { app: "WhatsApp", text: "ok", conversation: "X" }, clientId: "k1" },
        { kind: "bogus", payload: { note: "keep me" }, clientId: "k2" },
        { kind: "call", capturedAt: "not-a-date", payload: { number: "123", direction: "in", durationSec: 5 }, clientId: "k3" },
      ],
    },
  });
  assert.equal(res.json().stored, 3);
  assert.deepEqual(res.json().acceptedClientIds, ["k1", "k2", "k3"]);
  const all = await readEvents(accountToken, deviceId);
  assert.equal(all.length, 3);
  assert.ok(all.some((e: any) => e.kind === "bogus"));
  assert.ok(all.every((e: any) => Number.isFinite(Date.parse(e.capturedAt))));
});

test("an event without a clientId is still stored (clientId is optional)", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const res = await ev(deviceToken, { kind: "message", capturedAt: new Date().toISOString(), payload: { app: "WhatsApp", text: "no id", conversation: "X" } });
  assert.equal(res.statusCode, 201);
  assert.equal((await readEvents(accountToken, deviceId, "message")).length, 1);
});

test("deleting a device with watch terms succeeds (watch_terms are cleaned up)", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  await app.inject({ method: "POST", url: `/v1/devices/${deviceId}/watch-terms`, headers: { authorization: `Bearer ${accountToken}` }, payload: { term: "money" } });
  await ev(deviceToken, { kind: "message", capturedAt: new Date().toISOString(), payload: { app: "WhatsApp", text: "money", conversation: "X" }, clientId: "d1" });
  const del = await app.inject({ method: "DELETE", url: `/v1/devices/${deviceId}`, headers: { authorization: `Bearer ${accountToken}` } });
  assert.equal(del.statusCode, 200);
  assert.equal(del.json().deleted, true);
  const after = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}`, headers: { authorization: `Bearer ${accountToken}` } });
  assert.equal(after.statusCode, 404);
});

test("batch is rejected for a bad device token", async () => {
  const res = await app.inject({ method: "POST", url: "/v1/events/batch", headers: { authorization: "Bearer nope" }, payload: { events: [{ kind: "status", capturedAt: new Date().toISOString(), payload: {} }] } });
  assert.equal(res.statusCode, 401);
});

// --- Watchlist: term CRUD ---------------------------------------------------

test("watch terms: add, list, case-insensitive de-dup, delete", async () => {
  const { accountToken, deviceId } = await setup();
  const add = (term: string) =>
    app.inject({ method: "POST", url: `/v1/devices/${deviceId}/watch-terms`, headers: { authorization: `Bearer ${accountToken}` }, payload: { term } });

  const a = await add("Money");
  assert.equal(a.statusCode, 201);
  const dup = await add("money"); // same term, different case
  assert.equal(dup.statusCode, 200);
  assert.equal(dup.json().term.id, a.json().term.id);

  await add("Jake");
  const list = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}/watch-terms`, headers: { authorization: `Bearer ${accountToken}` } });
  assert.equal(list.json().terms.length, 2);

  const del = await app.inject({ method: "DELETE", url: `/v1/devices/${deviceId}/watch-terms/${a.json().term.id}`, headers: { authorization: `Bearer ${accountToken}` } });
  assert.equal(del.statusCode, 200);
  const list2 = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}/watch-terms`, headers: { authorization: `Bearer ${accountToken}` } });
  assert.equal(list2.json().terms.length, 1);
});

// --- Watchlist: matching + grouping ----------------------------------------

test("watch matches: keyword (incl. inside a word), grouped per chat; number and name too", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const t = (n: number) => new Date(Date.now() + n).toISOString();
  const seed = [
    { kind: "message", capturedAt: t(1), payload: { app: "WhatsApp", conversation: "Jake M.", text: "send the money tonight", direction: "in" }, clientId: "m1" },
    { kind: "message", capturedAt: t(2), payload: { app: "WhatsApp", conversation: "Jake M.", text: "i don't have money", direction: "out" }, clientId: "m2" },
    { kind: "message", capturedAt: t(3), payload: { app: "Snapchat", conversation: "deekay_07", text: "use moneygram its faster", direction: "in" }, clientId: "m3" },
    { kind: "message", capturedAt: t(4), payload: { app: "WhatsApp", conversation: "Mom", text: "hello there", direction: "in" }, clientId: "m4" },
    { kind: "call", capturedAt: t(5), payload: { number: "+1 647-555-0192", name: "Jake M.", direction: "in", durationSec: 44 }, clientId: "c1" },
  ];
  await app.inject({ method: "POST", url: "/v1/events/batch", headers: { authorization: `Bearer ${deviceToken}` }, payload: { events: seed } });

  const matches = (term: string) =>
    app.inject({ method: "GET", url: `/v1/devices/${deviceId}/watch-matches?term=${encodeURIComponent(term)}`, headers: { authorization: `Bearer ${accountToken}` } });

  // keyword "money" — 3 message hits (incl. "moneygram"), in 2 chats
  const money = (await matches("money")).json();
  assert.equal(money.totalMatches, 3, "money should hit 3 messages incl. moneygram");
  assert.equal(money.groups.length, 2, "grouped into 2 chats");
  const snap = money.groups.find((g: { title: string }) => g.title === "deekay_07");
  assert.ok(snap, "deekay_07 group present (inside-word match)");

  // number term — digits match the formatted call number
  const num = (await matches("6475550192")).json();
  assert.equal(num.totalMatches, 1);
  assert.equal(num.groups[0].kind, "call");

  // name term — catches both the chat (conversation) and the call (name)
  const jake = (await matches("jake")).json();
  assert.equal(jake.totalMatches, 3); // 2 Jake messages + 1 Jake call
});

// --- Chats vs alerts: separate source-tagged, de-duplicated, paginated loads ------------------

test("message events are tagged chat vs notification and load as separate lists", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const at = new Date().toISOString();
  // A chat line (from the on-screen reader) and a notification alert.
  await ev(deviceToken, { kind: "message", capturedAt: at, payload: { app: "WhatsApp", text: "hey", conversation: "Mum", source: "chat", direction: "in" }, clientId: "c1" });
  await ev(deviceToken, { kind: "message", capturedAt: at, payload: { app: "WhatsApp", text: "Mum: hey", source: "notification" }, clientId: "n1" });

  const chats = await readEventsQ(accountToken, deviceId, "kind=message&source=chat");
  const alerts = await readEventsQ(accountToken, deviceId, "kind=message&source=notification");
  assert.equal(chats.events.length, 1);
  assert.equal(chats.events[0].payload.text, "hey");
  assert.equal(alerts.events.length, 1);
  assert.equal(alerts.events[0].payload.text, "Mum: hey");
});

test("the same chat line re-captured the same day is stored once", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const base = "2026-11-29T10:00:00.000Z";
  // Three identical captures (different capture times, no clientId) — a re-read of the open screen.
  for (const n of [0, 1, 2]) {
    await ev(deviceToken, {
      kind: "message",
      capturedAt: `2026-11-29T10:0${n}:00.000Z`,
      payload: { app: "WhatsApp", text: "same message", conversation: "Mum", source: "chat", direction: "in" },
    });
  }
  // A genuinely identical line the NEXT day is kept (not folded into the prior day).
  await ev(deviceToken, {
    kind: "message",
    capturedAt: "2026-11-30T09:00:00.000Z",
    payload: { app: "WhatsApp", text: "same message", conversation: "Mum", source: "chat", direction: "in" },
  });
  void base;
  const chats = await readEventsQ(accountToken, deviceId, "kind=message&source=chat&limit=100");
  assert.equal(chats.events.length, 2);
});

test("load-older pagination walks the whole history without skips or repeats", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  // 10 distinct chat lines.
  for (let i = 0; i < 10; i++) {
    await ev(deviceToken, {
      kind: "message",
      capturedAt: `2026-11-29T10:00:${String(i).padStart(2, "0")}.000Z`,
      payload: { app: "WhatsApp", text: `line ${i}`, conversation: "Mum", source: "chat", direction: "in" },
    });
  }
  const seen = new Set<string>();
  let q = "kind=message&source=chat&limit=4";
  for (let page = 0; page < 10; page++) {
    const res = await readEventsQ(accountToken, deviceId, q);
    for (const e of res.events) {
      assert.equal(seen.has(e.id), false, "no row repeats across pages");
      seen.add(e.id);
    }
    if (!res.nextBefore) break;
    q = `kind=message&source=chat&limit=4&before=${encodeURIComponent(res.nextBefore)}&beforeId=${res.nextBeforeId}`;
  }
  assert.equal(seen.size, 10); // every line reached, exactly once
});

test("partial capture-settings update keeps other stored values", async () => {
  const { accountToken, deviceId } = await setup();
  const put = (captureSettings: Record<string, unknown>) =>
    app.inject({
      method: "PUT",
      url: `/v1/devices/${deviceId}/rules`,
      headers: { authorization: `Bearer ${accountToken}` },
      payload: { captureSettings },
    });
  // Turn several captures off and set a custom size cap.
  const full = await put({ mediaWifiOnly: false, capturePhotos: false, captureVoice: false, maxMediaMb: 5 });
  assert.equal(full.statusCode, 200);
  // Partial update touching only one field must not reset the rest to defaults.
  const partial = await put({ captureCalls: false });
  assert.equal(partial.statusCode, 200);
  // Extended config: legacy flat media fields still mirror `media`, the new
  // sections carry defaults, and each PUT bumps the version.
  const cs = partial.json().captureSettings;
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

test("deleting a geofence with tracked state succeeds", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const zone = await app.inject({
    method: "POST", url: `/v1/devices/${deviceId}/geofences`,
    headers: { authorization: `Bearer ${accountToken}` },
    payload: { name: "School", lat: 6.5244, lon: 3.3792, radiusM: 200 },
  });
  assert.equal(zone.statusCode, 201);
  const zoneId = zone.json().zone.id as string;
  // Seed geofence_state via a location fix inside the zone.
  await ev(deviceToken, { kind: "location", capturedAt: new Date().toISOString(), payload: { lat: 6.5244, lon: 3.3792 } });
  const del = await app.inject({
    method: "DELETE", url: `/v1/devices/${deviceId}/geofences/${zoneId}`,
    headers: { authorization: `Bearer ${accountToken}` },
  });
  assert.equal(del.statusCode, 200);
});

test("deleting a device with geofences, state, watch terms and media succeeds", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  await app.inject({
    method: "POST", url: `/v1/devices/${deviceId}/geofences`,
    headers: { authorization: `Bearer ${accountToken}` },
    payload: { name: "School", lat: 6.5244, lon: 3.3792, radiusM: 200 },
  });
  await ev(deviceToken, { kind: "location", capturedAt: new Date().toISOString(), payload: { lat: 6.5244, lon: 3.3792 } });
  await app.inject({
    method: "POST", url: `/v1/devices/${deviceId}/watch-terms`,
    headers: { authorization: `Bearer ${accountToken}` }, payload: { term: "Mercy" },
  });
  const up = await app.inject({
    method: "POST", url: "/v1/media",
    headers: { authorization: `Bearer ${deviceToken}`, "content-type": "image/jpeg", "x-media-type": "photo" },
    payload: Buffer.from("fake-jpeg"),
  });
  assert.equal(up.statusCode, 201);
  const del = await app.inject({
    method: "DELETE", url: `/v1/devices/${deviceId}`,
    headers: { authorization: `Bearer ${accountToken}` },
  });
  assert.equal(del.statusCode, 200);
  const gone = await app.inject({
    method: "GET", url: `/v1/devices/${deviceId}`,
    headers: { authorization: `Bearer ${accountToken}` },
  });
  assert.equal(gone.statusCode, 404);
});
