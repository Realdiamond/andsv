import { Fragment, useEffect, useMemo, useRef, useState, useCallback } from "react";
import { useParams, Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  ArrowLeft,
  MessageSquare,
  Phone,
  AppWindow,
  MapPin,
  Lock,
  Unlock,
  ScreenShare,
  ShieldBan,
  History as HistoryIcon,
  CheckCircle2,
  Clock,
  KeyRound,
  PhoneIncoming,
  PhoneOutgoing,
  PhoneMissed,
  RefreshCw,
  Trash2,
  Copy,
  Settings,
  Bell,
  Search,
  X,
  Sun,
  ChevronLeft,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ListChecks,
  Check,
  Eye,
  EyeOff,
  MoreHorizontal,
  Menu,
  Moon,
  LogOut,
  CircleHelp,
  Smartphone,
  Server,
  AlertTriangle,
  Image as ImageIcon,
  ChevronsDown,
  MessagesSquare,
  ContactRound,
  CalendarDays,
  HardDrive,
  Signal,
  type LucideIcon,
} from "lucide-react";
import { useAuth } from "../auth.tsx";
import { currentTheme, toggleTheme, type Theme } from "../theme.ts";
import {
  api,
  type DeviceSummary,
  type EventEnvelope,
  type LocationPayload,
  type AppUsagePayload,
  type MessagePayload,
  type CallPayload,
  type StatusPayload,
  type WatchGroup,
  type Geofence,
  type GeofencePayload,
  type MediaPayload,
  type CaptureSettings,
  type ServerEntry,
  DEFAULT_CAPTURE_SETTINGS,
  pickFlatCaptureSettings,
  type WatchTerm,
} from "../api.ts";
import {
  cacheEnabled,
  setCacheEnabled,
  loadSnapshot,
  saveSnapshot,
  clearSnapshot,
  type DeviceSnapshot,
} from "../cache.ts";
import { LocationMap, type Point, type Zone } from "../components/LocationMap.tsx";
import {
  filterPointsByDay,
  locationDayOptions,
} from "../lib/locationDay.ts";
import { LiveScreen } from "../components/LiveScreen.tsx";
import { Watchlist } from "../components/Watchlist.tsx";
import { Media } from "../components/Media.tsx";
import { RemotePanel } from "../components/RemotePanel.tsx";
import {
  CalendarPanel,
  ContactsPanel,
  InstalledAppsPanel,
  SmsPanel,
} from "../components/DeviceData.tsx";
import { deviceInfoOf, formatBytes } from "../lib/deviceData.ts";
import {
  alertTagsOf,
  alertVisible,
  countAlertTags,
  currentActivityOf,
} from "../lib/deviceFilters.ts";
import {
  MAIN_CHAT_TABS,
  isMainChatLabel,
  moreChatApps,
  resolveTabValue,
} from "../lib/chatTabs.ts";
import {
  alertIsHidden,
  newHiddenRule,
  type HiddenNotificationRule,
} from "../lib/hiddenNotifications.ts";
import {
  appName,
  appValuesForLabel,
  avatarHue,
  dayLabel,
  formatCallDuration,
  formatDuration,
  formatPairCode,
  initial,
  metersBetween,
  pluralize,
  presence,
  checkIn,
  shortTime,
} from "../lib/format.ts";
import {
  HISTORY_PAGE_SIZE,
  INITIAL_HISTORY_PAGES,
  OLDER_HISTORY_PAGES,
  LOAD_ALL_MSG_PAGES,
  LOAD_ALL_PAGES,
  LOAD_ALL_MSG_CAP,
  LOAD_ALL_KIND_CAP,
  histKey,
  migrateHistKeys,
  retryPage,
  loadAllPages,
  LOAD_ALL_CALLS_CAP,
  LOAD_ALL_MEDIA_PAGES,
  LOAD_ALL_MEDIA_CAP,
} from "../lib/paging.ts";

// The app picker value for "every app at once". Loading follows the picker:
// a chosen app loads that app only from the server (3,000 real items per
// batch, its own cursor); "all" loads every app together. "all" is not a
// real app package, so it must never be passed to loadHistoryPages as an app
// filter (that takes null for "no filter").
const ALL_APPS = "all";
// Messenger (com.facebook.orca) chats are captured on screen, but the reader
// never learns the contact's name, so they land under screen labels like
// "Close conversation" and "Thread details" instead of the person's name.
// Grouping them by conversation therefore scatters them; the "All Messenger
// messages" view below lists every Messenger chat together instead.
const MESSENGER_APP = "com.facebook.orca";
const loadAppArg = (app: string | null): string | null => (app === ALL_APPS ? null : app);
// Friendly names for the picker value: "All apps" for the pseudo-app, the
// app's friendly name otherwise, "" when no app is chosen — so load notes
// can omit the app word instead of printing "All apps messages".
const appDisplay = (app: string | null): string =>
  app === ALL_APPS ? "All apps" : app ? appName(app) : "";
const appWord = (app: string | null): string =>
  app && app !== ALL_APPS ? `${appName(app)} ` : "";

/* ---------------------------------------------------------------- data shaping */

interface UsageRow {
  packageName: string;
  foregroundMs: number;
}

function aggregateUsage(events: EventEnvelope<AppUsagePayload>[]): UsageRow[] {
  const latest = new Map<string, number>();
  for (const e of events) {
    if (!latest.has(e.payload.packageName)) latest.set(e.payload.packageName, e.payload.foregroundMs);
  }
  return [...latest.entries()]
    .map(([packageName, foregroundMs]) => ({ packageName, foregroundMs }))
    .sort((a, b) => b.foregroundMs - a.foregroundMs);
}

function callIcon(direction: string) {
  if (direction === "incoming") return <PhoneIncoming size={16} />;
  if (direction === "outgoing") return <PhoneOutgoing size={16} />;
  return <PhoneMissed size={16} />;
}

interface ChatMsg {
  id: string;
  text: string;
  direction: "in" | "out";
  conversation: string;
  app: string;
  at: string;
}

interface Conversation {
  key: string;
  name: string;
  app: string;
  messages: ChatMsg[];
  last: ChatMsg;
}

function convKeyOf(app: string, name: string): string {
  return `${app}|${name}`;
}

/** Midnight (local) of the given date, in ms — so day comparisons ignore the time of day. */
function startOfDayMs(at: string | Date): number {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Label for a day-filter option. The filter means "from this day onwards", so past days read as
 * "Since …" to make the range obvious; today reads plainly ("from today" is just today).
 */
function sinceDayLabel(d: string): string {
  const label = dayLabel(d);
  if (label === "Today") return "Today";
  if (label === "Yesterday") return "Since yesterday";
  return `Since ${label}`;
}

/** Lowercase only the first letter — for dropping a label into mid-sentence prose. */
function lowerFirst(s: string): string {
  return s ? s[0].toLowerCase() + s.slice(1) : s;
}

/** Newest-first page the fast poll pulls to keep the live view fresh. */
const MSG_PAGE = 40;

// History is loaded in bounded batches of 3,000 (see lib/paging.ts): one batch
// per source on open, one more batch per "Load older messages" tap. The server
// filters by source and app, so every item in a batch is the tab/filter asked
// for — nothing is downloaded and thrown away.

type MsgSource = "chat" | "notification";
type Cursor = { before: string | null; beforeId: string | null };

/**
 * Union two message lists by id (so a poll for the newest and a "load older" page both merge
 * cleanly, never duplicating a row) and keep them newest-first — the same order the server returns.
 */
function mergeMsgs(
  prev: EventEnvelope<MessagePayload>[],
  incoming: EventEnvelope<MessagePayload>[],
): EventEnvelope<MessagePayload>[] {
  const byId = new Map(prev.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) =>
    a.capturedAt < b.capturedAt ? 1 : a.capturedAt > b.capturedAt ? -1 : a.id < b.id ? 1 : -1,
  );
}


function mergeEvents<P>(prev: EventEnvelope<P>[], incoming: EventEnvelope<P>[], cap: number): EventEnvelope<P>[] {
  const byId = new Map(prev.map((e) => [e.id, e]));
  for (const e of incoming) byId.set(e.id, e);
  return [...byId.values()]
    .sort((a, b) => (a.capturedAt < b.capturedAt ? 1 : a.capturedAt > b.capturedAt ? -1 : a.id < b.id ? 1 : -1))
    .slice(0, cap);
}

/** Watchlist matching over cached events, mirroring the server rules without a D1 scan. */
function computeWatch(
  terms: WatchTerm[],
  chat: EventEnvelope<MessagePayload>[],
  notif: EventEnvelope<MessagePayload>[],
  calls: EventEnvelope<CallPayload>[],
): { groups: WatchGroup[]; total: number } {
  const groups = new Map<string, WatchGroup>();
  let total = 0;
  const digits = (s: string) => s.replace(/\D/g, "");
  const add = (key: string, title: string, app: string, kind: "message" | "call", match: WatchGroup["matches"][number]) => {
    let g = groups.get(key);
    if (!g) { g = { key, title, app, kind, count: 0, matches: [] }; groups.set(key, g); }
    g.matches.push(match); g.count = g.matches.length; total += 1;
  };
  for (const e of [...chat, ...notif]) {
    const p = e.payload;
    const term = terms.find((t) => [p.text, p.sender, p.conversation, p.app]
      .some((x) => typeof x === "string" && x.toLowerCase().includes(t.term.trim().toLowerCase())));
    if (!term) continue;
    const title = p.conversation || p.sender || p.app;
    add(`msg:${p.app}:${title}`, title, p.app, "message", {
      id: e.id, capturedAt: e.capturedAt, kind: "message", term: term.term,
      source: p.source, direction: p.direction, text: p.text, app: p.app,
    });
  }
  for (const e of calls) {
    const p = e.payload;
    const term = terms.find((t) => {
      const lower = t.term.trim().toLowerCase();
      const d = digits(t.term);
      return (p.name?.toLowerCase().includes(lower) ?? false) ||
        (d.length >= 3 && !!p.number && digits(p.number).includes(d));
    });
    if (!term) continue;
    const title = p.name || p.number || "Unknown";
    add(`call:${title}`, title, "Calls", "call", {
      id: e.id, capturedAt: e.capturedAt, kind: "call", term: term.term,
      number: p.number, name: p.name, app: p.app,
    });
  }
  for (const g of groups.values()) g.matches.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  return { groups: [...groups.values()], total };
}

/** Group on-screen captures into conversation threads, most recent thread first. */
function buildConversations(chat: EventEnvelope<MessagePayload>[]): Conversation[] {
  const byKey = new Map<string, ChatMsg[]>();
  for (const m of chat) {
    const name = m.payload.conversation ?? m.payload.sender ?? "Unknown";
    const key = convKeyOf(m.payload.app, name);
    const cm: ChatMsg = {
      id: m.id,
      text: m.payload.text,
      direction: m.payload.direction === "out" ? "out" : "in",
      conversation: name,
      app: m.payload.app,
      at: m.capturedAt,
    };
    const arr = byKey.get(key);
    if (arr) arr.push(cm);
    else byKey.set(key, [cm]);
  }
  return [...byKey.entries()]
    .map(([key, msgs]) => {
      const asc = [...msgs].sort((a, b) => a.at.localeCompare(b.at));
      return { key, name: asc[0].conversation, app: asc[0].app, messages: asc, last: asc[asc.length - 1] };
    })
    .sort((a, b) => b.last.at.localeCompare(a.last.at));
}

/**
 * One combined view for every Messenger on-screen chat message, whatever
 * screen label it was saved under ("Close conversation", "Thread details",
 * "Messenger", ...). The messages themselves are left exactly as saved —
 * only the listing groups them together, so a parent who opens Messenger
 * sees all of them in one thread, in time order, instead of hunting
 * through dozens of junk-named conversations. Returns null when no
 * Messenger chat message has been loaded yet.
 */
function buildMessengerAllConversation(chat: EventEnvelope<MessagePayload>[]): Conversation | null {
  const msgs: ChatMsg[] = chat
    .filter((m) => m.payload.app === MESSENGER_APP)
    .map((m) => ({
      id: m.id,
      text: m.payload.text,
      direction: m.payload.direction === "out" ? "out" : "in",
      conversation: m.payload.conversation ?? m.payload.sender ?? "Unknown",
      app: m.payload.app,
      at: m.capturedAt,
    }))
    .sort((a, b) => a.at.localeCompare(b.at));
  if (msgs.length === 0) return null;
  return {
    key: convKeyOf(MESSENGER_APP, "All Messenger messages"),
    name: "All Messenger messages",
    app: MESSENGER_APP,
    messages: msgs,
    last: msgs[msgs.length - 1],
  };
}

/* ---------------------------------------------------------------- today timeline */

type Kind = "chat" | "call" | "place" | "alert";

interface TlItem {
  id: string;
  at: string;
  hour: number;
  kind: Kind;
  title: string;
  tag?: string;
  sub?: string;
  count?: number;
  convKey?: string;
}

const KIND_META: Record<Kind, { label: string; icon: LucideIcon; color: string }> = {
  chat: { label: "Chats", icon: MessageSquare, color: "var(--t-chat)" },
  call: { label: "Calls", icon: Phone, color: "var(--t-call)" },
  place: { label: "Places", icon: MapPin, color: "var(--t-place)" },
  alert: { label: "Alerts", icon: Bell, color: "var(--t-alert)" },
};

const KINDS: Kind[] = ["chat", "call", "place", "alert"];

function dayBounds(offset: number): [number, number, Date] {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() + offset);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return [start.getTime(), end.getTime(), start];
}

/** Date range for the "Load everything" button in the Device tab. */
type LoadRange = "all" | "today" | "yesterday" | "last7" | "day";

/** [fromMs, toMs) local-time bounds for a load range. "day" loads one calendar day. */
function loadRangeBounds(range: LoadRange, day: string): [number, number] {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const tomorrow = new Date(start);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (range === "today") return [start.getTime(), tomorrow.getTime()];
  if (range === "yesterday") {
    const y = new Date(start);
    y.setDate(y.getDate() - 1);
    return [y.getTime(), start.getTime()];
  }
  if (range === "last7") {
    const from = new Date(start);
    from.setDate(from.getDate() - 6);
    return [from.getTime(), tomorrow.getTime()];
  }
  if (range === "day" && day) {
    const d = new Date(`${day}T00:00:00`);
    if (!Number.isNaN(d.getTime())) {
      const next = new Date(d);
      next.setDate(next.getDate() + 1);
      return [d.getTime(), next.getTime()];
    }
  }
  return [0, Number.POSITIVE_INFINITY];
}

function loadRangeLabel(range: LoadRange, day: string): string {
  if (range === "all") return "All days";
  if (range === "today") return "Today";
  if (range === "yesterday") return "Yesterday";
  if (range === "last7") return "Last 7 days";
  return day ? dayLabel(day) : "That day";
}

// "Load everything" caps (lib/paging.ts): 34 batches of 3,000 ≈ 100,000
// messages per source and 7 batches ≈ 21,000 rows per other kind bound one
// tap so it can't pull unbounded history into the browser at once. A single
// day almost never hits them; "All days" on a busy phone will, and the panel
// says so when it happens.
const LOAD_ALL_STATE_CAP = 50000;

const CALL_WORDS: Record<string, string> = {
  incoming: "Incoming call",
  outgoing: "Outgoing call",
  missed: "Missed call",
  rejected: "Declined call",
};

/** Every captured event inside the chosen day as a flat list (not yet grouped or filtered). */
function buildRaw(
  [from, to]: [number, number, Date],
  messages: EventEnvelope<MessagePayload>[],
  calls: EventEnvelope<CallPayload>[],
  locations: EventEnvelope<LocationPayload>[],
): TlItem[] {
  const inDay = (at: string) => {
    const t = new Date(at).getTime();
    return t >= from && t < to;
  };
  const items: TlItem[] = [];

  for (const m of messages) {
    if (!inDay(m.capturedAt)) continue;
    const p = m.payload;
    const hour = new Date(m.capturedAt).getHours();
    if (p.source === "chat") {
      const name = p.conversation ?? p.sender ?? "Unknown";
      items.push({
        id: m.id,
        at: m.capturedAt,
        hour,
        kind: "chat",
        title: name,
        tag: appName(p.app),
        sub: `${p.direction === "out" ? "You: " : ""}${p.text}`,
        convKey: convKeyOf(p.app, name),
      });
    } else {
      items.push({
        id: m.id,
        at: m.capturedAt,
        hour,
        kind: "alert",
        title: p.sender ?? "Unknown",
        tag: `${appName(p.app)} alert`,
        sub: p.text,
      });
    }
  }

  for (const c of calls) {
    if (!inDay(c.capturedAt)) continue;
    const p = c.payload;
    const word = CALL_WORDS[p.direction] ?? "Call";
    const answered = p.durationSec > 0;
    items.push({
      id: c.id,
      at: c.capturedAt,
      hour: new Date(c.capturedAt).getHours(),
      kind: "call",
      title: p.name ?? p.number ?? "Unknown number",
      tag: answered ? `${word}, ${formatCallDuration(p.durationSec)}` : word,
      sub: p.name && p.number ? p.number : undefined,
    });
  }

  // Locations: keep a point only when the phone has moved a meaningful distance, so the timeline
  // shows "went somewhere", not a fix every minute.
  const asc = locations.filter((l) => inDay(l.capturedAt)).sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
  let last: { lat: number; lon: number } | null = null;
  for (const l of asc) {
    const here = { lat: l.payload.lat, lon: l.payload.lon };
    if (last && metersBetween(last, here) < 75) continue;
    items.push({
      id: l.id,
      at: l.capturedAt,
      hour: new Date(l.capturedAt).getHours(),
      kind: "place",
      title: last ? "Moved to a new spot" : "First location of the day",
      sub: `${here.lat.toFixed(5)}, ${here.lon.toFixed(5)}`,
    });
    last = here;
  }
  return items;
}

/** Newest first; runs of messages in the same chat (within 30 minutes) fold into one row. */
function groupForDisplay(items: TlItem[]): TlItem[] {
  const sorted = [...items].sort((a, b) => b.at.localeCompare(a.at));
  const out: TlItem[] = [];
  for (const it of sorted) {
    const prev = out[out.length - 1];
    if (
      it.kind === "chat" &&
      prev &&
      prev.kind === "chat" &&
      prev.convKey === it.convKey &&
      new Date(prev.at).getTime() - new Date(it.at).getTime() < 30 * 60_000
    ) {
      prev.count = (prev.count ?? 1) + 1;
      continue;
    }
    out.push({ ...it, count: it.kind === "chat" ? 1 : undefined });
  }
  return out;
}

function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function summarize(counts: Record<Kind, number>): string {
  const parts: string[] = [];
  if (counts.chat) parts.push(pluralize(counts.chat, "chat message"));
  if (counts.alert) parts.push(pluralize(counts.alert, "alert"));
  if (counts.call) parts.push(pluralize(counts.call, "call"));
  if (counts.place) parts.push(pluralize(counts.place, "location update"));
  return parts.length ? `${joinList(parts)}.` : "Nothing captured for this day.";
}

function hourLabel(h: number): string {
  const d = new Date();
  d.setHours(h, 0, 0, 0);
  return d.toLocaleTimeString([], { hour: "numeric" });
}

/* ---------------------------------------------------------------- navigation */

type TabId =
  | "today"
  | "chats"
  | "notifications"
  | "calls"
  | "sms"
  | "contacts"
  | "calendar"
  | "watchlist"
  | "location"
  | "media"
  | "apps"
  | "live"
  | "setup"
  | "device"
  | "settings";

// `primary` tabs stay in the main bar; the rest live under a "More" menu so the mobile bar isn't crammed.
const TABS: { id: TabId; label: string; icon: LucideIcon; primary?: boolean }[] = [
  { id: "today", label: "Today", icon: Sun, primary: true },
  { id: "chats", label: "Chats", icon: MessageSquare, primary: true },
  { id: "notifications", label: "Alerts", icon: Bell, primary: true },
  { id: "calls", label: "Calls", icon: Phone, primary: true },
  { id: "location", label: "Location", icon: MapPin, primary: true },
  // SMS / contacts / calendar live under More (and the mobile drawer) so the
  // primary bar keeps its five everyday tabs; each loads only when opened.
  { id: "sms", label: "SMS", icon: MessagesSquare },
  { id: "contacts", label: "Contacts", icon: ContactRound },
  { id: "calendar", label: "Calendar", icon: CalendarDays },
  { id: "watchlist", label: "Watchlist", icon: Eye },
  { id: "media", label: "Media", icon: ImageIcon },
  { id: "apps", label: "Apps", icon: AppWindow },
  { id: "live", label: "Live", icon: ScreenShare },
  { id: "setup", label: "Setup", icon: ListChecks },
  { id: "device", label: "Device", icon: Smartphone },
  { id: "settings", label: "Settings", icon: Settings },
];
const PRIMARY_TABS = TABS.filter((t) => t.primary);
const MORE_TABS = TABS.filter((t) => !t.primary);

