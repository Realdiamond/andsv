// Unit tests for SMS / contacts / calendar / installed-apps data shaping,
// their remote-config sections, and device-info status fields. Run with:
//   node --experimental-strip-types web/dashboard/e2e/device-data.test.ts
import {
  CAPTURE_SECTION_SPECS,
  DEFAULT_CAPTURE_SECTIONS,
  calendarMatches,
  captureSectionsOf,
  contactMatches,
  deviceInfoOf,
  filterInstalledApps,
  filterSms,
  formatBytes,
  latestCalendar,
  latestContacts,
  latestInstalledApps,
  mergeDataEvents,
  smsDirection,
  smsMatches,
  smsTimeMs,
  splitCalendar,
  withCaptureSection,
  type DataEvent,
} from "../src/lib/deviceData.ts";

let failed = 0;
const check = (cond: boolean, msg: string) => {
  console.log((cond ? "PASS  " : "FAIL  ") + msg);
  if (!cond) failed++;
};

const ev = <P>(id: string, capturedAt: string, payload: P): DataEvent<P> => ({
  id,
  capturedAt,
  payload,
});

/* config defaults: all ON, contract numbers, from an empty/legacy config */
const defaults = captureSectionsOf({});
check(
  defaults.sms.captureSms === true &&
    defaults.contacts.captureContacts === true &&
    defaults.calendar.captureCalendar === true &&
    defaults.apps.captureInstalledApps === true,
  "all four capture switches default ON",
);
check(
  defaults.sms.backfillLimit === 5000 &&
    defaults.sms.reconcileIntervalMin === 60 &&
    defaults.contacts.syncIntervalMin === 360 &&
    defaults.calendar.syncIntervalMin === 360 &&
    defaults.calendar.pastDays === 30 &&
    defaults.calendar.futureDays === 90 &&
    defaults.apps.syncIntervalMin === 1440,
  "numeric defaults match the contract",
);
check(
  JSON.stringify(captureSectionsOf(null)) === JSON.stringify(DEFAULT_CAPTURE_SECTIONS) &&
    JSON.stringify(captureSectionsOf(undefined)) === JSON.stringify(DEFAULT_CAPTURE_SECTIONS),
  "missing config -> full defaults",
);
const legacy = captureSectionsOf({ capturePhotos: false, maxMediaMb: 20 });
check(legacy.sms.captureSms === true && legacy.apps.syncIntervalMin === 1440, "legacy flat config -> sections ON");

/* config clamps + partial sections */
const clamped = captureSectionsOf({
  sms: { captureSms: false, backfillLimit: 999999, reconcileIntervalMin: 1 },
  contacts: { syncIntervalMin: 2 },
  calendar: { pastDays: -5, futureDays: 5000 },
  apps: { syncIntervalMin: 999999 },
});
check(clamped.sms.captureSms === false, "explicit OFF is kept");
check(clamped.sms.backfillLimit === 50000, "backfillLimit clamps to 50000");
check(clamped.sms.reconcileIntervalMin === 5, "sms reconcile clamps to 5");
check(clamped.contacts.syncIntervalMin === 15, "contacts sync clamps to 15");
check(clamped.calendar.pastDays === 0 && clamped.calendar.futureDays === 730, "calendar window clamps");
check(clamped.apps.syncIntervalMin === 10080, "apps sync clamps to 10080");
const junk = captureSectionsOf({ sms: { captureSms: "yes", backfillLimit: "many" }, contacts: "nope" });
check(junk.sms.captureSms === true && junk.sms.backfillLimit === 5000, "junk section values fall back to defaults");
check(junk.contacts.captureContacts === true, "non-object section falls back to defaults");
check(
  captureSectionsOf({ sms: { backfillLimit: 0 } }).sms.backfillLimit === 0,
  "backfillLimit 0 is allowed (no backfill)",
);

/* writing a section: materialises defaults, clamps, preserves unknown keys */
const written = withCaptureSection({ capturePhotos: true, sms: { futureField: 1 } }, "sms", {
  captureSms: false,
});
check(
  (written.sms as Record<string, unknown>).captureSms === false &&
    (written.sms as Record<string, unknown>).backfillLimit === 5000 &&
    (written.sms as Record<string, unknown>).futureField === 1 &&
    written.capturePhotos === true,
  "section write materialises defaults, keeps unknown + sibling keys",
);
const writtenClamped = withCaptureSection({}, "calendar", { futureDays: 100000, pastDays: 12.6 });
check(
  (writtenClamped.calendar as Record<string, unknown>).futureDays === 730 &&
    (writtenClamped.calendar as Record<string, unknown>).pastDays === 13,
  "section write clamps and rounds numbers",
);
check(!("contacts" in written), "writing one section does not invent the others");
for (const spec of CAPTURE_SECTION_SPECS) {
  for (const f of spec.fields) {
    const d = (DEFAULT_CAPTURE_SECTIONS[spec.id] as unknown as Record<string, number>)[f.key];
    check(d >= f.min && d <= f.max, `${spec.id}.${f.key} default inside its clamp range`);
  }
}

