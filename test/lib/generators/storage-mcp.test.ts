import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";
import { createHash, generateKeyPairSync } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { APSO_CRUD_DEPS, JOSE_DEP, LOGGING_DEP } from "../../../src/lib/utils/crud-deps";
import { storageToolErrors, storageToolWarnings } from "../../../src/lib/hosted-storage";
import type { StoragePolicy } from "../../../src/lib/storage";
import {
  AUTH,
  BOOTSTRAP,
  BUCKET_ID,
  Json,
  PROJECT,
  STORAGE,
  WIRED_BOOTSTRAP,
  apsorc,
  compile,
  generate,
  projectFiles,
  read,
  serviceProject,
  storageWith,
  tryGenerate,
  validate,
  writeProject,
} from "../../helpers/storage-mcp";

// apsoai/cli#469, #500 and #512: what apso generate and apso schema validate do with storage in a TypeScript project.
jest.setTimeout(60_000);

// The output of commit cf1f4f4, before the TypeScript storage tools, as SHA-256 digests by path.
const base: Record<string, { apsorc: Json; files: Record<string, string> }> = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../../fixtures/typescript-no-storage-469.json")).toString()
);

const NEEDS_AUTH = "The storage tools need an auth block";
const ONE_BUCKET = "need exactly one bucket";
const NO_TENANT = "maps no tenant claim";
const FIRST_FOLDER = "list_files uses the first folder policy with a valid claim";
const STORAGE_FILE = "src/autogen/guards/storage.ts";
const CONFIG = "src/config/nest-app.config.ts";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-storage-mcp-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const setSchema = (schema: Json) => fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(schema));
const exists = (file: string) => fs.existsSync(path.join(dir, file));
const count = (text: string, part: string) => text.split(part).length - 1;
const mcpVersion = () => JSON.parse(read(dir, "package.json")).dependencies["@apso/mcp"];
const FILE = { ...PROJECT, name: "File", mcp: true };
const folder = (claim: string, ...operations: StoragePolicy["operations"]): StoragePolicy => ({ operations, condition: { type: "folder", claim } });

const WITHOUT_STORAGE = Object.keys(base).flatMap((name) => [
  { name, storage: undefined, declared: "no storage property" },
  { name, storage: { buckets: [] }, declared: "an empty buckets array" },
]);

/** Generate a project without storage and expect the output of the base commit. */
async function expectBaseOutput(name: string, storage: unknown): Promise<void> {
  writeProject(dir, { ...base[name].apsorc, storage });
  await generate(dir);
  const digests = Object.fromEntries(
    Object.entries(projectFiles(dir))
      .filter(([file]) => file.startsWith("src/") || file === "package.json")
      .map(([file, text]) => [file, createHash("sha256").update(text).digest("hex")])
  );
  expect(digests).toEqual(base[name].files);
}

test.each(WITHOUT_STORAGE)("[469.10] $name with $declared generates the files of the base commit", ({ name, storage }) =>
  expectBaseOutput(name, storage)
);

test.each(WITHOUT_STORAGE)("[500.14] $name with $declared has no operator header", async ({ name, storage }) => {
  await expectBaseOutput(name, storage);
  for (const [file, text] of Object.entries(projectFiles(dir)))
    if (text.toLowerCase().includes("x-apso-operator-token")) throw new Error(file);
});

test("[500.12] raises the library to ^0.8.1 in a service with storage", async () => {
  writeProject(dir, apsorc(), { bootstrap: WIRED_BOOTSTRAP, dependencies: { "@apso/mcp": "0.6.0" } });
  expect(await generate(dir)).toMatch(/Set up MCP tools.*Run npm install/);
  expect(mcpVersion()).toBe("^0.8.1");
  expect(count(read(dir, CONFIG), "mountMcp(")).toBe(1);
  // A second run accepts the range that the first run wrote.
  expect(await generate(dir)).not.toContain("Set up MCP tools");
  expect(mcpVersion()).toBe("^0.8.1");
});

describe("[469.13] an existing service", () => {
  test.each([
    ["without mountMcp", BOOTSTRAP],
    ["with one mountMcp call", WIRED_BOOTSTRAP],
  ])("[469.13] gets the storage version of the library in a project %s", async (_label, bootstrap) => {
    writeProject(dir, apsorc(), { bootstrap, dependencies: { "@apso/mcp": "0.5.0" } });
    expect(await generate(dir)).toMatch(/Set up MCP tools.*Run npm install/);
    expect(mcpVersion()).toBe("^0.8.1");
    expect(count(read(dir, CONFIG), "mountMcp(")).toBe(1);
  });

  test("[469.13] gets the manual instruction when the CLI cannot change the bootstrap", async () => {
    const custom = "export async function configureNestApp() {}\n";
    writeProject(dir, apsorc(), { bootstrap: custom });
    const { error } = await tryGenerate(dir);
    expect(error?.message).toContain("storage in .apsorc");
    expect(error?.message).toContain("call mountMcp(app, document)");
    expect(read(dir, CONFIG)).toBe(custom);
  });
});

