import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Generate from "../../../src/commands/generate";
import SchemaValidate from "../../../src/commands/schema/validate";

// apsoai/cli#471: the storage tools of a Go service, through the commands a developer runs.
type Apsorc = Record<string, unknown>;

// The output of the commit before the storage tools, as SHA-256 digests by path.
const base: Record<string, { apsorc: Apsorc; files: Record<string, string> }> = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../../fixtures/go-no-storage-471.json")).toString()
);
const MAIN = "package main\n\nfunc main() {\n\troutes.RegisterAllRoutes(api, db)\n}\n";
const STORAGE = { buckets: [{ name: "invoices" }] };
const AUTH = { provider: "jwt", jwt: { issuer: "https://issuer.example.com/", audience: "api" } };

const cwd = process.cwd();
let dir: string;
let output: string[];
let exitCode: typeof process.exitCode;
beforeEach(() => {
  exitCode = process.exitCode;
  process.exitCode = undefined;
  output = [];
  const keep = (text?: unknown) => {
    output.push(String(text));
  };
  jest.spyOn(console, "log").mockImplementation(keep);
  jest.spyOn(SchemaValidate.prototype, "log").mockImplementation(keep);
  jest.spyOn(SchemaValidate.prototype, "warn").mockImplementation((warning) => {
    keep(warning);
    return warning;
  });
});
afterEach(() => {
  process.chdir(cwd);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
  process.exitCode = exitCode;
});

/** A Go project folder with this .apsorc and a stock entry point. */
const project = (apsorc: Apsorc) => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-go-storage-"));
  fs.mkdirSync(path.join(dir, "cmd"));
  fs.writeFileSync(path.join(dir, "cmd", "main.go"), MAIN);
  fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(apsorc));
  process.chdir(dir);
};
const generate = () => Generate.run(["--language", "go"]);
const exists = (file: string) => fs.existsSync(path.join(dir, file));
const read = (file: string) => fs.readFileSync(path.join(dir, file)).toString();

const apsorc = (entity: object, extra: object): Apsorc => ({
  version: 2,
  rootFolder: ".",
  language: "go",
  apiType: "Rest",
  entities: [{ fields: [{ name: "title", type: "text" }], ...entity }],
  relationships: [],
  ...extra,
});

/** The error a command rejects with, or null when it succeeds. */
const failure = (run: Promise<unknown>) =>
  run.then(
    () => null,
    (error: any) => error
  );

const digests = () =>
  Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
      .filter((file) => file.startsWith("autogen/") || file === "cmd/main.go")
      .map((file) => [file, createHash("sha256").update(read(file)).digest("hex")])
  );

describe("Go storage tools", () => {
  test.each(
    Object.keys(base).flatMap((name) => [
      { name, storage: undefined, declared: "no storage block" },
      { name, storage: { buckets: [] }, declared: "an empty buckets array" },
    ])
  )("[471.9] $name with $declared generates the files of the base commit", async ({ name, storage }) => {
    project({ ...base[name].apsorc, storage });
    await generate();
    expect(digests()).toEqual(base[name].files);
  });

  test("[471.12] an entity tool with the name of a storage tool is an error that writes no files", async () => {
    project(apsorc({ name: "File", mcp: true }, { auth: AUTH, storage: STORAGE }));
    const error = await failure(generate());
    expect(error?.oclif?.exit).toBe(1);
    for (const text of ["File", "list_files", "delete_file", "mcp setting"]) expect(error?.message).toContain(text);
    expect(exists("autogen")).toBe(false);
    expect(read("cmd/main.go")).toBe(MAIN);

    expect(await failure(SchemaValidate.run(["--local"]))).not.toBeNull();
    for (const text of ["File", "list_files", "delete_file"]) expect(output.join("\n")).toContain(text);
  });

  test("[471.12] the names are free when the storage tools are off", async () => {
    project(apsorc({ name: "File", mcp: true }, { auth: AUTH }));
    await generate();
    expect(exists("autogen/routes/mcp.go")).toBe(true);
  });

  test("[471.13] storage without an auth block generates no storage tool and says so", async () => {
    project(apsorc({ name: "Note" }, { storage: STORAGE }));
    await generate();
    const warning = "The storage tools need an auth block with a sign-in provider in .apsorc, so none were generated.";
    expect(output.join("\n")).toContain(warning);
    expect(exists("autogen/routes/storage.go")).toBe(false);
    expect(exists("autogen/routes/mcp.go")).toBe(false);
    expect(read("cmd/main.go")).toBe(MAIN);

    await SchemaValidate.run(["--local"]);
    expect(output.filter((line) => line.includes(warning)).length).toBe(2);
  });

  test.each(["userId", "organizationId"])("[510.18] scopeBy %s and a provider with no tenant claim give no storage warning", async (scopeBy) => {
    const entity = { name: "Note", scopeBy, fields: [{ name: scopeBy, type: "text" }] };
    project(apsorc(entity, { auth: AUTH, storage: STORAGE }));
    await generate();
    expect(process.exitCode ?? 0).toBe(0);
    expect(read("cmd/main.go")).toContain("routes.MountMCP(r, api)");
    await SchemaValidate.run(["--local"]);
    expect(output.length).toBeGreaterThan(0);
    expect(output.join("\n")).not.toContain("storage tool");
  });

  test("the generated code has the declared bucket names in the .apsorc order", async () => {
    project(apsorc({ name: "Note" }, { auth: AUTH, storage: { buckets: [{ name: "invoices" }, { name: 'a "quoted" name' }] } }));
    await generate();
    expect(read("autogen/routes/storage.go")).toContain('var storageDeclaredBuckets = []string{"invoices", "a \\"quoted\\" name"}');
  });

  test("the generated code has the policies of each bucket in the .apsorc order", async () => {
    const policies = [
      { operations: ["remove", "list"], condition: { type: "folder", claim: 'a "quoted" claim' } },
      { operations: ["list"], condition: { type: "signed-in" } },
    ];
    project(apsorc({ name: "Note" }, { auth: AUTH, storage: { buckets: [{ name: "locked" }, { name: "invoices", policies }] } }));
    await generate();
    const source = read("autogen/routes/storage.go");
    const data = source.slice(source.indexOf("var storagePolicies"), source.indexOf("\n}\n", source.indexOf("var storagePolicies")));
    expect(data.split("\n").map((line) => line.trim())).toEqual([
      "var storagePolicies = map[string][]storagePolicy{",
      '"locked": {',
      "},",
      '"invoices": {',
      '{operations: []string{"remove", "list"}, claim: "a \\"quoted\\" claim"},',
      '{operations: []string{"list"}, signedIn: true},',
      "},",
    ]);
    await generate();
    expect(read("autogen/routes/storage.go")).toBe(source);
  });
});
