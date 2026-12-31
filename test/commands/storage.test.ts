import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Ajv from "ajv";
import inquirer from "inquirer";
import Deploy from "../../src/commands/deploy";
import Dev from "../../src/commands/dev";
import Doctor from "../../src/commands/doctor";
import Init from "../../src/commands/init";
import Migrate from "../../src/commands/migrate";
import MigrateGenerate from "../../src/commands/migrate/generate";
import MigratePlan from "../../src/commands/migrate/plan";
import { writeApsorcIdentity } from "../../src/lib/utils/apsorc-identity";
import { stampApsorcLanguage } from "../../src/lib/utils/template";
import TestAccess from "../../src/commands/test/access";
import * as access from "../../src/lib/access/run";
import Generate from "../../src/commands/generate";
import SchemaValidate, { localSchemaCheck } from "../../src/commands/schema/validate";
import SchemaLint, { lintApsorc } from "../../src/commands/schema/lint";
import * as sharedTools from "@apso/schema-tools";
import SchemaDiff from "../../src/commands/schema/diff";
import SchemaPull from "../../src/commands/schema/pull";
import SchemaPush from "../../src/commands/schema/push";
import Import, { writeApsorcFile } from "../../src/commands/import";
import McpServe, { validateSchemaObject } from "../../src/commands/mcp/serve";
import { parseApsorc, parseApsorcV1, parseApsorcV2, readApsorcFile, findConfigPath } from "../../src/lib/apsorc-parser";
import { apsorcToServiceSchema, computeSchemaHash } from "../../src/lib/utils/schema-convert";
import { buildApi, schemaApi, servicesApi } from "../../src/lib/api/services";
import * as doctorRunner from "../../src/lib/doctor/runner";
import { writePlannedMigration } from "../../src/lib/ddl/migration-file";
import { api } from "../../src/lib/api/client";
import { credentials, projectLink } from "../../src/lib/config";
import * as manager from "../../src/lib/config/manager";
import * as telemetry from "../../src/lib/telemetry/telemetry";
import * as verify from "../../src/lib/verify";

const root = path.resolve(__dirname, "../..");
const valid = JSON.parse(fs.readFileSync(path.join(root, "test/apsorc-json/storage-valid.json")).toString());
const invalid: { label: string; storage: unknown; scenario?: string; field?: string }[] = JSON.parse(fs.readFileSync(path.join(root, "test/apsorc-json/storage-invalid.json")).toString());
const storage = valid.storage;
const secret = "provider-secret-fixture";
const withoutStorage = () => {
  const schema = { ...valid };
  delete schema.storage;
  return schema;
};
type ToolResult = { isError?: boolean; content: { text?: string }[] };
type Handler = (args: { schema_json?: string }) => Promise<ToolResult>;
let validateMcp: Handler;
let granularTools: Record<string, (input: unknown) => Promise<ToolResult>>;
let currentSchema: () => Promise<{ contents: { uri: string; mimeType: string; text: string }[] }>;
let dir: string;
let homeDir: string;
let logs: string[];
const cwd = process.cwd();
const originalHome = process.env.HOME;
const originalArgs = process.argv;
const originalExit = process.exitCode;
let apsoEnv: Record<string, string | undefined>;

function write(schema: unknown, file = ".apsorc") {
  fs.writeFileSync(file, JSON.stringify(schema, null, 2));
}

function command<T>(Command: new (...args: any[]) => T, flags: object): T {
  const instance = new Command([], {} as never);
  Object.assign(instance as object, {
    parse: async () => ({ flags }),
    log: (...args: unknown[]) => { logs.push(args.join(" ")); },
    warn: (message: unknown) => { logs.push(String(message)); },
    error: (error: unknown) => { throw error instanceof Error ? error : new Error(String(error)); },
  });
  return instance;
}

function importCommand(flags: object) {
  const importer = command(Import, { schema: "public", "connection-string": "postgresql://fixture", ...flags });
    Object.assign(importer, { makeIntrospector: () => ({ introspect: async () => ({ schema: "public", tables: [{ name: "invoice", primaryKey: ["id"], columns: [{ name: "id", udtName: "int4", dataType: "base", nullable: false, default: null, ordinal: 1, isEnum: false }], foreignKeys: [], uniqueConstraints: [], indexes: [] }], enums: [], skipped: { views: [], systemSchemas: [] } }) }) });
  return importer;
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apso-storage-")));
  homeDir = path.join(dir, "home");
  fs.mkdirSync(homeDir);
  process.chdir(dir);
  process.env.HOME = homeDir;
  process.argv = [process.execPath, "apso"];
  apsoEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^apso_/i.test(key)));
  for (const key of Object.keys(apsoEnv)) delete process.env[key];
  logs = [];
  write(valid);
  jest.spyOn(console, "log").mockImplementation(() => { /* no-op */ });
  jest.spyOn(credentials, "isValid").mockReturnValue(true);
  jest.spyOn(projectLink, "exists").mockReturnValue(true);
  jest.spyOn(projectLink, "read").mockReturnValue({ workspaceSlug: "team", serviceSlug: "123" } as never);
  jest.spyOn(projectLink, "updateSyncMetadata").mockImplementation(() => { /* no-op */ });
  jest.spyOn(inquirer, "prompt").mockResolvedValue({ confirm: true });
  jest.spyOn(telemetry, "track").mockImplementation(() => { /* no-op */ });
  jest.spyOn(telemetry, "captureException").mockImplementation(() => { /* no-op */ });
  jest.spyOn(telemetry, "capturePostHogException").mockImplementation(() => { /* no-op */ });
  jest.spyOn(telemetry, "shutdownTelemetry").mockResolvedValue();
  granularTools = {};
  const server = {
    tool: (...args: unknown[]) => {
      if (args[0] === "validate_schema") validateMcp = args.at(-1) as Handler;
      granularTools[args[0] as string] = args.at(-1) as (input: unknown) => Promise<ToolResult>;
    },
  };
  const mcp = new McpServe([], {} as never) as unknown as { registerTools: (server: unknown) => void };
  mcp.registerTools(server);
  (mcp as unknown as { registerResources: (server: unknown) => void }).registerResources({
    resource: (...args: unknown[]) => {
      if (args[0] === "current-schema") currentSchema = args.at(-1) as typeof currentSchema;
    },
  });
});

