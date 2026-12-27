// Per-device remote config (the extended captureSettings the child reads from
// GET /v1/rules) and the child OTA update manifest contract.
//
// Storage: the full config JSON lives in the existing devices.capture_settings
// column. That is migration-safe both ways — a pre-existing flat settings row
// parses into the extended shape with defaults filling the new sections (the
// stored media values are preserved), and an older server/child reading a new
// row still sees the legacy flat media fields mirrored at the top level and
// ignores the nested sections. No column migration, no second source of truth
// that could diverge from the flat fields on rollback.
//
// The Worker (workers/api/src/index.ts) carries an identical copy of this
// logic; keep the two in sync.

export interface RemoteConfig {
  version: number;
  notifications: {
    filteringEnabled: boolean;
    allApps: boolean;
    apps: string[];
    captureSummaries: boolean;
    captureGeneric: boolean;
    dedupWindowMs: number;
  };
  reader: { apps: string[] };
  media: {
    capturePhotos: boolean;
    captureVoice: boolean;
    captureVideo: boolean;
    captureCalls: boolean;
    captureDocuments: boolean;
    limitMediaSize: boolean;
    maxMediaMb: number;
    mediaWifiOnly: boolean;
  };
  location: { intervalSec: number };
  upload: { batchSize: number; retryBaseSec: number };
  watchdog: { alertAfterMin: number };
  sms: { captureSms: boolean; backfillLimit: number; reconcileIntervalMin: number };
  contacts: { captureContacts: boolean; syncIntervalMin: number };
  calendar: { captureCalendar: boolean; syncIntervalMin: number; pastDays: number; futureDays: number };
  apps: { captureInstalledApps: boolean; syncIntervalMin: number };
  features: {
    notifications: boolean;
    chatReader: boolean;
    media: boolean;
    location: boolean;
    usage: boolean;
    calls: boolean;
  };
  // Dashboard-only hide rules for Alerts. Capture/upload are unaffected:
  // the phone keeps sending everything; matching alerts are only hidden in
  // the dashboard view. Stored here so rules survive browser/device change.
  hiddenNotifications: { id: string; app: string; pattern: string }[];
  // Legacy flat mirror of `media`, for child versions that predate the nested
  // config. Always kept in sync with `media` by finalize() below.
  mediaWifiOnly: boolean;
  capturePhotos: boolean;
  captureVoice: boolean;
  captureVideo: boolean;
  captureCalls: boolean;
  captureDocuments: boolean;
  limitMediaSize: boolean;
  maxMediaMb: number;
}

// The largest media file stored no matter what the parent sets (matches
// MEDIA_HARD_CAP_MB in packages/shared).
const MEDIA_HARD_CAP_MB = 100;

export function defaultRemoteConfig(): RemoteConfig {
  return finalize({
    // 0 = no config pushed yet; the child applies these defaults. The first
    // parent PUT bumps it to 1.
    version: 0,
    notifications: {
      filteringEnabled: false,
      allApps: true,
      apps: [],
      captureSummaries: true,
      captureGeneric: true,
      dedupWindowMs: 2000,
    },
    reader: { apps: [] },
    media: {
      capturePhotos: true,
      captureVoice: true,
      captureVideo: true,
      captureCalls: true,
      captureDocuments: true,
      limitMediaSize: true,
      maxMediaMb: 20,
      mediaWifiOnly: true,
    },
    location: { intervalSec: 60 },
    // batchSize is capped at 200 because POST /v1/events/batch accepts at
    // most 200 events; a larger config value would make every upload fail.
    upload: { batchSize: 100, retryBaseSec: 30 },
    watchdog: { alertAfterMin: 30 },
    // SMS / contacts / calendar / installed-apps capture: all ON by default;
    // each section toggle is authoritative for its kind.
    sms: { captureSms: true, backfillLimit: 5000, reconcileIntervalMin: 60 },
    contacts: { captureContacts: true, syncIntervalMin: 360 },
    calendar: { captureCalendar: true, syncIntervalMin: 360, pastDays: 30, futureDays: 90 },
    apps: { captureInstalledApps: true, syncIntervalMin: 1440 },
    features: {
      notifications: true,
      chatReader: true,
      media: true,
      location: true,
      usage: true,
      calls: true,
    },
    hiddenNotifications: [],
    mediaWifiOnly: true,
    capturePhotos: true,
    captureVoice: true,
    captureVideo: true,
    captureCalls: true,
    captureDocuments: true,
    limitMediaSize: true,
    maxMediaMb: 20,
  });
}

