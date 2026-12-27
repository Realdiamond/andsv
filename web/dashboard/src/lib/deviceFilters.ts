// Pure helpers for the newer child captures: WhatsApp videos, every-notification
// alerts (tagged summary/generic), current-activity status fields, and the
// remote config panel. Kept free of React/api imports so the unit tests in
// e2e/device-filters.test.ts can run them straight under node.

/* ------------------------------------------------------------------ media */

export type MediaKind = "photos" | "videos" | "voice" | "call" | "docs";

/**
 * Which Media sub-tab a captured file belongs in. mediaType wins, with the
 * content type as a fallback (a "file" that is really video/* is a video).
 * Anything unrecognised stays in voice notes, as before.
 */
export function mediaKindOf(p: { mediaType?: string; contentType?: string }): MediaKind {
  const type = (p.mediaType ?? "").toLowerCase();
  const content = (p.contentType ?? "").toLowerCase();
  if (type === "video" || content.startsWith("video/")) return "videos";
  if (type === "photo" || content.startsWith("image/")) return "photos";
  if (type === "call") return "call";
  if (type === "document") return "docs";
  return "voice";
}

/* ----------------------------------------------------------------- alerts */

export interface AlertTags {
  summary: boolean;
  generic: boolean;
}

/** Summary/generic tags on an alert payload (isSummary/isGeneric, or the bare names). */
export function alertTagsOf(p: {
  isSummary?: unknown;
  summary?: unknown;
  isGeneric?: unknown;
  generic?: unknown;
}): AlertTags {
  return {
    summary: p.isSummary === true || p.summary === true,
    generic: p.isGeneric === true || p.generic === true,
  };
}

export interface AlertFilter {
  hideSummary: boolean;
  hideGeneric: boolean;
}

/** Default (both false) shows every alert; the toggles only ever hide tagged ones. */
export function alertVisible(
  p: Parameters<typeof alertTagsOf>[0],
  filter: AlertFilter,
): boolean {
  const tags = alertTagsOf(p);
  if (filter.hideSummary && tags.summary) return false;
  if (filter.hideGeneric && tags.generic) return false;
  return true;
}

export function countAlertTags(
  payloads: Parameters<typeof alertTagsOf>[0][],
): { summary: number; generic: number } {
  let summary = 0;
  let generic = 0;
  for (const p of payloads) {
    const tags = alertTagsOf(p);
    if (tags.summary) summary++;
    if (tags.generic) generic++;
  }
  return { summary, generic };
}

/* ----------------------------------------------------------------- status */

export interface CurrentActivity {
  /** Package name or friendly name of the app in the foreground. */
  foregroundApp?: string;
  /** Window / screen title inside that app, when the phone reports one. */
  windowTitle?: string;
  configVersion?: string;
  appVersion?: string;
}

function cleanString(v: unknown): string | undefined {
  if (typeof v === "string") return v.trim() ? v.trim() : undefined;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return undefined;
}

function firstString(source: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = cleanString(source[k]);
    if (v !== undefined) return v;
  }
  return undefined;
}

/**
 * Pull the current-activity fields out of a status payload, tolerating the
 * field-name variants a phone build might use (flat fields, or a nested
 * currentActivity object/string). Absent fields stay absent so older phones
 * render exactly as before.
 */
export function currentActivityOf(payload: unknown): CurrentActivity {
  if (!payload || typeof payload !== "object") return {};
  const p = payload as Record<string, unknown>;
  const nestedRaw = p.currentActivity ?? p.activity;
  const nested: Record<string, unknown> =
    nestedRaw && typeof nestedRaw === "object" ? (nestedRaw as Record<string, unknown>) : {};
  const nestedText = typeof nestedRaw === "string" ? cleanString(nestedRaw) : undefined;

  const foregroundApp =
    firstString(p, ["foregroundApp", "foregroundPackage", "currentApp", "currentPackage"]) ??
    firstString(nested, ["app", "packageName", "foregroundApp", "foregroundPackage", "name"]) ??
    nestedText;
  const windowTitle =
    firstString(p, ["windowTitle", "currentWindowTitle", "foregroundWindowTitle"]) ??
    firstString(nested, ["windowTitle", "title", "screenTitle"]);
  const configVersion =
    firstString(p, ["configVersion", "remoteConfigVersion"]) ??
    firstString(nested, ["configVersion"]);
  const appVersion = firstString(p, ["appVersion"]);

  const out: CurrentActivity = {};
  if (foregroundApp) out.foregroundApp = foregroundApp;
  if (windowTitle && windowTitle !== foregroundApp) out.windowTitle = windowTitle;
  if (configVersion !== undefined) out.configVersion = configVersion;
  if (appVersion) out.appVersion = appVersion;
  return out;
}

/* ----------------------------------------------------------- remote config */

export type DeviceConfig = Record<string, unknown>;

export interface UnwrappedConfig {
  config: DeviceConfig;
  version?: string;
  updatedAt?: string;
}