afterEach(() => {
  process.chdir(cwd);
  fs.rmSync(dir, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  for (const key of Object.keys(process.env)) if (/^apso_/i.test(key)) delete process.env[key];
  Object.assign(process.env, apsoEnv);
  process.argv = originalArgs;
  process.exitCode = originalExit;
  jest.restoreAllMocks();
});

describe("storage declarations", () => {
  test("[461.1] accepts a project in HOME and validates its storage before generation", async () => {
    process.env.HOME = dir;
    expect(findConfigPath()).toBe(path.join(dir, ".apsorc"));
    expect(readApsorcFile().apsorc.storage).toEqual(storage);
    expect(parseApsorc().storage).toEqual(storage);
    await command(SchemaValidate, { local: true }).run();
    expect(logs).toContain("Validation passed.");
    write({ ...valid, storage: null });
    await expect(command(Generate, { language: "typescript", "skip-format": true }).run()).rejects.toThrow(/storage/);
    expect(fs.existsSync("src")).toBe(false);
  });

  test("[461.2] excludes parent storage through a symbolic path to HOME", () => {
    write(valid, path.join(homeDir, ".apsorc"));
    fs.mkdirSync(path.join(homeDir, "project"));
    const alias = path.join(dir, "home-alias");
    fs.symlinkSync(homeDir, alias, "dir");
    jest.spyOn(process, "cwd").mockReturnValue(path.join(alias, "project"));
    expect(findConfigPath()).toBeNull();
  });

  test("[461.2] uses USERPROFILE for the Windows home boundary", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const profile = process.env.USERPROFILE;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      process.env.USERPROFILE = homeDir;
      process.env.HOME = path.join(dir, "git-bash-home");
      fs.mkdirSync(process.env.HOME);
      write(valid, path.join(homeDir, ".apsorc"));
      const child = path.join(homeDir, "project");
      fs.mkdirSync(child);
      process.chdir(child);
      expect(findConfigPath()).toBeNull();
    } finally {
      Object.defineProperty(process, "platform", platform);
      if (profile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = profile;
    }
  });

  test("[461.3] validates local storage before the pull request", async () => {
    write({ ...valid, storage: null });
    const get = jest.spyOn(schemaApi, "get").mockResolvedValue(null);
    const backup = jest.spyOn(manager, "createBackup");
    await expect(command(SchemaPull, { yes: true }).run()).rejects.toThrow(/storage/);
    expect(get).not.toHaveBeenCalled();
    expect(backup).not.toHaveBeenCalled();
    expect(inquirer.prompt).not.toHaveBeenCalled();
  });


  test.each([{ buckets: [{ name: "home-only" }] }, null])("[461.2] ignores the parent home storage declaration %j", (declaration) => {
    write({ ...valid, storage: declaration }, path.join(homeDir, ".apsorc"));
    const project = path.join(homeDir, "project");
    fs.mkdirSync(project);
    process.chdir(project);
    expect(parseApsorc()).not.toHaveProperty("storage");
    expect(parseApsorc().entities).toEqual(valid.entities);
    expect(() => readApsorcFile()).toThrow(/No .apsorc/);
  });

  test("[461.6] planned migrations read internal comments and retain storage", () => {
    const after = { ...valid, entities: [...valid.entities, { name: "Receipt", created_at: true, updated_at: true, fields: [{ name: "title", type: "text" }] }] };
    const original = JSON.stringify(after).replace("{", "{\n// project schema\n");
    fs.writeFileSync(".apsorc", original);
    const result = writePlannedMigration(dir, valid, "StorageSchema", path.join(dir, ".apso/migration-plan.json"));
    expect(result.ok).toBe(true);
    expect(result.needed).toBe(true);
    expect(fs.existsSync(path.join(dir, result.file!))).toBe(true);
    expect(fs.readFileSync(".apsorc", "utf8")).toBe(original);
    expect(readApsorcFile().apsorc.storage).toEqual(storage);
  });

  test("[461.4] planned migrations sanitize malformed schema errors before a plan write", () => {
    fs.writeFileSync(".apsorc", `{ "storage": "${secret}" broken }`);
    const planPath = path.join(dir, ".apso/migration-plan.json");
    expect(() => writePlannedMigration(dir, valid, "StorageSchema", planPath)).toThrow(/parse/);
    expect(() => writePlannedMigration(dir, valid, "StorageSchema", planPath)).not.toThrow(secret);
    expect(fs.existsSync(planPath)).toBe(false);
  });

  test.each(["", " \t\n", "{}", '{"unrelated": true}', "unknown=value\n"])("[461.9] refuses an unrecognized target %j before any file change", async (text) => {
    fs.writeFileSync(".apsorc", text);
    const backup = jest.spyOn(manager, "createBackup");
    const get = jest.spyOn(schemaApi, "get").mockResolvedValue(withoutStorage());
    expect(() => readApsorcFile()).toThrow();
    await expect(command(SchemaPull, { yes: false }).run()).rejects.toThrow();
    get.mockResolvedValue(valid);
    await expect(command(SchemaPull, { yes: true }).run()).rejects.toThrow(/parse|object|storage/);
    await expect(importCommand({ out: ".apsorc", yes: false }).run()).rejects.toThrow();
    await expect(command(SchemaLint, { fix: true }).run()).rejects.toThrow();
    const result = await granularTools.add_entity({ name: "Receipt" });
    expect(result.isError).toBe(true);
    expect(inquirer.prompt).not.toHaveBeenCalled();
    expect(backup).not.toHaveBeenCalled();
    expect(fs.readFileSync(".apsorc", "utf8")).toBe(text);
  });

  test("[461.6] keeps storage when lint fixes a field collision", async () => {
    const schema = { ...valid, entities: [
      { name: "Contact", fields: [{ name: "notes", type: "text" }] },
      { name: "Note", fields: [{ name: "body", type: "text" }] },
    ], relationships: [{ from: "Note", to: "Contact", type: "ManyToOne", index: true }] };
    write(schema);
    await command(SchemaLint, { fix: true }).run();
    const after = JSON.parse(fs.readFileSync(".apsorc").toString());
    expect(after.entities[0].fields[0].name).toBe("notes_text");
    expect(after.storage).toEqual(storage);
  });

  test("[461.9] validates the lint source and result before backup or write", () => {
    const before = fs.readFileSync(".apsorc", "utf8");
    const backup = jest.spyOn(manager, "createBackup");
    const bad = { ...valid, storage: null };
    expect(() => lintApsorc(".apsorc", bad, true)).toThrow(/storage/);
    jest.spyOn(sharedTools, "fixSchema").mockReturnValue({ schema: bad, applied: [{ rule: "fixture" }] } as never);
    expect(() => lintApsorc(".apsorc", valid, true)).toThrow(/storage/);
    expect(backup).not.toHaveBeenCalled();
    expect(fs.readFileSync(".apsorc", "utf8")).toBe(before);
  });

  test("[461.9] validates the MCP tool result before a file write", () => {
    const before = fs.readFileSync(".apsorc", "utf8");
    try {
      jest.isolateModules(() => {
        jest.doMock("@apso/schema-tools", () => ({
          ...jest.requireActual<typeof sharedTools>("@apso/schema-tools"),
          runSchemaTool: () => ({ ok: true, schema: { ...valid, storage: null }, message: "fixture" }),
        }));
        const isolated = jest.requireActual<typeof import("../../src/lib/mcp-schema-tools")>("../../src/lib/mcp-schema-tools");
        expect(() => isolated.applySchemaToolToFile(".apsorc", "add_entity", { name: "Receipt" })).toThrow(/storage/);
      });
    } finally {
      jest.dontMock("@apso/schema-tools");
    }
    expect(fs.readFileSync(".apsorc", "utf8")).toBe(before);
    expect(fs.existsSync(".apso/backups")).toBe(false);
  });

  test("[461.5] reports and pushes storage changes without changes to entities", async () => {
    const get = jest.spyOn(schemaApi, "get").mockResolvedValue(withoutStorage());
    const patch = jest.spyOn(api, "patch").mockResolvedValue({ apsorc: valid } as never);
    await command(SchemaDiff, {}).run();
    expect(logs.join("\n")).toContain("relationships and settings");
    await command(SchemaPush, { yes: true }).run();
    expect(patch).toHaveBeenCalledWith("/api/services/123", { apsorc: valid });
    const ordered = { ...valid, storage: { buckets: [{ name: "a" }, { name: "b" }] } };
    const variants = [
      { ...ordered, storage: { buckets: [...ordered.storage.buckets].reverse() } },
      { ...ordered, storage: { buckets: [{ name: "a", public: false }, { name: "b" }] } },
      { ...valid, storage: { buckets: [] } },
      withoutStorage(),
    ];
    for (const variant of variants) {
      expect(computeSchemaHash(variant)).not.toBe(computeSchemaHash(ordered));
      get.mockResolvedValue(variant);
      // eslint-disable-next-line no-await-in-loop -- Compare each declaration independently.
      expect(await schemaApi.diff("team", "123", ordered)).toEqual({ hasChanges: true, added: [], removed: [], modified: ["relationships and settings"] });
    }
    get.mockResolvedValue(withoutStorage());
    const empty = { ...valid, storage: { buckets: [] } };
    expect(await schemaApi.diff("team", "123", empty)).toMatchObject({ hasChanges: true, modified: ["relationships and settings"] });
    expect(computeSchemaHash(empty)).not.toBe(computeSchemaHash(withoutStorage()));
    expect(computeSchemaHash({ ...valid, storage: { buckets: [{ versioning: true, public: false, name: "invoices" }] } })).toBe(computeSchemaHash(valid));
  });

  test("[461.4] validates PATCH input and response without a second request", async () => {
    const patch = jest.spyOn(api, "patch").mockResolvedValue({ apsorc: { ...valid, storage: null } } as never);
    await expect(schemaApi.update("team", "123", { ...valid, storage: null } as never)).rejects.toThrow(/storage/);
    expect(patch).not.toHaveBeenCalled();
    const responseError = await schemaApi.update("team", "123", valid).catch((error) => error);
    expect(responseError).toBeInstanceOf(Error);
    expect(responseError.message).toMatch(/response.*server may have applied the request/i);
    expect(responseError.message).toContain("storage");
    expect(responseError).not.toHaveProperty("cause");
    expect(patch).toHaveBeenCalledTimes(1);
    patch.mockRejectedValue(new Error("Request denied."));
    await expect(schemaApi.update("team", "123", valid)).rejects.toThrow("Request denied.");
    expect(patch).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toMatch(/cannot (find|detect) a credential in a valid bucket name/);
  });

  test("[461.2] parses with the comment parser available only through rc", () => {
    jest.doMock("strip-json-comments", () => {
      throw new Error("The dev-only module is absent.");
    });
    try {
      expect(readApsorcFile().apsorc).toEqual(valid);
    } finally {
      jest.dontMock("strip-json-comments");
    }
  });

  test.each(["get_schema", "lint_schema", "add_entity"])("[461.4] %s refuses unsafe storage and redacts syntax errors", async (name) => {
    write({ ...valid, storage: { buckets: [{ name: "invoices", credentials: { token: secret } }] } });
    const before = fs.readFileSync(".apsorc", "utf8");
    const input = name === "add_entity" ? { name: "Receipt", fields: [{ name: "title", type: "text" }] } : name === "get_schema" ? { format: "json" } : {};
    const invalidResult = await granularTools[name](input);
    expect(invalidResult.isError).toBe(true);
    expect(JSON.stringify(invalidResult)).not.toContain(secret);
    expect(fs.readFileSync(".apsorc", "utf8")).toBe(before);
    const malformed = `{ "storage": { "token": "${secret}" broken } }`;
    fs.writeFileSync(".apsorc", malformed);
    const malformedResult = await granularTools[name](input);
    expect(malformedResult.isError).toBe(true);
    expect(JSON.stringify(malformedResult)).not.toContain(secret);
    expect(fs.readFileSync(".apsorc", "utf8")).toBe(malformed);
  });

  test("[461.5] granular schema edits retain valid storage", async () => {
    const result = await granularTools.add_entity({ name: "Receipt", fields: [{ name: "title", type: "text" }] });
    expect(result.isError).toBe(false);
    expect(JSON.parse(fs.readFileSync(".apsorc").toString()).storage).toEqual(storage);
  });

  test.each(["// local schema\n", "/* local schema */\n"])("[461.6] granular MCP edits preserve a backup after comment %s", async (comment) => {
    const original = JSON.stringify(valid).replace("{", "{\n" + comment);
    fs.writeFileSync(".apsorc", original);
    const backup = jest.spyOn(manager, "createBackup");
    await granularTools.get_schema({ format: "json" });
    await granularTools.add_entity({ name: "Invoice" });
    expect(backup).not.toHaveBeenCalled();
    const result = await granularTools.add_entity({ name: "Receipt", fields: [{ name: "title", type: "text" }] });
    expect(result.isError).toBe(false);
    expect(backup).toHaveBeenCalledTimes(1);
    const backupPath = backup.mock.results[0]?.value as string;
    expect(fs.readFileSync(backupPath, "utf8")).toBe(original);
    expect(JSON.parse(result.content[0].text!).backupPath).toBe(backupPath);
    expect(JSON.parse(fs.readFileSync(".apsorc").toString()).storage).toEqual(storage);
  });

  test("[461.6] stops an MCP edit when its backup fails", async () => {
    const original = fs.readFileSync(".apsorc", "utf8");
    jest.spyOn(manager, "createBackup").mockImplementation(() => {
      throw new Error("Backup unavailable.");
    });
    const result = await granularTools.add_entity({ name: "Receipt", fields: [{ name: "title", type: "text" }] });
    expect(result.isError).toBe(true);
    expect(fs.readFileSync(".apsorc", "utf8")).toBe(original);
  });

  test.each(["x", ",", "x\n", "[", "\n// local schema\nx", "// local schema\n", "/* local schema */\n", "version=2\n"])("[461.9] refuses JSON with prefix %j before retention or resource output", async (prefix) => {
    const malformed = prefix + JSON.stringify({ ...valid, storage: { buckets: [{ name: "invoices", token: secret }] } }) + (prefix === "[" ? "]" : "");
    fs.writeFileSync(".apsorc", malformed);
    const backup = jest.spyOn(manager, "createBackup");
    jest.spyOn(schemaApi, "get").mockResolvedValue(withoutStorage());
    expect(() => readApsorcFile()).toThrow(/parse|object|storage/);
    expect(() => readApsorcFile()).not.toThrow(secret);
    await expect(command(SchemaPull, { yes: true }).run()).rejects.toThrow(/parse|object|storage/);
    await expect(importCommand({ out: ".apsorc", yes: true }).run()).rejects.toThrow(/parse|object|storage/);
    await expect(currentSchema()).rejects.toThrow("Cannot read current schema.");
    const result = await granularTools.get_schema({ format: "json" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(inquirer.prompt).not.toHaveBeenCalled();
    expect(backup).not.toHaveBeenCalled();
    expect(fs.readFileSync(".apsorc", "utf8")).toBe(malformed);
  });

  test.each(["", " \t\n"])("[461.5] treats empty remote schema %j as absent", async (apsorc) => {
    jest.spyOn(api, "get").mockResolvedValue({ apsorc } as never);
    expect(await schemaApi.get("team", "123")).toBeNull();
    expect(await schemaApi.diff("team", "123", valid)).toMatchObject({ hasChanges: true });
    await expect(command(SchemaPull, { yes: true }).run()).rejects.toThrow(/no schema/i);
    expect(JSON.parse(fs.readFileSync(".apsorc").toString())).toEqual(valid);
    const patch = jest.spyOn(api, "patch").mockResolvedValue({ apsorc: valid } as never);
    await command(SchemaPush, { yes: true }).run();
    expect(patch).toHaveBeenCalledWith("/api/services/123", { apsorc: valid });
  });

  test.each(["", "null", "[]", '"text"'])("[461.3] refuses supplied MCP JSON root %s", async (schema_json) => {
    const result = await validateMcp({ schema_json });
    expect(result.isError).toBe(true);
  });

  test("[461.9] refuses malformed JSON before a target replacement", async () => {
    const malformed = JSON.stringify(valid).slice(1);
    fs.writeFileSync(".apsorc", malformed);
    const backup = jest.spyOn(manager, "createBackup");
    jest.spyOn(schemaApi, "get").mockResolvedValue(withoutStorage());
    await expect(command(SchemaPull, { yes: false }).run()).rejects.toThrow(/parse/);
    expect(() => writeApsorcFile(withoutStorage(), ".apsorc")).toThrow(/parse/);
    expect(fs.readFileSync(".apsorc", "utf8")).toBe(malformed);
    write(valid);
    (schemaApi.get as jest.Mock).mockRestore();
    jest.spyOn(api, "get").mockResolvedValue({ apsorc: malformed } as never);
    await expect(command(SchemaPull, { yes: false }).run()).rejects.toThrow(/parse/);
    expect(inquirer.prompt).not.toHaveBeenCalled();
    expect(backup).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(".apsorc").toString())).toEqual(valid);
  });

  test("[461.9] refuses invalid local storage when the remote declares valid storage", async () => {
    const local = { ...valid, storage: null };
    write(local);
    jest.spyOn(schemaApi, "get").mockResolvedValue(valid);
    const backup = jest.spyOn(manager, "createBackup");
    await expect(command(SchemaPull, { yes: true }).run()).rejects.toThrow(/storage/);
    expect(backup).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(".apsorc").toString())).toEqual(local);
  });

  test("[461.1] validates and generates without a schema rewrite in either parser version", async () => {
    const before = fs.readFileSync(".apsorc");
    jest.spyOn(SchemaValidate.prototype, "log").mockImplementation((message) => {
      logs.push(String(message));
    });
    await SchemaValidate.run(["--local"], root);
    expect(logs).toContain("Validation passed.");
    expect(parseApsorc()).toHaveProperty("storage", storage);
    expect(parseApsorcV1({ ...valid, version: 1 })).not.toHaveProperty("storage");
    expect(parseApsorcV2(valid)).not.toHaveProperty("storage");
    write({ ...valid, version: 1 });
    expect(parseApsorc()).toHaveProperty("storage", storage);
    fs.writeFileSync(".apsorc", before);
    await Generate.run(["--language", "typescript", "--skip-format"], root);
    expect(fs.existsSync("src/autogen/Invoice/Invoice.entity.ts")).toBe(true);
    expect(fs.readFileSync(".apsorc").equals(before)).toBe(true);
  });

  test("[461.2] keeps entity and relationship results unchanged without storage", () => {
    const plain = withoutStorage();
    write(plain);
    const parsed = parseApsorc();
    expect(parsed).not.toHaveProperty("storage");
    expect(parsed.entities).toEqual(plain.entities);
    expect(parsed.relationshipMap).toEqual({});
    expect(apsorcToServiceSchema(parsed)).not.toHaveProperty("storage");
    expect(apsorcToServiceSchema(parsed).entities[0].name).toBe("Invoice");
  });

  test("[461.2] ignores storage from home, environment, and arguments while other rc fields still apply", () => {
    write(withoutStorage());
    write({ storage: { buckets: [{ name: "unrelated" }] } }, path.join(homeDir, ".apsorc"));
    process.env.APSO_STORAGE = "provider-secret-fixture";
    process.argv.push("--storage", "provider-secret-fixture", "--rootFolder", "custom");
    jest.isolateModules(() => {
      const isolated = jest.requireActual<typeof import("../../src/lib/apsorc-parser")>("../../src/lib/apsorc-parser");
      expect(isolated.parseApsorc()).not.toHaveProperty("storage");
      expect(isolated.parseApsorc().rootFolder).toBe("custom");
      write(valid);
      expect(isolated.parseApsorc()).toHaveProperty("storage", storage);
    });
  });

  test("[461.2] accepts an INI project without storage", () => {
    fs.writeFileSync(".apsorc", '# INI comment with { and "\nrootFolder=src\napiType=Rest\nproviderUrl=https://example.test\nmetadata={"local":true}\n[custom]\nenabled=true\n');
    expect(parseApsorc()).toMatchObject({ entities: [], relationshipMap: {} });
    expect(parseApsorc()).not.toHaveProperty("storage");
    expect((readApsorcFile().apsorc as unknown as { providerUrl: string }).providerUrl).toBe("https://example.test");
    expect(readApsorcFile().apsorc).toMatchObject({ metadata: '{"local":true}', custom: { enabled: true } });
  });

  test.each(invalid)("[461.3] refuses $label at every validation and generation entry point", async ({ label, storage: badStorage }) => {
    const schema = { ...valid, storage: badStorage };
    write(schema);
    expect(() => parseApsorc()).toThrow(/storage/);
    expect(() => parseApsorcV1(schema)).toThrow(/storage/);
    expect(() => parseApsorcV2(schema)).toThrow(/storage/);
    await expect(localSchemaCheck()).rejects.toThrow(/storage/);
    expect(validateSchemaObject(schema).join("\n")).toContain("storage");
    expect(validateSchemaObject({ storage: badStorage }).join("\n")).toContain("storage");
    await expect(command(SchemaLint, { fix: true }).run()).rejects.toThrow(/storage/);
    const before = fs.readFileSync(".apsorc", "utf8");
    for (const name of ["lint_schema", "scaffold_api"]) {
      // eslint-disable-next-line no-await-in-loop -- Each entry point must reject the fixture.
      const result = await granularTools[name]({});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("storage");
    }
    expect(fs.readFileSync(".apsorc", "utf8")).toBe(before);
    for (const args of [{ schema_json: JSON.stringify(schema) }, {}]) {
      // eslint-disable-next-line no-await-in-loop -- each fixture uses both MCP paths
      const result = await validateMcp(args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("storage");
    }
    await expect(command(Generate, { language: "typescript", "skip-format": true }).run()).rejects.toThrow(/storage/);
    expect(fs.existsSync("src")).toBe(false);
    const jsonSchema = JSON.parse(fs.readFileSync(path.join(root, "apsorc.schema.json")).toString());
    const check = new Ajv({ strict: false }).compile(jsonSchema.properties.storage);
    // JSON Schema cannot compare one property across array items.
    if (label !== "duplicate names") expect(check(badStorage)).toBe(false);
  });

  test("[461.4] keeps credential values and keys out of errors and telemetry, including JSON syntax failures", async () => {
    const get = jest.spyOn(api, "get");
    const patch = jest.spyOn(api, "patch");
    for (const item of invalid.filter((fixture) => /credential|unknown/.test(fixture.label))) {
      const schema = { ...valid, storage: item.storage };
      write(schema);
      // eslint-disable-next-line no-await-in-loop -- verify the resource refuses each credential declaration
      await expect(currentSchema()).rejects.toThrow("Cannot read current schema.");
      // eslint-disable-next-line no-await-in-loop -- inspect telemetry for both credential positions
      await expect(Generate.run(["--language", "typescript", "--skip-format"], root)).rejects.toThrow(/storage/);
      // eslint-disable-next-line no-await-in-loop -- the command error must omit the credential
      await expect(command(SchemaValidate, { local: true }).run()).rejects.not.toThrow(secret);
      // eslint-disable-next-line no-await-in-loop -- each path must omit supplied values and keys
      expect(JSON.stringify(await validateMcp({ schema_json: JSON.stringify(schema) }))).not.toContain(secret);
      // eslint-disable-next-line no-await-in-loop -- current-file MCP validation must also be safe
      expect(JSON.stringify(await validateMcp({}))).not.toContain(secret);
    }
    const malformed = `{ "storage": { "buckets": [], "token": "${secret}" broken } }`;
    fs.writeFileSync(".apsorc", malformed);
    expect(() => parseApsorc()).toThrow(/parse/);
    expect(() => parseApsorc()).not.toThrow(secret);
    expect(() => readApsorcFile()).not.toThrow(secret);
    await expect(Generate.run(["--language", "typescript", "--skip-format"], root)).rejects.not.toThrow(secret);
    await expect(command(SchemaValidate, { local: true }).run()).rejects.not.toThrow(secret);
    for (const args of [{ schema_json: malformed }, {}]) {
      // eslint-disable-next-line no-await-in-loop -- both MCP paths parse untrusted text
      const result = await validateMcp(args);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    await expect(currentSchema()).rejects.toThrow("Cannot read current schema.");
    expect(JSON.stringify((telemetry.track as jest.Mock).mock.calls)).not.toContain(secret);
    const errors = (telemetry.capturePostHogException as jest.Mock).mock.calls.map(([error]) => String(error));
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).not.toContain(secret);
    expect(get).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
    expect(validateSchemaObject(null as never)).toEqual([expect.stringContaining("object")]);
  });

  test("[461.5] carries storage through conversion, server validation, update, get, and unchanged diff", async () => {
    expect(apsorcToServiceSchema(parseApsorc())).toHaveProperty("storage", storage);
    const validate = jest.spyOn(schemaApi, "validate").mockResolvedValue({ valid: true, errors: [] });
    await command(SchemaValidate, { local: false }).run();
    expect(validate).toHaveBeenCalledWith("team", "123", expect.objectContaining({ storage }));
    const patch = jest.spyOn(api, "patch").mockResolvedValue({ apsorc: JSON.stringify(valid) } as never);
    const get = jest.spyOn(api, "get").mockResolvedValue({ apsorc: valid } as never);
    expect(await schemaApi.update("team", "123", valid)).toEqual(valid);
    expect(patch).toHaveBeenCalledWith("/api/services/123", { apsorc: valid });
    expect(await schemaApi.get("team", "123")).toEqual(valid);
    expect(await schemaApi.diff("team", "123", valid)).toEqual({ hasChanges: false, added: [], removed: [], modified: [] });
    expect(await schemaApi.diff("team", "123", withoutStorage())).toMatchObject({ hasChanges: true });
    get.mockResolvedValue({ apsorc: withoutStorage(), storage } as never);
    expect(await schemaApi.get("team", "123")).not.toHaveProperty("storage");
    get.mockResolvedValue({ apsorc: JSON.stringify({ ...valid, storage: null }) } as never);
    await expect(schemaApi.get("team", "123")).rejects.toThrow(/storage/);
    get.mockResolvedValue({ apsorc: `{ "storage": "${secret}" broken }` } as never);
    await expect(schemaApi.get("team", "123")).rejects.not.toThrow(secret);
  });

  test("[461.6] retains local storage and the original backup, then accepts an explicit remote declaration", async () => {
    const original = fs.readFileSync(".apsorc");
    const get = jest.spyOn(schemaApi, "get").mockResolvedValue(withoutStorage());
    const backup = jest.spyOn(manager, "createBackup");
    await command(SchemaPull, { yes: true }).run();
    expect(JSON.parse(fs.readFileSync(".apsorc").toString()).storage).toEqual(storage);
    expect(fs.readFileSync(backup.mock.results[0].value as string).equals(original)).toBe(true);
    expect(logs.join("\n")).toContain("remote schema omits storage");
    expect(logs.join("\n")).toMatch(/push[^\n]*publish/i);
    const diff = command(SchemaDiff, {});
    await diff.run();
    expect(logs.join("\n")).toContain("relationships and settings");
    expect(projectLink.updateSyncMetadata).toHaveBeenLastCalledWith(expect.objectContaining({
      localSchemaHash: computeSchemaHash(valid),
      remoteSchemaHash: computeSchemaHash(withoutStorage()),
    }));
    writeApsorcFile({ ...withoutStorage(), entities: [] }, ".apsorc");
    expect(JSON.parse(fs.readFileSync(".apsorc").toString()).storage).toEqual(storage);
    const remote = { ...valid, storage: { buckets: [{ name: "assets", public: true }] } };
    get.mockResolvedValue(remote);
    await command(SchemaPull, { yes: true }).run();
    expect(JSON.parse(fs.readFileSync(".apsorc").toString()).storage).toEqual(remote.storage);
    expect(projectLink.updateSyncMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ remoteSchemaHash: computeSchemaHash(remote) }));
  });

  test("[461.7] leaves optional flags absent and never issues a data deletion request", async () => {
    const declaration = { buckets: [{ name: "invoices" }] };
    write({ ...valid, storage: declaration });
    expect(apsorcToServiceSchema(parseApsorc())).toHaveProperty("storage", declaration);
    expect(apsorcToServiceSchema(parseApsorc())).not.toHaveProperty("storage.buckets.0.public");
    const get = jest.spyOn(api, "get").mockResolvedValue({ apsorc: valid } as never);
    const patch = jest.spyOn(api, "patch").mockResolvedValue({ apsorc: withoutStorage() } as never);
    const remove = jest.spyOn(api, "delete");
    write(withoutStorage());
    await command(SchemaPush, { yes: true }).run();
    expect(get).toHaveBeenCalledWith("/api/services/123");
    expect(patch).toHaveBeenCalledWith("/api/services/123", { apsorc: withoutStorage() });
    expect(remove).not.toHaveBeenCalled();
    const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
    expect(readme).toMatch(/public[^\n]*defaults to false/);
    expect(readme).toMatch(/remov[^\n]*never requests data deletion/i);
  });

  test("[461.8] publishes the runtime storage shape and private default in JSON Schema", () => {
    const schema = JSON.parse(fs.readFileSync(path.join(root, "apsorc.schema.json")).toString()).properties.storage;
    expect(schema).toMatchObject({ type: "object", required: ["buckets"], additionalProperties: false });
    expect(schema.properties.buckets.items).toMatchObject({
      type: "object", required: ["name"], additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 80, pattern: "\\S" },
        public: { type: "boolean", default: false },
        versioning: { type: "boolean" },
      },
    });
  });

  test.each(["a", "a".repeat(80), "😀".repeat(80), " invoices "])("[461.8] accepts the name boundary %s", async (name) => {
    const declaration = { buckets: [{ name }] };
    write({ ...valid, storage: declaration });
    expect(parseApsorc()).toHaveProperty("storage", declaration);
    const checked = await localSchemaCheck();
    expect(checked.errors).toEqual([]);
    const schema = JSON.parse(fs.readFileSync(path.join(root, "apsorc.schema.json")).toString());
    expect(new Ajv({ strict: false }).compile(schema.properties.storage)(declaration)).toBe(true);
    write({ ...valid, storage: { buckets: [] } });
    expect(parseApsorc()).toHaveProperty("storage.buckets", []);
  });

  test.each([false, true])("[461.9] stops invalid target or remote storage before prompts, backups, and file writes with yes=%s", async (yes) => {
    const get = jest.spyOn(schemaApi, "get").mockResolvedValue(withoutStorage());
    const backup = jest.spyOn(manager, "createBackup");
    const bad = { ...valid, storage: { buckets: [{ name: "invoice", public: "false" }] } };
    write(bad);
    const before = fs.readFileSync(".apsorc");
    await expect(command(SchemaPull, { yes: false }).run()).rejects.toThrow(/storage/);
    expect(() => writeApsorcFile(withoutStorage(), ".apsorc")).toThrow(/storage/);
    const importer = importCommand({ out: ".apsorc", yes });
    await expect(importer.run()).rejects.toThrow(/storage/);
    expect(fs.readFileSync(".apsorc").equals(before)).toBe(true);
    const malformed = JSON.stringify(valid).slice(1);
    fs.writeFileSync(".apsorc", malformed);
    await expect(importer.run()).rejects.toThrow(/parse/);
    expect(fs.readFileSync(".apsorc", "utf8")).toBe(malformed);
    write(valid);
    get.mockResolvedValue(bad as never);
    await expect(command(SchemaPull, { yes: false }).run()).rejects.toThrow(/storage/);
    expect(inquirer.prompt).not.toHaveBeenCalled();
    expect(backup).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(".apsorc").toString())).toEqual(valid);
  });

  test.each(["// local schema\n", "/* local schema */\n"])("[461.10] reads the exact output file after comment %s and accepts empty remote buckets", async (comment) => {
    write({ ...valid, storage: { buckets: [{ name: "unrelated" }] } }, path.join(homeDir, ".apsorc"));
    const out = path.join(dir, "target.apsorc");
    fs.writeFileSync(out, JSON.stringify(valid).replace("{", "{\n" + comment));
    await importCommand({ out, yes: true }).run();
    expect(JSON.parse(fs.readFileSync(out).toString()).storage).toEqual(storage);
    fs.writeFileSync(".apsorc", `[storage]\nbuckets[]=invalid\n`);
    expect(() => writeApsorcFile(withoutStorage(), ".apsorc")).toThrow(/storage/);
    fs.writeFileSync(".apsorc", JSON.stringify(valid).replace("{", "{\n" + comment));
    expect(parseApsorc()).toHaveProperty("storage", storage);
    jest.spyOn(schemaApi, "get").mockResolvedValue({ ...valid, storage: { buckets: [] } });
    await command(SchemaPull, { yes: true }).run();
    expect(JSON.parse(fs.readFileSync(".apsorc").toString()).storage).toEqual({ buckets: [] });
  });
});

