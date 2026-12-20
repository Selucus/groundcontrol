#!/usr/bin/env node
// Bundles the workspace packages (shared, core, cli, mcp) and the built dashboard into
// this folder's dist/, so the published `groundcontrol` package has no workspace
// dependencies. Run after `pnpm build` (the root `build` script does both).
//
//   dist/cli.js      groundcontrol / gctl
//   dist/daemon.js   groundcontrol-core (started by the CLI)
//   dist/mcp.js      groundcontrol-mcp
//   dist/chunks/     code shared between them
//   dist/web/        the dashboard (core serves it; see webDir() in core/src/api.ts)
//
// Every third-party module is bundled except the ones listed in this package's
// "dependencies" (native or otherwise unbundleable), which stay external.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const dist = path.join(here, "dist");
const pkg = JSON.parse(fs.readFileSync(path.join(here, "package.json"), "utf8"));
const readPkg = (name) => JSON.parse(fs.readFileSync(path.join(repo, "packages", name, "package.json"), "utf8"));

const entries = {
  cli: path.join(repo, "packages/cli/dist/index.js"),
  daemon: path.join(repo, "packages/core/dist/daemon.js"),
  mcp: path.join(repo, "packages/mcp/dist/index.js"),
};
const webDist = path.join(repo, "packages/web/dist");
for (const f of [...Object.values(entries), path.join(webDist, "index.html")]) {
  if (!fs.existsSync(f)) throw new Error(`${path.relative(repo, f)} is missing; run \`pnpm build\` first`);
}

// External dependencies must use the same version range as the workspace package that
// uses them, so the bundle is tested against what users install.
const externals = Object.keys(pkg.dependencies ?? {});
for (const dep of externals) {
  const users = ["shared", "core", "cli", "mcp"].map(readPkg).filter((p) => p.dependencies?.[dep]);
  if (!users.length) throw new Error(`"${dep}" is a dependency here but no workspace package uses it; remove it`);
  for (const u of users) {
    if (u.dependencies[dep] !== pkg.dependencies[dep]) {
      throw new Error(`${dep}: ${u.name} wants ${u.dependencies[dep]}, packages/groundcontrol/package.json has ${pkg.dependencies[dep]}`);
    }
  }
}

fs.rmSync(dist, { recursive: true, force: true });

const isExternal = (id) =>
  externals.some((d) => id === d || id.startsWith(`${d}/`)) ||
  // ws's optional native speed-ups, loaded in a try/catch; never installed by us.
  id === "bufferutil" ||
  id === "utf-8-validate";

const out = await build({
  input: entries,
  platform: "node",
  external: isExternal,
  logLevel: "warn",
  output: {
    dir: dist,
    format: "esm",
    entryFileNames: "[name].js",
    chunkFileNames: "chunks/[name]-[hash].js",
    // Not minified: Node prints the offending source line with uncaught errors, and stack
    // traces in bug reports should be readable. Minifying would save ~120 kB of tarball.
  },
});

// Entry points keep their "#!/usr/bin/env node" line; make them executable for direct use.
for (const name of Object.keys(entries)) {
  const file = path.join(dist, `${name}.js`);
  const text = fs.readFileSync(file, "utf8");
  if (!text.startsWith("#!")) fs.writeFileSync(file, `#!/usr/bin/env node\n${text}`);
  fs.chmodSync(file, 0o755);
}

fs.cpSync(webDist, path.join(dist, "web"), { recursive: true });
for (const f of ["README.md", "LICENSE", "CHANGELOG.md"]) fs.copyFileSync(path.join(repo, f), path.join(here, f));

// Bundled packages' licences (MIT and friends require their notices to travel with the code).
const bundledPkgs = new Map();
for (const chunk of out.output) {
  for (const id of chunk.type === "chunk" ? chunk.moduleIds : []) {
    const m = /^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(id);
    if (m && !bundledPkgs.has(m[2])) bundledPkgs.set(m[2], m[1]);
  }
}
const notices = [...bundledPkgs].sort(([a], [b]) => a.localeCompare(b)).map(([name, dir]) => {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const licFile = fs.readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
  const text = licFile ? fs.readFileSync(path.join(dir, licFile), "utf8").trim() : `License: ${meta.license ?? "unknown"} (no licence file in the package)`;
  return { name, version: meta.version, license: meta.license ?? "unknown", text };
});
fs.writeFileSync(
  path.join(dist, "THIRD_PARTY_LICENSES.md"),
  `# Third-party software bundled in groundcontrol ${pkg.version}\n\n` +
    `dist/ contains code from these packages (better-sqlite3 and other "dependencies" are installed separately).\n\n` +
    notices.map((n) => `## ${n.name}@${n.version} (${n.license})\n\n\`\`\`\n${n.text}\n\`\`\`\n`).join("\n"),
);

const files = [];
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else files.push(p);
  }
};
walk(dist);
const bytes = files.reduce((n, f) => n + fs.statSync(f).size, 0);
console.log(`groundcontrol ${pkg.version}: ${files.length} files, ${(bytes / 1024).toFixed(0)} KiB in dist/; bundled ${notices.length} packages; external: ${externals.join(", ") || "none"}`);
const licences = {};
for (const n of notices) licences[n.license] = (licences[n.license] ?? 0) + 1;
console.log(`bundled licences: ${Object.entries(licences).map(([l, k]) => `${l} ×${k}`).join(", ")}`);
