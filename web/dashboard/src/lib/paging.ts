// Shared paging rules for history loading, matching the parent app: one batch
// is 3,000 real items of the tab/filter being loaded (the server filters by
// kind/source/app, so nothing in the batch is thrown away). Measured on AWS
// with real data: a 3,000 batch answers in ~61ms / ~1MB, far under timeouts.
export const HISTORY_PAGE_SIZE = 3000;
// Opening the device page pulls one batch per message source (3,000 chats +
// 3,000 alerts) — more than the old 4 x 500, in two requests instead of eight,
// so the page stays fast. "Load older messages" pulls one more batch per tap.
export const INITIAL_HISTORY_PAGES = 1;
export const OLDER_HISTORY_PAGES = 1;
// "Load everything" caps bound one tap so it cannot pull unbounded history
// into the browser: ~100,000 messages per source (34 x 3,000) and ~21,000
// rows per other kind (7 x 3,000). Tapping again / Load older carries on.
export const LOAD_ALL_MSG_PAGES = 34;
export const LOAD_ALL_PAGES = 7;
export const LOAD_ALL_MSG_CAP = LOAD_ALL_MSG_PAGES * HISTORY_PAGE_SIZE;
export const LOAD_ALL_KIND_CAP = LOAD_ALL_PAGES * HISTORY_PAGE_SIZE;

/** Cursor state key: app-filtered loads keep their own cursor per app, so
 *  they can never advance (and skip past) the all-apps cursor. */
export function histKey(source: string, app: string | null): string {
  return `${source}|${app ?? "all"}`;
}

/** Old snapshots stored cursors as {chat, notification}; map them to the
 *  all-apps keys. New snapshots already use histKey() keys and pass through. */
export function migrateHistKeys<T>(stored: Record<string, T> | null | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  if (!stored) return out;
  for (const [k, v] of Object.entries(stored)) {
    out[k === "chat" || k === "notification" ? histKey(k, null) : k] = v;
  }
  return out;
}

/** A failure worth retrying: network drop (fetch TypeError), timeout, rate
 *  limit, or a server 5xx. Auth/validation errors are not retried. */
export function isTransientError(e: unknown): boolean {
  if (e instanceof TypeError) return true;
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status === "number" && (status === 408 || status === 429 || status >= 500);
}

export interface RetryOptions {
  attempts?: number;
  delaysMs?: number[];
  shouldStop?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
}

/** Fetch one page, retrying transient failures with backoff instead of
 *  aborting the whole load. Stop is honoured between attempts (and the
 *  backoff wait is cut short), so cancelling stays instant. */
export async function retryPage<T>(fetchPage: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 4;
  const delays = opts.delaysMs ?? [1000, 2000, 4000];
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      if (opts.shouldStop?.()) throw lastError;
      const wait = delays[Math.min(attempt - 1, delays.length - 1)] ?? 1000;
      // Sleep in slices so Stop lands promptly during backoff.
      let waited = 0;
      while (waited < wait && !opts.shouldStop?.()) {
        const slice = Math.min(100, wait - waited);
        await sleep(slice);
        waited += slice;
      }
      if (opts.shouldStop?.()) throw lastError;
    }
    try {
      return await fetchPage();
    } catch (e) {
      lastError = e;
      if (!isTransientError(e)) throw e;
    }
  }
  throw lastError;
}

// "Load all calls" (Calls tab header icon): one tap pages through every call
// in the current day filter, batch after batch. Cap matches the messages
// load-everything cap (34 x 3,000); the cursor is kept, so tapping again
// after the cap carries on older instead of restarting.
export const LOAD_ALL_CALLS_PAGES = LOAD_ALL_MSG_PAGES;
export const LOAD_ALL_CALLS_CAP = LOAD_ALL_CALLS_PAGES * HISTORY_PAGE_SIZE;
// "Load all media" (Media tab): same 34 x 3,000 cap per tap as calls. Only
// event metadata pages in; media files themselves stay lazy (photo tiles
// fetch when scrolled near, video/voice/docs on tap).
export const LOAD_ALL_MEDIA_PAGES = LOAD_ALL_MSG_PAGES;
export const LOAD_ALL_MEDIA_CAP = LOAD_ALL_MEDIA_PAGES * HISTORY_PAGE_SIZE;

export interface PageResult<E> {
  events: E[];
  nextBefore: string | null;
  nextBeforeId: string | null;
}

export interface LoadAllResult {
  pages: number;
  total: number;
  exhausted: boolean;
  stopped: boolean;
  hitCap: boolean;
  cursor: { before: string | null; beforeId: string | null };
}

/** Page newest-first until the server runs out, a short/empty page ends the
 *  list, the oldest item predates `sinceMs` (day filter), Stop is tapped, or
 *  the page cap hits. Each page retries transient failures like the other
 *  loaders. `onBatch` receives each page's in-range items as they land, so
 *  progress shows and Stop keeps what already loaded. */
export async function loadAllPages<E extends { capturedAt: string }>(
  fetchPage: (cursor: { before: string | null; beforeId: string | null }) => Promise<PageResult<E>>,
  opts: {
    startCursor?: { before: string | null; beforeId: string | null };
    sinceMs?: number | null;
    maxPages?: number;
    pageSize?: number;
    shouldStop?: () => boolean;
    sleep?: (ms: number) => Promise<void>;
    onBatch?: (kept: E[], progress: { pages: number; total: number }) => void;
  } = {},
): Promise<LoadAllResult> {
  const maxPages = opts.maxPages ?? LOAD_ALL_CALLS_PAGES;
  const pageSize = opts.pageSize ?? HISTORY_PAGE_SIZE;
  const sinceMs = opts.sinceMs ?? null;
  let cursor = opts.startCursor ?? { before: null, beforeId: null };
  let pages = 0;
  let total = 0;
  let exhausted = false;
  while (pages < maxPages) {
    if (opts.shouldStop?.()) break;
    const r = await retryPage(() => fetchPage(cursor), {
      shouldStop: opts.shouldStop,
      sleep: opts.sleep,
    });
    pages += 1;
    const kept =
      sinceMs === null ? r.events : r.events.filter((e) => new Date(e.capturedAt).getTime() >= sinceMs);
    total += kept.length;
    opts.onBatch?.(kept, { pages, total });
    const oldest = r.events[r.events.length - 1];
    if (!r.nextBefore || r.events.length < pageSize) {
      exhausted = true;
      cursor = { before: null, beforeId: null };
      break;
    }
    cursor = { before: r.nextBefore, beforeId: r.nextBeforeId };
    if (sinceMs !== null && oldest && new Date(oldest.capturedAt).getTime() < sinceMs) {
      exhausted = true;
      break;
    }
  }
  return {
    pages,
    total,
    exhausted,
    stopped: !!opts.shouldStop?.() && !exhausted,
    hitCap: !exhausted && pages >= maxPages,
    cursor,
  };
}
