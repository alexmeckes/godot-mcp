/**
 * Project-wide scan for broken res:// paths and uid:// references in
 * .tscn/.tres (ext_resource entries) and optionally .gd (preload/load literals).
 */

import * as path from "path";
import * as fs from "./project-fs.js";

export type ReferenceIssueKind = "missing_path" | "unresolved_uid" | "uid_path_mismatch";

export interface ReferenceIssue {
  file: string;
  line: number;
  reference: string;
  kind: ReferenceIssueKind;
  reason: string;
}

export interface ReferenceCheckResult {
  filesScanned: number;
  referencesChecked: number;
  uidsIndexed: number;
  issues: ReferenceIssue[];
}

const SKIP_DIRS = new Set([".godot", ".git", ".import", "node_modules"]);
const UID_RE = /uid:\/\/[a-z0-9]+/;

async function walk(dir: string, out: string[]): Promise<void> {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(path.join(dir, entry.name), out);
    } else if (entry.isFile()) out.push(path.join(dir, entry.name));
  }
}

function toRes(root: string, file: string): string {
  return "res://" + path.relative(root, file).split(path.sep).join("/");
}

async function exists(file: string): Promise<boolean> {
  try { await fs.access(file); return true; } catch { return false; }
}

interface Ref { file: string; line: number; path?: string; uid?: string; reference: string }

function attr(line: string, name: string): string | undefined {
  return line.match(new RegExp(`\\b${name}="((?:[^"\\\\]|\\\\.)*)"`))?.[1];
}

export async function checkReferences(
  projectRoot: string,
  options: { directory?: string; includeScripts?: boolean } = {}
): Promise<ReferenceCheckResult> {
  const root = path.resolve(projectRoot);
  const all: string[] = [];
  await walk(root, all);

  // Pass 1: uid -> res:// path index (whole project, so a scoped scan can still resolve uids).
  const uidMap = new Map<string, string>();
  const text = new Map<string, string>();
  for (const file of all) {
    const ext = path.extname(file);
    try {
      if (ext === ".uid") {
        const m = (await fs.readFile(file, "utf-8")).match(UID_RE);
        if (m) uidMap.set(m[0], toRes(root, file.slice(0, -4)));
      } else if (ext === ".import") {
        const m = (await fs.readFile(file, "utf-8")).match(/^uid="(uid:\/\/[a-z0-9]+)"/m);
        if (m) uidMap.set(m[1], toRes(root, file.slice(0, -7)));
      } else if (ext === ".tscn" || ext === ".tres") {
        const content = await fs.readFile(file, "utf-8");
        text.set(file, content);
        const first = content.split(/\r?\n/, 1)[0] ?? "";
        const uid = /^\[gd_(?:scene|resource)\b/.test(first) ? attr(first, "uid") : undefined;
        if (uid) uidMap.set(uid, toRes(root, file));
      }
    } catch { /* unreadable file: skip */ }
  }

  const scope = options.directory ? path.resolve(root, options.directory) : root;
  const refs: Ref[] = [];
  let filesScanned = 0;
  for (const file of all) {
    const ext = path.extname(file);
    const isText = ext === ".tscn" || ext === ".tres";
    const isScript = ext === ".gd" && options.includeScripts !== false;
    if (!(isText || isScript)) continue;
    const rel = path.relative(scope, file);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    let content = text.get(file);
    if (content === undefined) {
      try { content = await fs.readFile(file, "utf-8"); } catch { continue; }
    }
    filesScanned++;
    const lines = content.split(/\r?\n/);
    const display = toRes(root, file);
    lines.forEach((line, idx) => {
      if (isText) {
        if (!line.startsWith("[ext_resource")) return;
        const p = attr(line, "path");
        const u = attr(line, "uid");
        if (p === undefined && u === undefined) return;
        refs.push({ file: display, line: idx + 1, path: p, uid: u, reference: p ?? u! });
      } else {
        const code = line.replace(/#.*$/, "");
        const re = /\b(?:preload|load|ResourceLoader\.load)\(\s*"((?:res|uid):\/\/[^"]+)"/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(code)) !== null) {
          const value = m[1];
          refs.push(value.startsWith("uid://")
            ? { file: display, line: idx + 1, uid: value, reference: value }
            : { file: display, line: idx + 1, path: value, reference: value });
        }
      }
    });
  }

  const issues: ReferenceIssue[] = [];
  for (const ref of refs) {
    const base = { file: ref.file, line: ref.line, reference: ref.reference };
    const resolvedByUid = ref.uid ? uidMap.get(ref.uid) : undefined;
    let pathExists: boolean | undefined;
    if (ref.path?.startsWith("res://")) {
      const target = path.resolve(root, ref.path.slice(6));
      const rel = path.relative(root, target);
      pathExists = !rel.startsWith("..") && (await exists(target));
    }
    if (ref.uid && !resolvedByUid) {
      issues.push({ ...base, reference: ref.uid, kind: "unresolved_uid",
        reason: ref.path
          ? `uid is not defined by any .uid, .import or resource header${pathExists ? "; Godot will fall back to the path" : ` and path ${ref.path} does not exist`}`
          : "uid is not defined by any .uid, .import or resource header" });
      if (ref.path && pathExists === false) {
        issues.push({ ...base, reference: ref.path, kind: "missing_path", reason: "res:// path does not exist" });
      }
      continue;
    }
    if (ref.uid && ref.path && resolvedByUid && resolvedByUid !== ref.path) {
      issues.push({ ...base, reference: `${ref.path} (${ref.uid})`, kind: "uid_path_mismatch",
        reason: `uid resolves to ${resolvedByUid} but path says ${ref.path}; Godot loads the uid target` });
      continue;
    }
    if (pathExists === false && !(resolvedByUid)) {
      issues.push({ ...base, reference: ref.path!, kind: "missing_path", reason: "res:// path does not exist" });
    }
  }

  return { filesScanned, referencesChecked: refs.length, uidsIndexed: uidMap.size, issues };
}
