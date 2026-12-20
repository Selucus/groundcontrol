#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { clientFromEnv, connectInfo, packageVersion, resolvePaths, stopAllRecorded } from "@groundcontrol/core/light";
import { ApiError, type GroundControlClient, type LogEntry, type LogLine, type ProjectView, type StartResult, type WsServerMessage } from "@groundcontrol/shared";
import { Command, InvalidArgumentError } from "commander";
import WebSocket from "ws";
import { migratePm2 } from "./migrate.js";
import { migrateDevdock } from "./migrate-devdock.js";
import { coreLogs, coreRestart, coreStart, coreStop, health, serviceStatus, serviceUninstall } from "./service.js";
import { doctor, setup, trust, untrust } from "./setup.js";
import { uninstall } from "./uninstall.js";
import { bundled, openUrl, stableNode } from "./system.js";
import { c, projectLine, stripAnsi, table } from "./ui.js";

const program = new Command();
program
  .name("groundcontrol")
  .description(
    "Ground Control: manage local dev servers. `gctl` is a short alias for `groundcontrol`.\n\nProject ids: most commands accept an id, \".\" or a path, or no id for the project in the current folder.",
  )
  .version(packageVersion(import.meta.url))
  .showSuggestionAfterError()
  // commander's own usage errors (unknown option, bad argument) exit 2; help/version exit 0.
  // Set before subcommands are added so they inherit it.
  .exitOverride((err) => {
    if (err.code === "commander.helpDisplayed" || err.code === "commander.version" || err.code === "commander.help") process.exit(0);
    process.exit(err.exitCode === 0 ? 0 : 2);
  });

/** Thrown for wrong usage: exit code 2. */
class UsageError extends Error {}

function client(): GroundControlClient {
  return clientFromEnv("cli").client;
}

const intArg = (name: string, min: number, max: number) => (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new InvalidArgumentError(`${name} must be an integer between ${min} and ${max}.`);
  return n;
};

async function run(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(c.red(`error: ${err.message}`));
      process.exitCode = 2;
      return;
    }
    if (err instanceof ApiError) {
      const m = /^(?:unknown project|no project) "?([^"\s]+)"?/i.exec(err.message);
      console.error(c.red(`error: ${err.message}`) + (err.status === 404 && m ? await didYouMean(m[1]!) : ""));
    }
    else if (/ECONNREFUSED|fetch failed/i.test(String((err as Error).message))) {
      console.error(
        `${c.red(`Ground Control core isn't running`)} ${c.dim(`(nothing answered at ${connectInfo().baseUrl})`)}. Start it with ${c.cyan("gctl core start")}.`,
      );
    } else console.error(c.red(`error: ${(err as Error).message}`));
    process.exitCode = 1;
  }
}

/** Accept ids, "." or a path; with no args, the project containing the current directory. */
async function resolveIds(cl: GroundControlClient, args: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const a of args.length ? args : ["."]) {
    if (a === "." || a.startsWith("/") || a.startsWith("./") || a.startsWith("../")) {
      try {
        out.push((await cl.findByPath(fs.realpathSync(a))).id);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404 && !args.length) {
          throw new UsageError(`no Ground Control project contains ${process.cwd()}. Pass an id (gctl ls), or add this folder: gctl add`);
        }
        throw err;
      }
    } else out.push(a);
  }
  return out;
}

/** Run an action per id; report failures per id and keep going. */
async function each(ids: string[], fn: (id: string) => Promise<void>): Promise<void> {
  let failed = 0;
  for (const id of ids) {
    try {
      await fn(id);
    } catch (err) {
      failed++;
      const msg = err instanceof ApiError ? err.message : (err as Error).message;
      console.log(`${c.red("✗")} ${c.bold(id)}: ${msg}${err instanceof ApiError && err.status === 404 ? await didYouMean(id) : ""}`);
    }
  }
  if (failed) process.exitCode = 1;
}

async function didYouMean(id: string): Promise<string> {
  try {
    const { projects } = await client().projects();
    const close = projects.map((p) => p.id).filter((p) => p.includes(id) || id.includes(p) || levenshtein(p, id) <= 2);
    return close.length ? c.dim(` (did you mean ${close.slice(0, 3).join(", ")}?)`) : "";
  } catch {
    return "";
  }
}

