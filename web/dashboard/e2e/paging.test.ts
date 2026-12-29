// Unit tests for web history paging: 3,000/batch, caps, per-app cursors,
// retry. Run with:
//   node --experimental-strip-types web/dashboard/e2e/paging.test.ts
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
  isTransientError,
  retryPage,
  loadAllPages,
  LOAD_ALL_CALLS_PAGES,
  LOAD_ALL_CALLS_CAP,
  LOAD_ALL_MEDIA_PAGES,
  LOAD_ALL_MEDIA_CAP,
} from "../src/lib/paging.ts";
import { appValuesForLabel } from "../src/lib/format.ts";

let failed = 0;
const check = (cond: boolean, msg: string) => {
  console.log((cond ? "PASS  " : "FAIL  ") + msg);
  if (!cond) failed++;
};

check(HISTORY_PAGE_SIZE === 3000, "batch is 3,000");
check(INITIAL_HISTORY_PAGES === 1 && OLDER_HISTORY_PAGES === 1, "one batch on open, one per Load older tap");
check(LOAD_ALL_MSG_PAGES === 34 && LOAD_ALL_MSG_CAP === 102000, "load-everything messages cap ~100,000/source");
check(LOAD_ALL_PAGES === 7 && LOAD_ALL_KIND_CAP === 21000, "load-everything other-kind cap ~21,000");

check(histKey("chat", null) === "chat|all", "all-apps cursor key");
check(histKey("chat", "com.whatsapp") !== histKey("chat", null), "app cursor separate from all-apps");
check(histKey("notification", "com.whatsapp") !== histKey("chat", "com.whatsapp"), "alerts cursor separate from chats");
const migrated = migrateHistKeys({ chat: { before: "x", beforeId: "1" }, "chat|com.whatsapp": null });
check(!!migrated["chat|all"] && "chat|com.whatsapp" in migrated && !("chat" in migrated), "old snapshot keys migrate to all-apps");

const wa = appValuesForLabel("com.whatsapp");
check(wa.includes("com.whatsapp") && wa.includes("whatsapp") && !wa.includes("com.whatsapp.w4b"), "WhatsApp values exclude Business");
const w4b = appValuesForLabel("com.whatsapp.w4b");
check(w4b.includes("com.whatsapp.w4b") && !w4b.includes("com.whatsapp"), "Business values exclude WhatsApp");
const tt = appValuesForLabel("com.zhiliaoapp.musically");
check(tt.includes("com.ss.android.ugc.trill") && tt.includes("tiktok"), "TikTok covers both packages + short names");

check(isTransientError(new TypeError("fetch failed")), "network drop is transient");
check(isTransientError({ status: 503 }) && isTransientError({ status: 429 }), "5xx/429 transient");
check(!isTransientError({ status: 401 }) && !isTransientError({ status: 400 }), "401/400 not retried");

const noSleep = async () => {};
let calls = 0;
const flaky = async () => {
  calls++;
  if (calls < 3) throw { status: 503 };
  return "page";
};
check((await retryPage(flaky, { sleep: noSleep })) === "page" && calls === 3, "retry then succeed");

calls = 0;
const alwaysDown = async () => {
  calls++;
  throw { status: 500 };
};
let threw = false;
try {
  await retryPage(alwaysDown, { sleep: noSleep });
} catch {
  threw = true;
}
check(threw && calls === 4, "retries exhausted after 4 attempts");

calls = 0;
const authFail = async () => {
  calls++;
  throw { status: 401 };
};
threw = false;
try {
  await retryPage(authFail, { sleep: noSleep });
} catch {
  threw = true;
}
check(threw && calls === 1, "non-transient fails immediately");

calls = 0;
let stopped = false;
const stopDuringBackoff = async () => {
  calls++;
  stopped = true; // user taps Stop while first attempt fails
  throw { status: 503 };
};
threw = false;
try {
  await retryPage(stopDuringBackoff, { sleep: noSleep, shouldStop: () => stopped });
} catch {
  threw = true;
}
check(threw && calls === 1, "Stop during backoff cancels retry");