type PermKey =
  | "location"
  | "usage"
  | "deviceAdmin"
  | "notifications"
  | "accessibility"
  | "batteryUnrestricted"
  | "allFilesAccess";
type RunKey = "accessibilityRunning" | "notificationsRunning";

const STALLED_NOTE =
  "Switched on, but the phone has paused the service (common on Samsung). In the Andsv app tap " +
  "“Allow Andsv to run in the background”, then toggle this off and on.";

const CAPABILITIES: { key: PermKey; runKey?: RunKey; name: string; desc: string; steps?: string }[] = [
  { key: "location", name: "Location", desc: "Where the phone is, on the map" },
  { key: "usage", name: "App usage", desc: "Screen time and app limits" },
  {
    key: "deviceAdmin",
    name: "Remote lock",
    desc: "Lock the phone from here",
    steps: "On the phone, open Andsv and tap “Enable remote lock”, then confirm.",
  },
  {
    key: "batteryUnrestricted",
    name: "Background running",
    desc: "Lets Andsv keep reading chats and alerts when the phone sleeps",
    steps: "On the phone, open Andsv and tap “Allow Andsv to run in the background”, then confirm.",
  },
  {
    key: "notifications",
    runKey: "notificationsRunning",
    name: "Notifications",
    desc: "See message alerts as they arrive",
    steps: "On the phone, open Andsv and tap “Grant notification access”, then switch Andsv on.",
  },
  {
    key: "accessibility",
    runKey: "accessibilityRunning",
    name: "Accessibility",
    desc: "Read chats in WhatsApp, Snapchat, TikTok and similar apps",
    steps:
      "On the phone: Settings → Accessibility → Andsv → turn On. If it’s greyed out: Settings → Apps → Andsv → ⋮ → Allow restricted settings, then try again.",
  },
  {
    key: "allFilesAccess",
    name: "Media files access",
    desc: "Collect WhatsApp photos, voice notes and recordings (even when WhatsApp hides them from the gallery)",
    steps:
      "On the phone, open Andsv and tap “Grant all-files access”, then turn on “Allow access to manage all files”.",
  },
];

type SetupRow = (typeof CAPABILITIES)[number] & { granted: boolean; stalled: boolean; on: boolean };

function buildSetupRows(perms: NonNullable<StatusPayload["permissions"]>): SetupRow[] {
  return CAPABILITIES.map((cap) => {
    const granted = !!perms[cap.key];
    // When the phone is on an older app that doesn't report running-state, treat granted as on.
    const running = cap.runKey ? perms[cap.runKey] : undefined;
    const stalled = granted && running === false;
    return { ...cap, granted, stalled, on: granted && !stalled };
  }).sort((a, b) => Number(b.on) - Number(a.on) || Number(b.granted) - Number(a.granted));
}

const PAGE = 40;

/* ---------------------------------------------------------------- page */

/** "Load more" control for the Chats tab: one button that keeps pulling older messages for
 * every conversation at once, plus a plain-words note after each tap. It fetches both
 * sources in the background (on-screen chats for this tab, notifications for the Alerts
 * tab, which has no loader of its own) — but the count it reports is ON-SCREEN CHAT
 * messages only, so an app that only sends notifications never claims chat
 * messages were loaded. (Messenger does capture on-screen chats — they are
 * listed together under "All Messenger messages" — but its notifications
 * still live in Alerts.) Once the server has nothing more, it says "This is
 * the end of the list" instead of the button silently going back to "Load". Beside it
 * sits "Load all messages": one tap there keeps tapping "Load more" by itself — wait for
 * each batch, then tap again — until the end of the list, so the parent never has to tap
 * dozens of times by hand. */
function LoadMoreBlock({
  more,
  loading,
  note,
  lastAdded,
  onLoad,
  buttonLabel,
  hint,
  autoLoading,
  autoProgress,
  onAutoLoad,
  onAutoStop,
}: {
  more: boolean;
  loading: boolean;
  note: string | null;
  lastAdded: number | null;
  onLoad: () => void;
  buttonLabel: string;
  hint?: string;
  autoLoading?: boolean;
  autoProgress?: string | null;
  onAutoLoad?: () => void;
  onAutoStop?: () => void;
}) {
  if (!more) {
    return (
      <p className="muted load-more-end" role="status">
        {lastAdded ? `Loaded ${lastAdded.toLocaleString()} more chat messages. ` : ""}
        This is the end of the list — no more messages to load.
      </p>
    );
  }
  return (
    <div>
      <button className="load-older" onClick={onLoad} disabled={loading}>
        {loading && !autoLoading ? "Loading older messages…" : buttonLabel}
      </button>
      {onAutoLoad && !autoLoading && (
        <button className="load-older load-all" onClick={onAutoLoad} disabled={loading}>
          Load all messages
        </button>
      )}
      {autoLoading && (
        <>
          {autoProgress && (
            <p className="muted load-more-note" role="status">
              {autoProgress}
            </p>
          )}
          <button className="load-older load-all-stop" onClick={onAutoStop}>
            Stop loading
          </button>
        </>
      )}
      {hint && <p className="muted load-more-note">{hint}</p>}
      {note && (
        <p className="muted load-more-note" role="status">
          {note}
        </p>
      )}
    </div>
  );
}

/** Day filter shared by Chats / Alerts / Calls. */
function DaySelect({ value, onChange, days }: { value: string; onChange: (v: string) => void; days: string[] }) {
  if (days.length === 0) return null;
  return (
    <label className="day-select">
      <span className="day-select-label">Day</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Filter by day">
        <option value="all">All days</option>
        {days.map((d) => (
          <option key={d} value={d}>
            {sinceDayLabel(d)}
          </option>
        ))}
      </select>
    </label>
  );
}

