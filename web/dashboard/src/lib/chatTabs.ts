import { appName, appValuesForLabel } from "./format.ts";

/** Main chat apps shown as one-tap tabs, in display order. */
export const MAIN_CHAT_TABS = [
  { label: "WhatsApp", value: "com.whatsapp" },
  { label: "WhatsApp Business", value: "com.whatsapp.w4b" },
  { label: "TikTok", value: "com.zhiliaoapp.musically" },
  { label: "Snapchat", value: "com.snapchat.android" },
  { label: "Messenger", value: "com.facebook.orca" },
  { label: "Telegram", value: "org.telegram.messenger" },
  { label: "Instagram", value: "com.instagram.android" },
] as const;

export const MAIN_CHAT_LABELS: string[] = MAIN_CHAT_TABS.map((t) => t.label);

/**
 * Value to select for a main tab: prefer a stored app value already present
 * in the device's app list (so the active-app check matches), else canonical.
 */
export function resolveTabValue(label: string, chatApps: string[]): string {
  const tab = MAIN_CHAT_TABS.find((t) => t.label === label);
  const present = chatApps.find((app) => appName(app) === label);
  return present ?? tab?.value ?? label;
}

/** Apps that belong under "More apps": everything not a main tab label. */
export function moreChatApps(chatApps: string[]): string[] {
  return chatApps.filter((app) => !MAIN_CHAT_LABELS.includes(appName(app)));
}

export function isMainChatLabel(label: string): boolean {
  return MAIN_CHAT_LABELS.includes(label);
}

/** Server filter values for a tab label (WhatsApp excludes Business and vice versa). */
export function tabAppValues(label: string): string[] {
  return appValuesForLabel(resolveTabValue(label, []));
}