test("[461.14] reads explicit JSONC for access tests and rejects unsafe files before requests", async () => {
  const run = jest.spyOn(access, "accessTest").mockResolvedValue({ ok: true, steps: [], lines: [], failures: [], notes: [] } as never);
  for (const version of [1, 2]) {
    fs.writeFileSync("access.apsorc", "// access schema\n" + JSON.stringify({ ...valid, version }));
    const instance = command(TestAccess, { schema: "access.apsorc", url: "https://service.example", json: true });
    // eslint-disable-next-line no-await-in-loop -- Each case replaces the same schema file.
    await instance.run();
    expect(run).toHaveBeenLastCalledWith(dir, expect.any(Array), expect.any(Object), expect.objectContaining({ storage }));
  }
  for (const text of ['{"provider-secret-fixture":', JSON.stringify({ ...valid, storage: { buckets: [{ name: "" }] } })]) {
    run.mockClear();
    logs = [];
    fs.writeFileSync("access.apsorc", text);
    // eslint-disable-next-line no-await-in-loop -- Each case replaces the same schema file.
    await expect(command(TestAccess, { schema: "access.apsorc", url: "https://service.example", json: true }).run()).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    expect(logs.join(" ")).not.toContain(secret);
  }
});

test("[461.9] rejects invalid storage before init and metadata writers replace a schema", async () => {
  const bad = { ...valid, storage: { buckets: [{ name: "" }] } };
  delete bad.language;
  const text = JSON.stringify(bad);
  fs.writeFileSync(".apsorc", text);
  expect(writeApsorcIdentity(dir, { serviceName: "invoice", serviceId: "1", workspaceId: "1" })).toBe(false);
  stampApsorcLanguage(dir, "typescript", () => {
    throw new Error("unexpected write");
  });
  expect(fs.readFileSync(".apsorc", "utf8")).toBe(text);
  await expect(command(Init, { schema: ".apsorc", name: "invoice", language: "typescript" }).run()).rejects.toThrow(/readable .apsorc/);
  expect(fs.readFileSync(".apsorc", "utf8")).toBe(text);
});

