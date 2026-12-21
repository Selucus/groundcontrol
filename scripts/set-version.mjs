#!/usr/bin/env node
// Set the release version everywhere it is written down.
//
//   pnpm release:version 0.2.0          # or: node scripts/set-version.mjs 0.2.0
//   pnpm release:version --check 0.2.0  # exit 1 if any file disagrees (used by release.yml)
//
// Files: every package.json (root and packages/*), the tray's Cargo.toml, Cargo.lock entry
// and tauri.conf.json, server.json (the MCP Registry entry: its version and its npm
// package's version), and the Homebrew formula's url (its sha256 is reset to a
// placeholder: fill it in after `npm publish`, see docs/releasing.md).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const check = args.includes("--check");
const version = args.find((a) => !a.startsWith("--"))?.replace(/^v/, "");
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error("usage: set-version.mjs [--check] <major.minor.patch[-prerelease]>");
  process.exit(2);
}

const TRAY = "packages/tray/src-tauri";
const FORMULA = "packaging/homebrew/groundcontrol.rb";

/** [file, read the current version, write the new one] */
const targets = [];

const jsonVersion = (rel) =>
  targets.push([
    rel,
    (t) => JSON.parse(t).version,
    // Edit the "version" line in place to keep each file's formatting.
    (t) => t.replace(/^(\s*"version":\s*)"[^"]*"/m, `$1"${version}"`),
  ]);

jsonVersion("package.json");
for (const d of fs.readdirSync(path.join(repo, "packages")).sort()) {
  if (fs.existsSync(path.join(repo, "packages", d, "package.json"))) jsonVersion(`packages/${d}/package.json`);
}
jsonVersion(`${TRAY}/tauri.conf.json`);

const cargoName = /^name\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(repo, TRAY, "Cargo.toml"), "utf8"))[1];
targets.push([
  `${TRAY}/Cargo.toml`,
  (t) => /^\[package\][^[]*?^version\s*=\s*"([^"]+)"/ms.exec(t)?.[1],
  (t) => t.replace(/^(\[package\][^[]*?^version\s*=\s*)"[^"]+"/ms, `$1"${version}"`),
]);
const lockRe = new RegExp(`(\\[\\[package\\]\\]\\nname = "${cargoName}"\\nversion = )"([^"]+)"`);
targets.push([`${TRAY}/Cargo.lock`, (t) => lockRe.exec(t)?.[2], (t) => t.replace(lockRe, `$1"${version}"`)]);

// server.json: the server's version and each package's version (one "version" key each).
targets.push([
  "server.json",
  (t) => {
    const j = JSON.parse(t);
    const all = [j.version, ...(j.packages ?? []).map((p) => p.version)];
    return all.every((v) => v === all[0]) ? all[0] : all.join(" / ");
  },
  (t) => t.replace(/^(\s*"version":\s*)"[^"]*"/gm, `$1"${version}"`),
]);

targets.push([
  FORMULA,
  (t) => /groundcontrol-(\d[^"/]*)\.tgz"/.exec(t)?.[1],
  (t) => {
    const before = /groundcontrol-(\d[^"/]*)\.tgz"/.exec(t)?.[1];
    if (before === version) return t;
    return t
      .replace(/(\/groundcontrol-)\d[^"/]*(\.tgz")/, `$1${version}$2`)
      .replace(/^(\s*sha256\s+)"[0-9a-f]{64}"/m, `$1"${"0".repeat(64)}"`);
  },
]);

let bad = 0;
for (const [rel, read, write] of targets) {
  const file = path.join(repo, rel);
  const text = fs.readFileSync(file, "utf8");
  const current = read(text);
  if (current === undefined) throw new Error(`${rel}: couldn't find its version`);
  if (check) {
    if (current !== version) {
      console.error(`✗ ${rel} is ${current}, expected ${version}`);
      bad++;
    }
    continue;
  }
  const next = write(text);
  if (read(next) !== version) throw new Error(`${rel}: failed to set the version`);
  if (next !== text) fs.writeFileSync(file, next);
  console.log(`${current === version ? "=" : "✓"} ${rel}${current === version ? "" : ` ${current} → ${version}`}`);
}
if (check) {
  if (bad) process.exit(1);
  console.log(`all ${targets.length} files are at ${version}`);
} else {
  console.log(`\nNext: add a "## [${version}] - YYYY-MM-DD" section to CHANGELOG.md, then see docs/releasing.md.`);
}
