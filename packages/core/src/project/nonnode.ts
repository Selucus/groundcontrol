import fs from "node:fs";
import path from "node:path";
import type { Framework, PackageManager } from "@groundcontrol/shared";

/**
 * Discovery for dev servers that aren't npm scripts: Python web apps and Rojo
 * (Roblox) projects. Each returns a shell command that listens on $PORT, since
 * Ground Control always sets PORT in the environment.
 */
export interface DetectedApp {
  name: string;
  framework: Framework;
  packageManager: PackageManager;
  command: string;
  /** Why we think this is the entry point (shown in the UI/CLI). */
  source: string;
  healthPath?: string;
  needsInstall: boolean;
  /** Command that installs dependencies (uv sync, poetry install…), if any. */
  installCommand?: string;
}

export const NON_NODE_MARKERS = ["pyproject.toml", "requirements.txt", "manage.py", "Procfile", "default.project.json"];

const read = (f: string): string | null => {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return null;
  }
};

const WEB_DEPS = ["fastapi", "starlette", "uvicorn", "flask", "django", "streamlit", "gradio", "aiohttp", "sanic", "litestar", "quart", "gunicorn", "hypercorn", "fasthtml", "python-fasthtml", "dash", "panel", "bottle"];

interface PyInfo {
  name: string | null;
  deps: Set<string>;
  scripts: Record<string, string>;
}