test("[461.3] validates storage when dev reads the project language", () => {
  const dev = command(Dev, {}) as unknown as { detectLanguage: () => string };
  fs.writeFileSync(".apsorc", "// project\n" + JSON.stringify({ ...valid, language: "python" }));
  expect(dev.detectLanguage()).toBe("python");
  write({ ...valid, language: "go", storage: { buckets: [{ name: "" }] } });
  expect(dev.detectLanguage()).toBe("typescript");
});

test.each(invalid)("[461.3] deploy and doctor refuse $label before a request or a diagnostic", async ({ storage: badStorage }) => {
  const service = jest.spyOn(servicesApi, "get").mockResolvedValue({ id: "123", name: "invoice" } as never);
  const trigger = jest.spyOn(buildApi, "trigger").mockResolvedValue({ id: "1" } as never);
  const diagnostics = jest.spyOn(doctorRunner, "runDiagnostics").mockResolvedValue([]);
  write({ ...valid, storage: badStorage });
  const before = fs.readFileSync(".apsorc", "utf8");
  const deploy = command(Deploy, { env: "production", yes: true, "skip-push": true, "no-wait": true });
  const doctor = command(Doctor, { json: true });
  for (const instance of [deploy, doctor]) {
    // eslint-disable-next-line no-await-in-loop -- Each command must reject the fixture.
    const error = await instance.run().catch((error_) => error_);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/storage/);
    expect(error.message).not.toContain(secret);
  }
  expect(service).not.toHaveBeenCalled();
  expect(trigger).not.toHaveBeenCalled();
  expect(diagnostics).not.toHaveBeenCalled();
  expect(fs.readFileSync(".apsorc", "utf8")).toBe(before);
});

