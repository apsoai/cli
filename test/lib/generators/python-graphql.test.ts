import { expect, describe, test, beforeEach, afterEach, jest } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { parseApsorcV2, ApsorcType } from "../../../src/lib/apsorc-parser";
import { AuthConfig, GeneratedFile } from "../../../src/lib/types";
import { generateAll } from "../../helpers/generate-all";
import Generate from "../../../src/commands/generate";
import { PYTHON_GRAPHQL_DEP } from "../../../src/lib/utils/crud-deps";
import { stripLockHeaderLine } from "../../../src/lib/utils/autogen-lock";

// apsoai/cli#317: a guarded Strawberry GraphQL API for Python services.

const JWT_AUTH = {
  provider: "jwt",
  jwt: { issuer: "https://issuer.example.com/", jwksUri: "https://issuer.example.com/.well-known/jwks.json" },
  claims: { workspaceId: "org_id", roles: "roles" },
} as unknown as AuthConfig;

/** The schema of [317.1]: Organization, and Project scoped to it with an enum and a json field. */
const PROJECTS: ApsorcType = {
  version: 2,
  rootFolder: "app",
  entities: [
    { name: "Organization", created_at: true, updated_at: true, fields: [{ name: "name", type: "text" }] },
    {
      name: "Project",
      created_at: true,
      updated_at: true,
      scopeBy: "organizationId",
      fields: [
        { name: "title", type: "text" },
        { name: "status", type: "enum", values: ["active", "archived"], default: "active" },
        { name: "meta", type: "json", nullable: true },
        { name: "note", type: "text", nullable: true },
      ],
    },
  ],
  relationships: [{ from: "Organization", to: "Project", type: "OneToMany" }],
} as unknown as ApsorcType;

/** Every file generateIndexModule writes for this .apsorc with apiType graphql, by path. */
async function indexFiles(apsorc: ApsorcType, auth: AuthConfig | undefined = JWT_AUTH): Promise<Map<string, string>> {
  const { entities, relationshipMap } = parseApsorcV2(apsorc);
  const generator = new PythonGenerator({ language: "python", rootFolder: "app", apiType: "graphql", entities, relationshipMap, auth });
  const files: GeneratedFile[] = await generator.generateIndexModule(entities, "graphql", { auth });
  return new Map(files.map((f) => [f.path, f.content]));
}

/** The body of one Python class: from its line to the next top-level statement. */
function classBody(source: string, name: string): string {
  const start = source.indexOf(`class ${name}:`);
  if (start < 0) throw new Error(`no class ${name}`);
  const rest = source.slice(start);
  const end = rest.slice(1).search(/\n\S/);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

/** The Python field names a class declares, in order. */
const fieldNames = (body: string) => [...body.matchAll(/^ {4}(\w+): /gm)].map((m) => m[1]);

/** The GraphQL name and Python signature of each resolver, by GraphQL name. */
function resolvers(source: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const m of source.matchAll(/@strawberry\.(?:field|mutation)\(name="(\w+)"\)\n\s+async def \w+\(([\S\s]*?)\) ->/g))
    found.set(m[1], m[2]);
  return found;
}

// A Python with the generated project's libraries, for the checks that run the
// generated code. PYTHON names it; the checks are skipped where it is missing.
const PYTHON = process.env.PYTHON || "python3";
const hasPythonLibs =
  spawnSync(PYTHON, ["-c", "import strawberry, fastapi, sqlalchemy, pydantic, jwt, asyncpg"]).status === 0;

