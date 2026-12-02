/**
 * Lossless-ish view of a Godot text resource (.tres): sections and property
 * statements are indexed by line so edits can splice text without
 * re-serializing (and therefore reordering or reformatting) the whole file.
 */

import { splitGodotList, splitGodotStatements } from "./godot-text.js";

export interface TresProperty {
  key: string;
  /** Raw Godot literal text (may span several lines). */
  raw: string;
  /** First line index (0-based) of the statement. */
  start: number;
  /** One past the last line index of the statement. */
  end: number;
}

export interface TresSection {
  kind: string;
  header: string;
  attrs: Record<string, string>;
  /** Line index of the section header. */
  line: number;
  /** One past the last line of the section (including trailing blank lines). */
  end: number;
  properties: TresProperty[];
}

export interface TresDocument {
  lines: string[];
  eol: string;
  sections: TresSection[];
}

function decodeString(text: string): string {
  return text.slice(1, -1).replace(/\\([\\"nrtbf])/g, (_, c: string) =>
    ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" }[c] ?? c));
}

/** Parse the `key=value` attributes of a section header such as `[sub_resource type="X" id="Y"]`. */
export function parseSectionAttributes(header: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const regex = /(\w+)=("(?:[^"\\]|\\.)*"|[^\s\]]+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(header)) !== null) {
    attrs[match[1]] = match[2].startsWith('"') ? decodeString(match[2]) : match[2];
  }
  return attrs;
}

/** Net bracket depth change and open-string state across one line. */
function scanLine(line: string, state: { depth: number; quoted: boolean }): void {
  let escaped = false;
  for (const char of line) {
    if (state.quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') state.quoted = false;
      continue;
    }
    if (char === '"') state.quoted = true;
    else if (char === ";") return;
    else if ("([{".includes(char)) state.depth++;
    else if (")]}".includes(char)) state.depth--;
  }
}

export function parseTresDocument(content: string): TresDocument {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const sections: TresSection[] = [];
  let current: TresSection | null = null;
  let i = 0;
  while (i < lines.length) {
    const text = lines[i];
    const trimmed = text.trim();
    if (/^\[\w+/.test(trimmed) && trimmed.endsWith("]")) {
      if (current) current.end = i;
      const kind = trimmed.match(/^\[(\w+)/)![1];
      current = { kind, header: trimmed, attrs: parseSectionAttributes(trimmed), line: i, end: lines.length, properties: [] };
      sections.push(current);
      i++;
      continue;
    }
    if (current && trimmed && !trimmed.startsWith(";")) {
      const eq = text.indexOf("=");
      if (eq > 0) {
        const start = i;
        const state = { depth: 0, quoted: false };
        let raw = text.slice(eq + 1);
        scanLine(raw, state);
        while ((state.depth > 0 || state.quoted) && i + 1 < lines.length) {
          i++;
          raw += "\n" + lines[i];
          scanLine(lines[i], state);
        }
        current.properties.push({ key: text.slice(0, eq).trim(), raw: raw.trim(), start, end: i + 1 });
      }
    }
    i++;
  }
  return { lines, eol, sections };
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const CONSTRUCTOR = /^([A-Za-z_]\w*)(?:\[([^\]]*)\])?\s*\(([\s\S]*)\)$/;

/**
 * Parse a Godot Variant literal into JSON. Anything unrecognised comes back as
 * `{ _type: "Raw", value }` so no information is lost.
 *
 * - Vector2/3/4(i), Color, Rect2(i), Quaternion, Plane: `{ _type, x, y, ... }` / `{ _type: "Color", r, g, b, a }`
 * - ExtResource/SubResource("id"): `{ _type, id }`
 * - Typed arrays `Array[int]([...])`: `{ _type: "Array", elementType, values }`
 * - PackedXArray(...): `{ _type: "PackedFloat32Array", values: [...] }` (numbers) or strings
 * - StringName("x") / &"x": `{ _type: "StringName", value }`; NodePath("x"): `{ _type: "NodePath", path }`
 * - Other constructors with numeric args: `{ _type: Name, values: [...] }`
 */
export function parseGodotLiteral(input: string): unknown {
  const str = input.trim();
  try {
    return parseLiteral(str);
  } catch {
    return { _type: "Raw", value: str };
  }
}

function parseLiteral(str: string): unknown {
  if (str === "null") return null;
  if (str === "true") return true;
  if (str === "false") return false;
  if (str === "inf" || str === "-inf" || str === "nan") return { _type: "Raw", value: str };
  if (/^[+-]?\d+$/.test(str)) {
    const n = Number(str);
    return Number.isSafeInteger(n) ? n : { _type: "Raw", value: str };
  }
  if (NUMBER.test(str)) return parseFloat(str);
  if (str.startsWith('"') && str.endsWith('"') && str.length >= 2) return decodeString(str);
  if (str.startsWith('&"') && str.endsWith('"')) return { _type: "StringName", value: decodeString(str.slice(1)) };
  if (str.startsWith("^") && str.endsWith('"')) return { _type: "NodePath", path: decodeString(str.slice(1)) };
  if (str.startsWith("[") && str.endsWith("]")) return splitGodotList(str.slice(1, -1)).map(parseLiteral);
  if (str.startsWith("{") && str.endsWith("}")) {
    const result: Record<string, unknown> = Object.create(null);
    for (const pair of splitGodotList(str.slice(1, -1))) {
      const parts = splitGodotList(pair, ":");
      if (parts.length !== 2) throw new Error("bad dictionary entry");
      const key = parseLiteral(parts[0]);
      if (typeof key !== "string" || key === "_type") throw new Error("non-string key");
      result[key] = parseLiteral(parts[1]);
    }
    return result;
  }
  const match = str.match(CONSTRUCTOR);
  if (!match) throw new Error("unknown literal");
  const [, name, typeArg, body] = match;
  const args = splitGodotList(body);
  switch (name) {
    case "ExtResource":
    case "SubResource":
      return { _type: name, id: parseLiteral(args[0]) };
    case "NodePath":
      return { _type: "NodePath", path: parseLiteral(args[0]) };
    case "StringName":
      return { _type: "StringName", value: parseLiteral(args[0]) };
    case "Array":
      if (typeArg !== undefined) {
        const inner = args.length === 1 ? args[0].trim() : "";
        // Array[Type]([ ... ]) or Array[Type](Type-specific args); the first form is what Godot writes.
        if (inner.startsWith("[")) return { _type: "Array", elementType: typeArg.trim(), values: parseLiteral(inner) };
        throw new Error("unsupported typed array");
      }
      throw new Error("unsupported Array(...)");
    case "Dictionary":
      throw new Error("typed dictionary left raw");
    case "Color": {
      const [r, g, b, a] = args.map(Number);
      if (args.length < 3 || [r, g, b].some(Number.isNaN)) throw new Error("bad color");
      return { _type: "Color", r, g, b, a: a ?? 1 };
    }
  }
  if (name.startsWith("Packed")) {
    return { _type: name, values: args.map(parseLiteral) };
  }
  const nums = args.map((a) => (NUMBER.test(a.trim()) ? parseFloat(a) : NaN));
  if (args.length && nums.every((n) => !Number.isNaN(n))) {
    const axes = ["x", "y", "z", "w"];
    if (/^Vector[234]i?$/.test(name) && nums.length === args.length) {
      const result: Record<string, unknown> = { _type: name };
      nums.forEach((n, idx) => (result[axes[idx]] = n));
      return result;
    }
    if (name === "Quaternion" || name === "Plane") {
      const result: Record<string, unknown> = { _type: name };
      nums.forEach((n, idx) => (result[axes[idx]] = n));
      return result;
    }
    return { _type: name, values: nums };
  }
  throw new Error("unsupported constructor");
}

export interface TresExtResource { id: string; type: string; path: string; uid?: string; line: number }
export interface TresSubResource { id: string; type: string; properties: Record<string, unknown>; rawProperties: Record<string, string>; line: number }

export interface DeepTres {
  header: Record<string, string>;
  resourceType: string;
  extResources: TresExtResource[];
  subResources: TresSubResource[];
  /** Parsed main [resource] properties. */
  properties: Record<string, unknown>;
  /** Raw Godot literal text for each main property. */
  rawProperties: Record<string, string>;
}

export function analyzeTres(content: string): DeepTres {
  const doc = parseTresDocument(content);
  const out: DeepTres = { header: {}, resourceType: "", extResources: [], subResources: [], properties: {}, rawProperties: {} };
  for (const section of doc.sections) {
    if (section.kind === "gd_resource") {
      out.header = section.attrs;
      out.resourceType = section.attrs.type ?? "";
    } else if (section.kind === "ext_resource") {
      out.extResources.push({
        id: section.attrs.id ?? "",
        type: section.attrs.type ?? "",
        path: section.attrs.path ?? "",
        ...(section.attrs.uid ? { uid: section.attrs.uid } : {}),
        line: section.line + 1,
      });
    } else if (section.kind === "sub_resource") {
      const properties: Record<string, unknown> = {};
      const rawProperties: Record<string, string> = {};
      for (const p of section.properties) {
        properties[p.key] = parseGodotLiteral(p.raw);
        rawProperties[p.key] = p.raw;
      }
      out.subResources.push({ id: section.attrs.id ?? "", type: section.attrs.type ?? "", properties, rawProperties, line: section.line + 1 });
    } else if (section.kind === "resource") {
      for (const p of section.properties) {
        out.properties[p.key] = parseGodotLiteral(p.raw);
        out.rawProperties[p.key] = p.raw;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

/** Convert a tool-supplied value into a single Godot literal. See godot_modify_resource. */
export function toGodotLiteral(value: unknown, serializeValue: (v: unknown) => string): string {
  if (typeof value === "string") {
    const text = value.trim();
    const looksLiteral =
      /^(?:true|false|null|inf|-inf|nan)$/.test(text) ||
      /^[+-]?\d+$/.test(text) ||
      NUMBER.test(text) ||
      /^&?"(?:[^"\\]|\\.)*"$/.test(text) ||
      /^[[{]/.test(text) ||
      /^[A-Za-z_]\w*(?:\[[^\]]*\])?\s*\(/.test(text);
    if (looksLiteral) {
      if (splitGodotStatements(text).length !== 1) throw new Error(`Expected exactly one Godot literal: ${text.slice(0, 60)}`);
      return text;
    }
    return serializeValue(value);
  }
  return serializeValue(value);
}

export interface TresEdit {
  /** Sub-resource id to edit; omit for the main [resource] section. */
  subResource?: string;
  /** Property name -> Godot literal text (already converted). */
  set?: Record<string, string>;
  remove?: string[];
  addExtResources?: Array<{ type: string; path: string; id: string; uid?: string }>;
  removeExtResources?: string[];
}

export interface TresEditResult {
  content: string;
  changed: string[];
  loadStepsUpdated?: { from: number; to: number };
}

function formatProperty(key: string, literal: string): string[] {
  return `${key} = ${literal}`.split("\n");
}

function referencedIds(doc: TresDocument, kind: "ExtResource" | "SubResource"): Set<string> {
  const ids = new Set<string>();
  const re = new RegExp(`${kind}\\(\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*\\)`, "g");
  for (const section of doc.sections) {
    for (const p of section.properties) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(p.raw)) !== null) ids.add(m[1]);
    }
  }
  return ids;
}

/** Apply edits by splicing lines; untouched lines are preserved verbatim. */
export function editTres(content: string, edit: TresEdit): TresEditResult {
  const doc = parseTresDocument(content);
  const lines = doc.lines.slice();
  const changed: string[] = [];
  const header = doc.sections.find((s) => s.kind === "gd_resource");
  if (!header) throw new Error("Not a .tres resource: missing [gd_resource] header");

  // Property edits first (they only touch lines after the header and before/inside ext sections' siblings),
  // applied from the bottom of the file upwards so line indexes stay valid.
  const hasPropertyEdit = Object.keys(edit.set ?? {}).length > 0 || (edit.remove ?? []).length > 0;
  type Splice = { at: number; delete: number; insert: string[] };
  const splices: Splice[] = [];

  if (hasPropertyEdit) {
    const target = edit.subResource
      ? doc.sections.find((s) => s.kind === "sub_resource" && s.attrs.id === edit.subResource)
      : doc.sections.find((s) => s.kind === "resource");
    if (!target) {
      throw new Error(edit.subResource ? `Sub-resource not found: ${edit.subResource}` : "No [resource] section found in file");
    }
    const label = edit.subResource ? `sub_resource ${edit.subResource}` : "resource";
    for (const key of edit.remove ?? []) {
      const prop = target.properties.find((p) => p.key === key);
      if (!prop) throw new Error(`Property not found on ${label}: ${key}`);
      if (key in (edit.set ?? {})) throw new Error(`Property both set and removed: ${key}`);
      splices.push({ at: prop.start, delete: prop.end - prop.start, insert: [] });
      changed.push(`removed ${label}.${key}`);
    }
    const additions: string[] = [];
    for (const [key, literal] of Object.entries(edit.set ?? {})) {
      if (!/^[^\s=;\[\]]+$/.test(key)) throw new Error(`Invalid property name: ${key}`);
      const prop = target.properties.find((p) => p.key === key);
      if (prop) {
        splices.push({ at: prop.start, delete: prop.end - prop.start, insert: formatProperty(key, literal) });
        changed.push(`set ${label}.${key}`);
      } else {
        additions.push(...formatProperty(key, literal));
        changed.push(`added ${label}.${key}`);
      }
    }
    if (additions.length) {
      const last = target.properties[target.properties.length - 1];
      let at: number;
      if (last) at = last.end;
      else at = target.line + 1;
      splices.push({ at, delete: 0, insert: additions });
    }
  }

  // ext_resource removal / addition
  for (const id of edit.removeExtResources ?? []) {
    const section = doc.sections.find((s) => s.kind === "ext_resource" && s.attrs.id === id);
    if (!section) throw new Error(`ext_resource not found: ${id}`);
    // Remaining references are checked against the post-edit text below.
    splices.push({ at: section.line, delete: 1, insert: [] });
    changed.push(`removed ext_resource ${id}`);
  }
  if (edit.addExtResources?.length) {
    const existing = new Set(doc.sections.filter((s) => s.kind === "ext_resource").map((s) => s.attrs.id));
    const added: string[] = [];
    for (const ext of edit.addExtResources) {
      if (existing.has(ext.id) && !(edit.removeExtResources ?? []).includes(ext.id)) throw new Error(`ext_resource id already exists: ${ext.id}`);
      existing.add(ext.id);
      const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      added.push(`[ext_resource type=${q(ext.type)} path=${q(ext.path)}${ext.uid ? ` uid=${q(ext.uid)}` : ""} id=${q(ext.id)}]`);
      changed.push(`added ext_resource ${ext.id}`);
    }
    const exts = doc.sections.filter((s) => s.kind === "ext_resource");
    if (exts.length) {
      splices.push({ at: exts[exts.length - 1].line + 1, delete: 0, insert: added });
    } else {
      // Godot writes a blank line between the header and the first section.
      splices.push({ at: header.line + 1, delete: 0, insert: ["", ...added] });
    }
  }

  splices.sort((a, b) => b.at - a.at);
  for (const s of splices) lines.splice(s.at, s.delete, ...s.insert);
  let result = lines.join(doc.eol);

  // Validate ext/sub references after editing.
  const after = parseTresDocument(result);
  if ((edit.removeExtResources ?? []).length) {
    const refs = referencedIds(after, "ExtResource");
    for (const id of edit.removeExtResources!) {
      if (refs.has(id)) throw new Error(`ext_resource ${id} is still referenced; remove or change the referencing properties in the same call`);
    }
  }

  // Keep load_steps consistent when the file declares it.
  let loadStepsUpdated: TresEditResult["loadStepsUpdated"];
  const newHeader = after.sections.find((s) => s.kind === "gd_resource")!;
  const declared = newHeader.attrs.load_steps;
  if (declared !== undefined && (edit.addExtResources?.length || edit.removeExtResources?.length)) {
    const total = after.sections.filter((s) => s.kind === "ext_resource" || s.kind === "sub_resource").length + 1;
    if (Number(declared) !== total) {
      const newLine = newHeader.header.replace(/load_steps=\d+/, `load_steps=${total}`);
      const rawLine = after.lines[newHeader.line];
      after.lines[newHeader.line] = rawLine.replace(newHeader.header, newLine);
      result = after.lines.join(after.eol);
      loadStepsUpdated = { from: Number(declared), to: total };
    }
  }
  return { content: result, changed, loadStepsUpdated };
}

/** Generate a Godot-style ext_resource id like `3_ab12c`. */
export function generateExtResourceId(existing: Iterable<string>): string {
  const used = new Set(existing);
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let n = used.size + 1;
  for (;;) {
    let suffix = "";
    for (let i = 0; i < 5; i++) suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
    const id = `${n}_${suffix}`;
    if (!used.has(id)) return id;
    n++;
  }
}