test.each(invalid)("[461.3] deploy with skip-migrate refuses $label before a request", async ({ storage: badStorage }) => {
  const service = jest.spyOn(servicesApi, "get").mockResolvedValue({ id: "123", name: "invoice" } as never);
  const trigger = jest.spyOn(buildApi, "trigger").mockResolvedValue({ id: "1" } as never);
  write({ ...valid, storage: badStorage });
  const error = await command(Deploy, { env: "production", yes: true, "skip-migrate": true, "no-wait": true }).run().catch((error_) => error_);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toMatch(/storage/);
  expect(error.message).not.toContain(secret);
  expect(service).not.toHaveBeenCalled();
  expect(trigger).not.toHaveBeenCalled();
});

test("[461.4] deploy with skip-migrate redacts malformed JSON before a request", async () => {
  const service = jest.spyOn(servicesApi, "get").mockResolvedValue({ id: "123", name: "invoice" } as never);
  fs.writeFileSync(".apsorc", `{"storage": ${secret}}`);
  const error = await command(Deploy, { env: "production", yes: true, "skip-migrate": true, "no-wait": true }).run().catch((error_) => error_);
  expect(error.message).toMatch(/Failed to parse .apsorc/);
  expect(error.message).not.toContain(secret);
  expect(service).not.toHaveBeenCalled();
});

