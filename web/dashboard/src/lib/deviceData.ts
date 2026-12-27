// Pure helpers for the SMS / contacts / calendar / installed-apps captures and
// their remote-config sections. Kept free of React/api imports so the unit
// tests in e2e/device-data.test.ts can run them straight under node.
//
// Contract (shared with the child + server workers):
//   config sections inside captureSettings:
//     sms      { captureSms=true, backfillLimit=5000 (0..50000),
//                reconcileIntervalMin=60 (5..1440) }
//     contacts { captureContacts=true, syncIntervalMin=360 (15..10080) }
//     calendar { captureCalendar=true, syncIntervalMin=360 (15..10080),
//                pastDays=30 (0..365), futureDays=90 (0..730) }
//     apps     { captureInstalledApps=true, syncIntervalMin=1440 (60..10080) }
//   events:
//     SMS            kind=message  source=sms
//                    { address, body, text, sender, type, threadId, providerId, dateMs }
//     contacts       kind=contact  source=contacts
//                    { contactId, lookupKey, name, phones[], emails[], removed, hash }
//     calendar       kind=calendar source=calendar
//                    { eventId, calendarId, calendarName, title, description,
//                      location, beginMs, endMs, allDay, removed, hash }
//     installed apps kind=apps     source=installed
//                    { apps: [{ name, package, versionName, versionCode,
//                               firstInstallMs, lastUpdateMs, system }], hash }

/* ---------------------------------------------------------- config sections */

export interface SmsSection {
  captureSms: boolean;
  backfillLimit: number;
  reconcileIntervalMin: number;
}
export interface ContactsSection {
  captureContacts: boolean;
  syncIntervalMin: number;
}
export interface CalendarSection {
  captureCalendar: boolean;
  syncIntervalMin: number;
  pastDays: number;
  futureDays: number;
}
export interface AppsSection {
  captureInstalledApps: boolean;
  syncIntervalMin: number;
}

export interface CaptureSections {
  sms: SmsSection;
  contacts: ContactsSection;
  calendar: CalendarSection;
  apps: AppsSection;
}

/** Defaults are all ON, matching the child/server contract. */
export const DEFAULT_CAPTURE_SECTIONS: CaptureSections = {
  sms: { captureSms: true, backfillLimit: 5000, reconcileIntervalMin: 60 },
  contacts: { captureContacts: true, syncIntervalMin: 360 },
  calendar: { captureCalendar: true, syncIntervalMin: 360, pastDays: 30, futureDays: 90 },
  apps: { captureInstalledApps: true, syncIntervalMin: 1440 },
};

export type CaptureSectionId = keyof CaptureSections;

export interface CaptureSectionField {
  key: string;
  label: string;
  sub: string;
  min: number;
  max: number;
}

export interface CaptureSectionSpec {
  id: CaptureSectionId;
  label: string;
  sub: string;
  toggleKey: string;
  toggleLabel: string;
  fields: CaptureSectionField[];
}

/** What the RemotePanel renders, in order. Clamps here are the contract clamps. */
export const CAPTURE_SECTION_SPECS: CaptureSectionSpec[] = [
  {
    id: "sms",
    label: "Text messages (SMS)",
    sub: "Messages in the phone's SMS inbox and sent box",
    toggleKey: "captureSms",
    toggleLabel: "Capture SMS",
    fields: [
      {
        key: "backfillLimit",
        label: "Backfill up to (messages)",
        sub: "Older messages collected when SMS capture first runs",
        min: 0,
        max: 50000,
      },
      {
        key: "reconcileIntervalMin",
        label: "Re-check every (minutes)",
        sub: "How often the phone re-reads the SMS store for anything missed",
        min: 5,
        max: 1440,
      },
    ],
  },
  {
    id: "contacts",
    label: "Contacts",
    sub: "Names, phone numbers and email addresses",
    toggleKey: "captureContacts",
    toggleLabel: "Capture contacts",
    fields: [
      {
        key: "syncIntervalMin",
        label: "Sync every (minutes)",
        sub: "How often the phone checks contacts for changes",
        min: 15,
        max: 10080,
      },
    ],
  },
  {
    id: "calendar",
    label: "Calendar",
    sub: "Events from the phone's calendars",
    toggleKey: "captureCalendar",
    toggleLabel: "Capture calendar",
    fields: [
      {
        key: "syncIntervalMin",
        label: "Sync every (minutes)",
        sub: "How often the phone checks the calendar for changes",
        min: 15,
        max: 10080,
      },
      {
        key: "pastDays",
        label: "Include past (days)",
        sub: "How far back events are collected",
        min: 0,
        max: 365,
      },
      {
        key: "futureDays",
        label: "Include future (days)",
        sub: "How far ahead events are collected",
        min: 0,
        max: 730,
      },
    ],
  },
  {
    id: "apps",
    label: "Installed apps",
    sub: "The list of apps installed on the phone",
    toggleKey: "captureInstalledApps",
    toggleLabel: "Capture installed apps",
    fields: [
      {
        key: "syncIntervalMin",
        label: "Sync every (minutes)",
        sub: "How often the phone re-reads the installed-app list",
        min: 60,
        max: 10080,
      },
    ],
  },
];

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Round + clamp a numeric config value; non-numbers fall back. */
export function clampConfigInt(v: unknown, fallback: number, min: number, max: number): number {
  return typeof v === "number" && Number.isFinite(v)
    ? Math.min(max, Math.max(min, Math.round(v)))
    : fallback;
}

