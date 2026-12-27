const APP_NAMES: Record<string, string> = {
  "com.whatsapp": "WhatsApp",
  "com.whatsapp.w4b": "WhatsApp Business",
  "org.telegram.messenger": "Telegram",
  "com.facebook.orca": "Messenger",
  "com.instagram.android": "Instagram",
  "com.snapchat.android": "Snapchat",
  "com.zhiliaoapp.musically": "TikTok",
  "com.ss.android.ugc.trill": "TikTok",
  "org.thoughtcrime.securesms": "Signal",
};

// Short names capture sometimes stores instead of the package (same list as
// the parent app), so an app-filtered load asks the server for every stored
// value that means this app — e.g. TikTok is two packages plus short names.
const SHORT_APP_NAMES: Record<string, string> = {
  whatsapp: "WhatsApp",
  musically: "TikTok",
  tiktok: "TikTok",
  messenger: "Messenger",
  orca: "Messenger",
  instagram: "Instagram",
  snapchat: "Snapchat",
  telegram: "Telegram",
  facebook: "Facebook",
};

/** Every stored app value that displays as the same app as `app`. */
export function appValuesForLabel(app: string): string[] {
  const label = appName(app);
  const values = new Set<string>([app]);
  for (const [value, name] of Object.entries(APP_NAMES)) if (name === label) values.add(value);
  for (const [value, name] of Object.entries(SHORT_APP_NAMES)) if (name === label) values.add(value);
  return [...values];
}

export function appName(pkg: string): string {
  if (APP_NAMES[pkg]) return APP_NAMES[pkg];
  if (SHORT_APP_NAMES[pkg]) return SHORT_APP_NAMES[pkg];
  const parts = pkg.split(".");
  return parts[parts.length - 1] || pkg;
}

export interface Presence {
  live: boolean;
  label: string;
}

/** Plain-language "is the phone around?" status from the last time it reported in. */
export function presence(lastSeenAt: string | null | undefined, now = Date.now()): Presence {
  if (!lastSeenAt) return { live: false, label: "Not seen yet" };
  const mins = Math.max(0, Math.round((now - new Date(lastSeenAt).getTime()) / 60_000));
  if (mins < 5) return { live: true, label: "Active now" };
  if (mins < 60) return { live: false, label: `Last active ${mins} min ago` };
  const hours = Math.round(mins / 60);
  if (hours < 24) return { live: false, label: `Last active ${hours} h ago` };
  return { live: false, label: `Last active ${new Date(lastSeenAt).toLocaleDateString()}` };
}

// A paired phone that hasn't checked in for this long is treated as "gone quiet" and flagged to
// the parent. A healthy phone checks in at least every ~15 min (its status heartbeat), so 30 min
// means it has missed two in a row — genuinely worth a look, without false alarms on brief sleeps.
export const QUIET_AFTER_MIN = 30;

export interface CheckIn {
  /** true once a paired phone has been silent past the quiet threshold — the alert condition. */
  quiet: boolean;
  /** minutes since the last check-in, or null if it has never checked in. */
  minsAgo: number | null;
  /** plain-language "how long it's been quiet", e.g. "2 h 10 min". */
  sinceLabel: string;
}

/** Decide whether a paired phone has gone quiet (stopped reaching the server). */
export function checkIn(
  lastSeenAt: string | null | undefined,
  pairedAt: string | null | undefined,
  now = Date.now(),
): CheckIn {
  if (!pairedAt || !lastSeenAt) return { quiet: false, minsAgo: null, sinceLabel: "" };
  const minsAgo = Math.max(0, Math.round((now - new Date(lastSeenAt).getTime()) / 60_000));
  return { quiet: minsAgo >= QUIET_AFTER_MIN, minsAgo, sinceLabel: formatDuration(minsAgo * 60_000) };
}

export function initial(name: string): string {
  const c = name.trim()[0];
  return c ? c.toUpperCase() : "?";
}

export function shortTime(at: string): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function dayLabel(at: string | Date): string {
  const d = typeof at === "string" ? new Date(at) : at;
  const today = new Date();
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yest.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

/** A stable hue per name, for avatar chips. */
export function avatarHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

export function formatDuration(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 1) return "<1 min";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

export function formatCallDuration(sec: number): string {
  if (sec <= 0) return "No answer";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m ? `${m}m ${s}s` : `${s}s`;
}

/** Distance in metres between two coordinates. */
export function metersBetween(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6_371_000;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function pluralize(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Group a pairing code into fours for readability: "48291746" -> "4829 1746". */
export function formatPairCode(code: string): string {
  return code.replace(/\s+/g, "").replace(/(.{4})/g, "$1 ").trim();
}
