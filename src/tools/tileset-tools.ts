/**
 * TileSet (.tres) authoring tools for Godot MCP.
 *
 * Filesystem based: no editor required. The .tres layout follows what Godot 4
 * itself writes for a TileSet with TileSetAtlasSource sub-resources.
 */

import { z } from "zod";
import * as path from "path";
import * as fs from "../utils/project-fs.js";
import type { ToolHandler, ServerState } from "../index.js";
import { TscnParser } from "../parsers/tscn-parser.js";
import { normalizeSceneNodePath } from "../utils/scene-path-utils.js";
import { resolveProjectPath } from "../utils/path-utils.js";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const vec2 = z.object({ x: z.number(), y: z.number() });
const vec2i = z.object({ x: z.number().int(), y: z.number().int() });
const coord = z.object({ x: z.number().int().min(0), y: z.number().int().min(0) });
const tileSelection = z.union([z.literal("all"), z.array(coord)]);

const atlasSchema = z.object({
  texturePath: z
    .string()
    .describe('Texture path (res://...). PNG is required for tiles: "all" unless textureSize is given'),
  id: z.number().int().min(0).optional().describe("Source id (default: next free id)"),
  textureRegionSize: vec2i.optional().describe("Size of one tile in the texture (default: the TileSet tile size)"),
  margins: vec2i.optional().describe("Texture margins in pixels (default 0,0)"),
  separation: vec2i.optional().describe("Separation between tiles in pixels (default 0,0)"),
  textureSize: vec2i.optional().describe("Texture size in pixels; only needed for non-PNG textures"),
  tiles: tileSelection
    .default("all")
    .describe('"all" for every cell of the texture grid, or a list of {x,y} atlas coordinates'),
  fullTileCollisionLayer: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("If set, give every created tile a full-tile rectangle collision polygon on this physics layer"),
});

type AtlasInput = z.infer<typeof atlasSchema>;

const TERRAIN_MODES = { corners_and_sides: 0, corners: 1, sides: 2 } as const;
const CUSTOM_DATA_TYPES = {
  bool: 1,
  int: 2,
  float: 3,
  string: 4,
  vector2: 5,
  vector2i: 6,
  color: 20,
} as const;
const DEFAULT_TERRAIN_COLOR = "Color(0.5, 0.34375, 0.25, 1)";

const createSchema = z.object({
  path: z.string().describe("Output .tres path (e.g. res://tilesets/world.tres)"),
  tileSize: vec2i.describe("Tile size in pixels, e.g. {x:16,y:16}"),
  atlases: z.array(atlasSchema).default([]).describe("Atlas sources to create"),
  physicsLayers: z
    .array(
      z.object({
        collisionLayer: z.number().int().min(0).default(1),
        collisionMask: z.number().int().min(0).default(1),
      })
    )
    .default([]),
  terrainSets: z
    .array(
      z.object({
        mode: z.enum(["corners_and_sides", "corners", "sides"]).default("corners_and_sides"),
        terrains: z
          .array(
            z.object({
              name: z.string(),
              color: z.string().optional().describe("Godot Color literal, e.g. Color(0, 1, 0, 1)"),
            })
          )
          .default([]),
      })
    )
    .default([]),
  customDataLayers: z
    .array(
      z.object({
        name: z.string(),
        type: z.enum(["bool", "int", "float", "string", "vector2", "vector2i", "color"]),
      })
    )
    .default([]),
  overwrite: z.boolean().default(false).describe("Overwrite an existing file"),
});

const operationSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add_atlas"), atlas: atlasSchema }),
  z.object({ op: z.literal("remove_source"), sourceId: z.number().int().min(0) }),
  z.object({
    op: z.literal("add_tiles"),
    sourceId: z.number().int().min(0),
    tiles: tileSelection.describe('"all" for every cell of the texture grid, or {x,y} coordinates'),
  }),
  z.object({
    op: z.literal("remove_tiles"),
    sourceId: z.number().int().min(0),
    tiles: z.array(coord),
  }),
  z.object({
    op: z.literal("set_collision"),
    sourceId: z.number().int().min(0),
    tiles: tileSelection.describe('"all" means every existing tile of the source'),
    physicsLayer: z.number().int().min(0).default(0),
    points: z
      .array(vec2)
      .min(3)
      .optional()
      .describe("Custom polygon (tile-centered pixels). Default: a rectangle covering the whole tile"),
    clear: z.boolean().default(false).describe("Remove collision polygons of this layer instead of setting one"),
  }),
]);