function sectionOf<S extends object>(
  config: Record<string, unknown> | null | undefined,
  spec: CaptureSectionSpec,
  defaults: S,
): S {
  const raw = config && isObj(config[spec.id]) ? (config[spec.id] as Record<string, unknown>) : {};
  const out: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
  if (typeof raw[spec.toggleKey] === "boolean") out[spec.toggleKey] = raw[spec.toggleKey];
  for (const f of spec.fields) {
    out[f.key] = clampConfigInt(raw[f.key], (defaults as Record<string, number>)[f.key], f.min, f.max);
  }
  return out as S;
}

/**
 * The four capture sections as the panel should show them: contract defaults
 * (all ON) filling anything the loaded config doesn't carry yet, numbers
 * clamped to the contract ranges. A config saved before these sections
 * existed therefore shows them ON, which is what the phone does with it.
 */
export function captureSectionsOf(
  config: Record<string, unknown> | null | undefined,
): CaptureSections {
  const byId = Object.fromEntries(CAPTURE_SECTION_SPECS.map((s) => [s.id, s])) as Record<
    CaptureSectionId,
    CaptureSectionSpec
  >;
  return {
    sms: sectionOf(config, byId.sms, DEFAULT_CAPTURE_SECTIONS.sms),
    contacts: sectionOf(config, byId.contacts, DEFAULT_CAPTURE_SECTIONS.contacts),
    calendar: sectionOf(config, byId.calendar, DEFAULT_CAPTURE_SECTIONS.calendar),
    apps: sectionOf(config, byId.apps, DEFAULT_CAPTURE_SECTIONS.apps),
  };
}

/**
 * Write one section back into the config, preserving any unknown keys already
 * in that section (and everywhere else in the config), with the known numbers
 * clamped. The full merged section is written, so a first save materialises
 * the defaults the panel was showing instead of saving a partial section.
 */
export function withCaptureSection(
  config: Record<string, unknown>,
  id: CaptureSectionId,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const spec = CAPTURE_SECTION_SPECS.find((s) => s.id === id) as CaptureSectionSpec;
  const current = captureSectionsOf(config)[id] as unknown as Record<string, unknown>;
  const raw = isObj(config[id]) ? (config[id] as Record<string, unknown>) : {};
  const next: Record<string, unknown> = { ...raw, ...current, ...patch };
  if (typeof next[spec.toggleKey] !== "boolean") next[spec.toggleKey] = current[spec.toggleKey];
  for (const f of spec.fields) {
    next[f.key] = clampConfigInt(next[f.key], current[f.key] as number, f.min, f.max);
  }
  return { ...config, [id]: next };
}

/* ------------------------------------------------------------------- events */

export interface DataEvent<P> {
  id: string;
  capturedAt: string;
  receivedAt?: string;
  payload: P;
}

/** Newest first: captured time, then received time, then id (server order). */
function eventTime(e: { capturedAt: string; receivedAt?: string }): number {
  const t = new Date(e.capturedAt).getTime();
  return Number.isFinite(t) ? t : 0;
}