/** "Today 14:05", "Yesterday 09:12" or "12 Dec 14:05" (24-hour, like the dashboard). */
function fmtWhen(ts: number): string {
  const d = new Date(ts);
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  if (ts >= day.getTime()) return `Today ${time}`;
  if (ts >= day.getTime() - 86_400_000) return `Yesterday ${time}`;
  return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${time}`;
}

function levenshtein(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length]![b.length]!;
}

type StartBody = StartResult & { enabled?: boolean };

function printStart(id: string, r: StartBody): void {
  const p = r.project;
  if (r.enabled) console.log(`${c.cyan("+")} ${c.bold(id)} enabled ${c.dim(`(port ${p.assignedPort ?? "?"})`)}`);
  if (r.ok) {
    const where = p.status === "running" ? `${c.blue(p.url ?? "")} ${c.dim(p.directUrl ?? "")}` : c.dim(p.status);
    console.log(`${c.green("✓")} ${c.bold(id)} ${where}`);
    for (const w of p.warnings) console.log(`  ${c.yellow("!")} ${w}`);
    return;
  }
  console.log(`${c.red("✗")} ${c.bold(id)}: ${r.error}`);
  if (r.conflict) {
    console.log(
      c.dim(`  free it: gctl kill ${r.conflict.port}   ·   run elsewhere once: gctl start ${id} --port <port>   ·   move it: gctl set ${id} port=<port>`),
    );
  }
  if (/node_modules is missing/.test(r.error ?? "")) console.log(c.dim(`  install: gctl install ${id} --wait   (or: gctl start ${id} --install)`));
  if (r.logs?.length) console.log(c.dim(r.logs.slice(-15).map((l) => `  ${l}`).join("\n")));
  process.exitCode = 1;
}

/** start/restart that turns error responses carrying a project into a printable result. */
async function startLike(fn: () => Promise<StartBody>): Promise<StartBody> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError && err.body && typeof err.body === "object" && "project" in err.body) return err.body as StartBody;
    throw err;
  }
}

/** Print progress for slow waits: "waiting 34s: shop listening on 4508". */
function progress(cl: GroundControlClient, ids: string[]): () => void {
  if (!process.stderr.isTTY) return () => undefined;
  const t0 = Date.now();
  const timer = setInterval(async () => {
    const secs = Math.round((Date.now() - t0) / 1000);
    try {
      const { projects } = await cl.projects();
      const waiting = projects.filter((p) => ids.includes(p.id) && p.status !== "running" && p.status !== "crashed" && p.status !== "stopped");
      if (!waiting.length) return;
      const bits = waiting.map((p) => `${p.id} ${c.dim(p.primaryPort ? `listening on ${p.primaryPort}` : p.status)}`);
      process.stderr.write(`\r\x1b[2K${c.dim(`waiting ${secs}s:`)} ${bits.join(c.dim(" · "))}`);
    } catch {
      /* ignore */
    }
  }, 3000);
  return () => {
    clearInterval(timer);
    process.stderr.write("\r\x1b[2K");
  };
}

async function confirm(q: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(`${q} (y/N) `);
  rl.close();
  return /^y/i.test(a.trim());
}

// ---- list & inspect -------------------------------------------------------------

program
  .command("ls")
  .alias("list")
  .description("list projects")
  .option("--running", "only running projects")
  .option("--idle", "only idle projects")
  .option("-g, --group <group>", "only projects in a group")
  .option("-a, --all", "include new, hidden and missing projects")
  .option("--json", "print JSON")
  .action((o: { running?: boolean; idle?: boolean; group?: string; all?: boolean; json?: boolean }) =>
    run(async () => {
      const { projects, totals } = await client().projects({ group: o.group });
      let list = projects;
      if (o.running) list = list.filter((p) => p.status !== "stopped" && p.status !== "crashed");
      if (o.idle) list = list.filter((p) => p.idle);
      if (!o.all) list = list.filter((p) => p.registryStatus === "enabled" || p.status !== "stopped");
      // Group headers only when they have visible children.
      list = list.filter((p) => p.runnable || list.some((x) => x.parentId === p.id));
      if (o.json) return console.log(JSON.stringify(list, null, 2));
      const byParent = new Map<string | null, ProjectView[]>();
      for (const p of list) {
        const key = p.parentId && list.some((x) => x.id === p.parentId) ? p.parentId : null;
        byParent.set(key, [...(byParent.get(key) ?? []), p]);
      }
      const ordered: ProjectView[] = [];
      const walk = (k: string | null) => {
        for (const p of byParent.get(k) ?? []) {
          ordered.push(p);
          walk(p.id);
        }
      };
      // Top level in sections like the dashboard: folders, unfiled, then new / hidden / missing.
      const sectionOf = (p: ProjectView): [number, string] =>
        p.registryStatus === "discovered" ? [3, "New"] : p.registryStatus === "hidden" ? [4, "Hidden"] : p.registryStatus === "missing" ? [5, "Missing"] : p.folder ? [1, p.folder] : [2, "Other projects"];
      const cmpSection = (a: ProjectView, b: ProjectView) => {
        const [ra, na] = sectionOf(a);
        const [rb, nb] = sectionOf(b);
        return ra - rb || na.localeCompare(nb);
      };
      const roots = (byParent.get(null) ?? []).sort((a, b) => cmpSection(a, b) || Number(b.pinned) - Number(a.pinned) || a.id.localeCompare(b.id));
      const sections = new Set(roots.map((r) => sectionOf(r).join(":")));
      const headings = new Map<ProjectView, string>();
      let last = "";
      for (const r of roots) {
        const key = sectionOf(r).join(":");
        if (sections.size > 1 && key !== last) headings.set(r, sectionOf(r)[1]);
        last = key;
      }
      byParent.set(null, roots);
      walk(null);
      const inbox = projects.filter((p) => p.registryStatus === "discovered").length;
      if (!ordered.length) {
        if (o.running) console.log("Nothing is running.");
        else if (o.idle) console.log("No idle projects.");
        else if (!inbox) console.log(`No projects found. See what Ground Control scans with: gctl roots   ·   or add one: gctl add <path>`);
      } else {
        const lines: string[][] = [];
        for (const p of ordered) {
          const h = headings.get(p);
          if (h) lines.push([c.dim(h), "", "", "", "", "", ""]);
          lines.push(projectLine(p));
        }
        console.log(table(lines, ["PROJECT", "STATUS", "PORT", "URL", "RAM", "UP", ""]));
        const extra = [totals.starting ? `${totals.starting} starting` : "", totals.unhealthy ? c.magenta(`${totals.unhealthy} unhealthy`) : ""].filter(Boolean);
        console.log(c.dim(`\n${totals.running} running${extra.length ? ` · ${extra.join(" · ")}` : ""} · ${(totals.mem / 1024 ** 3).toFixed(1)} GB · ${totals.cpu}% CPU`));
      }
      if (inbox && !o.all) {
        console.log(`${c.cyan(`${inbox} new project${inbox === 1 ? "" : "s"}`)} waiting: ${c.dim("gctl ls -a   ·   gctl enable <id>")}`);
      }
    }),
  );

program
  .command("info")
  .description("show everything about a project")
  .argument("[id]")
  .option("--json", "print JSON")
  .action((id: string | undefined, o: { json?: boolean }) =>
    run(async () => {
      const cl = client();
      const [pid] = await resolveIds(cl, id ? [id] : []);
      const p = await cl.project(pid!);
      if (o.json) return console.log(JSON.stringify(p, null, 2));
      const rows: [string, string][] = [
        ["status", `${p.status}${p.error ? c.red(`  ${p.error}`) : ""}`],
        ["url", p.url ?? c.dim("—")],
        ["direct", p.directUrl ?? c.dim("—")],
        ["port", `${p.primaryPort ?? p.assignedPort ?? "—"}${p.pinnedPort ? c.dim(" (pinned)") : ""}${p.ports.length > 1 ? c.dim(`  all: ${p.ports.join(", ")}`) : ""}`],
        ["path", p.path],
        ["package", `${p.packageName} · ${p.framework} · ${p.packageManager}`],
        ["command", `${p.command ?? c.dim("—")}${p.detectedFrom ? c.dim(`  (detected from ${p.detectedFrom})`) : ""}`],
        ...(["npm", "pnpm", "yarn", "bun"].includes(p.packageManager) ? [["node", p.nodeVersion ?? c.dim("—")] as [string, string]] : []),
        ...(p.folder ? [["folder", `${p.folder}${p.pinned ? c.dim(" · pinned") : ""}`] as [string, string]] : []),
        ["groups", p.groups.join(", ") || c.dim("—")],
        ["idle policy", `${p.idlePolicy}${p.autostart ? " · autostart" : ""}`],
      ];
      if (p.mem !== null) rows.push(["usage", `${Math.round(p.mem / 1024 ** 2)} MB · ${p.cpu ?? 0}% CPU · ${p.restarts} restarts`]);
      console.log(table(rows.map(([k, v]) => [c.dim(k), v])));
      for (const w of p.warnings) console.log(`${c.yellow("!")} ${w}`);
      if (p.notes) console.log(`\n${c.dim("notes")}\n${p.notes.replace(/^/gm, "  ")}`);
      if (p.runs.length) {
        console.log(c.dim("\nrecent runs"));
        for (const r of p.runs.slice(0, 5)) {
          const dur = r.stoppedAt ? `${Math.max(1, Math.round((r.stoppedAt - r.startedAt) / 60000))}m` : "running";
          console.log(c.dim(`  ${fmtWhen(r.startedAt)}  ${dur}  ${r.stopReason ?? ""}${r.exitCode !== null ? ` (exit ${r.exitCode})` : ""}`));
        }
      }
    }),
  );

program
  .command("term")
  .alias("terminal")
  .description("open your terminal in a project's folder (settings.terminal picks the app)")
  .argument("[id]")
  .action((id: string | undefined) =>
    run(async () => {
      const cl = client();
      const [pid] = await resolveIds(cl, id ? [id] : []);
      const r = await cl.openTerminal(pid!);
      console.log(c.dim(`opened ${r.terminal} in ${pid}`));
    }),
  );

program
  .command("cd")
  .description("print a project's folder, for a shell function: gcd() { cd \"$(gctl cd \"$1\")\"; }")
  .argument("<id>")
  .action((id: string) =>
    run(async () => {
      const p = await client().project(id);
      console.log(p.path);
    }),
  );

program
  .command("url")
  .description("print a project's URL (for scripts: curl $(gctl url api)/health)")
  .argument("[id]")
  .option("--direct", "print http://127.0.0.1:<port> instead of the *.localhost URL")
  .action((id: string | undefined, o: { direct?: boolean }) =>
    run(async () => {
      const cl = client();
      const [pid] = await resolveIds(cl, id ? [id] : []);
      const p = await cl.project(pid!);
      const u = o.direct ? p.directUrl : p.url;
      if (!u) throw new Error(`${pid} has no URL yet (is it enabled?)`);
      console.log(u);
    }),
  );

program
  .command("check")
  .alias("status")
  .description("is it working? HTTP through its real hostname, warnings and recent errors")
  .argument("[id]")
  .option("--path <path>", "URL path to request")
  .option("--json", "print JSON")
  .action((id: string | undefined, o: { path?: string; json?: boolean }) =>
    run(async () => {
      const cl = client();
      const [pid] = await resolveIds(cl, id ? [id] : []);
      const r = await cl.check(pid!, { path: o.path });
      if (o.json) console.log(JSON.stringify(r, null, 2));
      else {
        if (r.status === "stopped" && !r.error) {
          console.log(`${c.gray("○ stopped")}  ${c.bold(r.id)} ${c.dim(`start it with: gctl start ${r.id}`)}`);
          process.exitCode = 1;
          return;
        }
        console.log(`${r.healthy ? c.green("✓ healthy") : c.red("✗ not healthy")}  ${c.bold(r.id)} ${c.dim(r.status)}`);
        if (r.http) console.log(`  HTTP ${r.http.status ?? "no answer"} ${c.dim(r.http.via)}`);
        if (r.error) console.log(`  ${c.red(r.error)}`);
        for (const w of r.warnings) console.log(`  ${c.yellow("!")} ${w}`);
        if (r.recentErrors.length) {
          console.log(c.dim(`  recent errors:`));
          for (const l of r.recentErrors.slice(-10)) console.log(`    ${l}`);
        }
      }
      if (!r.healthy) process.exitCode = 1;
    }),
  );

// ---- lifecycle ------------------------------------------------------------------

program
  .command("start")
  .description("start projects (default: the one in the current directory)")
  .argument("[ids...]")
  .option("-w, --wait", "wait until ready", false)
  .option("--port <port>", "use this port for this run only", intArg("--port", 1024, 65535))
  .option("--install", "install dependencies first if node_modules is missing")
  .option("--timeout <sec>", "how long --wait waits", intArg("--timeout", 1, 600), 90)
  .option("--json", "print JSON results")
  .action((args: string[], o: { wait?: boolean; port?: number; install?: boolean; timeout: number; json?: boolean }) =>
    run(async () => {
      const cl = client();
      const ids = await resolveIds(cl, args);
      if (o.port && ids.length > 1) throw new UsageError("--port only works with a single project");
      const done = o.wait ? progress(cl, ids) : () => undefined;
      const results = await Promise.all(
        ids.map(async (id) => {
          try {
            if (o.install) {
              const p = await cl.project(id);
              if (p.needsInstall) await installAndWait(cl, id, true);
            }
            return { id, r: await startLike(() => cl.start(id, { waitUntilReady: o.wait, timeoutSec: o.timeout, ...(o.port ? { port: o.port } : {}) })) };
          } catch (err) {
            return { id, err: err as Error };
          }
        }),
      );
      done();
      if (o.json) {
        console.log(JSON.stringify(results.map((x) => (x.err ? { id: x.id, ok: false, error: x.err.message } : { id: x.id, ...x.r })), null, 2));
        if (results.some((x) => x.err || !x.r?.ok)) process.exitCode = 1;
        return;
      }
      for (const x of results) {
        if (x.err) {
          process.exitCode = 1;
          console.log(`${c.red("✗")} ${c.bold(x.id)}: ${x.err.message}${x.err instanceof ApiError && x.err.status === 404 ? await didYouMean(x.id) : ""}`);
        } else if (x.r) printStart(x.id, x.r);
      }
    }),
  );

program
  .command("stop")
  .description("stop projects")
  .argument("[ids...]")
  .option("--json", "print JSON results")
  .action((args: string[], o: { json?: boolean }) =>
    run(async () => {
      const cl = client();
      const out: unknown[] = [];
      await each(await resolveIds(cl, args), async (id) => {
        await cl.stop(id);
        if (o.json) out.push({ id, ok: true });
        else console.log(`${c.gray("■")} ${c.bold(id)} stopped`);
      });
      if (o.json) console.log(JSON.stringify(out, null, 2));
    }),
  );

program
  .command("restart")
  .description("restart projects")
  .argument("[ids...]")
  .option("-w, --wait", "wait until ready", false)
  .option("--json", "print JSON results")
  .action((args: string[], o: { wait?: boolean; json?: boolean }) =>
    run(async () => {
      const cl = client();
      const ids = await resolveIds(cl, args);
      const done = o.wait ? progress(cl, ids) : () => undefined;
      const results: { id: string; r?: StartBody; err?: Error }[] = await Promise.all(
        ids.map((id) =>
          startLike(() => cl.restart(id, { waitUntilReady: o.wait })).then(
            (r) => ({ id, r }),
            (err: Error) => ({ id, err }),
          ),
        ),
      );
      done();
      if (o.json) {
        console.log(JSON.stringify(results.map((x) => (x.err ? { id: x.id, ok: false, error: x.err.message } : { id: x.id, ...x.r })), null, 2));
        return;
      }
      for (const x of results) {
        if (x.err) {
          process.exitCode = 1;
          console.log(`${c.red("✗")} ${c.bold(x.id)}: ${x.err.message}`);
        } else if (x.r) printStart(x.id, x.r);
      }
    }),
  );

program
  .command("open")
  .description("open a project's URL in the browser")
  .argument("[id]")
  .action((id?: string) =>
    run(async () => {
      const cl = client();
      const [pid] = await resolveIds(cl, id ? [id] : []);
      const p = await cl.project(pid!);
      if (!p.url) throw new Error(`${pid} has no URL (is it enabled?)`);
      if (p.status === "stopped") console.log(c.dim(`${pid} is stopped; opening its URL will start it.`));
      openUrl(p.url);
      console.log(c.blue(p.url));
    }),
  );

program
  .command("here")
  .description("start the project in the current directory and open it")
  .option("--no-open", "don't open the browser")
  .option("-y, --yes", "add the folder to Ground Control without asking if it isn't known")
  .action((o: { open: boolean; yes?: boolean }) =>
    run(async () => {
      const cl = client();
      const cwd = fs.realpathSync(".");
      let p: ProjectView | null = null;
      try {
        p = await cl.findByPath(cwd);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err;
        await cl.scan();
        p = await cl.findByPath(cwd).catch(() => null);
      }
      if (!p) {
        const pkg = path.join(cwd, "package.json");
        if (!fs.existsSync(pkg)) throw new UsageError(`no package.json in ${cwd}`);
        const scripts = Object.keys((JSON.parse(fs.readFileSync(pkg, "utf8")) as { scripts?: object }).scripts ?? {});
        if (!scripts.some((s) => ["dev", "start:dev", "serve", "start"].includes(s))) {
          throw new UsageError(`${path.basename(cwd)} has no dev script${scripts.length ? ` (scripts: ${scripts.join(", ")})` : ""}`);
        }
        if (!o.yes && !(await confirm(`${cwd} isn't a Ground Control project yet. Add it?`))) {
          console.log(c.dim("add it later with: gctl add"));
          return;
        }
        p = await cl.add(cwd);
        console.log(`${c.cyan("+")} added ${c.bold(p.id)} ${c.dim(`(port ${p.assignedPort})`)}`);
      }
      // A monorepo root with nothing of its own to run: start its apps.
      const root = p;
      const targets = root.runnable ? [root] : (await cl.projects()).projects.filter((x) => x.parentId === root.id && x.runnable);
      if (!targets.length) {
        const scripts = Object.keys(root.scripts);
        throw new UsageError(`${root.id} has no dev script${scripts.length ? ` (scripts: ${scripts.join(", ")})` : ""} and no runnable packages`);
      }
      if (!root.runnable) console.log(c.dim(`${root.id} is a monorepo; starting ${targets.map((t) => t.id).join(", ")}…`));
      const done = progress(cl, targets.map((t) => t.id));
      const results = await Promise.all(targets.map((t) => startLike(() => cl.start(t.id, { waitUntilReady: true }))));
      done();
      results.forEach((r, i) => printStart(targets[i]!.id, r));
      if (o.open) for (const r of results) if (r.ok && r.project.url) openUrl(r.project.url);
    }),
  );