type Operation = z.infer<typeof operationSchema>;

const tileRef = z.object({
  sourceId: z.number().int().min(0),
  atlasX: z.number().int().min(0),
  atlasY: z.number().int().min(0),
  alternative: z.number().int().min(0).default(0),
});

const writeLayerSchema = z.object({
  scenePath: z.string().describe("Path to the .tscn file"),
  nodePath: z.string().describe("Path to the TileMapLayer node"),
  tiles: z.array(z.array(z.number())).min(1).describe("Rows of 0/1 values: tiles[y][x]"),
  tile: tileRef
    .default({ sourceId: 0, atlasX: 0, atlasY: 0, alternative: 0 })
    .describe("Atlas tile used for cells with value 1"),
  emptyTile: tileRef.optional().describe("Atlas tile used for cells with value 0 (default: leave empty)"),
  offset: vec2i.default({ x: 0, y: 0 }).describe("Map coordinate of the pattern's top-left cell"),
});

// ---------------------------------------------------------------------------
// Low-level helpers
// ---------------------------------------------------------------------------

/** Read width/height from a PNG header (IHDR chunk). */
export function readPngSize(buffer: Buffer): { width: number; height: number } {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (
    buffer.length < 24 ||
    signature.some((byte, i) => buffer[i] !== byte) ||
    buffer.toString("ascii", 12, 16) !== "IHDR"
  ) {
    throw new Error("Not a valid PNG file");
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

const num = (value: number): string => String(value);
const fmtVec2i = (x: number, y: number): string => `Vector2i(${x}, ${y})`;

function parseVec(text: string | undefined): { x: number; y: number } | undefined {
  const match = text?.match(/Vector2i?\(\s*(-?[\d.eE+-]+)\s*,\s*(-?[\d.eE+-]+)\s*\)/);
  return match ? { x: Number(match[1]), y: Number(match[2]) } : undefined;
}

function parsePoints(text: string): Array<[number, number]> {
  const body = text.match(/PackedVector2Array\(([^)]*)\)/)?.[1] ?? "";
  const numbers = body
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map(Number);
  const points: Array<[number, number]> = [];
  for (let i = 0; i + 1 < numbers.length; i += 2) points.push([numbers[i], numbers[i + 1]]);
  return points;
}

// ---------------------------------------------------------------------------
// Document model
// ---------------------------------------------------------------------------

interface ExtRes {
  id: string;
  path: string;
  type: string;
  raw: string;
}

interface TileEntry {
  x: number;
  y: number;
  /** [key after "x:y/", value] in file order. */
  props: Array<[string, string]>;
}

interface AtlasSource {
  subId: string;
  textureExtId?: string;
  /** Source properties other than `texture` and tile lines, in file order. */
  props: Array<[string, string]>;
  tiles: Map<string, TileEntry>;
}

interface TileSetDoc {
  extResources: ExtRes[];
  /** Sub-resources that are not atlas sources, kept verbatim (header line first). */
  rawSubs: string[][];
  atlases: Map<string, AtlasSource>;
  /** source id -> sub-resource id */
  sources: Map<number, string>;
  /** [resource] properties other than sources/N. */
  resourceLines: Array<[string, string]>;
}

const tileKey = (x: number, y: number): string => `${x}:${y}`;
const attr = (line: string, name: string): string | undefined =>
  line.match(new RegExp(`(?:^|[\\s\\[])${name}="((?:[^"\\\\]|\\\\.)*)"`))?.[1];

function splitProperty(line: string): [string, string] | undefined {
  const index = line.indexOf(" = ");
  return index < 0 ? undefined : [line.slice(0, index), line.slice(index + 3)];
}

function newDoc(): TileSetDoc {
  return { extResources: [], rawSubs: [], atlases: new Map(), sources: new Map(), resourceLines: [] };
}

export function parseTileSetDoc(text: string): TileSetDoc {
  const doc = newDoc();
  let seenHeader = false;
  let section: "none" | "sub" | "resource" | "other" = "none";
  let current: string[] = [];
  let currentHeader = "";

  const flushSub = (): void => {
    if (section !== "sub") return;
    const subId = attr(currentHeader, "id") ?? "";
    if (attr(currentHeader, "type") !== "TileSetAtlasSource") {
      doc.rawSubs.push([currentHeader, ...current]);
      return;
    }
    const atlas: AtlasSource = { subId, props: [], tiles: new Map() };
    for (const line of current) {
      const prop = splitProperty(line);
      if (!prop) continue;
      const [key, value] = prop;
      const tile = key.match(/^(-?\d+):(-?\d+)\/(.+)$/);
      if (tile) {
        const k = tileKey(Number(tile[1]), Number(tile[2]));
        if (!atlas.tiles.has(k)) atlas.tiles.set(k, { x: Number(tile[1]), y: Number(tile[2]), props: [] });
        atlas.tiles.get(k)!.props.push([tile[3], value]);
      } else if (key === "texture") {
        atlas.textureExtId = value.match(/ExtResource\("([^"]*)"\)/)?.[1];
      } else {
        atlas.props.push([key, value]);
      }
    }
    doc.atlases.set(subId, atlas);
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (/^\[.*\]$/.test(line)) {
      flushSub();
      current = [];
      currentHeader = line;
      if (!seenHeader) {
        seenHeader = true;
        if (!line.startsWith("[gd_resource") || attr(line, "type") !== "TileSet") {
          throw new Error('Not a TileSet resource (expected [gd_resource type="TileSet"])');
        }
        section = "none";
      } else if (line.startsWith("[ext_resource")) {
        doc.extResources.push({
          id: attr(line, "id") ?? "",
          path: attr(line, "path") ?? "",
          type: attr(line, "type") ?? "",
          raw: line,
        });
        section = "none";
      } else if (line.startsWith("[sub_resource")) {
        section = "sub";
      } else if (line.startsWith("[resource]")) {
        section = "resource";
      } else {
        section = "other";
      }
      continue;
    }
    if (!line.trim()) continue;
    if (section === "sub") {
      current.push(line);
    } else if (section === "resource") {
      const prop = splitProperty(line);
      if (!prop) continue;
      const source = prop[0].match(/^sources\/(\d+)$/);
      if (source) doc.sources.set(Number(source[1]), prop[1].match(/SubResource\("([^"]*)"\)/)?.[1] ?? "");
      else doc.resourceLines.push(prop);
    }
  }
  flushSub();
  if (!seenHeader) throw new Error("Not a TileSet resource (empty file)");
  return doc;
}

export function serializeTileSetDoc(doc: TileSetDoc): string {
  const out: string[] = ['[gd_resource type="TileSet" format=3]', ""];
  for (const ext of doc.extResources) out.push(ext.raw);
  if (doc.extResources.length) out.push("");
  for (const raw of doc.rawSubs) out.push(...raw, "");
  for (const [subId, atlas] of doc.atlases) {
    out.push(`[sub_resource type="TileSetAtlasSource" id="${subId}"]`);
    if (atlas.textureExtId) out.push(`texture = ExtResource("${atlas.textureExtId}")`);
    for (const [key, value] of atlas.props) out.push(`${key} = ${value}`);
    const tiles = [...atlas.tiles.values()].sort((a, b) => a.y - b.y || a.x - b.x);
    for (const tile of tiles) {
      for (const [key, value] of tile.props) out.push(`${tile.x}:${tile.y}/${key} = ${value}`);
    }
    out.push("");
  }
  out.push("[resource]");
  for (const [key, value] of doc.resourceLines) out.push(`${key} = ${value}`);
  for (const id of [...doc.sources.keys()].sort((a, b) => a - b)) {
    out.push(`sources/${id} = SubResource("${doc.sources.get(id)}")`);
  }
  out.push("");
  return out.join("\n");
}

const getResourceValue = (doc: TileSetDoc, key: string): string | undefined =>
  doc.resourceLines.find(([k]) => k === key)?.[1];

const unquote = (value: string | undefined): string => (value ?? "").replace(/^"|"$/g, "");

function countLayers(doc: TileSetDoc, prefix: string): number {
  const indexes = doc.resourceLines
    .map(([k]) => k.match(new RegExp(`^${prefix}_(\\d+)/`))?.[1])
    .filter((v): v is string => v !== undefined)
    .map(Number);
  return indexes.length ? Math.max(...indexes) + 1 : 0;
}

const tileSizeOf = (doc: TileSetDoc): { x: number; y: number } =>
  parseVec(getResourceValue(doc, "tile_size")) ?? { x: 16, y: 16 };

const regionSizeOf = (doc: TileSetDoc, atlas: AtlasSource): { x: number; y: number } =>
  parseVec(atlas.props.find(([k]) => k === "texture_region_size")?.[1]) ?? tileSizeOf(doc);

const getAtlasVec = (atlas: AtlasSource, key: string): { x: number; y: number } =>
  parseVec(atlas.props.find(([k]) => k === key)?.[1]) ?? { x: 0, y: 0 };

function setAtlasProp(atlas: AtlasSource, key: string, value: string): void {
  atlas.props = atlas.props.filter(([k]) => k !== key);
  atlas.props.push([key, value]);
}

/** Number of atlas grid cells for a texture size (matches TileSetAtlasSource.get_atlas_grid_size). */
export function atlasGridSize(
  texture: { x: number; y: number },
  region: { x: number; y: number },
  margins: { x: number; y: number },
  separation: { x: number; y: number }
): { x: number; y: number } {
  return {
    x: Math.max(0, Math.floor((texture.x - margins.x + separation.x) / (region.x + separation.x))),
    y: Math.max(0, Math.floor((texture.y - margins.y + separation.y) / (region.y + separation.y))),
  };
}

function ensureTextureExt(doc: TileSetDoc, texturePath: string): string {
  const existing = doc.extResources.find((ext) => ext.path === texturePath);
  if (existing) return existing.id;
  const ids = new Set(doc.extResources.map((ext) => ext.id));
  let n = doc.extResources.length + 1;
  while (ids.has(`${n}_texture`)) n++;
  const id = `${n}_texture`;
  doc.extResources.push({
    id,
    path: texturePath,
    type: "Texture2D",
    raw: `[ext_resource type="Texture2D" path="${texturePath}" id="${id}"]`,
  });
  return id;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

type Size = { x: number; y: number };

async function loadTextureSize(state: ServerState, texturePath: string, override?: Size): Promise<Size | undefined> {
  if (!texturePath.startsWith("res://")) throw new Error(`texturePath must start with res:// (got ${texturePath})`);
  const full = resolveProjectPath(texturePath, state.projectPath);
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(full);
  } catch {
    throw new Error(`Texture not found: ${texturePath}`);
  }
  if (override) return override;
  if (path.extname(full).toLowerCase() !== ".png") return undefined;
  const size = readPngSize(buffer);
  return { x: size.width, y: size.height };
}

function tileSizeInAtlas(tile: TileEntry): Size {
  return parseVec(tile.props.find(([k]) => k === "size_in_atlas")?.[1]) ?? { x: 1, y: 1 };
}

function setCollision(
  doc: TileSetDoc,
  atlas: AtlasSource,
  tile: TileEntry,
  layer: number,
  points: Size[] | undefined,
  clear: boolean
): void {
  const prefix = `0/physics_layer_${layer}/polygon_`;
  tile.props = tile.props.filter(([k]) => !k.startsWith(prefix));
  if (clear) return;
  let flat: number[];
  if (points) {
    flat = points.flatMap((p) => [p.x, p.y]);
  } else {
    const cells = tileSizeInAtlas(tile);
    const region = regionSizeOf(doc, atlas);
    const hx = (region.x * cells.x) / 2;
    const hy = (region.y * cells.y) / 2;
    flat = [-hx, -hy, hx, -hy, hx, hy, -hx, hy];
  }
  tile.props.push([`${prefix}0/points`, `PackedVector2Array(${flat.map(num).join(", ")})`]);
}

function ensureTile(atlas: AtlasSource, x: number, y: number): TileEntry | null {
  const key = tileKey(x, y);
  if (atlas.tiles.has(key)) return null;
  const tile: TileEntry = { x, y, props: [["0", "0"]] };
  atlas.tiles.set(key, tile);
  return tile;
}

function requireAtlas(doc: TileSetDoc, sourceId: number): AtlasSource {
  const subId = doc.sources.get(sourceId);
  if (subId === undefined) throw new Error(`Source ${sourceId} not found`);
  const atlas = doc.atlases.get(subId);
  if (!atlas) throw new Error(`Source ${sourceId} is not a TileSetAtlasSource`);
  return atlas;
}

function requirePhysicsLayer(doc: TileSetDoc, layer: number): void {
  const count = countLayers(doc, "physics_layer");
  if (layer >= count) throw new Error(`Physics layer ${layer} does not exist (TileSet has ${count})`);
}

async function atlasGrid(state: ServerState, doc: TileSetDoc, atlas: AtlasSource, override?: Size): Promise<Size | undefined> {
  const texturePath = doc.extResources.find((ext) => ext.id === atlas.textureExtId)?.path;
  if (!texturePath) throw new Error("Source has no texture");
  const size = await loadTextureSize(state, texturePath, override);
  if (!size) return undefined;
  return atlasGridSize(size, regionSizeOf(doc, atlas), getAtlasVec(atlas, "margins"), getAtlasVec(atlas, "separation"));
}

async function resolveCoords(
  state: ServerState,
  doc: TileSetDoc,
  atlas: AtlasSource,
  selection: "all" | Size[],
  override?: Size
): Promise<Size[]> {
  const grid = await atlasGrid(state, doc, atlas, override);
  if (selection === "all") {
    if (!grid) throw new Error('tiles: "all" needs a PNG texture or an explicit textureSize');
    const cells: Size[] = [];
    for (let y = 0; y < grid.y; y++) for (let x = 0; x < grid.x; x++) cells.push({ x, y });
    return cells;
  }
  if (grid) {
    for (const c of selection) {
      if (c.x >= grid.x || c.y >= grid.y) {
        throw new Error(`Tile ${c.x},${c.y} is outside the atlas grid (${grid.x}x${grid.y} cells)`);
      }
    }
  }
  return selection;
}

async function addAtlas(
  state: ServerState,
  doc: TileSetDoc,
  input: AtlasInput
): Promise<{ id: number; tilesAdded: number }> {
  const id = input.id ?? (doc.sources.size ? Math.max(...doc.sources.keys()) + 1 : 0);
  if (doc.sources.has(id)) throw new Error(`Source id ${id} already exists`);
  await loadTextureSize(state, input.texturePath, input.textureSize); // fail early if missing

  const tileSize = tileSizeOf(doc);
  const region = input.textureRegionSize ?? tileSize;
  if (region.x < 1 || region.y < 1) throw new Error("textureRegionSize must be positive");

  let subId = `TileSetAtlasSource_${id}`;
  while (doc.atlases.has(subId) || doc.rawSubs.some((raw) => attr(raw[0], "id") === subId)) subId += "_";
  const atlas: AtlasSource = {
    subId,
    textureExtId: ensureTextureExt(doc, input.texturePath),
    props: [],
    tiles: new Map(),
  };
  if (input.margins && (input.margins.x || input.margins.y)) {
    setAtlasProp(atlas, "margins", fmtVec2i(input.margins.x, input.margins.y));
  }
  if (input.separation && (input.separation.x || input.separation.y)) {
    setAtlasProp(atlas, "separation", fmtVec2i(input.separation.x, input.separation.y));
  }
  if (region.x !== tileSize.x || region.y !== tileSize.y) {
    setAtlasProp(atlas, "texture_region_size", fmtVec2i(region.x, region.y));
  }
  if (input.fullTileCollisionLayer !== undefined) requirePhysicsLayer(doc, input.fullTileCollisionLayer);

  const coords = await resolveCoords(state, doc, atlas, input.tiles, input.textureSize);
  let tilesAdded = 0;
  for (const c of coords) {
    const tile = ensureTile(atlas, c.x, c.y);
    if (!tile) continue;
    tilesAdded++;
    if (input.fullTileCollisionLayer !== undefined) {
      setCollision(doc, atlas, tile, input.fullTileCollisionLayer, undefined, false);
    }
  }
  doc.atlases.set(subId, atlas);
  doc.sources.set(id, subId);
  return { id, tilesAdded };
}

async function applyOperation(state: ServerState, doc: TileSetDoc, op: Operation): Promise<Record<string, unknown>> {
  switch (op.op) {
    case "add_atlas": {
      const result = await addAtlas(state, doc, op.atlas);
      return { op: op.op, sourceId: result.id, tilesAdded: result.tilesAdded };
    }
    case "remove_source": {
      const subId = doc.sources.get(op.sourceId);
      if (subId === undefined) throw new Error(`Source ${op.sourceId} not found`);
      doc.sources.delete(op.sourceId);
      doc.atlases.delete(subId);
      doc.rawSubs = doc.rawSubs.filter((raw) => attr(raw[0], "id") !== subId);
      return { op: op.op, sourceId: op.sourceId };
    }
    case "add_tiles": {
      const atlas = requireAtlas(doc, op.sourceId);
      const coords = await resolveCoords(state, doc, atlas, op.tiles);
      let added = 0;
      for (const c of coords) if (ensureTile(atlas, c.x, c.y)) added++;
      return { op: op.op, sourceId: op.sourceId, tilesAdded: added };
    }
    case "remove_tiles": {
      const atlas = requireAtlas(doc, op.sourceId);
      let removed = 0;
      for (const c of op.tiles) if (atlas.tiles.delete(tileKey(c.x, c.y))) removed++;
      return { op: op.op, sourceId: op.sourceId, tilesRemoved: removed };
    }
    case "set_collision": {
      const atlas = requireAtlas(doc, op.sourceId);
      requirePhysicsLayer(doc, op.physicsLayer);
      const targets =
        op.tiles === "all"
          ? [...atlas.tiles.values()]
          : op.tiles.map((c) => {
              const tile = atlas.tiles.get(tileKey(c.x, c.y));
              if (!tile) throw new Error(`Tile ${c.x},${c.y} does not exist in source ${op.sourceId}`);
              return tile;
            });
      for (const tile of targets) setCollision(doc, atlas, tile, op.physicsLayer, op.points, op.clear);
      return { op: op.op, sourceId: op.sourceId, physicsLayer: op.physicsLayer, tilesUpdated: targets.length };
    }
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

function describeTileSet(doc: TileSetDoc): Record<string, unknown> {
  const physicsLayers = Array.from({ length: countLayers(doc, "physics_layer") }, (_, i) => ({
    index: i,
    collisionLayer: Number(getResourceValue(doc, `physics_layer_${i}/collision_layer`) ?? 1),
    collisionMask: Number(getResourceValue(doc, `physics_layer_${i}/collision_mask`) ?? 1),
  }));
  const customDataLayers = Array.from({ length: countLayers(doc, "custom_data_layer") }, (_, i) => {
    const typeId = Number(getResourceValue(doc, `custom_data_layer_${i}/type`) ?? 0);
    const typeName = Object.entries(CUSTOM_DATA_TYPES).find(([, v]) => v === typeId)?.[0];
    return { index: i, name: unquote(getResourceValue(doc, `custom_data_layer_${i}/name`)), type: typeName ?? typeId };
  });
  const terrainSets = Array.from({ length: countLayers(doc, "terrain_set") }, (_, i) => {
    const mode = Number(getResourceValue(doc, `terrain_set_${i}/mode`) ?? 0);
    const terrains: Array<{ name: string; color: string }> = [];
    for (let t = 0; getResourceValue(doc, `terrain_set_${i}/terrain_${t}/name`) !== undefined; t++) {
      terrains.push({
        name: unquote(getResourceValue(doc, `terrain_set_${i}/terrain_${t}/name`)),
        color: getResourceValue(doc, `terrain_set_${i}/terrain_${t}/color`) ?? DEFAULT_TERRAIN_COLOR,
      });
    }
    return { index: i, mode: Object.entries(TERRAIN_MODES).find(([, v]) => v === mode)?.[0] ?? mode, terrains };
  });

  const sources = [...doc.sources.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([id, subId]) => {
      const atlas = doc.atlases.get(subId);
      if (!atlas) return { id, type: "other" };
      const tiles = [...atlas.tiles.values()]
        .sort((a, b) => a.y - b.y || a.x - b.x)
        .map((tile) => {
          const polygons: Record<string, Array<Array<[number, number]>>> = {};
          for (const [key, value] of tile.props) {
            const match = key.match(/^0\/physics_layer_(\d+)\/polygon_(\d+)\/points$/);
            if (match) (polygons[match[1]] ??= [])[Number(match[2])] = parsePoints(value);
          }
          const size = tileSizeInAtlas(tile);
          const entry: Record<string, unknown> = { x: tile.x, y: tile.y };
          if (size.x !== 1 || size.y !== 1) entry.sizeInAtlas = size;
          if (Object.keys(polygons).length) {
            entry.collision = Object.fromEntries(
              Object.entries(polygons).map(([layer, list]) => [layer, list.filter(Boolean)])
            );
          }
          return entry;
        });
      return {
        id,
        type: "atlas",
        texture: doc.extResources.find((ext) => ext.id === atlas.textureExtId)?.path ?? null,
        textureRegionSize: regionSizeOf(doc, atlas),
        margins: getAtlasVec(atlas, "margins"),
        separation: getAtlasVec(atlas, "separation"),
        tileCount: tiles.length,
        tiles,
      };
    });

  return { tileSize: tileSizeOf(doc), sources, physicsLayers, terrainSets, customDataLayers };
}

// ---------------------------------------------------------------------------
// TileMapLayer data
// ---------------------------------------------------------------------------

/**
 * Encode cells as a TileMapLayer.tile_map_data PackedByteArray: a 2-byte format
 * version (0) followed by 12 bytes per cell (little-endian): x int16, y int16,
 * source_id uint16, atlas_x uint16, atlas_y uint16, alternative uint16.
 */
export function encodeTileMapData(
  cells: Array<{ x: number; y: number; sourceId: number; atlasX: number; atlasY: number; alternative: number }>
): number[] {
  const buffer = Buffer.alloc(2 + cells.length * 12);
  let offset = 2;
  for (const c of cells) {
    buffer.writeInt16LE(c.x, offset);
    buffer.writeInt16LE(c.y, offset + 2);
    buffer.writeUInt16LE(c.sourceId, offset + 4);
    buffer.writeUInt16LE(c.atlasX, offset + 6);
    buffer.writeUInt16LE(c.atlasY, offset + 8);
    buffer.writeUInt16LE(c.alternative, offset + 10);
    offset += 12;
  }
  return [...buffer];
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

async function writeTileSetFile(fullPath: string, doc: TileSetDoc): Promise<void> {
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, serializeTileSetDoc(doc), "utf-8");
}

export function registerTileSetTools(tools: Map<string, ToolHandler>, state: ServerState): void {
  tools.set("godot_create_tileset", {
    description:
      'Create a Godot 4 TileSet resource (.tres) with TileSetAtlasSource sources, physics layers, terrain sets and custom data layers. Works on files, no editor needed. tiles: "all" creates a tile for every cell of the texture grid (PNG dimensions are read from the file).',
    inputSchema: createSchema,
    handler: async (args) => {
      const input = args as z.infer<typeof createSchema>;
      if (!input.path.toLowerCase().endsWith(".tres")) throw new Error("TileSet path must end with .tres");
      const fullPath = resolveProjectPath(input.path, state.projectPath);
      if (input.tileSize.x < 1 || input.tileSize.y < 1) throw new Error("tileSize must be positive");
      if (!input.overwrite) {
        const exists = await fs.access(fullPath).then(
          () => true,
          () => false
        );
        if (exists) throw new Error(`File already exists: ${input.path} (pass overwrite: true to replace it)`);
      }

      const doc = newDoc();
      const lines = doc.resourceLines;
      lines.push(["tile_size", fmtVec2i(input.tileSize.x, input.tileSize.y)]);
      input.physicsLayers.forEach((layer, i) => {
        lines.push([`physics_layer_${i}/collision_layer`, num(layer.collisionLayer)]);
        if (layer.collisionMask !== 1) lines.push([`physics_layer_${i}/collision_mask`, num(layer.collisionMask)]);
      });
      input.terrainSets.forEach((set, i) => {
        lines.push([`terrain_set_${i}/mode`, num(TERRAIN_MODES[set.mode])]);
        set.terrains.forEach((terrain, t) => {
          lines.push([`terrain_set_${i}/terrain_${t}/name`, JSON.stringify(terrain.name)]);
          lines.push([`terrain_set_${i}/terrain_${t}/color`, terrain.color ?? DEFAULT_TERRAIN_COLOR]);
        });
      });
      input.customDataLayers.forEach((layer, i) => {
        lines.push([`custom_data_layer_${i}/name`, JSON.stringify(layer.name)]);
        lines.push([`custom_data_layer_${i}/type`, num(CUSTOM_DATA_TYPES[layer.type])]);
      });

      const sources: Array<{ id: number; tilesAdded: number }> = [];
      for (const atlas of input.atlases) sources.push(await addAtlas(state, doc, atlas));
      await writeTileSetFile(fullPath, doc);
      return {
        success: true,
        path: input.path,
        tileSize: input.tileSize,
        sources: sources.map((s) => ({ id: s.id, tileCount: s.tilesAdded })),
        physicsLayerCount: input.physicsLayers.length,
        terrainSetCount: input.terrainSets.length,
        customDataLayerCount: input.customDataLayers.length,
      };
    },
  });

  tools.set("godot_read_tileset", {
    description:
      "Read a TileSet resource (.tres) and return tile size, atlas sources (texture, region size, tile coordinates, per-tile collision polygons) and physics/terrain/custom-data layers.",
    inputSchema: z.object({ path: z.string().describe("Path to the TileSet .tres") }),
    handler: async (args) => {
      const { path: resPath } = args as { path: string };
      const fullPath = resolveProjectPath(resPath, state.projectPath);
      const doc = parseTileSetDoc(await fs.readFile(fullPath, "utf-8"));
      return { path: resPath, ...describeTileSet(doc) };
    },
  });

  tools.set("godot_modify_tileset", {
    description:
      "Edit an existing TileSet .tres: add/remove atlas sources, add/remove tiles, and set (or clear) collision polygons on tiles for a physics layer (default polygon: a rectangle covering the whole tile). Operations apply in order; nothing is written if one fails.",
    inputSchema: z.object({
      path: z.string().describe("Path to the TileSet .tres"),
      operations: z.array(operationSchema).min(1),
    }),
    handler: async (args) => {
      const { path: resPath, operations } = args as { path: string; operations: Operation[] };
      const fullPath = resolveProjectPath(resPath, state.projectPath);
      const doc = parseTileSetDoc(await fs.readFile(fullPath, "utf-8"));
      const results: Array<Record<string, unknown>> = [];
      for (const op of operations) results.push(await applyOperation(state, doc, op));
      await writeTileSetFile(fullPath, doc);
      return { success: true, path: resPath, results };
    },
  });

  tools.set("godot_write_tilemap_layer", {
    description:
      "Paint a TileMapLayer node's tile_map_data in a .tscn from a 0/1 pattern (e.g. the tiles output of godot_generate_tilemap_pattern). Cells with 1 get the given atlas tile; 0 cells stay empty (or use emptyTile). Replaces the node's existing tile_map_data.",
    inputSchema: writeLayerSchema,
    handler: async (args) => {
      const input = args as z.infer<typeof writeLayerSchema>;
      const fullPath = resolveProjectPath(input.scenePath, state.projectPath);
      const scene = TscnParser.parse(await fs.readFile(fullPath, "utf-8"));
      const nodePath = normalizeSceneNodePath(scene, input.nodePath);
      const node = scene.nodes.find(
        (n) => (!n.parent || n.parent === "." ? n.name : `${n.parent}/${n.name}`) === nodePath
      );
      if (!node) throw new Error(`Node not found: ${input.nodePath}`);
      if (node.type !== "TileMapLayer") {
        throw new Error(`Node ${input.nodePath} is ${node.type ?? "an instance"}, not a TileMapLayer`);
      }

      const cells: Parameters<typeof encodeTileMapData>[0] = [];
      input.tiles.forEach((row, y) =>
        row.forEach((value, x) => {
          const chosen = value ? input.tile : input.emptyTile;
          if (!chosen) return;
          const cx = x + input.offset.x;
          const cy = y + input.offset.y;
          if (cx < -32768 || cx > 32767 || cy < -32768 || cy > 32767) {
            throw new Error(`Cell ${cx},${cy} is outside the int16 range`);
          }
          if (Math.max(chosen.sourceId, chosen.atlasX, chosen.atlasY, chosen.alternative) > 65535) {
            throw new Error("Tile ids must fit in 16 bits");
          }
          cells.push({ x: cx, y: cy, ...chosen });
        })
      );
      const bytes = encodeTileMapData(cells);
      TscnParser.modifyNode(scene, nodePath, {
        properties: { tile_map_data: { _type: "Raw", value: `PackedByteArray(${bytes.join(", ")})` } },
      });
      await fs.writeFile(fullPath, TscnParser.serialize(scene), "utf-8");
      return { success: true, scenePath: input.scenePath, nodePath, cellCount: cells.length };
    },
  });
}