export function compareEventsDesc<P>(a: DataEvent<P>, b: DataEvent<P>): number {
  const dt = eventTime(b) - eventTime(a);
  if (dt !== 0) return dt;
  const ra = a.receivedAt ?? "";
  const rb = b.receivedAt ?? "";
  if (ra !== rb) return ra < rb ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** Union two event lists by id, newest first (poll + load-older merge). */
export function mergeDataEvents<E extends DataEvent<unknown>>(prev: E[], incoming: E[]): E[] {
  const byId = new Map(prev.map((e) => [e.id, e]));
  for (const e of incoming) byId.set(e.id, e);
  return [...byId.values()].sort(compareEventsDesc);
}

/**
 * Latest event per key, whatever order the events arrive in. The first event
 * seen for a key only wins while it is still the newest; an older copy loaded
 * later (load-older paging) never overwrites a newer state.
 */
function latestPerKey<P>(
  events: DataEvent<P>[],
  keyOf: (e: DataEvent<P>) => string,
): Map<string, DataEvent<P>> {
  const latest = new Map<string, DataEvent<P>>();
  for (const e of events) {
    const key = keyOf(e);
    const held = latest.get(key);
    if (!held || compareEventsDesc(e, held) < 0) latest.set(key, e);
  }
  return latest;
}

const cleanList = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim())
    : [];

const cleanStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const cleanNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/* ---------------------------------------------------------------------- SMS */

export interface SmsPayloadLike {
  address?: unknown;
  body?: unknown;
  text?: unknown;
  sender?: unknown;
  type?: unknown;
  threadId?: unknown;
  providerId?: unknown;
  dateMs?: unknown;
}

export function smsText(p: SmsPayloadLike): string {
  return cleanStr(p.body) || cleanStr(p.text);
}

export function smsAddress(p: SmsPayloadLike): string {
  return cleanStr(p.address) || cleanStr(p.sender);
}

export type SmsDirectionKey = "in" | "out" | "other";

/**
 * Direction from the payload `type`. Android's SMS provider numbers them
 * (1 inbox, 2 sent, 3 draft, 4 outbox, 5 failed, 6 queued); string forms
 * ("inbox"/"sent"/"in"/"out"/…) are accepted too, since the contract doesn't
 * pin the representation down.
 */
export function smsDirection(p: SmsPayloadLike): { key: SmsDirectionKey; label: string } {
  const t = p.type;
  if (typeof t === "number") {
    switch (t) {
      case 1:
        return { key: "in", label: "Received" };
      case 2:
        return { key: "out", label: "Sent" };
      case 3:
        return { key: "other", label: "Draft" };
      case 4:
        return { key: "other", label: "Outbox" };
      case 5:
        return { key: "other", label: "Failed" };
      case 6:
        return { key: "other", label: "Queued" };
      default:
        return { key: "other", label: "SMS" };
    }
  }
  const s = cleanStr(t).toLowerCase();
  if (["in", "inbox", "received", "incoming", "1"].includes(s)) return { key: "in", label: "Received" };
  if (["out", "sent", "outgoing", "2"].includes(s)) return { key: "out", label: "Sent" };
  if (s === "draft" || s === "3") return { key: "other", label: "Draft" };
  if (s === "outbox" || s === "4") return { key: "other", label: "Outbox" };
  if (s === "failed" || s === "5") return { key: "other", label: "Failed" };
  if (s === "queued" || s === "6") return { key: "other", label: "Queued" };
  return { key: "other", label: "SMS" };
}

/** Search over address/sender and body/text; phone digits match loosely. */
export function smsMatches(p: SmsPayloadLike, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const address = smsAddress(p);
  if (address.toLowerCase().includes(q) || smsText(p).toLowerCase().includes(q)) return true;
  const digits = q.replace(/\D/g, "");
  return digits.length >= 3 && address.replace(/\D/g, "").includes(digits);
}

/** Message time: the SMS store's own date when present, else capture time.
 *  Backfilled messages all share a capture time, so the list sorts by this. */
export function smsTimeMs(e: DataEvent<SmsPayloadLike>): number {
  const d = cleanNum(e.payload.dateMs);
  return d !== undefined && d > 0 ? d : eventTime(e);
}

export function filterSms<P extends SmsPayloadLike>(
  events: DataEvent<P>[],
  query: string,
  direction: SmsDirectionKey | "all",
): DataEvent<P>[] {
  return events.filter(
    (e) =>
      (direction === "all" || smsDirection(e.payload).key === direction) &&
      smsMatches(e.payload, query),
  );
}

/* ----------------------------------------------------------------- contacts */

export interface ContactPayloadLike {
  contactId?: unknown;
  lookupKey?: unknown;
  name?: unknown;
  phones?: unknown;
  emails?: unknown;
  removed?: unknown;
  hash?: unknown;
}

export interface ContactRow {
  key: string;
  name: string;
  phones: string[];
  emails: string[];
  removed: boolean;
  /** capturedAt of the newest event for this contact. */
  updatedAt: string;
}

/**
 * Current state of the address book: the newest event per contactId (falling
 * back to lookupKey, then the event id, so a payload missing both still shows
 * once). Removed contacts stay in the result flagged `removed` — the view
 * hides them unless asked, it never silently drops the information.
 */