/** Write a generated project's app package so Python can import it. */
function writeProject(dir: string, files: Map<string, string>, under = "app/autogen") {
  for (const [p, content] of files) {
    const full = path.join(dir, under, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  fs.writeFileSync(path.join(dir, "app", "__init__.py"), "");
  fs.writeFileSync(
    path.join(dir, "app", "database.py"),
    [
      "from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine",
      "from sqlalchemy.orm import DeclarativeBase",
      "engine = create_async_engine('postgresql+asyncpg://u:p@127.0.0.1:1/x')",
      "async_session = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)",
      "class Base(DeclarativeBase):",
      "    pass",
      "async def get_db():",
      "    async with async_session() as session:",
      "        yield session",
      "",
    ].join("\n")
  );
}

// [317.12] Each REST file's SHA-256, recorded from the CLI before apsoai/cli#317.
const digest = (content: string) => createHash("sha256").update(stripLockHeaderLine(content)).digest("hex");

const cwd = process.cwd();
let exitCode: typeof process.exitCode;
beforeEach(() => {
  exitCode = process.exitCode;
});
afterEach(() => {
  process.exitCode = exitCode;
  process.chdir(cwd);
  jest.restoreAllMocks();
});

/** A Python project folder with a pyproject.toml that has no strawberry-graphql. */
function pythonProject(apsorc: object): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-graphql-"));
  fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(apsorc, null, 2));
  fs.writeFileSync(
    path.join(dir, "pyproject.toml"),
    '[project]\nname = "svc"\ndependencies = [\n    "fastapi>=0.109.0",\n    "PyJWT[crypto]>=2.8.0",\n]\n'
  );
  return dir;
}

