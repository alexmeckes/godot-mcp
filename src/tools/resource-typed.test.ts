import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { registerResourceTools } from "./resource-tools.js";
import { isMutatingToolName } from "../utils/tool-metadata.js";
import type { ServerState, ToolHandler } from "../index.js";

const directories: string[] = [];
afterEach(async () => { for (const dir of directories.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });

async function setup(files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "resource-typed-"));
  directories.push(root);
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  const tools = new Map<string, ToolHandler>();
  registerResourceTools(tools, { projectPath: root } as ServerState);
  const call = async (name: string, args: unknown) => {
    const tool = tools.get(name)!;
    return (await tool.handler(tool.inputSchema.parse(args))) as any;
  };
  return { root, call };
}

// Shapes as written by Godot 4.7 ResourceSaver (plus a uid header and load_steps for older formats).
const CUSTOM = `[gd_resource type="Resource" script_class="MyRes" load_steps=5 format=3 uid="uid://c1abc"]

[ext_resource type="Script" path="res://my_res.gd" id="1_ohxyc"]
[ext_resource type="Texture2D" path="res://icon.svg" id="2_8pf04"]

; keep this comment
[sub_resource type="Gradient" id="Gradient_n52uo"]
colors = PackedColorArray(1, 0, 0, 1, 0, 0, 1, 1)

[sub_resource type="StandardMaterial3D" id="StandardMaterial3D_xswyp"]
albedo_color = Color(0.5, 0.5, 0.5, 1)

[resource]
script = ExtResource("1_ohxyc")
ids = Array[int]([3, 4, 5])
tex = ExtResource("2_8pf04")
colors = PackedColorArray(1, 1, 1, 1)
table = {
"a": 1,
"b": [1, 2],
"c": Vector2(1, 2)
}
mat = SubResource("StandardMaterial3D_xswyp")
`;

describe("godot_read_resource deep view", () => {
  it("returns ext/sub resources and parsed values", async () => {
    const { call } = await setup({ "c.tres": CUSTOM });
    const r = await call("godot_read_resource", { path: "c.tres" });
    expect(r.parsed._header).toBeDefined();
    expect(r.resourceType).toBe("Resource");
    expect(r.extResources).toEqual([
      { id: "1_ohxyc", type: "Script", path: "res://my_res.gd", line: 3 },
      { id: "2_8pf04", type: "Texture2D", path: "res://icon.svg", line: 4 },
    ]);
    expect(r.subResources[1]).toMatchObject({ id: "StandardMaterial3D_xswyp", type: "StandardMaterial3D" });
    expect(r.subResources[1].properties.albedo_color).toEqual({ _type: "Color", r: 0.5, g: 0.5, b: 0.5, a: 1 });
    expect(r.subResources[0].properties.colors).toEqual({ _type: "PackedColorArray", values: [1, 0, 0, 1, 0, 0, 1, 1] });
    expect(r.properties.script).toEqual({ _type: "ExtResource", id: "1_ohxyc" });
    expect(r.properties.ids).toEqual({ _type: "Array", elementType: "int", values: [3, 4, 5] });
    expect(r.properties.table).toEqual({ a: 1, b: [1, 2], c: { _type: "Vector2", x: 1, y: 2 } });
    expect(r.properties.mat).toEqual({ _type: "SubResource", id: "StandardMaterial3D_xswyp" });
    expect(r.rawProperties.ids).toBe("Array[int]([3, 4, 5])");
  });
  it("keeps unknown literals raw", async () => {
    const { call } = await setup({ "x.tres": `[gd_resource type="Resource" format=3]\n\n[resource]\nt = Transform2D(1, 0, 0, 1, 0, 0)\nd = Dictionary[String, int]({\n"a": 1\n})\nn = &"foo"\n` });
    const r = await call("godot_read_resource", { path: "x.tres" });
    expect(r.properties.t).toEqual({ _type: "Transform2D", values: [1, 0, 0, 1, 0, 0] });
    expect(r.properties.d._type).toBe("Raw");
    expect(r.properties.n).toEqual({ _type: "StringName", value: "foo" });
  });
});

