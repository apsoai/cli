import * as fs from "fs";
import * as path from "path";
import { z } from "zod";
import { formatLintReport, runSchemaTool, Schema, schemaTools } from "@apso/schema-tools";
import { lintApsorcSchema, SHORTHAND_KEYS, shorthandErrorKeys, shorthandKind } from "./field-shorthands";
import { findConfigPath, readApsorcFile } from "./apsorc-parser";
import { createBackup } from "./config";
import { parseStorage, StorageConfig } from "./storage";

export interface SchemaToolFileResult {
  ok: boolean;
  message: string;
  data?: unknown;
  configPath: string;
  /** True when the operation changed the schema and .apsorc was rewritten. */
  saved: boolean;
  backupPath?: string;
  lint: { errorCount: number; warningCount: number; report: string };
}

type ApsorcFile = Schema & { version?: number; storage?: StorageConfig };
type AnyField = Record<string, unknown> & { name?: unknown; type?: unknown };
const fieldsOfEntity = (schema: Schema, entity: string): AnyField[] => {
  const e = (schema.entities ?? []).find((x) => x?.name === entity) as { fields?: AnyField[] } | undefined;
  return Array.isArray(e?.fields) ? e!.fields! : [];
};

/**
 * @apso/schema-tools knows no field shorthands, and its update_field deletes
 * "values" from every field that is not an enum. Put back each shorthand
 * setting the tool removed from a field that keeps its name and shorthand
 * kind, unless the change names that setting.
 */
const keepShorthands = (before: Schema, after: Schema, input: unknown): Schema => {
  if (after === before) return after;
  const changes = (input as { changes?: Record<string, unknown> })?.changes ?? {};
  let copy: Schema | undefined;
  for (const entity of before.entities ?? []) {
    for (const old of fieldsOfEntity(before, entity?.name as string)) {
      const now = fieldsOfEntity(after, entity.name).find((f) => f.name === old.name);
      if (!now || shorthandKind(now.type) !== shorthandKind(old.type)) continue;
      const lost = SHORTHAND_KEYS.filter(
        (k) => old[k] !== undefined && now[k] === undefined && !Object.prototype.hasOwnProperty.call(changes, k)
      );
      if (lost.length === 0) continue;
      copy ??= JSON.parse(JSON.stringify(after)) as Schema;
      const target = fieldsOfEntity(copy, entity.name).find((f) => f.name === old.name)!;
      for (const k of lost) target[k] = JSON.parse(JSON.stringify(old[k]));
    }
  }
  return copy ?? after;
};

/**
 * Run one @apso/schema-tools operation on an .apsorc file: read it, apply the
 * operation, write it back when the operation changed the schema, and return
 * the lint result. An operation that would add a lint error is rejected by
 * the tool and the file is left untouched. The CLI's field shorthand rules
 * (apsoai/cli#296) are checked here too, since the package does not know them.
 */
export function applySchemaToolToFile(configPath: string, name: string, input: unknown): SchemaToolFileResult {
  const apsorc = readApsorcFile(configPath).apsorc as ApsorcFile;
  if (apsorc.version !== 2) {
    throw new Error("The schema tools support version 2 .apsorc files only.");
  }
  const lintBefore = lintApsorcSchema(apsorc);
  const before = shorthandErrorKeys(lintBefore);
  const result = runSchemaTool(apsorc, name, input);
  const schema = keepShorthands(apsorc, result.schema, input);
  parseStorage((schema as ApsorcFile).storage);
  const lint = schema === apsorc ? lintBefore : lintApsorcSchema(schema);
  // A change that adds a FIELD_SHORTHAND_* error, compared as a set of
  // code, entity and field, is refused and nothing is written.
  const added = [...shorthandErrorKeys(lint)].filter((k) => !before.has(k));
  const shorthandError = schema !== apsorc && added.length > 0;
  const ok = result.ok && !shorthandError;
  const saved = ok && schema !== apsorc;
  let backupPath: string | undefined;
  if (saved) {
    backupPath = createBackup(configPath, path.dirname(configPath));
    fs.writeFileSync(configPath, `${JSON.stringify(schema, null, 2)}\n`, "utf-8");
  }
  // The lint result describes the file as it now is.
  const kept = saved ? lint : lintBefore;
  // lint_schema from @apso/schema-tools knows only its own rules, so its
  // message and data are replaced with the CLI lint, field shorthands included.
  const isLint = name === "lint_schema" && result.ok;
  const data = isLint ? kept : result.data;
  return {
    ok,
    message: shorthandError
      ? `Not saved: the change adds a field shorthand error.\n${formatLintReport(lint)}`
      : isLint
        ? formatLintReport(kept)
        : result.message,
    ...(data === undefined ? {} : { data }),
    configPath,
    saved,
    ...(backupPath === undefined ? {} : { backupPath }),
    lint: { errorCount: kept.errorCount, warningCount: kept.warningCount, report: formatLintReport(kept) },
  };
}

type ToolServer = {
  tool: (...args: any[]) => unknown;
};

/**
 * Register every @apso/schema-tools operation as a granular MCP tool on the
 * project's .apsorc (found from the current directory up), next to the coarse
 * design/validate/scaffold tools. The JSON Schema inputs from the package are
 * converted to zod for the MCP SDK.
 */
export function registerSchemaTools(server: ToolServer): void {
  for (const t of schemaTools) {
    const shape = (z.fromJSONSchema(t.inputSchema as Parameters<typeof z.fromJSONSchema>[0]) as z.ZodObject).shape;
    server.tool(
      t.name,
      `${t.description} Operates on the .apsorc in the current project.${t.readOnly ? "" : " Writes the file only when the change lints clean of new errors."}`,
      shape,
      { readOnlyHint: t.readOnly },
      async (input: unknown) => {
        const configPath = findConfigPath();
        if (!configPath) {
          return {
            content: [{ type: "text" as const, text: "No .apsorc found in this directory or its parents. Run `apso init` first." }],
            isError: true,
          };
        }
        try {
          const result = applySchemaToolToFile(configPath, t.name, input);
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
            isError: !result.ok,
          };
        } catch (error: unknown) {
          return {
            content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
            isError: true,
          };
        }
      }
    );
  }
}