describe("Python GraphQL API (apsoai/cli#317)", () => {
  test("[317.1] apso generate writes a GraphQL schema with a query and mutations for every entity", async () => {
    const logs: string[] = [];
    jest.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const dir = pythonProject({ ...PROJECTS, language: "python", apiType: "graphql", auth: JWT_AUTH });
    process.chdir(dir);
    await Generate.run(["--skip-format"]);

    const file = path.join(dir, "app", "autogen", "graphql_api.py");
    expect(fs.existsSync(file)).toBe(true);
    const source = fs.readFileSync(file, "utf8");
    const names = [...resolvers(source).keys()];
    for (const name of ["organization", "organizations", "project", "projects"]) expect(names).toContain(name);
    for (const name of ["createOrganization", "updateOrganization", "deleteOrganization", "createProject", "updateProject", "deleteProject"])
      expect(names).toContain(name);
    const index = fs.readFileSync(path.join(dir, "app", "autogen", "__init__.py"), "utf8");
    expect(index).toContain("from .graphql_api import graphql_router");
    expect(index).toContain('autogen_router.include_router(graphql_router, prefix="/graphql")');
    // The REST routes stay.
    expect(index).toContain("autogen_router.include_router(project_router)");

    if (!hasPythonLibs) return;
    writeProject(dir, new Map());
    const run = spawnSync(PYTHON, ["-c", "from app.autogen.graphql_api import schema; print(schema.as_str())"], { cwd: dir, encoding: "utf8" });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    const sdl = run.stdout;
    expect(sdl).toMatch(/organization\(id: Int!\): Organization\n/);
    expect(sdl).toMatch(/projects\(limit: Int! = 25, offset: Int! = 0\): \[Project!]!/);
    // A refused mutation is null at its own path, so the mutations after it still run.
    expect(sdl).toMatch(/createProject\(input: ProjectCreateInput!\): Project\n/);
    expect(sdl).toMatch(/updateProject\(id: Int!, input: ProjectUpdateInput!\): Project\n/);
    expect(sdl).toMatch(/deleteProject\(id: Int!\): Boolean\n/);
    expect(sdl).toMatch(/status: ProjectStatusEnum/);
    expect(sdl).toMatch(/meta: JSON/);
    expect(sdl).toMatch(/createdAt: DateTime!/);
    // The tenant is optional on create: the service sets it from the caller.
    expect(sdl).toMatch(/input ProjectCreateInput {[^}]*organizationId: Int\n/);
    expect(sdl).toMatch(/input ProjectCreateInput {[^}]*title: String!\n/);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  test("[317.2] validating a Python GraphQL config gives no warning", () => {
    const { entities, relationshipMap } = parseApsorcV2({
      version: 2,
      rootFolder: "app",
      entities: [{ name: "Project", fields: [{ name: "title", type: "text" }] }],
      relationships: [],
    } as unknown as ApsorcType);
    const config = { language: "python" as const, rootFolder: "app", apiType: "graphql", entities, relationshipMap };
    const result = new PythonGenerator(config).validateConfig(config);
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  test("refuses apiType graphql when every entity is an auth entity", () => {
    const { entities, relationshipMap } = parseApsorcV2({
      version: 2,
      rootFolder: "app",
      entities: [
        { name: "User", fields: [{ name: "email", type: "text" }] },
        { name: "Session", fields: [{ name: "token", type: "text" }] },
      ],
      relationships: [],
    } as unknown as ApsorcType);
    const auth = { provider: "better-auth", url: "https://auth.example.com/api/auth" } as unknown as AuthConfig;
    const config = { language: "python" as const, rootFolder: "app", apiType: "graphql", entities, relationshipMap, auth };
    expect(new PythonGenerator(config).validateConfig(config).errors).toContain(
      "apiType graphql needs at least one entity that is not an auth entity"
    );
  });

  test("[317.8] GraphQL object types expose columns and foreign key ids only", async () => {
    const files = await indexFiles({
      version: 2,
      rootFolder: "app",
      entities: [
        { name: "Project", created_at: true, fields: [{ name: "title", type: "text" }] },
        { name: "Task", fields: [{ name: "title", type: "text" }] },
      ],
      relationships: [{ from: "Task", to: "Project", type: "ManyToOne" }],
    } as unknown as ApsorcType);
    const source = files.get("graphql_api.py")!;
    const task = fieldNames(classBody(source, "TaskType"));
    expect(task).toContain("projectId");
    expect(task).not.toContain("project");
    const project = fieldNames(classBody(source, "ProjectType"));
    expect(project).toEqual(["id", "createdAt", "title"]);
    expect(project).not.toContain("tasks");
  });

  test("[317.9] auth entities are not in the GraphQL schema", async () => {
    const auth = { provider: "better-auth", url: "https://auth.example.com/api/auth" } as unknown as AuthConfig;
    const files = await indexFiles(
      {
        version: 2,
        rootFolder: "app",
        entities: [
          { name: "User", fields: [{ name: "email", type: "text" }] },
          { name: "Session", fields: [{ name: "token", type: "text" }] },
          { name: "Project", fields: [{ name: "title", type: "text" }] },
        ],
        relationships: [],
      } as unknown as ApsorcType,
      auth
    );
    const source = files.get("graphql_api.py")!;
    const names = [...resolvers(source).keys()];
    expect(names).toEqual(["project", "projects", "createProject", "updateProject", "deleteProject"]);
    expect(source).not.toMatch(/\b(User|Session)(Type|Schema|Service|CreateInput|UpdateInput)\b|schemas\.(user|session)\b/);
  });

  test("[317.10] an entity with a composite key takes one argument per key column", async () => {
    const files = await indexFiles({
      version: 2,
      rootFolder: "app",
      entities: [
        {
          name: "Membership",
          fields: [
            { name: "orgId", type: "integer", primary: true },
            { name: "userId", type: "text", primary: true },
            { name: "role", type: "text" },
          ],
        },
      ],
      relationships: [],
    } as unknown as ApsorcType);
    const byName = resolvers(files.get("graphql_api.py")!);
    for (const name of ["membership", "updateMembership", "deleteMembership"]) {
      const signature = byName.get(name)!;
      expect(signature).toContain('key_0: Annotated[int, strawberry.argument(name="orgId")]');
      expect(signature).toContain('key_1: Annotated[str, strawberry.argument(name="userId")]');
    }
    expect(files.get("graphql_api.py")).toContain('{"orgId": key_0, "userId": key_1}');
  });

  test("[317.16] an update mutation passes on only the fields the input sets", async () => {
    const files = await indexFiles({
      version: 2,
      rootFolder: "app",
      entities: [{ name: "Project", fields: [{ name: "title", type: "text" }, { name: "note", type: "text", nullable: true }] }],
      relationships: [],
    } as unknown as ApsorcType);
    const source = files.get("graphql_api.py")!;
    const update = classBody(source, "ProjectUpdateInput");
    const lines = [...update.matchAll(/^ {4}(\w+): (.*)$/gm)];
    expect(lines.map((m) => m[1])).toEqual(["title", "note"]);
    for (const line of lines) expect(line[2]).toMatch(/= strawberry\.UNSET$/);
    expect(source).toContain("ProjectUpdate.model_validate(_set(input))");

    if (!hasPythonLibs) return;
    // Run the generated input conversion: a field left out is not passed on,
    // and a field set to null reaches ProjectUpdate as None.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-graphql-"));
    const { entities, relationshipMap } = parseApsorcV2({
      version: 2,
      rootFolder: "app",
      entities: [{ name: "Project", fields: [{ name: "title", type: "text" }, { name: "note", type: "text", nullable: true }] }],
      relationships: [],
    } as unknown as ApsorcType);
    const generator = new PythonGenerator({ language: "python", rootFolder: "app", apiType: "graphql", entities, relationshipMap });
    const generated = new Map<string, string>(files);
    for (const entity of entities) {
      const options = { entity, relationships: [], allEntities: entities, apiType: "graphql", relationshipMap };
      // eslint-disable-next-line no-await-in-loop
      for (const f of [...(await generator.generateEntity(options)), ...(await generator.generateDto(options)), ...(await generator.generateService(options)), ...(await generator.generateController(options))])
        generated.set(f.path, f.content);
    }
    // eslint-disable-next-line no-await-in-loop
    for (const f of [...(await generator.generateQueryUtils(entities, "graphql")), ...(await generator.generateGuards(entities))]) generated.set(f.path, f.content);
    writeProject(dir, generated);
    const script = [
      "from app.autogen.graphql_api import ProjectUpdateInput, _set",
      "from app.autogen.schemas.project import ProjectUpdate",
      "u = ProjectUpdate.model_validate(_set(ProjectUpdateInput(note=None)))",
      "print(sorted(u.model_dump(exclude_unset=True).items()))",
      "u = ProjectUpdate.model_validate(_set(ProjectUpdateInput(title='T')))",
      "print(sorted(u.model_dump(exclude_unset=True).items()))",
    ].join("\n");
    const run = spawnSync(PYTHON, ["-c", script], { cwd: dir, encoding: "utf8" });
    expect(run.stderr).toBe("");
    // auth.py prints its key source on import.
    expect(run.stdout.split("\n").filter((line) => !line.startsWith("[apso]"))).toEqual(["[('note', None)]", "[('title', 'T')]", ""]);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  test("[317.11] apso generate adds strawberry-graphql to pyproject.toml once", async () => {
    const logs: string[] = [];
    jest.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const dir = pythonProject({ ...PROJECTS, language: "python", apiType: "graphql", auth: JWT_AUTH });
    process.chdir(dir);
    await Generate.run(["--skip-format"]);
    const first = logs.splice(0);
    await Generate.run(["--skip-format"]);
    const pyproject = fs.readFileSync(path.join(dir, "pyproject.toml"), "utf8");
    expect(PYTHON_GRAPHQL_DEP).toBe("strawberry-graphql[fastapi]>=0.315.7,<1");
    expect(pyproject.split('"strawberry-graphql[fastapi]>=0.315.7,<1"').length - 1).toBe(1);
    expect(first.join("\n")).toContain("Added strawberry-graphql");
    expect(logs.join("\n")).not.toContain("Added strawberry-graphql");
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  test.each([
    "strawberry-graphql[fastapi]==0.315.6",
    "strawberry-graphql[fastapi]>=0.300,<1",
    "strawberry_graphql[fastapi]",
    "strawberry-graphql[fastapi] @ https://example.com/strawberry.whl",
  ])("[359.8] generation refuses an unverified Strawberry requirement %s", async (requirement) => {
    jest.spyOn(console, "log").mockReturnValue();
    const dir = pythonProject({ ...PROJECTS, language: "python", apiType: "graphql", auth: JWT_AUTH });
    try {
      const file = path.join(dir, "pyproject.toml");
      fs.writeFileSync(file, `[project]\nname = "test"\ndependencies = ["${requirement}"]\n`);
      process.chdir(dir);
      await expect(Generate.run(["--skip-format"])).rejects.toThrow(
        "Set the Strawberry requirement to strawberry-graphql[fastapi]>=0.315.7,<1"
      );
      expect(fs.readFileSync(file, "utf8")).toContain(requirement);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test.each([
    "strawberry-graphql[fastapi]==0.315.7",
    "strawberry-graphql[fastapi]>=0.316.0,<1",
  ])("[359.8] generation preserves a patched Strawberry requirement %s", async (requirement) => {
    jest.spyOn(console, "log").mockReturnValue();
    const dir = pythonProject({ ...PROJECTS, language: "python", apiType: "graphql", auth: JWT_AUTH });
    try {
      const file = path.join(dir, "pyproject.toml");
      fs.writeFileSync(file, `[project]\nname = "test"\ndependencies = ["${requirement}"]\n`);
      process.chdir(dir);
      await Generate.run(["--skip-format"]);
      expect(fs.readFileSync(file, "utf8")).toContain(requirement);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  describe("[317.12] REST generation output is unchanged", () => {

    test.each(["pygo-parity.apsorc", "pygo-keys.apsorc"])("%s", async (fixture) => {
      const files = await generateAll("python", path.join(__dirname, "../../fixtures/ddl", fixture));
      expect([...files.keys()].filter((p) => p.includes("graphql"))).toEqual([]);
      for (const [p, content] of files) expect(digest(content)).toMatchSnapshot(p);
    });

    test("with auth, scopeBy and permissions", async () => {
      const apsorc = {
        ...PROJECTS,
        entities: [
          ...PROJECTS.entities,
          { name: "Task", fields: [{ name: "title", type: "text" }], scopeBy: "project.organizationId" },
          { name: "Invoice", fields: [{ name: "number", type: "text" }], permissions: { create: ["owner"], read: ["owner", "admin"] } },
          {
            name: "RolePermission",
            scopeBy: "organizationId",
            permissions: { create: ["owner"], update: ["owner"], delete: ["owner"] },
            fields: [{ name: "role", type: "text" }, { name: "permission", type: "text" }, { name: "organizationId", type: "integer", nullable: true }],
          },
        ],
        relationships: [...PROJECTS.relationships, { from: "Project", to: "Task", type: "OneToMany" }],
      } as unknown as ApsorcType;
      const { entities, relationshipMap } = parseApsorcV2(apsorc);
      const generator = new PythonGenerator({ language: "python", rootFolder: "app", apiType: "rest", entities, relationshipMap, auth: JWT_AUTH });
      const files: GeneratedFile[] = [];
      for (const entity of entities) {
        const options = { entity, relationships: relationshipMap[entity.name] || [], allEntities: entities, apiType: "rest", relationshipMap, auth: JWT_AUTH };
        // eslint-disable-next-line no-await-in-loop
        for (const generated of await Promise.all([generator.generateEntity(options), generator.generateDto(options), generator.generateService(options), generator.generateController(options)]))
          files.push(...generated);
      }
      files.push(...(await generator.generateGuards(entities, JWT_AUTH, relationshipMap)), ...(await generator.generateIndexModule(entities, "rest", { auth: JWT_AUTH })));
      expect(files.map((f) => f.path)).not.toContain("graphql_api.py");
      // permissions.py moves its rule check into check_operation (apsoai/cli#317).
      for (const f of files.filter((x) => x.path !== "permissions.py")) expect(digest(f.content)).toMatchSnapshot(f.path);
    });

    test("apso generate with apiType rest adds no strawberry-graphql", async () => {
      jest.spyOn(console, "log").mockReturnValue();
      const dir = pythonProject({ ...PROJECTS, language: "python", apiType: "Rest", auth: JWT_AUTH });
      process.chdir(dir);
      await Generate.run(["--skip-format"]);
      expect(fs.readFileSync(path.join(dir, "pyproject.toml"), "utf8")).not.toContain("strawberry");
      expect(fs.existsSync(path.join(dir, "app", "autogen", "graphql_api.py"))).toBe(false);
      fs.rmSync(dir, { recursive: true, force: true });
    }, 60_000);
  });
// Review round 1 (apsoai/cli#317): the findings the fix stage took.
  describe("review fixes", () => {
    test("a field named like an imported type keeps its type, because annotations are postponed", async () => {
      const apsorc = {
        version: 2,
        rootFolder: "app",
        language: "python",
        apiType: "graphql",
        entities: [
          {
            name: "Holiday",
            fields: [
              { name: "date", type: "date", nullable: true },
              { name: "observed", type: "date" },
            ],
          },
        ],
        relationships: [],
      };
      const files = await indexFiles(apsorc as unknown as ApsorcType);
      expect(files.get("graphql_api.py")).toMatch(/^from __future__ import annotations$/m);

      if (!hasPythonLibs) return;
      jest.spyOn(console, "log").mockReturnValue();
      const dir = pythonProject(apsorc);
      process.chdir(dir);
      await Generate.run(["--skip-format"]);
      writeProject(dir, new Map());
      const run = spawnSync(PYTHON, ["-c", "from app.autogen.graphql_api import schema; print(schema.as_str())"], { cwd: dir, encoding: "utf8" });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(run.stdout).toMatch(/type Holiday {[^}]*date: Date\n/);
      expect(run.stdout).toMatch(/type Holiday {[^}]*observed: Date!\n/);
      fs.rmSync(dir, { recursive: true, force: true });
    }, 60_000);

test("the BigInt scalar refuses a number that is not whole, so 1.9 does not become row 1", async () => {
      const apsorc = {
        version: 2,
        rootFolder: "app",
        language: "python",
        apiType: "graphql",
        entities: [{ name: "Counter", fields: [{ name: "total", type: "bigint" }] }],
        relationships: [],
      };
      const files = await indexFiles(apsorc as unknown as ApsorcType);
      const source = files.get("graphql_api.py")!;
      expect(source).toContain("parse_value=_parse_bigint,");
      expect(source).not.toContain("parse_value=int,");

      if (!hasPythonLibs) return;
      jest.spyOn(console, "log").mockReturnValue();
      const dir = pythonProject(apsorc);
      process.chdir(dir);
      await Generate.run(["--skip-format"]);
      writeProject(dir, new Map());
      const probe = [
        "from app.autogen.graphql_api import _parse_bigint, schema",
        "for good, want in [(7, 7), (-3, -3), ('9223372036854775807', 9223372036854775807), (2.0, 2)]:",
        "    assert _parse_bigint(good) == want, good",
        "for bad in [1.9, -0.5, '1.9', '1e3', ' 1', '', True, None, float('nan'), float('inf'), [1]]:",
        "    try:",
        "        _parse_bigint(bad)",
        "    except ValueError:",
        "        continue",
        "    raise AssertionError(repr(bad))",
        "for doc, variables in [('mutation { createCounter(input: { total: 1.9 }) { id } }', None),",
        "                       ('mutation($n: BigInt!) { createCounter(input: { total: $n }) { id } }', {'n': 1.9})]:",
        "    result = schema.execute_sync(doc, variable_values=variables)",
        "    assert result.errors and result.data is None, (doc, result)",
        "print('ok')",
      ].join("\n");
      const run = spawnSync(PYTHON, ["-c", probe], { cwd: dir, encoding: "utf8" });
      expect(run.stdout.trim().split("\n").pop()).toBe("ok");
      expect(run.status).toBe(0);
      // Strawberry logs each refused document; both are refused by the scalar.
      expect(run.stderr.split("BigInt must be a whole number, not 1.9").length - 1).toBeGreaterThanOrEqual(2);
      fs.rmSync(dir, { recursive: true, force: true });
    }, 60_000);

    test("a key column that references a bigserial id is a string argument, checked like a bigint id", async () => {
      const apsorc = JSON.parse(fs.readFileSync(path.join(__dirname, "../../fixtures/ddl/pygo-keys.apsorc")).toString());
      const files = await indexFiles(apsorc as ApsorcType);
      const source = files.get("graphql_api.py")!;
      // FavoriteType.ledgerId is a String, so the key argument is too.
      expect(classBody(source, "FavoriteType")).toContain("ledgerId: Optional[str] = None");
      const byName = resolvers(source);
      for (const name of ["favorite", "updateFavorite", "deleteFavorite"]) {
        const signature = byName.get(name)!;
        expect(signature).toContain('key_0: Annotated[int, strawberry.argument(name="workspaceId")]');
        expect(signature).toContain('key_1: Annotated[str, strawberry.argument(name="ledgerId")]');
      }
      // The service takes the int that REST's Path takes; a value that is not a bigint is BAD_REQUEST.
      expect(source).toContain('{"workspaceId": key_0, "ledgerId": int(_bigint_id(key_1))}');
      expect(source).toContain("def _bigint_id(value: str) -> str:");
    });

    test("the role-check removal of the break-each-rule job applies to the generated permissions.py", async () => {
      jest.spyOn(console, "log").mockReturnValue();
      const dir = pythonProject({
        ...PROJECTS,
        entities: [...PROJECTS.entities, { name: "Invoice", fields: [{ name: "number", type: "text" }], permissions: { create: ["owner", "admin"] } }],
        language: "python",
        apiType: "graphql",
        auth: JWT_AUTH,
      });
      process.chdir(dir);
      await Generate.run(["--skip-format"]);
      const script = path.resolve(__dirname, "../../../scripts/access-mutations.mjs");
      const run = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", `const m = await import(${JSON.stringify("file://" + script)}); m.mutate(process.argv[1], "python");`, dir],
        { encoding: "utf8", env: { ...process.env, AUTH_SMOKE_MUTATION: "role-check" } }
      );
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      const permissions = fs.readFileSync(path.join(dir, "app", "autogen", "permissions.py"), "utf8");
      expect(permissions).not.toContain("if not await (allowed or _checker(auth, db))(rule):");
      fs.rmSync(dir, { recursive: true, force: true });
    }, 60_000);
  });
});

describe("GraphQL request limits", () => {
  const runtimeTest = hasPythonLibs ? test : test.skip;
  runtimeTest.each([
    [1, "normal"], [2, "depth-excess"], [3, "aliases-excess"],
    [4, "roots-excess"], [5, "depth-boundary"], [6, "aliases-boundary"],
    [7, "roots-boundary"], [9, "mutation-fragments"],
  ])("[359.%s] %s", async (_id, probe) => {
    jest.spyOn(console, "log").mockReturnValue();
    const dir = pythonProject({
      version: 2, rootFolder: "app", language: "python", apiType: "graphql", auth: JWT_AUTH,
      entities: [{ name: "Project", fields: [{ name: "title", type: "text" }] }],
      relationships: [],
    });
    try {
      process.chdir(dir);
      await Generate.run(["--skip-format"]);
      writeProject(dir, new Map());
      const script = fs.readFileSync(path.join(__dirname, "../../fixtures/python/graphql-limits.py"), "utf8");
      const run = spawnSync(PYTHON, ["-c", script, String(probe)], { cwd: dir, encoding: "utf8" });
      if (run.status !== 0) throw new Error(run.stderr);
      expect({ status: run.status, stdout: run.stdout, stderr: run.stderr }).toEqual({
        status: 0, stdout: expect.stringContaining("limit probe passed"), stderr: expect.any(String),
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("[359.8] generated documentation matches schema defaults and patched dependency", async () => {
    jest.spyOn(console, "log").mockReturnValue();
    const dir = pythonProject({ ...PROJECTS, language: "python", apiType: "graphql", auth: JWT_AUTH });
    try {
      process.chdir(dir);
      await Generate.run(["--skip-format"]);
      const readme = fs.readFileSync(path.join(dir, "app/autogen/README.md"), "utf8");
      const source = fs.readFileSync(path.join(dir, "app/autogen/graphql_api.py"), "utf8");
      for (const [name, value] of [["depth", 10], ["aliases", 50], ["root fields", 50]]) {
        expect(readme).toContain(`${name}: ${value}`);
      }
      expect(source).toContain("max_depth=10");
      expect(source).toContain("max_alias_count=50");
      expect(source).toContain("MAX_ROOT_FIELDS = 50");
      expect(fs.readFileSync(path.join(dir, "pyproject.toml"), "utf8")).toContain("strawberry-graphql[fastapi]>=0.315.7,<1");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
