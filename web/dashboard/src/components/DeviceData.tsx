import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppWindow,
  CalendarDays,
  ContactRound,
  MessagesSquare,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  api,
  type CalendarPayload,
  type ContactPayload,
  type EventEnvelope,
  type InstalledAppsPayload,
  type SmsPayload,
} from "../api.ts";
import { dayLabel, pluralize, shortTime } from "../lib/format.ts";
import { HISTORY_PAGE_SIZE, retryPage } from "../lib/paging.ts";
import {
  calendarMatches,
  contactMatches,
  filterInstalledApps,
  filterSms,
  latestCalendar,
  latestContacts,
  latestInstalledApps,
  mergeDataEvents,
  smsAddress,
  smsDirection,
  smsText,
  smsTimeMs,
  splitCalendar,
  type CalendarRow,
  type SmsDirectionKey,
} from "../lib/deviceData.ts";

/**
 * SMS / Contacts / Calendar / Installed-apps views.
 *
 * Each panel loads only when its tab is opened (nothing here joins the device
 * page's seed/sync/cache machinery, so opening a device never pays for these
 * reads), in the same 3,000-per-batch pattern as Chats/Calls: the server
 * filters by kind+source, "Load older" pulls one more batch with the cursor,
 * and search runs over what is loaded. Contacts/calendar fold to the newest
 * event per id client-side; installed apps show the newest snapshot only.
 */

// Rows rendered at once; "Show more" reveals the rest of what is loaded
// without another server read. (A full 3,000-row list is heavy on a phone.)
const RENDER_PAGE = 300;

interface PagedEvents<P> {
  events: EventEnvelope<P>[];
  state: "loading" | "ready" | "error";
  loadingMore: boolean;
  exhausted: boolean;
  loadMore: () => void;
  reload: () => void;
}

