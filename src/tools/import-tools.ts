/**
 * Import tools for Godot MCP
 *
 * Read/edit `<asset>.import` files and audit project UIDs. These are filesystem
 * tools: after editing an import file the asset must be reimported by the editor
 * (see godot_editor_reimport / godot_editor_refresh_filesystem).
 */

import { z } from "zod";
import * as fs from "../utils/project-fs.js";
import * as path from "path";
import type { ToolHandler, ServerState } from "../index.js";
import { resolveProjectPath } from "../utils/path-utils.js";

type ImportValue = string | number | boolean;

interface RawEntry {
  key: string;
  raw: string;
}

interface ParsedImportFile {
  sections: Map<string, RawEntry[]>;
}

const TEXTURE_IMPORTERS = new Set(["texture"]);
const AUDIO_LOOP_KEYS: Record<string, { key: string; loop: ImportValue; noLoop: ImportValue }> = {
  // AudioStreamWAV loop modes: 0 Detect From WAV, 1 Disabled, 2 Forward, 3 Ping-Pong, 4 Backward
  wav: { key: "edit/loop_mode", loop: 2, noLoop: 1 },
  oggvorbisstr: { key: "loop", loop: true, noLoop: false },
  mp3: { key: "loop", loop: true, noLoop: false },
};

// compress/mode: 0 Lossless, 1 Lossy, 2 VRAM Compressed, 3 VRAM Uncompressed, 4 Basis Universal
const TEXTURE_PRESETS: Record<string, { description: string; params: Record<string, ImportValue> }> = {
  pixel_art: {
    description:
      "Lossless, no mipmaps. Note: nearest-neighbour filtering is NOT an import option in Godot 4; " +
      "set CanvasItem.texture_filter or project setting rendering/textures/canvas_textures/default_texture_filter.",
    params: { "compress/mode": 0, "mipmaps/generate": false },
  },
  "3d_texture": {
    description: "VRAM compressed with mipmaps, for textures used on 3D meshes.",
    params: { "compress/mode": 2, "mipmaps/generate": true },
  },
  ui: {
    description: "Lossless, no mipmaps, alpha border fix, for crisp UI/HUD art.",
    params: { "compress/mode": 0, "mipmaps/generate": false, "process/fix_alpha_border": true },
  },
};

const PRESET_NAMES = ["pixel_art", "3d_texture", "ui", "loop", "no_loop"] as const;

function toResPath(inputPath: string): string {
  const trimmed = inputPath.trim().replace(/\\/g, "/");
  return trimmed.startsWith("res://") ? trimmed : `res://${trimmed.replace(/^\/+/, "")}`;
}

function importFilePathFor(inputPath: string): string {
  const trimmed = inputPath.trim();
  return trimmed.endsWith(".import") ? trimmed : `${trimmed}.import`;
}

/** Parse INI-like Godot config text, keeping each value's raw text (multi-line values supported). */
function parseImportText(text: string): ParsedImportFile {
  const sections = new Map<string, RawEntry[]>();
  let current: RawEntry[] | null = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const header = /^\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      current = sections.get(header[1]) ?? [];
      sections.set(header[1], current);
      continue;
    }
    if (!current || !line.trim() || line.trim().startsWith(";")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let raw = line.slice(eq + 1).trim();
    // Continue multi-line values (e.g. metadata={ ... }) until brackets balance.
    while (bracketDepth(raw) > 0 && i + 1 < lines.length) {
      i++;
      raw += `\n${lines[i]}`;
    }
    current.push({ key, raw });
  }
  return { sections };
}

function bracketDepth(raw: string): number {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth--;
  }
  return depth;
}

function parseValue(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(raw)) return Number(raw);
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw.slice(1, -1);
    }
  }
  if (raw.startsWith("[")) {
    const strings = [...raw.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    if (strings.length > 0 || raw === "[]") return strings;
  }
  return raw;
}

function formatValue(value: ImportValue, existingRaw?: string): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Import values must be finite numbers");
    if (Number.isInteger(value) && existingRaw !== undefined && existingRaw.includes(".")) {
      return value.toFixed(1);
    }
    return String(value);
  }
  return JSON.stringify(value);
}

function checkValueType(key: string, value: ImportValue, existingRaw: string): void {
  const existing = parseValue(existingRaw);
  if (typeof existing === "string" && !existingRaw.startsWith('"')) return; // raw/complex value
  if (typeof existing !== typeof value) {
    throw new Error(
      `Import param '${key}' expects a ${typeof existing} (current value ${existingRaw}), got ${typeof value}`
    );
  }
}

