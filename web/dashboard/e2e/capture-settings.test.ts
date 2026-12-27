// Regression: Capture panel save payload must contain ONLY flat fields.
// Run: node --experimental-strip-types web/dashboard/e2e/capture-settings.test.ts
import { pickFlatCaptureSettings } from "../src/lib/captureSettings.ts";

let failed = 0;
const check = (cond: boolean, msg: string) => {
  console.log((cond ? "PASS  " : "FAIL  ") + msg);
  if (!cond) failed++;
};

// Full remote config as the server returns it in device.captureSettings,
// with the user's edited flat fields (wifi off, 100 MB) over stale nested.
const full = {
  version: 7,
  mediaWifiOnly: false, capturePhotos: true, captureVideo: true, captureVoice: true,
  captureCalls: true, captureDocuments: true, limitMediaSize: true, maxMediaMb: 100,
  media: { mediaWifiOnly: true, maxMediaMb: 20, capturePhotos: true },
  notifications: { filteringEnabled: false }, sms: { captureSms: true },
};
const flat = pickFlatCaptureSettings(full);
check(flat.mediaWifiOnly === false && flat.maxMediaMb === 100, "edited flat values kept");
check(!("media" in flat) && !("version" in flat) && !("notifications" in flat) && !("sms" in flat),
  "no nested media/version/sections in save payload");
check(Object.keys(flat).sort().join(",") ===
  "captureCalls,captureDocuments,capturePhotos,captureVideo,captureVoice,limitMediaSize,maxMediaMb,mediaWifiOnly",
  "exactly the 8 flat fields");
check(pickFlatCaptureSettings(null).mediaWifiOnly === true, "null seeds defaults");
check(pickFlatCaptureSettings({ maxMediaMb: 9999 }).maxMediaMb === 100, "maxMediaMb clamped");

console.log("\n" + (failed ? `=== CAPTURE SETTINGS UNIT FAILED (${failed}) ===` : "=== CAPTURE SETTINGS UNIT PASSED ==="));
if (failed) process.exit(1);