/** Mirror `media` into the legacy flat fields (nested wins) and return cfg. */
function finalize(cfg: RemoteConfig): RemoteConfig {
  cfg.mediaWifiOnly = cfg.media.mediaWifiOnly;
  cfg.capturePhotos = cfg.media.capturePhotos;
  cfg.captureVoice = cfg.media.captureVoice;
  cfg.captureVideo = cfg.media.captureVideo;
  cfg.captureCalls = cfg.media.captureCalls;
  cfg.captureDocuments = cfg.media.captureDocuments;
  cfg.limitMediaSize = cfg.media.limitMediaSize;
  cfg.maxMediaMb = cfg.media.maxMediaMb;
  return cfg;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);
const clampInt = (v: unknown, fallback: number, min: number, max: number): number =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.min(max, Math.max(min, Math.round(v)))
    : fallback;
function appList(v: unknown, fallback: string[]): string[] {
  if (!Array.isArray(v)) return [...fallback];
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== "string") continue;
    const s = x.trim().slice(0, 200);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 200) break;
  }
  return out;
}

/**
 * Parse stored config JSON (or an update object) over `base`: fields present
 * and valid in the input win, everything else keeps the base value. Legacy
 * flat media fields are applied first, then the nested `media` section, so a
 * row written by an old server (flat only) and a row written by a new one
 * (nested + mirrored flat) both parse to the same media values.
 */
