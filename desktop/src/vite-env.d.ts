/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "server" builds the app as a client of a Musyric server (phones, macOS). */
  readonly VITE_MUSYRIC_MODE?: string;
}
