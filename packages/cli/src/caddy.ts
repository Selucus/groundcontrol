import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCaddy, resolvePaths, type GroundControlPaths } from "@groundcontrol/core/light";

/**
 * Finding Caddy, and installing the official release binary when there is no package
 * manager to do it. Core looks in the same places (resolveCaddy): GROUNDCONTROL_CADDY,
 * then PATH, then the copy setup downloads into `paths.caddyBin`.
 */

/** PATH plus the usual Homebrew folders, which a GUI-launched shell may lack. */
export function searchPath(env: NodeJS.ProcessEnv = process.env): string {
  return [...(env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean).join(":");
}

export function findCaddy(paths: GroundControlPaths = resolvePaths(), env: NodeJS.ProcessEnv = process.env) {
  return resolveCaddy(paths, searchPath(env), env);
}

export function caddyVersion(bin: string): string | null {
  const r = spawnSync(bin, ["version"], { encoding: "utf8", timeout: 5000 });
  return r.status === 0 ? (r.stdout.trim().split(/\s+/)[0] ?? null) : null;
}

/** The release asset for this machine, e.g. caddy_2.10.2_linux_amd64.tar.gz. Null if Caddy has no build for it. */
export function caddyAsset(version: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | null {
  const osName = ({ linux: "linux", darwin: "mac", freebsd: "freebsd" } as Partial<Record<NodeJS.Platform, string>>)[platform];
  const archName = ({ x64: "amd64", arm64: "arm64", arm: "armv7", ppc64: "ppc64le", s390x: "s390x", riscv64: "riscv64" } as Record<string, string>)[arch];
  if (!osName || !archName) return null;
  return `caddy_${version.replace(/^v/, "")}_${osName}_${archName}.tar.gz`;
}

/** Parse a goreleaser checksums file ("<hex>  <file>" per line) into file → lowercase hex. */
export function parseChecksums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64,128})\s+\*?(\S+)\s*$/.exec(line.trim());
    if (m) out.set(m[2]!, m[1]!.toLowerCase());
  }
  return out;
}

/** Throws unless `data` hashes (SHA-512) to the checksum listed for `file`. */
export function verifySha512(data: Buffer, file: string, checksums: Map<string, string>): void {
  const want = checksums.get(file);
  if (!want) throw new Error(`the checksums file has no entry for ${file}`);
  if (want.length !== 128) throw new Error(`the checksum for ${file} is not SHA-512`);
  const got = crypto.createHash("sha512").update(data).digest("hex");
  if (got !== want) throw new Error(`checksum mismatch for ${file}: the download is corrupt or was tampered with`);
}

const UA = { "user-agent": "groundcontrol-setup" };

async function get(url: string): Promise<Response> {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return res;
}

/** Latest Caddy release tag (e.g. "v2.10.2"), from GitHub's /releases/latest redirect. */
export async function latestCaddyVersion(): Promise<string> {
  const res = await fetch("https://github.com/caddyserver/caddy/releases/latest", { headers: UA, redirect: "manual", signal: AbortSignal.timeout(20_000) });
  const tag = /\/tag\/(v[\w.-]+)$/.exec(res.headers.get("location") ?? "")?.[1];
  if (tag) return tag;
  const api = (await (await get("https://api.github.com/repos/caddyserver/caddy/releases/latest")).json()) as { tag_name?: string };
  if (!api.tag_name) throw new Error("couldn't find the latest Caddy release");
  return api.tag_name;
}

/**
 * Download the official Caddy release for this machine into `dest` (default: Ground Control's
 * own bin folder), verifying the archive's SHA-512 against the release's checksums file.
 */
export async function downloadCaddy(opts: { dest?: string; version?: string } = {}): Promise<{ path: string; version: string }> {
  const dest = opts.dest ?? resolvePaths().caddyBin;
  const version = opts.version ?? (await latestCaddyVersion());
  const asset = caddyAsset(version);
  if (!asset) throw new Error(`Caddy has no release build for ${process.platform}/${process.arch}; install it from https://caddyserver.com/docs/install`);
  const base = `https://github.com/caddyserver/caddy/releases/download/${version}`;
  const [sums, archive] = await Promise.all([
    get(`${base}/caddy_${version.replace(/^v/, "")}_checksums.txt`).then((r) => r.text()),
    get(`${base}/${asset}`).then(async (r) => Buffer.from(await r.arrayBuffer())),
  ]);
  verifySha512(archive, asset, parseChecksums(sums));

  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "gc-caddy-"));
  try {
    const tgz = path.join(work, asset);
    fs.writeFileSync(tgz, archive);
    const x = spawnSync("tar", ["-xzf", tgz, "-C", work, "caddy"], { encoding: "utf8" });
    if (x.status !== 0) throw new Error(`couldn't unpack ${asset}: ${x.stderr.trim()}`);
    const bin = path.join(work, "caddy");
    fs.chmodSync(bin, 0o755);
    if (!caddyVersion(bin)) throw new Error("the downloaded Caddy doesn't run on this machine");
    fs.copyFileSync(bin, `${dest}.tmp`);
    fs.chmodSync(`${dest}.tmp`, 0o755);
    fs.renameSync(`${dest}.tmp`, dest);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return { path: dest, version };
}
