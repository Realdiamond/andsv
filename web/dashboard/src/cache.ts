import type {
  CallPayload,
  DeviceSummary,
  EventEnvelope,
  Geofence,
  GeofencePayload,
  LocationPayload,
  MediaPayload,
  MessagePayload,
  StatusPayload,
  WatchGroup,
} from "./api.ts";
import { getServer, type ServerId } from "./api.ts";

/**
 * Browser-local dashboard cache (IndexedDB). D1 remains the source of truth; this is only a
 * copy so reopening/refreshing the dashboard does not re-read thousands of history rows.
 * Cache is ON by default and can be turned off (shared computer) in Device settings.
 */

export interface DeviceSnapshot {
  version: 1;
  deviceId: string;
  server?: ServerId;
  savedAt: string;
  cursorAfter: string | null;
  cursorAfterId: string | null;
  device: DeviceSummary | null;
  allDevices: DeviceSummary[];
  chatMsgs: EventEnvelope<MessagePayload>[];
  notifMsgs: EventEnvelope<MessagePayload>[];
  calls: EventEnvelope<CallPayload>[];
  mediaEvents: EventEnvelope<MediaPayload>[];
  locations: EventEnvelope<LocationPayload>[];
  crossings: EventEnvelope<GeofencePayload>[];
  usage: { packageName: string; foregroundMs: number }[];
  statusEvt: EventEnvelope<StatusPayload> | null;
  watchAll: { groups: WatchGroup[]; total: number } | null;
  zones: Geofence[];
  // Keyed by histKey(source, app): "chat|all", "notification|com.whatsapp", …
  histCursor: Record<string, { before: string | null; beforeId: string | null } | null>;
  histDone: Record<string, boolean>;
}

const DB_NAME = "andsv-dashboard-cache";
const STORE = "snapshots";
const ENABLED_KEY = "andsv_cache_enabled";

export function cacheEnabled(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setCacheEnabled(on: boolean): void {
  try {
    localStorage.setItem(ENABLED_KEY, on ? "1" : "0");
  } catch {
    // storage unavailable; cache simply will not persist
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = run(t.objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      t.onerror = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

// Cache is keyed per server + device so Cloudflare and AWS copies never mix.
function snapshotKey(deviceId: string): string {
  return `${getServer()}:${deviceId}`;
}

export async function loadSnapshot(deviceId: string): Promise<DeviceSnapshot | null> {
  if (!cacheEnabled() || typeof indexedDB === "undefined") return null;
  try {
    const snap = await tx<DeviceSnapshot | undefined>("readonly", (s) => s.get(snapshotKey(deviceId)));
    if (!snap || snap.version !== 1 || snap.deviceId !== deviceId) return null;
    if (snap.server && snap.server !== getServer()) return null;
    // Guard: an empty snapshot with no sync cursor is a failed seed (e.g. opened while the
    // database was unavailable), not a valid cache. Treat it as a miss so it re-seeds recent
    // history instead of paging through oldest events first.
    const empty =
      !snap.chatMsgs.length && !snap.notifMsgs.length && !snap.calls.length &&
      !snap.mediaEvents.length && !snap.locations.length && !snap.crossings.length;
    if (!snap.cursorAfter && empty) return null;
    return snap;
  } catch {
    return null;
  }
}

export async function saveSnapshot(snap: DeviceSnapshot): Promise<boolean> {
  if (!cacheEnabled() || typeof indexedDB === "undefined") return true;
  // Never persist a failed/empty seed as a valid cache.
  const empty =
    !snap.chatMsgs.length && !snap.notifMsgs.length && !snap.calls.length &&
    !snap.mediaEvents.length && !snap.locations.length && !snap.crossings.length;
  if (!snap.cursorAfter && empty) return true;
  try {
    snap.server = getServer();
    await tx("readwrite", (s) => s.put(snap, snapshotKey(snap.deviceId)));
    return true;
  } catch {
    // Quota/private-mode failures must never break the dashboard — but the
    // caller needs to know the copy was not saved, so it can warn instead of
    // staying silent while the parent believes their load is kept.
    return false;
  }
}

export async function clearSnapshot(deviceId?: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    if (deviceId) {
      await tx("readwrite", (s) => s.delete(snapshotKey(deviceId)));
    } else {
      // Clear every snapshot for the current server, keep the other server's.
      // Sign-out no longer calls this: the saved copy survives sign-in/out and is
      // only erased from Device → Local cache → "Clear local cache", or when a
      // device is deleted.
      const prefix = `${getServer()}:`;
      const db = await openDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const t = db.transaction(STORE, "readwrite");
          const store = t.objectStore(STORE);
          const req = store.getAllKeys();
          req.onsuccess = () => {
            for (const k of req.result) {
              if (typeof k === "string" && k.startsWith(prefix)) store.delete(k);
            }
          };
          req.onerror = () => reject(req.error);
          t.oncomplete = () => resolve();
          t.onerror = () => reject(t.error);
        });
      } finally {
        db.close();
      }
    }
  } catch {
    // ignore
  }
}
