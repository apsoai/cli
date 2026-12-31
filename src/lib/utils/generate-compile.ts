import * as fs from "fs";
import { createRequire } from "module";
import * as os from "os";
import * as path from "path";
import { TargetLanguage } from "../types";
import { run } from "../verify";
import { APSO_CRUD_DEPS, MCP_DEP, MCP_STORAGE_DEP, startsBelow } from "./crud-deps";

type Compilation =
  | { status: "passed" }
  | { status: "skipped"; reason: string }
  | { status: "failed"; output: string };

type CommandResult = Awaited<ReturnType<typeof run>>;

const skip = (reason: string): Compilation => ({ status: "skipped", reason });

function compilerUnavailable(result: CommandResult): boolean {
  return ["ENOENT", "ENOSYS", "ENOTSUP"].includes(result.error?.code ?? "");
}

function compiled(result: CommandResult, compiler: string): Compilation {
  if (compilerUnavailable(result)) return skip(`${compiler} is unavailable.`);
  return result.ok ? { status: "passed" } : { status: "failed", output: result.output };
}

function typeScriptConfig(dir: string): string {
  try {
    const configured = JSON.parse(fs.readFileSync(path.join(dir, "nest-cli.json")).toString())?.compilerOptions?.tsConfigPath;
    if (typeof configured === "string" && configured.length > 0) return configured;
  } catch {
    // TypeScript still uses its usual config if there is no Nest config to read.
  }
  return "tsconfig.json";
}

async function checkTypeScript(
  dir: string,
  { mcp, storage }: { mcp: boolean; storage?: boolean }
): Promise<Compilation> {
  const manifest = path.join(dir, "package.json");
  const config = typeScriptConfig(dir);
  if (!fs.existsSync(manifest) || !fs.existsSync(path.resolve(dir, config))) {
    return skip(`The TypeScript project needs package.json and ${config}.`);
  }

  const projectRequire = createRequire(manifest);
  let tsc: string;
  try {
    tsc = projectRequire.resolve("typescript/bin/tsc");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error;
    return skip("The project TypeScript compiler (tsc) is unavailable. Install the project dependencies.");
  }

  const pkg = JSON.parse(fs.readFileSync(manifest).toString());
  const minimums = { ...APSO_CRUD_DEPS, ...(mcp && MCP_DEP), ...(storage && MCP_STORAGE_DEP) };
  const missing: string[] = [];
  const outdated: string[] = [];
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
    const installed = projectRequire.resolve.paths(name)
      ?.map((modules) => path.join(modules, name, "package.json"))
      .find((file) => fs.existsSync(file));
    if (!installed) {
      missing.push(name);
      continue;
    }
    const minimum = minimums[name];
    if (minimum) {
      const version = JSON.parse(fs.readFileSync(installed).toString()).version;
      if (typeof version === "string" && startsBelow(version, minimum)) {
        outdated.push(`${name} ${version} (requires ${minimum.replace(/^\^/, "")} or later)`);
      }
    }
  }
  if (missing.length > 0) {
    return skip(`TypeScript project dependencies are missing: ${missing.join(", ")}. Install them first.`);
  }
  if (outdated.length > 0) {
    return skip(`TypeScript project dependencies need an update: ${outdated.join(", ")}. Install them first.`);
  }
  const args = [tsc, "--noEmit"];
  if (config !== "tsconfig.json") args.push("--project", config);
  return compiled(await run(process.execPath, args, dir), "Node.js");
}

async function checkPython(
  dir: string,
  features: { graphql: boolean; mcp: boolean }
): Promise<Compilation> {
  const venv = process.platform === "win32"
    ? path.join(dir, ".venv", "Scripts", "python.exe")
    : path.join(dir, ".venv", "bin", "python");
  let python = fs.existsSync(venv) ? venv : "python3";
  const modules = ["fastapi", "sqlalchemy", "pydantic", "jwt"];
  if (features.graphql) modules.push("strawberry");
  if (features.mcp) modules.push("mcp");
  const probe = [
    "-c",
    "import importlib.util, sys; print(', '.join(name for name in sys.argv[1:] if importlib.util.find_spec(name) is None))",
    ...modules,
  ];
  let dependencies = await run(python, probe, dir);
  if (compilerUnavailable(dependencies) && python !== "python") {
    python = "python";
    dependencies = await run(python, probe, dir);
  }
  if (!dependencies.ok) return compiled(dependencies, "Python");
  if (dependencies.output.trim()) {
    return skip(`Python project dependencies are missing: ${dependencies.output.trim()}. Install them first.`);
  }

  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "apso-compile-"));
  try {
    return compiled(
      await run(python, ["-m", "compileall", "-q", "-x", "(^|[/\\\\])([.]venv|venv|[.]git|node_modules)([/\\\\]|$)", "."], dir, {
        PYTHONPYCACHEPREFIX: cache,
      }),
      "Python"
    );
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
}

async function checkGo(dir: string): Promise<Compilation> {
  if (!fs.existsSync(path.join(dir, "go.mod"))) {
    return skip("The Go project needs go.mod.");
  }
  const result = await run("go", ["build", "./..."], dir, {
    GOPROXY: "off",
    GONOPROXY: "none",
    GOTOOLCHAIN: "local",
  });
  if (/^go: go\.mod requires go >= .*GOTOOLCHAIN=local/m.test(result.output)) {
    return skip(`The required Go compiler is unavailable. ${result.output.trim()}`);
  }
  if (!result.ok && !result.error) {
    const diagnostics = result.output.trim().split("\n").filter(
      (line) => line && !/^go: downloading |^\s+go (get|mod (download|tidy))\b/.test(line)
    );
    // Check every diagnostic so a missing module cannot hide a compiler error.
    if (diagnostics.length > 0 && diagnostics.every((line) =>
      /missing go\.sum entry|module lookup disabled by GOPROXY=off|no required module provides package|^go: updates to go\.mod needed/.test(line) ||
      /^cmd[/\\]main\.go:\d+:\d+: package app\/docs is not in std/.test(line)
    )) {
      return skip(`Go project dependencies are missing.\n${result.output.trimEnd()}`);
    }
  }
  return compiled(result, "Go");
}

export function checkCompilation(
  dir: string,
  language: TargetLanguage,
  features: { graphql: boolean; mcp: boolean; storage?: boolean }
): Promise<Compilation> {
  switch (language) {
    case "typescript": return checkTypeScript(dir, features);
    case "python": return checkPython(dir, features);
    case "go": return checkGo(dir);
  }
}
