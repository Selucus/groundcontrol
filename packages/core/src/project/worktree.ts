import fs from "node:fs";
import path from "node:path";

export interface WorktreeInfo {
  /** Root folder of the linked worktree (where its `.git` file is). */
  root: string;
  /** The main checkout it belongs to. */
  mainRoot: string;
  /** The worktree's name in git (`.git/worktrees/<name>`), e.g. "t3-0298ab3c". */
  name: string;
}

/**
 * If `dir` is inside a linked git worktree (its `.git` is a file pointing at
 * `<main>/.git/worktrees/<name>`), describe it. Plain checkouts return null.
 */
export function worktreeInfo(dir: string): WorktreeInfo | null {
  let cur = path.resolve(dir);
  for (;;) {
    const dotgit = path.join(cur, ".git");
    let st: fs.Stats | null = null;
    try {
      st = fs.statSync(dotgit);
    } catch {
      /* keep walking up */
    }
    if (st?.isDirectory()) return null; // a main checkout
    if (st?.isFile()) {
      let text = "";
      try {
        text = fs.readFileSync(dotgit, "utf8");
      } catch {
        return null;
      }
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (!m) return null;
      const gitdir = path.resolve(cur, m[1]!.trim());
      const at = gitdir.lastIndexOf(`${path.sep}.git${path.sep}worktrees${path.sep}`);
      if (at < 0) return null; // submodule or something else
      const mainRoot = gitdir.slice(0, at);
      const name = gitdir.slice(at + `${path.sep}.git${path.sep}worktrees${path.sep}`.length).split(path.sep)[0]!;
      return { root: cur, mainRoot: realOr(mainRoot), name };
    }
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** "t3-0298ab3c" → "t3-0298ab3c"; "Feature/Login UI" → "feature-login-ui". */
export function worktreeSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "wt"
  );
}