/** Expect the same one storage warning from generate and validate. */
async function expectWarning(schema: Json, warning: string): Promise<void> {
  setSchema(schema);
  for (const { output, error } of [await tryGenerate(dir), await validate(dir)]) {
    expect(error).toBeUndefined();
    expect(count(output, "storage tools")).toBe(1);
    expect(output).toContain(warning);
  }
}

test("[512.2] generates the same refusal for an empty policies list", async () => {
  writeProject(dir, apsorc({ storage: storageWith() }));
  await generate(dir);
  const absent = read(dir, STORAGE_FILE);
  setSchema(apsorc({ storage: storageWith([]) }));
  await generate(dir);
  expect(read(dir, STORAGE_FILE)).toBe(absent);
  expect(absent).toMatch(/const POLICIES: \w+\[] = \[];/);
});

test('[512.20] generates a storage service with "@apso/mcp" "^0.8.1" and no tenant claim warning', async () => {
  writeProject(dir, apsorc({ auth: { ...AUTH, claims: {} } }), { bootstrap: WIRED_BOOTSTRAP, dependencies: { "@apso/mcp": "^0.7.0" } });
  for (const { output, error } of [await tryGenerate(dir), await validate(dir)]) {
    expect(error).toBeUndefined();
    expect(output).not.toContain(NO_TENANT);
    expect(output).not.toContain("storage tools");
  }
  expect(mcpVersion()).toBe("^0.8.1");
  expect(exists(STORAGE_FILE)).toBe(true);
});

test.each<[string, StoragePolicy[]]>([
  ["two folder policies with different claims", [folder("org_id", "list"), folder("sub", "list")]],
  ["two folder policies with the same claim", [folder("sub", "list"), folder("sub", "list", "upload")]],
  ["one of two folder policies without list", [folder("org_id", "upload"), folder("sub", "list")]],
  ["a signed-in policy that permits list", [folder("org_id", "list"), folder("sub", "list"), { operations: ["list"], condition: { type: "signed-in" } }]],
])("no warning about the first folder policy: %s", (_label, policies) => {
  expect(storageToolWarnings("typescript", { auth: AUTH as any, storage: storageWith(policies) })).toEqual([]);
  expect(storageToolWarnings("go", { auth: AUTH as any, storage: storageWith(policies) })).toEqual([]);
});

const SIGNING_KEY = generateKeyPairSync("ec", { namedCurve: "P-256" })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

