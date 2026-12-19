/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_DEVDOCK_TOKEN?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
