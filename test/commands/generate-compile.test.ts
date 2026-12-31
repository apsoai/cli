import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Generate from "../../src/commands/generate";
import * as verify from "../../src/lib/verify";

const cwd = process.cwd();
const success = { ok: true, output: "" };
const unavailable = { ok: false, output: "", error: Object.assign(new Error("Command unavailable"), { code: "ENOENT" }) };
let dir: string;
let exitCode: typeof process.exitCode;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function project(language: string, rootFolder: string): void {
  write(".apsorc", JSON.stringify({
    version: 2,
    rootFolder,
    language,
    apiType: "Rest",
    coAuthor: false,
    entities: [{ name: "Widget", fields: [{ name: "title", type: "text" }] }],
    relationships: [],
  }));
}

function tsProject(compiler: boolean): void {
  project("typescript", "src");
  write("package.json", "{}");
  write("tsconfig.json", "{}");
  if (compiler) write("node_modules/typescript/bin/tsc", "");
}

function installFixtureManifests(): void {
  const manifest = JSON.parse(fs.readFileSync("package.json").toString());
  for (const name of Object.keys(manifest.dependencies)) {
    write(path.join("node_modules", name, "package.json"), "{}");
  }
}

describe("apso generate compile check (#395)", () => {
  beforeEach(() => {
    exitCode = process.exitCode;
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apso-generate-compile-")));
    process.chdir(dir);
    jest.spyOn(console, "log").mockReturnValue();
    jest.spyOn(Generate.prototype, "logToStderr").mockReturnValue();
  });

  afterEach(() => {
    process.chdir(cwd);
    process.exitCode = exitCode;
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("checks TypeScript after the generated files, lock and dependency declarations exist", async () => {
    tsProject(true);
    const run = jest.spyOn(verify, "run").mockImplementation(async () => {
      expect(fs.existsSync("src/autogen/Widget/Widget.entity.ts")).toBe(true);
      expect(fs.existsSync(".apso/autogen.lock")).toBe(true);
      expect(JSON.parse(fs.readFileSync("package.json").toString()).dependencies).toHaveProperty("jose");
      return success;
    });
    // First generate declares the dependencies. The install supplies their manifests.
    await Generate.run(["--skip-format"]);
    installFixtureManifests();
    await Generate.run(["--skip-format"]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(
      process.execPath, [path.join(dir, "node_modules/typescript/bin/tsc"), "--noEmit"], dir
    );
  });

  test("reports a real TypeScript diagnostic and succeeds after the source is corrected", async () => {
    tsProject(false);
    write("tsconfig.json", JSON.stringify({ files: ["check.ts"] }));
    fs.mkdirSync("node_modules");
    fs.symlinkSync(path.dirname(require.resolve("typescript/package.json")), "node_modules/typescript", "junction");
    await Generate.run(["--skip-format"]);
    installFixtureManifests();

    write("check.ts", 'const count: number = "one";');
    await expect(Generate.run(["--skip-format"])).rejects.toMatchObject({ oclif: { exit: 1 } });
    expect(Generate.prototype.logToStderr).toHaveBeenCalledWith(expect.stringContaining("error TS2322"));

    write("check.ts", "const count: number = 1;");
    await Generate.run(["--skip-format"]);
    expect(fs.existsSync("check.js")).toBe(false);
  });

  test("checks the project config selected by Nest", async () => {
    tsProject(true);
    write("nest-cli.json", JSON.stringify({ compilerOptions: { tsConfigPath: "tsconfig.build.json" } }));
    write("tsconfig.build.json", JSON.stringify({ extends: "./tsconfig.json" }));
    const run = jest.spyOn(verify, "run").mockResolvedValue(success);
    await Generate.run(["--skip-format"]);
    installFixtureManifests();
    await Generate.run(["--skip-format"]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(
      process.execPath, [path.join(dir, "node_modules/typescript/bin/tsc"), "--noEmit", "--project", "tsconfig.build.json"], dir
    );
  });

  test("waits for installed Apso packages to meet the generated code's minimum version", async () => {
    tsProject(true);
    const run = jest.spyOn(verify, "run").mockResolvedValue(success);
    await Generate.run(["--skip-format"]);
    installFixtureManifests();
    const crudCore = "node_modules/@apso/crud-core/package.json";
    write(crudCore, JSON.stringify({ version: "1.1.0" }));
    await Generate.run(["--skip-format"]);
    expect(run).not.toHaveBeenCalled();
    expect(Generate.prototype.logToStderr).toHaveBeenCalledWith(
      expect.stringContaining("@apso/crud-core 1.1.0 (requires 1.3.2 or later)")
    );

    write(crudCore, JSON.stringify({ version: "1.3.2" }));
    await Generate.run(["--skip-format"]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test.each([false, true])("warns if TypeScript cannot compile a fresh clone (tsc installed: %s)", async (compiler) => {
    tsProject(compiler);
    const run = jest.spyOn(verify, "run");
    await Generate.run(["--skip-format"]);
    expect(run).not.toHaveBeenCalled();
    expect(Generate.prototype.logToStderr).toHaveBeenCalledWith(
      expect.stringContaining(compiler ? "dependencies are missing" : "compiler (tsc) is unavailable")
    );
  });

  test("runs Python compileall with the project interpreter and a temporary bytecode cache", async () => {
    project("python", "app");
    const venv = process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python";
    write(venv, "");
    const run = jest.spyOn(verify, "run").mockResolvedValue(success);
    await Generate.run([]);
    expect(run).toHaveBeenNthCalledWith(1, path.join(dir, venv), expect.arrayContaining(["-c", "fastapi"]), dir);
    expect(run).toHaveBeenNthCalledWith(
      2, path.join(dir, venv), expect.arrayContaining(["-m", "compileall", "."]), dir,
      { PYTHONPYCACHEPREFIX: expect.any(String) }
    );
    expect(Generate.prototype.logToStderr).not.toHaveBeenCalled();
  });

  test("warns if Python is unavailable", async () => {
    project("python", "app");
    const run = jest.spyOn(verify, "run").mockResolvedValue(unavailable);
    await Generate.run([]);
    expect(run.mock.calls.map(([compiler]) => compiler)).toEqual(["python3", "python"]);
    expect(Generate.prototype.logToStderr).toHaveBeenCalledWith(expect.stringContaining("Python is unavailable"));
  });

  test("warns if Python project dependencies are absent", async () => {
    project("python", "app");
    const run = jest.spyOn(verify, "run").mockResolvedValue({ ...success, output: "fastapi, jwt\n" });
    await Generate.run([]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(Generate.prototype.logToStderr).toHaveBeenCalledWith(
      expect.stringContaining("Python project dependencies are missing: fastapi, jwt")
    );
  });

  test("runs go build for the project", async () => {
    project("go", ".");
    write("go.mod", "module app\n");
    const run = jest.spyOn(verify, "run").mockResolvedValue(success);
    await Generate.run([]);
    expect(run).toHaveBeenCalledWith("go", ["build", "./..."], dir, expect.objectContaining({ GOPROXY: "off" }));
    expect(Generate.prototype.logToStderr).not.toHaveBeenCalled();
  });

  test.each<[Awaited<ReturnType<typeof verify.run>>, string]>([
    [unavailable, "Go is unavailable"],
    [{ ok: false, output: "cmd/main.go:10:2: package app/docs is not in std (/go/src/app/docs)\n" }, "dependencies are missing"],
    [{ ok: false, output: "autogen/auth.go:10:2: missing go.sum entry for module providing package example.org/auth\n\tgo get app/autogen\n" }, "dependencies are missing"],
  ])("warns for a Go compiler or dependency prerequisite (%#)", async (result, warning) => {
    project("go", ".");
    write("go.mod", "module app\n");
    jest.spyOn(verify, "run").mockResolvedValue(result);
    await Generate.run([]);
    expect(Generate.prototype.logToStderr).toHaveBeenCalledWith(expect.stringContaining(warning));
  });

  test("[495.12] reports missing dependencies for the go mod download hint", async () => {
    project("go", ".");
    write("go.mod", "module app\n");
    const output = "autogen/middleware/auth.go:61:2: github.com/modelcontextprotocol/go-sdk@v1.9.1: missing go.sum entry for go.mod file; to add it:\n" +
      "\tgo mod download github.com/modelcontextprotocol/go-sdk\n";
    jest.spyOn(verify, "run")
      .mockResolvedValueOnce({ ok: false, output })
      .mockResolvedValueOnce({ ok: false, output: `${output}cmd/main.go:11:2: syntax error: unexpected }\n` });
    await Generate.run([]);
    expect(Generate.prototype.logToStderr).toHaveBeenCalledWith(
      expect.stringContaining("Go project dependencies are missing")
    );
    // The hint must not hide a compiler error in the same output.
    await expect(Generate.run([])).rejects.toMatchObject({ oclif: { exit: 1 } });
  });

  test("prints compiler diagnostics, fails with exit 1 and keeps the generated lock", async () => {
    project("go", ".");
    write("go.mod", "module app\n");
    const output = "cmd/main.go:10:2: package app/docs is not in std (/go/src/app/docs)\n" +
      "cmd/main.go:11:2: syntax error: unexpected }\n";
    const run = jest.spyOn(verify, "run").mockResolvedValueOnce({ ok: false, output }).mockResolvedValue(success);
    await expect(Generate.run([])).rejects.toMatchObject({
      message: "Project compilation failed. See the compiler output above.",
      oclif: { exit: 1 },
    });
    expect(Generate.prototype.logToStderr).toHaveBeenCalledWith(output.trimEnd());
    expect(fs.existsSync(".apso/autogen.lock")).toBe(true);
    await Generate.run([]);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