async function withStorageAccess(
  policies: StoragePolicy[],
  run: (access: (request: { operation: "list"; claims: { claims: Record<string, unknown> } }) => unknown) => void,
  installedVersion?: string
): Promise<void> {
  const projectDir = serviceProject(apsorc({ storage: storageWith(policies) }));
  const prevConfig = process.env.APSO_STORAGE_CONFIG;
  const prevKey = process.env.APSO_STORAGE_SIGNING_KEY;
  try {
    await generate(projectDir);
    compile(projectDir);
    if (installedVersion !== undefined) {
      const realPkgDir = path.join(path.dirname(require.resolve("@apso/mcp")), "..");
      const fakePkgDir = path.join(projectDir, "node_modules/@apso/mcp");
      fs.mkdirSync(fakePkgDir, { recursive: true });
      fs.cpSync(path.join(realPkgDir, "dist"), path.join(fakePkgDir, "dist"), { recursive: true });
      const pkg = JSON.parse(fs.readFileSync(path.join(realPkgDir, "package.json")).toString());
      fs.writeFileSync(path.join(fakePkgDir, "package.json"), JSON.stringify({ ...pkg, version: installedVersion }));
    }
    process.env.APSO_STORAGE_CONFIG = JSON.stringify({
      apiUrl: "http://127.0.0.1:4000",
      workspaceId: "10",
      serviceId: "20",
      environment: "staging",
      buckets: { invoices: BUCKET_ID },
    });
    process.env.APSO_STORAGE_SIGNING_KEY = SIGNING_KEY;
    const modPath = path.join(projectDir, "dist/autogen/guards/storage.js");
    const { McpStorageProvider } = require(modPath);
    const storage = await McpStorageProvider.useFactory();
    expect(storage).toBeDefined();
    run(storage.access);
  } finally {
    if (prevConfig === undefined) delete process.env.APSO_STORAGE_CONFIG;
    else process.env.APSO_STORAGE_CONFIG = prevConfig;
    if (prevKey === undefined) delete process.env.APSO_STORAGE_SIGNING_KEY;
    else process.env.APSO_STORAGE_SIGNING_KEY = prevKey;
    for (const file of Object.keys(require.cache)) {
      if (file.startsWith(projectDir)) delete require.cache[file];
    }
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
}

test("[520.5] returns each permitted folder once in policy order from the access hook", async () => {
  const manifest = path.join(path.dirname(require.resolve("@apso/mcp")), "..", "package.json");
  expect(JSON.parse(fs.readFileSync(manifest).toString()).version).toBe("0.8.1");
  const cases: [[string, string], [string, string], Record<string, unknown>][] = [
    [["org_id", "sub"], ["same", "same"], { allow: true, prefix: "same/" }],
    [["sub", "sub"], ["same", "org_1"], { allow: true, prefix: "same/" }],
    [["org_id", "sub"], ["user_a", "org_1"], { allow: true, prefixes: ["org_1/", "user_a/"] }],
  ];
  for (const [[firstClaim, secondClaim], [subValue, orgValue], expected] of cases) {
    // eslint-disable-next-line no-await-in-loop -- isolate each generated fixture
    await withStorageAccess([folder(firstClaim, "list"), folder(secondClaim, "list")], (access) => {
      const decision = access({ operation: "list", claims: { claims: { sub: subValue, "org_id": orgValue } } });
      expect(decision).toStrictEqual(expected);
    });
  }
});

test("[520.7] generates a TypeScript storage service with @apso/mcp ^0.8.1 and no first-folder warning", async () => {
  const policies = [folder("org_id", "list"), folder("sub", "list")];
  const cases: [string, string, boolean][] = [
    ["^0.8.0", "^0.8.1", true],
    ["0.8.0", "^0.8.1", true],
    ["^0.9.0", "^0.9.0", false],
  ];
  for (const [declared, expected, expectHint] of cases) {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-storage-mcp-"));
    try {
      writeProject(projectDir, apsorc({ storage: storageWith(policies) }), {
        bootstrap: WIRED_BOOTSTRAP,
        dependencies: { ...APSO_CRUD_DEPS, ...LOGGING_DEP, ...JOSE_DEP, "@apso/mcp": declared },
      });
      // eslint-disable-next-line no-await-in-loop -- isolate each generated fixture
      const generated = await tryGenerate(projectDir);
      expect(generated.error).toBeUndefined();
      expect(JSON.parse(read(projectDir, "package.json")).dependencies["@apso/mcp"]).toBe(expected);
      expect(generated.output).not.toContain(FIRST_FOLDER);
      if (expectHint) expect(generated.output).toContain("Run npm install");
      else expect(generated.output).not.toContain("Run npm install");

      // eslint-disable-next-line no-await-in-loop -- validate after generate
      const validated = await validate(projectDir);
      expect(validated.error).toBeUndefined();
      expect(validated.output).not.toContain(FIRST_FOLDER);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  }
});

test("[520.9] fails closed for multi-folder list_files when installed @apso/mcp is below 0.8.1", async () => {
  await withStorageAccess(
    [folder("org_id", "list"), folder("sub", "list")],
    (access) => {
      expect(access({ operation: "list", claims: { claims: { sub: "user_a", "org_id": "org_1" } } })).toStrictEqual({
        allow: false,
        message: "Multiple folder list policies require @apso/mcp 0.8.1 or later",
      });
      expect(access({ operation: "list", claims: { claims: { sub: "user_a" } } })).toStrictEqual({
        allow: true,
        prefix: "user_a/",
      });
    },
    "0.8.0"
  );
});

test("[469.18] selects no bucket when .apsorc declares two", async () => {
  const storage = { buckets: [{ name: "invoices" }, { name: "avatars" }] };
  writeProject(dir, apsorc());
  await expectWarning(apsorc({ storage }), ONE_BUCKET);
  expect(exists(STORAGE_FILE)).toBe(false);
  expect(read(dir, "src/autogen/guards/guards.module.ts")).not.toContain("McpStorageProvider");
  expect(read(dir, CONFIG)).toBe(BOOTSTRAP);

  await expectWarning(apsorc({ storage, auth: undefined }), NEEDS_AUTH);
});

test("[501.8] gives no warning when the sign-in provider maps no permissions claim", async () => {
  // The "clerk" provider maps a tenant claim and no permissions claim.
  writeProject(dir, apsorc({ auth: { provider: "clerk", jwt: { issuer: "https://clerk.example.com" } } }));
  for (const { output, error } of [await tryGenerate(dir), await validate(dir)]) {
    expect(error).toBeUndefined();
    expect(output).not.toContain("auth.claims.permissions");
    expect(output).not.toContain("storage tools");
  }
  expect(exists(STORAGE_FILE)).toBe(true);
});

test("[469.26] refuses an entity tool with the name of a storage tool", async () => {
  writeProject(dir, apsorc({ entities: [FILE] }));
  const before = projectFiles(dir);
  const { error } = await tryGenerate(dir);
  expect(error?.oclif?.exit).toBe(1);
  for (const text of ["File", "list_files", "delete_file"]) expect(error?.message).toContain(text);
  expect(projectFiles(dir)).toEqual(before);

  const validation = await validate(dir);
  expect(validation.error).toBeDefined();
  for (const text of ["File", "list_files", "delete_file"]) expect(validation.output).toContain(text);

  setSchema(apsorc({ entities: [{ ...PROJECT, name: "FileLink", mcp: ["create"] }] }));
  const link = await tryGenerate(dir);
  expect(link.error?.oclif?.exit).toBe(1);
  for (const text of ["FileLink", "create_file_link"]) expect(link.error?.message).toContain(text);

  setSchema(apsorc({ entities: [FILE], storage: undefined }));
  await generate(dir);
  expect(exists("src/autogen/File/File.controller.ts")).toBe(true);
});

test("a storage tool name is refused also with agent role lists and with http false", () => {
  for (const extra of [{ mcp: { read: ["admin"] } }, { http: false }]) {
    const [message] = storageToolErrors("typescript", { entities: [{ ...FILE, ...extra } as any], auth: AUTH as any, storage: STORAGE });
    expect(message).toContain("list_files");
  }
});

test.each([
  ["python", "app/main.py", "app = FastAPI()\napp.include_router(autogen_router)\n"],
  ["go", "cmd/main.go", "package main\n\nfunc main() {\n\troutes.RegisterAllRoutes(api, db)\n}\n"],
])("[469.28] gives no TypeScript storage message for %s", async (language, main, text) => {
  const rootFolder = language === "python" ? "app" : ".";
  writeProject(dir, apsorc({ language, rootFolder, auth: undefined, entities: [FILE] }));
  fs.mkdirSync(path.join(dir, path.dirname(main)), { recursive: true });
  fs.writeFileSync(path.join(dir, main), text);
  const output = await generate(dir, language);
  expect(count(output, NEEDS_AUTH)).toBe(1);
  for (const other of [ONE_BUCKET, NO_TENANT]) expect(output).not.toContain(other);
});

test("[469.29] generates the storage tools for a GraphQL service", async () => {
  writeProject(dir, apsorc({ apiType: "graphql", entities: [FILE] }));
  fs.writeFileSync(path.join(dir, "src/app-module.loader.ts"), "export const loadAppModule = () => undefined;\n");
  await generate(dir);
  expect(exists(STORAGE_FILE)).toBe(true);
  expect(read(dir, "src/autogen/guards/guards.module.ts")).toMatch(/import { McpStorageProvider } from '\.\/storage';[\S\s]*\n {4}McpStorageProvider,/);
  expect(mcpVersion()).toBe("^0.8.1");
  expect(count(read(dir, CONFIG), "mountMcp(")).toBe(1);
});

test("a complete declaration gives no storage warning", () => {
  expect(storageToolWarnings("typescript", { auth: AUTH as any, storage: STORAGE })).toEqual([]);
});

test("the claim function is exported only for a service with storage", async () => {
  writeProject(dir, apsorc());
  await generate(dir);
  expect(read(dir, "src/autogen/guards/auth.guard.ts")).toContain("export function claim(");
  setSchema(apsorc({ storage: undefined }));
  await generate(dir);
  expect(read(dir, "src/autogen/guards/auth.guard.ts")).toMatch(/^function claim\(/m);
});

test("the generated file has the exact bucket name of .apsorc", async () => {
  writeProject(dir, apsorc({ storage: { buckets: [{ name: 'a "quoted" \\ name' }] } }));
  await generate(dir);
  expect(read(dir, STORAGE_FILE)).toContain('const BUCKET = "a \\"quoted\\" \\\\ name";');
});
