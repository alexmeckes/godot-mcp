/**
 * Export preset tools for Godot MCP
 *
 * Read and edit export_presets.cfg (project root) without the editor.
 * Godot loads presets as [preset.0], [preset.1], ... and stops at the first
 * missing index, so removal renumbers only the presets after the removed one.
 */

import { z } from "zod";
import { splitGodotStatements } from "../parsers/godot-text.js";
import * as fs from "../utils/project-fs.js";
import type { ToolHandler, ServerState } from "../index.js";
import { resolveProjectPath } from "../utils/path-utils.js";

const CONFIG_FILE = "export_presets.cfg";

interface CfgSection {
  name: string;
  entries: Array<[string, string]>; // key -> raw Variant text
}

export interface ExportPreset {
  index: number;
  name: string;
  platform: string;
  runnable: boolean;
  export_path: string;
  export_filter: string;
  include_filter: string;
  exclude_filter: string;
  options: Record<string, unknown>;
}

const optionValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.object({ raw: z.string().min(1) }).describe("Raw Godot Variant literal, e.g. PackedStringArray()"),
]);

/** Parse export_presets.cfg into ordered sections of raw key/value text. */
export function parseCfg(content: string): CfgSection[] {
  const sections: CfgSection[] = [];
  let current: CfgSection | null = null;
  for (const statement of splitGodotStatements(content)) {
    const header = statement.match(/^\[([^\]]+)\]$/);
    if (header) {
      current = { name: header[1], entries: [] };
      sections.push(current);
      continue;
    }
    const eq = statement.indexOf("=");
    if (eq <= 0 || !current) continue;
    current.entries.push([statement.slice(0, eq).trim(), statement.slice(eq + 1).trim()]);
  }
  return sections;
}

export function serializeCfg(sections: CfgSection[]): string {
  return (
    sections
      .map((s) => `[${s.name}]\n\n${s.entries.map(([k, v]) => `${k}=${v}`).join("\n")}`.trimEnd())
      .join("\n\n") + "\n"
  );
}

function decodeValue(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw; // Other Variants (PackedStringArray(...), etc.) stay as literal text.
}

function encodeValue(value: z.infer<typeof optionValue>): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "object") return value.raw;
  return String(value);
}

function presetIndexOf(sectionName: string): number | null {
  const match = sectionName.match(/^preset\.(\d+)$/);
  return match ? Number(match[1]) : null;
}

function getEntry(section: CfgSection, key: string): string | undefined {
  return section.entries.find(([k]) => k === key)?.[1];
}

function setEntry(section: CfgSection, key: string, raw: string): void {
  const entry = section.entries.find(([k]) => k === key);
  if (entry) entry[1] = raw;
  else section.entries.push([key, raw]);
}

export function listPresets(sections: CfgSection[]): ExportPreset[] {
  const presets: ExportPreset[] = [];
  for (const section of sections) {
    const index = presetIndexOf(section.name);
    if (index === null) continue;
    const str = (key: string): string => {
      const v = decodeValue(getEntry(section, key) ?? '""');
      return typeof v === "string" ? v : String(v);
    };
    const options: Record<string, unknown> = {};
    const optionSection = sections.find((s) => s.name === `preset.${index}.options`);
    for (const [key, raw] of optionSection?.entries ?? []) options[key] = decodeValue(raw);
    presets.push({
      index,
      name: str("name"),
      platform: str("platform"),
      runnable: decodeValue(getEntry(section, "runnable") ?? "false") === true,
      export_path: str("export_path"),
      export_filter: str("export_filter"),
      include_filter: str("include_filter"),
      exclude_filter: str("exclude_filter"),
      options,
    });
  }
  return presets.sort((a, b) => a.index - b.index);
}