/* SMS direction: Android numeric types and string forms */
check(smsDirection({ type: 1 }).label === "Received" && smsDirection({ type: 1 }).key === "in", "type 1 = Received");
check(smsDirection({ type: 2 }).label === "Sent" && smsDirection({ type: 2 }).key === "out", "type 2 = Sent");
check(smsDirection({ type: 3 }).label === "Draft", "type 3 = Draft");
check(smsDirection({ type: "inbox" }).key === "in" && smsDirection({ type: "sent" }).key === "out", "string types accepted");
check(smsDirection({}).label === "SMS" && smsDirection({ type: 99 }).key === "other", "unknown type -> plain SMS badge");

/* SMS search + filter */
const smsEvents = [
  ev("1", "2026-12-27T10:00:00Z", { address: "+234 801 234 5678", body: "Your code is 1234", type: 1 }),
  ev("2", "2026-12-27T09:00:00Z", { address: "MTN", text: "Data bundle renewed", sender: "MTN", type: 1 }),
  ev("3", "2026-12-27T08:00:00Z", { address: "+2348012345678", body: "See you at 5", type: 2 }),
];
check(smsMatches(smsEvents[0].payload, "code"), "SMS search hits body");
check(smsMatches(smsEvents[1].payload, "mtn"), "SMS search hits address/sender, case-insensitive");
check(smsMatches(smsEvents[0].payload, "801234"), "SMS search matches phone digits loosely");
check(!smsMatches(smsEvents[0].payload, "bundle"), "SMS search misses unrelated text");
check(filterSms(smsEvents, "", "all").length === 3, "SMS filter all keeps everything");
check(filterSms(smsEvents, "", "in").length === 2, "SMS filter Received");
check(filterSms(smsEvents, "", "out").length === 1, "SMS filter Sent");
check(filterSms(smsEvents, "801", "out").length === 1, "SMS search + direction combine");

check(
  smsTimeMs(ev("9", "2026-12-27T00:00:00Z", { dateMs: 123 })) === 123 &&
    smsTimeMs(ev("9", "2026-12-27T00:00:00Z", {})) === Date.parse("2026-12-27T00:00:00Z"),
  "SMS time prefers payload dateMs (backfill) over capture time",
);

/* contacts: latest per contactId, order-independent, removed flagged */
const contactEvents = [
  ev("c3", "2026-12-20T00:00:00Z", { contactId: 7, name: "Ada Old", phones: ["111"] }),
  ev("c1", "2026-12-27T00:00:00Z", { contactId: 7, name: "Ada New", phones: ["222"], emails: ["ada@example.com"] }),
  ev("c2", "2026-12-26T00:00:00Z", { contactId: 8, name: "Bola", phones: ["333"], removed: true }),
  ev("c4", "2026-12-25T00:00:00Z", { lookupKey: "lk-9", name: "Chidi", phones: ["444"] }),
  ev("c5", "2026-12-24T00:00:00Z", { name: "No Id", phones: ["555"] }),
];
const contacts = latestContacts(contactEvents);
check(contacts.length === 4, "contacts dedupe to one row per contact");
const ada = contacts.find((c) => c.name.startsWith("Ada"));
check(ada?.name === "Ada New" && ada.phones[0] === "222", "newest contact event wins even when older loads after");
check(contacts.find((c) => c.name === "Bola")?.removed === true, "removed contact flagged, not dropped");
check(contacts[0].name === "Ada New", "contacts sorted by name");
const adaRow = contacts[0];
check(contactMatches(adaRow, "ada@"), "contact search hits email");
check(contactMatches(adaRow, "222"), "contact search hits phone");
check(!contactMatches(adaRow, "bola"), "contact search misses others");
const removedLater = latestContacts([
  ev("r1", "2026-12-27T00:00:00Z", { contactId: 1, name: "Gone", removed: true }),
  ev("r2", "2026-12-20T00:00:00Z", { contactId: 1, name: "Gone", phones: ["1"] }),
]);
check(removedLater.length === 1 && removedLater[0].removed, "later removal beats older live copy");