test("[461.2] deploy with skip-migrate continues with valid storage and with no .apsorc", async () => {
  const service = jest.spyOn(servicesApi, "get").mockRejectedValue(new Error("request reached"));
  const flags = { env: "production", yes: true, "skip-migrate": true, "no-wait": true };
  await expect(command(Deploy, flags).run()).rejects.toThrow("request reached");
  fs.unlinkSync(".apsorc");
  await expect(command(Deploy, flags).run()).rejects.toThrow("request reached");
  expect(service).toHaveBeenCalledTimes(2);
});

test("[461.3] deploy with skip-migrate and skip-push does not read the local schema", async () => {
  jest.spyOn(servicesApi, "get").mockResolvedValue({ id: "123", name: "invoice" } as never);
  const trigger = jest.spyOn(buildApi, "trigger").mockResolvedValue({ id: "1" } as never);
  write({ ...valid, storage: null });
  await command(Deploy, { env: "production", yes: true, "skip-migrate": true, "skip-push": true, "no-wait": true }).run();
  expect(trigger).toHaveBeenCalledTimes(1);
});

test("[461.3] deploy and doctor accept a valid storage declaration", async () => {
  jest.spyOn(servicesApi, "get").mockResolvedValue({ id: "123", name: "invoice" } as never);
  const trigger = jest.spyOn(buildApi, "trigger").mockResolvedValue({ id: "1" } as never);
  const diagnostics = jest.spyOn(doctorRunner, "runDiagnostics").mockResolvedValue([]);
  await command(Deploy, { env: "production", yes: true, "skip-push": true, "no-wait": true }).run();
  await command(Doctor, { json: true }).run();
  expect(trigger).toHaveBeenCalledTimes(1);
  expect(diagnostics).toHaveBeenCalledTimes(1);
  expect(readApsorcFile().apsorc.storage).toEqual(storage);
});

test.each([
  ["duplicate", [{ name: secret }, { name: secret }]],
  ["long", [{ name: secret.repeat(4) }]],
])("[461.4] omits a %s bucket name from errors", async (_label, buckets) => {
  const schema = { ...valid, storage: { buckets } };
  write(schema);
  for (const read of [() => parseApsorc(), () => readApsorcFile()]) {
    expect(read).toThrow(/storage\.buckets\[\d]\.name/);
    expect(read).not.toThrow(secret);
  }
  for (const args of [{ schema_json: JSON.stringify(schema) }, {}]) {
    // eslint-disable-next-line no-await-in-loop -- Both MCP paths must omit the name.
    const result = await validateMcp(args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secret);
  }
});

