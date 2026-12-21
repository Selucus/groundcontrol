#!/usr/bin/env node
// Writes src-tauri/THIRD_PARTY_LICENSES.md: the licence notices of every Rust crate compiled
// into the tray app. tauri.conf.json bundles it as a resource (Contents/Resources in the .app).
//
//   node scripts/third-party-licenses.mjs [--target <triple>]...
//
// Crates come from `cargo metadata --locked --filter-platform <triple>`, walking only normal
// (non-dev, non-build) dependencies from the tray crate. The default targets are the two the
// release builds (universal-apple-darwin = aarch64 + x86_64); pass --target to override.
// Cargo downloads the crate sources for `cargo metadata`, so the licence files are on disk.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const crateDir = path.resolve(here, "../src-tauri");
const outFile = path.join(crateDir, "THIRD_PARTY_LICENSES.md");

const targets = [];
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === "--target") targets.push(process.argv[++i]);
  else if (a.startsWith("--target=")) targets.push(a.slice("--target=".length));
  else throw new Error(`unknown argument: ${a}`);
}
if (!targets.length) targets.push("universal-apple-darwin");
const triples = [...new Set(targets.flatMap((t) => (t === "universal-apple-darwin" ? ["aarch64-apple-darwin", "x86_64-apple-darwin"] : [t])))];

const cargo = process.env.CARGO ?? "cargo";
const packages = new Map(); // id -> cargo metadata package
const shipped = new Set(); // ids reachable through normal deps on any target
let rootId;
for (const triple of triples) {
  const meta = JSON.parse(
    execFileSync(cargo, ["metadata", "--format-version", "1", "--locked", "--filter-platform", triple], {
      cwd: crateDir,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
  for (const p of meta.packages) packages.set(p.id, p);
  rootId = meta.resolve.root;
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const queue = [rootId];
  const seen = new Set(queue);
  while (queue.length) {
    for (const dep of nodes.get(queue.shift()).deps) {
      if (seen.has(dep.pkg) || !dep.dep_kinds.some((k) => k.kind === null)) continue;
      seen.add(dep.pkg);
      queue.push(dep.pkg);
    }
  }
  for (const id of seen) if (id !== rootId) shipped.add(id);
}

const LICENCE_FILE = /^(licen[cs]e|copying|notice)/i;
const missing = [];
const crates = [...shipped]
  .map((id) => packages.get(id))
  .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version, undefined, { numeric: true }));

const sections = crates.map((p) => {
  const dir = path.dirname(p.manifest_path);
  const files = new Set(
    fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && LICENCE_FILE.test(e.name))
      .map((e) => path.join(dir, e.name)),
  );
  if (p.license_file) {
    const f = path.resolve(dir, p.license_file);
    if (fs.existsSync(f)) files.add(f);
  }
  const licence = p.license ?? (p.license_file ? `see ${p.license_file}` : "unknown");
  const repo = p.repository ?? p.homepage ?? null;
  const cratesIo = `https://crates.io/crates/${p.name}/${p.version}`;
  let s = `## ${p.name}@${p.version}\n\n`;
  s += `- License: ${licence}\n`;
  s += `- Repository: ${repo ?? "none listed"}\n`;
  if (/\bMPL-2\.0\b/.test(licence)) {
    s += `- Source code: this crate is licensed under the Mozilla Public License 2.0. Its source code is available at ${repo ? `${repo} and ` : ""}${cratesIo}\n`;
  }
  s += "\n";
  if (!files.size) {
    missing.push(`${p.name}@${p.version} (${licence})`);
    const ids = [...new Set(licence.match(/[A-Za-z0-9.+-]+/g).filter((t) => !/^(AND|OR|WITH)$/.test(t)))];
    s += `No licence file is included in the published crate. It is licensed under ${licence}; see ${repo ?? cratesIo}. ` +
      `Licence texts: ${ids.map((id) => `https://spdx.org/licenses/${id}.html`).join(", ")}\n`;
  }
  for (const f of [...files].sort((a, b) => path.basename(a).localeCompare(path.basename(b)))) {
    const text = fs.readFileSync(f, "utf8").replace(/\r\n/g, "\n").trim().replace(/```/g, "` ` `");
    s += `### ${path.basename(f)}\n\n\`\`\`\n${text}\n\`\`\`\n\n`;
  }
  return s.trimEnd() + "\n";
});

const root = packages.get(rootId);
fs.writeFileSync(
  outFile,
  `# Third-party software in Ground Control (tray app) ${root.version}\n\n` +
    `The Ground Control tray app is MIT licensed. It is compiled from the following Rust crates ` +
    `(targets: ${triples.join(", ")}), whose licences and notices are reproduced below.\n\n` +
    sections.join("\n"),
);

const counts = {};
for (const p of crates) counts[p.license ?? "unknown"] = (counts[p.license ?? "unknown"] ?? 0) + 1;
console.log(`${path.relative(process.cwd(), outFile)}: ${crates.length} crates, ${(fs.statSync(outFile).size / 1024).toFixed(0)} KiB`);
const mpl = crates.filter((p) => /\bMPL-2\.0\b/.test(p.license ?? ""));
if (mpl.length) console.log(`MPL-2.0: ${mpl.map((p) => `${p.name}@${p.version}`).join(", ")}`);
if (missing.length) console.log(`no licence file found for ${missing.length}: ${missing.join(", ")}`);