/* calendar: latest per eventId, begin order, upcoming/past split */
const now = Date.parse("2026-12-27T12:00:00Z");
const calEvents = [
  ev("e2", "2026-12-26T00:00:00Z", { eventId: 2, title: "Dentist", beginMs: now + 86400000 }),
  ev("e1old", "2026-12-20T00:00:00Z", { eventId: 1, title: "Party (old time)", beginMs: now + 3600000 }),
  ev("e1", "2026-12-27T00:00:00Z", { eventId: 1, title: "Party", beginMs: now + 7200000, location: "Lekki" }),
  ev("e3", "2026-12-27T00:00:00Z", { eventId: 3, title: "Flight", beginMs: now - 86400000 }),
  ev("e4", "2026-12-27T00:00:00Z", { eventId: 4, title: "Cancelled", beginMs: now + 1000, removed: true }),
];
const cal = latestCalendar(calEvents);
check(cal.length === 4, "calendar dedupes to one row per event");
check(cal.find((r) => r.title.startsWith("Party"))?.beginMs === now + 7200000, "newest calendar event wins");
check(cal[0].title === "Flight", "calendar sorted by begin time");
const { upcoming, past } = splitCalendar(cal.filter((r) => !r.removed), now);
check(upcoming.map((r) => r.title).join(",") === "Party,Dentist", "upcoming soonest first");
check(past.length === 1 && past[0].title === "Flight", "past separated");
check(cal.find((r) => r.title === "Cancelled")?.removed === true, "removed calendar event flagged");
check(calendarMatches(cal.find((r) => r.title === "Party")!, "lekki"), "calendar search hits location");

/* installed apps: newest snapshot only, system filter, search */
const appEvents = [
  ev("a1", "2026-12-20T00:00:00Z", {
    apps: [{ name: "OldApp", package: "com.old", system: false }],
  }),
  ev("a2", "2026-12-27T00:00:00Z", {
    apps: [
      { name: "WhatsApp", package: "com.whatsapp", versionName: "2.1", system: false },
      { name: "Settings", package: "com.android.settings", system: true },
    ],
  }),
  ev("a3", "2026-12-28T00:00:00Z", { hash: "no-apps-here" }),
];
const snapshot = latestInstalledApps(appEvents);
check(snapshot?.apps.length === 2, "newest snapshot wins; non-snapshot event skipped");
check(snapshot?.capturedAt === "2026-12-27T00:00:00Z", "snapshot time reported");
check(filterInstalledApps(snapshot!.apps, "", false).length === 1, "system apps hidden by default filter");
check(filterInstalledApps(snapshot!.apps, "", true).length === 2, "system toggle shows system apps");
check(filterInstalledApps(snapshot!.apps, "whats", false).length === 1, "installed search hits name");
check(filterInstalledApps(snapshot!.apps, "android.settings", true).length === 1, "installed search hits package");
check(latestInstalledApps([]) === null, "no snapshots -> null");
check(
  latestInstalledApps([ev("x", "2026-12-27T00:00:00Z", { apps: [] })])?.apps.length === 0,
  "empty snapshot is a real snapshot",
);

/* paging merge: dedupe by id, newest first */
const merged = mergeDataEvents(
  [ev("2", "2026-12-27T09:00:00Z", {}), ev("1", "2026-12-27T08:00:00Z", {})],
  [ev("3", "2026-12-27T10:00:00Z", {}), ev("2", "2026-12-27T09:00:00Z", {})],
);
check(merged.map((e) => e.id).join(",") === "3,2,1", "merge dedupes and sorts newest first");

/* device info: flat, nested, absent */
const flatInfo = deviceInfoOf({
  storageFreeBytes: 12 * 1024 ** 3,
  storageTotalBytes: 64 * 1024 ** 3,
  networkType: "4G",
  carrier: "MTN",
});
check(
  flatInfo.storageFreeBytes === 12 * 1024 ** 3 && flatInfo.networkType === "4G" && flatInfo.carrier === "MTN",
  "flat device-info fields",
);
const nestedInfo = deviceInfoOf({
  storage: { freeBytes: 1024, totalBytes: 2048 },
  network: { type: "wifi", carrier: "Airtel" },
});
check(
  nestedInfo.storageFreeBytes === 1024 && nestedInfo.storageTotalBytes === 2048 && nestedInfo.carrier === "Airtel",
  "nested storage/network fields",
);
check(Object.keys(deviceInfoOf({ permissions: {} })).length === 0, "older status payload -> no device info");
check(Object.keys(deviceInfoOf(null)).length === 0, "null payload -> empty device info");
check(formatBytes(12.4 * 1024 ** 3) === "12.4 GB", "formatBytes GB");
check(formatBytes(512 * 1024 ** 2) === "512 MB", "formatBytes MB");
check(formatBytes(900) === "900 B", "formatBytes bytes");

console.log(
  "\n" + (failed ? `=== DEVICE DATA UNIT FAILED (${failed}) ===` : "=== DEVICE DATA UNIT PASSED ==="),
);
if (failed) process.exit(1);
