import fs from "node:fs";
import path from "node:path";

/** Template files that list the variables a project expects. */
const TEMPLATES = [".env.example", ".env.sample", ".env.template", ".env.local.example", ".env.dist"];
/** Files a dev server actually loads (any of them counts). */
const REAL = [".env", ".env.local", ".env.development", ".env.development.local"];

const cache = new Map<string, { missing: string[] | null }>();
const refreshing = new Set<string>();

/**
 * iCloud Drive ("Desktop & Documents") offloads files it thinks you don't need,
 * leaving a placeholder with a size but no blocks. Reading one blocks until it
 * downloads, so never read those just to show a warning.
 */
function offloaded(st: fs.Stats): boolean {
  return st.size > 0 && st.blocks === 0;
}

/** Keys defined in an env file; empty if it doesn't exist; null if it's offloaded to iCloud. */
async function keys(file: string): Promise<Set<string> | null> {
  const out = new Set<string>();
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(file);
  } catch {
    return out;
  }
  if (offloaded(st)) return null;
  let text = "";
  try {
    text = await fs.promises.readFile(file, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m) out.add(m[1]!);
  }
  return out;
}

async function compute(dir: string, extra: Record<string, string>): Promise<string[] | null> {
  const tplKeys = await Promise.all(TEMPLATES.map((f) => keys(path.join(dir, f))));
  const present = tplKeys.filter((k): k is Set<string> => k !== null && k.size > 0);
  // No template, or one we'd have to download from iCloud to read: nothing to say.
  if (!present.length || tplKeys.some((k) => k === null)) return null;
  const have = new Set<string>(Object.keys(extra));
  for (const k of await Promise.all(REAL.map((f) => keys(path.join(dir, f))))) {
    if (k === null) return null;
    for (const x of k) have.add(x);
  }
  const want = new Set<string>();
  for (const k of present) for (const x of k) want.add(x);
  return [...want].filter((k) => !have.has(k) && !(k in process.env)).sort();
}

/**
 * Keys listed in a .env template (.env.example…) that no real env file defines,
 * nor `extra` (the project's configured env). Null when there's no template or
 * it hasn't been read yet. Only key names are read, never values.
 *
 * Never touches the disk on the caller's thread: it answers from a cache and
 * refreshes in the background at most every 30s (`onUpdate` fires when the
 * answer changes), so a slow disk or iCloud can't stall the daemon.
 */
export function missingEnvKeys(dir: string, extra: Record<string, string> = {}, onUpdate?: () => void): string[] | null {
  const key = `${dir}\0${Object.keys(extra).sort().join(",")}`;
  const hit = cache.get(key);
  if (!refreshing.has(key)) {
    refreshing.add(key);
    void compute(dir, extra)
      .then((missing) => {
        const changed = JSON.stringify(missing) !== JSON.stringify(hit?.missing ?? null);
        cache.set(key, { missing });
        if (changed) onUpdate?.();
      })
      .catch(() => undefined)
      .finally(() => setTimeout(() => refreshing.delete(key), 30_000).unref());
  }
  return hit?.missing ?? null;
}

/** The same check, awaited (tests and one-off callers). */
export async function missingEnvKeysNow(dir: string, extra: Record<string, string> = {}): Promise<string[] | null> {
  return compute(dir, extra);
}

/** API_URL-style env var name for a project id: "my-api" → "MY_API". */
export function envName(id: string): string {
  return id.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase();
}

/**
 * Expand ${other.url}, ${other.port}, ${other.direct} and ${self.…} in env values.
 * Unknown references are left untouched so typos are visible in the app.
 */
export function expandEnvRefs(
  env: Record<string, string>,
  lookup: (id: string) => { url: string; port: number | null; direct: string | null } | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    out[k] = v.replace(/\$\{([a-z0-9][a-z0-9-]*)\.(url|port|direct)\}/gi, (whole, id: string, field: string) => {
      const t = lookup(id);
      if (!t) return whole;
      const val = field === "url" ? t.url : field === "port" ? t.port : t.direct;
      return val === null || val === undefined ? whole : String(val);
    });
  }
  return out;
}