program
  .command("add")
  .description("add a folder outside your scan roots as a project")
  .argument("[path]", "project folder", ".")
  .option("--id <id>", "choose the project id")
  .action((p: string, o: { id?: string }) =>
    run(async () => {
      const v = await client().add(fs.realpathSync(p), o.id);
      console.log(`${c.green("✓")} ${c.bold(v.id)} → ${c.blue(v.url ?? "")} ${c.dim(`(port ${v.assignedPort})`)}`);
    }),
  );

// ---- logs -----------------------------------------------------------------------------

program
  .command("logs")
  .description("show a project's logs")
  .argument("[id]")
  .option("-f, --follow", "stream new lines (reconnects if core restarts)")
  .option("-n, --lines <n>", "number of lines", intArg("--lines", 1, 5000), 200)
  .option("--err", "stderr only")
  .option("--errors", "only stderr and error-looking lines")
  .option("--grep <regex>", "only lines matching a regex (case-insensitive)")
  .option("--until <regex>", "follow until a line matches, then exit 0 (exit 1 on --timeout)")
  .option("--timeout <sec>", "with --until: give up after this many seconds", intArg("--timeout", 1, 3600), 60)
  .option("--json", "print JSON lines {ts, stream, line}")
  .action(
    (
      id: string | undefined,
      o: { follow?: boolean; lines: number; err?: boolean; errors?: boolean; grep?: string; until?: string; timeout: number; json?: boolean },
    ) =>
      run(async () => {
        const cl = client();
        const [pid] = await resolveIds(cl, id ? [id] : []);
        const plain = !process.stdout.isTTY || Boolean(process.env.NO_COLOR) || Boolean(o.json);
        let grep: RegExp | null = null;
        let until: RegExp | null = null;
        try {
          grep = o.grep ? new RegExp(o.grep, "i") : null;
          until = o.until ? new RegExp(o.until, "i") : null;
        } catch (e) {
          throw new UsageError(`invalid regex: ${(e as Error).message}`);
        }
        const stream = o.err ? "err" : "both";
        const show = (e: LogEntry) => {
          if (o.err && e.stream !== "err") return;
          if (grep && !grep.test(stripAnsi(e.line))) return;
          if (o.json) console.log(JSON.stringify({ ...e, line: stripAnsi(e.line) }));
          else console.log(plain ? stripAnsi(e.line) : e.line);
        };

        // History: timestamped entries (from memory) so following resumes without gaps or repeats.
        const { entries } = await cl.logEntries(pid!, { lines: o.lines, stream, errors: o.errors, grep: o.grep });
        let cursor = entries.at(-1)?.ts ?? Date.now();
        if (!until) {
          if (entries.length) for (const e of entries) show(e);
          else {
            // Nothing in memory (e.g. core restarted): fall back to the log files.
            const { lines } = await cl.logs(pid!, { lines: o.lines, stream, errors: o.errors, grep: o.grep });
            for (const l of lines) console.log(plain ? stripAnsi(l) : l);
          }
        }
        if (!o.follow && !until) return;

        const deadline = until ? Date.now() + o.timeout * 1000 : Infinity;
        process.on("SIGINT", () => process.exit(130));
        for (;;) {
          const outcome = await new Promise<"matched" | "closed" | "timeout">((resolve) => {
            const ws = new WebSocket(cl.wsUrl());
            const timer = until ? setTimeout(() => (ws.close(), resolve("timeout")), Math.max(0, deadline - Date.now())) : null;
            ws.on("open", () => ws.send(JSON.stringify({ subscribe: [`logs:${pid}`] })));
            ws.on("message", (raw) => {
              const msg = JSON.parse(String(raw)) as WsServerMessage;
              if (msg.type !== "logs") return;
              for (const l of msg.lines as LogLine[]) {
                if (l.ts < cursor) continue; // already printed with the history
                cursor = l.ts;
                if (o.errors && l.stream !== "err" && !/error|exception|fatal|failed/i.test(l.line)) continue;
                show({ ts: l.ts, stream: l.stream, line: l.line });
                if (until && until.test(stripAnsi(l.line))) {
                  if (timer) clearTimeout(timer);
                  ws.close();
                  resolve("matched");
                  return;
                }
              }
            });
            ws.on("close", () => resolve("closed"));
            ws.on("error", () => undefined);
          });
          if (outcome === "matched") return;
          if (outcome === "timeout") {
            console.error(c.red(`no line matched /${o.until}/ within ${o.timeout}s`));
            process.exitCode = 1;
            return;
          }
          console.error(c.dim("connection to core lost; reconnecting…"));
          await new Promise((r) => setTimeout(r, 1500));
        }
      }),
  );

