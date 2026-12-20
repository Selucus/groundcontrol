export function fmtBytes(b: number | null | undefined): string {
  if (b == null) return "—";
  const mb = b / (1024 * 1024);
  if (mb < 1) return "<1 MB";
  if (mb < 1000) return `${Math.round(mb)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

export function fmtCpu(c: number | null | undefined): string {
  if (c == null) return "—";
  if (c < 10) return `${c.toFixed(1)}%`;
  return `${Math.round(c)}%`;
}

/** Compact duration: 45s, 12m, 3h 12m, 4d 2h. */
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

/** Coarse duration for badges: 3d, 5h, 20m. */
export function fmtShortDuration(ms: number): string {
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${Math.max(1, m)}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

export function fmtAgo(ts: number | null | undefined, now = Date.now()): string {
  if (ts == null) return "never";
  const d = now - ts;
  if (d < 45_000) return "just now";
  return `${fmtShortDuration(d)} ago`;
}

export function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function fmtDateTime(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Shorten an absolute home path to ~/… for display. */
export function tildify(p: string | null | undefined): string {
  if (!p) return "";
  return p.replace(/^\/(Users|home)\/[^/]+/, "~");
}

export function hostOf(url: string | null): string {
  if (!url) return "";
  return url.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

/**
 * Splits a project URL for display: "drone-world-model" + ".localhost" + ":8443". The port is
 * dropped when it's the shared proxy port (shown once in the column header instead).
 */
export function splitUrl(url: string, proxyPort: string | null): { name: string; suffix: string; port: string } {
  try {
    const u = new URL(url);
    const host = u.hostname;
    const dot = host.indexOf(".");
    const name = dot > 0 ? host.slice(0, dot) : host;
    const suffix = dot > 0 ? host.slice(dot) : "";
    const port = u.port && u.port !== proxyPort ? `:${u.port}` : "";
    return { name, suffix: `${suffix}${port}${u.pathname !== "/" ? u.pathname : ""}`, port };
  } catch {
    return { name: hostOf(url), suffix: "", port: "" };
  }
}

/** The proxy port shared by every *.localhost URL, or null if they differ / there are none. */
export function commonPort(urls: (string | null)[]): string | null {
  let port: string | null = null;
  for (const url of urls) {
    if (!url) continue;
    let p: string;
    try {
      p = new URL(url).port;
    } catch {
      continue;
    }
    if (port === null) port = p;
    else if (port !== p) return null;
  }
  return port || null;
}

/** "~/projects/a/very/…/deep/folder": keeps both ends, drops the middle. */
export function truncateMiddle(s: string, max = 48): string {
  if (s.length <= max) return s;
  const keep = max - 1;
  const head = Math.ceil(keep * 0.45);
  return `${s.slice(0, head)}…${s.slice(s.length - (keep - head))}`;
}

export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n} ${n === 1 ? word : pluralWord}`;
}