async function loadImportFile(
  state: ServerState,
  inputPath: string
): Promise<{ file: string; text: string; parsed: ParsedImportFile }> {
  const file = resolveProjectPath(importFilePathFor(inputPath), state.projectPath);
  let text: string;
  try {
    text = await fs.readFile(file, "utf-8");
  } catch {
    throw new Error(
      `Import file not found: ${toResPath(importFilePathFor(inputPath))}. ` +
        "The asset has not been imported yet; open the project in the editor (or run godot --headless --import) first."
    );
  }
  return { file, text, parsed: parseImportText(text) };
}

function remapValue(parsed: ParsedImportFile, key: string): string | undefined {
  const raw = parsed.sections.get("remap")?.find((e) => e.key === key)?.raw;
  const value = raw === undefined ? undefined : parseValue(raw);
  return typeof value === "string" ? value : undefined;
}

/** Replace/append keys in the [params] section, preserving every other line byte for byte. */
function applyParams(text: string, updates: Array<{ key: string; raw: string }>): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let inParams = false;
  let lastParamsLine = -1;
  let paramsHeader = -1;
  const pending = new Map(updates.map((u) => [u.key, u.raw]));
  const done = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const header = /^\[([^\]]+)\]\s*$/.exec(lines[i]);
    if (header) {
      inParams = header[1] === "params";
      if (inParams) {
        paramsHeader = i;
        lastParamsLine = i;
      }
      continue;
    }
    if (!inParams) continue;
    if (lines[i].trim()) lastParamsLine = i;
    const eq = lines[i].indexOf("=");
    if (eq < 0) continue;
    const key = lines[i].slice(0, eq).trim();
    if (pending.has(key) && !done.has(key)) {
      lines[i] = `${key}=${pending.get(key)}`;
      done.add(key);
    }
  }
  const missing = updates.filter((u) => !done.has(u.key));
  if (missing.length > 0) {
    const added = missing.map((u) => `${u.key}=${u.raw}`);
    if (paramsHeader < 0) {
      while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      lines.push("", "[params]", "", ...added, "");
    } else {
      lines.splice(lastParamsLine + 1, 0, ...added);
    }
  }
  return lines.join(eol);
}

// ---------------------------------------------------------------------------
// UID audit
// ---------------------------------------------------------------------------

const UID_PATTERN = /uid:\/\/[a-z0-9]+/g;
const UID_FILE_SOURCES = new Set([".gd", ".gdshader", ".gdshaderinc"]);
const UID_REFERENCE_EXTENSIONS = new Set([".tscn", ".tres", ".gd", ".godot", ".cfg", ".import", ".gdshader"]);
const MAX_AUDIT_FILES = 50000;

interface UidDeclaration {
  uid: string;
  file: string;
  kind: "uid_file" | "import" | "resource_header";
}

async function walkProject(root: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        files.push(full);
        if (files.length > MAX_AUDIT_FILES) throw new Error("Project has too many files to audit");
      }
    }
  }
  await walk(root);
  return files;
}

