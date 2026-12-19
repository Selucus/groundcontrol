import type { Framework } from "@groundcontrol/shared";

const LABEL: Record<Framework, string> = {
  vite: "Vite",
  next: "Next",
  astro: "Astro",
  nuxt: "Nuxt",
  sveltekit: "SvelteKit",
  remix: "Remix",
  "react-router": "RR7",
  express: "Express",
  fastapi: "FastAPI",
  flask: "Flask",
  django: "Django",
  streamlit: "Streamlit",
  python: "Python",
  rojo: "Rojo",
  unknown: "Node",
};

const HUE: Record<Framework, string> = {
  vite: "#8b5cf6",
  next: "#71717a",
  astro: "#f97316",
  nuxt: "#10b981",
  sveltekit: "#f43f5e",
  remix: "#3b82f6",
  "react-router": "#ef4444",
  express: "#a3a3a3",
  fastapi: "#059669",
  flask: "#64748b",
  django: "#16a34a",
  streamlit: "#ef4444",
  python: "#3b82f6",
  rojo: "#e11d48",
  unknown: "#a1a1aa",
};

export function frameworkLabel(f: Framework): string {
  return LABEL[f];
}

/** Small colored framework tag, e.g. "◆ Vite". */
export function FrameworkMark({ framework }: { framework: Framework }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-faint">
      <span className="h-1.5 w-1.5 rotate-45 rounded-[1px]" style={{ background: HUE[framework] }} />
      {LABEL[framework]}
    </span>
  );
}