// ---- Load all calls: multi-batch, filter bound, stop, short page ----
check(LOAD_ALL_CALLS_PAGES === 34 && LOAD_ALL_CALLS_CAP === 102000, "load-all-calls cap ~102,000 per tap");
check(LOAD_ALL_MEDIA_PAGES === 34 && LOAD_ALL_MEDIA_CAP === 102000, "load-all-media cap ~102,000 per tap (was stuck at 100)");
const mkPage = (n: number, startDay: number, next: string | null) => ({
  events: Array.from({ length: n }, (_, i) => ({
    capturedAt: new Date(Date.UTC(2026, 11, startDay) - i * 60000).toISOString(),
  })),
  nextBefore: next,
  nextBeforeId: next ? "id-" + next : null,
});
{
  // 3,000 + 3,000 + short page = exhausted, batches reported in order.
  const pages = [mkPage(3000, 27, "a"), mkPage(3000, 25, "b"), mkPage(17, 23, null)];
  let i = 0; const seen: number[] = [];
  const r = await loadAllPages(async () => pages[i++], { sleep: noSleep, onBatch: (_k, p) => seen.push(p.total) });
  check(r.exhausted && r.pages === 3 && r.total === 6017 && !r.hitCap, "load-all terminates on short page");
  check(seen.join(",") === "3000,6000,6017", "progress totals per batch");
}
{
  // Empty first page: one batch, exhausted, no zero-batch loop.
  const r = await loadAllPages(async () => mkPage(0, 27, null), { sleep: noSleep });
  check(r.exhausted && r.pages === 1 && r.total === 0, "empty page ends load");
}
{
  // Day filter: stop once a page reaches before the filter day; older kept out.
  const sinceMs = Date.UTC(2026, 11, 26);
  const at = (d: number, h: number) => ({ capturedAt: new Date(Date.UTC(2026, 11, d, h)).toISOString() });
  const pages = [
    { events: [at(27, 10), at(27, 9)], nextBefore: "a", nextBeforeId: "1" },
    { events: [at(26, 10), at(25, 10)], nextBefore: "b", nextBeforeId: "2" },
    { events: [at(24, 10), at(24, 9)], nextBefore: "c", nextBeforeId: "3" },
  ];
  let i = 0;
  const r = await loadAllPages(async () => pages[i++], { sleep: noSleep, sinceMs, pageSize: 2 });
  check(r.exhausted && r.pages === 2, "day filter stops paging at filter day");
  check(r.total === 3, "items before filter day are not kept");
}
{
  // Stop between batches keeps loaded batches and reports stopped.
  let stop = false; let i = 0;
  const pages = [mkPage(3000, 27, "a"), mkPage(3000, 25, "b"), mkPage(3000, 23, "c")];
  const r = await loadAllPages(async () => pages[i++], {
    sleep: noSleep, shouldStop: () => stop,
    onBatch: () => { stop = true; },
  });
  check(r.stopped && r.pages === 1 && r.total === 3000, "stop halts after current batch, keeps it");
  check(r.cursor.before === "a", "cursor kept so next tap carries on");
}
{
  // Cap: full pages forever -> hitCap at maxPages, cursor preserved.
  const r = await loadAllPages(async () => mkPage(3000, 27, "x"), { sleep: noSleep, maxPages: 3 });
  check(r.hitCap && r.pages === 3 && r.total === 9000 && r.cursor.before === "x", "safety cap stops with cursor kept");
}
{
  // Transient failure mid-load retries the same page, then completes.
  let i = 0;
  const r = await loadAllPages(async () => {
    i++;
    if (i === 2) throw { status: 503 };
    return i === 1 ? mkPage(3000, 27, "a") : mkPage(5, 25, null);
  }, { sleep: noSleep });
  check(r.exhausted && r.total === 3005, "transient page failure retried inside load-all");
}

console.log(failed ? `\n${failed} FAILED` : "\nAll paging tests passed");
process.exit(failed ? 1 : 0);
