import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { Image as ImageIcon, Mic, Phone, Play, Download, FileText, Video as VideoIcon } from "lucide-react";
import { apiBase, getToken, type EventEnvelope, type MediaPayload } from "../api";
import { appName, dayLabel, shortTime, pluralize } from "../lib/format";
import { mediaKindOf, type MediaKind } from "../lib/deviceFilters";

/** Fetch a media file (with auth) and hand back a blob URL, revoking it on cleanup. */
function useMediaBlob(deviceId: string, id: string, enabled: boolean): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let made: string | null = null;
    (async () => {
      try {
        const r = await fetch(`${apiBase()}/v1/devices/${deviceId}/media/${id}`, {
          headers: { authorization: `Bearer ${getToken() ?? ""}` },
        });
        if (!r.ok) return;
        const blob = await r.blob();
        if (!live) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      } catch {
        /* leave null */
      }
    })();
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [deviceId, id, enabled]);
  return url;
}


function PhotoTile({ deviceId, id, payload }: { deviceId: string; id: string; payload: MediaPayload }) {
  // Lazy: with thousands of media items loaded, only fetch the file when the
  // tile is near the viewport — never download every photo up front.
  const ref = useRef<HTMLAnchorElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || near) return;
    if (typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const io = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) setNear(true); },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  const url = useMediaBlob(deviceId, id, near);
  return (
    <a ref={ref} className="media-tile" href={url ?? undefined} target="_blank" rel="noreferrer" title={payload.app ? appName(payload.app) : "Photo"}>
      {url ? <img src={url} alt="Captured media" loading="lazy" /> : <div className="media-skel" />}
    </a>
  );
}

/**
 * A captured video. Nothing is downloaded until Play is tapped (videos are
 * big), then the file is fetched with auth like every other media item and
 * played in an HTML5 video element from the blob URL.
 */
function VideoTile({
  deviceId,
  id,
  payload,
  capturedAt,
}: {
  deviceId: string;
  id: string;
  payload: MediaPayload;
  capturedAt: string;
}) {
  const [load, setLoad] = useState(false);
  const url = useMediaBlob(deviceId, id, load);
  const name = payload.name ?? "Video";
  return (
    <div className="media-video" data-testid="media-video">
      {url ? (
        <video className="media-video-player" controls autoPlay playsInline preload="metadata" src={url} />
      ) : (
        <button
          className="media-video-placeholder"
          onClick={() => setLoad(true)}
          disabled={load}
          aria-label={`Play ${name}`}
        >
          <Play size={26} />
          <span>{load ? "Loading…" : "Play video"}</span>
        </button>
      )}
      <div className="media-video-meta">
        <span className="media-video-name" title={name}>{name}</span>
        <span className="row-sub">
          {payload.app ? `${appName(payload.app)} · ` : ""}
          {payload.durationSec ? `${payload.durationSec}s · ` : ""}
          {payload.size ? `${(payload.size / 1024 / 1024).toFixed(1)} MB · ` : ""}
          {shortTime(capturedAt)}
        </span>
        <a
          className="media-dl"
          href={url ?? undefined}
          download={name}
          aria-label="Download video"
          onClick={(e) => {
            if (!url) {
              e.preventDefault();
              setLoad(true);
            }
          }}
        >
          <Download size={15} />
        </a>
      </div>
    </div>
  );
}

function AudioRow({
  deviceId,
  id,
  payload,
  capturedAt,
}: {
  deviceId: string;
  id: string;
  payload: MediaPayload;
  capturedAt: string;
}) {
  const [load, setLoad] = useState(false);
  const url = useMediaBlob(deviceId, id, load);
  const audioRef = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    if (url && audioRef.current) audioRef.current.play().catch(() => {});
  }, [url]);
  const isCall = payload.mediaType === "call";
  const title =
    payload.name ?? (isCall ? "Call recording" : payload.mediaType === "voice" ? "Voice note" : "Audio");
  return (
    <li className="row-item media-audio">
      <span className="row-icon">{isCall ? <Phone size={16} /> : <Mic size={16} />}</span>
      <div className="row-main">
        <span className="row-title">{title}</span>
        <span className="row-sub">
          {isCall ? "Call recording" : payload.mediaType === "voice" ? "Voice note" : "Audio"}
          {payload.app ? ` · ${appName(payload.app)}` : ""}
          {payload.durationSec ? ` · ${payload.durationSec}s` : ""}
        </span>
      </div>
      {url ? (
        <audio ref={audioRef} className="media-player" controls src={url} preload="none" />
      ) : (
        <button className="secondary media-play" onClick={() => setLoad(true)} disabled={load}>
          <Play size={14} /> {load ? "Loading…" : "Play"}
        </button>
      )}
      <a
        className="media-dl"
        href={url ?? undefined}
        download
        aria-label="Download"
        onClick={(e) => {
          if (!url) {
            e.preventDefault();
            setLoad(true);
          }
        }}
      >
        <Download size={15} />
      </a>
      <span className="row-time">{shortTime(capturedAt)}</span>
    </li>
  );
}

