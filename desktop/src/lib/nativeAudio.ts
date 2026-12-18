import { addPluginListener, invoke, type PluginListener } from "@tauri-apps/api/core";
import type { LoopMode } from "../features/player/queue";

/** True only on Android builds where the native Media3 foreground audio plugin is active. */
export const IS_ANDROID = (import.meta.env.TAURI_ENV_PLATFORM ?? "") === "android";

export type NativeTrack = {
  path: string;
  title: string;
  artist: string;
  album: string;
  cover: string | null;
};

export type NativePlaybackState = {
  playing: boolean;
  clockRunning: boolean;
  index: number;
  positionMs: number;
  durationMs: number;
  hasMedia: boolean;
  error: boolean;
  ended: boolean;
};

const PLUGIN = "musyric-audio";
let notifPermissionChecked = false;

/** Requests Android 13+ notification permission once so media playback controls appear in the notification shade. */
export async function ensureNotificationPermission(): Promise<void> {
  if (!IS_ANDROID || notifPermissionChecked) return;
  notifPermissionChecked = true;
  try {
    const perms = await invoke<{ postNotification?: string }>(`plugin:${PLUGIN}|check_permissions`);
    if (perms?.postNotification && perms.postNotification.startsWith("prompt")) {
      await invoke(`plugin:${PLUGIN}|request_permissions`, { permissions: ["postNotification"] });
    }
  } catch {
    // Non-fatal: audio playback still works even if notification permission is declined or unsupported (< API 33).
  }
}

export async function setQueue(args: {
  tracks: NativeTrack[];
  startIndex: number;
  positionMs: number;
  play: boolean;
  repeatMode: LoopMode;
  volume: number;
  keepCurrent?: boolean;
}): Promise<void> {
  if (!IS_ANDROID) return;
  if (args.play) void ensureNotificationPermission();
  await invoke(`plugin:${PLUGIN}|set_queue`, args);
}

export async function play(): Promise<void> {
  if (!IS_ANDROID) return;
  void ensureNotificationPermission();
  await invoke(`plugin:${PLUGIN}|play`);
}

export async function pause(): Promise<void> {
  if (!IS_ANDROID) return;
  await invoke(`plugin:${PLUGIN}|pause`);
}

export async function stop(): Promise<void> {
  if (!IS_ANDROID) return;
  await invoke(`plugin:${PLUGIN}|stop`);
}

export async function next(): Promise<void> {
  if (!IS_ANDROID) return;
  await invoke(`plugin:${PLUGIN}|next`);
}

export async function previous(): Promise<void> {
  if (!IS_ANDROID) return;
  await invoke(`plugin:${PLUGIN}|previous`);
}

export async function seek(seconds: number): Promise<void> {
  if (!IS_ANDROID) return;
  await invoke(`plugin:${PLUGIN}|seek`, { seconds });
}

export async function setRepeatMode(mode: LoopMode): Promise<void> {
  if (!IS_ANDROID) return;
  await invoke(`plugin:${PLUGIN}|set_repeat_mode`, { mode });
}

export async function setVolume(volume: number): Promise<void> {
  if (!IS_ANDROID) return;
  await invoke(`plugin:${PLUGIN}|set_volume`, { volume });
}

export async function getState(): Promise<NativePlaybackState | null> {
  if (!IS_ANDROID) return null;
  try {
    return await invoke<NativePlaybackState>(`plugin:${PLUGIN}|get_state`);
  } catch {
    return null;
  }
}

export function hapticTap(style: "tick" | "click" = "tick"): void {
  if (!IS_ANDROID) return;
  void invoke(`plugin:${PLUGIN}|haptic`, { style }).catch(() => undefined);
}

export function minimizeApp(): void {
  if (!IS_ANDROID) return;
  void invoke(`plugin:${PLUGIN}|minimize_app`).catch(() => undefined);
}

export async function getAppVersionCode(): Promise<{ versionCode: number; versionName: string } | null> {
  if (!IS_ANDROID) return null;
  try {
    return await invoke<{ versionCode: number; versionName: string }>(`plugin:${PLUGIN}|get_app_version_code`);
  } catch {
    return null;
  }
}

export async function canInstallPackages(): Promise<boolean> {
  if (!IS_ANDROID) return false;
  try {
    const res = await invoke<{ allowed: boolean }>(`plugin:${PLUGIN}|can_install_packages`);
    return Boolean(res?.allowed);
  } catch {
    return true;
  }
}

export async function openInstallPermissionSettings(): Promise<void> {
  if (!IS_ANDROID) return;
  await invoke(`plugin:${PLUGIN}|open_install_permission_settings`);
}

export async function installApk(path: string): Promise<void> {
  if (!IS_ANDROID) return;
  await invoke(`plugin:${PLUGIN}|install_apk`, { path });
}

export async function onPlaybackState(handler: (state: NativePlaybackState) => void): Promise<PluginListener | null> {
  if (!IS_ANDROID) return null;
  return addPluginListener<NativePlaybackState>(PLUGIN, "state", handler);
}

export async function onAndroidBack(handler: () => void): Promise<PluginListener | null> {
  if (!IS_ANDROID) return null;
  return addPluginListener(PLUGIN, "backPressed", () => handler());
}
