/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "server" builds the app as a client of a Musyric server (phones, macOS). */
  readonly VITE_MUSYRIC_MODE?: string;
  /** Server address built into the app (server mode); the sign-in screen then hides the address field. */
  readonly VITE_MUSYRIC_SERVER?: string;
  /** Set by the Tauri CLI: android, ios, windows, darwin or linux. Absent in a plain `vite build`. */
  readonly TAURI_ENV_PLATFORM?: string;
}