test("[461.14] ignores home and environment storage and refuses null storage in an access schema", async () => {
  const run = jest.spyOn(access, "accessTest").mockResolvedValue({ ok: true, steps: [], lines: [], failures: [], notes: [] } as never);
  write({ ...valid, storage: { buckets: [{ name: "unrelated" }] } }, path.join(homeDir, ".apsorc"));
  const storageKey = "apso_storage__buckets";
  process.env[storageKey] = "unrelated";
  const flags = { schema: "access.apsorc", url: "https://service.example", json: true };
  write(withoutStorage(), "access.apsorc");
  await command(TestAccess, flags).run();
  const [, entities, relationships, options] = run.mock.calls[0];
  expect((options as { storage?: unknown }).storage).toBeUndefined();
  write(valid, "access.apsorc");
  await command(TestAccess, flags).run();
  expect(run.mock.calls[1][1]).toEqual(entities);
  expect(run.mock.calls[1][2]).toEqual(relationships);
  expect(run.mock.calls[1][3]).toMatchObject({ storage });
  run.mockClear();
  write({ ...valid, storage: null }, "access.apsorc");
  logs = [];
  await expect(command(TestAccess, flags).run()).rejects.toThrow();
  expect(logs.join("\n")).toContain("storage must be an object");
  expect(run).not.toHaveBeenCalled();
});

test.each([
  ["migrate plan", MigratePlan, []],
  ["migrate", Migrate, ["--skip-generate"]],
])("[461.16] apso %s refuses a malformed plan without source text", async (_label, Command, args) => {
  const { info } = console;
  const planPath = path.join(dir, ".apso/migration-plan.json");
  const malformed = `{"x":${secret}}`;
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.writeFileSync(planPath, malformed);
  write(valid, "deployed.apsorc");
  jest.spyOn(Command.prototype, "log").mockImplementation((message) => {
    logs.push(String(message));
  });
  try {
    const error = await Command.run(["--baseline", "deployed.apsorc", ...args], root).catch((error_) => error_);
    expect(error).toBeInstanceOf(Error);
    const output = [String(error), ...logs].join("\n");
    expect(output).toContain(planPath);
    // Node cuts the text it quotes, so also look for the start of the value.
    expect(output).not.toContain("provider");
    const { calls } = (telemetry.capturePostHogException as jest.Mock).mock;
    expect(calls.map(([reported]) => String(reported)).join("\n")).not.toContain(secret);
    expect(JSON.stringify((telemetry.track as jest.Mock).mock.calls)).not.toContain(secret);
    expect(fs.readFileSync(planPath, "utf8")).toBe(malformed);
  } finally {
    console.info = info;
  }
});

test.each([
  ["typescript", false, false],
  ["typescript", true, false],
  ["python", true, false],
  ["go", true, false],
  ["typescript", true, true],
])("[461.15] apso migrate reports a nullable answer that needs no SQL (%s, json %s, skip-generate %s)", async (language, json, skip) => {
  const { info } = console;
  const terminal = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const schema = (nullable: boolean) => ({
    ...valid,
    language,
    entities: [{ name: "Invoice", fields: [{ name: "title", type: "text", ...(nullable && { nullable }) }] }],
  });
  write(schema(false));
  write(schema(true), "deployed.apsorc");
  const original = fs.readFileSync(".apsorc", "utf8");
  // Record what each generate run reads, because the rewrite must come first.
  const generated: unknown[] = [];
  jest.spyOn(verify, "run").mockImplementation(async (_cmd, args) => {
    expect(args.slice(1)).toEqual(["generate", "--language", language]);
    generated.push(readApsorcFile().apsorc.entities[0].fields![0].nullable);
    return { ok: true, output: "" };
  });
  jest.spyOn(Migrate.prototype, "log").mockImplementation((message) => {
    logs.push(String(message));
  });
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  try {
    await Migrate.run([
      "--baseline", "deployed.apsorc", "--answer", "backfill:Invoice.title=nullable",
      ...(json ? ["--json"] : []), ...(skip ? ["--skip-generate"] : []),
    ], root);
  } finally {
    console.info = info;
    if (terminal) Object.defineProperty(process.stdout, "isTTY", terminal);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  }
  expect(readApsorcFile().apsorc.entities[0].fields![0].nullable).toBe(true);
  expect(generated).toEqual(skip ? [] : [undefined, true]);
  const [name] = fs.readdirSync(".apso/backups");
  const backup = path.join(".apso/backups", name);
  expect(fs.readFileSync(backup, "utf8")).toBe(original);
  expect(fs.existsSync(".apso/migration-plan.json")).toBe(false);
  const output = logs.join("\n");
  if (json) expect(JSON.parse(output)).toEqual({ status: "up-to-date", schemaUpdated: true, backup });
  else {
    expect(output).toContain("Updated .apsorc");
    expect(output).toContain(backup);
    expect(output).not.toContain("The database already matches .apsorc. Nothing to migrate.");
  }
});

const titleSchema = (nullable: boolean) => ({
  ...valid,
  entities: [{ name: "Invoice", fields: [{ name: "title", type: "text", nullable }] }],
});

test("[461.18] apso migrate generate deletes the plan after a nullable answer that needs no SQL", async () => {
  write(titleSchema(false));
  write(titleSchema(true), "deployed.apsorc");
  jest.spyOn(MigratePlan.prototype, "log").mockImplementation(() => { /* no-op */ });
  jest.spyOn(MigrateGenerate.prototype, "log").mockImplementation((message) => {
    logs.push(String(message));
  });
  await MigratePlan.run(["--baseline", "deployed.apsorc", "--answer", "backfill:Invoice.title=nullable"], root);
  expect(fs.existsSync(".apso/migration-plan.json")).toBe(true);
  await MigrateGenerate.run(["--baseline", "deployed.apsorc", "--json"], root);
  expect(JSON.parse(logs.join("\n"))).toMatchObject({ ok: true, needed: false, schemaUpdated: true });
  expect(readApsorcFile().apsorc.entities[0].fields![0].nullable).toBe(true);
  expect(fs.existsSync(".apso/migration-plan.json")).toBe(false);
});

test.each([
  ["no SQL", false, false],
  ["no SQL", false, true],
  ["SQL", true, false],
  ["SQL", true, true],
])("[461.21] apso migrate generate reports the schema change with %s (needed %s, json %s)", async (_label, needed, json) => {
  const local = titleSchema(false);
  if (needed) local.entities[0].fields.push({ name: "note", type: "text", nullable: true });
  write(local);
  write(titleSchema(true), "deployed.apsorc");
  const original = fs.readFileSync(".apsorc", "utf8");
  jest.spyOn(MigratePlan.prototype, "log").mockImplementation(() => { /* no-op */ });
  jest.spyOn(MigrateGenerate.prototype, "log").mockImplementation((message) => {
    logs.push(String(message));
  });
  await MigratePlan.run(["--baseline", "deployed.apsorc", "--answer", "backfill:Invoice.title=nullable"], root);
  await MigrateGenerate.run(["--baseline", "deployed.apsorc", ...(json ? ["--json"] : [])], root);

  expect(readApsorcFile().apsorc.entities[0].fields![0].nullable).toBe(true);
  const [name] = fs.readdirSync(".apso/backups");
  const backup = path.join(".apso/backups", name);
  expect(fs.readFileSync(backup, "utf8")).toBe(original);
  const migration = needed
    ? path.join("src/migrations", fs.readdirSync("src/migrations").find((file) => file.endsWith(".ts"))!)
    : undefined;
  const output = logs.join("\n");
  if (json) {
    expect(logs).toHaveLength(1);
    expect(JSON.parse(output)).toMatchObject({ ok: true, needed, schemaUpdated: true, backup, ...(migration && { file: migration }) });
    return;
  }
  expect(output).toContain(`Updated .apsorc with the nullable answers. The initial file is in ${backup}.`);
  expect(output).toContain("apso generate");
  expect(output).not.toContain("The database already matches; no migration needed.");
  if (migration) expect(output).toContain(`Created ${migration}`);
  else expect(output).toContain("No migration is necessary.");
});

