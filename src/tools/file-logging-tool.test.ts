import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import type { ServerState, ToolHandler } from "../index.js";
import { registerEditorTools } from "./editor-tools.js";
import { isMutatingToolName } from "../utils/tool-metadata.js";

const source = fs.readFileSync(
  path.join(process.cwd(), "addons/godot_ai_bridge/message_handler.gd"),
  "utf-8"
);

function readFunction(name: string): string {
  const start = source.indexOf(`func ${name}`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = source.indexOf("\nfunc ", start + 1);
  return source.slice(start, end === -1 ? undefined : end);
}

function getTool(): ToolHandler {
  const tools = new Map<string, ToolHandler>();
  const state: ServerState = { projectPath: process.cwd(), editorConnected: false, editorPort: 6550 };
  registerEditorTools(tools, state);
  const tool = tools.get("godot_editor_configure_file_logging");
  expect(tool).toBeDefined();
  return tool!;
}

describe("godot_editor_configure_file_logging", () => {
  it("is a mutating bridge tool with an optional boolean input", () => {
    const tool = getTool();
    expect(isMutatingToolName("godot_editor_configure_file_logging")).toBe(true);
    expect(() => tool.inputSchema.parse({})).toThrow();
    expect(tool.inputSchema.parse({ enable: false })).toEqual({ enable: false });
    expect(tool.inputSchema.parse({ enable: true })).toEqual({ enable: true });
    expect(() => tool.inputSchema.parse({ enable: "yes" })).toThrow();
  });

  it("requires an editor connection", async () => {
    const tool = getTool();
    await expect(tool.handler({ enable: true })).rejects.toThrow();
  });

  it("sets the resolved setting key and its .pc override in the bridge", () => {
    expect(source).toContain('"project.file_logging":');
    const body = readFunction("_handle_configure_file_logging");
    expect(body).toContain("-32602");
    expect(body).toContain("TYPE_BOOL");
    expect(body).toContain("_file_logging_setting_key()");
    expect(body).toContain('setting_key + ".pc"');
    expect(body).toContain("has_setting(override_key)");
    expect(body).toContain('"override_setting"');
    expect(body).toContain("ProjectSettings.save()");
    expect(body).toContain('"setting": setting_key');
  });

  it("is never invoked by capture status or log reading", () => {
    for (const name of ["_runtime_capture_status", "_file_logging_setting_key", "_is_file_logging_enabled"]) {
      expect(readFunction(name)).not.toContain("_handle_configure_file_logging");
    }
  });
});
