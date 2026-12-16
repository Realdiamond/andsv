// Unit tests for the location map day filter. Run with:
//   node --experimental-strip-types web/dashboard/e2e/location-day.test.ts
import {
  filterPointsByDay,
  locationDayOptions,
  nearestPoint,
} from "../src/lib/locationDay.ts";

let failed = 0;
const check = (cond: boolean, msg: string) => {
  console.log((cond ? "PASS  " : "FAIL  ") + msg);
  if (!cond) failed++;
};

const now = new Date("2026-12-16T10:00:00");
const at = (iso: string, lat = 6.5, lon = 3.3) => ({
  lat,
  lon,
  capturedAt: new Date(iso).toISOString(),
});

const points = [
  at("2026-12-16T09:00:00", 6.51, 3.31), // today
  at("2026-12-16T08:00:00", 6.5, 3.3), // today
  at("2026-12-15T20:00:00", 6.6, 3.4), // yesterday
  at("2026-12-13T12:00:00", 6.7, 3.5), // older day
];

const options = locationDayOptions(points, now);
check(options[0].value === "all" && options[0].label === "All days", "All days first");
check(options[1].label === "Today", "Today offered");
check(options[2].label === "Yesterday", "Yesterday offered");
check(options.length === 4, "older day with points offered too");

const today = filterPointsByDay(points, now.toDateString());
check(today.length === 2, "Today shows only today's points");
check(
  today.every((p) => new Date(p.capturedAt).getDate() === 16),
  "no other day leaks into Today",
);
check(filterPointsByDay(points, "all").length === 4, "All days shows everything");
check(
  filterPointsByDay(points, new Date("2026-12-14").toDateString()).length === 0,
  "a day with no points is empty, not everything",
);

// Today/Yesterday stay offered even when nothing was recorded then.
const emptyOptions = locationDayOptions([], now);
check(
  emptyOptions.map((o) => o.label).join(",") === "All days,Today,Yesterday",
  "Today and Yesterday offered with no points at all",
);

const near = nearestPoint(points, 6.502, 3.302);
check(near?.lat === 6.5, "nearest recorded point to a tap on the line");
check(nearestPoint([], 6.5, 3.3) === null, "no points, no nearest");

console.log(
  "\n" + (failed ? `=== LOCATION DAY UNIT FAILED (${failed}) ===` : "=== LOCATION DAY UNIT PASSED ==="),
);
process.exit(failed ? 1 : 0);
