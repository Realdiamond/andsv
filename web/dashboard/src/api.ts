import {
  cacheSignedServerList,
  fetchNewerSignedServerList,
  loadInitialSignedServerList,
  type SignedServer,
  type SignedServerList,
  type ServerRole,
} from "./serverList.ts";

export type { SignedServer, SignedServerList, ServerRole };
import { pickFlatCaptureSettings } from "./lib/captureSettings.ts";
export { pickFlatCaptureSettings };

const PRIMARY_BASE = ((import.meta.env.VITE_API_BASE as string | undefined) ?? "").replace(/\/+$/, "");

// Owner-signed server pipeline: the switcher only ever offers servers from the
// verified signed list (bundled v1, then the last good cached list, then any newer
// signed list fetched from a known server). Parents cannot add or remove servers.
// Each server id keeps its own login token and browser cache, so the existing
// "cloudflare" / "aws" ids and their saved state carry over unchanged.
export type ServerId = string;

export interface ServerEntry {
  id: ServerId;
  /** Display label: the signed name, with the role appended if the name lacks it. */
  label: string;
  name: string;
  url: string;
  role: ServerRole;
  /** Base for API calls ("" = same origin). */
  base: string;
}

let signedList: SignedServerList = loadInitialSignedServerList();

// Legacy parent-added servers are no longer honoured; drop the old list so it can
// never resurface. A stored selection pointing at one falls back to main below.
try {
  localStorage.removeItem("andsv_custom_servers");
} catch {
  // storage unavailable; the signed list still governs the switcher
}

function mainSignedServer(): SignedServer {
  // Validation guarantees exactly one main.
  return signedList.servers.find((entry) => entry.role === "main") ?? signedList.servers[0];
}

function resolveBase(entry: SignedServer): string {
  // Preserve the existing PRIMARY_BASE behaviour for the cloudflare id: an explicit
  // VITE_API_BASE wins, and on an origin that is not itself a signed server (local
  // dev / E2E against the Node API, or a static host) cloudflare means same origin.
  if (entry.id === "cloudflare" && PRIMARY_BASE) return PRIMARY_BASE;
  const url = new URL(entry.url);
  const origin = window.location.origin;
  const atRoot = url.pathname === "/" || url.pathname === "";
  if (atRoot && url.origin === origin) return ""; // served by this server: same origin
  if (entry.id === "cloudflare" && atRoot && !signedList.servers.some((s) => new URL(s.url).origin === origin)) {
    return "";
  }
  return entry.url.replace(/\/+$/, "");
}

function toEntry(entry: SignedServer): ServerEntry {
  const label = new RegExp(`\\(${entry.role}\\)`, "i").test(entry.name)
    ? entry.name
    : `${entry.name} (${entry.role})`;
  return { id: entry.id, label, name: entry.name, url: entry.url, role: entry.role, base: resolveBase(entry) };
}

export function listServers(): ServerEntry[] {
  return signedList.servers.map(toEntry);
}

export function getSignedServerList(): SignedServerList {
  return { ...signedList, servers: [...signedList.servers] };
}

let server: ServerId = localStorage.getItem("andsv_server") ?? mainSignedServer().id;
if (!signedList.servers.some((entry) => entry.id === server)) {
  // Selected server is gone from the signed list (or was a legacy custom server).
  server = mainSignedServer().id;
  localStorage.setItem("andsv_server", server);
}

const serverListeners = new Set<() => void>();

function notifyServerChange(): void {
  for (const listener of [...serverListeners]) listener();
}

/** Subscribe to signed-list / selection changes. Returns an unsubscribe function. */
export function subscribeServers(listener: () => void): () => void {
  serverListeners.add(listener);
  return () => {
    serverListeners.delete(listener);
  };
}

export function getServer(): ServerId {
  return server;
}

export function currentServerEntry(): ServerEntry {
  return listServers().find((entry) => entry.id === server) ?? toEntry(mainSignedServer());
}

