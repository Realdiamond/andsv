import { test } from "node:test";
import assert from "node:assert/strict";

process.env.ANDSV_DB = ":memory:";
process.env.ANDSV_JWT_SECRET = "test-jwt-secret-for-media-upload-tests-0123456789";
process.env.ANDSV_ENCRYPTION_KEY =
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

const { buildServer } = await import("../src/server.ts");
const app = await buildServer();

async function setup() {
  const email = `m${Math.random().toString(36).slice(2)}@example.com`;
  const signup = await app.inject({ method: "POST", url: "/v1/accounts", payload: { email, password: "supersecret" } });
  const accountToken = signup.json().token as string;
  const created = await app.inject({
    method: "POST", url: "/v1/devices",
    headers: { authorization: `Bearer ${accountToken}` }, payload: { name: "Kid phone" },
  });
  const { deviceId, pairCode } = created.json() as { deviceId: string; pairCode: string };
  const paired = await app.inject({
    method: "POST", url: "/v1/pairing",
    payload: { pairCode, deviceName: "Kid phone", platform: "android", appVersion: "0.9.1", consentAcceptedAt: new Date().toISOString() },
  });
  return { accountToken, deviceId, deviceToken: paired.json().deviceToken as string };
}

test("video/mp4 2MB upload is accepted and retrievable", async () => {
  const { accountToken, deviceId, deviceToken } = await setup();
  const body = Buffer.alloc(2 * 1024 * 1024, 7);
  const up = await app.inject({
    method: "POST", url: "/v1/media",
    headers: { authorization: `Bearer ${deviceToken}`, "content-type": "video/mp4", "x-media-type": "video", "x-app": "com.whatsapp" },
    payload: body,
  });
  assert.equal(up.statusCode, 201, up.body);
  const got = await app.inject({
    method: "GET", url: `/v1/devices/${deviceId}/media/${up.json().id}`,
    headers: { authorization: `Bearer ${accountToken}` },
  });
  assert.equal(got.statusCode, 200);
  assert.equal(got.headers["content-type"], "video/mp4");
  assert.equal(got.rawPayload.length, body.length);
});

test("other child content types are accepted", async () => {
  const { deviceToken } = await setup();
  for (const ct of ["video/3gpp", "video/quicktime", "video/webm", "video/x-matroska", "audio/wav", "application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain", "application/octet-stream"]) {
    const up = await app.inject({
      method: "POST", url: "/v1/media",
      headers: { authorization: `Bearer ${deviceToken}`, "content-type": ct, "x-media-type": "file" },
      payload: Buffer.from("bytes"),
    });
    assert.equal(up.statusCode, 201, `${ct}: ${up.statusCode} ${up.body}`);
  }
});

test("oversize video upload is rejected", async () => {
  const { deviceToken } = await setup();
  const up = await app.inject({
    method: "POST", url: "/v1/media",
    headers: { authorization: `Bearer ${deviceToken}`, "content-type": "video/mp4", "x-media-type": "video" },
    payload: Buffer.alloc(100 * 1024 * 1024 + 1, 1),
  });
  assert.ok(up.statusCode === 400 || up.statusCode === 413, `got ${up.statusCode}`);
});

test("unauthenticated video upload is 401", async () => {
  const up = await app.inject({
    method: "POST", url: "/v1/media",
    headers: { "content-type": "video/mp4", "x-media-type": "video" },
    payload: Buffer.from("bytes"),
  });
  assert.equal(up.statusCode, 401);
});