export function DeviceDetail() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const { signOut, server: currentServerId, servers, serverListVersion } = useAuth();
  const [device, setDevice] = useState<DeviceSummary | null>(null);
  // Mobile navigation drawer (hamburger): device switcher + secondary sections + account actions.
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [allDevices, setAllDevices] = useState<DeviceSummary[]>([]);
  const [theme, setThemeState] = useState<Theme>(currentTheme);
  const [events, setEvents] = useState<EventEnvelope<LocationPayload>[]>([]);
  const [crossings, setCrossings] = useState<EventEnvelope<GeofencePayload>[]>([]);
  const [mediaEvents, setMediaEvents] = useState<EventEnvelope<MediaPayload>[]>([]);
  const [capture, setCapture] = useState<CaptureSettings>(DEFAULT_CAPTURE_SETTINGS);
  const [captureError, setCaptureError] = useState<string | null>(null);
  // Staged max-media value (MB). Null = no unsaved edit. The old slider saved
  // on touch/mouse release, so a scroll touch changed it by accident
  // (100 -> 42, then 100 -> 1). Now nothing saves until Save is tapped.
  const [maxMediaDraft, setMaxMediaDraft] = useState<number | null>(null);
  const captureLoaded = useRef(false);
  // Last values the server confirmed; a failed save reverts the toggles here.
  const captureSaved = useRef<CaptureSettings>(DEFAULT_CAPTURE_SETTINGS);
  // Safe zones (geofences) + the "place a new zone" flow.
  const [zones, setZones] = useState<Geofence[]>([]);
  const [placing, setPlacing] = useState(false);
  const [pendingCenter, setPendingCenter] = useState<{ lat: number; lon: number } | null>(null);
  const [zoneName, setZoneName] = useState("");
  const [zoneRadius, setZoneRadius] = useState(150);
  // A location point to center the map on (set when a history row is clicked). nonce forces re-focus.
  const [mapFocus, setMapFocus] = useState<{ lat: number; lon: number; nonce: number } | null>(null);
  const [usage, setUsage] = useState<UsageRow[]>([]);
  // Chats (on-screen reader) and Alerts (notifications) are loaded as two independent lists from
  // their own source-filtered queries, each loaded in full — never a shared budget, so a flood of
  // chats can never starve the alert list (or vice versa).
  const [chatMsgs, setChatMsgs] = useState<EventEnvelope<MessagePayload>[]>([]);
  const [notifMsgs, setNotifMsgs] = useState<EventEnvelope<MessagePayload>[]>([]);
  const [calls, setCalls] = useState<EventEnvelope<CallPayload>[]>([]);
  const [blocked, setBlocked] = useState<string[]>([]);
  const [diagDay, setDiagDay] = useState("");
  const [diagServer, setDiagServer] = useState("all");
  const [diagCopied, setDiagCopied] = useState(false);
  const [statusEvt, setStatusEvt] = useState<EventEnvelope<StatusPayload> | null>(null);
  const [cmdStatus, setCmdStatus] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Local cache (IndexedDB), ON by default. D1 stays source of truth.
  const [cacheOn, setCacheOn] = useState(() => cacheEnabled());
  const [cacheState, setCacheState] = useState<"checking" | "hit" | "miss" | "off">(() =>
    cacheEnabled() ? "checking" : "off",
  );
  const [cacheSavedAt, setCacheSavedAt] = useState<string | null>(null);
  const [cacheNotice, setCacheNotice] = useState<string | null>(null);
  // Shown when the browser refused to store the local copy (usually too big) —
  // the load is still on the server, but it would not survive sign-out.
  const [cacheSaveError, setCacheSaveError] = useState<string | null>(null);
  // First load done (cache hit hydrated, or the initial seed finished). While it
  // is false the Today tab shows "Loading…" instead of "Nothing captured" — the
  // page has not heard from the database yet, so 0 events means "not loaded",
  // not "none".
  const [seedDone, setSeedDone] = useState(false);
  const [syncing, setSyncing] = useState(false);
  // "Load everything" (Device tab): a full load for one date range, bypassing the incremental
  // sync and the bounded history. The range picker sits beside the button.
  const [loadRange, setLoadRange] = useState<LoadRange>("all");
  const [loadDay, setLoadDay] = useState(() => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  });
  const [loadingAll, setLoadingAll] = useState(false);
  const [loadAllProgress, setLoadAllProgress] = useState<string | null>(null);
  const [loadAllResult, setLoadAllResult] = useState<string | null>(null);
  const [loadAllError, setLoadAllError] = useState<string | null>(null);
  const loadAllCancelRef = useRef(false);
  const loadingAllRef = useRef(false);
  const [watchTerms, setWatchTerms] = useState<WatchTerm[] | null>(null);
  const cursorRef = useRef<{ after: string | null; afterId: string | null }>({ after: null, afterId: null });
  const bootedRef = useRef(false);
  const seedOkRef = useRef(false);
  // The chosen app and the list search word live in the URL too (?app= and
  // ?q=, like the tab and the open conversation already do), so a reload
  // comes back to the same app with the same word typed — instead of
  // silently flipping to whichever app was most recently active and
  // searching that one instead.
  const [chatApp, setChatApp] = useState<string | null>(() => new URLSearchParams(window.location.search).get("app"));
  const [chatListSearch, setChatListSearch] = useState(() => new URLSearchParams(window.location.search).get("q") ?? "");
  // The list search word, remembered separately for each app: switching
  // from WhatsApp to TikTok must not throw the WhatsApp word away, and
  // switching back must bring it back — the word is what finds the chat.
  const chatSearchByAppRef = useRef<Record<string, string>>({});
  // Search inside the open chat: filters that conversation's loaded messages
  // to just the ones containing the word, with a match count.
  const [threadSearch, setThreadSearch] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const [notifSearch, setNotifSearch] = useState("");
  // Every-notification capture: the phone sends summary/generic alerts too.
  // They show by default; these toggles hide them in this tab only.
  const [hideSummaryAlerts, setHideSummaryAlerts] = useState(false);
  const [hideGenericAlerts, setHideGenericAlerts] = useState(false);
  // Dashboard-only hide rules (server-stored per device). Capture/upload
  // are unaffected; matching alerts are only hidden in this view.
  const [hiddenRules, setHiddenRules] = useState<HiddenNotificationRule[]>([]);
  const [showHiddenAlerts, setShowHiddenAlerts] = useState(false);
  const [hiddenRuleError, setHiddenRuleError] = useState<string | null>(null);
  const [hiddenRuleDrafts, setHiddenRuleDrafts] = useState<Record<string, string>>({});
  const hiddenRulesLoaded = useRef(false);
  const [callSearch, setCallSearch] = useState("");
  // "Load all calls" header icon: pages every call in the current day filter,
  // 3,000 per batch, until the server runs out (search then covers all of
  // them, since search filters the loaded list). Cursor/done are kept in a
  // ref so a cap/stop tap carries on older; they never touch chat cursors.
  const [loadingAllCalls, setLoadingAllCalls] = useState(false);
  const [loadAllCallsProgress, setLoadAllCallsProgress] = useState<string | null>(null);
  const [loadAllCallsNote, setLoadAllCallsNote] = useState<string | null>(null);
  const loadAllCallsCancelRef = useRef(false);
  const callsCursorRef = useRef<{
    cursor: { before: string | null; beforeId: string | null };
    exhaustedAll: boolean;
    doneSinceMs: number | null;
  }>({ cursor: { before: null, beforeId: null }, exhaustedAll: false, doneSinceMs: null });
  // Media paging: initial fetch is one 3,000 batch (was 100, which hid every
  // older item); "Load more media" / "Load all media" page older batches from
  // this cursor. hasMore drives the "more may exist" note in the Media tab.
  const [loadingMedia, setLoadingMedia] = useState(false);
  const [mediaProgress, setMediaProgress] = useState<string | null>(null);
  const [mediaNote, setMediaNote] = useState<string | null>(null);
  const [mediaHasMore, setMediaHasMore] = useState(false);
  const mediaCancelRef = useRef(false);
  const mediaCursorRef = useRef<{
    cursor: { before: string | null; beforeId: string | null };
    exhausted: boolean;
    started: boolean;
  }>({ cursor: { before: null, beforeId: null }, exhausted: false, started: false });
  // Day filter shared by Chats / Alerts / Calls: "all" or a toDateString() value. It is a
  // from-this-day-onwards range. Defaults to "all" so you land on everything — and because "today"
  // is only an option when something was captured today, which would otherwise leave the control
  // showing "All days" while secretly filtering to an empty today.
  const [dayFilter, setDayFilter] = useState<string>("all");
  // Location map day filter: one single day (not from-this-day-onwards),
  // so Today shows only today's route on the map. "all" = every day.
  const [locDay, setLocDay] = useState<string>("all");
  // Zone activity list can be long; the parent can fold it away.
  const [zoneActivityOpen, setZoneActivityOpen] = useState(true);
  // Keep the active tab in the URL so a reload stays on the same tab instead of jumping to Today.
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get("tab");
  const tab: TabId = (TABS.some((t) => t.id === rawTab) ? rawTab : "today") as TabId;
  const setTab = useCallback(
    (t: TabId) => setSearchParams((prev) => {
      prev.set("tab", t);
      return prev;
    }, { replace: true }),
    [setSearchParams],
  );
  // The open conversation lives in the URL (?conv=...), pushed as a history entry, so the phone's
  // Back button returns to the chat list (not the home screen) and a reload reopens the same chat.
  const selectedConv = searchParams.get("conv");
  const setSelectedConv = useCallback(
    (v: string | null) =>
      setSearchParams((prev) => {
        if (v) prev.set("conv", v);
        else prev.delete("conv");
        return prev;
      }),
    [setSearchParams],
  );
  // Write the chosen app and the list search back into the URL (replace,
  // so typing never grows the history), so a reload restores them.
  useEffect(() => {
    setSearchParams((prev) => {
      if (chatApp) prev.set("app", chatApp);
      else prev.delete("app");
      return prev;
    }, { replace: true });
  }, [chatApp, setSearchParams]);
  useEffect(() => {
    setSearchParams((prev) => {
      if (chatListSearch) prev.set("q", chatListSearch);
      else prev.delete("q");
      return prev;
    }, { replace: true });
  }, [chatListSearch, setSearchParams]);
  const [pairCode, setPairCode] = useState<string | null>(null);
  const [relinkBusy, setRelinkBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // Today tab state
  const [dayOffset, setDayOffset] = useState(0);
  const [hour, setHour] = useState<number | null>(null);
  const [kindFilter, setKindFilter] = useState<Kind | "all">("all");
  const [visible, setVisible] = useState(PAGE);

  // Fast poll: device facts + the live-ish lists (chats, notifications, calls, media, status). These
  // change moment-to-moment, so they refresh often. It never does the heavy full load (that runs
  // once, below), so polling can't re-trigger it or drop anything.
  const loadFast = useCallback(async () => {
    try {
      const [d, chat, notif, c, s, md] = await Promise.all([
        api.getDevice(id),
        api.getEvents(id, "message", MSG_PAGE, { source: "chat" }),
        api.getEvents(id, "message", MSG_PAGE, { source: "notification" }),
        api.getEvents(id, "call", 100),
        api.getEvents(id, "status", 1),
        api.getEvents(id, "media", HISTORY_PAGE_SIZE),
      ]);
      setDevice(d.device);
      setBlocked(d.device.blockedApps ?? []);
      setMediaEvents((prev) =>
        mergeEvents(prev, md.events as EventEnvelope<MediaPayload>[], LOAD_ALL_STATE_CAP),
      );
      // Seed the older-media cursor from the first full batch only; later
      // polls must not rewind a cursor that Load more/all already advanced.
      if (!mediaCursorRef.current.started) {
        mediaCursorRef.current.started = true;
        if (md.events.length >= HISTORY_PAGE_SIZE && md.nextBefore) {
          mediaCursorRef.current.cursor = { before: md.nextBefore, beforeId: md.nextBeforeId };
          setMediaHasMore(true);
        } else {
          mediaCursorRef.current.exhausted = true;
          setMediaHasMore(false);
        }
      }
      setChatMsgs((prev) => mergeMsgs(prev, chat.events as EventEnvelope<MessagePayload>[]));
      setNotifMsgs((prev) => mergeMsgs(prev, notif.events as EventEnvelope<MessagePayload>[]));
      setCalls(c.events as EventEnvelope<CallPayload>[]);
      setStatusEvt((s.events[0] as EventEnvelope<StatusPayload>) ?? null);
      setError(null);
    } catch {
      setError("Could not load this device. Check your connection and refresh.");
    }
  }, [id]);

  // Slow poll: location, app-usage and geofence crossings. These are read-heavy (hundreds of rows
  // each) but change slowly, so refreshing them once a minute instead of every few seconds cuts the
  // database read volume dramatically without the parent noticing any lag.
  const loadSlow = useCallback(async () => {
    try {
      const [e, u, gf] = await Promise.all([
        api.getEvents(id, "location", 200),
        api.getEvents(id, "app_usage", HISTORY_PAGE_SIZE),
        api.getEvents(id, "geofence", 200),
      ]);
      setEvents(e.events as EventEnvelope<LocationPayload>[]);
      setUsage(aggregateUsage(u.events as EventEnvelope<AppUsagePayload>[]));
      setCrossings(gf.events as EventEnvelope<GeofencePayload>[]);
    } catch {
      // keep the last known location/usage on a failed refresh
    }
  }, [id]);


  const syncingRef = useRef(false);
  const savedAtRef = useRef<string | null>(null);
  const cacheClearedRef = useRef(false);
  const syncNow = useCallback(async () => {
    if (!cacheOn || syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      for (let page = 0; page < 20; page++) {
        const r = await api.syncDevice(id, cursorRef.current.after, cursorRef.current.afterId);
        setDevice(r.device);
        setBlocked(r.device.blockedApps ?? []);
        const evs = r.events;
        if (evs.length) {
          // New data arrived from the server: saving may resume again. (After
          // "Clear local cache" the flag above blocks saves, so a clear is not
          // undone by re-saving the same data — but anything newly loaded
          // after the clear is kept.)
          cacheClearedRef.current = false;
          const by = (kind: string) => evs.filter((e) => e.kind === kind);
          const msgs = by("message") as EventEnvelope<MessagePayload>[];
          setChatMsgs((prev) => mergeMsgs(prev, msgs.filter((e) => (e.source ?? e.payload.source) === "chat")));
          setNotifMsgs((prev) => mergeMsgs(prev, msgs.filter((e) => (e.source ?? e.payload.source) !== "chat" && (e.source ?? e.payload.source) !== "raw" && (e.source ?? e.payload.source) !== "sms")));
          setCalls((prev) => mergeEvents(prev, by("call") as EventEnvelope<CallPayload>[], 100));
          setMediaEvents((prev) => mergeEvents(prev, by("media") as EventEnvelope<MediaPayload>[], LOAD_ALL_STATE_CAP));
          setEvents((prev) => mergeEvents(prev, by("location") as EventEnvelope<LocationPayload>[], 200));
          setCrossings((prev) => mergeEvents(prev, by("geofence") as EventEnvelope<GeofencePayload>[], 200));
          const usageEvs = by("app_usage") as EventEnvelope<AppUsagePayload>[];
          if (usageEvs.length) setUsage((prev) => {
            const map = new Map(prev.map((u) => [u.packageName, u.foregroundMs]));
            for (const e of usageEvs) map.set(e.payload.packageName, e.payload.foregroundMs);
            return [...map.entries()].map(([packageName, foregroundMs]) => ({ packageName, foregroundMs }))
              .sort((a, b) => b.foregroundMs - a.foregroundMs);
          });
          const status = by("status") as EventEnvelope<StatusPayload>[];
          if (status.length) setStatusEvt(status[status.length - 1]);
          const last = evs[evs.length - 1];
          cursorRef.current = { after: last.receivedAt, afterId: last.id };
        }
        if (!r.nextAfter) break;
        cursorRef.current = { after: r.nextAfter, afterId: r.nextAfterId };
      }
      const [terms, zonesR, devicesR] = await Promise.all([
        api.listWatchTerms(id), api.listGeofences(id), api.listDevices(),
      ]);
      setWatchTerms(terms.terms);
      setZones(zonesR.zones);
      setAllDevices(devicesR.devices);
      setCacheNotice(null);
      setError(null);
    } catch {
      setCacheNotice(
        savedAtRef.current
          ? `Showing saved data from ${new Date(savedAtRef.current).toLocaleString()} — could not sync with the database.`
          : "Could not sync with the database.",
      );
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  }, [id, cacheOn]);

  useEffect(() => {
    if (cacheState !== "miss" && cacheState !== "off") return;
    loadFast();
    loadSlow();
    if (cacheOn) {
      const t = setInterval(() => { if (!document.hidden) void syncNow(); }, 5 * 60_000);
      return () => clearInterval(t);
    }
    const fast = setInterval(() => { if (!document.hidden) void loadFast(); }, 60_000);
    const slow = setInterval(() => { if (!document.hidden) void loadSlow(); }, 5 * 60_000);
    return () => {
      clearInterval(fast);
      clearInterval(slow);
    };
  }, [loadFast, loadSlow, cacheState, cacheOn, syncNow]);

  // Chat/alert history is loaded in bounded batches — NOT the whole history at once. Loading every
  // message on each open re-read tens of thousands of rows per visit and blew through the database's
  // daily read budget. Instead we load the most recent HISTORY_PAGE_SIZE * INITIAL_HISTORY_PAGES
  // messages per source up front, remember where we stopped, and fetch older ones only when the
  // parent taps "Load older messages".
  // Cursors/done are keyed by histKey(source, app): an app-filtered load
  // (WhatsApp only) keeps its own cursor and can never advance the all-apps
  // cursor past other apps' messages. histRangeDone[key] is the day-filter
  // start (ms, null = All days) whose range is fully loaded for that key.
  const [histCursor, setHistCursor] = useState<Record<string, Cursor | null>>({});
  const [histDone, setHistDone] = useState<Record<string, boolean>>({});
  const [histRangeDone, setHistRangeDone] = useState<Record<string, number | null>>({});
  const [loadingOlder, setLoadingOlder] = useState(false);

  // Load up to `pages` older pages for one source, starting from `start` (null = newest).
  // Respects the filters the parent sees: `sinceMs` is midnight of the chosen day filter
  // (null = "All days", no lower bound) and `app` is the chosen app (null = every app).
  // Paging stops as soon as a page's oldest message is older than `sinceMs` — the server
  // orders by captured time, so every later page is older still and everything from the
  // filter's first day onwards is already on the phone. The cursor is kept, so widening
  // the filter later carries on from exactly here instead of starting over. Returns the
  // cursor to continue from next time, whether the server ran out of pages (`done`),
  // whether the filter's range is fully loaded (`rangeDone`), how many messages this call
  // added for the chosen app inside the range (`added` — the number the button reports),
  // and whether a fetch failed.
  const loadHistoryPages = useCallback(
    async (
      source: MsgSource,
      start: Cursor | null,
      pages: number,
      sinceMs: number | null,
      app: string | null,
    ): Promise<{ cursor: Cursor | null; done: boolean; rangeDone: boolean; added: number; error: boolean }> => {
      let before = start?.before;
      let beforeId = start?.beforeId;
      let added = 0;
      for (let i = 0; i < pages; i++) {
        let r;
        try {
          // Server-side app filter: the batch is 3,000 items of this source
          // AND this app. Transient failures retry instead of ending the load.
          r = await retryPage(() =>
            api.getEvents(id, "message", HISTORY_PAGE_SIZE, {
              source,
              before,
              beforeId,
              ...(app ? { app: appValuesForLabel(app) } : {}),
            }),
          );
        } catch {
          return { cursor: before ? { before, beforeId: beforeId ?? null } : start, done: false, rangeDone: false, added, error: true };
        }
        const page = r.events as EventEnvelope<MessagePayload>[];
        // A page arrived from the server: saving may resume again, so this load
        // is kept even if "Clear local cache" was tapped earlier.
        if (page.length) cacheClearedRef.current = false;
        for (const e of page) {
          if (sinceMs !== null && new Date(e.capturedAt).getTime() < sinceMs) continue;
          if (app !== null && appName(e.payload.app) !== appName(app)) continue;
          added += 1;
        }
        if (source === "chat") setChatMsgs((prev) => mergeMsgs(prev, page));
        else setNotifMsgs((prev) => mergeMsgs(prev, page));
        if (!r.nextBefore) return { cursor: null, done: true, rangeDone: true, added, error: false };
        const oldest = page[page.length - 1];
        if (sinceMs !== null && oldest && new Date(oldest.capturedAt).getTime() < sinceMs) {
          return { cursor: { before: r.nextBefore, beforeId: r.nextBeforeId ?? null }, done: false, rangeDone: true, added, error: false };
        }
        before = r.nextBefore;
        beforeId = r.nextBeforeId;
      }
      return { cursor: { before: before ?? null, beforeId: beforeId ?? null }, done: false, rangeDone: false, added, error: false };
    },
    [id],
  );

  // Initial bounded load, once per device (seed only; cache hits hydrate instead).
  useEffect(() => {
    if (cacheState !== "miss" && cacheState !== "off") return;
    let cancelled = false;
    setHistCursor({});
    setHistDone({});
    setHistRangeDone({});
    (async () => {
      for (const source of ["chat", "notification"] as const) {
        const app = loadAppArg(activeApp);
        const { cursor, done, rangeDone } = await loadHistoryPages(source, null, INITIAL_HISTORY_PAGES, filterSinceMs, app);
        if (cancelled) return;
        const key = histKey(source, app);
        setHistCursor((prev) => ({ ...prev, [key]: cursor }));
        setHistDone((prev) => ({ ...prev, [key]: done }));
        if (rangeDone) setHistRangeDone((prev) => ({ ...prev, [key]: filterSinceMs }));
      }
      if (!cancelled) {
        bootedRef.current = true;
        setSeedDone(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, loadHistoryPages, cacheState]);

  // Feedback for the Chats-tab "Load more" button: how many messages the last tap added, and a
  // plain-words note. When both sources are done the button is replaced by "This is the end of
  // the list" instead of silently vanishing.
  const [loadMoreNote, setLoadMoreNote] = useState<string | null>(null);
  const [lastLoadAdded, setLastLoadAdded] = useState<number | null>(null);

  // Device list for the drawer's switcher (seed/off only; sync refreshes it when cached).
  useEffect(() => {
    if (cacheState === "hit" || cacheState === "checking") return;
    api
      .listDevices()
      .then((r) => setAllDevices(r.devices))
      .catch(() => {});
  }, [cacheState]);

  // Watchlist matches across ALL terms — the source for the Watchlist "All" browse view and the
  // nav badge (today's count). This scans+decrypts on the server, so it is fetched sparingly:
  // once on mount here, and again only when terms change (Watchlist calls back) — never on the
  // 10s poll.
  const [watchAll, setWatchAll] = useState<{ groups: WatchGroup[]; total: number } | null>(null);
  const loadWatchAll = useCallback(() => {
    if (cacheOn) {
      // Terms are tiny; matches are computed locally from cached events (no D1 scan).
      api.listWatchTerms(id).then((r) => setWatchTerms(r.terms)).catch(() => {});
      return;
    }
    api
      .getWatchMatches(id)
      .then((r) => setWatchAll({ groups: r.groups, total: r.totalMatches }))
      .catch(() => {});
  }, [id, cacheOn]);
  useEffect(() => {
    if (cacheState === "checking") return;
    loadWatchAll();
  }, [loadWatchAll, cacheState]);
  useEffect(() => {
    if (cacheOn && watchTerms) setWatchAll(computeWatch(watchTerms, chatMsgs, notifMsgs, calls));
  }, [cacheOn, watchTerms, chatMsgs, notifMsgs, calls]);

  // Safe zones: loaded on mount and after any change.
  const loadZones = useCallback(() => {
    api
      .listGeofences(id)
      .then((r) => setZones(r.zones))
      .catch(() => {});
  }, [id]);
  useEffect(() => {
    if (cacheState === "hit" || cacheState === "checking") return;
    loadZones();
  }, [loadZones, cacheState]);


  // Cache boot: hydrate from IndexedDB when present; otherwise take a sync checkpoint BEFORE
  // seeding, so events arriving during the seed are fetched by the next incremental sync.
  useEffect(() => {
    if (cacheState !== "checking") return;
    let cancelled = false;
    (async () => {
      const snap = await loadSnapshot(id);
      if (cancelled) return;
      if (snap) {
        cursorRef.current = { after: snap.cursorAfter, afterId: snap.cursorAfterId };
        savedAtRef.current = snap.savedAt;
        setCacheSavedAt(snap.savedAt);
        setDevice(snap.device);
        setBlocked(snap.device?.blockedApps ?? []);
        setAllDevices(snap.allDevices);
        setChatMsgs(snap.chatMsgs);
        // Drop any SMS a snapshot saved before SMS got its own tab.
        setNotifMsgs(snap.notifMsgs.filter((e) => (e.source ?? e.payload.source) !== "sms"));
        setCalls(snap.calls);
        setMediaEvents(snap.mediaEvents);
        setEvents(snap.locations);
        setCrossings(snap.crossings);
        setUsage(snap.usage);
        setStatusEvt(snap.statusEvt);
        setWatchAll(snap.watchAll);
        setZones(snap.zones);
        setHistCursor(migrateHistKeys(snap.histCursor));
        setHistDone(migrateHistKeys(snap.histDone));
        bootedRef.current = true;
        seedOkRef.current = true;
        setCacheState("hit");
        setSeedDone(true);
      } else {
        try {
          const cp = await api.syncDevice(id, null, null, true);
          if (cancelled) return;
          cursorRef.current = { after: cp.nextAfter, afterId: cp.nextAfterId };
          seedOkRef.current = true;
          setDevice(cp.device);
          setBlocked(cp.device.blockedApps ?? []);
        } catch {
          // Seed loads below will surface the error; cursor stays null and sync retries later.
        }
        if (!cancelled) setCacheState("miss");
      }
    })();
    return () => { cancelled = true; };
  }, [id, cacheState]);

  useEffect(() => {
    if (cacheState === "hit") void syncNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheState]);

  // Persist the snapshot (debounced) whenever displayed data changes.
  useEffect(() => {
    // While a full load is running, wait until it finishes — otherwise the
    // snapshot would be saved half-loaded over and over as pages arrive.
    if (!cacheOn || cacheClearedRef.current || !bootedRef.current || !seedOkRef.current || loadingAllRef.current) return;
    if (cacheState !== "hit" && cacheState !== "miss") return;
    const t = setTimeout(() => {
      const savedAt = new Date().toISOString();
      const snap: DeviceSnapshot = {
        version: 1, deviceId: id, savedAt,
        cursorAfter: cursorRef.current.after, cursorAfterId: cursorRef.current.afterId,
        device, allDevices, chatMsgs, notifMsgs, calls, mediaEvents,
        locations: events, crossings, usage, statusEvt, watchAll, zones, histCursor, histDone,
      };
      void saveSnapshot(snap).then((ok) => {
        if (ok) {
          savedAtRef.current = savedAt;
          setCacheSavedAt(savedAt);
          setCacheSaveError(null);
        } else {
          setCacheSaveError(
            "Could not save the local copy in this browser — the browser refused to store it (the saved copy may be too big). Your messages are still safe on the server, but they may not be here after you sign out. Try freeing browser storage, or tap “Force reload from database”.",
          );
        }
      });
    }, 1000);
    return () => clearTimeout(t);
  }, [cacheOn, cacheState, id, device, allDevices, chatMsgs, notifMsgs, calls, mediaEvents, events, crossings, usage, statusEvt, watchAll, zones, histCursor, histDone, loadingAll]);

  async function toggleCache(on: boolean) {
    setCacheEnabled(on);
    setCacheOn(on);
    cacheClearedRef.current = false;
    bootedRef.current = false;
    seedOkRef.current = false;
    setSeedDone(false);
    setCacheSaveError(null);
    if (!on) {
      await clearSnapshot(id);
      setCacheSavedAt(null);
      savedAtRef.current = null;
      setCacheState("off");
    } else {
      setCacheState("checking");
    }
  }

  async function forceReloadCache() {
    await clearSnapshot(id);
    cacheClearedRef.current = false;
    bootedRef.current = false;
    seedOkRef.current = false;
    setSeedDone(false);
    setCacheSaveError(null);
    setChatMsgs([]); setNotifMsgs([]); setCalls([]); setMediaEvents([]);
    mediaCursorRef.current = { cursor: { before: null, beforeId: null }, exhausted: false, started: false };
    setMediaHasMore(false); setMediaNote(null); setMediaProgress(null);
    setEvents([]); setCrossings([]); setUsage([]); setStatusEvt(null); setWatchAll(null);
    setCacheNotice(null);
    setCacheState("checking");
  }

  async function clearCacheOnly() {
    await clearSnapshot(id);
    cacheClearedRef.current = true;
    setCacheSavedAt(null);
    savedAtRef.current = null;
    setCacheSaveError(null);
    setCacheNotice("Local cache cleared. D1 data is untouched; the next load will save a fresh copy.");
  }

  // "Load everything": force a full load for the chosen date range, bypassing the incremental
  // sync (which only fetches events received after the cache cursor) and the bounded history
  // (which only ever pulls the newest batch per source). It pages backwards through
  // the server's event list per kind — the server orders by captured_at, so once a page's
  // oldest event is older than the range, every later page is older still and we can stop.
  // Everything merges into the same state the tabs read, so chats, alerts, calls, locations,
  // media and the Today timeline all show the loaded range, and the local cache then saves it.
  // Nothing is deleted; the database is only read, from the server being viewed right now.
  const loadEverything = useCallback(async () => {
    if (loadingAll) return;
    const [fromMs, toMs] = loadRangeBounds(loadRange, loadDay);
    const label = loadRangeLabel(loadRange, loadDay);
    const serverName = servers.find((s) => s.id === currentServerId)?.name ?? currentServerId;
    loadAllCancelRef.current = false;
    loadingAllRef.current = true;
    setLoadingAll(true);
    setLoadAllResult(null);
    setLoadAllError(null);
    setLoadAllProgress("Starting…");
    const counts = { chat: 0, notif: 0, calls: 0, locations: 0, media: 0, usage: 0, crossings: 0 };
    let batches = 0;
    let hitCap = false;
    let stopped = false;
    const total = () =>
      counts.chat + counts.notif + counts.calls + counts.locations + counts.media + counts.usage + counts.crossings;
    const inRange = (at: string) => {
      const t = new Date(at).getTime();
      return t >= fromMs && t < toMs;
    };
    try {
      // Messages, per source (same split as the history loader).
      for (const source of ["chat", "notification"] as const) {
        let before: string | null = null;
        let beforeId: string | null = null;
        let exhausted = false;
        let pages = 0;
        while (pages < LOAD_ALL_MSG_PAGES && !loadAllCancelRef.current) {
          const r = await retryPage(
            () => api.getEvents(id, "message", HISTORY_PAGE_SIZE, { source, before, beforeId }),
            { shouldStop: () => loadAllCancelRef.current },
          );
          batches += 1;
          const page = r.events as EventEnvelope<MessagePayload>[];
          const kept = page.filter((e) => inRange(e.capturedAt));
          if (kept.length) {
            if (source === "chat") setChatMsgs((prev) => mergeMsgs(prev, kept));
            else setNotifMsgs((prev) => mergeMsgs(prev, kept));
            counts[source === "chat" ? "chat" : "notif"] += kept.length;
            setLoadAllProgress(
              `Loading… ${total().toLocaleString()} events so far — ${batches} ${batches === 1 ? "batch" : "batches"} of up to ${HISTORY_PAGE_SIZE.toLocaleString()}.`,
            );
          }
          pages += 1;
          if (!r.nextBefore) {
            exhausted = true;
            break;
          }
          const oldest = page[page.length - 1];
          if (oldest && new Date(oldest.capturedAt).getTime() < fromMs) break;
          before = r.nextBefore;
          beforeId = r.nextBeforeId;
        }
        if (pages >= LOAD_ALL_MSG_PAGES) hitCap = true;
        if (loadAllCancelRef.current) {
          stopped = true;
          break;
        }
        // Remember where this source stopped so "Load older messages" continues from there
        // instead of re-fetching; only mark it fully done when the server ran out of pages.
        // Load everything is all-apps, so it records the all-apps cursor only;
        // app-filtered cursors stay exactly where their own loads left them.
        const key = histKey(source, null);
        setHistCursor((prev) => ({ ...prev, [key]: before ? { before, beforeId } : prev[key] }));
        if (exhausted) setHistDone((prev) => ({ ...prev, [key]: true }));
      }

      // Other kinds, newest-first, same paging. The state caps here are far above the everyday
      // sync caps (100 calls, 200 locations) so a full load isn't silently dropped.
      const loadKind = async <P,>(
        kind: string,
        key: "calls" | "locations" | "media" | "crossings",
        apply: (kept: EventEnvelope<P>[]) => void,
      ) => {
        let before: string | null = null;
        let beforeId: string | null = null;
        let pages = 0;
        while (pages < LOAD_ALL_PAGES && !loadAllCancelRef.current) {
          const r = await retryPage(() => api.getEvents(id, kind, HISTORY_PAGE_SIZE, { before, beforeId }), {
            shouldStop: () => loadAllCancelRef.current,
          });
          batches += 1;
          const page = r.events as EventEnvelope<P>[];
          const kept = page.filter((e) => inRange(e.capturedAt));
          if (kept.length) {
            apply(kept);
            counts[key] += kept.length;
            setLoadAllProgress(
              `Loading… ${total().toLocaleString()} events so far — ${batches} ${batches === 1 ? "batch" : "batches"} of up to ${HISTORY_PAGE_SIZE.toLocaleString()}.`,
            );
          }
          pages += 1;
          if (!r.nextBefore) break;
          const oldest = page[page.length - 1];
          if (oldest && new Date(oldest.capturedAt).getTime() < fromMs) break;
          before = r.nextBefore;
          beforeId = r.nextBeforeId;
        }
        if (pages >= LOAD_ALL_PAGES) hitCap = true;
      };
      if (!loadAllCancelRef.current) {
        await loadKind<CallPayload>("call", "calls", (kept) =>
          setCalls((prev) => mergeEvents(prev, kept, LOAD_ALL_STATE_CAP)),
        );
      }
      if (!loadAllCancelRef.current) {
        await loadKind<LocationPayload>("location", "locations", (kept) =>
          setEvents((prev) => mergeEvents(prev, kept, LOAD_ALL_STATE_CAP)),
        );
      }
      if (!loadAllCancelRef.current) {
        await loadKind<MediaPayload>("media", "media", (kept) =>
          setMediaEvents((prev) => mergeEvents(prev, kept, LOAD_ALL_STATE_CAP)),
        );
      }
      if (!loadAllCancelRef.current) {
        await loadKind<GeofencePayload>("geofence", "crossings", (kept) =>
          setCrossings((prev) => mergeEvents(prev, kept, LOAD_ALL_STATE_CAP)),
        );
      }
      // App usage: keep the newest value per app inside the range (same rule as the usage panel).
      if (!loadAllCancelRef.current) {
        const usageKept: EventEnvelope<AppUsagePayload>[] = [];
        let before: string | null = null;
        let beforeId: string | null = null;
        let pages = 0;
        while (pages < LOAD_ALL_PAGES && !loadAllCancelRef.current) {
          const r = await retryPage(() => api.getEvents(id, "app_usage", HISTORY_PAGE_SIZE, { before, beforeId }), {
            shouldStop: () => loadAllCancelRef.current,
          });
          batches += 1;
          const page = r.events as EventEnvelope<AppUsagePayload>[];
          const kept = page.filter((e) => inRange(e.capturedAt));
          if (kept.length) {
            usageKept.push(...kept);
            counts.usage += kept.length;
            setLoadAllProgress(
              `Loading… ${total().toLocaleString()} events so far — ${batches} ${batches === 1 ? "batch" : "batches"} of up to ${HISTORY_PAGE_SIZE.toLocaleString()}.`,
            );
          }
          pages += 1;
          if (!r.nextBefore) break;
          const oldest = page[page.length - 1];
          if (oldest && new Date(oldest.capturedAt).getTime() < fromMs) break;
          before = r.nextBefore;
          beforeId = r.nextBeforeId;
        }
        if (pages >= LOAD_ALL_PAGES) hitCap = true;
        if (usageKept.length) setUsage(aggregateUsage(usageKept));
      }
      // Latest status only — the panels show the most recent check-in, not a history.
      if (!loadAllCancelRef.current) {
        const s = await api.getEvents(id, "status", 1);
        if (s.events[0]) setStatusEvt(s.events[0] as EventEnvelope<StatusPayload>);
      }
      if (loadAllCancelRef.current) stopped = true;

      // Show the loaded range: the day filter is "from this day onwards", so pointing it at the
      // range start makes the loaded chats, alerts and calls visible (it stays "all" for All days).
      if (total() > 0) {
        cacheClearedRef.current = false;
        setDayFilter(loadRange === "all" ? "all" : new Date(fromMs).toDateString());
      }
      const parts: string[] = [];
      if (counts.chat) parts.push(pluralize(counts.chat, "chat message"));
      if (counts.notif) parts.push(pluralize(counts.notif, "alert"));
      if (counts.calls) parts.push(pluralize(counts.calls, "call"));
      if (counts.locations) parts.push(pluralize(counts.locations, "location"));
      if (counts.media) parts.push(pluralize(counts.media, "media item"));
      if (counts.usage) parts.push(pluralize(counts.usage, "app-usage record"));
      if (counts.crossings) parts.push(pluralize(counts.crossings, "zone crossing"));
      setLoadAllResult(
        stopped
          ? `Stopped early — loaded ${total().toLocaleString()} events for ${label} so far. Open Chats, Alerts, Calls or Location to see them.`
          : total() > 0
            ? `Loaded ${total().toLocaleString()} events for ${label}: ${joinList(parts)}.` +
              (hitCap
                ? ` Stopped at the safety limit for one tap (about ${LOAD_ALL_MSG_CAP.toLocaleString()} messages per source, ${LOAD_ALL_KIND_CAP.toLocaleString()} per other kind, in batches of ${HISTORY_PAGE_SIZE.toLocaleString()}) — pick a shorter range, or use “Load older messages” in Chats to carry on.`
                : " Open Chats, Alerts, Calls or Location to see them.")
            : `Nothing captured for ${lowerFirst(label)}.`,
      );
    } catch {
      setLoadAllError(
        `Could not finish loading from ${serverName} — check your connection and try again. What did load is kept.`,
      );
    } finally {
      loadingAllRef.current = false;
      setLoadingAll(false);
      setLoadAllProgress(null);
    }
  }, [id, loadRange, loadDay, loadingAll, currentServerId, servers]);

  async function saveZone() {
    if (!zoneName.trim() || !pendingCenter) return;
    try {
      await api.createGeofence(id, {
        name: zoneName.trim(),
        lat: pendingCenter.lat,
        lon: pendingCenter.lon,
        radiusM: zoneRadius,
      });
      setZoneName("");
      setPendingCenter(null);
      setPlacing(false);
      loadZones();
    } catch {
      /* surfaced by the empty list staying as-is */
    }
  }

  async function removeZone(zoneId: string) {
    await api.deleteGeofence(id, zoneId).catch(() => undefined);
    loadZones();
  }

  const mapZones: Zone[] = useMemo(
    () => zones.map((z) => ({ id: z.id, name: z.name, lat: z.lat, lon: z.lon, radiusM: z.radiusM })),
    [zones],
  );

  // Capture settings come from the device; adopt them once on load, then the toggles own the state
  // (so the 10s poll can't clobber a change in flight).
  useEffect(() => {
    if (!captureLoaded.current && device?.captureSettings) {
      // device.captureSettings is the full remote config; seed ONLY the flat
      // media fields so no stale nested media{} rides along on save.
      const flat = pickFlatCaptureSettings(device.captureSettings);
      setCapture(flat);
      captureSaved.current = flat;
      captureLoaded.current = true;
    }
  }, [device]);

  useEffect(() => {
    if (!hiddenRulesLoaded.current && device?.captureSettings) {
      const raw = (device.captureSettings as unknown as Record<string, unknown>).hiddenNotifications;
      if (Array.isArray(raw)) {
        setHiddenRules(raw.filter((r): r is HiddenNotificationRule =>
          !!r && typeof r === "object" &&
          typeof (r as HiddenNotificationRule).id === "string" &&
          typeof (r as HiddenNotificationRule).pattern === "string"));
      }
      hiddenRulesLoaded.current = true;
    }
  }, [device]);

  async function saveHiddenRules(next: HiddenNotificationRule[]) {
    const prev = hiddenRules;
    setHiddenRules(next);
    setHiddenRuleError(null);
    try {
      await api.setDeviceConfig(id, { hiddenNotifications: next });
    } catch {
      setHiddenRules(prev);
      setHiddenRuleError("Could not save hidden-notification rules. Your change was not saved.");
    }
  }

  async function saveCapture(next: CaptureSettings) {
    // Send ONLY the flat fields — never nested sections or version.
    const flat = pickFlatCaptureSettings(next);
    setCapture(flat);
    setCaptureError(null);
    try {
      const res = await api.setCaptureSettings(id, flat);
      const confirmed = pickFlatCaptureSettings(res?.captureSettings ?? flat);
      captureSaved.current = confirmed;
      setCapture(confirmed);
    } catch {
      // Surface the failure and revert to the last server-confirmed values
      // instead of leaving a toggle showing a change that never saved.
      setCapture(captureSaved.current);
      setCaptureError("Could not save capture settings. Your change was not saved — check the connection and try again.");
    }
  }

  // How many matches landed today, for the Watchlist nav badge. Recomputed, never stored, so it
  // follows the local day without any reset.
  const watchToday = useMemo(() => {
    if (!watchAll) return 0;
    const today = new Date().toDateString();
    let n = 0;
    for (const g of watchAll.groups) {
      for (const m of g.matches) if (new Date(m.capturedAt).toDateString() === today) n += 1;
    }
    return n;
  }, [watchAll]);

  // Today's zone enter/leave count (for the Location nav badge).
  const geoToday = useMemo(() => {
    const today = new Date().toDateString();
    return crossings.filter((x) => new Date(x.capturedAt).toDateString() === today).length;
  }, [crossings]);
  // The most recent crossing, if it happened within the last 2 hours — surfaced as a banner.
  const recentCrossing = useMemo(() => {
    const top = crossings[0];
    if (!top) return null;
    const ageMin = (Date.now() - new Date(top.capturedAt).getTime()) / 60_000;
    return ageMin <= 120 ? top : null;
  }, [crossings]);
  // Close the drawer whenever the section or the device changes.
  useEffect(() => {
    setDrawerOpen(false);
  }, [tab, id]);

  async function sendCmd(type: "lock" | "unlock") {
    setCmdStatus("Sending…");
    try {
      await api.sendCommand(id, type);
      setCmdStatus(`"${type}" sent. The phone applies it within about a minute.`);
    } catch {
      setCmdStatus("Could not send the command. Try again.");
    }
  }

  async function relink() {
    setRelinkBusy(true);
    try {
      const r = await api.relinkDevice(id);
      setPairCode(r.pairCode);
      await loadFast();
    } catch {
      setError("Could not generate a pairing code. Try again.");
    } finally {
      setRelinkBusy(false);
    }
  }

  async function removeDevice() {
    const name = device?.name ?? "this device";
    if (!window.confirm(`Delete ${name}? This removes the device and everything it reported. This can't be undone.`)) {
      return;
    }
    setDeleteBusy(true);
    try {
      await api.deleteDevice(id);
      await clearSnapshot(id);
      navigate("/devices");
    } catch {
      setError("Could not delete the device. Try again.");
      setDeleteBusy(false);
    }
  }

  const points: Point[] = useMemo(
    () =>
      events.map((e) => ({
        lat: e.payload.lat,
        lon: e.payload.lon,
        capturedAt: e.capturedAt,
        accuracyM: e.payload.accuracyM,
        place: e.payload.place,
      })),
    [events],
  );
  const latest = events[0];
  const locDayOptions = useMemo(() => locationDayOptions(points), [points]);
  const mapPoints = useMemo(
    () => filterPointsByDay(points, locDay),
    [points, locDay],
  );
  const historyEvents = useMemo(
    () => filterPointsByDay(events, locDay),
    [events, locDay],
  );
  const locDayLabel =
    locDayOptions.find((o) => o.value === locDay)?.label ?? "All days";

  const conversations = useMemo(() => {
    const base = buildConversations(chatMsgs);
    const allMessenger = buildMessengerAllConversation(chatMsgs);
    // The combined Messenger view goes first, so it is the first row in the
    // Messenger list (and in "All apps") instead of being buried under the
    // junk-named conversations it gathers together.
    return allMessenger ? [allMessenger, ...base] : base;
  }, [chatMsgs]);
  // Chats are browsed per app: choose an app, then a conversation. The app picker lists every app
  // we have ANY captured data for — on-screen chats AND alert-only apps (ones the child got a
  // notification from but whose chat was never opened on screen, so no conversation exists). This
  // means an app the child actually uses always shows in the picker, not only the chatty ones, and
  // it costs nothing extra: these alerts are already loaded for the Alerts tab. It is not day-
  // filtered — picking a day narrows the conversation list, never the app list.
  const chatApps = useMemo(() => {
    const latest = new Map<string, number>();
    for (const c of conversations) {
      const t = new Date(c.last.at).getTime();
      latest.set(c.app, Math.max(latest.get(c.app) ?? 0, t));
    }
    for (const m of notifMsgs) {
      const app = m.payload.app;
      if (!app) continue;
      const t = new Date(m.capturedAt).getTime();
      latest.set(app, Math.max(latest.get(app) ?? 0, t));
    }
    return [...latest.entries()].sort((a, b) => b[1] - a[1]).map(([app]) => app);
  }, [conversations, notifMsgs]);
  const activeApp =
    chatApp === ALL_APPS
      ? ALL_APPS
      : chatApp && (chatApps.includes(chatApp) || isMainChatLabel(appName(chatApp)))
        ? chatApp
        : chatApps[0] ?? null;
  const chatCountByLabel = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of conversations) counts.set(appName(c.app), (counts.get(appName(c.app)) ?? 0) + 1);
    return counts;
  }, [conversations]);
  const appConvs = useMemo(
    () =>
      activeApp === ALL_APPS
        ? conversations
        : conversations.filter((c) => appName(c.app) === appName(activeApp as string)),
    [conversations, activeApp],
  );
  // Does the chosen app have alerts (notifications)? If it has no on-screen chats, we point the
  // parent to the Alerts tab instead of showing a bare "nothing here". "All apps" never
  // takes this shortcut — with no chats at all there is nothing to point at.
  const activeAppHasAlerts = useMemo(
    () =>
      !!activeApp &&
      activeApp !== ALL_APPS &&
      notifMsgs.some((m) => appName(m.payload.app) === appName(activeApp)),
    [notifMsgs, activeApp],
  );
  // Type in the list search, and remember the word under the app it was
  // typed for, so it is still there when the parent comes back to this app.
  const setListSearch = useCallback((v: string) => {
    setChatListSearch(v);
    if (activeApp) chatSearchByAppRef.current[activeApp] = v;
  }, [activeApp]);
  // Switch apps without losing the search: save this app's word, open the
  // other app, and restore the word typed there (if any) — never blank it.
  const switchChatApp = useCallback((next: string) => {
    if (activeApp) chatSearchByAppRef.current[activeApp] = chatListSearch;
    setChatApp(next);
    setSelectedConv(null);
    setChatListSearch(chatSearchByAppRef.current[next] ?? "");
  }, [activeApp, chatListSearch, setSelectedConv]);
  const openConv = selectedConv ? conversations.find((c) => c.key === selectedConv) ?? null : null;
  // When a conversation is opened (e.g. from the Today timeline), switch the app selector to match.
  useEffect(() => {
    if (!selectedConv) return;
    const c = conversations.find((x) => x.key === selectedConv);
    if (c) setChatApp(c.app);
  }, [selectedConv, conversations]);

  // Everything of kind "message" that is currently loaded (chats + alerts), for the day filter and
  // the Today raw feed, which treat all messages together.
  const messages = useMemo(() => [...chatMsgs, ...notifMsgs], [chatMsgs, notifMsgs]);

  // The distinct days present across chats, alerts and calls — fed into the day filter.
  const dayOptions = useMemo(() => {
    const set = new Set<string>();
    for (const m of messages) set.add(new Date(m.capturedAt).toDateString());
    for (const c of calls) set.add(new Date(c.capturedAt).toDateString());
    return [...set].sort((a, b) => new Date(b).getTime() - new Date(a).getTime());
  }, [messages, calls]);
  // Safety: a <select> whose value matches no <option> silently displays the first option ("All
  // days") while the real state is unchanged — so the box would show "All days" but still filter to
  // a day with nothing in it, and re-picking "All days" would fire no change. Clamp to "all"
  // whenever the chosen day isn't an available option, so what is shown always matches what filters.
  const effectiveDay = dayFilter === "all" || dayOptions.includes(dayFilter) ? dayFilter : "all";
  // The day filter is a FROM-this-day-onwards range, not a single day: picking a date shows
  // everything from that date up to now ("All days" = no lower bound). So "Dec 1" on a Snapchat
  // chat shows every Snapchat message from Dec 1 to today, not only Dec 1.
  const onDay = useCallback(
    (iso: string) => effectiveDay === "all" || startOfDayMs(iso) >= startOfDayMs(effectiveDay),
    [effectiveDay],
  );
  // Midnight of the day filter, or null for "All days" (no lower bound). "Load more" only
  // pulls messages from this day onwards, so "Since yesterday" loads yesterday-till-now
  // and stops there, "Since Nov 11" loads Nov 11-till-now, and "All days" loads everything.
  const filterSinceMs = effectiveDay === "all" ? null : startOfDayMs(effectiveDay);

  const loadAllCalls = useCallback(async () => {
    if (loadingAllCalls) return;
    const sinceMs = filterSinceMs;
    const state = callsCursorRef.current;
    if (state.exhaustedAll || (sinceMs !== null && state.doneSinceMs !== null && state.doneSinceMs <= sinceMs)) {
      setLoadAllCallsNote("All calls for this filter are already loaded — this is the end of the list.");
      return;
    }
    loadAllCallsCancelRef.current = false;
    setLoadingAllCalls(true);
    setLoadAllCallsNote(null);
    setLoadAllCallsProgress("Loading all calls…");
    try {
      const r = await loadAllPages<EventEnvelope<CallPayload>>(
        (cursor) =>
          api.getEvents(id, "call", HISTORY_PAGE_SIZE, {
            before: cursor.before,
            beforeId: cursor.beforeId,
          }) as Promise<{ events: EventEnvelope<CallPayload>[]; nextBefore: string | null; nextBeforeId: string | null }>,
        {
          startCursor: state.cursor,
          sinceMs,
          shouldStop: () => loadAllCallsCancelRef.current,
          onBatch: (kept, progress) => {
            if (kept.length) {
              setCalls((prev) =>
                mergeEvents(prev, kept, LOAD_ALL_STATE_CAP),
              );
            }
            setLoadAllCallsProgress(
              `Loading all calls… ${progress.total.toLocaleString()} loaded — ${progress.pages} ${progress.pages === 1 ? "batch" : "batches"} of up to ${HISTORY_PAGE_SIZE.toLocaleString()}.`,
            );
          },
        },
      );
      state.cursor = r.cursor;
      if (r.exhausted && sinceMs === null) state.exhaustedAll = true;
      if (r.exhausted && sinceMs !== null) state.doneSinceMs = sinceMs;
      setLoadAllCallsNote(
        r.stopped
          ? `Stopped — loaded ${r.total.toLocaleString()} calls so far. Tap the load-all icon again to carry on.`
          : r.hitCap
            ? `Loaded ${r.total.toLocaleString()} calls and stopped at the safety limit for one tap (about ${LOAD_ALL_CALLS_CAP.toLocaleString()} calls). Tap the load-all icon again to carry on older.`
            : `Loaded ${r.total.toLocaleString()} calls — all calls for this filter are loaded.`,
      );
    } catch {
      setLoadAllCallsNote("Could not finish loading calls — check your connection and tap the load-all icon to carry on. What did load is kept.");
    } finally {
      setLoadingAllCalls(false);
      setLoadAllCallsProgress(null);
    }
  }, [id, filterSinceMs, loadingAllCalls]);

  // "Load more media": one more 3,000 batch of older media metadata.
  // "Load all media": keep paging (34-batch cap per tap, Stop keeps what
  // loaded). Files stay lazy in the Media component.
  const loadMediaPages = useCallback(
    async (all: boolean) => {
      if (loadingMedia) return;
      const state = mediaCursorRef.current;
      if (state.exhausted) {
        setMediaNote("All media is already loaded — this is the end of the list.");
        setMediaHasMore(false);
        return;
      }
      mediaCancelRef.current = false;
      setLoadingMedia(true);
      setMediaNote(null);
      setMediaProgress(all ? "Loading all media…" : "Loading more media…");
      try {
        const r = await loadAllPages<EventEnvelope<MediaPayload>>(
          (cursor) =>
            api.getEvents(id, "media", HISTORY_PAGE_SIZE, {
              before: cursor.before,
              beforeId: cursor.beforeId,
            }) as Promise<{ events: EventEnvelope<MediaPayload>[]; nextBefore: string | null; nextBeforeId: string | null }>,
          {
            startCursor: state.cursor,
            maxPages: all ? LOAD_ALL_MEDIA_PAGES : 1,
            shouldStop: () => mediaCancelRef.current,
            onBatch: (kept, progress) => {
              if (kept.length) {
                setMediaEvents((prev) => mergeEvents(prev, kept, LOAD_ALL_STATE_CAP));
              }
              setMediaProgress(
                `Loading media… ${progress.total.toLocaleString()} more loaded — ${progress.pages} ${progress.pages === 1 ? "batch" : "batches"} of up to ${HISTORY_PAGE_SIZE.toLocaleString()}.`,
              );
            },
          },
        );
        state.started = true;
        state.cursor = r.cursor;
        if (r.exhausted) state.exhausted = true;
        setMediaHasMore(!r.exhausted);
        setMediaNote(
          r.stopped
            ? `Stopped — loaded ${r.total.toLocaleString()} more media items so far. Tap “Load all media” to carry on.`
            : r.hitCap
              ? `Loaded ${r.total.toLocaleString()} more media items and stopped at the safety limit for one tap (about ${LOAD_ALL_MEDIA_CAP.toLocaleString()} items). Tap “Load all media” again to carry on older.`
              : r.exhausted
                ? `Loaded ${r.total.toLocaleString()} more media items — all media is loaded.`
                : `Loaded ${r.total.toLocaleString()} more media items. Older media may still exist — tap “Load more media” or “Load all media”.`,
        );
      } catch {
        setMediaNote("Could not finish loading media — check your connection and tap “Load more media” to carry on. What did load is kept.");
      } finally {
        setLoadingMedia(false);
        setMediaProgress(null);
      }
    },
    [id, loadingMedia],
  );
  const loadMoreMedia = useCallback(() => void loadMediaPages(false), [loadMediaPages]);
  const loadAllMedia = useCallback(() => void loadMediaPages(true), [loadMediaPages]);
  // Oldest message loaded so far per source (state is newest-first, so the last row is oldest).
  const oldestLoadedMs: Record<MsgSource, number | null> = {
    chat: chatMsgs.length ? new Date(chatMsgs[chatMsgs.length - 1].capturedAt).getTime() : null,
    notification: notifMsgs.length ? new Date(notifMsgs[notifMsgs.length - 1].capturedAt).getTime() : null,
  };
  // A source has nothing more to load for the CURRENT filter when the server ran out of pages
  // for it, or its oldest loaded message is already older than the filter's first day — pages
  // come newest-first, so everything from that day onwards is already on the phone. Picking
  // an earlier day (or "All days") makes this false again and loading carries on from the
  // saved cursor, so nothing is ever re-fetched.
  // Done for the CURRENT app selection: that key's server list ran out, its
  // day range was fully walked, or (all-apps only) the oldest loaded message
  // already predates the day filter. An app-filtered key never borrows the
  // all-apps oldest-loaded proof — other apps' history says nothing about
  // whether this app's range is fully loaded.
  const sourceRangeDone = (source: MsgSource): boolean => {
    const app = loadAppArg(activeApp);
    const key = histKey(source, app);
    if (histDone[key]) return true;
    if (key in histRangeDone) {
      const doneSince = histRangeDone[key];
      // Range completed from an earlier-or-equal start covers this filter too.
      if (doneSince === null || (filterSinceMs !== null && doneSince <= filterSinceMs)) return true;
    }
    return (
      app === null &&
      filterSinceMs !== null &&
      oldestLoadedMs[source] !== null &&
      (oldestLoadedMs[source] as number) < filterSinceMs
    );
  };
  const moreHistory = !sourceRangeDone("chat") || !sourceRangeDone("notification");

  // One tap loads the next batch and appends it to the local cache, so the parent never has
  // to open each conversation to load its older messages. It continues from the saved
  // cursors, so after "Load everything" stops at its cap this button picks up exactly where
  // that left off — and it stops at the day filter's first day instead of loading the whole
  // history when the parent only asked for one day. This button lives on the Chats tab, so
  // the count it reports is ON-SCREEN CHAT messages for the chosen app only ("Loaded 120
  // more WhatsApp chat messages"). Notification messages are fetched alongside in the
  // background because the Alerts tab has no loader of its own — but they are never
  // counted as chat messages here. When a tap loads notifications and no chats (an app
  // that only sends notifications), the note says so plainly instead of claiming
  // chat messages were loaded. (Messenger chats are captured too — see "All
  // Messenger messages" — so a Messenger tap with no new chats in that batch
  // still means no new chats, not that Messenger never chats.) A note from the last tap belongs to
  // the old filter, so changing the day or the app clears it.
  const loadOlderHistory = useCallback(async () => {
    if (loadingOlder) return;
    setLoadingOlder(true);
    setLoadMoreNote(null);
    try {
      let chatAdded = 0;
      let notifAdded = 0;
      let errored = false;
      let stillMore = false;
      const app = loadAppArg(activeApp);
      for (const source of ["chat", "notification"] as const) {
        if (sourceRangeDone(source)) continue;
        const key = histKey(source, app);
        const { cursor, done, rangeDone, added: n, error } = await loadHistoryPages(
          source,
          histCursor[key] ?? null,
          OLDER_HISTORY_PAGES,
          filterSinceMs,
          app,
        );
        if (source === "chat") chatAdded += n;
        else notifAdded += n;
        if (error) errored = true;
        if (!done && !rangeDone) stillMore = true;
        setHistCursor((prev) => ({ ...prev, [key]: cursor }));
        setHistDone((prev) => ({ ...prev, [key]: done }));
        if (rangeDone) setHistRangeDone((prev) => ({ ...prev, [key]: filterSinceMs }));
      }
      setLastLoadAdded(chatAdded);
      const appLabel = activeApp && activeApp !== ALL_APPS ? appName(activeApp) : null;
      const notifBit =
        notifAdded > 0
          ? ` (${notifAdded.toLocaleString()} more ${appLabel ? `${appLabel} ` : ""}notification messages loaded for Alerts.)`
          : "";
      if (errored) {
        setLoadMoreNote("Could not load more — check your connection and try again.");
      } else if (chatAdded > 0) {
        setLoadMoreNote(
          `Loaded ${chatAdded.toLocaleString()} more ${appLabel ? `${appLabel} ` : ""}chat messages — tap again to load more.${notifBit}`,
        );
      } else if (notifAdded > 0) {
        setLoadMoreNote(
          `No new ${appLabel ? `${appLabel} ` : ""}chat messages in this batch — loaded ${notifAdded.toLocaleString()} more notification messages instead, see Alerts. Tap again to keep loading.`,
        );
      } else if (stillMore) {
        setLoadMoreNote(
          appLabel
            ? `No new ${appLabel} chat messages in this batch — tap again to keep loading.`
            : "No new chat messages in this batch — tap again to keep loading.",
        );
      }
    } finally {
      setLoadingOlder(false);
    }
  }, [loadingOlder, histDone, histCursor, loadHistoryPages, filterSinceMs, activeApp, sourceRangeDone]);

  // "Load all messages": tap once and the page keeps tapping "Load more" by itself — wait
  // for each batch, then tap again — until the server has nothing more for the chosen day
  // and app filters, or the parent taps Stop. It reuses exactly the same per-tap loader
  // as the manual button (same page size, same cursors, same filters), so after "Load
  // everything" stops at its 100,000-message cap this carries on from the saved cursor
  // instead of starting over, and the local cache saves each batch as it lands (the same
  // debounced snapshot the manual button relies on — nothing is saved half-loaded).
  // Safety cap: one run stops after this many taps even if the server keeps returning
  // pages, so a runaway loop can never pull unbounded history; tapping again carries on.
  const MAX_AUTO_TAPS = 250;
  const [autoLoading, setAutoLoading] = useState(false);
  const [autoProgress, setAutoProgress] = useState<string | null>(null);
  const autoCancelRef = useRef(false);
  const autoRunningRef = useRef(false);
  // The loop reads the live filter values through these refs so it stops (instead of
  // loading for the wrong filter) when the parent changes the day or app mid-run.
  const filterSinceMsRef = useRef(filterSinceMs);
  const activeAppRef = useRef(activeApp);
  useEffect(() => {
    filterSinceMsRef.current = filterSinceMs;
  }, [filterSinceMs]);
  useEffect(() => {
    activeAppRef.current = activeApp;
  }, [activeApp]);

  const loadAllOlderHistory = useCallback(async () => {
    if (autoRunningRef.current || loadingOlder) return;
    // Snapshot the filters this run loads for; the loop stops if they change.
    const startSinceMs = filterSinceMs;
    const startApp = activeApp;
    const appLabel = startApp && startApp !== ALL_APPS ? appName(startApp) : null;
    autoCancelRef.current = false;
    autoRunningRef.current = true;
    setAutoLoading(true);
    setLoadingOlder(true);
    setLoadMoreNote(null);
    setAutoProgress("Loading all messages…");
    let totalAdded = 0;
    let totalNotifAdded = 0;
    let taps = 0;
    let errored = false;
    let filterChanged = false;
    let hitCap = false;
    // Local cursor/done state, seeded from the saved cursors so this run continues
    // exactly where the manual button (or "Load everything") left off. A source is
    // finished for this run when the server runs out of pages for it (done) or its
    // range is fully loaded for the filter (rangeDone).
    const startKey = (source: MsgSource) => histKey(source, loadAppArg(startApp));
    let cursors: Record<MsgSource, Cursor | null> = {
      chat: histCursor[startKey("chat")] ?? null,
      notification: histCursor[startKey("notification")] ?? null,
    };
    const dones: Record<MsgSource, boolean> = {
      chat: !!histDone[startKey("chat")],
      notification: !!histDone[startKey("notification")],
    };
    const rangeFinished: Record<MsgSource, boolean> = {
      chat: sourceRangeDone("chat"),
      notification: sourceRangeDone("notification"),
    };
    try {
      while (!autoCancelRef.current) {
        if (filterSinceMsRef.current !== startSinceMs || activeAppRef.current !== startApp) {
          filterChanged = true;
          break;
        }
        const left = (["chat", "notification"] as const).filter((s) => !dones[s] && !rangeFinished[s]);
        if (left.length === 0) break;
        let addedThisTap = 0;
        let notifAddedThisTap = 0;
        let finishedThisTap = 0;
        for (const source of left) {
          const { cursor, done, rangeDone, added: n, error } = await loadHistoryPages(
            source,
            cursors[source],
            OLDER_HISTORY_PAGES,
            startSinceMs,
            loadAppArg(startApp),
          );
          if (autoCancelRef.current) break;
          if (source === "chat") addedThisTap += n;
          else notifAddedThisTap += n;
          if (error) errored = true;
          if (done) dones[source] = true;
          if (rangeDone) rangeFinished[source] = true;
          if (done || rangeDone) finishedThisTap += 1;
          cursors[source] = cursor;
          const key = startKey(source);
          setHistCursor((prev) => ({ ...prev, [key]: cursor }));
          setHistDone((prev) => ({ ...prev, [key]: done }));
          if (rangeDone) setHistRangeDone((prev) => ({ ...prev, [key]: startSinceMs }));
        }
        if (autoCancelRef.current) break;
        totalAdded += addedThisTap;
        totalNotifAdded += notifAddedThisTap;
        taps += 1;
        setLastLoadAdded(totalAdded);
        setAutoProgress(
          `Loaded ${totalAdded.toLocaleString()} more ${appLabel ? `${appLabel} ` : ""}chat messages so far — ${taps} ${taps === 1 ? "batch" : "batches"}.`,
        );
        if (errored) break;
        if (finishedThisTap === left.length) break;
        if (taps >= MAX_AUTO_TAPS) {
          hitCap = true;
          break;
        }
        // Let the page paint (and the Stop tap land) between batches.
        await new Promise((r) => setTimeout(r, 60));
      }
    } finally {
      autoRunningRef.current = false;
      setAutoLoading(false);
      setLoadingOlder(false);
      setAutoProgress(null);
      if (filterChanged) {
        setLoadMoreNote("Stopped — the day or app filter changed. Tap “Load all messages” to carry on with the new filter.");
      } else if (errored) {
        setLoadMoreNote("Could not finish loading — check your connection and tap “Load all messages” to carry on.");
      } else if (autoCancelRef.current) {
        setLoadMoreNote(
          `Stopped — loaded ${totalAdded.toLocaleString()} more chat messages so far.${totalNotifAdded > 0 ? ` (${totalNotifAdded.toLocaleString()} more notification messages loaded for Alerts.)` : ""} Tap “Load all messages” to carry on.`,
        );
      } else if (hitCap) {
        setLoadMoreNote(
          `Stopped at the safety limit after ${totalAdded.toLocaleString()} more chat messages — tap “Load all messages” to carry on.`,
        );
      }
      // On a clean finish there is nothing to say here: both sources are done, so the
      // block above shows "This is the end of the list" with the total just loaded.
    }
  }, [loadingOlder, histCursor, histDone, loadHistoryPages, filterSinceMs, activeApp, sourceRangeDone]);

  const stopAutoLoad = useCallback(() => {
    autoCancelRef.current = true;
  }, []);

  useEffect(() => {
    setLoadMoreNote(null);
    setLastLoadAdded(null);
  }, [effectiveDay, activeApp]);

  const notifQuery = notifSearch.trim().toLowerCase();
  const notifBase = notifMsgs.filter((m) => {
    if (!onDay(m.capturedAt)) return false;
    if (!notifQuery) return true;
    const sender = (m.payload.sender ?? "").toLowerCase();
    const text = (m.payload.text ?? "").toLowerCase();
    return sender.includes(notifQuery) || text.includes(notifQuery) || appName(m.payload.app).toLowerCase().includes(notifQuery);
  });
  // Summary/generic counts follow the day + search filter, so the toggle
  // labels say how many of the alerts in view they would hide.
  const notifTagCounts = countAlertTags(notifBase.map((m) => m.payload));
  const notifTagFiltered = notifBase.filter((m) =>
    alertVisible(m.payload, { hideSummary: hideSummaryAlerts, hideGeneric: hideGenericAlerts }),
  );
  const hiddenAlertCount = notifTagFiltered.filter((m) => alertIsHidden(m.payload, hiddenRules)).length;
  const notifFiltered = showHiddenAlerts
    ? notifTagFiltered
    : notifTagFiltered.filter((m) => !alertIsHidden(m.payload, hiddenRules));

  const callQuery = callSearch.trim().toLowerCase();
  const callsFiltered = calls.filter((c) => {
    if (!onDay(c.capturedAt)) return false;
    if (!callQuery) return true;
    const name = (c.payload.name ?? "").toLowerCase();
    const number = (c.payload.number ?? "").toLowerCase();
    return name.includes(callQuery) || number.includes(callQuery);
  });

  // While searching, show every message in the opened conversation (ignore
  // the day filter) so a match from another day is visible when the parent
  // opens it; otherwise the day filter applies as before. Either search
  // lifts the day filter on its own — the in-chat search must not depend
  // on the list search happening to be active, or a word typed inside a
  // chat finds nothing from an older day even though it is loaded.
  const threadQuery = threadSearch.trim().toLowerCase();
  const openMessages = openConv
    ? openConv.messages.filter((m) =>
        (chatListSearch.trim() !== "" || threadQuery !== "" || onDay(m.at)) &&
        (threadQuery === "" || m.text.toLowerCase().includes(threadQuery)),
      )
    : [];

  // Start each chat with a clean in-chat search — don't carry a word typed in
  // one conversation into the next.
  useEffect(() => { setThreadSearch(""); }, [selectedConv]);

  // Scroll-to-bottom for the chat thread (like WhatsApp's down-arrow button).
  const threadBodyRef = useRef<HTMLDivElement>(null);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  // Auto-scroll to the bottom only when a different conversation is opened or the day filter
  // changes — keyed on the conversation's stable id, NOT the openConv object (which is rebuilt on
  // every background refresh, which would otherwise yank the view back down while you scroll up).
  useEffect(() => {
    const el = threadBodyRef.current;
    if (el && selectedConv) {
      requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; });
    }
  }, [selectedConv, effectiveDay]);
  function onThreadScroll() {
    const el = threadBodyRef.current;
    if (!el) return;
    // Show the button when scrolled more than 120px from the bottom.
    setShowScrollBtn(el.scrollHeight - el.scrollTop - el.clientHeight > 120);
  }
  function scrollToBottom() {
    const el = threadBodyRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  // Remember where the conversation LIST was scrolled to when a chat is opened, and put it back when
  // the parent taps Back — so they return to exactly where they were, not the top of the list.
  // (The list scrolls on the window; .content has no vertical scroll of its own.)
  const listScrollRef = useRef(0);
  const openConversation = useCallback(
    (key: string) => {
      listScrollRef.current = window.scrollY;
      setSelectedConv(key);
    },
    [setSelectedConv],
  );
  useEffect(() => {
    if (selectedConv === null && tab === "chats") {
      const y = listScrollRef.current;
      requestAnimationFrame(() => window.scrollTo(0, y));
    }
  }, [selectedConv, tab]);

  // Jump from a Watchlist match to where it actually came from: the chat thread, the Alerts tab, or
  // the Calls tab, with the day filter set to that match's day.
  const jumpToMatch = useCallback(
    (t: { kind: string; app?: string; title: string; source?: string; capturedAt: string }) => {
      setDayFilter(new Date(t.capturedAt).toDateString());
      if (t.kind === "call") {
        setTab("calls");
        return;
      }
      if (t.source === "notification") {
        setTab("notifications");
        return;
      }
      if (t.app) setChatApp(t.app);
      setSelectedConv(convKeyOf(t.app ?? "App", t.title));
      setTab("chats");
    },
    [setTab, setSelectedConv],
  );

  // When searching, match the conversation name OR the text of any message in
  // it, and ignore the day filter so a word finds messages from any day
  // without the parent having to switch to "All days". Without a search
  // query, the day filter applies as before.
  const chatListQuery = chatListSearch.trim().toLowerCase();
  const filteredAppConvs = appConvs.filter((c) => {
    if (chatListQuery) {
      if (c.name.toLowerCase().includes(chatListQuery)) return true;
      return c.messages.some((m) => m.text.toLowerCase().includes(chatListQuery));
    }
    if (effectiveDay !== "all" && !c.messages.some((m) => onDay(m.at))) return false;
    return true;
  });
  // The message to preview for a conversation: while searching, the most
  // recent message whose text matches the query, so the parent sees why it
  // matched; otherwise the last message, as before. When the name matches,
  // the last message is still the preview.
  const matchPreview = (c: Conversation): ChatMsg => {
    if (!chatListQuery || c.name.toLowerCase().includes(chatListQuery)) return c.last;
    const hits = c.messages.filter((m) => m.text.toLowerCase().includes(chatListQuery));
    return hits.length ? hits[hits.length - 1] : c.last;
  };

  const knownApps = Array.from(new Set([...usage.map((u) => u.packageName), ...blocked])).sort();
  async function toggleBlock(pkg: string) {
    const prev = blocked;
    const next = blocked.includes(pkg) ? blocked.filter((p) => p !== pkg) : [...blocked, pkg];
    setBlocked(next);
    try {
      await api.setRules(id, next);
    } catch {
      setBlocked(prev);
    }
  }

  /* Today: raw events for the chosen day, the per-hour ribbon, then filtered + grouped rows. */
  const bounds = useMemo(() => dayBounds(dayOffset), [dayOffset]);
  const raw = useMemo(() => buildRaw(bounds, messages, calls, events), [bounds, messages, calls, events]);
  const perHour = useMemo(() => {
    const a = new Array<number>(24).fill(0);
    for (const it of raw) a[it.hour]++;
    return a;
  }, [raw]);
  const maxHour = Math.max(1, ...perHour);
  const kindCounts = useMemo(() => {
    const c: Record<Kind, number> = { chat: 0, call: 0, place: 0, alert: 0 };
    for (const it of raw) c[it.kind]++;
    return c;
  }, [raw]);
  // Until the first load finishes, 0 events means "not loaded yet", not "none" —
  // so Today says "Loading…" instead of "Nothing captured".
  const todayLoading = cacheState === "checking" || !seedDone;
  const rows = useMemo(
    () =>
      groupForDisplay(
        raw.filter((it) => (hour === null || it.hour === hour) && (kindFilter === "all" || it.kind === kindFilter)),
      ),
    [raw, hour, kindFilter],
  );
  const nowHour = dayOffset === 0 ? new Date().getHours() : -1;

  function stepDay(delta: number) {
    setDayOffset((o) => Math.min(0, o + delta));
    setHour(null);
    setVisible(PAGE);
  }

  const pres = presence(device?.lastSeenAt);
  const ci = checkIn(device?.lastSeenAt, device?.pairedAt);

  // Setup checklist: which phone permissions the device last reported, and whether the capture
  // services are actually running.
  const perms = statusEvt?.payload.permissions;
  // Current activity from the latest status check-in (foreground app, window
  // title, config/app version). Empty for older phones: nothing extra renders.
  const activity = currentActivityOf(statusEvt?.payload);
  // Storage / network / carrier from the latest status check-in, when the
  // phone reports them. Empty for older phones: no extra badges.
  const deviceInfo = deviceInfoOf(statusEvt?.payload);
  const setupRows = perms ? buildSetupRows(perms) : [];
  const setupOn = setupRows.filter((r) => r.on).length;
  const setupOff = setupRows.length - setupOn;
  const setupComplete = !!perms && setupOff === 0;

  // Read-only signed server list status. The phone reports per-destination pairing and
  // queue size in its status events; match those to signed servers by id/url when the
  // phone provides them, else by the primary flag (main) or exact name (mirrors).
  const phoneDestinations = perms?.destinations ?? [];
  function serverStatus(entry: ServerEntry): { badge: string; behind: boolean; detail: string } {
    const dest =
      phoneDestinations.find((d) => d.id && d.id === entry.id) ??
      phoneDestinations.find(
        (d) => d.url && d.url.replace(/\/+$/, "") === entry.url.replace(/\/+$/, ""),
      ) ??
      phoneDestinations.find((d) => (entry.role === "main" ? d.primary : !d.primary && d.name === entry.name));
    const lastSync = dest?.lastSyncAt ?? dest?.lastSeenAt;
    const syncNote = lastSync ? ` Last sync ${new Date(lastSync).toLocaleString()}.` : "";
    if (dest && !dest.paired) {
      return { badge: "Not paired", behind: true, detail: `The phone has not paired with this server yet.${syncNote}` };
    }
    if (dest && dest.outboxCount > 0) {
      return {
        badge: "Behind",
        behind: true,
        detail: `Behind — ${dest.outboxCount} captured event(s) still waiting on the phone for this server.${syncNote}`,
      };
    }
    if (dest) {
      const checkedIn = statusEvt ? ` at the phone's last check-in (${new Date(statusEvt.capturedAt).toLocaleString()})` : "";
      return { badge: "Up to date", behind: false, detail: `Up to date — nothing waiting on the phone${checkedIn}.${syncNote}` };
    }
    return { badge: "No report", behind: false, detail: "The phone has not reported status for this server yet." };
  }

  const tabCount: Partial<Record<TabId, number>> = {
    chats: conversations.length,
    notifications: notifMsgs.length,
    calls: calls.length,
    watchlist: watchToday || undefined,
    location: geoToday || undefined,
    media: mediaEvents.length || undefined,
    setup: perms && setupOff > 0 ? setupOff : undefined,
  };
  const moreBadge = MORE_TABS.reduce((n, t) => n + (tabCount[t.id] ?? 0), 0);

  // First paint before the device has loaded: show a skeleton so the header and panel don't flash
  // empty and then jump as data arrives.
  if (!device && !error) {
    return (
      <div>
        <Link to="/devices" className="back-link">
          <ArrowLeft size={15} />
          All devices
        </Link>
        <header className="masthead">
          <div className="skel skel-title" />
          <div className="skel skel-line" style={{ width: 150, marginTop: "0.9rem" }} />
        </header>
        <div className="device-layout">
          <nav className="device-nav" aria-hidden="true">
            {TABS.map((t) => (
              <div key={t.id} className="skel skel-nav" />
            ))}
          </nav>
          <div className="device-body">
            <section className="panel">
              <div className="skel skel-line" style={{ width: "35%" }} />
              <div className="skel skel-block" />
            </section>
          </div>
        </div>
      </div>
    );
  }

  const currentTab = TABS.find((t) => t.id === tab);
  return (
    <div>
      {/* Mobile: a top bar with a hamburger that opens the navigation drawer. Hidden on desktop,
          where the sidebar + section nav stay as they are. */}
      <div className="m-topbar">
        <button className="m-hamburger" onClick={() => setDrawerOpen(true)} aria-label="Open menu">
          <Menu size={22} />
        </button>
        <span className="m-topbar-title">{device?.name ?? "Device"}</span>
        {currentTab && <span className="m-topbar-sub">{currentTab.label}</span>}
      </div>

      {drawerOpen && (
        <div className="m-drawer-wrap" role="dialog" aria-label="Menu">
          <div className="m-drawer-backdrop" onClick={() => setDrawerOpen(false)} />
          <aside className="m-drawer">
            <button className="m-drawer-close" onClick={() => setDrawerOpen(false)} aria-label="Close menu">
              <X size={20} />
            </button>
            {/* Devices */}
            <div className="m-drawer-section">
              <Link to="/devices" className="m-drawer-item" onClick={() => setDrawerOpen(false)}>
                <ArrowLeft size={17} /> <span>All devices</span>
              </Link>
              {allDevices.map((d) => (
                <Link
                  key={d.id}
                  to={`/devices/${d.id}?tab=${tab}`}
                  className={`m-drawer-device ${d.id === id ? "active" : ""}`}
                  onClick={() => setDrawerOpen(false)}
                >
                  <Smartphone size={17} />
                  <span className="m-drawer-device-name">{d.name ?? "Device"}</span>
                  {d.id === id && (
                    <span className={`badge sm ${device?.pairedAt ? "ok" : "pending"}`}>
                      {device?.pairedAt ? "Paired" : "Setup"}
                    </span>
                  )}
                </Link>
              ))}
            </div>
            {/* Secondary sections */}
            <div className="m-drawer-section">
              {MORE_TABS.map((t) => {
                const Icon = t.icon;
                const count = tabCount[t.id];
                return (
                  <button
                    key={t.id}
                    className={`m-drawer-item ${tab === t.id ? "active" : ""}`}
                    onClick={() => {
                      setTab(t.id);
                      setDrawerOpen(false);
                    }}
                  >
                    <Icon size={17} /> <span>{t.label}</span>
                    {count ? <span className={`nav-count ${t.id === "setup" ? "warn" : ""}`}>{count}</span> : null}
                  </button>
                );
              })}
            </div>
            {/* Account */}
            <div className="m-drawer-section m-drawer-footer">
              <Link to="/help" className="m-drawer-item" onClick={() => setDrawerOpen(false)}>
                <CircleHelp size={17} /> <span>Help</span>
              </Link>
              <button className="m-drawer-item" onClick={() => setThemeState(toggleTheme())}>
                {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
                <span>{theme === "dark" ? "Light theme" : "Dark theme"}</span>
              </button>
              <button
                className="m-drawer-item"
                onClick={() => {
                  signOut();
                  navigate("/login");
                }}
              >
                <LogOut size={17} /> <span>Sign out</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Chats is a full chat view (list from the top, tap to open), so the device masthead is
          hidden there — the bottom tabs and the top bar still navigate. */}
      {tab !== "chats" && (
        <>
          <Link to="/devices" className="back-link">
            <ArrowLeft size={15} />
            All devices
          </Link>

          <header className="masthead">
            <div className="masthead-main">
              <span className="masthead-avatar">{initial(device?.name ?? "?")}</span>
              <div className="masthead-id">
                <h1>{device?.name ?? "Device"}</h1>
                <div className={`presence ${pres.live ? "live" : ""}`}>
                  <span className="presence-dot" />
                  {pres.label}
                </div>
              </div>
              <div className="masthead-stats">
                <div className="masthead-stat">
                  <span className="masthead-stat-num">
                    {typeof perms?.outboxCount === "number" ? perms.outboxCount : "–"}
                  </span>
                  <span className="masthead-stat-label">waiting on phone</span>
                </div>
                <div className="masthead-stat">
                  <span className="masthead-stat-num">
                    {perms ? `${setupOn}/${setupRows.length}` : "–"}
                  </span>
                  <span className="masthead-stat-label">setup done</span>
                </div>
              </div>
            </div>
            <div className="status-row">
              <span className={`badge ${device?.pairedAt ? "ok" : "pending"}`}>
                {device?.pairedAt ? <CheckCircle2 /> : <Clock />}
                {device?.pairedAt ? "Paired" : "Waiting for the phone"}
              </span>
              <span className={`badge ${device?.consentAcceptedAt ? "ok" : "pending"}`}>
                <KeyRound />
                {device?.consentAcceptedAt ? "Consent recorded" : "No consent yet"}
              </span>
              {typeof perms?.outboxCount === "number" && perms.outboxCount > 0 && (
                <span className="badge quiet-badge">
                  <AlertTriangle />
                  {perms.outboxCount} event{perms.outboxCount === 1 ? "" : "s"} still on the phone
                </span>
              )}
              {perms && setupOff > 0 && (
                <span className="badge setup-chip">
                  <ListChecks />
                  Setup {setupOn}/{setupRows.length}
                </span>
              )}
              {activity.foregroundApp && (
                <span className="badge activity-badge" data-testid="current-activity">
                  <AppWindow />
                  Now: {appName(activity.foregroundApp)}
                  {activity.windowTitle ? ` — ${activity.windowTitle}` : ""}
                </span>
              )}
              {activity.configVersion !== undefined && (
                <span className="badge" data-testid="config-version">
                  Config v{activity.configVersion}
                </span>
              )}
              {activity.appVersion && (
                <span className="badge" data-testid="app-version">
                  Andsv {activity.appVersion}
                </span>
              )}
              {deviceInfo.storageFreeBytes !== undefined && (
                <span className="badge" data-testid="storage-free">
                  <HardDrive />
                  {formatBytes(deviceInfo.storageFreeBytes)} free
                  {deviceInfo.storageTotalBytes !== undefined
                    ? ` of ${formatBytes(deviceInfo.storageTotalBytes)}`
                    : ""}
                </span>
              )}
              {(deviceInfo.networkType || deviceInfo.carrier) && (
                <span className="badge" data-testid="network-info">
                  <Signal />
                  {[deviceInfo.carrier, deviceInfo.networkType].filter(Boolean).join(" · ")}
                </span>
              )}
            </div>
          </header>
        </>
      )}

      {error && <p className="error">{error}</p>}
      {cacheNotice && <p className="muted" role="status" data-testid="cache-notice">{cacheNotice}</p>}

      {recentCrossing && (
        <div className="zone-banner" role="status" data-testid="zone-banner">
          <MapPin size={18} />
          <div>
            Phone <strong>{recentCrossing.payload.transition === "enter" ? "entered" : "left"}</strong>{" "}
            <strong>{recentCrossing.payload.zoneName}</strong> ·{" "}
            {new Date(recentCrossing.capturedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
          </div>
        </div>
      )}

      {ci.quiet && (
        <div className="quiet-banner" role="alert" data-testid="quiet-banner">
          <AlertTriangle size={18} />
          <div>
            <strong>This phone has gone quiet.</strong> It stopped reaching the server{" "}
            {ci.sinceLabel} ago. If the phone is on and online, the app was likely paused by the
            phone — reopen Andsv on it (tap the “Monitoring is on” notice), then set its battery to
            Unrestricted and allow auto-launch. It will catch up on anything it missed once it
            reconnects.
          </div>
        </div>
      )}

      <div className="device-layout">
        <nav className="device-nav" data-testid="device-nav" aria-label="Device sections">
          {PRIMARY_TABS.map((t) => {
            const Icon = t.icon;
            const count = tabCount[t.id];
            return (
              <button
                key={t.id}
                className={`device-nav-item ${tab === t.id ? "active" : ""}`}
                onClick={() => setTab(t.id)}
                aria-current={tab === t.id ? "page" : undefined}
              >
                <Icon size={18} />
                <span>{t.label}</span>
                {count ? <span className={`nav-count ${t.id === "setup" ? "warn" : ""}`}>{count}</span> : null}
              </button>
            );
          })}
          <div className="device-nav-more">
            <button
              className={`device-nav-item ${MORE_TABS.some((m) => m.id === tab) ? "active" : ""}`}
              onClick={() => setMoreOpen((o) => !o)}
              aria-haspopup="true"
              aria-expanded={moreOpen}
            >
              <MoreHorizontal size={18} />
              <span>More</span>
              {moreBadge ? <span className="nav-count warn">{moreBadge}</span> : null}
            </button>
            {moreOpen && (
              <>
                <div className="more-backdrop" onClick={() => setMoreOpen(false)} />
                <div className="more-menu" role="menu">
                  {MORE_TABS.map((t) => {
                    const Icon = t.icon;
                    const count = tabCount[t.id];
                    return (
                      <button
                        key={t.id}
                        role="menuitem"
                        className={`more-item ${tab === t.id ? "active" : ""}`}
                        onClick={() => {
                          setTab(t.id);
                          setMoreOpen(false);
                        }}
                      >
                        <Icon size={17} />
                        <span>{t.label}</span>
                        {count ? <span className={`nav-count ${t.id === "setup" ? "warn" : ""}`}>{count}</span> : null}
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </nav>

        <div className="device-body">
          {/* ------------------------------------------------------------- Today */}
          {tab === "today" && (
            <section className="panel" data-testid="today">
              <div className="today-head">
                <div>
                  <h2>{dayLabel(bounds[2])}</h2>
                  <p className="today-summary">{todayLoading ? "Loading today’s activity…" : summarize(kindCounts)}</p>
                </div>
                <div className="day-step">
                  <button className="secondary" aria-label="Previous day" onClick={() => stepDay(-1)}>
                    <ChevronLeft size={17} />
                  </button>
                  <button className="secondary" aria-label="Next day" onClick={() => stepDay(1)} disabled={dayOffset === 0}>
                    <ChevronRight size={17} />
                  </button>
                </div>
              </div>

              <div className="ribbon" data-testid="ribbon">
                <div className="ribbon-bars" role="group" aria-label="Activity by hour. Choose an hour to filter the timeline.">
                  {perHour.map((count, h) => {
                    const pct = count === 0 ? 0 : Math.max(14, Math.round((count / maxHour) * 100));
                    const text = `${hourLabel(h)}: ${pluralize(count, "event")}`;
                    return (
                      <button
                        key={h}
                        className={`ribbon-col ${count ? "busy" : ""} ${hour === h ? "selected" : ""} ${h === nowHour ? "now" : ""}`}
                        disabled={count === 0}
                        aria-pressed={hour === h}
                        aria-label={text}
                        title={text}
                        onClick={() => {
                          setHour(hour === h ? null : h);
                          setVisible(PAGE);
                        }}
                      >
                        <span className="ribbon-fill" style={{ height: `${pct}%` }} />
                      </button>
                    );
                  })}
                </div>
                <div className="ribbon-axis" aria-hidden="true">
                  <span>12 am</span>
                  <span>6 am</span>
                  <span>12 pm</span>
                  <span>6 pm</span>
                </div>
              </div>

              <div className="chips" role="group" aria-label="Filter by kind">
                <button className={`chip ${kindFilter === "all" ? "active" : ""}`} onClick={() => setKindFilter("all")}>
                  Everything
                </button>
                {KINDS.map((k) => (
                  <button
                    key={k}
                    className={`chip ${kindFilter === k ? "active" : ""}`}
                    onClick={() => setKindFilter(kindFilter === k ? "all" : k)}
                  >
                    {KIND_META[k].label} {kindCounts[k]}
                  </button>
                ))}
                {hour !== null && (
                  <button className="chip chip-clear" onClick={() => setHour(null)}>
                    Showing {hourLabel(hour)} only. Show the whole day
                  </button>
                )}
              </div>

              {rows.length === 0 ? (
                <p className="panel-empty">
                  {raw.length === 0
                    ? todayLoading
                      ? "Loading…"
                      : "Nothing was captured on this day."
                    : "Nothing matches these filters."}
                </p>
              ) : (
                <>
                  <ol className="timeline" data-testid="timeline">
                    {rows.slice(0, visible).map((it) => {
                      const meta = KIND_META[it.kind];
                      const Icon = meta.icon;
                      const open = it.kind === "chat" && it.convKey;
                      return (
                        <li
                          key={it.id}
                          className={`tl-row ${open ? "clickable" : ""}`}
                          onClick={
                            open
                              ? () => {
                                  setSelectedConv(it.convKey!);
                                  setTab("chats");
                                }
                              : undefined
                          }
                        >
                          <span className="tl-time">{shortTime(it.at)}</span>
                          <span className="tl-node">
                            <span className="tl-dot" style={{ ["--k" as string]: meta.color }}>
                              <Icon />
                            </span>
                          </span>
                          <div className="tl-main">
                            <div className="tl-head">
                              <span className="tl-title">{it.title}</span>
                              {it.tag && <span className="tl-tag">{it.tag}</span>}
                              {it.count && it.count > 1 ? <span className="tl-tag">{it.count} messages</span> : null}
                            </div>
                            {it.sub && <div className="tl-sub">{it.sub}</div>}
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                  {rows.length > visible && (
                    <div className="tl-more">
                      <button className="secondary" onClick={() => setVisible((v) => v + PAGE)}>
                        Show {Math.min(PAGE, rows.length - visible)} more
                      </button>
                    </div>
                  )}
                </>
              )}
            </section>
          )}

          {/* ------------------------------------------------------------- Chats */}
          {tab === "chats" && (
            <section className="panel" data-testid="messages">
              <div className="panel-head">
                <MessageSquare size={18} />
                <h2>Chats</h2>
                {chatApps.length > 0 && (
                  <div className="panel-head-right">
                    {/* The day filter is always visible — on the list (to see a given day's chats)
                        and inside a thread — so it no longer only appears after opening a chat. */}
                    <DaySelect value={effectiveDay} onChange={setDayFilter} days={dayOptions} />
                    {!openConv && moreChatApps(chatApps).length > 0 && (
                      <label className="day-select">
                        <span className="day-select-label">More apps</span>
                        <select
                          value={
                            activeApp && activeApp !== ALL_APPS && !isMainChatLabel(appName(activeApp))
                              ? activeApp
                              : ""
                          }
                          aria-label="More apps"
                          onChange={(e) => e.target.value && switchChatApp(e.target.value)}
                        >
                          <option value="">Choose…</option>
                          {moreChatApps(chatApps).map((app) => (
                            <option key={app} value={app}>
                              {appName(app)}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                )}
              </div>

              {!openConv && (
                <div className="chat-app-tabs" role="tablist" aria-label="Chat apps">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeApp === ALL_APPS}
                    className={`chat-app-tab ${activeApp === ALL_APPS ? "active" : ""}`}
                    onClick={() => switchChatApp(ALL_APPS)}
                  >
                    All apps
                    {conversations.length > 0 && <span className="chat-app-count">{conversations.length}</span>}
                  </button>
                  {MAIN_CHAT_TABS.map((t) => {
                    const selected = !!activeApp && activeApp !== ALL_APPS && appName(activeApp) === t.label;
                    const count = chatCountByLabel.get(t.label) ?? 0;
                    return (
                      <button
                        key={t.label}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        className={`chat-app-tab ${selected ? "active" : ""}`}
                        onClick={() => switchChatApp(resolveTabValue(t.label, chatApps))}
                      >
                        {t.label}
                        {count > 0 && <span className="chat-app-count">{count}</span>}
                      </button>
                    );
                  })}
                </div>
              )}

              {chatApps.length === 0 ? (
                <p className="panel-empty">
                  Chats appear here when the phone's screen reader sees a conversation open in WhatsApp,
                  Snapchat, TikTok, Telegram and similar apps. On the phone, turn on{" "}
                  <strong>Accessibility</strong> for Andsv.
                </p>
              ) : openConv ? (
                /* Drilled into one conversation — its message thread. */
                <div className="chat-thread-full" data-testid="chat-thread">
                  <div className="thread-head">
                    <button className="thread-back" onClick={() => setSelectedConv(null)} aria-label={`Back to ${appDisplay(activeApp)}`}>
                      <ArrowLeft size={18} />
                    </button>
                    <span className="conv-avatar sm" style={{ background: `hsl(${avatarHue(openConv.name)} 48% 40%)` }}>
                      {initial(openConv.name)}
                    </span>
                    <div className="thread-id">
                      <div className="thread-name">{openConv.name}</div>
                      <div className="thread-app">{appName(openConv.app)}</div>
                    </div>
                  </div>
                  <div className="search-box thread-search">
                    <Search size={16} />
                    <input
                      type="text"
                      aria-label="Search in this chat"
                      placeholder={`Search in this chat…`}
                      value={threadSearch}
                      onChange={(e) => setThreadSearch(e.target.value)}
                    />
                    {threadSearch && (
                      <button className="search-clear" onClick={() => setThreadSearch("")} aria-label="Clear search">
                        <X size={14} />
                      </button>
                    )}
                  </div>
                  <div className="thread-body-wrap">
                    <div className="thread-body" ref={threadBodyRef} onScroll={onThreadScroll}>
                      <LoadMoreBlock
                        more={moreHistory}
                        loading={loadingOlder || autoLoading}
                        note={loadMoreNote}
                        lastAdded={lastLoadAdded}
                        onLoad={loadOlderHistory}
                        buttonLabel="Load older messages"
                        autoLoading={autoLoading}
                        autoProgress={autoProgress}
                        onAutoLoad={loadAllOlderHistory}
                        onAutoStop={stopAutoLoad}
                      />
                      {threadQuery !== "" && openMessages.length > 0 && (
                        <p className="thread-match-count">
                          {openMessages.length} {openMessages.length === 1 ? "match" : "matches"} for “{threadSearch.trim()}”
                        </p>
                      )}
                      {openMessages.length === 0 && (
                        <p className="panel-empty">
                          {threadQuery !== ""
                            ? `No messages match "${threadSearch.trim()}" in this chat.`
                            : "No messages in this chat since the chosen day."}
                        </p>
                      )}
                      {openMessages.map((m, i) => {
                        const prev = openMessages[i - 1];
                        const showDay = !prev || new Date(prev.at).toDateString() !== new Date(m.at).toDateString();
                        return (
                          <Fragment key={m.id}>
                            {showDay && <div className="day-chip">{dayLabel(m.at)}</div>}
                            <div className={`bubble-row ${m.direction}`}>
                              <div className={`bubble ${m.direction}`}>
                                <span className="bubble-text">{m.text}</span>
                                <span className="bubble-time">{shortTime(m.at)}</span>
                              </div>
                            </div>
                          </Fragment>
                        );
                      })}
                    </div>
                    {showScrollBtn && (
                      <button className="scroll-bottom-btn" onClick={scrollToBottom} aria-label="Scroll to latest message" title="Jump to latest">
                        <ChevronsDown size={20} />
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                /* App chosen — a searchable list of that app's conversations. */
                <>
                  <div className="search-box">
                    <Search size={16} />
                    <input
                      type="text"
                      aria-label="Search chats"
                      placeholder={`Search names and messages in ${appDisplay(activeApp)}…`}
                      value={chatListSearch}
                      onChange={(e) => setListSearch(e.target.value)}
                    />
                    {chatListSearch && (
                      <button className="search-clear" onClick={() => setListSearch("")} aria-label="Clear search">
                        <X size={14} />
                      </button>
                    )}
                  </div>
                  {/* At the TOP, above the list: the parent taps here again and again without
                      scrolling down, until it says "This is the end of the list". The hint names
                      the filters a tap respects, so it is obvious what it loads. */}
                  <div className="load-more-top">
                    <LoadMoreBlock
                      more={moreHistory}
                      loading={loadingOlder || autoLoading}
                      note={loadMoreNote}
                      lastAdded={lastLoadAdded}
                      onLoad={loadOlderHistory}
                      buttonLabel="Load more messages"
                      autoLoading={autoLoading}
                      autoProgress={autoProgress}
                      onAutoLoad={loadAllOlderHistory}
                      onAutoStop={stopAutoLoad}
                      hint={
                        effectiveDay === "all"
                          ? "Loads older messages for all chats at once — tap again to keep loading more."
                          : `Loads older ${appWord(activeApp)}messages from ${lowerFirst(dayLabel(effectiveDay))} onwards — tap again to keep loading more.`
                      }
                    />
                  </div>
                  {filteredAppConvs.length === 0 ? (
                    chatListSearch ? (
                      <p className="panel-empty">{`No chats match "${chatListSearch}".`}</p>
                    ) : appConvs.length === 0 && activeAppHasAlerts ? (
                      // The app has only alerts (no on-screen chat was ever read) — send them to Alerts.
                      <div className="panel-empty">
                        <p>
                          No on-screen chats captured in <strong>{appDisplay(activeApp)}</strong> — only
                          notifications. Open a chat on the phone to capture its messages here.
                        </p>
                        <button className="link-btn" onClick={() => setTab("notifications")}>
                          Go to Alerts →
                        </button>
                      </div>
                    ) : (
                      <p className="panel-empty">
                        {effectiveDay !== "all"
                          ? `No chats in ${appDisplay(activeApp)} ${lowerFirst(sinceDayLabel(effectiveDay))}. Try an earlier day or "All days".`
                          : `No chats captured in ${appDisplay(activeApp)} yet.`}
                      </p>
                    )
                  ) : (
                    <ul className="conv-list" data-testid="conv-list">
                      {filteredAppConvs.map((c) => {
                        const preview = matchPreview(c);
                        return (
                          <li key={c.key}>
                            <button className="conv-row" onClick={() => openConversation(c.key)}>
                              <span className="conv-avatar" style={{ background: `hsl(${avatarHue(c.name)} 48% 40%)` }}>
                                {initial(c.name)}
                              </span>
                              <span className="conv-main">
                                <span className="conv-top">
                                  <span className="conv-name">{c.name}</span>
                                  <span className="conv-time">{shortTime(c.last.at)}</span>
                                </span>
                                <span className="conv-preview">
                                  {preview.direction === "out" && <span className="conv-you">You: </span>}
                                  {preview.text}
                                </span>
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
            </section>
          )}

          {/* ------------------------------------------------------------- Alerts */}
          {tab === "notifications" && (
            <section className="panel" data-testid="notifications">
              <div className="panel-head">
                <Bell size={18} />
                <h2>Alerts</h2>
                {notifMsgs.length > 0 && (
                  <span className="panel-head-meta">{pluralize(notifMsgs.length, "alert")}</span>
                )}
              </div>
              {notifMsgs.length === 0 ? (
                <p className="panel-empty">
                  Alerts are the message notifications the phone shows. None captured yet.
                </p>
              ) : (
                <>
                  <div className="search-box">
                    <Search size={16} />
                    <input
                      type="text"
                      aria-label="Search alerts"
                      placeholder="Search by name, app or text"
                      value={notifSearch}
                      onChange={(e) => setNotifSearch(e.target.value)}
                    />
                    {notifSearch && (
                      <button className="search-clear" onClick={() => setNotifSearch("")} aria-label="Clear search">
                        <X size={14} />
                      </button>
                    )}
                    <DaySelect value={effectiveDay} onChange={setDayFilter} days={dayOptions} />
                  </div>
                  <div className="alert-filters" data-testid="alert-filters">
                    <button
                      type="button"
                      className={`chip ${hideSummaryAlerts ? "active" : ""}`}
                      aria-pressed={hideSummaryAlerts}
                      onClick={() => setHideSummaryAlerts((v) => !v)}
                    >
                      {hideSummaryAlerts ? "Summaries hidden" : "Hide summaries"}
                      {notifTagCounts.summary > 0 ? ` (${notifTagCounts.summary})` : ""}
                    </button>
                    <button
                      type="button"
                      className={`chip ${hideGenericAlerts ? "active" : ""}`}
                      aria-pressed={hideGenericAlerts}
                      onClick={() => setHideGenericAlerts((v) => !v)}
                    >
                      {hideGenericAlerts ? "Generic hidden" : "Hide generic"}
                      {notifTagCounts.generic > 0 ? ` (${notifTagCounts.generic})` : ""}
                    </button>
                    <button
                      type="button"
                      className={`chip ${showHiddenAlerts ? "active" : ""}`}
                      aria-pressed={showHiddenAlerts}
                      onClick={() => setShowHiddenAlerts((v) => !v)}
                    >
                      {showHiddenAlerts ? "Hidden shown" : "Show hidden"}
                      {hiddenAlertCount > 0 ? ` (${hiddenAlertCount})` : ""}
                    </button>
                    {(hideSummaryAlerts || hideGenericAlerts || hiddenAlertCount > 0) && (
                      <span className="muted">
                        Showing {notifFiltered.length} of {notifBase.length} alerts
                      </span>
                    )}
                    {hiddenRuleError && (
                      <span className="muted" role="alert">{hiddenRuleError}</span>
                    )}
                  </div>
                  {notifFiltered.length === 0 ? (
                    <p className="panel-empty">
                      {notifSearch
                        ? `No alerts match "${notifSearch}".`
                        : notifBase.length > 0
                          ? "Every alert here is hidden by the summary/generic toggles above."
                          : "No alerts since the chosen day."}
                    </p>
                  ) : (
                    <ul className="messages-list" data-testid="notif-list">
                      {notifFiltered.map((m, i) => {
                        const prev = notifFiltered[i - 1];
                        const showDay =
                          !prev || new Date(prev.capturedAt).toDateString() !== new Date(m.capturedAt).toDateString();
                        return (
                          <Fragment key={m.id}>
                            {showDay && (
                              <li className="day-row" aria-hidden="true">
                                <span>{dayLabel(m.capturedAt)}</span>
                              </li>
                            )}
                            <li className="message-item">
                              <div className="msg-head">
                                <span className="msg-sender">{m.payload.sender ?? "Unknown"}</span>
                                <span className="msg-app">{appName(m.payload.app)}</span>
                                {alertTagsOf(m.payload).summary && (
                                  <span className="msg-tag">Summary</span>
                                )}
                                {alertTagsOf(m.payload).generic && (
                                  <span className="msg-tag">Generic</span>
                                )}
                                {alertIsHidden(m.payload, hiddenRules) && (
                                  <span className="msg-tag">Hidden</span>
                                )}
                                <span className="msg-time">{shortTime(m.capturedAt)}</span>
                                <button
                                  type="button"
                                  className="chip"
                                  title="Hide notifications like this in the dashboard (still captured and stored)"
                                  onClick={() => void saveHiddenRules([...hiddenRules, newHiddenRule(m.payload)])}
                                >
                                  <EyeOff size={13} /> Hide this
                                </button>
                              </div>
                              <div className="msg-text">{m.payload.text}</div>
                            </li>
                          </Fragment>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
            </section>
          )}

          {/* ------------------------------------------------------------- Calls */}
          {tab === "calls" && (
            <section className="panel">
              <div className="panel-head">
                <Phone size={18} />
                <h2>Calls</h2>
                <button
                  type="button"
                  className="icon-btn load-all-calls-btn"
                  onClick={loadAllCalls}
                  disabled={loadingAllCalls}
                  aria-label="Load all calls"
                  title="Load all calls for this filter (3,000 per batch)"
                >
                  <ChevronsDown size={18} />
                </button>
                {calls.length > 0 && <span className="panel-head-meta">{pluralize(calls.length, "call")}</span>}
              </div>
              {loadingAllCalls && (
                <div className="load-all-calls-bar">
                  {loadAllCallsProgress && (
                    <p className="muted load-more-note" role="status">
                      {loadAllCallsProgress}
                    </p>
                  )}
                  <button
                    type="button"
                    className="load-older load-all-stop"
                    onClick={() => {
                      loadAllCallsCancelRef.current = true;
                    }}
                  >
                    Stop loading
                  </button>
                </div>
              )}
              {!loadingAllCalls && loadAllCallsNote && (
                <p className="muted load-more-note" role="status">
                  {loadAllCallsNote}
                </p>
              )}
              {calls.length === 0 ? (
                <p className="panel-empty">No calls captured yet.</p>
              ) : (
                <>
                  <div className="search-box">
                    <Search size={16} />
                    <input
                      type="text"
                      aria-label="Search calls"
                      placeholder="Search by name or number…"
                      value={callSearch}
                      onChange={(e) => setCallSearch(e.target.value)}
                    />
                    {callSearch && (
                      <button className="search-clear" onClick={() => setCallSearch("")} aria-label="Clear search">
                        <X size={14} />
                      </button>
                    )}
                    <DaySelect value={effectiveDay} onChange={setDayFilter} days={dayOptions} />
                  </div>
                  {callsFiltered.length === 0 ? (
                    <p className="panel-empty">
                      {callSearch ? `No calls match "${callSearch}".` : "No calls since the chosen day."}
                    </p>
                  ) : (
                    <ul className="row-list" data-testid="calls">
                      {callsFiltered.map((c, i) => {
                        const prev = callsFiltered[i - 1];
                        const showDay =
                          !prev || new Date(prev.capturedAt).toDateString() !== new Date(c.capturedAt).toDateString();
                        return (
                          <Fragment key={c.id}>
                            {showDay && (
                              <li className="day-row" aria-hidden="true">
                                <span>{dayLabel(c.capturedAt)}</span>
                              </li>
                            )}
                            <li className="row-item">
                              <span className="row-icon">{callIcon(c.payload.direction)}</span>
                              <div className="row-main">
                                <span className="row-title">{c.payload.name ?? c.payload.number ?? "Unknown"}</span>
                                <span className="row-sub">
                                  {c.payload.app ? (
                                    // In-app (VoIP) call: no cellular number or reliable duration, so
                                    // show which app it was on instead.
                                    <span className="call-app">{appName(c.payload.app)} call</span>
                                  ) : (
                                    <>
                                      {c.payload.name && c.payload.number ? `${c.payload.number}, ` : ""}
                                      {formatCallDuration(c.payload.durationSec)}
                                    </>
                                  )}
                                </span>
                              </div>
                              <span className={`call-dir call-${c.payload.direction}`}>{c.payload.direction}</span>
                              <span className="row-time">{shortTime(c.capturedAt)}</span>
                            </li>
                          </Fragment>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
            </section>
          )}

          {/* ------------------------------------------------- SMS / Contacts / Calendar */}
          {tab === "sms" && <SmsPanel deviceId={id} />}
          {tab === "contacts" && <ContactsPanel deviceId={id} />}
          {tab === "calendar" && <CalendarPanel deviceId={id} />}

          {/* ------------------------------------------------------------- Watchlist */}
          {tab === "watchlist" && (
            <Watchlist deviceId={id} allMatches={watchAll} onTermsChanged={loadWatchAll} onJump={jumpToMatch} />
          )}

          {tab === "media" && (
            <Media
              deviceId={id}
              items={mediaEvents}
              callCount={calls.length}
              hasMore={mediaHasMore}
              loading={loadingMedia}
              progress={mediaProgress}
              note={mediaNote}
              onLoadMore={loadMoreMedia}
              onLoadAll={loadAllMedia}
              onStop={() => { mediaCancelRef.current = true; }}
            />
          )}

          {/* ------------------------------------------------------------- Location */}
          {tab === "location" && (
            <>
              <section className="panel">
                <div className="panel-head">
                  <MapPin size={18} />
                  <h2>Location</h2>
                  <label className="day-select">
                    <span className="day-select-label">Day</span>
                    <select
                      value={locDay}
                      onChange={(e) => setLocDay(e.target.value)}
                      aria-label="Filter location by day"
                    >
                      {locDayOptions.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {latest ? (
                  <div data-testid="latest-loc">
                    {latest.payload.place && <p className="loc-place">{latest.payload.place}</p>}
                    <p className="muted loc-meta">
                      {latest.payload.place
                        ? `${latest.payload.lat.toFixed(5)}, ${latest.payload.lon.toFixed(5)}`
                        : `Latest: ${latest.payload.lat.toFixed(5)}, ${latest.payload.lon.toFixed(5)}`}
                      {latest.payload.accuracyM ? ` · within ${Math.round(latest.payload.accuracyM)} m` : ""} · at{" "}
                      {new Date(latest.capturedAt).toLocaleString()}
                      {" · "}
                      <a
                        className="maps-link"
                        href={`https://www.google.com/maps/search/?api=1&query=${latest.payload.lat},${latest.payload.lon}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open in Google Maps
                      </a>
                    </p>
                  </div>
                ) : (
                  <p className="panel-empty">No location reported yet.</p>
                )}
                {locDay !== "all" && (
                  <p className="muted loc-meta" role="status">
                    {mapPoints.length === 0
                      ? `No location recorded on ${locDayLabel}.`
                      : `Showing ${mapPoints.length} location point${mapPoints.length === 1 ? "" : "s"} on ${locDayLabel}. Tap anywhere on the line to check that spot in Google Maps.`}
                  </p>
                )}
                <LocationMap
                  points={mapPoints}
                  zones={mapZones}
                  placingRadius={placing ? zoneRadius : null}
                  pendingCenter={pendingCenter}
                  onPick={(lat, lon) => setPendingCenter({ lat, lon })}
                  focus={mapFocus}
                />
              </section>

              {/* Safe zones (geofences) */}
              <section className="panel" data-testid="safe-zones">
                <div className="panel-head">
                  <MapPin size={18} />
                  <h2>Safe zones</h2>
                  {zones.length > 0 && <span className="panel-head-meta">{pluralize(zones.length, "zone")}</span>}
                </div>
                <p className="muted" style={{ marginBottom: "0.8rem" }}>
                  Draw a circle around a place like home or school. You'll see a log here whenever the
                  phone enters or leaves it.
                </p>

                {!placing ? (
                  <button className="secondary" onClick={() => setPlacing(true)}>
                    <MapPin size={15} /> Add a zone
                  </button>
                ) : (
                  <div className="zone-form" data-testid="zone-form">
                    <input
                      type="text"
                      placeholder="Name this place, e.g. School"
                      aria-label="Zone name"
                      value={zoneName}
                      onChange={(e) => setZoneName(e.target.value)}
                    />
                    <label className="zone-radius">
                      <span>Size: {zoneRadius} m</span>
                      <input
                        type="range"
                        min={50}
                        max={1000}
                        step={25}
                        value={zoneRadius}
                        onChange={(e) => setZoneRadius(Number(e.target.value))}
                        aria-label="Zone radius in metres"
                      />
                    </label>
                    <p className="muted zone-hint">
                      {pendingCenter ? "Centre set — adjust the size or save." : "Now tap the map above to place it."}
                    </p>
                    <div className="zone-actions">
                      <button
                        className="primary"
                        disabled={!zoneName.trim() || !pendingCenter}
                        onClick={saveZone}
                      >
                        Save zone
                      </button>
                      <button
                        className="secondary"
                        onClick={() => {
                          setPlacing(false);
                          setPendingCenter(null);
                          setZoneName("");
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {zones.length > 0 && (
                  <ul className="zone-list">
                    {zones.map((z) => (
                      <li key={z.id} className="zone-item">
                        <MapPin size={15} />
                        <span className="zone-name">{z.name}</span>
                        <span className="zone-meta">{z.radiusM} m</span>
                        <button
                          className="zone-del"
                          aria-label={`Remove ${z.name}`}
                          onClick={() => removeZone(z.id)}
                        >
                          <X size={14} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* Zone activity (enter/leave), browsable by day */}
              <section className="panel" data-testid="zone-activity">
                <div className="panel-head">
                  <HistoryIcon size={18} />
                  <h2>Zone activity</h2>
                  {zoneActivityOpen && (
                    <DaySelect value={dayFilter} onChange={setDayFilter} days={dayOptions} />
                  )}
                  <button
                    className="panel-toggle"
                    onClick={() => setZoneActivityOpen((v) => !v)}
                    aria-expanded={zoneActivityOpen}
                    aria-label={zoneActivityOpen ? "Close zone activity" : "Open zone activity"}
                    title={zoneActivityOpen ? "Close" : "Open"}
                  >
                    {zoneActivityOpen ? <ChevronUp size={20} /> : <ChevronDown size={20} />}
                  </button>
                </div>
                {zoneActivityOpen && (() => {
                  const list = crossings.filter((x) => onDay(x.capturedAt));
                  if (list.length === 0) {
                    return <p className="panel-empty">No enter/leave since the chosen day.</p>;
                  }
                  return (
                    <ul className="row-list" data-testid="crossings">
                      {list.map((x) => (
                        <li key={x.id} className="row-item">
                          <span className={`zone-dir zone-${x.payload.transition}`}>
                            {x.payload.transition === "enter" ? "Entered" : "Left"}
                          </span>
                          <div className="row-main">
                            <span className="row-title">{x.payload.zoneName}</span>
                          </div>
                          <span className="row-time">{new Date(x.capturedAt).toLocaleString()}</span>
                        </li>
                      ))}
                    </ul>
                  );
                })()}
              </section>

              <section className="panel">
                <div className="panel-head">
                  <HistoryIcon size={18} />
                  <h2>Location history</h2>
                </div>
                {historyEvents.length === 0 ? (
                  <p className="panel-empty">
                    {events.length === 0
                      ? "Nothing yet."
                      : `No location recorded on ${locDayLabel}.`}
                  </p>
                ) : (
                  <ul className="history-list" data-testid="loc-history">
                    {historyEvents.map((e) => (
                      <li key={e.id} className="loc-hist-row">
                        <button
                          className="loc-hist-main"
                          onClick={() => {
                            setMapFocus({ lat: e.payload.lat, lon: e.payload.lon, nonce: Date.now() });
                            window.scrollTo({ top: 0, behavior: "smooth" });
                          }}
                          title="Show on the map"
                        >
                          <span className="loc-hist-place">
                            {e.payload.place ?? `${e.payload.lat.toFixed(5)}, ${e.payload.lon.toFixed(5)}`}
                          </span>
                          <span className="loc-hist-time">{new Date(e.capturedAt).toLocaleString()}</span>
                        </button>
                        <a
                          className="maps-link loc-hist-maps"
                          href={`https://www.google.com/maps/search/?api=1&query=${e.payload.lat},${e.payload.lon}`}
                          target="_blank"
                          rel="noreferrer"
                          title="Open in Google Maps"
                        >
                          <MapPin size={14} />
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}

          {/* ------------------------------------------------------------- Apps */}
          {tab === "apps" && (
            <>
              <section className="panel">
                <div className="panel-head">
                  <AppWindow size={18} />
                  <h2>App usage today</h2>
                </div>
                {usage.length === 0 ? (
                  <p className="panel-empty">No app usage reported yet.</p>
                ) : (
                  <ul className="row-list" data-testid="usage">
                    {usage.map((u) => (
                      <li key={u.packageName} className="row-item">
                        <span className="row-icon">
                          <AppWindow size={16} />
                        </span>
                        <div className="row-main">
                          <span className="row-title">{appName(u.packageName)}</span>
                          <span className="row-sub">{u.packageName}</span>
                        </div>
                        <span className="row-value">{formatDuration(u.foregroundMs)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <InstalledAppsPanel deviceId={id} />
              <section className="panel">
                <div className="panel-head">
                  <ShieldBan size={18} />
                  <h2>App limits</h2>
                </div>
                <p className="muted">A blocked app is sent back to the home screen whenever it's opened.</p>
                {knownApps.length === 0 ? (
                  <p className="panel-empty">No apps seen yet. They appear here once the phone reports usage.</p>
                ) : (
                  <ul className="row-list" data-testid="limits">
                    {knownApps.map((pkg) => {
                      const isBlocked = blocked.includes(pkg);
                      return (
                        <li key={pkg} className="limit-row">
                          <span className="row-icon">
                            <AppWindow size={16} />
                          </span>
                          <div className="row-main">
                            <span className="row-title">{appName(pkg)}</span>
                            <span className="row-sub">{pkg}</span>
                          </div>
                          <label className={`switch danger ${isBlocked ? "active" : ""}`}>
                            {isBlocked ? "Blocked" : "Allowed"}
                            <input type="checkbox" checked={isBlocked} onChange={() => toggleBlock(pkg)} />
                            <span className="switch-track" />
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </>
          )}

          {/* ------------------------------------------------------------- Live */}
          {tab === "live" && (
            <>
              <section className="panel">
                <div className="panel-head">
                  <ScreenShare size={18} />
                  <h2>Live screen</h2>
                </div>
                <p className="muted">
                  The phone shows a notice while you watch, and the person approves screen sharing once on
                  the phone. Turn on <strong>Control</strong> to drive it: tap, swipe/scroll, long-press,
                  Back/Home/Recents and type text. (Control needs Accessibility on.)
                </p>
                <LiveScreen deviceId={id} />
              </section>
              <section className="panel">
                <div className="panel-head">
                  <Lock size={18} />
                  <h2>Remote lock</h2>
                </div>
                <p className="muted">
                  Locking works once device admin is turned on in the Andsv app. Unlocking a PIN needs the
                  phone to be set up as a managed device.
                </p>
                <div className="live-controls">
                  <button className="secondary" onClick={() => sendCmd("lock")}>
                    <Lock size={15} />
                    Lock phone
                  </button>
                  <button className="secondary" onClick={() => sendCmd("unlock")}>
                    <Unlock size={15} />
                    Unlock phone
                  </button>
                  {cmdStatus && <span className="muted">{cmdStatus}</span>}
                </div>
              </section>
            </>
          )}

          {/* ------------------------------------------------------------- Setup */}
          {tab === "setup" && (
            <section className={`panel setup ${setupComplete ? "complete" : ""}`} data-testid="setup">
              <div className="setup-head">
                <span className="setup-title">
                  <ListChecks size={20} />
                  {setupComplete ? "Setup complete" : "Finish setup"}
                </span>
                {perms && (
                  <span className={`setup-count ${setupComplete ? "ok" : ""}`}>
                    {setupOn} of {setupRows.length} on
                  </span>
                )}
              </div>

              {!perms ? (
                <p className="panel-empty">
                  Setup status hasn't been reported yet. Update the Andsv app on the phone to{" "}
                  <strong>v0.3.1 or newer</strong> and open it once, then check back here.
                </p>
              ) : (
                <>
                  <div className="setup-bar">
                    <span style={{ width: `${(setupOn / setupRows.length) * 100}%` }} />
                  </div>
                  <p className="setup-note">
                    {setupComplete
                      ? "Everything is on and reporting from the phone."
                      : "These turn on from the phone — they can't be switched on from here. Open Andsv on the phone to finish."}
                  </p>
                  <ul className="setup-list">
                    {setupRows.map((row) => {
                      const state = row.on ? "done" : row.stalled ? "stalled" : "todo";
                      return (
                        <li key={row.key} className={`setup-row ${state}`}>
                          <span className="setup-ic">{row.on && <Check size={14} strokeWidth={3} />}</span>
                          <div className="setup-main">
                            <div className="setup-name">{row.name}</div>
                            <div className="setup-desc">{row.desc}</div>
                            {row.stalled && <div className="setup-steps">{STALLED_NOTE}</div>}
                            {!row.granted && row.steps && <div className="setup-steps">{row.steps}</div>}
                          </div>
                          <span className={`setup-state ${row.on ? "on" : "off"}`}>
                            {row.on ? "On" : row.stalled ? "Paused" : "Off"}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                  <p className="setup-foot">
                    {typeof perms.outboxCount === "number" && perms.outboxCount > 0
                      ? `${perms.outboxCount} captured event(s) still waiting on the phone${perms.outboxOldestAt ? ` since ${new Date(perms.outboxOldestAt).toLocaleString()}` : ""}. `
                      : ""}
                    Last checked {new Date(statusEvt!.capturedAt).toLocaleString()}
                    {statusEvt!.payload.appVersion ? ` · Andsv ${statusEvt!.payload.appVersion}` : ""}
                    {activity.configVersion !== undefined ? ` · Config v${activity.configVersion}` : ""}
                    {activity.foregroundApp
                      ? ` · Now in ${appName(activity.foregroundApp)}${activity.windowTitle ? ` — ${activity.windowTitle}` : ""}`
                      : ""}
                  </p>
                </>
              )}
            </section>
          )}

          {/* ------------------------------------------------------------- Device */}
          {tab === "settings" && (
            <>
            <section className="panel" data-testid="capture-settings">
              <div className="panel-head">
                <ImageIcon size={18} />
                <h2>Capture settings</h2>
              </div>
              <p className="muted" style={{ marginBottom: "0.9rem" }}>
                Choose what media the phone collects and when it uploads. These apply to this phone and
                take effect within a few minutes.
              </p>
              {captureError && (
                <p className="panel-empty" role="alert" data-testid="capture-save-error">
                  {captureError}
                </p>
              )}
              <ul className="toggle-list">
                <li className="toggle-row">
                  <div>
                    <div className="toggle-title">Upload media on wifi only</div>
                    <div className="toggle-sub">Protects the phone's data plan; media waits for wifi. Turn off to upload on mobile data too.</div>
                  </div>
                  <label className={`switch ${capture.mediaWifiOnly ? "active" : ""}`}>
                    <input type="checkbox" checked={capture.mediaWifiOnly} onChange={(e) => saveCapture({ ...capture, mediaWifiOnly: e.target.checked })} />
                    <span className="switch-track" />
                  </label>
                </li>
                <li className="toggle-row">
                  <div><div className="toggle-title">Photos</div><div className="toggle-sub">WhatsApp photos</div></div>
                  <label className={`switch ${capture.capturePhotos ? "active" : ""}`}>
                    <input type="checkbox" checked={capture.capturePhotos} onChange={(e) => saveCapture({ ...capture, capturePhotos: e.target.checked })} />
                    <span className="switch-track" />
                  </label>
                </li>
                <li className="toggle-row">
                  <div><div className="toggle-title">Videos</div><div className="toggle-sub">WhatsApp videos</div></div>
                  <label className={`switch ${capture.captureVideo !== false ? "active" : ""}`}>
                    <input type="checkbox" checked={capture.captureVideo !== false} onChange={(e) => saveCapture({ ...capture, captureVideo: e.target.checked })} />
                    <span className="switch-track" />
                  </label>
                </li>
                <li className="toggle-row">
                  <div><div className="toggle-title">Voice notes</div><div className="toggle-sub">WhatsApp voice notes</div></div>
                  <label className={`switch ${capture.captureVoice ? "active" : ""}`}>
                    <input type="checkbox" checked={capture.captureVoice} onChange={(e) => saveCapture({ ...capture, captureVoice: e.target.checked })} />
                    <span className="switch-track" />
                  </label>
                </li>
                <li className="toggle-row">
                  <div><div className="toggle-title">Call recordings</div><div className="toggle-sub">Recorded on the phone (needs the phone's call recording turned on)</div></div>
                  <label className={`switch ${capture.captureCalls ? "active" : ""}`}>
                    <input type="checkbox" checked={capture.captureCalls} onChange={(e) => saveCapture({ ...capture, captureCalls: e.target.checked })} />
                    <span className="switch-track" />
                  </label>
                </li>
                <li className="toggle-row">
                  <div><div className="toggle-title">Documents</div><div className="toggle-sub">WhatsApp documents (PDFs, Word, Excel, etc.)</div></div>
                  <label className={`switch ${capture.captureDocuments ? "active" : ""}`}>
                    <input type="checkbox" checked={capture.captureDocuments} onChange={(e) => saveCapture({ ...capture, captureDocuments: e.target.checked })} />
                    <span className="switch-track" />
                  </label>
                </li>
                <li className="toggle-row">
                  <div>
                    <div className="toggle-title">Limit file size</div>
                    <div className="toggle-sub">Turn off to receive media of any size (up to the 100 MB system limit).</div>
                  </div>
                  <label className={`switch ${capture.limitMediaSize ? "active" : ""}`}>
                    <input type="checkbox" checked={capture.limitMediaSize} onChange={(e) => saveCapture({ ...capture, limitMediaSize: e.target.checked })} />
                    <span className="switch-track" />
                  </label>
                </li>
                {capture.limitMediaSize && (
                  <li className="toggle-row" data-testid="max-media-size">
                    <div>
                      <div className="toggle-title">Skip files larger than {capture.maxMediaMb} MB</div>
                      <div className="toggle-sub">
                        Keeps big files from using storage and data. Saved value: {capture.maxMediaMb} MB.
                        {maxMediaDraft !== null && maxMediaDraft !== capture.maxMediaMb
                          ? ` Unsaved change: ${maxMediaDraft} MB — tap Save to apply it.`
                          : " Use − / + or type a value, then tap Save."}
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "0.4rem", flexWrap: "wrap", justifyContent: "flex-end" }}>
                      <button
                        type="button"
                        className="secondary"
                        aria-label="Decrease max media size"
                        onClick={() =>
                          setMaxMediaDraft(Math.max(1, (maxMediaDraft ?? capture.maxMediaMb) - 5))}
                      >
                        −
                      </button>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        step={1}
                        inputMode="numeric"
                        value={maxMediaDraft ?? capture.maxMediaMb}
                        aria-label="Max media size in MB"
                        style={{ width: 72, textAlign: "center" }}
                        onChange={(e) => {
                          const n = Number(e.target.value);
                          if (Number.isFinite(n)) {
                            setMaxMediaDraft(Math.min(100, Math.max(1, Math.round(n))));
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="secondary"
                        aria-label="Increase max media size"
                        onClick={() =>
                          setMaxMediaDraft(Math.min(100, (maxMediaDraft ?? capture.maxMediaMb) + 5))}
                      >
                        +
                      </button>
                      <button
                        type="button"
                        className="primary"
                        data-testid="max-media-save"
                        disabled={maxMediaDraft === null || maxMediaDraft === capture.maxMediaMb}
                        onClick={() => {
                          if (maxMediaDraft !== null && maxMediaDraft !== capture.maxMediaMb) {
                            void saveCapture({ ...capture, maxMediaMb: maxMediaDraft });
                            setMaxMediaDraft(null);
                          }
                        }}
                      >
                        Save
                      </button>
                      {maxMediaDraft !== null && maxMediaDraft !== capture.maxMediaMb && (
                        <button
                          type="button"
                          className="secondary"
                          data-testid="max-media-cancel"
                          onClick={() => setMaxMediaDraft(null)}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </li>
                )}
              </ul>
            </section>
            <section className="panel" data-testid="hidden-notifications">
              <div className="panel-head">
                <EyeOff size={18} />
                <h2>Hidden notifications</h2>
                {hiddenRules.length > 0 && (
                  <span className="panel-head-meta">{pluralize(hiddenRules.length, "rule")}</span>
                )}
              </div>
              <p className="muted" style={{ marginBottom: "0.9rem" }}>
                Matching alerts are hidden in this dashboard only. The phone keeps capturing
                them and they stay stored on the server, so nothing is lost. Numbers in a
                pattern act as wildcards, so changing values still match.
              </p>
              {hiddenRuleError && (
                <p className="panel-empty" role="alert">{hiddenRuleError}</p>
              )}
              {hiddenRules.length === 0 ? (
                <p className="panel-empty">
                  No hide rules yet. Use “Hide this” on any alert to create one.
                </p>
              ) : (
                <ul className="toggle-list">
                  {hiddenRules.map((rule) => (
                    <li className="toggle-row" key={rule.id}>
                      <div style={{ flex: 1 }}>
                        <div className="toggle-title">{rule.app ? appName(rule.app) : "Any app"}</div>
                        <input
                          type="text"
                          aria-label="Hide rule pattern"
                          value={hiddenRuleDrafts[rule.id] ?? rule.pattern}
                          onChange={(e) =>
                            setHiddenRuleDrafts((d) => ({ ...d, [rule.id]: e.target.value }))}
                          onBlur={() => {
                            const draft = (hiddenRuleDrafts[rule.id] ?? rule.pattern).trim();
                            if (draft && draft !== rule.pattern) {
                              void saveHiddenRules(hiddenRules.map((r) =>
                                r.id === rule.id ? { ...r, pattern: draft } : r));
                            }
                          }}
                          style={{ width: "100%" }}
                        />
                      </div>
                      <button
                        type="button"
                        className="chip"
                        onClick={() => void saveHiddenRules(hiddenRules.filter((r) => r.id !== rule.id))}
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <RemotePanel
              deviceId={id}
              appVersion={activity.appVersion}
              configVersion={activity.configVersion}
            />
            </>
          )}
          {tab === "device" && (
            <>
            <section className="panel" data-testid="server-list">
              <div className="panel-head">
                <Server size={18} />
                <h2>Servers</h2>
              </div>
              <p className="muted" style={{ marginBottom: "0.9rem" }}>
                Set by the owner in the signed server list (version {serverListVersion}). Servers
                can't be added or removed here — the phone sends the main copy to the main server
                and a mirror copy to each mirror.
              </p>
              <ul className="toggle-list">
                {servers.map((entry) => {
                  const status = serverStatus(entry);
                  const viewing = entry.id === currentServerId;
                  return (
                    <li className="toggle-row" key={entry.id} data-testid={`server-row-${entry.id}`}>
                      <div>
                        <div className="toggle-title">
                          {entry.name}
                          {viewing ? " · viewing this server" : ""}
                        </div>
                        <div className="toggle-sub server-url">{entry.url}</div>
                        <div className="toggle-sub" data-testid={`server-status-${entry.id}`}>
                          {entry.role === "main" ? "Main" : "Mirror"} — {status.detail}
                          {viewing
                            ? ` Last seen on this server: ${
                                device?.lastSeenAt ? new Date(device.lastSeenAt).toLocaleString() : "never"
                              }.`
                            : ""}
                        </div>
                      </div>
                      <span className={`setup-state ${status.behind ? "off" : "on"}`}>{status.badge}</span>
                    </li>
                  );
                })}
              </ul>
            </section>
            <section className="panel" data-testid="local-cache">
              <div className="panel-head">
                <HistoryIcon size={18} />
                <h2>Local cache</h2>
              </div>
              <p className="muted">
                Saves a copy of this device's dashboard data in this browser so reopening does not
                re-read the database history. The database remains the main copy; sync only fetches
                new events. Turn off on a shared computer.
              </p>
              <ul className="toggle-list">
                <li className="toggle-row">
                  <div>
                    <div className="toggle-title">Local cache</div>
                    <div className="toggle-sub">
                      {cacheOn
                        ? cacheSavedAt
                          ? `Saved in this browser ${new Date(cacheSavedAt).toLocaleString()}`
                          : "On — will save after the first load"
                        : "Off — reads directly from the database"}
                    </div>
                  </div>
                  <label className={`switch ${cacheOn ? "active" : ""}`}>
                    <input type="checkbox" checked={cacheOn} onChange={(e) => void toggleCache(e.target.checked)} />
                    <span className="switch-track" />
                  </label>
                </li>
              </ul>
              {cacheSaveError && (
                <p className="error" role="alert" data-testid="cache-save-error">{cacheSaveError}</p>
              )}
              {cacheOn && (
                <div className="live-controls">
                  <button className="secondary" onClick={() => void syncNow()} disabled={syncing}>
                    <RefreshCw size={15} /> {syncing ? "Syncing…" : "Sync now"}
                  </button>
                  <button className="secondary" onClick={() => void forceReloadCache()}>
                    Force reload from database
                  </button>
                  <button className="secondary" onClick={() => void clearCacheOnly()}>
                    Clear local cache
                  </button>
                </div>
              )}
            </section>
            <section className="panel" data-testid="load-everything">
              <div className="panel-head">
                <ChevronsDown size={18} />
                <h2>Load everything</h2>
              </div>
              <p className="muted">
                Loads the full history for one date range into this browser — chats, alerts, calls,
                locations and media — so the day filter and search can see it. It loads from the
                server you are viewing now: {servers.find((s) => s.id === currentServerId)?.name ?? currentServerId}.
                It loads in batches of {HISTORY_PAGE_SIZE.toLocaleString()}, up to about{" "}
                {LOAD_ALL_MSG_CAP.toLocaleString()} messages per source in one tap. This pulls a lot
                at once, so it can use a lot of data. Nothing is deleted; the database is only read.
              </p>
              <div className="load-all-controls">
                <label className="day-select">
                  <span className="day-select-label">Range</span>
                  <select
                    value={loadRange}
                    onChange={(e) => setLoadRange(e.target.value as LoadRange)}
                    aria-label="Date range to load"
                    disabled={loadingAll}
                  >
                    <option value="all">All days</option>
                    <option value="today">Today</option>
                    <option value="yesterday">Yesterday</option>
                    <option value="last7">Last 7 days</option>
                    <option value="day">One day…</option>
                  </select>
                </label>
                {loadRange === "day" && (
                  <label className="day-select">
                    <span className="day-select-label">Day</span>
                    <input
                      type="date"
                      value={loadDay}
                      onChange={(e) => setLoadDay(e.target.value)}
                      aria-label="Day to load"
                      disabled={loadingAll}
                    />
                  </label>
                )}
                <button onClick={() => void loadEverything()} disabled={loadingAll}>
                  <ChevronsDown size={15} /> {loadingAll ? "Loading…" : "Load everything"}
                </button>
                {loadingAll && (
                  <button className="secondary" onClick={() => { loadAllCancelRef.current = true; }}>
                    Stop
                  </button>
                )}
              </div>
              {loadingAll && loadAllProgress && (
                <p className="muted" role="status" style={{ marginBottom: 0 }}>{loadAllProgress}</p>
              )}
              {!loadingAll && loadAllResult && (
                <p className="muted" role="status" style={{ marginBottom: 0 }}>{loadAllResult}</p>
              )}
              {!loadingAll && loadAllError && (
                <p className="muted" role="alert" style={{ marginBottom: 0 }}>{loadAllError}</p>
              )}
            </section>
            <section className="panel" data-testid="device-manage">
              <div className="panel-head">
                <Settings size={18} />
                <h2>Device</h2>
              </div>
              <dl className="facts">
                <dt>Paired</dt>
                <dd>{device?.pairedAt ? new Date(device.pairedAt).toLocaleString() : "Not yet"}</dd>
                <dt>Consent recorded</dt>
                <dd>{device?.consentAcceptedAt ? new Date(device.consentAcceptedAt).toLocaleString() : "Not yet"}</dd>
                <dt>Last seen</dt>
                <dd>{device?.lastSeenAt ? new Date(device.lastSeenAt).toLocaleString() : "Never"}</dd>
                {activity.foregroundApp && (
                  <>
                    <dt>Current app</dt>
                    <dd>
                      {appName(activity.foregroundApp)}
                      {activity.windowTitle ? ` — ${activity.windowTitle}` : ""}
                    </dd>
                  </>
                )}
                {activity.appVersion && (
                  <>
                    <dt>App version</dt>
                    <dd>Andsv {activity.appVersion}</dd>
                  </>
                )}
                {activity.configVersion !== undefined && (
                  <>
                    <dt>Config version</dt>
                    <dd>v{activity.configVersion}</dd>
                  </>
                )}
              </dl>
              <p className="muted">
                Re-link to pair the app again, for example after reinstalling it on the phone. Delete removes
                the device and everything it reported.
              </p>
              <div className="live-controls">
                <button className="secondary" onClick={relink} disabled={relinkBusy}>
                  <RefreshCw size={15} />
                  {relinkBusy ? "Generating…" : "Re-link (new pairing code)"}
                </button>
                <button className="danger-btn" onClick={removeDevice} disabled={deleteBusy}>
                  <Trash2 size={15} />
                  {deleteBusy ? "Deleting…" : "Delete device"}
                </button>
              </div>
              {pairCode && (
                <div className="card paircode" data-testid="relink-code" style={{ marginTop: "1.1rem", marginBottom: 0 }}>
                  <p>
                    On the phone, open the Andsv app and enter this code. The person using the phone confirms
                    they agree. The code expires in 15 minutes.
                  </p>
                  <div className="code-row">
                    <span className="code">{formatPairCode(pairCode)}</span>
                    <button className="secondary" onClick={() => navigator.clipboard?.writeText(pairCode)}>
                      <Copy size={14} />
                      Copy
                    </button>
                  </div>
                </div>
              )}
            </section>
            {(() => {
              const diag = statusEvt?.payload.permissions?.diag ?? [];
              // New phone logs start "yyyy-MM-dd HH:mm:ss [server] tag: …" where server is a
              // signed-list id ("cloudflare"/"aws") or "phone" for on-device lines. Older lines
              // have no [server] marker: "sync:" is Cloudflare, "mirror sync …" is AWS, the
              // rest is the phone itself. The server filter below uses this, and the copy
              // button copies exactly what is shown after both filters.
              const diagServerOf = (line: string): string => {
                const marked = line.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[([^\]]+)\]/);
                if (marked) return marked[1];
                const body = line.replace(/^\d{2}:\d{2}:\d{2} /, "").replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /, "");
                if (body.startsWith("mirror sync")) return "aws";
                if (body.startsWith("sync:")) return "cloudflare";
                return "phone";
              };
              // Day a line belongs to. New lines start with their date; old phone logs only
              // carry "HH:mm:ss", so they count as today — otherwise picking today hides
              // every line the phone sent before its app update.
              const diagDayOf = (line: string): string => {
                const dated = line.match(/^(\d{4}-\d{2}-\d{2}) \d{2}:\d{2}:\d{2}/);
                if (dated) return dated[1];
                const d = new Date();
                const pad = (n: number) => String(n).padStart(2, "0");
                return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
              };
              const shown = [...diag].reverse().filter(
                (line) =>
                  (!diagDay || diagDayOf(line) === diagDay) &&
                  (diagServer === "all" || diagServerOf(line) === diagServer),
              );
              const copyDiag = async () => {
                try {
                  await navigator.clipboard?.writeText(shown.join("\n"));
                  setDiagCopied(true);
                  setTimeout(() => setDiagCopied(false), 2000);
                } catch { /* clipboard unavailable */ }
              };
              return (
                <section className="panel" data-testid="diagnostics">
                  <div className="panel-head">
                    <ListChecks size={18} />
                    <h2>Diagnostics</h2>
                  </div>
                  <p className="muted" style={{ marginBottom: "0.7rem" }}>
                    Recent notes from the phone — handy for working out why something isn't capturing.
                    Updated each time the phone checks in.
                  </p>
                  <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center", marginBottom: "0.7rem" }}>
                    <label className="muted" htmlFor="diag-server">Server</label>
                    <select
                      id="diag-server"
                      value={diagServer}
                      onChange={(e) => setDiagServer(e.target.value)}
                    >
                      <option value="all">All servers</option>
                      <option value="cloudflare">Cloudflare</option>
                      <option value="aws">AWS</option>
                      <option value="phone">Phone only</option>
                    </select>
                    <label className="muted" htmlFor="diag-day">Day</label>
                    <input
                      id="diag-day"
                      type="date"
                      value={diagDay}
                      onChange={(e) => setDiagDay(e.target.value)}
                    />
                    <button className="secondary" onClick={() => setDiagDay("")}>All days</button>
                    <button className="secondary" onClick={copyDiag} disabled={shown.length === 0}>
                      <Copy size={14} />
                      {diagCopied ? "Copied" : "Copy shown"}
                    </button>
                  </div>
                  {diag.length === 0 ? (
                    <p className="panel-empty">No recent notes.</p>
                  ) : shown.length === 0 ? (
                    <p className="panel-empty">No notes for that server and day.</p>
                  ) : (
                    <ul className="diag-log">
                      {shown.map((line, i) => (
                        <li key={i}>{line}</li>
                      ))}
                    </ul>
                  )}
                </section>
              );
            })()}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
