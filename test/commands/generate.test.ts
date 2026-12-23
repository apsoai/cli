import { expect, describe, test, afterEach, jest } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Generate from "../../src/commands/generate";
import SchemaValidate from "../../src/commands/schema/validate";
import { ApsorcNamingError } from "../../src/lib/apsorc-parser";

// apsoai/cli#157: entities removed from .apsorc must lose their autogen files.
const entity = (name: string) => ({
  name,
  created_at: true,
  updated_at: true,
  primaryKeyType: "serial",
  fields: [{ name: "title", type: "text" }],
});

const writeApsorc = (dir: string, language: string, rootFolder: string, names: string[]) =>
  fs.writeFileSync(
    path.join(dir, ".apsorc"),
    JSON.stringify({
      version: 2,
      rootFolder,
      language,
      apiType: "Rest",
      entities: names.map((name) => entity(name)),
      relationships: [],
    })
  );

const listFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
    .sort();

const cwd = process.cwd();
afterEach(() => process.chdir(cwd));

describe("apso generate ignores renamedFrom (#411)", () => {
  test.each([
    ["typescript", "src"],
    ["python", "app"],
    ["go", "."],
  ])("[411.5] %s: the same files with and without it", async (language, rootFolder) => {
    jest.spyOn(console, "log").mockReturnValue();
    const generated = async (mark: object) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-generate-"));
      process.chdir(dir);
      writeApsorc(dir, language, rootFolder, ["Room"]);
      const apsorc = JSON.parse(fs.readFileSync(".apsorc").toString());
      Object.assign(apsorc.entities[0], mark);
      fs.writeFileSync(".apsorc", JSON.stringify(apsorc));
      await Generate.run(["--skip-format"]);
      const autogen = path.join(dir, rootFolder, "autogen");
      return listFiles(autogen).map((f) => [f, fs.readFileSync(path.join(autogen, f), "utf8")]);
    };
    const plain = await generated({});
    expect(plain.length).toBeGreaterThan(0);
    expect(await generated({ renamedFrom: "Channel" })).toEqual(plain);
  });
});

describe("apso generate removes stale autogen files", () => {
  test.each([
    ["typescript", "src"],
    ["python", "app"],
    ["go", "."],
  ])("%s", async (language, rootFolder) => {
    jest.spyOn(console, "log").mockReturnValue();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-generate-"));
    process.chdir(dir);
    const autogen = path.join(dir, rootFolder, "autogen");
    const extension = path.join(dir, rootFolder, "extensions", "Widget", "custom.txt");
    fs.mkdirSync(path.dirname(extension), { recursive: true });
    fs.writeFileSync(extension, "hand-written");
    // A template seed without the Apso header must survive cleanup.
    fs.mkdirSync(autogen, { recursive: true });
    fs.writeFileSync(path.join(autogen, ".gitkeep"), "");

    writeApsorc(dir, language, rootFolder, ["Gadget", "Widget"]);
    await Generate.run(["--skip-format"]);
    const before = listFiles(autogen);
    const widgetFiles = before.filter((f) => /widget/i.test(f));
    expect(widgetFiles.length).toBeGreaterThan(0);
    const gadgetFiles = before.filter((f) => /gadget/i.test(f));
    expect(gadgetFiles.length).toBeGreaterThan(0);
    const gadgetContents = gadgetFiles.map((f) => fs.readFileSync(path.join(autogen, f), "utf8"));

    writeApsorc(dir, language, rootFolder, ["Gadget"]);
    await Generate.run(["--skip-format"]);
    const after = listFiles(autogen);

    expect(after.filter((f) => /widget/i.test(f))).toEqual([]);
    expect(after.filter((f) => /gadget/i.test(f))).toEqual(gadgetFiles);
    expect(gadgetFiles.map((f) => fs.readFileSync(path.join(autogen, f), "utf8"))).toEqual(
      gadgetContents
    );
    expect(after).toContain(".gitkeep");
    expect(fs.readFileSync(extension, "utf8")).toBe("hand-written");
    // Two full generates, plus Biome formatting for TypeScript: slow on CI runners.
  }, 30_000);
});

