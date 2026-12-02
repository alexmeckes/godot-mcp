import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { deflateSync } from "node:zlib";
import { atlasGridSize, encodeTileMapData, readPngSize, registerTileSetTools } from "./tileset-tools.js";
import type { ServerState, ToolHandler } from "../index.js";

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

function crc32(buffer: Buffer): number {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return ~crc >>> 0;
}

/** Minimal valid RGBA PNG filled with one color. */
function makePng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 4, 0xff)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tileset-test-"));
  directories.push(root);
  await fs.writeFile(path.join(root, "tiles.png"), makePng(32, 16));
  const tools = new Map<string, ToolHandler>();
  registerTileSetTools(tools, { projectPath: root } as ServerState);
  const call = async (name: string, args: unknown) => {
    const tool = tools.get(name)!;
    return (await tool.handler(tool.inputSchema.parse(args))) as any;
  };
  return { root, call };
}

describe("tileset helpers", () => {
  it("reads PNG dimensions from the header and rejects other data", () => {
    expect(readPngSize(makePng(32, 16))).toEqual({ width: 32, height: 16 });
    expect(() => readPngSize(Buffer.from("not a png at all, definitely not"))).toThrow(/PNG/);
  });

  it("computes the atlas grid like Godot", () => {
    expect(atlasGridSize({ x: 32, y: 16 }, { x: 16, y: 16 }, { x: 0, y: 0 }, { x: 0, y: 0 })).toEqual({ x: 2, y: 1 });
    expect(atlasGridSize({ x: 32, y: 16 }, { x: 8, y: 8 }, { x: 1, y: 2 }, { x: 3, y: 4 })).toEqual({ x: 3, y: 1 });
  });

  it("encodes tile_map_data as format 0 plus 12 bytes per cell", () => {
    expect(encodeTileMapData([{ x: -1, y: 5, sourceId: 3, atlasX: 1, atlasY: 0, alternative: 0 }])).toEqual([
      0, 0, 255, 255, 5, 0, 3, 0, 1, 0, 0, 0, 0, 0,
    ]);
  });
});