export function parseRemoteConfig(
  raw: string | unknown | null | undefined,
  base: RemoteConfig = defaultRemoteConfig(),
): RemoteConfig {
  let v: unknown = raw;
  if (typeof raw === "string") {
    if (!raw) return finalize(structuredClone(base));
    try {
      v = JSON.parse(raw);
    } catch {
      return finalize(structuredClone(base));
    }
  }
  if (!isObj(v)) return finalize(structuredClone(base));
  const cfg = structuredClone(base);

  if (typeof v.version === "number" && Number.isInteger(v.version) && v.version >= 0) {
    cfg.version = Math.min(v.version, 2_147_483_647);
  }
  // Legacy flat media fields.
  cfg.media.mediaWifiOnly = bool(v.mediaWifiOnly, cfg.media.mediaWifiOnly);
  cfg.media.capturePhotos = bool(v.capturePhotos, cfg.media.capturePhotos);
  cfg.media.captureVoice = bool(v.captureVoice, cfg.media.captureVoice);
  cfg.media.captureVideo = bool(v.captureVideo, cfg.media.captureVideo);
  cfg.media.captureCalls = bool(v.captureCalls, cfg.media.captureCalls);
  cfg.media.captureDocuments = bool(v.captureDocuments, cfg.media.captureDocuments);
  cfg.media.limitMediaSize = bool(v.limitMediaSize, cfg.media.limitMediaSize);
  cfg.media.maxMediaMb = clampInt(v.maxMediaMb, cfg.media.maxMediaMb, 1, MEDIA_HARD_CAP_MB);

  const n = isObj(v.notifications) ? v.notifications : {};
  cfg.notifications.filteringEnabled = bool(n.filteringEnabled, cfg.notifications.filteringEnabled);
  cfg.notifications.allApps = bool(n.allApps, cfg.notifications.allApps);
  cfg.notifications.apps = appList(n.apps, cfg.notifications.apps);
  cfg.notifications.captureSummaries = bool(n.captureSummaries, cfg.notifications.captureSummaries);
  cfg.notifications.captureGeneric = bool(n.captureGeneric, cfg.notifications.captureGeneric);
  cfg.notifications.dedupWindowMs = clampInt(n.dedupWindowMs, cfg.notifications.dedupWindowMs, 0, 60_000);

  const r = isObj(v.reader) ? v.reader : {};
  cfg.reader.apps = appList(r.apps, cfg.reader.apps);

  const m = isObj(v.media) ? v.media : {};
  cfg.media.capturePhotos = bool(m.capturePhotos, cfg.media.capturePhotos);
  cfg.media.captureVoice = bool(m.captureVoice, cfg.media.captureVoice);
  cfg.media.captureVideo = bool(m.captureVideo, cfg.media.captureVideo);
  cfg.media.captureCalls = bool(m.captureCalls, cfg.media.captureCalls);
  cfg.media.captureDocuments = bool(m.captureDocuments, cfg.media.captureDocuments);
  cfg.media.limitMediaSize = bool(m.limitMediaSize, cfg.media.limitMediaSize);
  cfg.media.maxMediaMb = clampInt(m.maxMediaMb, cfg.media.maxMediaMb, 1, MEDIA_HARD_CAP_MB);
  cfg.media.mediaWifiOnly = bool(m.mediaWifiOnly, cfg.media.mediaWifiOnly);

  const l = isObj(v.location) ? v.location : {};
  cfg.location.intervalSec = clampInt(l.intervalSec, cfg.location.intervalSec, 10, 86_400);

  const u = isObj(v.upload) ? v.upload : {};
  cfg.upload.batchSize = clampInt(u.batchSize, cfg.upload.batchSize, 1, 200);
  cfg.upload.retryBaseSec = clampInt(u.retryBaseSec, cfg.upload.retryBaseSec, 5, 3600);

  const w = isObj(v.watchdog) ? v.watchdog : {};
  cfg.watchdog.alertAfterMin = clampInt(w.alertAfterMin, cfg.watchdog.alertAfterMin, 5, 1440);

  const sms = isObj(v.sms) ? v.sms : {};
  cfg.sms.captureSms = bool(sms.captureSms, cfg.sms.captureSms);
  cfg.sms.backfillLimit = clampInt(sms.backfillLimit, cfg.sms.backfillLimit, 0, 50_000);
  cfg.sms.reconcileIntervalMin = clampInt(sms.reconcileIntervalMin, cfg.sms.reconcileIntervalMin, 5, 1440);

  const ct = isObj(v.contacts) ? v.contacts : {};
  cfg.contacts.captureContacts = bool(ct.captureContacts, cfg.contacts.captureContacts);
  cfg.contacts.syncIntervalMin = clampInt(ct.syncIntervalMin, cfg.contacts.syncIntervalMin, 15, 10_080);

  const cal = isObj(v.calendar) ? v.calendar : {};
  cfg.calendar.captureCalendar = bool(cal.captureCalendar, cfg.calendar.captureCalendar);
  cfg.calendar.syncIntervalMin = clampInt(cal.syncIntervalMin, cfg.calendar.syncIntervalMin, 15, 10_080);
  cfg.calendar.pastDays = clampInt(cal.pastDays, cfg.calendar.pastDays, 0, 365);
  cfg.calendar.futureDays = clampInt(cal.futureDays, cfg.calendar.futureDays, 0, 730);

  const ap = isObj(v.apps) ? v.apps : {};
  cfg.apps.captureInstalledApps = bool(ap.captureInstalledApps, cfg.apps.captureInstalledApps);
  cfg.apps.syncIntervalMin = clampInt(ap.syncIntervalMin, cfg.apps.syncIntervalMin, 60, 10_080);

  const f = isObj(v.features) ? v.features : {};
  cfg.features.notifications = bool(f.notifications, cfg.features.notifications);
  cfg.features.chatReader = bool(f.chatReader, cfg.features.chatReader);
  cfg.features.media = bool(f.media, cfg.features.media);
  cfg.features.location = bool(f.location, cfg.features.location);
  cfg.features.usage = bool(f.usage, cfg.features.usage);
  cfg.features.calls = bool(f.calls, cfg.features.calls);

  if (Array.isArray(v.hiddenNotifications)) {
    cfg.hiddenNotifications = v.hiddenNotifications
      .filter((r): r is Record<string, unknown> => isObj(r))
      .map((r) => ({
        id: typeof r.id === "string" ? r.id.slice(0, 64) : "",
        app: typeof r.app === "string" ? r.app.slice(0, 200) : "",
        pattern: typeof r.pattern === "string" ? r.pattern.slice(0, 500) : "",
      }))
      .filter((r) => r.id && r.pattern)
      .slice(0, 200);
  }

  return finalize(cfg);
}