describe("godot_modify_resource", () => {
  it("edits main and sub resource properties preserving everything else", async () => {
    const { root, call } = await setup({ "c.tres": CUSTOM });
    await call("godot_modify_resource", {
      path: "c.tres",
      set: { ids: "Array[int]([9])", table: { z: 1 }, resource_name: "hi", extra: 7 },
      remove: ["colors"],
    });
    await call("godot_modify_resource", { path: "c.tres", subResource: "StandardMaterial3D_xswyp", set: { albedo_color: "Color(1, 0, 0, 1)", metallic: 0.5 } });
    const text = await fs.readFile(path.join(root, "c.tres"), "utf8");
    const expected = CUSTOM
      .replace("ids = Array[int]([3, 4, 5])", "ids = Array[int]([9])")
      .replace("colors = PackedColorArray(1, 1, 1, 1)\n", "")
      .replace(/table = \{[\s\S]*?\n\}/, 'table = {"z": 1}')
      .replace("albedo_color = Color(0.5, 0.5, 0.5, 1)", "albedo_color = Color(1, 0, 0, 1)\nmetallic = 0.5")
      .replace('mat = SubResource("StandardMaterial3D_xswyp")\n', 'mat = SubResource("StandardMaterial3D_xswyp")\nresource_name = "hi"\nextra = 7\n');
    expect(text).toBe(expected);
  });
  it("preserves CRLF and quotes plain strings", async () => {
    const { root, call } = await setup({ "c.tres": CUSTOM.replace(/\n/g, "\r\n") });
    await call("godot_modify_resource", { path: "c.tres", set: { resource_name: 'a"b', ids: "[]" } });
    const text = await fs.readFile(path.join(root, "c.tres"), "utf8");
    expect(text).toContain('resource_name = "a\\"b"\r\n');
    expect(text.replace(/\r\n/g, "").includes("\n")).toBe(false);
  });
  it("adds/removes ext_resources and fixes load_steps", async () => {
    const { root, call } = await setup({ "c.tres": CUSTOM });
    const added = await call("godot_modify_resource", {
      path: "c.tres",
      addExtResources: [{ type: "Texture2D", path: "res://b.png" }],
    });
    expect(added.addedExtResources).toHaveLength(1);
    expect(added.loadSteps).toEqual({ from: 5, to: 6 });
    let text = await fs.readFile(path.join(root, "c.tres"), "utf8");
    const id = added.addedExtResources[0].id;
    expect(text).toContain(`[ext_resource type="Texture2D" path="res://b.png" id="${id}"]\n\n; keep`);
    await expect(call("godot_modify_resource", { path: "c.tres", removeExtResources: ["1_ohxyc"] })).rejects.toThrow(/still referenced/);
    await call("godot_modify_resource", { path: "c.tres", removeExtResources: [id, "2_8pf04"], remove: ["tex"] });
    text = await fs.readFile(path.join(root, "c.tres"), "utf8");
    expect(text).not.toContain("2_8pf04");
    expect(text).toContain("load_steps=4");
  });
  it("does not add load_steps when absent and handles files without ext_resources", async () => {
    const { root, call } = await setup({ "t.tres": `[gd_resource type="Theme" format=3]\n\n[resource]\n` });
    await call("godot_modify_resource", { path: "t.tres", addExtResources: [{ type: "Script", path: "res://s.gd", id: "1_a" }], set: { script: 'ExtResource("1_a")' } });
    expect(await fs.readFile(path.join(root, "t.tres"), "utf8")).toBe(`[gd_resource type="Theme" format=3]\n\n[ext_resource type="Script" path="res://s.gd" id="1_a"]\n\n[resource]\nscript = ExtResource("1_a")\n`);
  });
  it("errors on missing targets", async () => {
    const { call } = await setup({ "c.tres": CUSTOM });
    await expect(call("godot_modify_resource", { path: "c.tres", subResource: "nope", set: { a: 1 } })).rejects.toThrow(/not found/);
    await expect(call("godot_modify_resource", { path: "c.tres", remove: ["nope"] })).rejects.toThrow(/not found/);
  });
});

describe("godot_check_references", () => {
  it("is classified read-only", () => {
    expect(isMutatingToolName("godot_check_references")).toBe(false);
    expect(isMutatingToolName("godot_modify_resource")).toBe(true);
  });
  it("reports missing paths, unresolved uids and mismatches", async () => {
    const { call } = await setup({
      "ok.gd": "extends Node\n",
      "ok.gd.uid": "uid://okgd1\n",
      "tex.png": "x",
      "tex.png.import": '[remap]\n\nimporter="texture"\nuid="uid://textur1"\n',
      "scene.tscn": `[gd_scene load_steps=5 format=3 uid="uid://scene1"]

[ext_resource type="Script" uid="uid://okgd1" path="res://ok.gd" id="1"]
[ext_resource type="Texture2D" uid="uid://textur1" path="res://tex.png" id="2"]
[ext_resource type="Texture2D" path="res://gone.png" id="3"]
[ext_resource type="Script" uid="uid://nope1" path="res://ok.gd" id="4"]
[ext_resource type="Script" uid="uid://okgd1" path="res://elsewhere.gd" id="5"]
[ext_resource type="Script" uid="uid://nope2" path="res://missing.gd" id="6"]

[node name="N" type="Node"]
`,
      "res.tres": `[gd_resource type="Resource" format=3]\n\n[ext_resource type="PackedScene" uid="uid://scene1" path="res://scene.tscn" id="1"]\n\n[resource]\n`,
      "code.gd": `extends Node\nconst A = preload("res://ok.gd")\nvar b = load("res://nope.gd")\nvar c = load("uid://zzz9")\n# load("res://commented.gd")\n`,
      ".godot/cache.tscn": `[ext_resource path="res://ignored.png"]`,
    });
    const r = await call("godot_check_references", {});
    expect(r.filesScanned).toBe(4);
    const key = (i: any) => `${i.file}:${i.line}:${i.kind}`;
    expect(r.issues.map(key).sort()).toEqual([
      "res://code.gd:3:missing_path",
      "res://code.gd:4:unresolved_uid",
      "res://scene.tscn:5:missing_path",
      "res://scene.tscn:6:unresolved_uid",
      "res://scene.tscn:7:uid_path_mismatch",
      "res://scene.tscn:8:missing_path",
      "res://scene.tscn:8:unresolved_uid",
    ].sort());
    const noScripts = await call("godot_check_references", { includeScripts: false });
    expect(noScripts.issues.every((i: any) => !i.file.endsWith(".gd"))).toBe(true);
  });
});