export function registerImportTools(
  tools: Map<string, ToolHandler>,
  state: ServerState
): void {
  tools.set("godot_read_import_settings", {
    description:
      "Read an asset's `<asset>.import` file: importer, resource type, uid, imported path(s), source/dest files and all [params] import options.",
    inputSchema: z.object({
      path: z
        .string()
        .describe("Asset path (e.g. res://art/hero.png) or its .import file"),
    }),
    handler: async (args: unknown) => {
      const { path: assetPath } = z.object({ path: z.string() }).parse(args);
      const { parsed } = await loadImportFile(state, assetPath);
      const remap = parsed.sections.get("remap") ?? [];
      const deps = parsed.sections.get("deps") ?? [];
      const params: Record<string, unknown> = {};
      for (const entry of parsed.sections.get("params") ?? []) {
        params[entry.key] = parseValue(entry.raw);
      }
      const paths: Record<string, string> = {};
      for (const entry of remap) {
        if (entry.key === "path" || entry.key.startsWith("path.")) {
          paths[entry.key] = String(parseValue(entry.raw));
        }
      }
      const depValue = (key: string): unknown => {
        const raw = deps.find((e) => e.key === key)?.raw;
        return raw === undefined ? undefined : parseValue(raw);
      };
      const metadata = remap.find((e) => e.key === "metadata")?.raw;
      return {
        import_file: toResPath(importFilePathFor(assetPath)),
        importer: remapValue(parsed, "importer") ?? null,
        type: remapValue(parsed, "type") ?? null,
        uid: remapValue(parsed, "uid") ?? null,
        path: paths.path ?? null,
        paths,
        source_file: depValue("source_file") ?? null,
        dest_files: depValue("dest_files") ?? [],
        metadata: metadata ?? null,
        params,
      };
    },
  });

  tools.set("godot_set_import_settings", {
    description:
      "Update [params] keys of an asset's `.import` file, preserving everything else. Optional preset: " +
      "textures (importer 'texture'): pixel_art, 3d_texture, ui; audio: loop / no_loop (wav uses edit/loop_mode, ogg/mp3 use loop). " +
      "Explicit params override the preset. Unknown keys are rejected unless allowNewKeys is true. " +
      "Godot 4 has no import option for texture filtering (use CanvasItem texture_filter or the project setting " +
      "rendering/textures/canvas_textures/default_texture_filter). The asset must be reimported afterwards " +
      "(godot_editor_reimport, or reopen/refresh the editor).",
    inputSchema: z.object({
      path: z
        .string()
        .describe("Asset path (e.g. res://art/hero.png) or its .import file"),
      preset: z.enum(PRESET_NAMES).optional().describe("Shortcut set of params"),
      params: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe("Param keys to set, e.g. {\"compress/mode\": 0, \"mipmaps/generate\": false}"),
      allowNewKeys: z
        .boolean()
        .optional()
        .default(false)
        .describe("Allow keys that are not already present in [params]"),
    }),
    handler: async (args: unknown) => {
      const input = z
        .object({
          path: z.string(),
          preset: z.enum(PRESET_NAMES).optional(),
          params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
          allowNewKeys: z.boolean().optional().default(false),
        })
        .parse(args);

      const { file, text, parsed } = await loadImportFile(state, input.path);
      const importer = remapValue(parsed, "importer") ?? "";
      const updates = new Map<string, ImportValue>();

      if (input.preset) {
        if (input.preset === "loop" || input.preset === "no_loop") {
          const spec = AUDIO_LOOP_KEYS[importer];
          if (!spec) {
            throw new Error(
              `Preset '${input.preset}' needs an audio importer (wav, oggvorbisstr, mp3); this asset uses '${importer}'`
            );
          }
          updates.set(spec.key, input.preset === "loop" ? spec.loop : spec.noLoop);
        } else {
          if (!TEXTURE_IMPORTERS.has(importer)) {
            throw new Error(
              `Preset '${input.preset}' needs the 'texture' importer; this asset uses '${importer}'`
            );
          }
          for (const [key, value] of Object.entries(TEXTURE_PRESETS[input.preset].params)) {
            updates.set(key, value);
          }
        }
      }
      for (const [key, value] of Object.entries(input.params ?? {})) updates.set(key, value);
      if (updates.size === 0) throw new Error("Nothing to change: provide params and/or preset");

      const existing = new Map((parsed.sections.get("params") ?? []).map((e) => [e.key, e.raw]));
      const serialized: Array<{ key: string; raw: string }> = [];
      const changed: Record<string, { from: unknown; to: ImportValue }> = {};
      for (const [key, value] of updates) {
        const existingRaw = existing.get(key);
        if (existingRaw === undefined) {
          if (!input.allowNewKeys) {
            throw new Error(
              `Unknown import param '${key}' for importer '${importer}'. Known params: ${[...existing.keys()].join(", ")}`
            );
          }
        } else {
          checkValueType(key, value, existingRaw);
        }
        const raw = formatValue(value, existingRaw);
        serialized.push({ key, raw });
        if (raw !== existingRaw) {
          changed[key] = { from: existingRaw === undefined ? null : parseValue(existingRaw), to: value };
        }
      }

      const updated = applyParams(text, serialized);
      const modified = updated !== text;
      if (modified) await fs.writeFile(file, updated, "utf-8");

      const assetRes = toResPath(input.path.trim().replace(/\.import$/, ""));
      return {
        import_file: toResPath(importFilePathFor(input.path)),
        importer,
        preset: input.preset ?? null,
        changed,
        modified,
        reimport_required: modified,
        recommendation: modified
          ? `Reimport ${assetRes}: call godot_editor_reimport with this path (editor connected), ` +
            "or godot_editor_refresh_filesystem / reopen the project, or run godot --headless --import."
          : "No change was needed.",
      };
    },
  });

  tools.set("godot_audit_uids", {
    description:
      "Read-only audit of project UIDs: duplicate uids (across .uid/.import/.tscn/.tres), scripts/shaders missing .uid files (Godot 4.4+), " +
      "orphaned .uid/.import files whose source is missing, and uid:// references that do not resolve. Returns structured findings.",
    inputSchema: z.object({
      checkMissingUidFiles: z
        .boolean()
        .optional()
        .default(true)
        .describe("Report .gd/.gdshader files without a .uid file (only meaningful for Godot 4.4+ projects)"),
    }),
    handler: async (args: unknown) => {
      const { checkMissingUidFiles } = z
        .object({ checkMissingUidFiles: z.boolean().optional().default(true) })
        .parse(args);
      const root = resolveProjectPath(".", state.projectPath);
      const files = await walkProject(root);
      const fileSet = new Set(files);
      const rel = (f: string): string => `res://${path.relative(root, f).split(path.sep).join("/")}`;

      const declarations: UidDeclaration[] = [];
      const orphans: Array<{ file: string; kind: string; missing_source: string }> = [];
      const missingUidFiles: string[] = [];
      const textFiles: string[] = [];

      for (const file of files) {
        const ext = path.extname(file).toLowerCase();
        if (file.endsWith(".uid")) {
          const source = file.slice(0, -4);
          if (!fileSet.has(source)) {
            orphans.push({ file: rel(file), kind: "uid_file", missing_source: rel(source) });
          }
          const text = (await fs.readFile(file, "utf-8")).trim();
          const match = /^uid:\/\/[a-z0-9]+$/.exec(text);
          if (match) declarations.push({ uid: text, file: rel(file), kind: "uid_file" });
          continue;
        }
        if (ext === ".import") {
          const source = file.slice(0, -".import".length);
          if (!fileSet.has(source)) {
            orphans.push({ file: rel(file), kind: "import_file", missing_source: rel(source) });
          }
          const parsed = parseImportText(await fs.readFile(file, "utf-8"));
          const uid = remapValue(parsed, "uid");
          if (uid && uid.startsWith("uid://")) {
            declarations.push({ uid, file: rel(file), kind: "import" });
          }
        }
        if (checkMissingUidFiles && UID_FILE_SOURCES.has(ext) && !fileSet.has(`${file}.uid`)) {
          missingUidFiles.push(rel(file));
        }
        if (ext === ".tscn" || ext === ".tres") {
          const text = await fs.readFile(file, "utf-8");
          const header = /^\[(?:gd_scene|gd_resource)\b[^\]]*\]/m.exec(text);
          const uid = header ? /\buid="(uid:\/\/[a-z0-9]+)"/.exec(header[0])?.[1] : undefined;
          if (uid) declarations.push({ uid, file: rel(file), kind: "resource_header" });
        }
        if (UID_REFERENCE_EXTENSIONS.has(ext)) textFiles.push(file);
      }

      const byUid = new Map<string, UidDeclaration[]>();
      for (const d of declarations) byUid.set(d.uid, [...(byUid.get(d.uid) ?? []), d]);
      const duplicates = [...byUid.entries()]
        .filter(([, list]) => list.length > 1)
        .map(([uid, list]) => ({ uid, files: list.map((d) => d.file) }));

      const unresolved: Array<{
        uid: string;
        file: string;
        line: number;
        path_fallback: string | null;
        path_fallback_exists: boolean;
      }> = [];
      for (const file of textFiles) {
        const text = await fs.readFile(file, "utf-8");
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          for (const match of lines[i].matchAll(UID_PATTERN)) {
            if (byUid.has(match[0])) continue;
            const pathMatch = /\bpath="(res:\/\/[^"]+)"/.exec(lines[i]);
            const fallback = pathMatch ? pathMatch[1] : null;
            unresolved.push({
              uid: match[0],
              file: rel(file),
              line: i + 1,
              path_fallback: fallback,
              path_fallback_exists:
                fallback !== null && fileSet.has(path.join(root, fallback.slice("res://".length))),
            });
          }
        }
      }

      const summary = {
        duplicate_uids: duplicates.length,
        missing_uid_files: missingUidFiles.length,
        orphaned_files: orphans.length,
        unresolved_references: unresolved.length,
      };
      return {
        ok: Object.values(summary).every((n) => n === 0),
        summary,
        duplicate_uids: duplicates,
        missing_uid_files: missingUidFiles,
        orphaned_files: orphans,
        unresolved_references: unresolved,
        uids_declared: byUid.size,
      };
    },
  });
}