/**
 * Strict shape check for a parent config PUT: known fields, when present,
 * must have the right type (numbers are clamped by parseRemoteConfig, not
 * rejected for being out of range). Unknown fields are ignored/stripped.
 * The legacy PUT /v1/devices/:id/rules path stays lenient as before.
 */
export function validateRemoteConfigUpdate(v: unknown): boolean {
  if (!isObj(v)) return false;
  const boolFields = (o: Record<string, unknown>, keys: string[]) =>
    keys.every((k) => o[k] === undefined || typeof o[k] === "boolean");
  const numFields = (o: Record<string, unknown>, keys: string[]) =>
    keys.every((k) => o[k] === undefined || (typeof o[k] === "number" && Number.isFinite(o[k])));
  const appsField = (o: Record<string, unknown>) =>
    o.apps === undefined ||
    (Array.isArray(o.apps) && o.apps.length <= 200 && o.apps.every((x) => typeof x === "string" && x.length <= 200));
  const section = (k: string): Record<string, unknown> | null =>
    v[k] === undefined ? {} : isObj(v[k]) ? v[k] : null;

  if (
    v.version !== undefined &&
    !(typeof v.version === "number" && Number.isInteger(v.version) && v.version >= 0 && v.version <= 2_147_483_647)
  ) {
    return false;
  }
  const flatBools = [
    "mediaWifiOnly", "capturePhotos", "captureVoice", "captureVideo",
    "captureCalls", "captureDocuments", "limitMediaSize",
  ];
  if (!boolFields(v, flatBools) || !numFields(v, ["maxMediaMb"])) return false;

  const n = section("notifications");
  if (!n || !boolFields(n, ["filteringEnabled", "allApps", "captureSummaries", "captureGeneric"]) ||
      !numFields(n, ["dedupWindowMs"]) || !appsField(n)) return false;
  const r = section("reader");
  if (!r || !appsField(r)) return false;
  const m = section("media");
  if (!m || !boolFields(m, flatBools) || !numFields(m, ["maxMediaMb"])) return false;
  const l = section("location");
  if (!l || !numFields(l, ["intervalSec"])) return false;
  const u = section("upload");
  if (!u || !numFields(u, ["batchSize", "retryBaseSec"])) return false;
  const w = section("watchdog");
  if (!w || !numFields(w, ["alertAfterMin"])) return false;
  const sms = section("sms");
  if (!sms || !boolFields(sms, ["captureSms"]) ||
      !numFields(sms, ["backfillLimit", "reconcileIntervalMin"])) return false;
  const ct = section("contacts");
  if (!ct || !boolFields(ct, ["captureContacts"]) || !numFields(ct, ["syncIntervalMin"])) return false;
  const cal = section("calendar");
  if (!cal || !boolFields(cal, ["captureCalendar"]) ||
      !numFields(cal, ["syncIntervalMin", "pastDays", "futureDays"])) return false;
  const ap = section("apps");
  if (!ap || !boolFields(ap, ["captureInstalledApps"]) || !numFields(ap, ["syncIntervalMin"])) return false;
  const f = section("features");
  if (!f || !boolFields(f, ["notifications", "chatReader", "media", "location", "usage", "calls"])) return false;
  if (v.hiddenNotifications !== undefined) {
    if (!Array.isArray(v.hiddenNotifications) || v.hiddenNotifications.length > 200) return false;
    for (const r of v.hiddenNotifications) {
      if (!isObj(r)) return false;
      if (typeof r.id !== "string" || !r.id || r.id.length > 64) return false;
      if (typeof r.app !== "string" || r.app.length > 200) return false;
      if (typeof r.pattern !== "string" || !r.pattern || r.pattern.length > 500) return false;
    }
  }
  return true;
}