export function setServer(next: ServerId): void {
  server = signedList.servers.some((entry) => entry.id === next) ? next : mainSignedServer().id;
  localStorage.setItem("andsv_server", server);
  token = localStorage.getItem(tokenKey(server));
  notifyServerChange();
}

let refreshInFlight: Promise<boolean> | null = null;

/**
 * On-load refresh: ask every server in the current signed list for
 * /v1/server-list and apply the newest validly signed list with a higher version,
 * caching it as the last good list. Tampered, older or unreachable lists leave the
 * current (bundled/cached) list in place. If the selected server was removed by
 * the new list, fall back to main. Resolves true when a newer list was applied.
 */
export function refreshServerList(): Promise<boolean> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const candidate = await fetchNewerSignedServerList(
        listServers().map((entry) => entry.base),
        signedList.version,
      );
      if (!candidate || candidate.version <= signedList.version) return false;
      signedList = candidate;
      cacheSignedServerList(candidate);
      if (!signedList.servers.some((entry) => entry.id === server)) {
        server = mainSignedServer().id;
        localStorage.setItem("andsv_server", server);
      }
      token = localStorage.getItem(tokenKey(server));
      notifyServerChange();
      return true;
    } catch {
      return false;
    }
  })().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

export function apiBase(): string {
  return currentServerEntry().base || window.location.origin;
}

function tokenKey(s: ServerId): string {
  return `andsv_token_${encodeURIComponent(s)}`;
}

// Remote-config capture sections (inside captureSettings). Optional: settings
// saved before these existed won't carry them — every switch defaults ON and
// the numeric fields to the contract defaults (see lib/deviceData.ts).
export interface SmsCaptureSection {
  captureSms: boolean;
  backfillLimit: number;
  reconcileIntervalMin: number;
}
export interface ContactsCaptureSection {
  captureContacts: boolean;
  syncIntervalMin: number;
}
export interface CalendarCaptureSection {
  captureCalendar: boolean;
  syncIntervalMin: number;
  pastDays: number;
  futureDays: number;
}
export interface AppsCaptureSection {
  captureInstalledApps: boolean;
  syncIntervalMin: number;
}

export interface CaptureSettings {
  mediaWifiOnly: boolean;
  capturePhotos: boolean;
  // WhatsApp videos. Optional: settings saved before video capture existed
  // won't carry it (treated as on, like the other capture switches).
  captureVideo?: boolean;
  captureVoice: boolean;
  captureCalls: boolean;
  captureDocuments: boolean;
  limitMediaSize: boolean;
  maxMediaMb: number;
  sms?: SmsCaptureSection;
  contacts?: ContactsCaptureSection;
  calendar?: CalendarCaptureSection;
  apps?: AppsCaptureSection;
}

export const DEFAULT_CAPTURE_SETTINGS: CaptureSettings = {
  mediaWifiOnly: true,
  capturePhotos: true,
  captureVideo: true,
  captureVoice: true,
  captureCalls: true,
  captureDocuments: true,
  limitMediaSize: true,
  maxMediaMb: 20,
};
export interface DeviceSummary {
  id: string;
  name: string | null;
  platform: string | null;
  pairedAt: string | null;
  consentAcceptedAt: string | null;
  lastSeenAt: string | null;
  blockedApps?: string[];
  captureSettings?: CaptureSettings;
}

export interface LocationPayload {
  lat: number;
  lon: number;
  accuracyM?: number;
  speedMps?: number;
  battery?: number;
  place?: string; // human-readable area (e.g. "Ikeja, Lagos"), reverse-geocoded on the phone
}

export interface CallPayload {
  number?: string;
  name?: string; // cached contact name from the phone, if the number is in contacts
  direction: string;
  durationSec: number;
  app?: string; // the app an in-app (VoIP) call happened in, e.g. "com.whatsapp"; absent for cellular
}

export interface MessagePayload {
  app: string;
  sender?: string;
  text: string;
  source?: string; // "notification" | "chat"
  direction?: string; // "in" (received) | "out" (sent) — on-screen captures only
  conversation?: string; // chat title (contact/group), for grouping on-screen captures
  // Every-notification capture tags: summary/group-summary alerts and generic
  // ("new message" with no detail) alerts. The phone sends them all; the
  // Alerts tab filters. Absent on older captures.
  isSummary?: boolean;
  isGeneric?: boolean;
}

