/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_GROUNDCONTROL_TOKEN?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