/**
 * Apply a parent update over the current config and set the version: a
 * supplied version higher than the current one is kept, otherwise the
 * version auto-increments so the child can tell the config changed.
 */
export function applyRemoteConfigUpdate(current: RemoteConfig, update: unknown): RemoteConfig {
  const merged = parseRemoteConfig(update, current);
  // Precedence for UPDATES (not stored-row parsing): explicit flat media
  // fields win over the nested media section. The dashboard Capture panel
  // edits the flat fields; if a payload also carries a stale nested media{}
  // (older dashboard seeded from the full config), nested must not silently
  // override the user's explicit flat change. finalize() then mirrors the
  // winning values back into both shapes, so stored rows stay consistent
  // and /v1/rules output is unchanged.
  if (isObj(update)) {
    merged.media.mediaWifiOnly = bool(update.mediaWifiOnly, merged.media.mediaWifiOnly);
    merged.media.capturePhotos = bool(update.capturePhotos, merged.media.capturePhotos);
    merged.media.captureVoice = bool(update.captureVoice, merged.media.captureVoice);
    merged.media.captureVideo = bool(update.captureVideo, merged.media.captureVideo);
    merged.media.captureCalls = bool(update.captureCalls, merged.media.captureCalls);
    merged.media.captureDocuments = bool(update.captureDocuments, merged.media.captureDocuments);
    merged.media.limitMediaSize = bool(update.limitMediaSize, merged.media.limitMediaSize);
    merged.media.maxMediaMb = clampInt(update.maxMediaMb, merged.media.maxMediaMb, 1, MEDIA_HARD_CAP_MB);
  }
  const supplied = isObj(update) && typeof update.version === "number" && Number.isInteger(update.version)
    ? update.version
    : null;
  merged.version = supplied !== null && supplied > current.version ? supplied : current.version + 1;
  return finalize(merged);
}

// --- Remote commands ---------------------------------------------------------

export const COMMAND_TYPES = [
  "lock",
  "unlock",
  "capture_now",
  "status_now",
  "sync_now",
] as const;
export type CommandType = (typeof COMMAND_TYPES)[number];

// --- Child OTA update manifest ----------------------------------------------
// The APK itself is hosted at an external https URL (uploaded by the owner);
// the server only stores and serves this manifest. `signature` is the owner's
// Ed25519 signature over "child|{versionCode}|{versionName}|{url}|{sha256}",
// produced by the owner signing step — the server never holds the private key
// and does not verify it; the child verifies before installing.

export interface AppUpdateManifest {
  app: "child";
  versionCode: number;
  versionName: string;
  url: string;
  sha256: string;
  signature: string;
  notes: string;
}

export function validateAppUpdateManifest(
  body: unknown,
): { ok: true; manifest: AppUpdateManifest } | { ok: false } {
  if (!isObj(body)) return { ok: false };
  const app = body.app === undefined ? "child" : body.app;
  if (app !== "child") return { ok: false };
  const { versionCode, versionName, url, sha256, signature } = body;
  const notes = body.notes === undefined ? "" : body.notes;
  if (
    typeof versionCode !== "number" || !Number.isInteger(versionCode) ||
    versionCode < 1 || versionCode > 2_147_483_647
  ) return { ok: false };
  if (typeof versionName !== "string" || !versionName.trim() || versionName.length > 64) return { ok: false };
  if (typeof url !== "string" || url.length > 2048) return { ok: false };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return { ok: false };
  if (typeof sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(sha256)) return { ok: false };
  // Base64 / base64url / hex encodings of an Ed25519 signature all fit this.
  if (typeof signature !== "string" || !/^[A-Za-z0-9+/=_-]{32,512}$/.test(signature)) return { ok: false };
  if (typeof notes !== "string" || notes.length > 2000) return { ok: false };
  return {
    ok: true,
    manifest: {
      app: "child",
      versionCode,
      versionName: versionName.trim(),
      url,
      sha256: sha256.toLowerCase(),
      signature,
      notes,
    },
  };
}
