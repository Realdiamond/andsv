// Dashboard-only hide rules: pattern matching with number wildcards.
// Run: node --experimental-strip-types web/dashboard/e2e/hidden-notifications.test.ts
import {
  patternForAlert, alertHiddenByRule, alertIsHidden, newHiddenRule,
} from "../src/lib/hiddenNotifications.ts";

let failed = 0;
const check = (cond: boolean, msg: string) => {
  console.log((cond ? "PASS  " : "FAIL  ") + msg);
  if (!cond) failed++;
};

const speed = { app: "com.android.systemui", sender: "Network speed", text: "12.4 KB/s down, 980 B/s up" };
const rule = newHiddenRule(speed);
check(rule.pattern === "Network speed * down, * up", "numbers wildcarded in pattern");
check(alertHiddenByRule(speed, rule), "original alert hidden");
check(alertHiddenByRule({ ...speed, text: "3.1 MB/s down, 44 KB/s up" }, rule),
  "changing numbers still match (units differ in text? no: KB/s vs MB/s)");
check(alertHiddenByRule({ ...speed, text: "100 KB/s down, 5 B/s up" }, rule), "new values match");
check(!alertHiddenByRule({ ...speed, app: "com.whatsapp" }, rule), "different app not hidden");
check(!alertHiddenByRule({ ...speed, text: "12.4 KB/s down" }, rule), "different text not hidden");
check(alertIsHidden(speed, [rule]) && !alertIsHidden(speed, []), "rule list filtering");
check(patternForAlert("Bank", "You received 5000 NGN") === "Bank You received * NGN", "patternForAlert");
const edited = { ...rule, pattern: "Network speed * down, * up" };
check(alertHiddenByRule({ ...speed, text: "7 KB/s down, 1 B/s up" }, edited), "edited pattern matches");

console.log("\n" + (failed ? `=== HIDDEN NOTIFICATIONS FAILED (${failed}) ===` : "=== HIDDEN NOTIFICATIONS PASSED ==="));
if (failed) process.exit(1);
