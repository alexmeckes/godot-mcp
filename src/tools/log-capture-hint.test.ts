import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";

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

describe("runtime log capture hint", () => {
  const body = readFunction("_runtime_capture_status");
  const keyResolver = readFunction("_file_logging_setting_key");
  const enabledReader = readFunction("_is_file_logging_enabled");

  it("adds a structured hint with actionable steps", () => {
    expect(body).toContain('"hint"');
    expect(body).toContain("Project Settings");
    expect(body).toContain("File Logging");
    expect(body).toContain("Enable File Logging");
    expect(body).toMatch(/restart/i);
    expect(body).toContain('"requires_restart"');
  });

  it("references both logging setting names and the log path", () => {
    expect(keyResolver).toContain("debug/file_logging/enable_file_logging");
    expect(keyResolver).toContain("debug/file_logging/enable_logging");
    expect(keyResolver).toContain("has_setting(");
    expect(body).toContain("debug/file_logging/log_path");
    expect(body).toContain('"setting": setting_key');
  });

  it("points to the opt-in tool without enabling logging itself", () => {
    expect(body).toContain('"tool": "godot_editor_configure_file_logging"');
    expect(body).toContain("godot_editor_configure_file_logging with enable: true");
  });

  it("does not coerce a possibly-null setting with bool() directly", () => {
    expect(body).not.toMatch(/bool\(\s*ProjectSettings\.get_setting/);
    expect(enabledReader).toContain("!= null");
  });

  it("keeps the existing capture keys", () => {
    for (const key of ["source", "active", "available", "message", "log_file"]) {
      expect(body).toContain(`"${key}"`);
    }
  });

  it("does not enable logging automatically", () => {
    for (const fn of [body, keyResolver, enabledReader]) {
      expect(fn).not.toContain("set_setting(");
    }
  });
});

describe("log reading fallback", () => {
  const reader = readFunction("_read_log_text");
  const scanner = readFunction("_scan_recent_log_entries");

  it("tries FileAccess first and only falls back on Windows", () => {
    expect(reader.indexOf("FileAccess.open(")).toBeGreaterThanOrEqual(0);
    const gate = reader.indexOf('OS.get_name() != "Windows"');
    expect(gate).toBeGreaterThan(reader.indexOf("FileAccess.open("));
    expect(reader.indexOf("OS.execute(")).toBeGreaterThan(gate);
    expect(reader).toContain("shared-read");
    expect(reader).toContain("base64");
  });

  it("is the only place the log file is opened", () => {
    expect(scanner).toContain("_read_log_text(");
    expect(scanner).not.toContain("FileAccess.open(");
  });
});