// Payload of an SMS event: kind=message, source=sms. `type` is the Android SMS
// provider type (1 inbox, 2 sent, 3 draft, 4 outbox, 5 failed, 6 queued) or a
// string form of it; body/text and address/sender mirror each other.
export interface SmsPayload {
  address?: string;
  body?: string;
  text?: string;
  sender?: string;
  type?: number | string;
  threadId?: number | string;
  providerId?: number | string;
  dateMs?: number;
}

// Payload of a contact event: kind=contact, source=contacts. One event per
// changed contact; the newest event per contactId is the current state.
export interface ContactPayload {
  contactId?: number | string;
  lookupKey?: string;
  name?: string;
  phones?: string[];
  emails?: string[];
  removed?: boolean;
  hash?: string;
}

// Payload of a calendar event: kind=calendar, source=calendar. One event per
// changed calendar entry; the newest event per eventId is the current state.
export interface CalendarPayload {
  eventId?: number | string;
  calendarId?: number | string;
  calendarName?: string;
  title?: string;
  description?: string;
  location?: string;
  beginMs?: number;
  endMs?: number;
  allDay?: boolean;
  removed?: boolean;
  hash?: string;
}

export interface InstalledApp {
  name?: string;
  package?: string;
  versionName?: string;
  versionCode?: number;
  firstInstallMs?: number;
  lastUpdateMs?: number;
  system?: boolean;
}

// Payload of an installed-apps snapshot: kind=apps, source=installed. Each
// event is the whole list; only the newest snapshot is current.
export interface InstalledAppsPayload {
  apps?: InstalledApp[];
  hash?: string;
}

export interface AppUsagePayload {
  packageName: string;
  appLabel?: string;
  foregroundMs: number;
}

export interface StatusPayload {
  permissions?: {
    location?: boolean;
    usage?: boolean;
    notifications?: boolean;
    accessibility?: boolean;
    deviceAdmin?: boolean;
    // Whether the capture services are actually running (Samsung can pause them while the
    // permission still shows granted), and whether the OS lets the app run in the background.
    accessibilityRunning?: boolean;
    notificationsRunning?: boolean;
    batteryUnrestricted?: boolean;
    mediaAccess?: boolean;
    allFilesAccess?: boolean;
    diag?: string[];
    outboxCount?: number;
    outboxOldestAt?: string | null;
    mirrorPaired?: boolean;
    mirrorOutboxCount?: number;
    // Per-server phone status for the signed server list. id/url/last-sync fields are
    // optional so older phone builds (name + primary flag only) still match up.
    destinations?: {
      id?: string;
      name: string;
      url?: string;
      primary: boolean;
      paired: boolean;
      outboxCount: number;
      lastSeenAt?: string | null;
      lastSyncAt?: string | null;
    }[];
  };
  appVersion?: string;
  // Device info reported by newer phone builds. All optional; the nested
  // storage/network/deviceInfo forms are accepted too (see lib/deviceData.ts).
  storageFreeBytes?: number;
  storageTotalBytes?: number;
  networkType?: string;
  carrier?: string;
  storage?: { freeBytes?: number; totalBytes?: number };
  network?: { type?: string; carrier?: string };
  deviceInfo?: {
    storageFreeBytes?: number;
    storageTotalBytes?: number;
    networkType?: string;
    carrier?: string;
  };
  // Current activity, reported by newer phone builds. All optional: older
  // phones omit them and the dashboard renders nothing extra. The nested
  // currentActivity form is accepted too (see lib/deviceFilters.ts).
  foregroundApp?: string; // package name (or friendly name) in the foreground
  foregroundPackage?: string;
  currentApp?: string;
  windowTitle?: string; // title of the window/screen inside that app
  configVersion?: number | string; // remote config version the phone is running
  currentActivity?:
    | string
    | { app?: string; packageName?: string; windowTitle?: string; title?: string; configVersion?: number | string };
}

