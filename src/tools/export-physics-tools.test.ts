import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { registerExportTools } from "./export-tools.js";
import { registerPhysicsTools, bitmaskToLayers, layersToBitmask } from "./physics-tools.js";
import type { ServerState, ToolHandler } from "../index.js";

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "export-physics-"));
  directories.push(root);
  const tools = new Map<string, ToolHandler>();
  const state = { projectPath: root } as ServerState;
  registerExportTools(tools, state);
  registerPhysicsTools(tools, state);
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name)!;
    return (await tool.handler(tool.inputSchema.parse(args))) as any;
  };
  return { root, call };
}

describe("export preset tools", () => {
  it("creates, updates, lists and removes presets while preserving others", async () => {
    const { root, call } = await setup();
    expect((await call("godot_list_export_presets", {})).presetCount).toBe(0);

    await call("godot_set_export_preset", {
      name: "Web", platform: "Web", exportPath: "build/index.html",
      options: { "variant/thread_support": true, "html/head_include": "<b>\"x\"</b>" },
    });
    await call("godot_set_export_preset", { name: "Win", platform: "Windows Desktop", exportFilter: "scenes", includeFilter: "*.json" });
    await call("godot_set_export_preset", { name: "Linux", platform: "Linux" });

    const updated = await call("godot_set_export_preset", {
      name: "Web", runnable: false, options: { "variant/extensions_support": false },
    });
    expect(updated.created).toBe(false);
    expect(updated.preset.options).toEqual({
      "variant/thread_support": true,
      "html/head_include": "<b>\"x\"</b>",
      "variant/extensions_support": false,
    });
    expect(updated.preset.runnable).toBe(false);
    expect(updated.preset.export_path).toBe("build/index.html");

    const text = await fs.readFile(path.join(root, "export_presets.cfg"), "utf8");
    expect(text).toContain('[preset.1]\n\nname="Win"\nplatform="Windows Desktop"');
    expect(text).toContain("[preset.0.options]");

    await call("godot_remove_export_preset", { name: "Web" });
    const listed = await call("godot_list_export_presets", {});
    expect(listed.presets.map((p: any) => [p.index, p.name])).toEqual([[0, "Win"], [1, "Linux"]]);
    expect(listed.presets[0].export_filter).toBe("scenes");
    expect(listed.presets[0].include_filter).toBe("*.json");
    await expect(call("godot_remove_export_preset", { name: "Web" })).rejects.toThrow(/not found/);
  });

  it("requires a platform when creating", async () => {
    const { call } = await setup();
    await expect(call("godot_set_export_preset", { name: "X" })).rejects.toThrow(/platform/);
  });
});

describe("physics layer tools", () => {
  it("round-trips layer names and preserves project.godot", async () => {
    const { root, call } = await setup();
    const file = path.join(root, "project.godot");
    await fs.writeFile(file, 'config_version=5\n\n[application]\n\nconfig/name="T"\n', "utf8");

    await call("godot_set_physics_layer_name", { layerType: "2d_physics", layer: 3, name: "Enemy" });
    await call("godot_set_physics_layer_name", { layerType: "2d_physics", layer: 1, name: "Player" });
    await call("godot_set_physics_layer_name", { layerType: "3d_physics", layer: 2, name: "World" });
    let text = await fs.readFile(file, "utf8");
    expect(text).toContain('config/name="T"');
    expect(text).toContain('[layer_names]\n\n2d_physics/layer_1="Player"\n2d_physics/layer_3="Enemy"\n3d_physics/layer_2="World"');

    const listed = await call("godot_list_physics_layers", {});
    expect(listed.layers["2d_physics"]).toEqual([
      { layer: 1, name: "Player", bit: 1 },
      { layer: 3, name: "Enemy", bit: 4 },
    ]);

    await call("godot_set_physics_layer_name", { layerType: "2d_physics", layer: 3, name: "" });
    await call("godot_set_physics_layer_name", { layerType: "2d_physics", layer: 1, name: "" });
    await call("godot_set_physics_layer_name", { layerType: "3d_physics", layer: 2, name: "" });
    text = await fs.readFile(file, "utf8");
    expect(text).not.toContain("layer_names");
    expect(text).toContain('config/name="T"');
  });

  it("computes bitmasks", () => {
    expect(layersToBitmask([1, 3])).toBe(5);
    expect(layersToBitmask([32])).toBe(2147483648);
    expect(bitmaskToLayers(5)).toEqual([1, 3]);
    expect(bitmaskToLayers(2147483648 + 1)).toEqual([1, 32]);
  });

  it("sets and decodes collision layers by number and name", async () => {
    const { root, call } = await setup();
    await fs.writeFile(
      path.join(root, "project.godot"),
      'config_version=5\n\n[layer_names]\n\n2d_physics/layer_1="Player"\n2d_physics/layer_3="Enemy"\n',
      "utf8"
    );
    await fs.writeFile(
      path.join(root, "main.tscn"),
      '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n\n[node name="Body" type="CharacterBody2D" parent="."]\nposition = Vector2(1, 2)\n\n[node name="Ray" type="RayCast2D" parent="Body"]\n\n[node name="Label" type="Label" parent="."]\n',
      "utf8"
    );
    const res = await call("godot_set_collision_layers", {
      scenePath: "main.tscn", nodePath: "Body", layers: ["Player"], mask: ["Enemy", 2],
    });
    expect(res).toMatchObject({ collision_layer: 1, collision_mask: 6, mask: [2, 3] });
    const text = await fs.readFile(path.join(root, "main.tscn"), "utf8");
    expect(text).toContain("collision_layer = 1");
    expect(text).toContain("collision_mask = 6");
    expect(text).toContain("position = Vector2(1, 2)");

    await call("godot_set_collision_layers", { scenePath: "main.tscn", nodePath: "Body/Ray", mask: [32] });
    await expect(call("godot_set_collision_layers", { scenePath: "main.tscn", nodePath: "Body/Ray", layers: [1] })).rejects.toThrow(/only has collision_mask/);
    await expect(call("godot_set_collision_layers", { scenePath: "main.tscn", nodePath: "Label", layers: [1] })).rejects.toThrow(/no collision layers/);
    await expect(call("godot_set_collision_layers", { scenePath: "main.tscn", nodePath: "Body", layers: ["Nope"] })).rejects.toThrow(/Unknown/);

    const got = await call("godot_get_collision_layers", { scenePath: "main.tscn" });
    expect(got.nodes.map((n: any) => n.path)).toEqual(["Body", "Body/Ray"]);
    expect(got.nodes[0].layers).toEqual([{ layer: 1, name: "Player" }]);
    expect(got.nodes[0].mask).toEqual([{ layer: 2, name: null }, { layer: 3, name: "Enemy" }]);
    expect(got.nodes[1].collision_mask).toBe(2147483648);
  });
});
