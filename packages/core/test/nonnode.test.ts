import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/config/store.js";
import { openDb } from "../src/db/index.js";
import { detectNonNode, proxyTargetPorts, readPyproject } from "../src/project/nonnode.js";
import { Registry } from "../src/registry.js";
import { Scanner } from "../src/scanner.js";

let dir: string;
beforeEach(() => (dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "groundcontrol-nonnode-")))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const write = (rel: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
};

describe("pyproject parsing", () => {
  it("reads name, dependencies, groups and console scripts", () => {
    const info = readPyproject(`[project]
name = "ledger"
dependencies = [
  "typer>=0.9",
  "pyyaml",
]
[dependency-groups]
studio = ["fastapi>=0.110", "uvicorn[standard]>=0.29"]
[project.scripts]
ledger = "ledger.cli:app"
`);
    expect(info.name).toBe("ledger");
    expect([...info.deps]).toEqual(expect.arrayContaining(["typer", "pyyaml", "fastapi", "uvicorn"]));
    expect(info.scripts).toEqual({ ledger: "ledger.cli:app" });
  });
});

describe("detectNonNode", () => {
  it("ignores Python projects that don't serve anything", () => {
    write("pyproject.toml", '[project]\nname = "clipper"\ndependencies = ["click"]\n');
    expect(detectNonNode(dir)).toBeNull();
  });

  it("prefers a Procfile web line", () => {
    write("requirements.txt", "flask\n");
    write("Procfile", "web: gunicorn app:app --bind 127.0.0.1:$PORT\nworker: python worker.py\n");
    expect(detectNonNode(dir)).toMatchObject({ command: "gunicorn app:app --bind 127.0.0.1:$PORT", source: "Procfile" });
  });

  it("uses a run script that starts a server", () => {
    write("pyproject.toml", '[project]\nname = "site"\ndependencies = ["fastapi", "uvicorn"]\n');
    write("uv.lock", "");
    write("scripts/run_site.sh", 'export PORT="${PORT:-8000}"\nuv run uvicorn docs_site.app:app --port "$PORT"\n');
    expect(detectNonNode(dir)).toMatchObject({ command: "bash scripts/run_site.sh", framework: "fastapi", packageManager: "uv", source: "scripts/run_site.sh" });
  });

  it("finds a `serve` CLI command that takes --port", () => {
    write("pyproject.toml", '[project]\nname = "ledger"\ndependencies = ["typer", "fastapi", "uvicorn"]\n[project.scripts]\nledger = "ledger.cli:app"\n');
    write("uv.lock", "");
    write("src/ledger/cli.py", "@app.command()\ndef serve(\n    port: int = typer.Option(8765),\n    host: str = '127.0.0.1',\n) -> None:\n    ...\n");
    expect(detectNonNode(dir)).toMatchObject({ command: "uv run ledger serve --port $PORT", needsInstall: true, installCommand: "uv sync" });
  });

  it("finds a FastAPI app object (src layout)", () => {
    write("pyproject.toml", '[project]\nname = "api"\ndependencies = ["fastapi", "uvicorn"]\n');
    fs.mkdirSync(path.join(dir, ".venv/bin"), { recursive: true });
    write("src/myapi/main.py", "from fastapi import FastAPI\napp = FastAPI()\n");
    expect(detectNonNode(dir)).toMatchObject({ command: ".venv/bin/uvicorn myapi.main:app --host 127.0.0.1 --port $PORT", source: "src/myapi/main.py (FastAPI app)" });
  });

  it("handles Django and Streamlit", () => {
    write("manage.py", "");
    write("requirements.txt", "django\n");
    expect(detectNonNode(dir)).toMatchObject({ framework: "django", command: "python3 manage.py runserver 127.0.0.1:$PORT" });
    fs.rmSync(path.join(dir, "manage.py"));
    write("requirements.txt", "streamlit\n");
    write("app.py", "import streamlit as st\n");
    expect(detectNonNode(dir)).toMatchObject({ framework: "streamlit", command: "streamlit run app.py --server.port $PORT --server.headless true" });
  });

  it("detects Rojo projects", () => {
    write("default.project.json", JSON.stringify({ name: "cricket", tree: {} }));
    expect(detectNonNode(dir)).toMatchObject({ framework: "rojo", command: "rojo serve default.project.json --port $PORT", healthPath: "/api/rojo" });
  });

  it("reads a frontend's dev proxy targets", () => {
    write("vite.config.ts", 'export default { server: { proxy: { "/api": "http://127.0.0.1:8765" } } };\n');
    expect(proxyTargetPorts(dir)).toEqual([8765]);
  });
});

describe("scanner with a Python backend and its frontend", () => {
  it("nests the frontend, names by folder, pins the backend to the proxied port and starts it first", async () => {
    const root = path.join(dir, "code");
    const backend = path.join(root, "weather-station");
    fs.mkdirSync(path.join(backend, "station-dashboard"), { recursive: true });
    fs.writeFileSync(path.join(backend, "pyproject.toml"), '[project]\nname = "ledger"\ndependencies = ["fastapi", "uvicorn"]\n[project.scripts]\nledger = "ledger.cli:app"\n');
    fs.writeFileSync(path.join(backend, "uv.lock"), "");
    fs.mkdirSync(path.join(backend, "src/ledger"), { recursive: true });
    fs.writeFileSync(path.join(backend, "src/ledger/cli.py"), "def serve(port: int = 8765):\n    pass\n");
    fs.writeFileSync(path.join(backend, "station-dashboard/package.json"), JSON.stringify({ name: "station-dashboard", scripts: { dev: "vite" }, devDependencies: { vite: "1" } }));
    fs.writeFileSync(path.join(backend, "station-dashboard/vite.config.ts"), 'export default { server: { proxy: { "/api": "http://127.0.0.1:8765" } } }');
    // A Python CLI with nothing to serve is skipped.
    fs.mkdirSync(path.join(root, "clip-tool"), { recursive: true });
    fs.writeFileSync(path.join(root, "clip-tool/pyproject.toml"), '[project]\nname = "clipper"\ndependencies = ["click"]\n');

    const cfg = path.join(dir, "config.yaml");
    fs.writeFileSync(cfg, `settings:\n  scanRoots: ["${root}"]\n  portRange: [4100, 4199]\n`);
    const config = new ConfigStore(cfg);
    config.load();
    const registry = new Registry(openDb(":memory:"), config);
    await new Scanner(registry, pino({ level: "silent" })).scan();

    const ids = registry.list().map((r) => r.id).sort();
    expect(ids).toEqual(["station-dashboard", "weather-station"]);
    const be = registry.resolved("weather-station")!;
    expect(be.framework).toBe("fastapi");
    expect(be.runnable).toBe(true);
    expect(be.detectedCommand).toBe("uv run ledger serve --port $PORT");
    expect(be.hints.preferredPort).toBe(8765);
    const fe = registry.resolved("station-dashboard")!;
    expect(fe.parentId).toBe("weather-station");
    expect(fe.dependsOn).toEqual(["weather-station"]); // implicit, from the proxy target
    expect(registry.ensurePort("weather-station", new Set())).toBe(8765);
  });
});
