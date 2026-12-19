import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Return the API token (§15), creating it on first run: 32 random bytes as hex,
 * file mode 600. Tightens the mode if someone loosened it.
 */
export function ensureToken(file: string): string {
  try {
    const token = fs.readFileSync(file, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(token)) {
      if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
      return token;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600); // writeFileSync keeps the old mode if the file existed
  return token;
}
