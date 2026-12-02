import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { disposeEditorConnection, registerEditorTools } from "./editor-tools.js";
import { isMutatingToolName } from "../utils/tool-metadata.js";

let project: string;
let server: WebSocketServer;
let tools: Map<string, any>;
let received: any[];
const token = "c".repeat(64);

beforeEach(async () => {
  project = await mkdtemp(join(tmpdir(), "godot-navbake-test-"));
  await mkdir(join(project, ".godot"));
  received = [];
  server = new WebSocketServer({
    port: 0,
    host: "127.0.0.1",
    handleProtocols: (protocols) =>
      protocols.has(`godot-ai-bridge.${token}`) ? `godot-ai-bridge.${token}` : false,
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.method === "initialize") {
        socket.send(JSON.stringify({ id: message.id, result: { server: "test-bridge" } }));
      } else if (message.method === "navigation.bake") {
        received.push(message.params);
        socket.send(
          JSON.stringify({ id: message.id, result: { region_count: 0, regions: [], saved: false } })
        );
      }
    });
  });
  const port = (server.address() as any).port;
  await writeFile(join(project, ".godot", "godot-ai-bridge.json"), JSON.stringify({ token, port }), {
    mode: 0o600,
  });
  tools = new Map();
  registerEditorTools(tools as any, { projectPath: project, editorConnected: false, editorPort: port });
});

afterEach(async () => {
  await disposeEditorConnection();
  for (const client of server.clients) client.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(project, { recursive: true, force: true });
});

describe("godot_editor_bake_navigation", () => {
  it("defaults save to false and treats nodePath as optional", () => {
    const tool = tools.get("godot_editor_bake_navigation");
    expect(tool.inputSchema.parse({})).toEqual({ save: false });
    expect(tool.inputSchema.parse({ nodePath: "Main/Region", save: true })).toEqual({
      nodePath: "Main/Region",
      save: true,
    });
  });

  it("is classified as a mutating tool", () => {
    expect(isMutatingToolName("godot_editor_bake_navigation")).toBe(true);
  });

  it("sends navigation.bake with the mapped params", async () => {
    await tools.get("godot_connect").handler({});
    const tool = tools.get("godot_editor_bake_navigation");
    const result = await tool.handler(tool.inputSchema.parse({ nodePath: "Main/Region", save: true }));
    expect(result).toMatchObject({ region_count: 0 });
    expect(received).toEqual([{ path: "Main/Region", save: true }]);
  });
});