// ---- profiles, groups, bulk ---------------------------------------------------------------

async function listProfiles(cl: GroundControlClient, json = false): Promise<void> {
  const { profiles } = await cl.profiles();
  if (json) return console.log(JSON.stringify(profiles, null, 2));
  if (!profiles.length) return console.log("No profiles. Add some under `profiles:` in config.yaml.");
  console.log(
    table(
      profiles.map((p) => [
        p.active ? c.green(`● ${p.name}`) : `  ${p.name}`,
        p.exclusive ? "exclusive" : "",
        p.members.join(", ") || c.yellow(`no enabled members (${[...p.projects, ...p.groups.map((g) => `#${g}`)].join(", ")})`),
      ]),
      ["PROFILE", "", "MEMBERS"],
    ),
  );
}

program
  .command("up")
  .description("activate a profile (starts its projects); with no name, list profiles")
  .argument("[profile]")
  .action((name?: string) =>
    run(async () => {
      const cl = client();
      if (!name) return listProfiles(cl);
      const { profiles } = await cl.profiles();
      const prof = profiles.find((p) => p.name === name);
      if (!prof) throw new UsageError(`no profile "${name}"${profiles.length ? `; profiles: ${profiles.map((p) => p.name).join(", ")}` : ""}`);
      if (!prof.members.length) {
        throw new UsageError(
          `profile "${name}" has no enabled members yet (projects: ${prof.projects.join(", ") || "—"}, groups: ${prof.groups.join(", ") || "—"}). Enable them first.`,
        );
      }
      const r = await cl.activateProfile(name);
      console.log(`${c.green("✓")} profile ${c.bold(name)} active`);
      if (r.stopped.length) console.log(c.dim(`  stopped: ${r.stopped.join(", ")}`));
      if (r.started.length) console.log(c.dim(`  starting: ${r.started.join(", ")}`));
    }),
  );

program
  .command("down")
  .description("stop projects: --all, --idle, or a group with -g")
  .option("--all", "stop everything")
  .option("--idle", "stop idle projects")
  .option("-g, --group <group>", "stop a group")
  .action((o: { all?: boolean; idle?: boolean; group?: string }) =>
    run(async () => {
      const cl = client();
      let stopped: string[];
      if (o.group) {
        const { groups } = await cl.request<{ groups: { name: string }[] }>("GET", "/groups");
        if (!groups.some((g) => g.name === o.group)) {
          throw new UsageError(`no group "${o.group}"${groups.length ? `; groups: ${groups.map((g) => g.name).join(", ")}` : ""}`);
        }
        stopped = (await cl.groupAction(o.group, "stop")).projects;
      } else if (o.idle) stopped = (await cl.stopIdle()).stopped;
      else if (o.all) {
        stopped = (await cl.stopAll()).stopped;
        await cl.deactivateProfile();
      } else throw new UsageError("say what to stop: --all, --idle or -g <group>");
      console.log(stopped.length ? `stopped ${stopped.join(", ")}` : "nothing was running");
    }),
  );

program
  .command("enable")
  .description("enable new projects (assigns a port and URL)")
  .argument("<ids...>")
  .action((args: string[]) =>
    run(() =>
      each(args, async (id) => {
        const p = await client().enable(id);
        console.log(`${c.green("✓")} ${c.bold(id)} enabled → ${c.blue(p.url ?? "")} ${c.dim(`(port ${p.assignedPort})`)}`);
      }),
    ),
  );

const folder = program
  .command("folder")
  .description("organise projects into dashboard folders: gctl folder <name> <ids...>")
  .argument("[name]", "folder to move projects into (omit to list folders)")
  .argument("[ids...]", "projects to move (default: the one in this directory)")
  .option("--none", "take the projects out of their folder")
  .action((name: string | undefined, ids: string[], o: { none?: boolean }) =>
    run(async () => {
      const cl = client();
      if (!name && !o.none) {
        const { projects } = await cl.projects();
        const byFolder = new Map<string, string[]>();
        for (const p of projects) if (p.folder && !p.parentId) byFolder.set(p.folder, [...(byFolder.get(p.folder) ?? []), p.id]);
        if (!byFolder.size) return console.log(c.dim("No folders yet. Create one with: gctl folder <name> <ids...>"));
        for (const [f, list] of [...byFolder].sort(([a], [b]) => a.localeCompare(b))) console.log(`${c.bold(f)} ${c.dim(`(${list.length})`)}  ${list.join(", ")}`);
        return;
      }
      // With --none every positional is a project id.
      const targets = await resolveIds(cl, o.none ? [...(name ? [name] : []), ...ids] : ids);
      const r = await cl.moveToFolder(targets, o.none ? null : name!);
      console.log(`${c.green("✓")} ${r.projects.map((p) => p.id).join(", ")} ${o.none ? "unfiled" : `→ ${c.bold(name!)}`}`);
    }),
  );
folder
  .command("rename")
  .description("rename a folder (an existing name merges them)")
  .argument("<from>")
  .argument("<to>")
  .action((from: string, to: string) =>
    run(async () => {
      const r = await client().renameFolder(from, to);
      console.log(`${c.green("✓")} ${from} → ${c.bold(to)} ${c.dim(`(${r.projects.length} projects)`)}`);
    }),
  );
folder
  .command("rm")
  .alias("delete")
  .description("delete a folder (its projects stay, unfiled)")
  .argument("<name>")
  .action((name: string) =>
    run(async () => {
      const r = await client().renameFolder(name, null);
      console.log(`${c.green("✓")} deleted ${name} ${c.dim(`(${r.projects.length} projects unfiled)`)}`);
    }),
  );

program
  .command("hide")
  .description("hide projects from lists (they stay hidden after rescans)")
  .argument("<ids...>")
  .action((args: string[]) =>
    run(() =>
      each(args, async (id) => {
        await client().hide(id);
        console.log(`${c.gray("◌")} ${c.bold(id)} hidden ${c.dim(`(undo: gctl unhide ${id})`)}`);
      }),
    ),
  );

program
  .command("unhide")
  .description("show hidden projects again (and enable them)")
  .argument("<ids...>")
  .action((args: string[]) =>
    run(() =>
      each(args, async (id) => {
        const p = await client().enable(id);
        console.log(`${c.green("✓")} ${c.bold(id)} visible again → ${c.blue(p.url ?? "")}`);
      }),
    ),
  );

program
  .command("rename")
  .description("change a project's id (and so its URL); the project must be stopped")
  .argument("<id>")
  .argument("<new-id>")
  .action((id: string, to: string) =>
    run(async () => {
      const p = await client().rename(id, to);
      console.log(`${c.green("✓")} ${c.bold(id)} → ${c.bold(p.id)} ${c.blue(p.url ?? "")}`);
    }),
  );

/** Keys `gctl set` may change. Commands and env stay in the dashboard/config (they decide what runs). */
const SETTABLE: Record<string, "bool" | "int" | "list" | "string" | "idle"> = {
  port: "int",
  preserveHost: "bool",
  portFlag: "bool",
  autostart: "bool",
  agentProtected: "bool",
  idlePolicy: "idle",
  groups: "list",
  aliases: "list",
  dependsOn: "list",
  script: "string",
  healthPath: "string",
  readyPattern: "string",
  memoryRestartMB: "int",
};

program
  .command("set")
  .description(
    `change project settings in config.yaml, e.g. gctl set api preserveHost=false port=4600 groups=+work\nkeys: ${Object.keys(SETTABLE).join(", ")} ("key=" clears; lists accept +x / -x)`,
  )
  .argument("<id>")
  .argument("<key=value...>")
  .action((id: string, pairs: string[]) =>
    run(async () => {
      const cl = client();
      const current = await cl.project(id);
      const patch: Record<string, unknown> = {};
      for (const pair of pairs) {
        const eq = pair.indexOf("=");
        if (eq < 1) throw new UsageError(`expected key=value, got "${pair}"`);
        const key = pair.slice(0, eq);
        const raw = pair.slice(eq + 1);
        const kind = SETTABLE[key];
        if (!kind) {
          if (key === "command" || key === "env") {
            throw new UsageError(`${key} decides what runs on your machine; change it in the dashboard (with confirmation) or in config.yaml`);
          }
          throw new UsageError(`unknown key "${key}"; settable: ${Object.keys(SETTABLE).join(", ")}`);
        }
        if (raw === "") {
          patch[key] = null;
          continue;
        }
        if (kind === "bool") {
          if (!/^(true|false|yes|no|on|off)$/i.test(raw)) throw new UsageError(`${key} must be true or false`);
          patch[key] = /^(true|yes|on)$/i.test(raw);
        } else if (kind === "int") {
          const n = Number(raw);
          if (!Number.isInteger(n)) throw new UsageError(`${key} must be an integer`);
          patch[key] = n;
        } else if (kind === "idle") {
          if (!["notify", "stop", "never"].includes(raw)) throw new UsageError("idlePolicy must be notify, stop or never");
          patch[key] = raw;
        } else if (kind === "list") {
          const existing = ((current as unknown as Record<string, unknown>)[key] as string[] | undefined) ?? [];
          const items = raw.replace(/^[+-]/, "").split(",").map((s) => s.trim()).filter(Boolean);
          if (raw.startsWith("+")) patch[key] = [...new Set([...existing, ...items])];
          else if (raw.startsWith("-")) patch[key] = existing.filter((x) => !items.includes(x));
          else patch[key] = items;
        } else patch[key] = raw;
      }
      await cl.update(id, patch);
      console.log(`${c.green("✓")} ${c.bold(id)}: ${Object.entries(patch).map(([k, v]) => `${k}=${v === null ? "(cleared)" : JSON.stringify(v)}`).join(" ")}`);
      if (current.status === "running" && ["port", "preserveHost", "portFlag", "script"].some((k) => k in patch)) {
        console.log(c.dim(`  restart to apply: gctl restart ${id}`));
      }
    }),
  );

async function installAndWait(cl: GroundControlClient, id: string, quiet = false): Promise<void> {
  const t0 = Date.now();
  await cl.install(id);
  if (!quiet) console.log(c.dim(`installing dependencies for ${id}…`));
  let cursor = t0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 700));
    if (!quiet) {
      const { entries } = await cl.logEntries(id, { sinceMs: cursor, lines: 500 });
      for (const e of entries) {
        if (e.ts > cursor) console.log(process.stdout.isTTY ? e.line : stripAnsi(e.line));
        cursor = Math.max(cursor, e.ts);
      }
    }
    const { events } = await cl.events({ projectId: id, since: t0 - 1, limit: 20 });
    const fin = events.find((e) => e.type === "install_done" || e.type === "install_failed");
    if (fin) {
      if (fin.type === "install_failed") throw new Error(`install failed (exit code ${String(fin.payload?.exitCode ?? "?")})`);
      if (!quiet) console.log(`${c.green("✓")} dependencies installed`);
      return;
    }
  }
}

