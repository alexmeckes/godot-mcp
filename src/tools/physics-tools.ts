/**
 * Physics layer tools for Godot MCP
 *
 * Read and edit named layers in project.godot [layer_names], and set or read
 * collision_layer / collision_mask on nodes in .tscn files by layer number or name.
 */

import { z } from "zod";
import * as fs from "../utils/project-fs.js";
import { TscnParser, type ParsedScene, type SceneNode } from "../parsers/tscn-parser.js";
import type { ToolHandler, ServerState } from "../index.js";
import { resolveProjectPath } from "../utils/path-utils.js";
import { getSceneNodePath, normalizeSceneNodePath } from "../utils/scene-path-utils.js";

export const LAYER_KINDS = [
  "2d_physics",
  "3d_physics",
  "2d_navigation",
  "3d_navigation",
  "2d_render",
  "3d_render",
  "avoidance",
] as const;
export type LayerKind = (typeof LAYER_KINDS)[number];

const SECTION = "layer_names";

/** Node types with collision_layer and collision_mask. */
const LAYER_AND_MASK_TYPES: Record<string, "2d" | "3d"> = {
  Area2D: "2d",
  StaticBody2D: "2d",
  RigidBody2D: "2d",
  CharacterBody2D: "2d",
  AnimatableBody2D: "2d",
  Area3D: "3d",
  StaticBody3D: "3d",
  RigidBody3D: "3d",
  CharacterBody3D: "3d",
  AnimatableBody3D: "3d",
  VehicleBody3D: "3d",
  SoftBody3D: "3d",
  PhysicalBone3D: "3d",
};
/** Node types with only collision_mask. */
const MASK_ONLY_TYPES: Record<string, "2d" | "3d"> = {
  RayCast2D: "2d",
  ShapeCast2D: "2d",
  RayCast3D: "3d",
  ShapeCast3D: "3d",
};

export type LayerNames = Record<LayerKind, Record<number, string>>;

function emptyNames(): LayerNames {
  return Object.fromEntries(LAYER_KINDS.map((k) => [k, {}])) as unknown as LayerNames;
}

interface SectionRange {
  start: number; // index of header line, -1 if missing
  end: number; // exclusive index of the first line after the section
}

function findSection(lines: string[]): SectionRange {
  const start = lines.findIndex((l) => l.trim() === `[${SECTION}]`);
  if (start < 0) return { start: -1, end: lines.length };
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[[^\]]+\]\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { start, end };
}

/** Parse [layer_names] from project.godot text. */
export function parseLayerNames(content: string): LayerNames {
  const names = emptyNames();
  const lines = content.split(/\r?\n/);
  const range = findSection(lines);
  if (range.start < 0) return names;
  for (const line of lines.slice(range.start + 1, range.end)) {
    const m = line.match(/^\s*(\w+)\/layer_(\d+)\s*=\s*("(?:[^"\\]|\\.)*")\s*$/);
    if (!m || !(LAYER_KINDS as readonly string[]).includes(m[1])) continue;
    try {
      names[m[1] as LayerKind][Number(m[2])] = JSON.parse(m[3]) as string;
    } catch {
      // Ignore malformed names.
    }
  }
  return names;
}

/** Set (or clear with an empty name) one layer name, preserving the rest of project.godot. */
export function updateLayerName(
  content: string,
  kind: LayerKind,
  layer: number,
  name: string
): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const key = `${kind}/layer_${layer}`;
  const entry = `${key}=${JSON.stringify(name)}`;
  const keyPattern = new RegExp(`^\\s*${key}\\s*=`);
  const range = findSection(lines);

  if (range.start < 0) {
    if (!name) return content;
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    lines.push("", `[${SECTION}]`, "", entry, "");
    return lines.join(eol);
  }

  const body = lines.slice(range.start + 1, range.end);
  const existing = body.findIndex((l) => keyPattern.test(l));
  if (existing >= 0) {
    if (name) body[existing] = entry;
    else body.splice(existing, 1);
  } else if (name) {
    // Insert in sorted position among key lines; otherwise after the last key line.
    let at = -1;
    let lastKey = -1;
    for (let i = 0; i < body.length; i++) {
      const m = body[i].match(/^\s*([\w/]+)\s*=/);
      if (!m) continue;
      lastKey = i;
      if (at < 0 && compareKeys(key, m[1]) < 0) at = i;
    }
    body.splice(at >= 0 ? at : lastKey + 1 || body.length, 0, entry);
  }

  // Drop the whole section when its last entry was cleared.
  if (!body.some((l) => /^\s*[\w/]+\s*=/.test(l))) {
    const before = lines.slice(0, range.start);
    while (before.length && before[before.length - 1].trim() === "") before.pop();
    const rest = lines.slice(range.end);
    return [...before, ...(rest.length ? ["", ...rest] : [""])].join(eol);
  }
  const result = [...lines.slice(0, range.start + 1), ...body, ...lines.slice(range.end)];
  // Keep a blank line after the header like Godot does.
  if (result[range.start + 1]?.trim() !== "") result.splice(range.start + 1, 0, "");
  return result.join(eol);
}

