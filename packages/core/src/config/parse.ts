import { ConfigSchema, ProjectOverrideSchema, type Config, type ProjectOverride } from "@groundcontrol/shared";
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Document, type Node } from "yaml";

export interface ConfigError {
  message: string;
  /** Path inside the config, e.g. ["projects", "blog", "port"]. Empty for syntax errors. */
  path: (string | number)[];
  /** 1-based position in config.yaml, when it can be located. */
  line?: number;
  col?: number;
}

export type ParseResult =
  | { ok: true; config: Config }
  | { ok: false; errors: ConfigError[] };

/** Parse and validate config.yaml text. An empty file yields the defaults. */
export function parseConfig(text: string): ParseResult {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, prettyErrors: true, uniqueKeys: true });

  if (doc.errors.length > 0) {
    return {
      ok: false,
      errors: doc.errors.map((e) => ({
        message: e.message.split("\n")[0] ?? e.message,
        path: [],
        line: e.linePos?.[0]?.line,
        col: e.linePos?.[0]?.col,
      })),
    };
  }

  const raw: unknown = doc.toJS() ?? {};
  const result = ConfigSchema.safeParse(raw);
  if (result.success) return { ok: true, config: result.data };

  return {
    ok: false,
    errors: result.error.issues.map((issue) => {
      const path = issue.path.filter((p): p is string | number => typeof p !== "symbol");
      // For unknown keys, point at the offending key rather than its parent.
      const lookup =
        issue.code === "unrecognized_keys" && issue.keys[0] !== undefined ? [...path, issue.keys[0]] : path;
      const pos = locate(doc, lineCounter, lookup);
      const where = path.length ? `${path.join(".")}: ` : "";
      return { message: `${where}${issue.message}`, path, ...pos };
    }),
  };
}

/** Find the line/col of the deepest node along `path` that exists in the document. */
function locate(
  doc: Document,
  lc: LineCounter,
  path: (string | number)[],
): { line?: number; col?: number } {
  for (let n = path.length; n >= 0; n--) {
    const sub = path.slice(0, n);
    let offset: number | undefined;
    if (n > 0 && typeof sub[n - 1] === "string") {
      // Prefer the key's position: "foo: <value>" reads better than the value's.
      const parent = n === 1 ? doc.contents : doc.getIn(sub.slice(0, -1), true);
      if (isMap(parent)) {
        const pair = parent.items.find((it) => isScalar(it.key) && it.key.value === sub[n - 1]);
        offset = (pair?.key as Node | undefined)?.range?.[0];
      }
    }
    if (offset === undefined) {
      const node = n === 0 ? doc.contents : (doc.getIn(sub, true) as Node | undefined);
      offset = node?.range?.[0];
    }
    if (offset !== undefined) return lc.linePos(offset);
  }
  return {};
}

/**
 * Rename a project throughout config.yaml text: its `projects.<id>` block, other
 * projects' `dependsOn`, and profile member lists. Comments are preserved.
 */
export function applyRename(
  text: string,
  from: string,
  to: string,
): { ok: true; text: string; config: Config } | { ok: false; errors: ConfigError[] } {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return parseConfig(text) as { ok: false; errors: ConfigError[] };
  const projects = doc.get("projects", true);
  if (isMap(projects)) {
    const pair = projects.items.find((it) => isScalar(it.key) && it.key.value === from);
    if (pair && isScalar(pair.key)) pair.key.value = to;
    for (const it of projects.items) {
      const deps = (it.value as { get?: (k: string, keep: boolean) => unknown } | null)?.get?.("dependsOn", true);
      if (isSeq(deps)) for (const d of deps.items) if (isScalar(d) && d.value === from) d.value = to;
    }
  }
  const profiles = doc.get("profiles", true);
  if (isMap(profiles)) {
    for (const it of profiles.items) {
      const list = (it.value as { get?: (k: string, keep: boolean) => unknown } | null)?.get?.("projects", true);
      if (isSeq(list)) for (const d of list.items) if (isScalar(d) && d.value === from) d.value = to;
    }
  }
  const next = doc.toString();
  const parsed = parseConfig(next);
  if (!parsed.ok) return parsed;
  return { ok: true, text: next, config: parsed.config };
}

/** A partial project override. `null` removes a key from config.yaml. */
export type ProjectPatch = { [K in keyof ProjectOverride]?: ProjectOverride[K] | null };

/**
 * Apply a patch to `projects.<id>` in config.yaml text, preserving comments and
 * formatting elsewhere. Returns the new text, or validation errors (text unchanged).
 */
export function applyProjectPatch(
  text: string,
  id: string,
  patch: ProjectPatch,
): { ok: true; text: string; config: Config } | { ok: false; errors: ConfigError[] } {
  // Validate the patch shape up front so errors point at the field, not the file.
  const shape = ProjectOverrideSchema.partial().safeParse(
    Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== null)),
  );
  if (!shape.success) {
    return {
      ok: false,
      errors: shape.error.issues.map((i) => ({
        message: `projects.${id}.${i.path.join(".")}: ${i.message}`,
        path: ["projects", id, ...i.path.filter((p): p is string | number => typeof p !== "symbol")],
      })),
    };
  }

  const doc = parseDocument(text);
  if (doc.errors.length > 0) return parseConfig(text) as { ok: false; errors: ConfigError[] };

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) doc.deleteIn(["projects", id, key]);
    else doc.setIn(["projects", id, key], doc.createNode(value));
  }
  // Drop an override block that has become empty.
  const block = doc.getIn(["projects", id]);
  if (isMap(block) && block.items.length === 0) doc.deleteIn(["projects", id]);

  const next = doc.toString();
  const parsed = parseConfig(next);
  if (!parsed.ok) return parsed;
  return { ok: true, text: next, config: parsed.config };
}

/** Replace `settings.scanRoots` in config.yaml text, preserving comments elsewhere. */
export function applyScanRoots(
  text: string,
  roots: string[],
): { ok: true; text: string; config: Config } | { ok: false; errors: ConfigError[] } {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return parseConfig(text) as { ok: false; errors: ConfigError[] };
  const node = doc.createNode(roots);
  if (isSeq(node)) node.flow = true;
  doc.setIn(["settings", "scanRoots"], node);
  const next = doc.toString();
  const parsed = parseConfig(next);
  if (!parsed.ok) return parsed;
  return { ok: true, text: next, config: parsed.config };
}

/** Remove `projects.<id>` from config.yaml text (when a project is forgotten). */
export function applyRemoveProject(
  text: string,
  id: string,
): { ok: true; text: string; config: Config } | { ok: false; errors: ConfigError[] } {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return parseConfig(text) as { ok: false; errors: ConfigError[] };
  doc.deleteIn(["projects", id]);
  const next = doc.toString();
  const parsed = parseConfig(next);
  if (!parsed.ok) return parsed;
  return { ok: true, text: next, config: parsed.config };
}
