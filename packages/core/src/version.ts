import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The version in the nearest package.json above `fromUrl` (pass `import.meta.url`), so
 * no version string is hardcoded in code. "0.0.0" if none is found.
 */
export function packageVersion(fromUrl: string): string {
  let dir = path.dirname(fileURLToPath(fromUrl));
  for (;;) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { version?: unknown };
      if (typeof pkg.version === "string") return pkg.version;
    } catch {
      /* keep looking */
    }
    const up = path.dirname(dir);
    if (up === dir) return "0.0.0";
    dir = up;
  }
}
