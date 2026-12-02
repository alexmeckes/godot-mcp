import { describe, expect, it } from "vitest";
import * as fs from "node:fs";

describe("version alignment", () => {
  it("keeps addons/godot_ai_bridge/plugin.cfg version equal to package.json", () => {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
    const cfg = fs.readFileSync(new URL("../addons/godot_ai_bridge/plugin.cfg", import.meta.url), "utf-8");
    const match = cfg.match(/^version="([^"]+)"/m);
    expect(match?.[1]).toBe(pkg.version);
  });
});
