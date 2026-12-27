import { expect, describe, test, beforeEach, afterEach, jest } from "@jest/globals";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Generate from "../../src/commands/generate";
import Scaffold from "../../src/commands/server/scaffold";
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
let exitCode: typeof process.exitCode;
beforeEach(() => {
  exitCode = process.exitCode;
});
afterEach(() => {
  process.exitCode = exitCode;
  process.chdir(cwd);
});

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
  test("[439.1] warns and still succeeds when Invoice declares organizationId", async () => {
    jest.spyOn(console, "log").mockReturnValue();
    const warn = jest.spyOn(Generate.prototype, "warn").mockImplementation((w) => w);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-generate-"));
    try {
      process.chdir(dir);
      const invoice = entity("Invoice");
      fs.writeFileSync(
        path.join(dir, ".apsorc"),
        JSON.stringify({
          version: 2,
          rootFolder: "src",
          language: "typescript",
          apiType: "Rest",
          auth: { provider: "jwt", jwt: { issuer: "https://issuer.example.com/" } },
          entities: [
            {
              ...invoice,
              fields: [...invoice.fields, { name: "organizationId", type: "integer" }],
              scopeBy: "organizationId",
            },
          ],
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
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("[439.2] rejects generate when Invoice sets scopeBy without that field", async () => {
    jest.spyOn(console, "log").mockReturnValue();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-generate-"));
    try {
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
      const error = (await Generate.run(["--skip-format"]).then(
        () => null,
        (error_: unknown) => error_
      )) as (Error & { oclif?: { exit?: number } }) | null;
      expect(error).not.toBeNull();
      expect(error?.oclif?.exit).toBe(1);
      expect(error?.message).toContain("Configuration validation failed:");
      expect(error?.message).toContain(
        'Invoice.scopeBy "organizationId" is not a field or foreign key on Invoice. Available keys: id, title.'
      );
      expect(fs.existsSync(path.join(dir, "src", "autogen", "guards", "auth.guard.ts"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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

// apsoai/cli#306: .apso/autogen.lock and the drift check.
const LOCK = ".apso/autogen.lock";
const sha = (content: string | Buffer) =>
  crypto
    .createHash("sha256")
    .update(Buffer.from(content).toString("utf8").replace(/\r\n/g, "\n"))
    .digest("hex");

const snapshot = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const f of listFiles(dir)) out[f] = sha(fs.readFileSync(path.join(dir, f)));
  return out;
};

const readLock = (dir: string) =>
  JSON.parse(fs.readFileSync(path.join(dir, LOCK)).toString()) as {
    cliVersion: string;
    files: Record<string, string>;
    seeds: string[];
  };

const quiet = () => {
  jest.spyOn(console, "log").mockReturnValue();
  jest.spyOn(console, "warn").mockReturnValue();
  jest.spyOn(Generate.prototype, "warn").mockImplementation((w) => w);
};

/** Collects what the command prints to stderr with logToStderr. */
const captureStderr = (): string[] => {
  const lines: string[] = [];
  jest.spyOn(Generate.prototype, "logToStderr").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  return lines;
};

const runGenerate = (argv: string[]): Promise<Error | null> =>
  Generate.run(argv).then(
    () => null,
    (error_: unknown) => error_ as Error
  );

const lockedProject = async (
  language = "typescript",
  rootFolder = "src",
  names = ["Gadget", "Widget"]
): Promise<string> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-lock-"));
  process.chdir(dir);
  writeApsorc(dir, language, rootFolder, names);
  await Generate.run(language === "typescript" ? ["--skip-format"] : []);
  expect(fs.existsSync(path.join(dir, LOCK))).toBe(true);
  return dir;
};

const WIDGET_SERVICE = "src/autogen/Widget/Widget.service.ts";
const appendLine = (dir: string, file: string, line: string) =>
  fs.appendFileSync(path.join(dir, file), line + "\n");

const pkgVersion = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "..", "package.json")).toString()
).version;

afterEach(() => {
  jest.restoreAllMocks();
});

describe("apso generate lock file and drift check (#306)", () => {
  test("[306.1] writes the lock file after a clean generate", async () => {
    quiet();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-lock-"));
    process.chdir(dir);
    writeApsorc(dir, "typescript", "src", ["Gadget", "Widget"]);
    expect(await runGenerate(["--skip-format"])).toBeNull();
    const lock = readLock(dir);
    expect(lock.cliVersion).toBe(pkgVersion);
    const generated = listFiles(path.join(dir, "src", "autogen")).map((f) => "src/autogen/" + f);
    expect(Object.keys(lock.files).sort()).toEqual(generated);
    expect(generated).toContain(WIDGET_SERVICE);
    for (const [file, hash] of Object.entries(lock.files)) {
      expect(hash).toBe(sha(fs.readFileSync(path.join(dir, file))));
    }
  }, 30_000);

  test("[306.2] stops and writes nothing when a generated file was edited by hand", async () => {
    quiet();
    const dir = await lockedProject();
    appendLine(dir, WIDGET_SERVICE, "// hand edit");
    writeApsorc(dir, "typescript", "src", ["Gadget", "Widget", "Part"]);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", dependencies: {} }));
    const before = snapshot(dir);
    const stderr = captureStderr();
    const error = await runGenerate(["--skip-format"]);
    expect(error).not.toBeNull();
    const out = stderr.join("\n");
    expect(out).toContain(WIDGET_SERVICE);
    expect(out).toMatch(/^\s*\+ \/\/ hand edit$/m);
    expect(out).toContain("Put schema changes in .apsorc and behavior in src/extensions/");
    expect(snapshot(dir)).toEqual(before);
    expect(fs.existsSync(path.join(dir, "src", "autogen", "Part"))).toBe(false);
  }, 30_000);

  test("[306.3] stops when a file was added to or deleted from the generated directory", async () => {
    quiet();
    const dir = await lockedProject();
    fs.writeFileSync(path.join(dir, "src/autogen/Widget/extra.ts"), "export const x = 1;\n");
    fs.unlinkSync(path.join(dir, "src/autogen/Gadget/Gadget.controller.ts"));
    const before = snapshot(dir);
    const stderr = captureStderr();
    expect(await runGenerate(["--skip-format"])).not.toBeNull();
    const out = stderr.join("\n");
    expect(out).toMatch(/added\s+src\/autogen\/Widget\/extra\.ts/);
    expect(out).toMatch(/deleted\s+src\/autogen\/Gadget\/Gadget\.controller\.ts/);
    expect(snapshot(dir)).toEqual(before);
  }, 30_000);

  test("[306.4] --force overwrites a hand-edited file and lists what was discarded", async () => {
    quiet();
    const dir = await lockedProject();
    appendLine(dir, WIDGET_SERVICE, "// hand edit");
    const stderr = captureStderr();
    expect(await runGenerate(["--skip-format", "--force"])).toBeNull();
    expect(stderr.join("\n")).toContain("Discarded hand edit: " + WIDGET_SERVICE);
    const content = fs.readFileSync(path.join(dir, WIDGET_SERVICE), "utf8");
    expect(content).not.toContain("// hand edit");
    expect(readLock(dir).files[WIDGET_SERVICE]).toBe(sha(content));
  }, 30_000);

  test("[306.3] stops on an added file at a new generated path, even when its content matches", async () => {
    quiet();
    const dir = await lockedProject();
    const lock = readLock(dir);
    delete lock.files[WIDGET_SERVICE];
    fs.writeFileSync(path.join(dir, LOCK), JSON.stringify(lock));
    const before = snapshot(dir);
    const stderr = captureStderr();

    expect(await runGenerate(["--skip-format"])).not.toBeNull();
    expect(stderr.join("\n")).toMatch(/added\s+src\/autogen(?:\/Widget){2}\.service\.ts/);
    expect(snapshot(dir)).toEqual(before);
  }, 30_000);

  test("[306.4] --force preserves generated replacements and deletes added files", async () => {
    quiet();
    const dir = await lockedProject();
    const lock = readLock(dir);
    delete lock.files[WIDGET_SERVICE];
    fs.writeFileSync(path.join(dir, LOCK), JSON.stringify(lock));
    appendLine(dir, WIDGET_SERVICE, "// hand edit");
    const extra = "src/autogen/Widget/extra.ts";
    fs.writeFileSync(path.join(dir, extra), "// added file\n");
    const stderr = captureStderr();

    expect(await runGenerate(["--skip-format", "--force"])).toBeNull();
    const content = fs.readFileSync(path.join(dir, WIDGET_SERVICE), "utf8");
    expect(content).not.toContain("// hand edit");
    expect(readLock(dir).files[WIDGET_SERVICE]).toBe(sha(content));
    expect(stderr.join("\n")).toContain("Discarded hand edit: " + WIDGET_SERVICE);
    expect(fs.existsSync(path.join(dir, extra))).toBe(false);
    expect((console.log as jest.Mock).mock.calls.flat().join("\n")).toContain("Removed added file " + extra);
  }, 30_000);

  test("[306.3] stops on a deleted file when its entity was removed from the schema", async () => {
    quiet();
    const dir = await lockedProject();
    fs.unlinkSync(path.join(dir, WIDGET_SERVICE));
    writeApsorc(dir, "typescript", "src", ["Gadget"]);
    const before = snapshot(dir);
    const stderr = captureStderr();

    expect(await runGenerate(["--skip-format"])).not.toBeNull();
    expect(stderr.join("\n")).toMatch(/deleted\s+src\/autogen(?:\/Widget){2}\.service\.ts/);
    expect(snapshot(dir)).toEqual(before);
  }, 30_000);

  test("[306.5] reports differing files and writes no lock on a project that has no lock", async () => {
    quiet();
    const dir = await lockedProject();
    fs.unlinkSync(path.join(dir, LOCK));
    appendLine(dir, WIDGET_SERVICE, "// hand edit");
    const before = snapshot(dir);
    const stderr = captureStderr();
    expect(await runGenerate(["--skip-format"])).not.toBeNull();
    const out = stderr.join("\n");
    expect(out).toContain(WIDGET_SERVICE);
    expect(out).toContain("--adopt");
    expect(fs.existsSync(path.join(dir, LOCK))).toBe(false);
    expect(snapshot(dir)).toEqual(before);
  }, 30_000);

  test("[306.6] --adopt writes the lock on a project that has no lock", async () => {
    quiet();
    const dir = await lockedProject();
    fs.unlinkSync(path.join(dir, LOCK));
    appendLine(dir, WIDGET_SERVICE, "// hand edit");
    const stderr = captureStderr();
    expect(await runGenerate(["--skip-format", "--adopt"])).toBeNull();
    expect(stderr.join("\n")).toContain("Discarded hand edit: " + WIDGET_SERVICE);
    expect(fs.readFileSync(path.join(dir, WIDGET_SERVICE), "utf8")).not.toContain("// hand edit");
    const generated = listFiles(path.join(dir, "src", "autogen")).map((f) => "src/autogen/" + f);
    expect(Object.keys(readLock(dir).files).sort()).toEqual(generated);
  }, 30_000);

  test("[306.7] writes the lock on a first run when no file differs, also under the old header", async () => {
    quiet();
    const dir = await lockedProject();
    fs.unlinkSync(path.join(dir, LOCK));
    // Files from a CLI release before the lock have no lock line in the header.
    const autogen = path.join(dir, "src", "autogen");
    for (const f of listFiles(autogen)) {
      const file = path.join(autogen, f);
      const lines = fs.readFileSync(file, "utf8").split("\n");
      fs.writeFileSync(file, lines.filter((l) => !l.includes(LOCK)).join("\n"));
    }
    expect(await runGenerate(["--skip-format"])).toBeNull();
    const generated = listFiles(autogen).map((f) => "src/autogen/" + f);
    expect(Object.keys(readLock(dir).files).sort()).toEqual(generated);
  }, 30_000);

  test.each([
    ["python", "app", "app/autogen", "#", "app/extensions/"],
    ["go", ".", "autogen", "//", "extensions/"],
  ])(
    "[306.8] stops on a hand edit in a %s project",
    async (language, rootFolder, autogenDir, comment, extensions) => {
      quiet();
      const dir = await lockedProject(language, rootFolder);
      const target = Object.keys(readLock(dir).files)
        .filter((f) => f.startsWith(autogenDir + "/") && /widget/i.test(f))
        .sort()[0];
      expect(target).toBeDefined();
      appendLine(dir, target, comment + " hand edit");
      const before = snapshot(dir);
      const stderr = captureStderr();
      expect(await runGenerate([])).not.toBeNull();
      const out = stderr.join("\n");
      expect(out).toContain(target);
      expect(out).toContain("behavior in " + extensions + ".");
      expect(snapshot(dir)).toEqual(before);
    },
    30_000
  );

  test.each([
    ["typescript", "src", "src/autogen"],
    ["python", "app", "app/autogen"],
    ["go", ".", "autogen"],
  ])(
    "[306.9] the generated header in a %s project names the command and the lock file",
    async (language, rootFolder, autogenDir) => {
      quiet();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-lock-"));
      process.chdir(dir);
      writeApsorc(dir, language, rootFolder, ["Widget"]);
      expect(await runGenerate(["--skip-format"])).toBeNull();
      const files = listFiles(path.join(dir, autogenDir)).map((f) =>
        fs.readFileSync(path.join(dir, autogenDir, f), "utf8")
      );
      const headed = files.filter((c) => c.includes("Generated with Apso"));
      expect(headed.length).toBeGreaterThan(0);
      for (const content of headed) {
        expect(content).toContain("apso generate");
        expect(content).toContain(LOCK);
      }
    },
    30_000
  );

  test("[306.10] removes the files of a deleted entity without a drift stop", async () => {
    quiet();
    const dir = await lockedProject();
    writeApsorc(dir, "typescript", "src", ["Gadget"]);
    expect(await runGenerate(["--skip-format"])).toBeNull();
    expect(fs.existsSync(path.join(dir, "src", "autogen", "Widget"))).toBe(false);
    expect(Object.keys(readLock(dir).files).filter((f) => f.includes("Widget"))).toEqual([]);
  }, 30_000);

  test("[306.11] the deprecated alias apso server scaffold runs the same drift check", async () => {
    quiet();
    jest.spyOn(Scaffold.prototype, "warn").mockImplementation((w) => w);
    const dir = await lockedProject();
    appendLine(dir, WIDGET_SERVICE, "// hand edit");
    const stderr = captureStderr();
    const error = await Scaffold.run(["--skip-format"], path.join(__dirname, "..", "..")).then(
      () => null,
      (error_: unknown) => error_
    );
    expect(error).not.toBeNull();
    expect(stderr.join("\n")).toContain(WIDGET_SERVICE);
  }, 30_000);

  test("[306.12] generates a new entity on a project with a clean lock", async () => {
    quiet();
    const dir = await lockedProject();
    writeApsorc(dir, "typescript", "src", ["Gadget", "Widget", "Part"]);
    expect(await runGenerate(["--skip-format"])).toBeNull();
    const part = "src/autogen/Part/Part.entity.ts";
    expect(fs.existsSync(path.join(dir, part))).toBe(true);
    expect(readLock(dir).files[part]).toBe(sha(fs.readFileSync(path.join(dir, part))));
  }, 30_000);

  test("[306.13] --adopt still stops on a hand edit when a lock exists", async () => {
    quiet();
    const dir = await lockedProject();
    appendLine(dir, WIDGET_SERVICE, "// hand edit");
    const before = snapshot(dir);
    const stderr = captureStderr();
    expect(await runGenerate(["--skip-format", "--adopt"])).not.toBeNull();
    const out = stderr.join("\n");
    expect(out).toContain(WIDGET_SERVICE);
    expect(out).toContain("--force");
    expect(snapshot(dir)).toEqual(before);
  }, 30_000);

  test("[306.14] lock hashes match the formatted files and a second run is clean", async () => {
    quiet();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-lock-"));
    process.chdir(dir);
    writeApsorc(dir, "typescript", "src", ["Gadget", "Widget"]);
    expect(await runGenerate([])).toBeNull();
    expect(await runGenerate([])).toBeNull();
    const lock = readLock(dir);
    expect(Object.keys(lock.files).length).toBeGreaterThan(0);
    for (const [file, hash] of Object.entries(lock.files)) {
      expect(hash).toBe(sha(fs.readFileSync(path.join(dir, file))));
    }
    // Biome ran on the generated files and did not fall back to the rendered content.
    const warned = (console.warn as jest.Mock).mock.calls.map((call) => String(call[0]));
    expect(warned.filter((w) => w.includes("Skipped formatting"))).toEqual([]);
    const logged = (console.log as jest.Mock).mock.calls.map((call) => String(call[0]));
    expect(logged.filter((l) => l.includes("Finished formatting")).length).toBe(2);
  }, 60_000);

  test("[306.15] stops when the lock file is not valid", async () => {
    quiet();
    const dir = await lockedProject();
    fs.writeFileSync(path.join(dir, LOCK), "<<<<<<< HEAD\n");
    const before = snapshot(dir);
    const stderr = captureStderr();
    const error = await runGenerate(["--skip-format"]);
    expect(error).not.toBeNull();
    const out = stderr.join("\n") + "\n" + String(error?.message);
    expect(out).toContain(LOCK);
    expect(out).toContain("--force");
    expect(snapshot(dir)).toEqual(before);
  }, 30_000);

  test("[306.16] ignores Python bytecode caches in the generated directory", async () => {
    quiet();
    const dir = await lockedProject("python", "app");
    const pyc = path.join(dir, "app/autogen/models/__pycache__/widget.cpython-312.pyc");
    fs.mkdirSync(path.dirname(pyc), { recursive: true });
    fs.writeFileSync(pyc, Buffer.from([0x6f, 0x0d, 0x0d, 0x0a, 0xff, 0x00]));
    expect(await runGenerate([])).toBeNull();
  }, 30_000);

  test("[306.17] keeps code and paths out of the error that telemetry receives", async () => {
    quiet();
    const dir = await lockedProject();
    appendLine(dir, WIDGET_SERVICE, "// secret hand edit");
    const stderr = captureStderr();
    const error = await runGenerate(["--skip-format"]);
    expect(error).not.toBeNull();
    expect(stderr.join("\n")).toContain("// secret hand edit");
    expect(error?.message).not.toContain("// secret hand edit");
    expect(error?.message).not.toContain("Widget.service.ts");
  }, 30_000);
});