test("[461.21] apso migrate generate keeps its summary when nothing changed", async () => {
  write(titleSchema(true));
  write(titleSchema(true), "deployed.apsorc");
  jest.spyOn(MigrateGenerate.prototype, "log").mockImplementation((message) => {
    logs.push(String(message));
  });
  await MigrateGenerate.run(["--baseline", "deployed.apsorc"], root);
  const output = logs.join("\n");
  expect(output).toContain("The database already matches; no migration needed.");
  expect(output).not.toContain("Updated .apsorc");
  expect(fs.existsSync(".apso/backups")).toBe(false);
});

test("[461.19] the current-schema resource returns the validated schema as JSON", async () => {
  const schema = { ...valid, relationships: [{ from: "Invoice", to: "Invoice", type: "ManyToOne", to_name: "parent", nullable: true }] };
  const text = `// ${secret}\n${JSON.stringify(schema).replace("{", `{ /* ${secret} */ `)}`;
  fs.writeFileSync(".apsorc", text);
  const { contents } = await currentSchema();
  expect(contents).toHaveLength(1);
  expect(contents[0]).toMatchObject({ uri: "apso://current-schema", mimeType: "application/json" });
  expect(JSON.parse(contents[0].text)).toEqual(schema);
  expect(contents[0].text).not.toContain(secret);
  expect(fs.readFileSync(".apsorc", "utf8")).toBe(text);
});

test("[461.19] the current-schema resource omits a replaced duplicate storage value", async () => {
  // JSON.stringify cannot write a duplicate key, so add the first one as text.
  const text = JSON.stringify(valid).replace("{", `{"storage":{"token":"${secret}"},`);
  fs.writeFileSync(".apsorc", text);
  const { contents } = await currentSchema();
  expect(JSON.parse(contents[0].text).storage).toEqual(storage);
  expect(contents[0].text).not.toContain(secret);
  expect(fs.readFileSync(".apsorc", "utf8")).toBe(text);
});

test("[461.19] the current-schema resource keeps its refusal and absent-file replies", async () => {
  write({ ...valid, storage: { buckets: [], [secret]: true } });
  await expect(currentSchema()).rejects.toThrow(/^Cannot read current schema\.$/);
  fs.rmSync(".apsorc");
  const { contents } = await currentSchema();
  expect(contents[0]).toMatchObject({ mimeType: "text/plain", text: expect.stringContaining("No .apsorc file found") });
});

const signedIn = { type: "signed-in" };
const declare = (policies?: unknown) => ({ buckets: [{ ...storage.buckets[0], ...(policies === undefined ? {} : { policies }) }] });
const refused = (scenario: string) => invalid.filter((fixture) => fixture.scenario === scenario);
const matchesJsonSchema = (declaration: unknown) => {
  const schema = JSON.parse(fs.readFileSync(path.join(root, "apsorc.schema.json")).toString());
  return new Ajv({ strict: false }).compile(schema.properties.storage)(declaration);
};

async function expectAccepted(declaration: unknown) {
  write({ ...valid, storage: declaration });
  logs = [];
  await command(SchemaValidate, { local: true }).run();
  expect(logs).toContain("Validation passed.");
  expect(parseApsorc().storage).toEqual(declaration);
  expect(matchesJsonSchema(declaration)).toBe(true);
}

async function expectRefused(declaration: unknown, field: string): Promise<string> {
  write({ ...valid, storage: declaration });
  const error = await command(SchemaValidate, { local: true }).run().catch((error_: unknown) => error_);
  expect(error).toBeInstanceOf(Error);
  const { message } = error as Error;
  // The space after the field stops a match on a longer path.
  expect(message).toContain(`.apsorc ${field} `);
  expect(logs).not.toContain("Validation passed.");
  expect(matchesJsonSchema(declaration)).toBe(false);
  return message;
}

describe("storage policies", () => {
  test("[509.1] accepts a policy for any signed-in user", async () => {
    await expectAccepted(declare([{ operations: ["upload", "list", "download", "remove"], condition: signedIn }]));
  });

  test("[509.2] accepts a folder policy on the claim sub", async () => {
    await expectAccepted(declare([{ operations: ["upload", "list"], condition: { type: "folder", claim: "sub" } }]));
  });

  test("[509.3] accepts a folder policy on a named claim", async () => {
    await expectAccepted(declare([{ operations: ["download"], condition: { type: "folder", claim: "org_id" } }]));
  });

  test("[509.4] accepts a bucket with no policies and with an empty list", async () => {
    await expectAccepted(declare());
    await expectAccepted(declare([]));
  });

  test.each(refused("509.5"))("[509.5] refuses a $label and lists the permitted operations", async ({ storage: declaration, field }) => {
    const message = await expectRefused(declaration, field!);
    for (const operation of ["upload", "list", "download", "remove"]) expect(message).toContain(operation);
    expect(message).not.toContain("delete");
  });

  test.each(refused("509.6"))("[509.6] refuses a $label", async ({ storage: declaration, field }) => {
    await expectRefused(declaration, field!);
  });

  test.each(refused("509.7"))("[509.7] refuses a $label", async ({ storage: declaration, field }) => {
    await expectRefused(declaration, field!);
  });

  test.each(refused("509.8"))("[509.8] refuses a $label", async ({ storage: declaration, field }) => {
    await expectRefused(declaration, field!);
  });

  test.each(refused("509.9"))("[509.9] refuses $label on each path without the supplied values", async ({ storage: declaration, field }) => {
    expect(await expectRefused(declaration, field!)).not.toContain(secret);
    const schema = { ...valid, storage: declaration };
    const paths: (() => unknown)[] = [
      () => parseApsorc(),
      () => parseApsorcV1(schema),
      () => parseApsorcV2(schema),
      () => command(SchemaLint, {}).run(),
      () => Generate.run(["--language", "typescript", "--skip-format"], root),
      () => command(Deploy, { env: "production", yes: true, "skip-migrate": true, "no-wait": true }).run(),
      () => command(Doctor, { json: true }).run(),
      () => currentSchema(),
    ];
    for (const run of paths) {
      // eslint-disable-next-line no-await-in-loop -- each path must refuse the fixture
      const error = await Promise.resolve().then(run).catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(secret);
    }
    for (const run of [
      () => validateMcp({ schema_json: JSON.stringify(schema) }),
      () => validateMcp({}),
      () => granularTools.lint_schema({}),
      () => granularTools.scaffold_api({}),
    ]) {
      // eslint-disable-next-line no-await-in-loop -- each MCP path must refuse the fixture
      const result = await run();
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    const reported = (telemetry.capturePostHogException as jest.Mock).mock.calls.map(([error]) => String(error));
    expect(reported.length).toBeGreaterThan(0);
    expect(reported.join("\n")).not.toContain(secret);
    expect(JSON.stringify((telemetry.track as jest.Mock).mock.calls)).not.toContain(secret);
    expect(logs.join("\n")).not.toContain(secret);
  });

  test("[509.10] schema lint names the policy field, omits the value and keeps the file", async () => {
    write({ ...valid, storage: declare([{ operations: [secret], condition: signedIn }]) });
    const before = fs.readFileSync(".apsorc", "utf8");
    const backup = jest.spyOn(manager, "createBackup");
    for (const flags of [{}, { fix: true }]) {
      // eslint-disable-next-line no-await-in-loop -- lint must refuse the file with and without --fix
      const error = await command(SchemaLint, flags).run().catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("storage.buckets[0].policies[0].operations[0]");
      expect((error as Error).message).not.toContain(secret);
    }
    expect(logs.join("\n")).not.toContain(secret);
    expect(backup).not.toHaveBeenCalled();
    expect(fs.readFileSync(".apsorc", "utf8")).toBe(before);
  });

  test.each(refused("509.12"))("[509.12] refuses $label", async ({ storage: declaration, field }) => {
    await expectRefused(declaration, field!);
  });

  test("[509.13] accepts more than one policy and a repeated operation", async () => {
    await expectAccepted(declare([
      { operations: ["download", "download"], condition: signedIn },
      { operations: ["upload", "download"], condition: { type: "folder", claim: "sub" } },
    ]));
  });
});