async function readCfg(projectPath: string | null, mustExist: boolean) {
  const fullPath = resolveProjectPath(CONFIG_FILE, projectPath);
  let content = "";
  try {
    content = await fs.readFile(fullPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (mustExist) throw new Error(`${CONFIG_FILE} not found in the project root`);
  }
  return { fullPath, sections: parseCfg(content) };
}

function findPresetSection(sections: CfgSection[], name: string): CfgSection | undefined {
  return sections.find((s) => {
    if (presetIndexOf(s.name) === null) return false;
    return decodeValue(getEntry(s, "name") ?? '""') === name;
  });
}

export function registerExportTools(
  tools: Map<string, ToolHandler>,
  state: ServerState
): void {
  tools.set("godot_list_export_presets", {
    description:
      "List export presets defined in export_presets.cfg: index, name, platform, runnable, export path, resource filters and platform options.",
    inputSchema: z.object({}),
    handler: async () => {
      const { sections } = await readCfg(state.projectPath, false);
      const presets = listPresets(sections);
      return { file: `res://${CONFIG_FILE}`, presetCount: presets.length, presets };
    },
  });

  tools.set("godot_set_export_preset", {
    description:
      'Create or update an export preset by name in export_presets.cfg. Platform is required when creating (Godot 4 names: "Windows Desktop", "Linux", "macOS", "Web", "Android", "iOS"). Other presets and options are preserved; options are merged key by key.',
    inputSchema: z.object({
      name: z.string().min(1).describe("Preset name (used to find an existing preset)"),
      platform: z.string().min(1).optional().describe("Platform name, required when creating"),
      exportPath: z.string().optional().describe("Output path, e.g. build/game.exe"),
      runnable: z.boolean().optional().describe("Show in the one-click deploy menu (default true when creating)"),
      exportFilter: z
        .enum(["all_resources", "scenes", "resources", "exclude", "customized"])
        .optional()
        .describe("Which resources to export"),
      includeFilter: z.string().optional().describe("Comma-separated include globs for non-resource files"),
      excludeFilter: z.string().optional().describe("Comma-separated exclude globs"),
      options: z
        .record(z.string(), optionValue)
        .optional()
        .describe('Platform options written to [preset.N.options], e.g. {"variant/thread_support": true}'),
    }),
    handler: async (args) => {
      const a = args as {
        name: string;
        platform?: string;
        exportPath?: string;
        runnable?: boolean;
        exportFilter?: string;
        includeFilter?: string;
        excludeFilter?: string;
        options?: Record<string, z.infer<typeof optionValue>>;
      };
      const { fullPath, sections } = await readCfg(state.projectPath, false);
      let section = findPresetSection(sections, a.name);
      const created = !section;
      let index: number;
      if (!section) {
        if (!a.platform) throw new Error("platform is required when creating a new preset");
        const used = sections.map((s) => presetIndexOf(s.name)).filter((i): i is number => i !== null);
        index = used.length ? Math.max(...used) + 1 : 0;
        section = {
          name: `preset.${index}`,
          entries: [
            ["name", JSON.stringify(a.name)],
            ["platform", JSON.stringify(a.platform)],
            ["runnable", "true"],
            ["advanced_options", "false"],
            ["dedicated_server", "false"],
            ["custom_features", '""'],
            ["export_filter", '"all_resources"'],
            ["include_filter", '""'],
            ["exclude_filter", '""'],
            ["export_path", '""'],
          ],
        };
        sections.push(section);
      } else {
        index = presetIndexOf(section.name)!;
        if (a.platform) setEntry(section, "platform", JSON.stringify(a.platform));
      }
      if (a.runnable !== undefined) setEntry(section, "runnable", String(a.runnable));
      if (a.exportPath !== undefined) setEntry(section, "export_path", JSON.stringify(a.exportPath));
      if (a.exportFilter !== undefined) setEntry(section, "export_filter", JSON.stringify(a.exportFilter));
      if (a.includeFilter !== undefined) setEntry(section, "include_filter", JSON.stringify(a.includeFilter));
      if (a.excludeFilter !== undefined) setEntry(section, "exclude_filter", JSON.stringify(a.excludeFilter));

      const optionKeys = Object.keys(a.options ?? {});
      const optionName = `preset.${index}.options`;
      let optionSection = sections.find((s) => s.name === optionName);
      if (!optionSection && (created || optionKeys.length)) {
        optionSection = { name: optionName, entries: [] };
        // Keep the options section directly after its preset.
        sections.splice(sections.indexOf(section) + 1, 0, optionSection);
      }
      for (const key of optionKeys) setEntry(optionSection!, key, encodeValue(a.options![key]));

      await fs.writeFile(fullPath, serializeCfg(sections), "utf-8");
      const preset = listPresets(sections).find((p) => p.index === index)!;
      return { success: true, created, preset };
    },
  });

  tools.set("godot_remove_export_preset", {
    description:
      "Remove an export preset (and its options) by name from export_presets.cfg. Presets after it are renumbered by one because Godot stops loading at the first missing index.",
    inputSchema: z.object({
      name: z.string().min(1).describe("Preset name"),
    }),
    handler: async (args) => {
      const { name } = args as { name: string };
      const { fullPath, sections } = await readCfg(state.projectPath, true);
      const target = findPresetSection(sections, name);
      if (!target) throw new Error(`Export preset not found: ${name}`);
      const removed = presetIndexOf(target.name)!;
      const kept = sections.filter(
        (s) => s.name !== `preset.${removed}` && s.name !== `preset.${removed}.options`
      );
      for (const s of kept) {
        const m = s.name.match(/^preset\.(\d+)(\.options)?$/);
        if (m && Number(m[1]) > removed) s.name = `preset.${Number(m[1]) - 1}${m[2] ?? ""}`;
      }
      await fs.writeFile(fullPath, serializeCfg(kept), "utf-8");
      return { success: true, removed: name, remaining: listPresets(kept).length };
    },
  });
}