describe("tileset tools", () => {
  it("creates a TileSet with 'all' tiles, layers and collision, and reads it back", async () => {
    const { root, call } = await setup();
    const created = await call("godot_create_tileset", {
      path: "res://ts/world.tres",
      tileSize: { x: 16, y: 16 },
      physicsLayers: [{ collisionLayer: 2, collisionMask: 4 }],
      terrainSets: [{ mode: "corners", terrains: [{ name: "grass", color: "Color(0, 1, 0, 1)" }] }],
      customDataLayers: [{ name: "hp", type: "int" }],
      atlases: [{ texturePath: "res://tiles.png", tiles: "all", fullTileCollisionLayer: 0 }],
    });
    expect(created.sources).toEqual([{ id: 0, tileCount: 2 }]);
    const text = await fs.readFile(path.join(root, "ts", "world.tres"), "utf8");
    expect(text).toContain('[gd_resource type="TileSet" format=3]');
    expect(text).toContain('[ext_resource type="Texture2D" path="res://tiles.png"');
    expect(text).toContain("0:0/0 = 0");
    expect(text).toContain("1:0/0/physics_layer_0/polygon_0/points = PackedVector2Array(-8, -8, 8, -8, 8, 8, -8, 8)");
    expect(text).toContain("physics_layer_0/collision_mask = 4");
    expect(text).toContain("terrain_set_0/mode = 1");
    expect(text).toContain("custom_data_layer_0/type = 2");
    expect(text).toContain('sources/0 = SubResource("TileSetAtlasSource_0")');

    const read = await call("godot_read_tileset", { path: "res://ts/world.tres" });
    expect(read.tileSize).toEqual({ x: 16, y: 16 });
    expect(read.physicsLayers).toEqual([{ index: 0, collisionLayer: 2, collisionMask: 4 }]);
    expect(read.customDataLayers).toEqual([{ index: 0, name: "hp", type: "int" }]);
    expect(read.terrainSets[0].mode).toBe("corners");
    expect(read.sources[0].texture).toBe("res://tiles.png");
    expect(read.sources[0].tiles.map((t: any) => [t.x, t.y])).toEqual([[0, 0], [1, 0]]);
    expect(read.sources[0].tiles[1].collision).toEqual({ "0": [[[-8, -8], [8, -8], [8, 8], [-8, 8]]] });
  });

  it("honors region size, margins and separation, and rejects bad input", async () => {
    const { call } = await setup();
    const result = await call("godot_create_tileset", {
      path: "res://a.tres",
      tileSize: { x: 32, y: 24 },
      atlases: [
        { texturePath: "res://tiles.png", textureRegionSize: { x: 8, y: 8 }, margins: { x: 1, y: 2 }, separation: { x: 3, y: 4 } },
      ],
    });
    expect(result.sources[0].tileCount).toBe(3);
    const read = await call("godot_read_tileset", { path: "res://a.tres" });
    expect(read.sources[0]).toMatchObject({
      textureRegionSize: { x: 8, y: 8 },
      margins: { x: 1, y: 2 },
      separation: { x: 3, y: 4 },
    });
    await expect(
      call("godot_create_tileset", {
        path: "res://b.tres",
        tileSize: { x: 16, y: 16 },
        atlases: [{ texturePath: "res://tiles.png", tiles: [{ x: 2, y: 0 }] }],
      })
    ).rejects.toThrow(/outside the atlas grid/);
    await expect(
      call("godot_create_tileset", {
        path: "res://c.tres",
        tileSize: { x: 16, y: 16 },
        atlases: [{ texturePath: "res://missing.png" }],
      })
    ).rejects.toThrow(/Texture not found/);
  });

  it("refuses to overwrite unless asked", async () => {
    const { call } = await setup();
    const args = { path: "res://x.tres", tileSize: { x: 16, y: 16 } };
    await call("godot_create_tileset", args);
    await expect(call("godot_create_tileset", args)).rejects.toThrow(/already exists/);
    await call("godot_create_tileset", { ...args, overwrite: true });
  });

  it("modifies sources, tiles and collision", async () => {
    const { call } = await setup();
    await call("godot_create_tileset", {
      path: "res://m.tres",
      tileSize: { x: 16, y: 16 },
      physicsLayers: [{}],
      atlases: [{ texturePath: "res://tiles.png", tiles: [{ x: 0, y: 0 }] }],
    });
    const result = await call("godot_modify_tileset", {
      path: "res://m.tres",
      operations: [
        { op: "add_tiles", sourceId: 0, tiles: "all" },
        { op: "set_collision", sourceId: 0, tiles: [{ x: 1, y: 0 }] },
        { op: "add_atlas", atlas: { texturePath: "res://tiles.png", id: 5, tiles: [{ x: 1, y: 0 }] } },
        { op: "set_collision", sourceId: 5, tiles: "all", points: [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 4 }] },
        { op: "remove_tiles", sourceId: 0, tiles: [{ x: 0, y: 0 }] },
      ],
    });
    expect(result.results[0].tilesAdded).toBe(1);
    let read = await call("godot_read_tileset", { path: "res://m.tres" });
    expect(read.sources.map((s: any) => s.id)).toEqual([0, 5]);
    expect(read.sources[0].tiles).toHaveLength(1);
    expect(read.sources[0].tiles[0].collision["0"]).toHaveLength(1);
    expect(read.sources[1].tiles[0].collision["0"][0]).toEqual([[0, 0], [4, 0], [4, 4]]);

    await call("godot_modify_tileset", {
      path: "res://m.tres",
      operations: [{ op: "set_collision", sourceId: 0, tiles: "all", clear: true }, { op: "remove_source", sourceId: 5 }],
    });
    read = await call("godot_read_tileset", { path: "res://m.tres" });
    expect(read.sources).toHaveLength(1);
    expect(read.sources[0].tiles[0].collision).toBeUndefined();
  });

  it("validates modify operations and writes nothing on failure", async () => {
    const { root, call } = await setup();
    await call("godot_create_tileset", {
      path: "res://v.tres",
      tileSize: { x: 16, y: 16 },
      atlases: [{ texturePath: "res://tiles.png" }],
    });
    const before = await fs.readFile(path.join(root, "v.tres"), "utf8");
    await expect(
      call("godot_modify_tileset", {
        path: "res://v.tres",
        operations: [
          { op: "remove_tiles", sourceId: 0, tiles: [{ x: 0, y: 0 }] },
          { op: "set_collision", sourceId: 0, tiles: "all" },
        ],
      })
    ).rejects.toThrow(/Physics layer 0 does not exist/);
    await expect(
      call("godot_modify_tileset", { path: "res://v.tres", operations: [{ op: "add_tiles", sourceId: 9, tiles: "all" }] })
    ).rejects.toThrow(/Source 9 not found/);
    expect(await fs.readFile(path.join(root, "v.tres"), "utf8")).toBe(before);
  });

  it("preserves Godot-written content it does not edit", async () => {
    const { root, call } = await setup();
    const godot = [
      '[gd_resource type="TileSet" format=3 uid="uid://abc"]',
      "",
      '[ext_resource type="Texture2D" uid="uid://tex" path="res://tiles.png" id="1_mdrac"]',
      "",
      '[sub_resource type="TileSetAtlasSource" id="TileSetAtlasSource_nn1bu"]',
      'texture = ExtResource("1_mdrac")',
      "use_texture_padding = false",
      "0:0/0 = 0",
      "0:0/0/physics_layer_0/polygon_0/points = PackedVector2Array(-8, -8, 8, -8, 8, 8, -8, 8)",
      "1:0/0 = 0",
      "",
      "[resource]",
      "physics_layer_0/collision_layer = 2",
      'sources/3 = SubResource("TileSetAtlasSource_nn1bu")',
      "",
    ].join("\n");
    await fs.writeFile(path.join(root, "g.tres"), godot);
    await call("godot_modify_tileset", {
      path: "res://g.tres",
      operations: [{ op: "remove_tiles", sourceId: 3, tiles: [{ x: 1, y: 0 }] }],
    });
    const text = await fs.readFile(path.join(root, "g.tres"), "utf8");
    expect(text).toContain('uid="uid://tex"');
    expect(text).toContain("use_texture_padding = false");
    expect(text).toContain("0:0/0/physics_layer_0/polygon_0/points");
    expect(text).not.toContain("1:0/0");
    expect(text).toContain('sources/3 = SubResource("TileSetAtlasSource_nn1bu")');
  });

  it("rejects non-TileSet resources", async () => {
    const { root, call } = await setup();
    await fs.writeFile(path.join(root, "o.tres"), '[gd_resource type="Theme" format=3]\n\n[resource]\n');
    await expect(call("godot_read_tileset", { path: "res://o.tres" })).rejects.toThrow(/Not a TileSet/);
  });

  it("paints a TileMapLayer from a 0/1 pattern", async () => {
    const { root, call } = await setup();
    await fs.writeFile(
      path.join(root, "s.tscn"),
      '[gd_scene format=3]\n\n[node name="Root" type="Node2D"]\n\n[node name="L" type="TileMapLayer" parent="."]\n'
    );
    const res = await call("godot_write_tilemap_layer", {
      scenePath: "res://s.tscn",
      nodePath: "L",
      tiles: [[1, 0], [0, 1]],
      tile: { sourceId: 3, atlasX: 1, atlasY: 0 },
      offset: { x: -1, y: 5 },
    });
    expect(res.cellCount).toBe(2);
    const text = await fs.readFile(path.join(root, "s.tscn"), "utf8");
    expect(text).toContain(
      "tile_map_data = PackedByteArray(0, 0, 255, 255, 5, 0, 3, 0, 1, 0, 0, 0, 0, 0, 0, 0, 6, 0, 3, 0, 1, 0, 0, 0, 0, 0)"
    );
    await expect(
      call("godot_write_tilemap_layer", { scenePath: "res://s.tscn", nodePath: "Root", tiles: [[1]] })
    ).rejects.toThrow(/not a TileMapLayer/);
  });
});
