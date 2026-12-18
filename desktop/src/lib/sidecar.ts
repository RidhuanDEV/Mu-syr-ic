import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  isDownloadSummary, isObject, isQueueJob, isSettings, isTrackEvent, listOf,
  type DownloadSummary, type QueueJob, type Settings, type SyncProgressEvent, type TrackEvent,
} from "./types";

// Talks to the Python sidecar through the Rust shell: requests go out with `sidecar_send`,
// every line the sidecar prints comes back as a `sidecar://line` event.

type Pending = { resolve: (value: unknown) => void; reject: (reason: Error) => void; timer: number };

export type SidecarListeners = {
  onTrack: (event: TrackEvent) => void;
  onFinished: (summary: DownloadSummary) => void;
  onQueue: (jobs: QueueJob[]) => void;
  onSettings: (settings: Settings) => void;
  onStopped: () => void;
  onSyncProgress?: (event: SyncProgressEvent | null) => void;
};

const REQUEST_TIMEOUT_MS = 60_000;
const pending = new Map<number, Pending>();
let nextId = 1;
let listeners: SidecarListeners | null = null;
let unlisten: UnlistenFn[] = [];

function handleLine(line: string): void {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return; // not a protocol line
  }
  if (!isObject(message)) return;

  if (typeof message.id === "number") {
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    window.clearTimeout(entry.timer);
    if (typeof message.error === "string") entry.reject(new Error(message.error));
    else entry.resolve(message.result);
    return;
  }

  if (message.event === "track" && isTrackEvent(message.data)) listeners?.onTrack(message.data);
  if (message.event === "download_finished" && isDownloadSummary(message.data)) listeners?.onFinished(message.data);
  if (message.event === "queue" && listOf(isQueueJob)(message.data)) listeners?.onQueue(message.data);
  if (message.event === "settings" && isSettings(message.data)) listeners?.onSettings(message.data);
}

function failAll(reason: string): void {
  for (const [id, entry] of pending) {
    window.clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    pending.delete(id);
  }
}

export async function connect(next: SidecarListeners): Promise<() => void> {
  listeners = next;
  unlisten = await Promise.all([
    listen<string>("sidecar://line", (e) => handleLine(e.payload)),
    listen("sidecar://terminated", () => {
      failAll("The download engine stopped.");
      listeners?.onStopped();
    }),
  ]);
  return () => {
    unlisten.forEach((fn) => fn());
    unlisten = [];
    listeners = null;
  };
}

export function request<T>(
  method: string,
  params: Record<string, unknown>,
  guard: (v: unknown) => v is T,
): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pending.delete(id);
      reject(new Error("The download engine did not answer in time."));
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, {
      resolve: (value) => (guard(value) ? resolve(value) : reject(new Error("Unexpected answer from the download engine."))),
      reject,
      timer,
    });
    invoke("sidecar_send", { line: JSON.stringify({ id, method, params }) }).catch((err: unknown) => {
      pending.delete(id);
      window.clearTimeout(timer);
      reject(new Error(err instanceof Error ? err.message : String(err)));
    });
  });
}
