import { test } from "node:test";
import assert from "node:assert/strict";

// Fixed secrets + in-memory DB, set before importing anything that reads config.
process.env.ANDSV_DB = ":memory:";
process.env.ANDSV_JWT_SECRET = "test-jwt-secret-for-filtered-loading";
process.env.ANDSV_ENCRYPTION_KEY =
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

const { buildServer } = await import("../src/server.ts");
const app = await buildServer();

interface Seeded {
  accountToken: string;
  deviceId: string;
}

let seeded: Seeded | null = null;

/**
 * One device with a realistic mix: 600 WhatsApp alerts, 600 WhatsApp chats,
 * 10 WhatsApp Business chats and 50 locations. Alerts are the minority, which
 * is exactly why an unfiltered 500-event page used to yield only a few alerts.
 */
async function seed(): Promise<Seeded> {
  if (seeded) return seeded;
  const signup = await app.inject({
    method: "POST",
    url: "/v1/accounts",
    payload: { email: "filter@example.com", password: "supersecret" },
  });
  const accountToken = signup.json().token as string;
  const created = await app.inject({
    method: "POST",
    url: "/v1/devices",
    headers: { authorization: `Bearer ${accountToken}` },
    payload: { name: "G phone" },
  });
  const { deviceId, pairCode } = created.json() as { deviceId: string; pairCode: string };
  const paired = await app.inject({
    method: "POST",
    url: "/v1/pairing",
    payload: {
      pairCode,
      deviceName: "G phone",
      platform: "android",
      appVersion: "0.8.22",
      consentAcceptedAt: new Date().toISOString(),
    },
  });
  const deviceToken = paired.json().deviceToken as string;

  const events: unknown[] = [];
  const base = Date.parse("2026-12-20T00:00:00Z");
  const at = (i: number) => new Date(base + i * 1000).toISOString();
  for (let i = 0; i < 600; i++) {
    events.push({
      kind: "message",
      capturedAt: at(i),
      clientId: `alert-${i}`,
      payload: { app: "com.whatsapp", source: "notification", conversation: "A", sender: "A", text: `alert ${i}` },
    });
  }
  for (let i = 0; i < 600; i++) {
    events.push({
      kind: "message",
      capturedAt: at(1000 + i),
      clientId: `chat-${i}`,
      payload: { app: "com.whatsapp", source: "chat", conversation: "B", sender: "B", text: `chat ${i}` },
    });
  }
  for (let i = 0; i < 10; i++) {
    events.push({
      kind: "message",
      capturedAt: at(2000 + i),
      clientId: `biz-${i}`,
      payload: { app: "com.whatsapp.w4b", source: "chat", conversation: "C", sender: "C", text: `biz ${i}` },
    });
  }
  for (let i = 0; i < 50; i++) {
    events.push({ kind: "location", capturedAt: at(3000 + i), clientId: `loc-${i}`, payload: { lat: 6.5, lon: 3.3 } });
  }
  for (let i = 0; i < events.length; i += 200) {
    const res = await app.inject({
      method: "POST",
      url: "/v1/events/batch",
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { events: events.slice(i, i + 200) },
    });
    assert.equal(res.statusCode, 201, res.body);
  }
  seeded = { accountToken, deviceId };
  return seeded;
}

async function get(path: string) {
  const { accountToken, deviceId } = await seed();
  const res = await app.inject({
    method: "GET",
    url: `/v1/devices/${deviceId}${path}`,
    headers: { authorization: `Bearer ${accountToken}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as {
    events: Array<{ id: string; kind: string; source?: string; app?: string }>;
    nextAfter: string | null;
    nextAfterId: string | null;
    nextBefore: string | null;
    nextBeforeId: string | null;
  };
}

test("alerts sync page is 500 real alerts, then the remaining 100", async () => {
  const page1 = await get("/sync?kind=message&source=notification&limit=500");
  assert.equal(page1.events.length, 500);
  assert.ok(page1.events.every((e) => e.kind === "message" && e.source === "notification"));
  assert.ok(page1.nextAfter && page1.nextAfterId);
  const page2 = await get(
    `/sync?kind=message&source=notification&limit=500&after=${encodeURIComponent(page1.nextAfter!)}&afterId=${page1.nextAfterId}`,
  );
  assert.equal(page2.events.length, 100);
  assert.equal(page2.nextAfter, null);
  const ids = new Set([...page1.events, ...page2.events].map((e) => e.id));
  assert.equal(ids.size, 600, "no duplicates or skips across filtered pages");
});

test("app filter is exact: WhatsApp Business only", async () => {
  const page = await get("/sync?kind=message&source=chat&app=com.whatsapp.w4b&limit=500");
  assert.equal(page.events.length, 10);
  assert.ok(page.events.every((e) => e.app === "com.whatsapp.w4b"));
});

test("app filter accepts several values for one app", async () => {
  const page = await get("/events?kind=message&source=chat&app=com.whatsapp,com.whatsapp.w4b&limit=500");
  assert.equal(page.events.length, 500);
  const page2 = await get(
    `/events?kind=message&source=chat&app=com.whatsapp,com.whatsapp.w4b&limit=500&before=${encodeURIComponent(page.nextBefore!)}&beforeId=${page.nextBeforeId}`,
  );
  assert.equal(page2.events.length, 110);
  const ids = new Set([...page.events, ...page2.events].map((e) => e.id));
  assert.equal(ids.size, 610);
});

test("unfiltered sync is unchanged for old clients", async () => {
  const page = await get("/sync?limit=500");
  assert.equal(page.events.length, 500);
  assert.ok(page.nextAfter);
});

test("filtered checkpoint marks the newest matching arrival only", async () => {
  const cp = await get("/sync?kind=message&source=notification&checkpoint=1");
  assert.equal(cp.events.length, 0);
  assert.ok(cp.nextAfter && cp.nextAfterId);
  const after = await get(
    `/sync?kind=message&source=notification&limit=500&after=${encodeURIComponent(cp.nextAfter!)}&afterId=${cp.nextAfterId}`,
  );
  assert.equal(after.events.length, 0);
  assert.equal(after.nextAfter, null);
});

test("kind filter alone loads only that kind", async () => {
  const page = await get("/sync?kind=location&limit=500");
  assert.equal(page.events.length, 50);
  assert.ok(page.events.every((e) => e.kind === "location"));
});