program
  .command("install")
  .description("install a project's dependencies (<pm> install)")
  .argument("[id]")
  .option("-w, --wait", "stream the output and wait; the exit code reflects success")
  .action((id: string | undefined, o: { wait?: boolean }) =>
    run(async () => {
      const cl = client();
      const [pid] = await resolveIds(cl, id ? [id] : []);
      if (o.wait) return installAndWait(cl, pid!);
      await cl.install(pid!);
      console.log(`installing… follow with ${c.cyan(`gctl logs ${pid} -f`)} (or use --wait)`);
    }),
  );

program
  .command("scan")
  .description("rescan for projects now")
  .option("--json", "print JSON")
  .action((o: { json?: boolean }) =>
    run(async () => {
      const r = await client().scan();
      if (o.json) return console.log(JSON.stringify(r, null, 2));
      console.log(`added: ${r.added.join(", ") || "none"} · missing: ${r.missing.join(", ") || "none"}`);
      if (r.added.length) console.log(c.dim(`enable with: gctl enable ${r.added.join(" ")}`));
    }),
  );

const roots = program
  .command("roots")
  .description("list the folders Ground Control scans, and suggest others that hold projects")
  .option("--json", "print JSON")
  .action((o: { json?: boolean }) =>
    run(async () => {
      const r = await client().scanRoots();
      if (o.json) return console.log(JSON.stringify(r, null, 2));
      console.log(c.bold("Scanning"));
      for (const x of r.roots) console.log(`  ${x.exists ? c.green("✓") : c.yellow("!")} ${x.path}${x.exists ? "" : c.dim(" (missing)")}`);
      if (r.suggestions.length) {
        console.log(c.bold("\nNot scanned, but they look like they hold projects"));
        for (const s of r.suggestions)
          console.log(`  ${c.cyan("+")} ${s.path} ${c.dim(`(${s.projects} projects: ${s.examples.join(", ")}${s.projects > s.examples.length ? ", …" : ""})`)}`);
        console.log(c.dim(`\nadd one with: gctl roots add ${JSON.stringify(r.suggestions[0]!.path)}`));
      }
    }),
  );