function DocumentRow({
  deviceId,
  id,
  payload,
  capturedAt,
}: {
  deviceId: string;
  id: string;
  payload: MediaPayload;
  capturedAt: string;
}) {
  const [load, setLoad] = useState(false);
  const url = useMediaBlob(deviceId, id, load);
  const name = payload.name ?? "Document";
  return (
    <li className="row-item media-audio">
      <span className="row-icon"><FileText size={16} /></span>
      <div className="row-main">
        <span className="row-title">{name}</span>
        <span className="row-sub">
          {payload.contentType.split("/").pop()?.toUpperCase() ?? "File"}
          {payload.app ? ` · ${appName(payload.app)}` : ""}
          {payload.size ? ` · ${(payload.size / 1024).toFixed(0)} KB` : ""}
        </span>
      </div>
      <a
        className="media-dl"
        href={url ?? undefined}
        download={name}
        aria-label="Download"
        onClick={(e) => {
          if (!url) {
            e.preventDefault();
            setLoad(true);
          }
        }}
      >
        <Download size={15} /> {load && !url ? "Loading…" : "Download"}
      </a>
      <span className="row-time">{shortTime(capturedAt)}</span>
    </li>
  );
}

export function Media({
  deviceId,
  items,
  callCount = 0,
  hasMore = false,
  loading = false,
  progress = null,
  note = null,
  onLoadMore,
  onLoadAll,
  onStop,
}: {
  deviceId: string;
  items: EventEnvelope<MediaPayload>[];
  // How many calls have been logged — used to warn when recordings aren't coming through.
  callCount?: number;
  // Paging (3,000 metadata items per batch; files stay lazy): hasMore means
  // older media may exist on the server beyond what is loaded here.
  hasMore?: boolean;
  loading?: boolean;
  progress?: string | null;
  note?: string | null;
  onLoadMore?: () => void;
  onLoadAll?: () => void;
  onStop?: () => void;
}) {
  // Self-contained day filter, defaulting to today (consistent with Chats / Watchlist).
  // Sub-tab: photos / videos / voice notes / call recordings / documents,
  // so one page isn't crowded.
  const [sub, setSub] = useState<MediaKind>("photos");
  const [day, setDay] = useState<string>(() => new Date().toDateString());

  // Split everything up front, so each sub-tab shows a count.
  const byKind = useMemo(() => {
    const grouped: Record<MediaKind, EventEnvelope<MediaPayload>[]> = {
      photos: [],
      videos: [],
      voice: [],
      call: [],
      docs: [],
    };
    for (const m of items) grouped[mediaKindOf(m.payload)].push(m);
    return grouped;
  }, [items]);

  const current = byKind[sub];

  const dayOptions = useMemo(() => {
    const set = new Set<string>();
    set.add(new Date().toDateString());
    for (const m of current) set.add(new Date(m.capturedAt).toDateString());
    return Array.from(set).sort((a, b) => new Date(b).getTime() - new Date(a).getTime());
  }, [current]);

  const shown = useMemo(
    () => (day === "all" ? current : current.filter((m) => new Date(m.capturedAt).toDateString() === day)),
    [current, day],
  );

  // Calls are happening but no recording has ever arrived — the phone's recorder is probably off.
  const recordingsMissing = callCount > 0 && byKind.call.length === 0;

  const SUBS = [
    { id: "photos" as const, label: "Photos", icon: <ImageIcon size={15} />, n: byKind.photos.length },
    { id: "videos" as const, label: "Videos", icon: <VideoIcon size={15} />, n: byKind.videos.length },
    { id: "voice" as const, label: "Voice notes", icon: <Mic size={15} />, n: byKind.voice.length },
    { id: "call" as const, label: "Call recordings", icon: <Phone size={15} />, n: byKind.call.length },
    { id: "docs" as const, label: "Documents", icon: <FileText size={15} />, n: byKind.docs.length },
  ];

  return (
    <section className="panel" data-testid="media">
      <div className="panel-head">
        <ImageIcon size={18} />
        <h2>Media</h2>
        {items.length > 0 && <span className="panel-head-meta">{pluralize(items.length, "item")} loaded{hasMore ? " — older media may exist" : ""}</span>}
        <label className="day-select">
          <span className="day-select-label">Day</span>
          <select value={day} onChange={(e) => setDay(e.target.value)} aria-label="Filter by day">
            <option value="all">All days</option>
            {dayOptions.map((d) => (
              <option key={d} value={d}>
                {dayLabel(d)}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="media-subtabs" data-testid="media-subtabs" role="tablist">
        {SUBS.map((s) => (
          <button
            key={s.id}
            role="tab"
            aria-selected={sub === s.id}
            className={`media-subtab ${sub === s.id ? "active" : ""}`}
            onClick={() => {
              setSub(s.id);
              setDay((d) => d); // keep day
            }}
          >
            {s.icon}
            <span>{s.label}</span>
            {s.n > 0 && <span className="media-subcount">{s.n}</span>}
          </button>
        ))}
      </div>

      {(hasMore || loading || note) && (
        <div className="media-paging" data-testid="media-paging">
          {progress && <p className="row-sub">{progress}</p>}
          {note && <p className="row-sub">{note}</p>}
          {!note && hasMore && !loading && (
            <p className="row-sub">
              Showing {items.length.toLocaleString()} loaded media items. Older media may still
              exist on the server.
            </p>
          )}
          <div className="media-paging-actions">
            {loading ? (
              <button className="secondary" onClick={onStop}>Stop loading</button>
            ) : (
              <>
                {hasMore && <button className="secondary" onClick={onLoadMore}>Load more media</button>}
                {hasMore && <button onClick={onLoadAll}>Load all media</button>}
              </>
            )}
          </div>
        </div>
      )}

      {sub === "call" && recordingsMissing && (
        <div className="media-warn" data-testid="recordings-warn">
          <strong>No call recordings yet</strong> — {callCount} call{callCount === 1 ? "" : "s"} logged but
          nothing recorded. Turn on call recording in the phone's own dialer settings (Phone app →
          Settings → Record calls). Some phones (e.g. Pixel) and regions don't support it.
        </div>
      )}

      {shown.length === 0 ? (
        <p className="panel-empty">
          {sub === "photos"
            ? "No photos captured yet."
            : sub === "videos"
              ? "No videos captured yet."
              : sub === "voice"
              ? "No voice notes captured yet."
              : sub === "docs"
                ? "No documents captured yet."
                : "No call recordings yet."}
        </p>
      ) : sub === "photos" ? (
        <div className="media-grid" data-testid="media-photos">
          {shown.map((m) => (
            <PhotoTile key={m.id} deviceId={deviceId} id={m.id} payload={m.payload} />
          ))}
        </div>
      ) : sub === "videos" ? (
        <div className="media-video-grid" data-testid="media-videos">
          {shown.map((m) => (
            <VideoTile key={m.id} deviceId={deviceId} id={m.id} payload={m.payload} capturedAt={m.capturedAt} />
          ))}
        </div>
      ) : sub === "docs" ? (
        <ul className="row-list" data-testid="media-docs">
          {shown.map((m) => (
            <Fragment key={m.id}>
              <DocumentRow deviceId={deviceId} id={m.id} payload={m.payload} capturedAt={m.capturedAt} />
            </Fragment>
          ))}
        </ul>
      ) : (
        <ul className="row-list" data-testid="media-audio">
          {shown.map((m) => (
            <Fragment key={m.id}>
              <AudioRow deviceId={deviceId} id={m.id} payload={m.payload} capturedAt={m.capturedAt} />
            </Fragment>
          ))}
        </ul>
      )}
    </section>
  );
}