function useEventPages<P>(deviceId: string, kind: string, source: string): PagedEvents<P> {
  const [events, setEvents] = useState<EventEnvelope<P>[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [loadingMore, setLoadingMore] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const cursorRef = useRef<{ before: string | null; beforeId: string | null }>({
    before: null,
    beforeId: null,
  });
  const busyRef = useRef(false);
  const generationRef = useRef(0);

  const fetchPage = useCallback(
    async (cursor: { before: string | null; beforeId: string | null }) => {
      const r = await retryPage(() =>
        api.getEvents(deviceId, kind, HISTORY_PAGE_SIZE, {
          source,
          before: cursor.before,
          beforeId: cursor.beforeId,
        }),
      );
      return {
        page: r.events as EventEnvelope<P>[],
        next: { before: r.nextBefore, beforeId: r.nextBeforeId },
      };
    },
    [deviceId, kind, source],
  );

  const reload = useCallback(() => {
    const generation = ++generationRef.current;
    busyRef.current = true;
    setState("loading");
    setEvents([]);
    setExhausted(false);
    cursorRef.current = { before: null, beforeId: null };
    void (async () => {
      try {
        const { page, next } = await fetchPage({ before: null, beforeId: null });
        if (generationRef.current !== generation) return;
        setEvents(mergeDataEvents([], page));
        cursorRef.current = next;
        setExhausted(!next.before || page.length < HISTORY_PAGE_SIZE);
        setState("ready");
      } catch {
        if (generationRef.current === generation) setState("error");
      } finally {
        if (generationRef.current === generation) busyRef.current = false;
      }
    })();
  }, [fetchPage]);

  useEffect(() => {
    reload();
  }, [reload]);

  const loadMore = useCallback(() => {
    if (busyRef.current || !cursorRef.current.before) return;
    const generation = generationRef.current;
    busyRef.current = true;
    setLoadingMore(true);
    void (async () => {
      try {
        const { page, next } = await fetchPage(cursorRef.current);
        if (generationRef.current !== generation) return;
        setEvents((prev) => mergeDataEvents(prev, page));
        cursorRef.current = next;
        setExhausted(!next.before || page.length < HISTORY_PAGE_SIZE);
      } catch {
        // Keep what is loaded; the button stays so the parent can retry.
      } finally {
        if (generationRef.current === generation) {
          busyRef.current = false;
          setLoadingMore(false);
        }
      }
    })();
  }, [fetchPage]);

  return { events, state, loadingMore, exhausted, loadMore, reload };
}

function SearchBox({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="search-box">
      <Search size={16} />
      <input
        type="text"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {value && (
        <button className="search-clear" onClick={() => onChange("")} aria-label="Clear search">
          <X size={14} />
        </button>
      )}
    </div>
  );
}

/** Load-older (server, 3,000/batch) + show-more (already loaded) footer. */
function PagerFooter({
  loaded,
  noun,
  exhausted,
  loadingMore,
  onLoadMore,
  shown,
  matching,
  onShowMore,
}: {
  loaded: number;
  noun: string;
  exhausted: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  shown: number;
  matching: number;
  onShowMore: () => void;
}) {
  return (
    <div className="data-pager">
      {shown < matching && (
        <button className="load-older" onClick={onShowMore}>
          Show more ({shown.toLocaleString()} of {matching.toLocaleString()} shown)
        </button>
      )}
      {!exhausted ? (
        <button className="load-older" onClick={onLoadMore} disabled={loadingMore}>
          {loadingMore
            ? `Loading older ${noun}…`
            : `Load older ${noun} (${HISTORY_PAGE_SIZE.toLocaleString()} per batch)`}
        </button>
      ) : (
        loaded > 0 && (
          <p className="muted load-more-end" role="status">
            This is the end of the list — {pluralize(loaded, noun.replace(/s$/, ""))} loaded.
          </p>
        )
      )}
    </div>
  );
}

function PanelState({
  state,
  empty,
  emptyText,
  onRetry,
}: {
  state: "loading" | "ready" | "error";
  empty: boolean;
  emptyText: string;
  onRetry: () => void;
}) {
  if (state === "loading") return <p className="panel-empty">Loading…</p>;
  if (state === "error")
    return (
      <p className="panel-empty">
        Could not load this. Check your connection.{" "}
        <button className="secondary" onClick={onRetry}>
          Try again
        </button>
      </p>
    );
  if (empty) return <p className="panel-empty">{emptyText}</p>;
  return null;
}

/* ---------------------------------------------------------------------- SMS */

export function SmsPanel({ deviceId }: { deviceId: string }) {
  const { events, state, loadingMore, exhausted, loadMore, reload } =
    useEventPages<SmsPayload>(deviceId, "message", "sms");
  const [search, setSearch] = useState("");
  const [direction, setDirection] = useState<SmsDirectionKey | "all">("all");
  const [visible, setVisible] = useState(RENDER_PAGE);
  useEffect(() => setVisible(RENDER_PAGE), [search, direction]);

  const filtered = useMemo(
    () => filterSms(events, search, direction).sort((a, b) => smsTimeMs(b) - smsTimeMs(a)),
    [events, search, direction],
  );
  const shown = filtered.slice(0, visible);

  return (
    <section className="panel" data-testid="sms">
      <div className="panel-head">
        <MessagesSquare size={18} />
        <h2>Text messages</h2>
        {events.length > 0 && (
          <span className="panel-head-meta">{pluralize(events.length, "message")} loaded</span>
        )}
      </div>
      <PanelState
        state={state}
        empty={events.length === 0}
        emptyText="No text messages captured yet. They appear here once SMS capture runs on the phone."
        onRetry={reload}
      />
      {state === "ready" && events.length > 0 && (
        <>
          <SearchBox
            label="Search text messages"
            placeholder="Search by number or message text"
            value={search}
            onChange={setSearch}
          />
          <div className="alert-filters" data-testid="sms-filters">
            {(
              [
                ["all", "All"],
                ["in", "Received"],
                ["out", "Sent"],
              ] as [SmsDirectionKey | "all", string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`chip ${direction === key ? "active" : ""}`}
                aria-pressed={direction === key}
                onClick={() => setDirection(key)}
              >
                {label}
              </button>
            ))}
            {(search || direction !== "all") && (
              <span className="muted">
                {pluralize(filtered.length, "match", "matches")} in loaded messages
              </span>
            )}
          </div>
          {filtered.length === 0 ? (
            <p className="panel-empty">
              No loaded messages match. Search covers what is loaded — load older messages to
              search further back.
            </p>
          ) : (
            <ul className="messages-list" data-testid="sms-list">
              {shown.map((m, i) => {
                const prev = shown[i - 1];
                const at = new Date(smsTimeMs(m)).toISOString();
                const prevAt = prev ? new Date(smsTimeMs(prev)).toISOString() : null;
                const showDay = !prevAt || new Date(prevAt).toDateString() !== new Date(at).toDateString();
                const dir = smsDirection(m.payload);
                return (
                  <Fragment key={m.id}>
                    {showDay && (
                      <li className="day-row" aria-hidden="true">
                        <span>{dayLabel(at)}</span>
                      </li>
                    )}
                    <li className="message-item">
                      <div className="msg-head">
                        <span className="msg-sender">{smsAddress(m.payload) || "Unknown"}</span>
                        <span className={`msg-tag sms-dir-${dir.key}`}>{dir.label}</span>
                        <span className="msg-time">{shortTime(at)}</span>
                      </div>
                      <div className="msg-text">{smsText(m.payload)}</div>
                    </li>
                  </Fragment>
                );
              })}
            </ul>
          )}
          <PagerFooter
            loaded={events.length}
            noun="messages"
            exhausted={exhausted}
            loadingMore={loadingMore}
            onLoadMore={loadMore}
            shown={shown.length}
            matching={filtered.length}
            onShowMore={() => setVisible((v) => v + RENDER_PAGE)}
          />
        </>
      )}
    </section>
  );
}