/**
 * Accept the shapes GET /v1/devices/:id/config might return:
 * { config, version?, updatedAt? }, { deviceConfig, ... }, or the bare config
 * object. Anything unusable becomes an empty config.
 */
export function unwrapDeviceConfig(body: unknown): UnwrappedConfig {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { config: {} };
  const b = body as Record<string, unknown>;
  const inner = b.config ?? b.deviceConfig ?? b.remoteConfig;
  const version = cleanString(b.version ?? b.configVersion);
  const updatedAt = cleanString(b.updatedAt);
  if (inner && typeof inner === "object" && !Array.isArray(inner)) {
    return {
      config: { ...(inner as DeviceConfig) },
      ...(version !== undefined ? { version } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  }
  const { updatedAt: _drop, ...rest } = b;
  return {
    config: { ...rest },
    ...(version !== undefined ? { version } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export interface ConfigSwitch {
  /** Canonical key written when no alias is present yet. */
  key: string;
  /** Other key names the phone/server might use for the same switch. */
  aliases: string[];
  label: string;
  sub: string;
}

/** The main on/off switches the panel knows how to render as toggles. */
export const CONFIG_SWITCHES: ConfigSwitch[] = [
  { key: "capturePhotos", aliases: ["photos"], label: "Photos", sub: "WhatsApp photos" },
  { key: "captureVideo", aliases: ["captureVideo", "videos"], label: "Videos", sub: "WhatsApp videos" },
  { key: "captureVoice", aliases: ["voice", "captureVoiceNotes"], label: "Voice notes", sub: "WhatsApp voice notes" },
  { key: "captureCalls", aliases: ["calls", "captureCallRecordings"], label: "Call recordings", sub: "Recorded calls" },
  { key: "captureDocuments", aliases: ["documents", "captureDocs"], label: "Documents", sub: "WhatsApp documents" },
  {
    key: "captureNotifications",
    aliases: ["notifications", "captureAlerts", "everyNotification"],
    label: "Every notification",
    sub: "All alerts, including summary and generic ones",
  },
  { key: "captureChats", aliases: ["chatReader", "captureChat"], label: "Chat reader", sub: "On-screen chats" },
  { key: "captureLocation", aliases: ["location"], label: "Location", sub: "Where the phone is" },
  { key: "captureUsage", aliases: ["appUsage", "usage"], label: "App usage", sub: "Screen time per app" },
  { key: "mediaWifiOnly", aliases: ["wifiOnly"], label: "Upload media on wifi only", sub: "Media waits for wifi" },
  { key: "limitMediaSize", aliases: [], label: "Limit file size", sub: "Skip media over the size limit" },
];

/** Boolean value of a switch, or undefined when the config doesn't carry it. */
export function configSwitchValue(config: DeviceConfig, sw: ConfigSwitch): boolean | undefined {
  for (const k of [sw.key, ...sw.aliases]) {
    if (typeof config[k] === "boolean") return config[k] as boolean;
  }
  return undefined;
}

/**
 * Set a switch without leaving a stale alias behind: every key name already
 * present gets the new value, otherwise the canonical key is written.
 */
export function withConfigSwitch(
  config: DeviceConfig,
  sw: ConfigSwitch,
  value: boolean,
): DeviceConfig {
  const present = [sw.key, ...sw.aliases].filter((k) => k in config);
  const next = { ...config };
  for (const k of present.length ? present : [sw.key]) next[k] = value;
  return next;
}

/**
 * OTA / update manifest details, when the config carries them (nested
 * ota/update/otaManifest object, or flat latest-version fields). Returns
 * label/value rows for display; empty when there is nothing to show.
 */
export function otaRowsOf(config: DeviceConfig): { label: string; value: string }[] {
  const nestedRaw = config.ota ?? config.update ?? config.otaManifest ?? config.appUpdate;
  const nested: Record<string, unknown> =
    nestedRaw && typeof nestedRaw === "object" && !Array.isArray(nestedRaw)
      ? (nestedRaw as Record<string, unknown>)
      : {};
  const pick = (keys: string[]) =>
    firstString(nested, keys) ?? firstString(config, keys);
  const rows: { label: string; value: string }[] = [];
  const version = pick(["latestVersion", "versionName", "otaVersion", "updateVersion"]);
  const versionCode = pick(["latestVersionCode", "versionCode", "otaVersionCode"]);
  const url = pick(["url", "downloadUrl", "apkUrl", "otaUrl", "updateUrl"]);
  const sha = pick(["sha256", "checksum", "otaSha256"]);
  const notes = pick(["notes", "releaseNotes", "changelog"]);
  if (version) rows.push({ label: "Latest app version", value: version });
  if (versionCode) rows.push({ label: "Latest version code", value: versionCode });
  if (url) rows.push({ label: "Update download", value: url });
  if (sha) rows.push({ label: "Update checksum (SHA-256)", value: sha });
  if (notes) rows.push({ label: "Release notes", value: notes });
  return rows;
}
