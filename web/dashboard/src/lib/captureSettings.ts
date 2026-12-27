import type { CaptureSettings } from "../api.ts";

/**
 * Only the flat media fields of a capture-settings object. The server now
 * returns the full remote config (nested media/sms/... sections + version)
 * as device.captureSettings; the Capture settings panel must seed and save
 * ONLY these flat fields. Sending the whole object back would resend the
 * stale nested media{} alongside the edited flat fields, and the nested
 * values would win on the server — the toggle would silently revert.
 */
export function pickFlatCaptureSettings(
  raw: Partial<CaptureSettings> | Record<string, unknown> | null | undefined,
): CaptureSettings {
  const r = (raw ?? {}) as Record<string, unknown>;
  const bool = (k: string, fallback: boolean) =>
    typeof r[k] === "boolean" ? (r[k] as boolean) : fallback;
  return {
    mediaWifiOnly: bool("mediaWifiOnly", true),
    capturePhotos: bool("capturePhotos", true),
    captureVideo: bool("captureVideo", true),
    captureVoice: bool("captureVoice", true),
    captureCalls: bool("captureCalls", true),
    captureDocuments: bool("captureDocuments", true),
    limitMediaSize: bool("limitMediaSize", true),
    maxMediaMb:
      typeof r.maxMediaMb === "number" && Number.isFinite(r.maxMediaMb)
        ? Math.min(100, Math.max(1, Math.round(r.maxMediaMb)))
        : 20,
  };
}