export interface EventEnvelope<P = unknown> {
  id: string;
  deviceId: string;
  kind: string;
  capturedAt: string;
  receivedAt: string;
  source?: string;
  payload: P;
}

export interface WatchTerm {
  id: string;
  term: string;
  createdAt: string;
}

export interface WatchMatch {
  id: string;
  capturedAt: string;
  kind: "message" | "call";
  term?: string; // which watch term this match hit (set in the all-terms view)
  source?: string; // "chat" | "notification" — where a message match came from (chat vs alert)
  direction?: string;
  text?: string;
  number?: string;
  name?: string;
  app?: string;
}

export interface WatchGroup {
  key: string;
  title: string;
  app: string;
  kind: string;
  count: number;
  matches: WatchMatch[];
}

export interface Geofence {
  id: string;
  name: string;
  lat: number;
  lon: number;
  radiusM: number;
  createdAt: string;
}

// Payload of a `geofence` event: the phone entered or left a safe zone.
export interface GeofencePayload {
  zoneId: string;
  zoneName: string;
  transition: "enter" | "leave";
  lat: number;
  lon: number;
}

// Payload of a `media` event: a captured file stored in object storage. The bytes are fetched
// separately from /v1/devices/:id/media/:eventId; this is just the metadata.
export interface MediaPayload {
  key: string;
  mediaType: string; // "photo" | "video" | "voice" | "call" | "document" | "file"
  contentType: string;
  size: number;
  app?: string;
  name?: string;
  durationSec?: number;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}

// Separate auth token per server: the AWS account is its own account, so a Cloudflare
// token must never be sent to AWS or the other way round. Migrate the old single token
// to the Cloudflare slot.
if (!localStorage.getItem(tokenKey("cloudflare")) && localStorage.getItem("andsv_token")) {
  localStorage.setItem(tokenKey("cloudflare"), localStorage.getItem("andsv_token") as string);
}
let token: string | null = localStorage.getItem(tokenKey(server));

export function setToken(t: string | null): void {
  token = t;
  if (t) localStorage.setItem(tokenKey(server), t);
  else localStorage.removeItem(tokenKey(server));
}

export function getToken(): string | null {
  return token;
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {};
  // Only declare a JSON body when one is actually sent — a strict server rejects an empty body
  // carrying a JSON content-type (e.g. the bodyless pair-code / delete requests).
  if (init.body != null) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(currentServerEntry().base + path, { ...init, headers });
  const body: unknown = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const code =
      body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : "request_failed";
    throw new ApiError(res.status, code);
  }
  return body as T;
}

/** Commands the dashboard can queue for the phone (POST /v1/devices/:id/commands). */
export type DeviceCommand = "lock" | "unlock" | "capture_now" | "status_now" | "sync_now";

