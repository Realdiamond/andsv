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

console.log(failed ? `\n${failed} FAILED` : "\nAll paging tests passed");
process.exit(failed ? 1 : 0);
