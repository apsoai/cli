import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Generate from "../../src/commands/generate";

const cwd = process.cwd();
const lock = ".apso/autogen.lock";
const hook = ".apso/hooks/pre-commit";
const entityFile = "src/autogen/Widget/Widget.entity.ts";
let dir: string;
let exitCode: typeof process.exitCode;

function writeSchema(field: string | null = "title", language: "typescript" | "go" = "typescript"): void {
  fs.writeFileSync(
    ".apsorc",
    JSON.stringify({
      version: 2,
      rootFolder: language === "go" ? "." : "src",
      language,
      apiType: "Rest",
      coAuthor: false,
      entities: field === null ? [] : [{ name: "Widget", fields: [{ name: field, type: "text" }] }],
      relationships: [],
    })
  );
}

function snapshot() {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .map((file) => {
      const stat = fs.statSync(file);
      return {
        file,
        mtime: stat.mtimeMs,
        bytes: stat.isFile() ? fs.readFileSync(file) : undefined,
      };
    });
}

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGit(): void {
  git("init");
  git("config", "user.email", "test@apso.ai");
  git("config", "user.name", "Apso Test");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", ".apso/hooks");
}

beforeEach(() => {
  exitCode = process.exitCode;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-generate-verify-"));
  process.chdir(dir);
  jest.spyOn(console, "log").mockReturnValue();
  jest.spyOn(Generate.prototype, "logToStderr").mockReturnValue();
  writeSchema();
  fs.writeFileSync("package.json", "{}");
});