/** Just enough TOML for [project] name, dependencies and [project.scripts]. */
export function readPyproject(text: string): PyInfo {
  const info: PyInfo = { name: null, deps: new Set(), scripts: {} };
  let section = "";
  let inDeps = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) {
      section = sec[1]!.trim();
      inDeps = false;
      continue;
    }
    if (section === "project") {
      const n = /^name\s*=\s*["']([^"']+)["']/.exec(line);
      if (n) info.name = n[1]!;
      if (/^dependencies\s*=\s*\[/.test(line)) inDeps = true;
    }
    if (inDeps || /^(dev|[\w-]+)\s*=\s*\[/.test(line) || section.startsWith("dependency-groups") || section.startsWith("project.optional-dependencies") || section.startsWith("tool.poetry.dependencies")) {
      for (const m of line.matchAll(/["']([A-Za-z0-9_.\-[\]]+)\s*(?:[<>=!~;][^"']*)?["']/g)) info.deps.add(m[1]!.replace(/\[.*$/, "").toLowerCase());
      const poetry = /^([A-Za-z0-9_.-]+)\s*=/.exec(line);
      if (section.startsWith("tool.poetry.dependencies") && poetry) info.deps.add(poetry[1]!.toLowerCase());
      if (line.includes("]")) inDeps = false;
    }
    if (section === "project.scripts" || section === "tool.poetry.scripts") {
      const m = /^["']?([\w.-]+)["']?\s*=\s*["']([\w.]+):([\w.]+)["']/.exec(line);
      if (m) info.scripts[m[1]!] = `${m[2]}:${m[3]}`;
    }
  }
  return info;
}

function pythonRunner(dir: string): { pm: PackageManager; run: (cmd: string) => string; install?: string; needsInstall: boolean } {
  const venv = fs.existsSync(path.join(dir, ".venv"));
  if (fs.existsSync(path.join(dir, "uv.lock")) || /\[tool\.uv\]/.test(read(path.join(dir, "pyproject.toml")) ?? "")) {
    return { pm: "uv", run: (c) => `uv run ${c}`, install: "uv sync", needsInstall: !venv };
  }
  if (fs.existsSync(path.join(dir, "poetry.lock"))) {
    return { pm: "poetry", run: (c) => `poetry run ${c}`, install: "poetry install", needsInstall: false };
  }
  if (venv) return { pm: "pip", run: (c) => `.venv/bin/${c}`, needsInstall: false };
  return { pm: "pip", run: (c) => (c.startsWith("python ") ? `python3 ${c.slice(7)}` : c), needsInstall: false };
}

/** Python files under the project (src layout aware), capped so huge repos stay fast. */
function pyFiles(dir: string, limit = 400): string[] {
  const out: string[] = [];
  const skip = /^(\.venv|venv|node_modules|\.git|__pycache__|\.pytest_cache|\.ruff_cache|tests?|docs|build|dist|runs|data|\.mypy_cache)$/;
  const walk = (d: string, depth: number) => {
    if (out.length >= limit || depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= limit) return;
      if (e.isDirectory()) {
        if (!skip.test(e.name) && !e.name.startsWith(".")) walk(path.join(d, e.name), depth + 1);
      } else if (e.name.endsWith(".py")) out.push(path.join(d, e.name));
    }
  };
  walk(dir, 0);
  return out;
}

/** "src/contributor_site/app.py" → "contributor_site.app" */
function moduleOf(dir: string, file: string): string {
  let rel = path.relative(dir, file).replace(/\.py$/, "");
  if (rel.startsWith(`src${path.sep}`)) rel = rel.slice(4);
  return rel.split(path.sep).join(".").replace(/\.__init__$/, "");
}

function detectPython(dir: string): DetectedApp | null {
  const pyproject = read(path.join(dir, "pyproject.toml"));
  const requirements = read(path.join(dir, "requirements.txt"));
  const hasManage = fs.existsSync(path.join(dir, "manage.py"));
  const procfile = read(path.join(dir, "Procfile"));
  if (!pyproject && !requirements && !hasManage && !procfile) return null;

  const info = pyproject ? readPyproject(pyproject) : { name: null, deps: new Set<string>(), scripts: {} };
  for (const line of (requirements ?? "").split("\n")) {
    const m = /^\s*([A-Za-z0-9_.-]+)/.exec(line);
    if (m && !line.trim().startsWith("#")) info.deps.add(m[1]!.toLowerCase());
  }
  const isWeb = WEB_DEPS.some((d) => info.deps.has(d)) || hasManage || /^web:/m.test(procfile ?? "");
  if (!isWeb) return null; // CLIs, notebooks, libraries: nothing to serve

  const r = pythonRunner(dir);
  const base = { name: info.name ?? path.basename(dir), packageManager: r.pm, needsInstall: r.needsInstall, ...(r.install ? { installCommand: r.install } : {}) };
  const fw = (): Framework =>
    info.deps.has("django") || hasManage ? "django" : info.deps.has("flask") ? "flask" : info.deps.has("streamlit") ? "streamlit" : info.deps.has("fastapi") || info.deps.has("starlette") ? "fastapi" : "python";

  // 1. Procfile "web:" line: the project's own declaration.
  const web = /^web:\s*(.+)$/m.exec(procfile ?? "");
  if (web) return { ...base, framework: fw(), command: web[1]!.trim(), source: "Procfile" };

  // 2. A run/serve/dev script that starts a web server.
  for (const sdir of ["scripts", "bin", "."]) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(path.join(dir, sdir)).filter((f) => /^(run|serve|dev|start)[\w-]*\.sh$/.test(f));
    } catch {
      /* no dir */
    }
    for (const f of files.sort()) {
      const body = read(path.join(dir, sdir, f)) ?? "";
      if (/uvicorn|gunicorn|hypercorn|flask\s+run|runserver|streamlit\s+run|\bserve\b/.test(body)) {
        const rel = sdir === "." ? f : `${sdir}/${f}`;
        const usesPort = /\$\{?PORT/.test(body);
        return {
          ...base,
          framework: fw(),
          command: `bash ${rel}`,
          source: `${rel}${usesPort ? "" : " (doesn't read $PORT: Ground Control will detect its real port)"}`,
        };
      }
    }
  }

  // 3. Django.
  if (hasManage) return { ...base, framework: "django", command: r.run(`python manage.py runserver 127.0.0.1:$PORT`), source: "manage.py" };

  // 4. A console script with a `serve` command that takes --port (typer/click/argparse).
  for (const [script, target] of Object.entries(info.scripts)) {
    const mod = target.split(":")[0]!.replace(/\./g, path.sep);
    const file = [path.join(dir, "src", `${mod}.py`), path.join(dir, `${mod}.py`), path.join(dir, "src", mod, "__init__.py")].find((f) => fs.existsSync(f));
    const body = file ? read(file) ?? "" : "";
    const serve = /def\s+serve\s*\(([\s\S]{0,800}?)\)\s*(->[^:]+)?:/.exec(body);
    if (serve && /\bport\b/.test(serve[1]!)) {
      return { ...base, framework: fw(), command: r.run(`${script} serve --port $PORT`), source: `${script} serve (from [project.scripts])` };
    }
  }

  // 5. An ASGI/WSGI app object.
  const files = pyFiles(dir);
  for (const f of files) {
    const body = read(f) ?? "";
    const asgi = /^(\w+)\s*(?::\s*\w+\s*)?=\s*(FastAPI|Starlette|Litestar|Quart)\s*\(/m.exec(body);
    if (asgi && (info.deps.has("uvicorn") || info.deps.has("fastapi"))) {
      return { ...base, framework: fw(), command: r.run(`uvicorn ${moduleOf(dir, f)}:${asgi[1]} --host 127.0.0.1 --port $PORT`), source: `${path.relative(dir, f)} (${asgi[2]} app)` };
    }
    const flask = /^(\w+)\s*=\s*Flask\s*\(/m.exec(body);
    if (flask) {
      return { ...base, framework: "flask", command: r.run(`flask --app ${moduleOf(dir, f)}:${flask[1]} run --port $PORT`), source: `${path.relative(dir, f)} (Flask app)` };
    }
  }

  // 6. Streamlit.
  if (info.deps.has("streamlit")) {
    const app = ["streamlit_app.py", "app.py", "main.py", "Home.py"].find((f) => fs.existsSync(path.join(dir, f)));
    if (app) {
      return { ...base, framework: "streamlit", command: r.run(`streamlit run ${app} --server.port $PORT --server.headless true`), source: app };
    }
  }
  return null;
}

function detectRojo(dir: string): DetectedApp | null {
  const proj = read(path.join(dir, "default.project.json"));
  if (!proj) return null;
  let name = path.basename(dir);
  try {
    name = (JSON.parse(proj) as { name?: string }).name ?? name;
  } catch {
    /* keep folder name */
  }
  return {
    name,
    framework: "rojo",
    packageManager: "none",
    command: "rojo serve default.project.json --port $PORT",
    source: "default.project.json (rojo serve)",
    healthPath: "/api/rojo",
    needsInstall: false,
  };
}

/** A runnable non-Node dev server in `dir`, or null. */
export function detectNonNode(dir: string): DetectedApp | null {
  return detectPython(dir) ?? detectRojo(dir);
}

/**
 * Ports a frontend's dev server proxies to (e.g. Vite `server.proxy` → 127.0.0.1:8765):
 * the backend it needs running.
 */
export function proxyTargetPorts(dir: string): number[] {
  const ports = new Set<number>();
  for (const f of ["vite.config.ts", "vite.config.js", "vite.config.mjs", "vite.config.mts", "next.config.js", "next.config.mjs", "next.config.ts", "svelte.config.js", "nuxt.config.ts", "astro.config.mjs"]) {
    const body = read(path.join(dir, f));
    if (!body || !/proxy|rewrites|routeRules/.test(body)) continue;
    for (const m of body.matchAll(/["'`]https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):(\d{2,5})/g)) ports.add(Number(m[1]));
  }
  return [...ports];
}