export const api = {
  signup: (email: string, password: string) =>
    req<{ accountId: string; token: string }>("/v1/accounts", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  login: (email: string, password: string) =>
    req<{ accountId: string; token: string }>("/v1/sessions", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  listDevices: () => req<{ devices: DeviceSummary[] }>("/v1/devices"),
  createDevice: (name: string) =>
    req<{ deviceId: string; pairCode: string; pairCodeExpiresInMs: number }>("/v1/devices", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  getDevice: (id: string) => req<{ device: DeviceSummary }>(`/v1/devices/${id}`),
  relinkDevice: (id: string) =>
    req<{ pairCode: string; pairCodeExpiresInMs: number }>(`/v1/devices/${id}/pair-code`, {
      method: "POST",
    }),
  deleteDevice: (id: string) => req<{ deleted: boolean }>(`/v1/devices/${id}`, { method: "DELETE" }),
  setRules: (id: string, blockedApps: string[]) =>
    req<{ blockedApps: string[] }>(`/v1/devices/${id}/rules`, {
      method: "PUT",
      body: JSON.stringify({ blockedApps }),
    }),
  setCaptureSettings: (id: string, captureSettings: CaptureSettings) =>
    req<{ captureSettings: CaptureSettings }>(`/v1/devices/${id}/rules`, {
      method: "PUT",
      body: JSON.stringify({ captureSettings }),
    }),
  sendCommand: (id: string, type: DeviceCommand) =>
    req<{ id: string; type: string }>(`/v1/devices/${id}/commands`, {
      method: "POST",
      body: JSON.stringify({ type }),
    }),
  // Remote config for one device. GET returns { config, version?, updatedAt? }
  // (a bare config object is also accepted by the panel); PUT takes { config }
  // and returns the same shape. Parent-authenticated like the other device
  // endpoints above.
  getDeviceConfig: (id: string) => req<unknown>(`/v1/devices/${id}/config`),
  setDeviceConfig: (id: string, config: Record<string, unknown>) =>
    req<unknown>(`/v1/devices/${id}/config`, {
      method: "PUT",
      body: JSON.stringify({ config }),
    }),
  getEvents: (
    id: string,
    kind?: string,
    limit = 100,
    opts: { source?: string; app?: string | string[]; before?: string | null; beforeId?: string | null } = {},
  ) =>
    req<{ events: EventEnvelope[]; nextBefore: string | null; nextBeforeId: string | null }>(
      `/v1/devices/${id}/events?${new URLSearchParams({
        ...(kind ? { kind } : {}),
        ...(opts.source ? { source: opts.source } : {}),
        ...(opts.app ? { app: Array.isArray(opts.app) ? opts.app.join(",") : opts.app } : {}),
        ...(opts.before ? { before: opts.before } : {}),
        ...(opts.beforeId ? { beforeId: opts.beforeId } : {}),
        limit: String(limit),
      })}`,
    ),
  // Incremental sync: only events received after the browser cache cursor.
  // 3,000 per batch like history loading; an older server clamps the limit.
  syncDevice: (id: string, after?: string | null, afterId?: string | null, checkpoint = false) =>
    req<{ device: DeviceSummary; events: EventEnvelope[]; nextAfter: string | null; nextAfterId: string | null }>(
      `/v1/devices/${id}/sync?${new URLSearchParams({
        ...(checkpoint ? { checkpoint: "1" } : {}),
        ...(after ? { after } : {}),
        ...(afterId ? { afterId } : {}),
        limit: "3000",
      })}`,
    ),
  // One-time self-repair: tag historical message rows so chats/alerts split for old data too.
  backfill: () =>
    req<{ processed: number; remaining: number }>(`/v1/maint/backfill`, { method: "POST" }),
  listWatchTerms: (id: string) => req<{ terms: WatchTerm[] }>(`/v1/devices/${id}/watch-terms`),
  addWatchTerm: (id: string, term: string) =>
    req<{ term: WatchTerm }>(`/v1/devices/${id}/watch-terms`, {
      method: "POST",
      body: JSON.stringify({ term }),
    }),
  deleteWatchTerm: (id: string, termId: string) =>
    req<{ deleted: boolean }>(`/v1/devices/${id}/watch-terms/${termId}`, { method: "DELETE" }),
  // With a term, matches that one term; without, matches across every watch term on the device
  // (the "all terms" view — used for the browse list and the today-count badge).
  getWatchMatches: (id: string, term?: string) =>
    req<{ term: string; totalMatches: number; groups: WatchGroup[] }>(
      `/v1/devices/${id}/watch-matches${term ? `?${new URLSearchParams({ term })}` : ""}`,
    ),
  listGeofences: (id: string) => req<{ zones: Geofence[] }>(`/v1/devices/${id}/geofences`),
  createGeofence: (id: string, z: { name: string; lat: number; lon: number; radiusM: number }) =>
    req<{ zone: Geofence }>(`/v1/devices/${id}/geofences`, { method: "POST", body: JSON.stringify(z) }),
  deleteGeofence: (id: string, zoneId: string) =>
    req<{ deleted: boolean }>(`/v1/devices/${id}/geofences/${zoneId}`, { method: "DELETE" }),
};
