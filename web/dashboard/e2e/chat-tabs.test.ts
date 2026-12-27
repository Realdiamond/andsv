// Chats app tabs: mapping, WhatsApp/Business exclusion, More apps.
// Run: node --experimental-strip-types web/dashboard/e2e/chat-tabs.test.ts
import {
  MAIN_CHAT_TABS, resolveTabValue, moreChatApps, isMainChatLabel, tabAppValues,
} from "../src/lib/chatTabs.ts";

let failed = 0;
const check = (cond: boolean, msg: string) => {
  console.log((cond ? "PASS  " : "FAIL  ") + msg);
  if (!cond) failed++;
};

check(
  MAIN_CHAT_TABS.map((t) => t.label).join(",") ===
    "WhatsApp,WhatsApp Business,TikTok,Snapchat,Messenger,Telegram,Instagram",
  "main tabs in order",
);
const wa = tabAppValues("WhatsApp");
check(wa.includes("com.whatsapp") && wa.includes("whatsapp"), "WhatsApp values include package + short name");
check(!wa.includes("com.whatsapp.w4b"), "WhatsApp excludes Business");
const w4b = tabAppValues("WhatsApp Business");
check(w4b.includes("com.whatsapp.w4b") && !w4b.includes("com.whatsapp") && !w4b.includes("whatsapp"),
  "Business excludes WhatsApp");
const tt = tabAppValues("TikTok");
check(tt.includes("com.zhiliaoapp.musically") && tt.includes("com.ss.android.ugc.trill"),
  "TikTok includes both packages");
check(resolveTabValue("TikTok", ["com.ss.android.ugc.trill"]) === "com.ss.android.ugc.trill",
  "resolve prefers present stored value");
check(resolveTabValue("Snapchat", []) === "com.snapchat.android", "resolve falls back to canonical");
const more = moreChatApps([
  "com.whatsapp", "com.zhiliaoapp.musically", "org.thoughtcrime.securesms",
  "com.example.chat", "whatsapp",
]);
check(more.join(",") === "org.thoughtcrime.securesms,com.example.chat",
  "More apps keeps only non-main apps");
check(isMainChatLabel("Messenger") && !isMainChatLabel("Signal"), "main label check");

console.log("\n" + (failed ? `=== CHAT TABS FAILED (${failed}) ===` : "=== CHAT TABS PASSED ==="));
if (failed) process.exit(1);
