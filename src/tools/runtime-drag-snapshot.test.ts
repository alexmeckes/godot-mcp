import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { disposeEditorConnection, registerEditorTools } from "./editor-tools.js";

let project: string;
let server: WebSocketServer;
let tools: Map<string, any>;
let received: Array<{ method: string; params: any }>;
const token = "c".repeat(64);
const call = (name: string, args = {}) => {
  const tool = tools.get(name);
  return tool.handler(tool.inputSchema.parse(args));
};

beforeEach(async () => {
  project = await mkdtemp(join(tmpdir(), "godot-runtime-drag-test-"));
  await mkdir(join(project, ".godot"));
  received = [];
  server = new WebSocketServer({
    port: 0,
    host: "127.0.0.1",
    handleProtocols: (protocols) => (protocols.has(`godot-ai-bridge.${token}`) ? `godot-ai-bridge.${token}` : false),
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.method !== "initialize") received.push({ method: message.method, params: message.params });
      socket.send(JSON.stringify({ id: message.id, result: { ok: true, method: message.method } }));
    });
  });
  const state: any = { projectPath: project, editorConnected: false, editorPort: (server.address() as any).port };
  await writeFile(join(project, ".godot", "godot-ai-bridge.json"), JSON.stringify({ token, port: state.editorPort }), { mode: 0o600 });
  tools = new Map();
  registerEditorTools(tools as any, state);
  expect(await tools.get("godot_connect")!.handler({})).toMatchObject({ success: true });
});

afterEach(async () => {
  await disposeEditorConnection();
  for (const client of server.clients) client.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(project, { recursive: true, force: true });
});

describe("runtime drag, snapshot and restore tools", () => {
  it("applies drag defaults and forwards coordinates", async () => {
    await call("godot_runtime_drag", { fromX: 1, fromY: 2, toX: 30, toY: 40 });
    expect(received.at(-1)).toEqual({
      method: "runtime.drag",
      params: { fromX: 1, fromY: 2, toX: 30, toY: 40, button: 1, steps: 10, holdFrames: 1 },
    });
  });

  it("validates drag arguments", () => {
    const schema = tools.get("godot_runtime_drag")!.inputSchema;
    expect(schema.safeParse({ fromX: 0, fromY: 0, toX: 1 }).success).toBe(false);
    expect(schema.safeParse({ fromX: 0, fromY: 0, toX: 1, toY: 1, steps: 0 }).success).toBe(false);
    expect(schema.safeParse({ fromX: 0, fromY: 0, toX: 1, toY: 1, steps: 5000 }).success).toBe(false);
    expect(schema.safeParse({ fromX: 0, fromY: 0, toX: 1, toY: 1, holdFrames: 0 }).success).toBe(true);
  });

  it("forwards snapshot and restore parameters with defaults", async () => {
    await call("godot_runtime_snapshot");
    expect(received.at(-1)).toEqual({ method: "runtime.snapshot", params: { name: "default", paths: [] } });
    await call("godot_runtime_snapshot", { name: "a", paths: ["Player"] });
    expect(received.at(-1)).toEqual({ method: "runtime.snapshot", params: { name: "a", paths: ["Player"] } });
    await call("godot_runtime_restore");
    expect(received.at(-1)).toEqual({ method: "runtime.restore", params: { name: "default", reloadScene: true } });
    await call("godot_runtime_restore", { name: "a", reloadScene: false });
    expect(received.at(-1)).toEqual({ method: "runtime.restore", params: { name: "a", reloadScene: false } });
  });
});