roots
  .command("add")
  .description("scan another folder for projects")
  .argument("<dir>")
  .action((dir: string) =>
    run(async () => {
      const r = await client().addScanRoot(fs.existsSync(dir) ? fs.realpathSync(dir) : dir);
      console.log(`${c.green("✓")} now scanning ${r.roots.join(", ")}`);
      if (r.pending) {
        console.log(c.yellow("still scanning…") + c.dim(" macOS may be asking whether Ground Control (node) can access this folder; allow it."));
        console.log(c.dim("new projects will appear in: gctl ls -a"));
      } else if (r.found.length) {
        console.log(`found ${r.found.length} new project${r.found.length === 1 ? "" : "s"}: ${r.found.join(", ")}`);
        console.log(c.dim(`enable with: gctl enable <id>   ·   see them: gctl ls -a`));
      } else console.log(c.dim("no new projects found there"));
    }),
  );
roots
  .command("rm")
  .alias("remove")
  .description("stop scanning a folder (its projects show as missing)")
  .argument("<dir>")
  .action((dir: string) =>
    run(async () => {
      const r = await client().removeScanRoot(dir);
      console.log(`${c.green("✓")} now scanning ${r.roots.join(", ") || c.dim("nothing")}`);
    }),
  );

program
  .command("ports")
  .description("list listening TCP ports (optionally just one)")
  .argument("[port]", "only this port", intArg("port", 1, 65535))
  .option("--managed", "only ports owned by Ground Control projects")
  .option("--json", "print JSON")
  .action((port: number | undefined, o: { managed?: boolean; json?: boolean }) =>
    run(async () => {
      let { ports } = await client().ports();
      if (port) ports = ports.filter((p) => p.port === port);
      if (o.managed) ports = ports.filter((p) => p.projectId);
      if (o.json) return console.log(JSON.stringify(ports, null, 2));
      if (!ports.length) return console.log(port ? `nothing is listening on ${port}` : "no listening ports");
      console.log(
        table(
          ports.map((p) => [
            String(p.port),
            p.address,
            String(p.pid),
            p.command,
            p.projectId
              ? c.green(p.projectId)
              : p.kind === "groundcontrol-core"
                ? c.cyan("gctl core")
                : p.kind === "groundcontrol-proxy"
                  ? c.cyan("groundcontrol proxy")
                  : p.kind === "system"
                    ? c.dim("system")
                    : c.dim("—"),
            c.dim(p.cwd ?? ""),
          ]),
          ["PORT", "ADDR", "PID", "COMMAND", "PROJECT", "CWD"],
        ),
      );
    }),
  );