function compareKeys(a: string, b: string): number {
  const [ka, na] = a.split("/layer_");
  const [kb, nb] = b.split("/layer_");
  if (ka !== kb) return ka < kb ? -1 : 1;
  return Number(na) - Number(nb);
}

/** Convert layer numbers (1-32) to Godot's bitmask. */
export function layersToBitmask(layers: number[]): number {
  let mask = 0;
  for (const layer of new Set(layers)) mask += 2 ** (layer - 1);
  return mask;
}

/** Convert a bitmask to the list of layer numbers (1-32) it enables. */
export function bitmaskToLayers(mask: number): number[] {
  const layers: number[] = [];
  const value = mask < 0 ? mask + 2 ** 32 : mask;
  for (let i = 0; i < 32; i++) {
    if (Math.floor(value / 2 ** i) % 2 === 1) layers.push(i + 1);
  }
  return layers;
}

function resolveLayers(
  input: Array<number | string>,
  names: Record<number, string>,
  kindLabel: string
): number[] {
  const result: number[] = [];
  for (const item of input) {
    if (typeof item === "number") {
      if (!Number.isInteger(item) || item < 1 || item > 32) {
        throw new Error(`Layer number must be an integer from 1 to 32: ${item}`);
      }
      result.push(item);
      continue;
    }
    const trimmed = item.trim();
    if (/^\d+$/.test(trimmed) && Number(trimmed) >= 1 && Number(trimmed) <= 32) {
      result.push(Number(trimmed));
      continue;
    }
    const match = Object.entries(names).find(([, name]) => name === trimmed);
    if (!match) {
      const known = Object.values(names);
      throw new Error(
        `Unknown ${kindLabel} layer name "${item}". Named layers: ${known.length ? known.join(", ") : "(none)"}`
      );
    }
    result.push(Number(match[0]));
  }
  return result;
}

function dimensionOf(node: SceneNode): "2d" | "3d" | undefined {
  if (!node.type) return undefined;
  return LAYER_AND_MASK_TYPES[node.type] ?? MASK_ONLY_TYPES[node.type];
}

const layerList = z
  .array(z.union([z.number().int().min(1).max(32), z.string().min(1)]))
  .describe("Layer numbers (1-32) and/or layer names from project.godot; [] clears all layers");

