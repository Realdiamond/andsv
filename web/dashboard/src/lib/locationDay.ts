// Day filtering for the location trail. Unlike the Chats/Alerts day filter
// (which means "from this day onwards"), the map filter is one single day:
// picking Today shows only today's movement, the line included, so the
// direction they went today is not mixed with other days.

export interface LocationPointLike {
  lat: number;
  lon: number;
  capturedAt: string;
}

export interface LocationDayOption {
  value: string; // "all" or a Date.toDateString() day key
  label: string;
}

export function dayKeyOf(iso: string): string {
  return new Date(iso).toDateString();
}

function dayLabel(dayKey: string, now: Date): string {
  const today = now.toDateString();
  const yesterday = new Date(now.getTime() - 86_400_000).toDateString();
  if (dayKey === today) return "Today";
  if (dayKey === yesterday) return "Yesterday";
  return new Date(dayKey).toLocaleDateString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
}

/**
 * Filter choices for the map: All days first, then Today, Yesterday, and
 * every other day that has a location point, newest first. Today and
 * Yesterday are always offered, even with no points, so picking one and
 * seeing "no location that day" is a clear answer, not a missing option.
 */
export function locationDayOptions(
  points: LocationPointLike[],
  now: Date = new Date(),
): LocationDayOption[] {
  const days = new Set<string>();
  days.add(now.toDateString());
  days.add(new Date(now.getTime() - 86_400_000).toDateString());
  for (const p of points) days.add(dayKeyOf(p.capturedAt));
  const sorted = [...days].sort(
    (a, b) => new Date(b).getTime() - new Date(a).getTime(),
  );
  return [
    { value: "all", label: "All days" },
    ...sorted.map((d) => ({ value: d, label: dayLabel(d, now) })),
  ];
}

/** Points on one chosen day, or every point for "all". Order is kept. */
export function filterPointsByDay<T extends { capturedAt: string }>(
  points: T[],
  day: string,
): T[] {
  if (day === "all") return points;
  return points.filter((p) => dayKeyOf(p.capturedAt) === day);
}

/**
 * The recorded point nearest a tapped spot on the trail, so the popup can
 * say when the phone was actually there. Plain degree distance is plenty
 * at map scale.
 */
export function nearestPoint<T extends LocationPointLike>(
  points: T[],
  lat: number,
  lon: number,
): T | null {
  let best: T | null = null;
  let bestDist = Infinity;
  for (const p of points) {
    const d = (p.lat - lat) ** 2 + (p.lon - lon) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = p;
    }
  }
  return best;
}