program
  .command("kill")
  .description("kill the (non-Ground Control) process listening on a port")
  .argument("<port>", "port", intArg("port", 1, 65535))
  .action((port: number) =>
    run(async () => {
      const cl = client();
      const { ports } = await cl.ports();
      const holder = ports.find((p) => p.port === port);
      if (!holder) throw new Error(`nothing is listening on ${port}`);
      await cl.killPort(port, holder.pid);
      console.log(`killed ${holder.command} (PID ${holder.pid})`);
    }),
  );

program
  .command("profiles")
  .description("list profiles")
  .option("--json", "print JSON")
  .action((o: { json?: boolean }) => run(() => listProfiles(client(), o.json)));

program
  .command("events")
  .description("show recent events (starts, stops, crashes, agent actions)")
  .argument("[id]")
  .option("-n, --lines <n>", "how many", intArg("--lines", 1, 1000), 30)
  .option("--json", "print JSON")
  .action((id: string | undefined, o: { lines: number; json?: boolean }) =>
    run(async () => {
      const { events } = await client().events({ projectId: id, limit: o.lines });
      if (o.json) return console.log(JSON.stringify(events, null, 2));
      for (const e of events.reverse()) {
        const detail = e.payload
          ? Object.entries(e.payload)
              .filter(([, v]) => v !== null && v !== "" && !(Array.isArray(v) && v.length === 0))
              .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") : typeof v === "object" ? JSON.stringify(v) : String(v)}`)
              .join(" ")
          : "";
        console.log(
          `${c.dim(fmtWhen(e.ts).padEnd(15))}  ${(e.projectId ?? "—").padEnd(18)} ${e.type.replace(/_/g, " ").padEnd(16)} ${c.dim(e.source.padEnd(4))} ${c.dim(detail.length > 90 ? `${detail.slice(0, 89)}…` : detail)}`,
        );
      }
    }),
  );