export function registerPhysicsTools(
  tools: Map<string, ToolHandler>,
  state: ServerState
): void {
  async function readProject(): Promise<{ fullPath: string; content: string }> {
    const fullPath = resolveProjectPath("project.godot", state.projectPath);
    try {
      return { fullPath, content: await fs.readFile(fullPath, "utf-8") };
    } catch {
      throw new Error(
        "project.godot not found. Initialize a project first with `godot_init_project` or point --project to a valid Godot project."
      );
    }
  }

  tools.set("godot_list_physics_layers", {
    description:
      "List named layers from project.godot [layer_names] (2D/3D physics by default; navigation, render and avoidance optional).",
    inputSchema: z.object({
      includeOtherKinds: z
        .boolean()
        .optional()
        .default(false)
        .describe("Also include navigation, render and avoidance layer names"),
    }),
    handler: async (args) => {
      const { includeOtherKinds } = args as { includeOtherKinds: boolean };
      const names = parseLayerNames((await readProject()).content);
      const kinds = includeOtherKinds ? LAYER_KINDS : LAYER_KINDS.slice(0, 2);
      const layers: Record<string, Array<{ layer: number; name: string; bit: number }>> = {};
      for (const kind of kinds) {
        layers[kind] = Object.entries(names[kind])
          .map(([n, name]) => ({ layer: Number(n), name, bit: 2 ** (Number(n) - 1) }))
          .sort((a, b) => a.layer - b.layer);
      }
      return { layers };
    },
  });

  tools.set("godot_set_physics_layer_name", {
    description:
      "Set or clear (empty name) the name of a layer 1-32 in project.godot [layer_names]. Supports 2D/3D physics, navigation, render and avoidance layers.",
    inputSchema: z.object({
      layerType: z
        .enum(LAYER_KINDS)
        .describe("Layer kind, e.g. 2d_physics or 3d_physics"),
      layer: z.number().int().min(1).max(32).describe("Layer number (1-32)"),
      name: z.string().describe("Layer name; empty string clears it"),
    }),
    handler: async (args) => {
      const { layerType, layer, name } = args as { layerType: LayerKind; layer: number; name: string };
      if (/[\r\n]/.test(name)) throw new Error("Layer name cannot contain newlines");
      const { fullPath, content } = await readProject();
      await fs.writeFile(fullPath, updateLayerName(content, layerType, layer, name.trim()), "utf-8");
      return {
        success: true,
        layerType,
        layer,
        name: name.trim() || null,
      };
    },
  });

  tools.set("godot_set_collision_layers", {
    description:
      "Set collision_layer and/or collision_mask of a physics node (Area/StaticBody/RigidBody/CharacterBody/AnimatableBody 2D/3D, SoftBody3D; RayCast/ShapeCast allow mask only) in a .tscn. Layers are numbers (1-32) or names from project.godot [layer_names]; the bitmask is computed.",
    inputSchema: z.object({
      scenePath: z.string().describe("Path to the scene file"),
      nodePath: z.string().describe("Path to the node"),
      layers: layerList.optional().describe("Layers the node is in (collision_layer)"),
      mask: layerList.optional().describe("Layers the node scans (collision_mask)"),
      dimension: z
        .enum(["2d", "3d"])
        .optional()
        .describe("Needed to resolve names only when the node type is unknown (instanced scene)"),
    }),
    handler: async (args) => {
      const a = args as {
        scenePath: string;
        nodePath: string;
        layers?: Array<number | string>;
        mask?: Array<number | string>;
        dimension?: "2d" | "3d";
      };
      if (a.layers === undefined && a.mask === undefined) {
        throw new Error("Provide layers and/or mask");
      }
      const fullPath = resolveProjectPath(a.scenePath, state.projectPath);
      const scene = TscnParser.parse(await fs.readFile(fullPath, "utf-8"));
      const nodePath = normalizeSceneNodePath(scene, a.nodePath);
      const node = scene.nodes.find((n) => getSceneNodePath(n) === nodePath);
      if (!node) throw new Error(`Node not found: ${a.nodePath}`);

      const type = node.type;
      const dimension = dimensionOf(node) ?? (node.instance ? a.dimension : undefined);
      if (type && !dimensionOf(node)) {
        throw new Error(
          `Node type ${type} has no collision layers (supported: ${[
            ...Object.keys(LAYER_AND_MASK_TYPES),
            ...Object.keys(MASK_ONLY_TYPES),
          ].join(", ")})`
        );
      }
      if (type && type in MASK_ONLY_TYPES && a.layers !== undefined) {
        throw new Error(`${type} only has collision_mask; omit layers`);
      }
      const needsNames = [...(a.layers ?? []), ...(a.mask ?? [])].some(
        (v) => typeof v === "string" && !/^\d+$/.test(v.trim())
      );
      if (!dimension && needsNames) {
        throw new Error("Cannot resolve layer names for an instanced node; pass dimension (2d or 3d) or use numbers");
      }

      const names = needsNames
        ? parseLayerNames((await readProject()).content)[dimension === "3d" ? "3d_physics" : "2d_physics"]
        : {};
      const label = `${dimension ?? "2d"} physics`;
      const properties: Record<string, unknown> = {};
      if (a.layers !== undefined) properties.collision_layer = layersToBitmask(resolveLayers(a.layers, names, label));
      if (a.mask !== undefined) properties.collision_mask = layersToBitmask(resolveLayers(a.mask, names, label));

      TscnParser.modifyNode(scene, nodePath, { properties });
      await fs.writeFile(fullPath, TscnParser.serialize(scene), "utf-8");

      return {
        success: true,
        nodePath,
        ...(a.layers !== undefined && {
          collision_layer: properties.collision_layer,
          layers: bitmaskToLayers(properties.collision_layer as number),
        }),
        ...(a.mask !== undefined && {
          collision_mask: properties.collision_mask,
          mask: bitmaskToLayers(properties.collision_mask as number),
        }),
      };
    },
  });

  tools.set("godot_get_collision_layers", {
    description:
      "Decode collision_layer / collision_mask of physics nodes in a .tscn into layer numbers and project layer names. Unset values use Godot's default (layer 1).",
    inputSchema: z.object({
      scenePath: z.string().describe("Path to the scene file"),
    }),
    handler: async (args) => {
      const { scenePath } = args as { scenePath: string };
      const fullPath = resolveProjectPath(scenePath, state.projectPath);
      const scene: ParsedScene = TscnParser.parse(await fs.readFile(fullPath, "utf-8"));
      let names = emptyNames();
      try {
        names = parseLayerNames((await readProject()).content);
      } catch {
        // Names are optional for decoding.
      }
      const decode = (value: unknown, dim: "2d" | "3d" | undefined) => {
        const bits = typeof value === "number" ? value : 1;
        const table = names[dim === "3d" ? "3d_physics" : "2d_physics"];
        return bitmaskToLayers(bits).map((n) => ({ layer: n, name: table[n] ?? null }));
      };
      const nodes = [];
      for (const node of scene.nodes) {
        const dim = dimensionOf(node);
        const hasProps = "collision_layer" in node.properties || "collision_mask" in node.properties;
        if (!dim && !hasProps) continue;
        const maskOnly = node.type !== undefined && node.type in MASK_ONLY_TYPES;
        nodes.push({
          path: getSceneNodePath(node),
          type: node.type ?? null,
          ...(!maskOnly && {
            collision_layer: node.properties.collision_layer ?? 1,
            layers: decode(node.properties.collision_layer, dim),
          }),
          collision_mask: node.properties.collision_mask ?? 1,
          mask: decode(node.properties.collision_mask, dim),
        });
      }
      return { scenePath, nodeCount: nodes.length, nodes };
    },
  });
}
