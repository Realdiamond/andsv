/**
 * Dashboard-only hide rules for Alerts.
 *
 * Capture and upload are unaffected — the phone keeps sending everything
 * and the server keeps storing it; matching alerts are only hidden in the
 * dashboard view, because a hidden notification might contain important
 * information later. Rules are stored server-side per device (in the
 * device config) so they survive browser/device changes.
 *
 * A rule is an app/package plus a title/text pattern. Numbers in the
 * pattern are wildcards, so a network-speed style notification whose
 * values keep changing ("12.4 KB/s", "980 B/s") matches one rule.
 */
export interface HiddenNotificationRule {
  id: string;
  app: string;
  pattern: string;
}

/** Pattern for an alert: sender + text with every number wildcarded to *. */
export function patternForAlert(sender: string | undefined, text: string | undefined): string {
  const raw = `${sender ?? ""} ${text ?? ""}`.trim().replace(/\s+/g, " ");
  // Number plus an optional unit (KB/s, MB, %, ...) becomes one wildcard,
  // so 12.4 KB/s and 3.1 MB/s produce the same pattern.
  return raw
    .replace(/\d+(?:[.,]\d+)?(?:\s?(?:[KMGT]?B\/s|[KMGT]B|%))?\b/g, "*")
    .replace(/\s+/g, " ");
}

function patternRegex(pattern: string): RegExp {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\d+(?:[.,]\\d+)?(?:\\s?(?:[KMGT]?B\\/s|[KMGT]B|%))?");
  return new RegExp(`^${escaped}$`, "i");
}

/** Does this alert match a hide rule? App must match when the rule names one. */
export function alertHiddenByRule(
  payload: { app?: string; sender?: string; text?: string },
  rule: HiddenNotificationRule,
): boolean {
  if (rule.app && payload.app !== rule.app) return false;
  const haystack = `${payload.sender ?? ""} ${payload.text ?? ""}`.trim().replace(/\s+/g, " ");
  try {
    return patternRegex(rule.pattern.trim().replace(/\s+/g, " ")).test(haystack);
  } catch {
    return false;
  }
}

export function alertIsHidden(
  payload: { app?: string; sender?: string; text?: string },
  rules: HiddenNotificationRule[],
): boolean {
  return rules.some((r) => alertHiddenByRule(payload, r));
}

export function newHiddenRule(
  payload: { app?: string; sender?: string; text?: string },
): HiddenNotificationRule {
  return {
    id: `hide-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    app: payload.app ?? "",
    pattern: patternForAlert(payload.sender, payload.text),
  };
}