// ---- setup & system ---------------------------------------------------------------------

program
  .command("setup")
  .description("first-run setup wizard (safe to re-run: it fixes what's missing)")
  .option("-y, --yes", "accept the defaults without prompting")
  .option("--roots <dirs>", "comma-separated folders to scan (skips the folder picker)")
  .option("--no-trust", "don't offer to trust the local HTTPS certificate")
  .option("--no-open", "don't open the dashboard at the end")
  .option("--no-service", "run core as a background process instead of a login service")
  .action((o: { yes?: boolean; roots?: string; trust: boolean; open: boolean; service: boolean }) => run(() => setup(o)));
program
  .command("doctor")
  .description("check that everything is healthy; every problem comes with its fix (exit 1 if something is broken)")
  .option("--json", "print JSON")
  .action((o: { json?: boolean }) =>
    run(async () => {
      if (!(await doctor(o))) process.exitCode = 1;
    }),
  );
program
  .command("uninstall")
  .description("stop everything Ground Control runs and remove its login service and command links (project folders are never touched)")
  .option("--purge", "also untrust and delete the HTTPS certificate and delete config, history and logs")
  .option("-y, --yes", "don't ask")
  .action((o: { purge?: boolean; yes?: boolean }) => run(() => uninstall(o)));
program.command("trust").description("trust the local CA so https://*.localhost loads without warnings (macOS asks for approval)").action(() => run(trust));
program
  .command("untrust")
  .description("stop trusting the local CA (and with --delete-ca, delete it)")
  .option("--delete-ca", "also delete the CA's files; a new, untrusted one is created on the next start")
  .action((o: { deleteCa?: boolean }) => run(() => untrust(o)));

program
  .command("mcp-config")
  .description("print the MCP server config for AI agents (JSON on stdout)")
  .action(() => {
    const env: Record<string, string> = {};
    for (const k of ["GROUNDCONTROL_CONFIG_DIR", "GROUNDCONTROL_API_PORT", "XDG_CONFIG_HOME"]) if (process.env[k]) env[k] = process.env[k]!;
    const server = { command: stableNode(), args: [bundled().mcp], ...(Object.keys(env).length ? { env } : {}) };
    console.log(JSON.stringify({ mcpServers: { groundcontrol: server } }, null, 2));
    console.error(c.dim(`\nClaude Code: claude mcp add groundcontrol -- groundcontrol-mcp`));
  });

const core = program.command("core").description("manage the Ground Control daemon (dev servers keep running across core restarts)");
core
  .command("start")
  .description("start groundcontrol-core (installs the login service: LaunchAgent on macOS, systemd --user on Linux)")
  .action(() =>
    run(async () => {
      const h = await coreStart();
      const st = serviceStatus();
      if (!h) throw new Error("core didn't answer within 30s; see `gctl core logs`");
      console.log(`${c.green("✓")} groundcontrol-core running (pid ${h.pid}, ${st.mode}${st.atLogin ? ", starts at login" : ""})`);
    }),
  );
core
  .command("stop")
  .description("stop groundcontrol-core (dev servers keep running)")
  .option("--all", "also stop every dev server and Caddy")
  .action((o: { all?: boolean }) =>
    run(async () => {
      const stopped = await coreStop();
      console.log(stopped ? "groundcontrol-core stopped" : "groundcontrol-core was not running");
      if (o.all) {
        const names = await stopAllRecorded(resolvePaths().supervisorDir);
        console.log(names.length ? `stopped ${names.join(", ")}` : "no managed processes were running");
      }
    }),
  );
core
  .command("restart")
  .description("restart groundcontrol-core (dev servers keep running and are re-adopted)")
  .action(() =>
    run(async () => {
      const h = await coreRestart();
      if (!h) throw new Error("core didn't come back within 30s; see `gctl core logs`");
      console.log(`${c.green("✓")} groundcontrol-core restarted (pid ${h.pid})`);
    }),
  );
core
  .command("status")
  .description("show how core is run and whether it is up")
  .option("--json", "print JSON")
  .action((o: { json?: boolean }) =>
    run(async () => {
      const st = serviceStatus();
      const h = await health(1500);
      if (o.json) return console.log(JSON.stringify({ ...st, api: h ? { ok: h.ok, pid: h.pid, version: h.version } : null }, null, 2));
      console.log(`mode:      ${st.mode}${st.mode === "pidfile" ? "" : st.installed ? ` (${st.file})` : c.yellow(" (not installed)")}`);
      console.log(`at login:  ${st.atLogin ? "yes" : "no"}`);
      console.log(`process:   ${st.running ? c.green(`running, pid ${st.pid}`) : c.red("not running")}`);
      console.log(`API:       ${h ? c.green(`answering (v${h.version}, pid ${h.pid})`) : c.red(`not answering at ${connectInfo().baseUrl}`)}`);
      if (!st.running) process.exitCode = 1;
    }),
  );
core
  .command("logs")
  .description("show groundcontrol-core's log")
  .option("-f, --follow", "keep printing new lines")
  .option("-n, --lines <n>", "lines to show", intArg("lines", 1, 100_000), 100)
  .action((o: { follow?: boolean; lines: number }) => run(() => coreLogs(o)));
core
  .command("uninstall")
  .description("remove the login service and stop core (dev servers keep running)")
  .action(() =>
    run(async () => {
      const file = await serviceUninstall();
      console.log(file ? `removed ${file}` : "no login service was installed");
    }),
  );

program
  .command("migrate-pm2")
  .description("move a PM2-based Devdock install out of PM2 (leaves your other PM2 processes alone)")
  .action(() =>
    run(async () => {
      await migratePm2();
    }),
  );

program
  .command("migrate-devdock")
  .description("move a Devdock install (Ground Control's earlier name) to Ground Control: stops it, moves its config, state and HTTPS CA, starts the new service and the projects that were running")
  .action(() =>
    run(async () => {
      await migrateDevdock();
    }),
  );

program
  .command("dashboard")
  .alias("ui")
  .description("open the dashboard")
  .action(() =>
    run(async () => {
      const h = await client().health();
      openUrl(h.dashboardUrl);
      console.log(c.blue(h.dashboardUrl));
    }),
  );

await program.parseAsync();
