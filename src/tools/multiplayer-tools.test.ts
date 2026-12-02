import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { addAutoloadEntry, registerMultiplayerTools } from "./multiplayer-tools.js";
import type { ServerState, ToolHandler } from "../index.js";

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function setup(projectGodot = 'config_version=5\n\n[application]\n\nconfig/name="T"\n') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "multiplayer-test-"));
  directories.push(root);
  await fs.writeFile(path.join(root, "project.godot"), projectGodot);
  const tools = new Map<string, ToolHandler>();
  registerMultiplayerTools(tools, { projectPath: root } as ServerState);
  const call = (name: string, args: unknown) => {
    const tool = tools.get(name)!;
    return tool.handler(tool.inputSchema.parse(args)) as Promise<any>;
  };
  return { root, call };
}

describe("godot_generate_network_manager", () => {
  it("writes an ENet manager without touching project.godot by default", async () => {
    const { root, call } = await setup();
    const before = await fs.readFile(path.join(root, "project.godot"), "utf8");
    const result = await call("godot_generate_network_manager", { port: 9000, maxClients: 4 });
    const script = await fs.readFile(path.join(root, "scripts/network_manager.gd"), "utf8");
    expect(result.path).toBe("scripts/network_manager.gd");
    expect(script).toContain("ENetMultiplayerPeer.new()");
    expect(script).toContain("peer.create_server(port, max_clients)");
    expect(script).toContain("peer.create_client(address, port)");
    expect(script).toContain("const DEFAULT_PORT := 9000");
    expect(script).toContain("const MAX_CLIENTS := 4");
    for (const signal of ["player_connected", "player_disconnected", "connection_failed", "server_disconnected"]) {
      expect(script).toContain(`signal ${signal}`);
    }
    expect(await fs.readFile(path.join(root, "project.godot"), "utf8")).toBe(before);
  });

  it("writes a WebSocket manager using a ws:// URL", async () => {
    const { root, call } = await setup();
    await call("godot_generate_network_manager", { transport: "websocket", path: "net/nm.gd" });
    const script = await fs.readFile(path.join(root, "net/nm.gd"), "utf8");
    expect(script).toContain("WebSocketMultiplayerPeer.new()");
    expect(script).toContain('"ws://%s:%d" % [address, port]');
    expect(script).not.toContain("ENetMultiplayerPeer");
  });

  it("registers the autoload only on opt-in, preserving project.godot", async () => {
    const { root, call } = await setup();
    const result = await call("godot_generate_network_manager", { registerAutoload: true });
    expect(result.autoload.registered).toBe(true);
    const text = await fs.readFile(path.join(root, "project.godot"), "utf8");
    expect(text).toContain('[autoload]\n\nNetworkManager="*res://scripts/network_manager.gd"');
    expect(text).toContain('config/name="T"');
    // idempotent, never overwrites an existing entry
    const again = await call("godot_generate_network_manager", { registerAutoload: true });
    expect(again.autoload.registered).toBe(false);
    expect(await fs.readFile(path.join(root, "project.godot"), "utf8")).toBe(text);
  });
});

describe("addAutoloadEntry", () => {
  it("appends inside an existing section, keeps CRLF and later sections", () => {
    const input = '[autoload]\r\n\r\nSave="*res://save.gd"\r\n\r\n[display]\r\n\r\nx=1\r\n';
    const out = addAutoloadEntry(input, "NM", "res://nm.gd");
    expect(out.changed).toBe(true);
    expect(out.content).toBe(
      '[autoload]\r\n\r\nSave="*res://save.gd"\r\nNM="*res://nm.gd"\r\n\r\n[display]\r\n\r\nx=1\r\n'
    );
  });
  it("does not modify an existing same-name entry", () => {
    const input = '[autoload]\nNM="*res://other.gd"\n';
    const out = addAutoloadEntry(input, "NM", "res://nm.gd");
    expect(out.changed).toBe(false);
    expect(out.content).toBe(input);
  });
});

describe("godot_generate_multiplayer_player", () => {
  it("writes player script and scene with replication config and authority", async () => {
    const { root, call } = await setup();
    const result = await call("godot_generate_multiplayer_player", {
      replicatedProperties: ["position", "velocity"],
      spawnRootScenePath: "res://scenes/world.tscn",
    });
    expect(result.files).toEqual([
      "scripts/multiplayer_player.gd",
      "scenes/multiplayer_player.tscn",
      "scenes/world_spawner.gd",
      "scenes/world.tscn",
    ]);
    const script = await fs.readFile(path.join(root, "scripts/multiplayer_player.gd"), "utf8");
    expect(script).toContain("extends CharacterBody2D");
    expect(script).toContain("set_multiplayer_authority(name.to_int())");
    expect(script).toContain("if not is_multiplayer_authority():");
    const scene = await fs.readFile(path.join(root, "scenes/multiplayer_player.tscn"), "utf8");
    expect(scene).toContain('[sub_resource type="SceneReplicationConfig" id="replication"]');
    expect(scene).toContain('properties/0/path = NodePath(".:position")');
    expect(scene).toContain('properties/1/path = NodePath(".:velocity")');
    expect(scene).toContain("properties/1/replication_mode = 2");
    expect(scene).toContain('replication_config = SubResource("replication")');
    expect(scene).toContain('path="res://scripts/multiplayer_player.gd"');
    const world = await fs.readFile(path.join(root, "scenes/world.tscn"), "utf8");
    expect(world).toContain('_spawnable_scenes = PackedStringArray("res://scenes/multiplayer_player.tscn")');
    expect(world).toContain('spawn_path = NodePath("../Players")');
    const spawner = await fs.readFile(path.join(root, "scenes/world_spawner.gd"), "utf8");
    expect(spawner).toContain("NetworkManager.player_connected.connect");
  });

  it("supports 3D and rejects invalid property names", async () => {
    const { root, call } = await setup();
    const result = await call("godot_generate_multiplayer_player", { dimension: "3d" });
    expect(result.replicatedProperties).toEqual(["position", "rotation"]);
    expect(await fs.readFile(path.join(root, "scripts/multiplayer_player.gd"), "utf8")).toContain("CharacterBody3D");
    expect(() => call("godot_generate_multiplayer_player", { replicatedProperties: ['x"\n[node'] })).toThrow();
  });
});