describe("apso generate with tenant-scoped entities and no tenant claim", () => {
  test("warns and still succeeds", async () => {
    jest.spyOn(console, "log").mockReturnValue();
    const warn = jest.spyOn(Generate.prototype, "warn").mockImplementation((w) => w);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-generate-"));
    process.chdir(dir);
    fs.writeFileSync(
      path.join(dir, ".apsorc"),
      JSON.stringify({
        version: 2,
        rootFolder: "src",
        language: "typescript",
        apiType: "Rest",
        auth: { provider: "jwt", jwt: { issuer: "https://issuer.example.com/" } },
        entities: [{ ...entity("Invoice"), scopeBy: "organizationId" }],
        relationships: [],
      })
    );
    // Resolving is exit code 0; a failed generate rejects.
    await Generate.run(["--skip-format"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(
      'auth provider "jwt" (https://issuer.example.com/) has no tenant claim, but Invoice is tenant-scoped'
    );
    expect(fs.existsSync(path.join(dir, "src", "autogen", "guards", "auth.guard.ts"))).toBe(true);
  }, 30_000);
});


describe("apso generate on entities that share a table", () => {
  test("[295.3] apso generate stops before it writes any file when Member and member clash", async () => {
    jest.spyOn(console, "log").mockReturnValue();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-generate-"));
    process.chdir(dir);
    writeApsorc(dir, "typescript", "src", ["Member", "member"]);
    const listing = listFiles(dir);
    const bytes = fs.readFileSync(path.join(dir, ".apsorc"));
    expect(listing).toEqual([".apsorc"]);

    const error = await Generate.run(["--skip-format"]).then(
      () => null,
      (error_: unknown) => error_
    );
    expect(error).toBeInstanceOf(ApsorcNamingError);
    expect(error).toMatchObject({ code: "ENTITY_TABLE_COLLISION" });
    expect(listFiles(dir)).toEqual(listing);
    expect(fs.readFileSync(path.join(dir, ".apsorc")).equals(bytes)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("[295.4] Member and TeamMember validate and generate", async () => {
    jest.spyOn(console, "log").mockReturnValue();
    const logged: string[] = [];
    jest.spyOn(SchemaValidate.prototype, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-generate-"));
    process.chdir(dir);
    writeApsorc(dir, "typescript", "src", ["Member", "TeamMember"]);

    await SchemaValidate.run(["--local"]);
    expect(logged.join("\n")).toContain("Validation passed.");

    await Generate.run(["--skip-format"]);
    expect(fs.existsSync(path.join(dir, "src", "autogen", "Member", "Member.entity.ts"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "src", "autogen", "TeamMember", "TeamMember.entity.ts"))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 30_000);
});

// apsoai/cli#328: the Background of features/328.feature.
const booking = (expression: string, name = "booking_dates") => ({
  version: 2,
  rootFolder: "src",
  apiType: "Rest",
  entities: [
    { name: "Room", created_at: true, updated_at: true, fields: [{ name: "name", type: "text" }] },
    {
      name: "Booking",
      created_at: true,
      updated_at: true,
      fields: [
        { name: "start_date", type: "date" },
        { name: "end_date", type: "date" },
      ],
      checks: [{ name, expression }],
    },
  ],
  relationships: [{ from: "Booking", to: "Room", type: "ManyToOne" }],
});

describe("apso generate on a check expression with a missing column", () => {
  test("[328.9] apso generate stops before it writes any file when a check expression names a missing column", async () => {
    jest.spyOn(console, "log").mockReturnValue();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-generate-"));
    process.chdir(dir);
    fs.writeFileSync(
      path.join(dir, ".apsorc"),
      JSON.stringify({ ...booking("finish_date >= start_date"), language: "typescript" })
    );
    const listing = listFiles(dir);
    const bytes = fs.readFileSync(path.join(dir, ".apsorc"));
    expect(listing).toEqual([".apsorc"]);

    const error = await Generate.run(["--skip-format"]).then(
      () => null,
      (error_: unknown) => error_
    );
    expect(error).toBeInstanceOf(ApsorcNamingError);
    expect(error).toMatchObject({ code: "CHECK_UNKNOWN_COLUMN" });
    expect(listFiles(dir)).toEqual(listing);
    expect(fs.readFileSync(path.join(dir, ".apsorc")).equals(bytes)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("apso generate without a login", () => {
  test("[261.10] runs apso generate in an existing project without a login", async () => {
    jest.spyOn(console, "log").mockReturnValue();
    const saved = { home: process.env.HOME, config: process.env.APSO_CONFIG_DIR, token: process.env.APSO_TOKEN };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-generate-offline-"));
    const configDir = path.join(dir, "config");
    const fetchSpy = jest.spyOn(globalThis, "fetch");
    try {
      process.env.HOME = dir;
      process.env.APSO_CONFIG_DIR = configDir;
      delete process.env.APSO_TOKEN;
      const project = path.join(dir, "project");
      fs.mkdirSync(project);
      process.chdir(project);
      writeApsorc(project, "typescript", "src", ["Widget"]);

      // Resolving is exit code 0; a failed generate rejects.
      await Generate.run(["--skip-format"]);

      expect(fs.existsSync(path.join(project, "src", "autogen", "Widget", "Widget.entity.ts"))).toBe(true);
      expect(fs.existsSync(path.join(configDir, "credentials.json"))).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      for (const [key, value] of [["HOME", saved.home], ["APSO_CONFIG_DIR", saved.config], ["APSO_TOKEN", saved.token]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fetchSpy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("apso generate Go next-step instructions", () => {
  test("[352.5] lists go mod tidy and swag init in apso generate output for Go", async () => {
    const logged: string[] = [];
    const logSpy = jest.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-generate-go-"));
    try {
      process.chdir(dir);
      writeApsorc(dir, "go", ".", ["Widget"]);

      await Generate.run(["--skip-format"]);

      const stdout = logged.join("\n");
      expect(stdout).toContain("go mod tidy");
      expect(stdout).toContain(
        "go run github.com/swaggo/swag/cmd/swag@latest init -g cmd/main.go -o docs"
      );
      expect(stdout).toContain("swag init -g cmd/main.go -o docs");
    } finally {
      logSpy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