export function latestContacts(events: DataEvent<ContactPayloadLike>[]): ContactRow[] {
  const latest = latestPerKey(events, (e) => {
    const id = e.payload.contactId;
    if (typeof id === "string" && id) return `id:${id}`;
    if (typeof id === "number" && Number.isFinite(id)) return `id:${id}`;
    const lookup = cleanStr(e.payload.lookupKey);
    return lookup ? `lookup:${lookup}` : `event:${e.id}`;
  });
  return [...latest.entries()]
    .map(([key, e]) => ({
      key,
      name: cleanStr(e.payload.name),
      phones: cleanList(e.payload.phones),
      emails: cleanList(e.payload.emails),
      removed: e.payload.removed === true,
      updatedAt: e.capturedAt,
    }))
    .sort((a, b) => {
      const an = (a.name || a.phones[0] || "").toLowerCase();
      const bn = (b.name || b.phones[0] || "").toLowerCase();
      return an < bn ? -1 : an > bn ? 1 : 0;
    });
}

export function contactMatches(row: ContactRow, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (row.name.toLowerCase().includes(q)) return true;
  if (row.emails.some((e) => e.toLowerCase().includes(q))) return true;
  if (row.phones.some((p) => p.toLowerCase().includes(q))) return true;
  const digits = q.replace(/\D/g, "");
  return digits.length >= 3 && row.phones.some((p) => p.replace(/\D/g, "").includes(digits));
}

/* ----------------------------------------------------------------- calendar */

export interface CalendarPayloadLike {
  eventId?: unknown;
  calendarId?: unknown;
  calendarName?: unknown;
  title?: unknown;
  description?: unknown;
  location?: unknown;
  beginMs?: unknown;
  endMs?: unknown;
  allDay?: unknown;
  removed?: unknown;
  hash?: unknown;
}

export interface CalendarRow {
  key: string;
  title: string;
  description: string;
  location: string;
  calendarName: string;
  beginMs: number;
  endMs?: number;
  allDay: boolean;
  removed: boolean;
  updatedAt: string;
}

/** Newest event per eventId, sorted by begin time (earliest first). */
export function latestCalendar(events: DataEvent<CalendarPayloadLike>[]): CalendarRow[] {
  const latest = latestPerKey(events, (e) => {
    const id = e.payload.eventId;
    if (typeof id === "string" && id) return `id:${id}`;
    if (typeof id === "number" && Number.isFinite(id)) return `id:${id}`;
    // No id: fall back to title+begin so repeat syncs of the same event fold.
    return `fallback:${cleanStr(e.payload.title)}|${cleanNum(e.payload.beginMs) ?? ""}`;
  });
  return [...latest.entries()]
    .map(([key, e]) => ({
      key,
      title: cleanStr(e.payload.title),
      description: cleanStr(e.payload.description),
      location: cleanStr(e.payload.location),
      calendarName: cleanStr(e.payload.calendarName),
      beginMs: cleanNum(e.payload.beginMs) ?? eventTime(e),
      endMs: cleanNum(e.payload.endMs),
      allDay: e.payload.allDay === true,
      removed: e.payload.removed === true,
      updatedAt: e.capturedAt,
    }))
    .sort((a, b) => a.beginMs - b.beginMs);
}

/** Upcoming soonest-first, past most-recent-first. */
export function splitCalendar(
  rows: CalendarRow[],
  nowMs: number,
): { upcoming: CalendarRow[]; past: CalendarRow[] } {
  const upcoming = rows.filter((r) => r.beginMs >= nowMs).sort((a, b) => a.beginMs - b.beginMs);
  const past = rows.filter((r) => r.beginMs < nowMs).sort((a, b) => b.beginMs - a.beginMs);
  return { upcoming, past };
}

export function calendarMatches(row: CalendarRow, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [row.title, row.description, row.location, row.calendarName].some((s) =>
    s.toLowerCase().includes(q),
  );
}

/* ------------------------------------------------------------ installed apps */

export interface InstalledAppLike {
  name?: unknown;
  package?: unknown;
  versionName?: unknown;
  versionCode?: unknown;
  firstInstallMs?: unknown;
  lastUpdateMs?: unknown;
  system?: unknown;
}

export interface InstalledAppsPayloadLike {
  apps?: unknown;
  hash?: unknown;
}

export interface InstalledAppRow {
  name: string;
  packageName: string;
  versionName: string;
  versionCode?: number;
  firstInstallMs?: number;
  lastUpdateMs?: number;
  system: boolean;
}

