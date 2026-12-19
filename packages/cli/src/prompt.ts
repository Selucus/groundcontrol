import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import { c } from "./ui.js";

/** Interactive prompts for the setup wizard. Without a TTY every prompt returns its default. */

export const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

export async function ask(q: string, def: string): Promise<string> {
  if (!interactive()) return def;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(`${c.cyan("?")} ${q} ${def ? c.dim(`(${def}) `) : ""}`)).trim();
    return a || def;
  } finally {
    rl.close();
  }
}

export async function confirm(q: string, def: boolean): Promise<boolean> {
  if (!interactive()) return def;
  const a = await ask(`${q} ${c.dim(def ? "[Y/n]" : "[y/N]")}`, "");
  return a ? /^y/i.test(a) : def;
}

export interface Choice {
  label: string;
  hint?: string;
  checked: boolean;
}

/**
 * Checkbox list: ↑/↓ (or j/k) move, space toggles, a toggles all, enter confirms.
 * Returns the indexes that are checked. Ctrl-C exits.
 */
export async function multiSelect(title: string, choices: Choice[]): Promise<number[]> {
  const picked = choices.map((ch) => ch.checked);
  if (!interactive() || choices.length === 0) return picked.flatMap((p, i) => (p ? [i] : []));
  const out = process.stdout;
  const width = Math.max(...choices.map((ch) => ch.label.length));
  let cursor = 0;
  let drawn = 0;
  const draw = () => {
    if (drawn) out.write(`\x1b[${drawn}A\x1b[J`);
    const lines = [`${c.cyan("?")} ${title} ${c.dim("(↑↓ move, space toggle, enter confirm)")}`];
    choices.forEach((ch, i) => {
      const box = picked[i] ? c.green("◉") : c.dim("◯");
      const pointer = i === cursor ? c.cyan("❯") : " ";
      lines.push(`${pointer} ${box} ${i === cursor ? c.bold(ch.label.padEnd(width)) : ch.label.padEnd(width)}  ${c.dim(ch.hint ?? "")}`);
    });
    out.write(`${lines.join("\n")}\n`);
    drawn = lines.length;
  };
  emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  out.write("\x1b[?25l");
  draw();
  try {
    return await new Promise<number[]>((resolve) => {
      const onKey = (_s: string, key: { name?: string; ctrl?: boolean }) => {
        if (key.ctrl && key.name === "c") {
          out.write("\x1b[?25h\n");
          process.exit(130);
        }
        if (key.name === "up" || key.name === "k") cursor = (cursor - 1 + choices.length) % choices.length;
        else if (key.name === "down" || key.name === "j") cursor = (cursor + 1) % choices.length;
        else if (key.name === "space") picked[cursor] = !picked[cursor];
        else if (key.name === "a") {
          const all = picked.every(Boolean);
          picked.fill(!all);
        } else if (key.name === "return" || key.name === "enter") {
          process.stdin.off("keypress", onKey);
          out.write(`\x1b[${drawn}A\x1b[J`);
          resolve(picked.flatMap((p, i) => (p ? [i] : [])));
          return;
        }
        draw();
      };
      process.stdin.on("keypress", onKey);
    });
  } finally {
    process.stdin.setRawMode(false);
    process.stdin.pause();
    out.write("\x1b[?25h");
  }
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Show a spinner (TTY only) while `work` runs; the caller prints the result line. */
export async function spin<T>(text: string, work: Promise<T>): Promise<T> {
  if (!process.stdout.isTTY) return work;
  let i = 0;
  const t = setInterval(() => process.stdout.write(`\r${c.cyan(FRAMES[i++ % FRAMES.length]!)} ${text}`), 80);
  try {
    return await work;
  } finally {
    clearInterval(t);
    process.stdout.write("\r\x1b[K");
  }
}
