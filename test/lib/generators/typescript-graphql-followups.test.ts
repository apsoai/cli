import { afterEach, describe, expect, jest, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import ts from "typescript";
import Generate from "../../../src/commands/generate";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { Entity } from "../../../src/lib/types";

const values = [
  "Active", "ACTIVE", "active_2", "in progress", "in-progress",
  "!?", "...", "false", "true", "null", "__name__", "9th",
  "O'Reilly", 'quoted "value"', "line\nbreak", "back\\slash",
];
const project: Entity = {
  name: "Project",
  fields: [{ name: "status", type: "enum", values, default: "ACTIVE" }],
};
const generator = new TypeScriptGenerator({
  language: "typescript",
  rootFolder: "src",
  apiType: "graphql",
  entities: [project],
  relationshipMap: {},
});

async function emittedEnumMembers(): Promise<{ name: string; value: string }[]> {
  const [file] = await generator.generateEnums([project], "graphql");
  const parsed = ts.createSourceFile("enums.ts", file.content, ts.ScriptTarget.ES2020);
  const declaration = parsed.statements.find((statement): statement is ts.EnumDeclaration => ts.isEnumDeclaration(statement));
  if (!declaration) throw new Error("Generated enums.ts has no enum");
  const compiled = ts.transpileModule(file.content, { reportDiagnostics: true });
  expect(compiled.diagnostics).toEqual([]);
  expect(declaration.name.text).toBe("ProjectStatusEnum");
  expect(file.content).toContain("registerEnumType(ProjectStatusEnum");
  return declaration.members.map((member) => {
    if (!ts.isIdentifier(member.name) || !member.initializer || !ts.isStringLiteral(member.initializer))
      throw new Error("Expected an enum member with an identifier and string value");
    return { name: member.name.text, value: member.initializer.text };
  });
}

const fixtureDir = path.join(__dirname, "../../fixtures");
const stock = path.join(fixtureDir, "legacy-ts-graphql");

function stageLegacyProject(dir: string): void {
  fs.mkdirSync(path.join(dir, "src"));
  fs.copyFileSync(path.join(fixtureDir, "graphql-ts.apsorc"), path.join(dir, ".apsorc"));
  for (const name of ["main.ts", "app.module.rest.ts"])
    fs.copyFileSync(path.join(stock, `${name}.txt`), path.join(dir, "src", name));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "service",
    scripts: { build: "nest build", dev: "nest start --watch", start: "nest start", "start:prod": "node dist/main" },
  }));
}

describe("TypeScript GraphQL follow-ups (apsoai/cli#392)", () => {
  const cwd = process.cwd();
  let fixture: string | undefined;
  const exitCode = process.exitCode;

  afterEach(() => {
    process.chdir(cwd);
    process.exitCode = exitCode;
    if (fixture) {
      fs.rmSync(fixture, { recursive: true, force: true });
      fixture = undefined;
    }
    jest.restoreAllMocks();
  });

  function prepareProject(): string {
    fixture = fs.mkdtempSync(path.join(os.tmpdir(), "apso-ts-graphql-bootstrap-"));
    stageLegacyProject(fixture);
    process.chdir(fixture);
    jest.spyOn(console, "log").mockImplementation(jest.fn());
    return fixture;
  }

  test("[392.1] generates valid unique names and preserves literal values", async () => {
    const first = await emittedEnumMembers();
    expect(await emittedEnumMembers()).toEqual(first);
    expect(first.map(({ value }) => value)).toEqual(values);
    expect(new Set(first.map(({ name }) => name)).size).toBe(values.length);
    for (const { name } of first) {
      expect(name).toMatch(/^[_a-z][\d_a-z]*$/);
      expect(name).not.toMatch(/^__|^(?:true|false|null)$/);
    }
    expect(first.slice(0, 3).map(({ name }) => name)).toEqual(["active", "active_3", "active_2"]);
  });

  test("[392.2] the entity default uses the member for the exact enum label", async () => {
    const members = await emittedEnumMembers();
    const defaultName = members.find(({ value }) => value === "ACTIVE")?.name;
    expect(defaultName).toBeDefined();
    const [entity] = await generator.generateEntity({
      entity: project,
      allEntities: [project],
      relationships: [],
      apiType: "graphql",
    });
    expect(entity.content).toContain(`default: enums.ProjectStatusEnum.${defaultName ?? ""}`);
  });

  test("[392.3] a stock old scaffold fails before writing generated files", async () => {
    const dir = prepareProject();
    const pkg = path.join(dir, "package.json");
    const before = fs.readFileSync(pkg);
    await expect(Generate.run(["--skip-format"])).rejects.toMatchObject({
      message: expect.stringMatching(/app-module\.loader\.ts.*app\.module\.graphql\.ts/),
      oclif: { exit: 1 },
    });
    expect(fs.existsSync(path.join(dir, "src", "autogen"))).toBe(false);
    expect(fs.readFileSync(pkg)).toEqual(before);
  });

  test("[392.4] a custom GraphQL entry point can generate without the loader", async () => {
    const dir = prepareProject();
    const main = path.join(dir, "src", "main.ts");
    fs.writeFileSync(main, fs.readFileSync(main, "utf8").replace("./app.module.rest", "./app.module.graphql"));
    await expect(Generate.run(["--skip-format"])).resolves.toBeUndefined();
    expect(fs.existsSync(path.join(dir, "src", "autogen", "Project", "Project.module.ts"))).toBe(true);
  });

  test("[392.4] a custom Nest entry file can coexist with the unused stock entry point", async () => {
    const dir = prepareProject();
    fs.writeFileSync(path.join(dir, "nest-cli.json"), JSON.stringify({ sourceRoot: "src", entryFile: "graphql-main" }));
    const source = path.join(dir, "src");
    fs.writeFileSync(path.join(source, "graphql-main.ts"),
      fs.readFileSync(path.join(source, "main.ts"), "utf8").replace("./app.module.rest", "./app.module.graphql"));
    await expect(Generate.run(["--skip-format"])).resolves.toBeUndefined();
    expect(fs.existsSync(path.join(source, "autogen", "Project", "Project.module.ts"))).toBe(true);
  });

  test("[392.5] a scaffold with the loader can generate", async () => {
    const dir = prepareProject();
    const source = path.join(dir, "src");
    const main = path.join(source, "main.ts");
    fs.writeFileSync(path.join(source, "app-module.loader.ts"),
      "import { AppModule } from './app.module.graphql';\nexport const loadAppModule = () => AppModule;\n");
    fs.writeFileSync(main, fs.readFileSync(main, "utf8")
      .replace("import { AppModule } from './app.module.rest';", "import { loadAppModule } from './app-module.loader';")
      .replace("NestFactory.create(AppModule,", "NestFactory.create(loadAppModule(),"));
    await expect(Generate.run(["--skip-format"])).resolves.toBeUndefined();
    expect(fs.existsSync(path.join(dir, "src", "autogen", "Project", "Project.module.ts"))).toBe(true);
  });
});