/**
 * The newest snapshot only — installed apps are a state, not a history, so an
 * older snapshot never merges into it. An event whose payload has no apps
 * array is not a snapshot and is skipped; an empty array is a real (empty)
 * snapshot and wins if it is newest.
 */
export function latestInstalledApps(
  events: DataEvent<InstalledAppsPayloadLike>[],
): { apps: InstalledAppRow[]; capturedAt: string } | null {
  const snapshots = events.filter((e) => Array.isArray(e.payload.apps));
  if (snapshots.length === 0) return null;
  const newest = [...snapshots].sort(compareEventsDesc)[0];
  const apps = (newest.payload.apps as InstalledAppLike[])
    .filter((a) => a && typeof a === "object")
    .map((a) => ({
      name: cleanStr(a.name),
      packageName: cleanStr(a.package),
      versionName: cleanStr(a.versionName),
      versionCode: cleanNum(a.versionCode),
      firstInstallMs: cleanNum(a.firstInstallMs),
      lastUpdateMs: cleanNum(a.lastUpdateMs),
      system: a.system === true,
    }))
    .sort((a, b) => {
      const an = (a.name || a.packageName).toLowerCase();
      const bn = (b.name || b.packageName).toLowerCase();
      return an < bn ? -1 : an > bn ? 1 : 0;
    });
  return { apps, capturedAt: newest.capturedAt };
}

export function filterInstalledApps(
  apps: InstalledAppRow[],
  query: string,
  showSystem: boolean,
): InstalledAppRow[] {
  const q = query.trim().toLowerCase();
  return apps.filter(
    (a) =>
      (showSystem || !a.system) &&
      (!q || a.name.toLowerCase().includes(q) || a.packageName.toLowerCase().includes(q)),
  );
}

/* --------------------------------------------------------------- device info */

export interface DeviceInfo {
  storageFreeBytes?: number;
  storageTotalBytes?: number;
  networkType?: string;
  carrier?: string;
}

function numField(source: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = source[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      // A *Gb/*GB field is gigabytes, everything else is bytes.
      return /gb$/i.test(k) ? v * 1024 ** 3 : v;
    }
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
      const n = Number(v);
      if (n >= 0) return /gb$/i.test(k) ? n * 1024 ** 3 : n;
    }
  }
  return undefined;
}

function strField(source: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = source[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

/**
 * Storage / network / carrier from a status payload, tolerating flat fields
 * and nested storage/network/deviceInfo objects. Absent fields stay absent so
 * older phones render exactly as before.
 */
export function deviceInfoOf(payload: unknown): DeviceInfo {
  if (!payload || typeof payload !== "object") return {};
  const p = payload as Record<string, unknown>;
  const nested = (k: string): Record<string, unknown> => (isObj(p[k]) ? (p[k] as Record<string, unknown>) : {});
  const info = nested("deviceInfo");
  const storage = { ...nested("storage"), ...nested("deviceStorage") };
  const network = nested("network");

  const storageFreeBytes =
    numField(p, ["storageFreeBytes", "storageFree", "freeStorageBytes", "storageAvailableBytes", "storageFreeGb"]) ??
    numField(info, ["storageFreeBytes", "storageFree", "storageFreeGb"]) ??
    numField(storage, ["freeBytes", "availableBytes", "free", "available", "freeGb"]);
  const storageTotalBytes =
    numField(p, ["storageTotalBytes", "storageTotal", "totalStorageBytes", "storageTotalGb"]) ??
    numField(info, ["storageTotalBytes", "storageTotal", "storageTotalGb"]) ??
    numField(storage, ["totalBytes", "total", "totalGb"]);
  const networkType =
    strField(p, ["networkType", "network"]) ??
    strField(info, ["networkType"]) ??
    strField(network, ["type", "networkType"]);
  const carrier =
    strField(p, ["carrier", "carrierName", "operator", "operatorName", "simOperatorName"]) ??
    strField(info, ["carrier", "carrierName"]) ??
    strField(network, ["carrier", "carrierName", "operator"]);

  const out: DeviceInfo = {};
  if (storageFreeBytes !== undefined) out.storageFreeBytes = storageFreeBytes;
  if (storageTotalBytes !== undefined) out.storageTotalBytes = storageTotalBytes;
  if (networkType) out.networkType = networkType;
  if (carrier) out.carrier = carrier;
  return out;
}

/** "12.4 GB" / "512 MB" / "900 B" — one decimal, trailing .0 dropped. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  const text = u === 0 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, "");
  return `${text} ${units[u]}`;
}