afterEach(() => {
  process.chdir(cwd);
  process.exitCode = exitCode;
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("apso generate --verify (#396)", () => {
  test("verifies an explicitly adopted empty template and detects a hand edit", async () => {
    writeSchema(null);
    const unadopted = snapshot();
    await expect(Generate.run(["--skip-format"])).rejects.toThrow("No entities defined in configuration");
    await expect(Generate.run(["--verify"])).rejects.toThrow("apso generate --adopt");
    expect(snapshot()).toEqual(unadopted);
    expect(fs.existsSync(lock)).toBe(false);

    await Generate.run(["--adopt", "--skip-format"]);
    const clean = snapshot();
    await Generate.run(["--verify"]);
    expect(snapshot()).toEqual(clean);

    fs.appendFileSync("src/autogen/index.ts", "// manual edit\n");
    const edited = snapshot();
    await expect(Generate.run(["--verify"])).rejects.toThrow("changed by hand");
    await expect(Generate.run(["--adopt", "--skip-format"])).rejects.toThrow("already present");
    expect(snapshot()).toEqual(edited);
  });

  test("requires a local .apsorc to adopt an empty template", async () => {
    fs.unlinkSync(".apsorc");
    const before = snapshot();
    await expect(Generate.run(["--adopt", "--skip-format", "--language", "typescript"])).rejects.toThrow(/No .apsorc/);
    expect(snapshot()).toEqual(before);
  });

  test("adopts a Go starter without importing a nonexistent services package", async () => {
    writeSchema(null, "go");
    await Generate.run(["--adopt"]);
    const routes = fs.readFileSync("autogen/routes/routes.go", "utf8");
    expect(routes).not.toContain('"app/autogen/services"');
    await Generate.run(["--verify"]);
  });

  test("refuses to adopt an empty template with obsolete generated files", async () => {
    await Generate.run(["--skip-format"]);
    fs.unlinkSync(lock);
    writeSchema(null);
    const before = snapshot();

    await expect(Generate.run(["--adopt", "--skip-format"])).rejects.toThrow("obsolete generated files");
    expect(Generate.prototype.logToStderr).toHaveBeenCalledWith(expect.stringContaining(entityFile));
    expect(snapshot()).toEqual(before);
  });

  test("preserves the existing lock and generated files when the schema becomes empty", async () => {
    await Generate.run(["--skip-format"]);
    writeSchema(null);
    const before = snapshot();

    await expect(Generate.run(["--adopt", "--skip-format"])).rejects.toThrow("already present");
    expect(snapshot()).toEqual(before);
  });

  test.each([{ flags: [] }, { flags: ["--skip-format"] }])(
    "accepts a clean generation with $flags without project writes",
    async ({ flags }) => {
      initGit();
      await Generate.run(flags);
      fs.unlinkSync(hook);
      const before = snapshot();
      await Generate.run(["--verify"]);
      expect(snapshot()).toEqual(before);
    }
  );

  test("rejects a generated file edit without project writes", async () => {
    await Generate.run(["--skip-format"]);
    fs.appendFileSync(entityFile, "// manual edit\n");
    const before = snapshot();
    await expect(Generate.run(["--verify"])).rejects.toThrow("changed by hand");
    expect(Generate.prototype.logToStderr).toHaveBeenCalledWith(
      expect.stringContaining(entityFile)
    );
    expect(snapshot()).toEqual(before);
  });

  test("rejects a schema change even when generated files still match the lock", async () => {
    await Generate.run(["--skip-format"]);
    writeSchema("label");
    const before = snapshot();
    await expect(Generate.run(["--verify"])).rejects.toThrow(
      "Generated output differs"
    );
    expect(snapshot()).toEqual(before);
  });

  test.each(["missing", "invalid"])(
    "rejects a %s lock without replacing it",
    async (state) => {
      await Generate.run(["--skip-format"]);
      if (state === "missing") fs.unlinkSync(lock);
      else fs.writeFileSync(lock, "invalid\n");
      const before = snapshot();
      await expect(Generate.run(["--verify"])).rejects.toThrow(
        `${lock} is ${state}`
      );
      expect(snapshot()).toEqual(before);
    }
  );
});

describe("the managed pre-commit hook (#396)", () => {
  test("allows a clean generated commit and checks the index when the worktree differs", async () => {
    initGit();
    git("config", "--unset", "core.hooksPath");
    await Generate.run(["--skip-format"]);
    expect(git("config", "--get", "core.hooksPath")).toBe(".apso/hooks");
    expect(fs.existsSync(".apso/hooks/prepare-commit-msg")).toBe(false);

    const binPath = path.join(dir, "bin");
    fs.mkdirSync(binPath);
    fs.symlinkSync(path.join(cwd, "bin", "dev"), path.join(binPath, "apso"));
    const commit = (message: string, cliPath = binPath) =>
      spawnSync("git", ["commit", "-m", message], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${cliPath}${path.delimiter}${process.env.PATH}`,
          APSO_TELEMETRY: "0",
          TS_NODE_TRANSPILE_ONLY: "1",
        },
      });

    git("add", "--", ".apsorc", lock, "src/autogen");
    const clean = commit("Generate Widget");
    expect(clean).toEqual(expect.objectContaining({ status: 0 }));
    expect(clean.stderr).toContain(
      "Generated files match .apsorc and the lock."
    );

    const original = fs.readFileSync(entityFile);
    fs.appendFileSync(entityFile, "// staged edit\n");
    git("add", "--", entityFile);
    fs.writeFileSync(entityFile, original);
    const rejected = commit("Stage a manual edit");
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain(entityFile);
    expect(git("log", "-1", "--format=%s")).toBe("Generate Widget");

    git("restore", "--staged", "--", entityFile);
    fs.appendFileSync(entityFile, "// unstaged edit\n");
    fs.writeFileSync("notes.txt", "notes\n");
    git("add", "--", "notes.txt");
    const unrelated = commit("Add notes", "");
    expect(unrelated.status).toBe(0);
    expect(unrelated.stderr).not.toContain("Generated files match");
  });

  test("leaves a custom core.hooksPath and its hook intact", async () => {
    initGit();
    git("config", "core.hooksPath", ".custom-hooks");
    fs.mkdirSync(".custom-hooks");
    fs.writeFileSync(".custom-hooks/pre-commit", "#!/bin/sh\nexit 0\n");
    await Generate.run(["--skip-format"]);
    expect(git("config", "--get", "core.hooksPath")).toBe(".custom-hooks");
    expect(fs.readFileSync(".custom-hooks/pre-commit", "utf8")).toBe(
      "#!/bin/sh\nexit 0\n"
    );
    expect(fs.statSync(hook).mode & 0o100).toBe(0o100);
  });
});