/* ----------------------------------------------------------------- contacts */

export function ContactsPanel({ deviceId }: { deviceId: string }) {
  const { events, state, loadingMore, exhausted, loadMore, reload } =
    useEventPages<ContactPayload>(deviceId, "contact", "contacts");
  const [search, setSearch] = useState("");
  const [showRemoved, setShowRemoved] = useState(false);
  const [visible, setVisible] = useState(RENDER_PAGE);
  useEffect(() => setVisible(RENDER_PAGE), [search, showRemoved]);

  const rows = useMemo(() => latestContacts(events), [events]);
  const removedCount = rows.filter((r) => r.removed).length;
  const filtered = rows.filter(
    (r) => (showRemoved || !r.removed) && contactMatches(r, search),
  );
  const shown = filtered.slice(0, visible);

  return (
    <section className="panel" data-testid="contacts">
      <div className="panel-head">
        <ContactRound size={18} />
        <h2>Contacts</h2>
        {rows.length > 0 && (
          <span className="panel-head-meta">
            {pluralize(rows.length - removedCount, "contact")}
          </span>
        )}
      </div>
      <PanelState
        state={state}
        empty={events.length === 0}
        emptyText="No contacts captured yet. They appear here once contact sync runs on the phone."
        onRetry={reload}
      />
      {state === "ready" && events.length > 0 && (
        <>
          <SearchBox
            label="Search contacts"
            placeholder="Search by name, phone or email"
            value={search}
            onChange={setSearch}
          />
          {removedCount > 0 && (
            <div className="alert-filters" data-testid="contacts-filters">
              <button
                type="button"
                className={`chip ${showRemoved ? "active" : ""}`}
                aria-pressed={showRemoved}
                onClick={() => setShowRemoved((v) => !v)}
              >
                {showRemoved ? "Removed shown" : `Show removed (${removedCount})`}
              </button>
            </div>
          )}
          {filtered.length === 0 ? (
            <p className="panel-empty">
              {search
                ? `No contacts match "${search}" in what is loaded.`
                : "No contacts to show."}
            </p>
          ) : (
            <ul className="row-list" data-testid="contacts-list">
              {shown.map((r) => (
                <li key={r.key} className={`row-item ${r.removed ? "row-removed" : ""}`}>
                  <span className="row-icon">
                    <ContactRound size={16} />
                  </span>
                  <div className="row-main">
                    <span className="row-title">
                      {r.name || r.phones[0] || r.emails[0] || "Unnamed contact"}
                      {r.removed && <span className="msg-tag row-tag">Removed</span>}
                    </span>
                    <span className="row-sub data-row-sub">
                      {[...r.phones, ...r.emails].join(" · ") || "No phone or email"}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <PagerFooter
            loaded={events.length}
            noun="contact updates"
            exhausted={exhausted}
            loadingMore={loadingMore}
            onLoadMore={loadMore}
            shown={shown.length}
            matching={filtered.length}
            onShowMore={() => setVisible((v) => v + RENDER_PAGE)}
          />
        </>
      )}
    </section>
  );
}

/* ----------------------------------------------------------------- calendar */

function calendarWhen(row: CalendarRow): string {
  const begin = new Date(row.beginMs);
  const day = dayLabel(begin);
  if (row.allDay) return `${day} · All day`;
  const start = begin.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (row.endMs && row.endMs > row.beginMs) {
    const end = new Date(row.endMs);
    const endText =
      end.toDateString() === begin.toDateString()
        ? end.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
        : `${dayLabel(end)}, ${end.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
    return `${day} · ${start} – ${endText}`;
  }
  return `${day} · ${start}`;
}

export function CalendarPanel({ deviceId }: { deviceId: string }) {
  const { events, state, loadingMore, exhausted, loadMore, reload } =
    useEventPages<CalendarPayload>(deviceId, "calendar", "calendar");
  const [search, setSearch] = useState("");
  const [showRemoved, setShowRemoved] = useState(false);
  const [visible, setVisible] = useState(RENDER_PAGE);
  useEffect(() => setVisible(RENDER_PAGE), [search, showRemoved]);

  const rows = useMemo(() => latestCalendar(events), [events]);
  const removedCount = rows.filter((r) => r.removed).length;
  const filtered = rows.filter(
    (r) => (showRemoved || !r.removed) && calendarMatches(r, search),
  );
  const { upcoming, past } = splitCalendar(filtered, Date.now());
  const ordered = [...upcoming, ...past];
  const shown = ordered.slice(0, visible);
  const shownUpcoming = shown.filter((r) => r.beginMs >= Date.now());
  const shownPast = shown.filter((r) => r.beginMs < Date.now());

  const renderRows = (list: CalendarRow[]) => (
    <ul className="row-list">
      {list.map((r) => (
        <li key={r.key} className={`row-item ${r.removed ? "row-removed" : ""}`}>
          <span className="row-icon">
            <CalendarDays size={16} />
          </span>
          <div className="row-main">
            <span className="row-title">
              {r.title || "Untitled event"}
              {r.removed && <span className="msg-tag row-tag">Removed</span>}
            </span>
            <span className="row-sub data-row-sub">
              {calendarWhen(r)}
              {r.location ? ` · ${r.location}` : ""}
              {r.calendarName ? ` · ${r.calendarName}` : ""}
            </span>
            {r.description && <span className="row-sub data-row-sub">{r.description}</span>}
          </div>
        </li>
      ))}
    </ul>
  );

  return (
    <section className="panel" data-testid="calendar">
      <div className="panel-head">
        <CalendarDays size={18} />
        <h2>Calendar</h2>
        {rows.length > 0 && (
          <span className="panel-head-meta">
            {pluralize(upcoming.length, "upcoming event")}
          </span>
        )}
      </div>
      <PanelState
        state={state}
        empty={events.length === 0}
        emptyText="No calendar events captured yet. They appear here once calendar sync runs on the phone."
        onRetry={reload}
      />
      {state === "ready" && events.length > 0 && (
        <>
          <SearchBox
            label="Search calendar"
            placeholder="Search by title, place or calendar"
            value={search}
            onChange={setSearch}
          />
          {removedCount > 0 && (
            <div className="alert-filters" data-testid="calendar-filters">
              <button
                type="button"
                className={`chip ${showRemoved ? "active" : ""}`}
                aria-pressed={showRemoved}
                onClick={() => setShowRemoved((v) => !v)}
              >
                {showRemoved ? "Removed shown" : `Show removed (${removedCount})`}
              </button>
            </div>
          )}
          {filtered.length === 0 ? (
            <p className="panel-empty">
              {search ? `No events match "${search}" in what is loaded.` : "No events to show."}
            </p>
          ) : (
            <div data-testid="calendar-list">
              {shownUpcoming.length > 0 && (
                <>
                  <h3 className="data-section-title">Upcoming</h3>
                  {renderRows(shownUpcoming)}
                </>
              )}
              {shownPast.length > 0 && (
                <>
                  <h3 className="data-section-title">Past</h3>
                  {renderRows(shownPast)}
                </>
              )}
            </div>
          )}
          <PagerFooter
            loaded={events.length}
            noun="calendar updates"
            exhausted={exhausted}
            loadingMore={loadingMore}
            onLoadMore={loadMore}
            shown={shown.length}
            matching={filtered.length}
            onShowMore={() => setVisible((v) => v + RENDER_PAGE)}
          />
        </>
      )}
    </section>
  );
}

/* ------------------------------------------------------------ installed apps */

export function InstalledAppsPanel({ deviceId }: { deviceId: string }) {
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [snapshot, setSnapshot] = useState<ReturnType<typeof latestInstalledApps>>(null);
  const [search, setSearch] = useState("");
  const [showSystem, setShowSystem] = useState(false);
  const [visible, setVisible] = useState(RENDER_PAGE);
  useEffect(() => setVisible(RENDER_PAGE), [search, showSystem]);
  const generationRef = useRef(0);

  const load = useCallback(() => {
    const generation = ++generationRef.current;
    setState("loading");
    void (async () => {
      try {
        // Only the newest snapshot is current; a few rows cover a newest
        // event that turns out not to carry an apps list.
        const r = await retryPage(() =>
          api.getEvents(deviceId, "apps", 5, { source: "installed" }),
        );
        if (generationRef.current !== generation) return;
        setSnapshot(
          latestInstalledApps(r.events as EventEnvelope<InstalledAppsPayload>[]),
        );
        setState("ready");
      } catch {
        if (generationRef.current === generation) setState("error");
      }
    })();
  }, [deviceId]);

  useEffect(() => {
    load();
  }, [load]);

  const apps = snapshot?.apps ?? [];
  const systemCount = apps.filter((a) => a.system).length;
  const filtered = filterInstalledApps(apps, search, showSystem);
  const shown = filtered.slice(0, visible);

  return (
    <section className="panel" data-testid="installed-apps">
      <div className="panel-head">
        <AppWindow size={18} />
        <h2>Installed apps</h2>
        {snapshot && (
          <span className="panel-head-meta">
            {pluralize(apps.length, "app")} · {new Date(snapshot.capturedAt).toLocaleString()}
          </span>
        )}
        <button
          type="button"
          className="icon-btn"
          onClick={load}
          disabled={state === "loading"}
          aria-label="Reload installed apps"
          title="Reload installed apps"
        >
          <RefreshCw size={16} />
        </button>
      </div>
      <PanelState
        state={state}
        empty={!snapshot}
        emptyText="No installed-app list captured yet. It appears here once the phone first reports it."
        onRetry={load}
      />
      {state === "ready" && snapshot && (
        <>
          <SearchBox
            label="Search installed apps"
            placeholder="Search by app name or package"
            value={search}
            onChange={setSearch}
          />
          <div className="alert-filters" data-testid="installed-apps-filters">
            <button
              type="button"
              className={`chip ${showSystem ? "active" : ""}`}
              aria-pressed={showSystem}
              onClick={() => setShowSystem((v) => !v)}
            >
              {showSystem ? "System apps shown" : `Show system apps (${systemCount})`}
            </button>
            <span className="muted">
              Showing {filtered.length.toLocaleString()} of {apps.length.toLocaleString()}
            </span>
          </div>
          {filtered.length === 0 ? (
            <p className="panel-empty">
              {search
                ? `No apps match "${search}"${showSystem ? "" : " — try showing system apps"}.`
                : "No apps to show — try showing system apps."}
            </p>
          ) : (
            <ul className="row-list" data-testid="installed-apps-list">
              {shown.map((a) => (
                <li key={a.packageName || a.name} className="row-item">
                  <span className="row-icon">
                    <AppWindow size={16} />
                  </span>
                  <div className="row-main">
                    <span className="row-title">
                      {a.name || a.packageName || "Unknown app"}
                      {a.system && <span className="msg-tag row-tag">System</span>}
                    </span>
                    <span className="row-sub data-row-sub">
                      {a.packageName}
                      {a.versionName ? ` · v${a.versionName}` : ""}
                      {a.lastUpdateMs
                        ? ` · updated ${new Date(a.lastUpdateMs).toLocaleDateString()}`
                        : a.firstInstallMs
                          ? ` · installed ${new Date(a.firstInstallMs).toLocaleDateString()}`
                          : ""}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {shown.length < filtered.length && (
            <div className="data-pager">
              <button className="load-older" onClick={() => setVisible((v) => v + RENDER_PAGE)}>
                Show more ({shown.length.toLocaleString()} of {filtered.length.toLocaleString()}{" "}
                shown)
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
