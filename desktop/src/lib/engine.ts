// The engine the UI talks to, chosen at build time: the bundled Python sidecar (Windows desktop) or a
// Musyric server (phones and `pnpm build:server`). Vite replaces the constant, so the unused one is dropped.
import * as remote from "./remote";
import * as sidecar from "./sidecar";

export const SERVER_MODE = import.meta.env.VITE_MUSYRIC_MODE === "server";

export const connect = SERVER_MODE ? remote.connect : sidecar.connect;
export const request = SERVER_MODE ? remote.request : sidecar.request;
