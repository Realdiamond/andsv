// Unit tests for videos, alert summary/generic filters, current-activity
// status fields, and remote-config helpers. Run with:
//   node --experimental-strip-types web/dashboard/e2e/device-filters.test.ts
import {
  mediaKindOf,
  alertTagsOf,
  alertVisible,
  countAlertTags,
  currentActivityOf,
  unwrapDeviceConfig,
  CONFIG_SWITCHES,
  configSwitchValue,
  withConfigSwitch,
  otaRowsOf,
} from "../src/lib/deviceFilters.ts";

let failed = 0;
const check = (cond: boolean, msg: string) => {
  console.log((cond ? "PASS  " : "FAIL  ") + msg);
  if (!cond) failed++;
};

/* media kinds: video is new, the rest must keep landing where they did */
check(mediaKindOf({ mediaType: "video", contentType: "video/mp4" }) === "videos", "video mediaType -> videos");
check(mediaKindOf({ mediaType: "file", contentType: "video/quicktime" }) === "videos", "video contentType -> videos even as file");
check(mediaKindOf({ mediaType: "photo", contentType: "image/jpeg" }) === "photos", "photo stays photos");
check(mediaKindOf({ mediaType: "file", contentType: "image/png" }) === "photos", "image contentType stays photos");
check(mediaKindOf({ mediaType: "voice", contentType: "audio/ogg" }) === "voice", "voice stays voice");
check(mediaKindOf({ mediaType: "call", contentType: "audio/mp4" }) === "call", "call recording stays call, not voice");
check(mediaKindOf({ mediaType: "document", contentType: "application/pdf" }) === "docs", "document stays docs");
check(mediaKindOf({ mediaType: "file", contentType: "application/octet-stream" }) === "voice", "unknown still falls back to voice");
check(mediaKindOf({}) === "voice", "missing fields do not crash");

/* alert tags + filter: default shows everything */
const plain = { text: "hi" };
const summary = { isSummary: true };
const generic = { isGeneric: true };
const both = { isSummary: true, isGeneric: true };
check(!alertTagsOf(plain).summary && !alertTagsOf(plain).generic, "untagged alert has no tags");
check(alertTagsOf({ summary: true }).summary, "bare summary name accepted");
check(alertVisible(summary, { hideSummary: false, hideGeneric: false }), "default shows summaries");
check(alertVisible(generic, { hideSummary: false, hideGeneric: false }), "default shows generic");
check(!alertVisible(summary, { hideSummary: true, hideGeneric: false }), "hide summaries hides summary");
check(alertVisible(generic, { hideSummary: true, hideGeneric: false }), "hide summaries keeps generic");
check(!alertVisible(generic, { hideSummary: false, hideGeneric: true }), "hide generic hides generic");
check(alertVisible(plain, { hideSummary: true, hideGeneric: true }), "untagged always visible");
check(!alertVisible(both, { hideSummary: false, hideGeneric: true }), "both-tagged hidden by either toggle");
check(alertTagsOf({ isSummary: "yes" }).summary === false, "non-boolean tag ignored");
const counts = countAlertTags([plain, summary, generic, both]);
check(counts.summary === 2 && counts.generic === 2, "tag counts include both-tagged in each");

/* current activity: flat, nested, absent */
const flat = currentActivityOf({
  foregroundApp: "com.whatsapp",
  windowTitle: "Family chat",
  configVersion: 7,
  appVersion: "0.9.0",
});
check(flat.foregroundApp === "com.whatsapp" && flat.windowTitle === "Family chat", "flat foreground app + window title");
check(flat.configVersion === "7" && flat.appVersion === "0.9.0", "numeric config version stringified");
check(currentActivityOf({ configVersion: 0 }).configVersion === "0", "config version 0 is kept, not dropped");
const nested = currentActivityOf({
  currentActivity: { packageName: "com.instagram.android", title: "Reels" },
  appVersion: "0.9.0",
});
check(nested.foregroundApp === "com.instagram.android" && nested.windowTitle === "Reels", "nested currentActivity object");
check(currentActivityOf({ currentActivity: "com.whatsapp" }).foregroundApp === "com.whatsapp", "nested currentActivity string");
check(Object.keys(currentActivityOf({ permissions: {} })).length === 0, "older status payload -> nothing extra");
check(Object.keys(currentActivityOf(null)).length === 0, "null payload -> empty");
check(currentActivityOf({ foregroundApp: "  ", windowTitle: "" }).foregroundApp === undefined, "blank fields dropped");
check(
  currentActivityOf({ foregroundApp: "WhatsApp", windowTitle: "WhatsApp" }).windowTitle === undefined,
  "window title equal to app name not repeated",
);

/* remote config unwrap: wrapped, bare, junk */
const wrapped = unwrapDeviceConfig({ config: { captureVideo: false }, version: 3, updatedAt: "2026-12-27T00:00:00Z" });
check(wrapped.config.captureVideo === false && wrapped.version === "3" && !!wrapped.updatedAt, "wrapped config + version + updatedAt");
const bare = unwrapDeviceConfig({ capturePhotos: true });
check(bare.config.capturePhotos === true && bare.version === undefined, "bare config object accepted");
check(Object.keys(unwrapDeviceConfig(null).config).length === 0, "null body -> empty config");
check(Object.keys(unwrapDeviceConfig([1, 2]).config).length === 0, "array body -> empty config");

/* switches: present-only values, alias-safe writes */
const videos = CONFIG_SWITCHES.find((s) => s.key === "captureVideo")!;
check(configSwitchValue({ captureVideo: true }, videos) === true, "canonical switch read");
check(configSwitchValue({ videos: false }, videos) === false, "alias switch read");
check(configSwitchValue({}, videos) === undefined, "absent switch is undefined (no toggle rendered)");
const aliased = withConfigSwitch({ videos: true, other: 1 }, videos, false);
check(aliased.videos === false && !("captureVideo" in aliased) && aliased.other === 1, "write updates present alias only, keeps other fields");
const fresh = withConfigSwitch({}, videos, true);
check(fresh.captureVideo === true, "write with no alias present uses canonical key");
const bothKeys = withConfigSwitch({ captureVideo: true, videos: true }, videos, false);
check(bothKeys.captureVideo === false && bothKeys.videos === false, "no stale alias left behind");

/* OTA rows: only what is present */
check(otaRowsOf({}).length === 0, "no OTA fields -> no rows");
const ota = otaRowsOf({ ota: { versionName: "0.9.1", url: "https://example.invalid/app.apk", sha256: "abc" } });
check(ota.length === 3 && ota[0].value === "0.9.1", "nested OTA manifest rows");
check(otaRowsOf({ latestVersion: "0.9.2" })[0].value === "0.9.2", "flat latestVersion row");

console.log(
  "\n" + (failed ? `=== DEVICE FILTERS UNIT FAILED (${failed}) ===` : "=== DEVICE FILTERS UNIT PASSED ==="),
);
if (failed) process.exit(1);
