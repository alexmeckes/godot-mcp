import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { disposeEditorConnection, registerEditorTools } from "./editor-tools.js";

const NO_SESSION = "No active runtime debug session. Run a scene before using runtime automation tools.";

let project: string;
let server: WebSocketServer;
let tools: Map<string, any>;
let state: any;
let runtimeResponse: { result?: unknown; error?: { message: string } };
const token = "a".repeat(64);
const call = (name: string, args = {}) => tools.get(name).handler(args);

beforeEach(async () => {
  project = await mkdtemp(join(tmpdir(), "godot-runtime-status-test-"));
  await mkdir(join(project, ".godot"));
  runtimeResponse = { error: { message: NO_SESSION } };
  server = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: (protocols) => protocols.has(`godot-ai-bridge.${token}`) ? `godot-ai-bridge.${token}` : false });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.method === "initialize") {
        socket.send(JSON.stringify({ id: message.id, result: { server: "test-bridge" } }));
      } else if (String(message.method).startsWith("runtime.")) {
        socket.send(JSON.stringify({ id: message.id, ...runtimeResponse }));
      }
    });
  });
  state = { projectPath: project, editorConnected: false, editorPort: (server.address() as any).port };
  await writeFile(join(project, ".godot", "godot-ai-bridge.json"), JSON.stringify({ token, port: state.editorPort }), { mode: 0o600 });
  tools = new Map();
  registerEditorTools(tools, state);
  await call("godot_connect");
});

afterEach(async () => {
  await disposeEditorConnection();
  for (const client of server.clients) client.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(project, { recursive: true, force: true });
});

describe("godot_runtime_status without a running game", () => {
  it("reports running: false instead of throwing when no session exists", async () => {
    expect(await call("godot_runtime_status")).toEqual({
      running: false,
      message: "No active runtime debug session. Run a scene first.",
    });
  });

  it("adds running: true to the bridge result", async () => {
    runtimeResponse = { result: { harness: true, viewport: { width: 640, height: 480 } } };
    expect(await call("godot_runtime_status")).toEqual({
      running: true,
      harness: true,
      viewport: { width: 640, height: 480 },
    });
  });

  it("rethrows unrelated errors", async () => {
    runtimeResponse = { error: { message: "Timed out waiting for runtime response" } };
    await expect(call("godot_runtime_status")).rejects.toThrow("Timed out waiting");
  });

  it("keeps other runtime tools failing when no session exists", async () => {
    await expect(call("godot_runtime_wait", { frames: 1 })).rejects.toThrow("No active runtime debug session");
  });
});
