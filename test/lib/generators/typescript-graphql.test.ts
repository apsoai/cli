import { expect, describe, test, afterEach, jest } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";
import Generate from "../../../src/commands/generate";
import { generateTypeScriptService } from "../../helpers/typescript-service";
import { JWT_AUTH, REST_CASES } from "../../helpers/rest-cases";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { AuthConfig, GeneratorConfig } from "../../../src/lib/types";
import { ApsorcType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";

// apsoai/cli#316: a guarded GraphQL API for TypeScript services.

/** The schema of [316.1]: Organization, and Project scoped to it with an enum and a json field. */
const GRAPHQL_FIXTURE = path.join(__dirname, "../../fixtures/graphql-ts.apsorc");
const BETTER_AUTH = { provider: "better-auth", url: "https://auth.example.com/api/auth" } as unknown as AuthConfig;

/** A GeneratorConfig with apiType graphql for an .apsorc. */
function graphqlConfig(apsorc: object, auth?: AuthConfig): GeneratorConfig {
  const { entities, relationshipMap } = parseApsorcV2(apsorc as ApsorcType);
  return { language: "typescript", rootFolder: "src", apiType: "graphql", entities, relationshipMap, auth };
}

/** The DTO file of every entity, generated with apiType graphql, by entity name. */
async function graphqlDtos(apsorc: object): Promise<Map<string, string>> {
  const config = graphqlConfig(apsorc);
  const generator = new TypeScriptGenerator(config);
  const dtos = new Map<string, string>();
  for (const entity of config.entities) {
    // eslint-disable-next-line no-await-in-loop -- one entity at a time
    const [file] = await generator.generateDto({
      entity,
      relationships: config.relationshipMap[entity.name] || [],
      allEntities: config.entities,
      apiType: "graphql",
    });
    dtos.set(entity.name, file.content);
  }
  return dtos;
}

/** The body of one TypeScript class: from its line to the closing brace at the start of a line. */
function classBody(source: string, name: string): string {
  const start = source.indexOf(`export class ${name} `);
  if (start < 0) throw new Error(`no class ${name}`);
  return source.slice(start, source.indexOf("\n}", start) + 2);
}

const TASK_UNDER_PROJECT = {
  version: 2,
  rootFolder: "src",
  entities: [
    { name: "Project", fields: [{ name: "title", type: "text" }] },
    { name: "Task", fields: [{ name: "title", type: "text" }] },
  ],
  relationships: [{ from: "Task", to: "Project", type: "ManyToOne" }],
};

describe("TypeScript GraphQL API (apsoai/cli#316)", () => {
  const cwd = process.cwd();
  afterEach(() => {
    process.chdir(cwd);
    jest.restoreAllMocks();
  });

  test("rejects a composite key that includes a relationship column", () => {
    const config = graphqlConfig({
      ...TASK_UNDER_PROJECT,
      entities: [
        TASK_UNDER_PROJECT.entities[0],
        { name: "Task", fields: [{ name: "slug", type: "text", primary: true }] },
      ],
      relationships: [{ from: "Task", to: "Project", type: "ManyToOne", primary: true }],
    });
    expect(new TypeScriptGenerator(config).validateConfig(config).errors).toEqual(
      expect.arrayContaining([expect.stringContaining("composite primary key (slug, projectId)")])
    );
  });

  test("[316.1] apso generate writes a GraphQL module, DTO and guards for every entity, and no REST controller", async () => {
    jest.spyOn(console, "log").mockImplementation(jest.fn());
    jest.spyOn(console, "warn").mockImplementation(jest.fn());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-ts-graphql-"));
    fs.copyFileSync(GRAPHQL_FIXTURE, path.join(dir, ".apsorc"));
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "svc", dependencies: {} }, null, 2));
    process.chdir(dir);
    await Generate.run(["--skip-format"]);

    const autogen = path.join(dir, "src", "autogen");
    const read = (file: string) => fs.readFileSync(path.join(autogen, file), "utf8");
    const mod = read("Project/Project.module.ts");
    expect(mod).toContain("import { NestjsQueryGraphQLModule } from '@ptc-org/nestjs-query-graphql';");
    expect(mod).toContain("import { NestjsQueryTypeOrmModule } from '@ptc-org/nestjs-query-typeorm';");
    expect(mod).toContain("ServiceClass: ProjectGraphqlService");
    expect(read("Organization/Organization.module.ts")).toContain("ServiceClass: OrganizationGraphqlService");
    // The many-row mutations are off for create, update and delete.
    expect(mod.match(/many: { disabled: true }/g)).toHaveLength(3);
    expect(read("Project/dtos/Project.dto.ts")).toMatch(/@ObjectType\('Project'\)\nexport class ProjectDTO {/);
    expect(read("index.ts")).toMatch(/^GuardsModule,$/m);
    expect(fs.existsSync(path.join(autogen, "Project", "Project.controller.ts"))).toBe(false);
    expect(fs.existsSync(path.join(autogen, "Project", "Project.service.ts"))).toBe(false);

    // The operations the resolvers serve, as the guards read them.
    const ops = read("guards/graphql-operations.ts");
    const fields = Object.keys(JSON.parse(ops.slice(ops.indexOf("= {") + 2, ops.lastIndexOf(";"))));
    expect(fields.sort()).toEqual(
      [
        "organization",
        "organizations",
        "project",
        "projects",
        "createOneOrganization",
        "updateOneOrganization",
        "deleteOneOrganization",
        "createOneProject",
        "updateOneProject",
        "deleteOneProject",
      ].sort()
    );
    expect(fields.some((f) => /^(createMany|updateMany|deleteMany)/.test(f))).toBe(false);

    // The packages the generated GraphQL code imports.
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json")).toString());
    for (const name of ["@ptc-org/nestjs-query-graphql", "@ptc-org/nestjs-query-typeorm", "@nestjs/graphql", "graphql-scalars"])
      expect(pkg.dependencies[name]).toBeDefined();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  test("[316.2] validation of a TypeScript GraphQL config gives no error", () => {
    const config = graphqlConfig({ version: 2, rootFolder: "src", entities: [{ name: "Project", fields: [{ name: "title", type: "text" }] }], relationships: [] });
    const result = new TypeScriptGenerator(config).validateConfig(config);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  test("an append-only entity requires REST for insert-only writes", () => {
    const config = graphqlConfig({
      version: 2,
      rootFolder: "src",
      entities: [{ name: "AuditRecord", appendOnly: true, fields: [{ name: "title", type: "text" }] }],
      relationships: [],
    });
    const generator = new TypeScriptGenerator(config);
    expect(generator.validateConfig(config).errors).toContain(
      "TypeScript GraphQL does not support append-only entities. Set apiType to rest to enforce append-only writes."
    );
    expect(generator.validateConfig({ ...config, apiType: "rest" }).valid).toBe(true);
  });

  test("[316.9] auth entities are not in the GraphQL schema", async () => {
    const config = graphqlConfig(
      {
        version: 2,
        rootFolder: "src",
        entities: [
          { name: "User", fields: [{ name: "email", type: "text" }] },
          { name: "Session", fields: [{ name: "token", type: "text" }] },
          { name: "Project", fields: [{ name: "title", type: "text" }] },
        ],
        relationships: [],
      },
      BETTER_AUTH
    );
    const generator = new TypeScriptGenerator(config);
    const [index] = await generator.generateIndexModule(config.entities, "graphql", { auth: BETTER_AUTH });
    expect(index.content).toContain("ProjectModule");
    expect(index.content).not.toMatch(/UserModule|SessionModule/);
  });

  test("[316.10] GraphQL object types expose columns and foreign key ids only", async () => {
    const dtos = await graphqlDtos(TASK_UNDER_PROJECT);
    const task = dtos.get("Task")!;
    expect(classBody(task, "TaskDTO")).toMatch(/@FilterableField\(\(\) => Int, { nullable: (true|false) }\)\n {2}projectId[!?]: number;/);
    for (const dto of dtos.values()) expect(dto).not.toMatch(/@Relation|@UnPagedRelation|Relation\b.*from/);
    expect(classBody(dtos.get("Project")!, "ProjectDTO")).not.toMatch(/\btasks\b/);
  });

  test("[316.12] REST generation output is unchanged", async () => {
    const recorded: Record<string, Record<string, string>> = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../../fixtures/rest-digests-316.json")).toString()
    );
    for (const [name, { apsorc, auth }] of Object.entries(REST_CASES)) {
      // eslint-disable-next-line no-await-in-loop -- one config at a time
      const files = await generateTypeScriptService(apsorc, "rest", auth);
      for (const content of files.values()) {
        expect(content).not.toContain("@ptc-org/nestjs-query-graphql");
        expect(content).not.toContain("@nestjs/graphql");
      }
      const digests = Object.fromEntries(
        [...files].filter(([file]) => !file.startsWith("guards/")).map(([file, content]) => [file, createHash("sha256").update(content).digest("hex")])
      );
      expect({ [name]: digests }).toEqual({ [name]: recorded[name] });
    }
  });

  test("[316.15] an entity with a uuid primary key gets an ID field of type String", async () => {
    const dtos = await graphqlDtos({
      ...TASK_UNDER_PROJECT,
      entities: [{ name: "Project", primaryKeyType: "uuid", fields: [{ name: "title", type: "text" }] }, TASK_UNDER_PROJECT.entities[1]],
    });
    expect(classBody(dtos.get("Project")!, "ProjectDTO")).toMatch(/@IDField\(\(\) => ID\)\n {2}id!: string;/);
    expect(classBody(dtos.get("Task")!, "TaskDTO")).toMatch(/\n {2}projectId[!?]: string;/);
    // A serial key stays an Int.
    expect(classBody(dtos.get("Task")!, "TaskDTO")).toMatch(/@IDField\(\(\) => Int\)\n {2}id!: number;/);
  });

  test("[316.16] a GraphQL config with only auth entities fails validation", () => {
    const config = graphqlConfig(
      {
        version: 2,
        rootFolder: "src",
        entities: [
          { name: "User", fields: [{ name: "email", type: "text" }] },
          { name: "Session", fields: [{ name: "token", type: "text" }] },
        ],
        relationships: [],
      },
      BETTER_AUTH
    );
    const result = new TypeScriptGenerator(config).validateConfig(config);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("apiType graphql needs at least one entity that is not an auth entity");
  });

  test("an entity name GraphQL cannot serve fails validation", () => {
    const config = graphqlConfig({
      version: 2,
      rootFolder: "src",
      entities: [
        { name: "Query", fields: [{ name: "text", type: "text" }] },
        { name: "Sheep", fields: [{ name: "name", type: "text" }] },
      ],
      relationships: [],
    });
    const { errors } = new TypeScriptGenerator(config).validateConfig(config);
    expect(errors.join("\n")).toContain("GraphQL already has a type named Query");
    expect(errors.join("\n")).toContain('its singular and plural names are both "sheep"');
  });

  test("the create input leaves out the id, the timestamps and the tenant; the update input makes every field optional", async () => {
    const config = graphqlConfig(JSON.parse(fs.readFileSync(GRAPHQL_FIXTURE).toString()), JWT_AUTH);
    const generator = new TypeScriptGenerator(config);
    const project = config.entities.find((e) => e.name === "Project")!;
    const [dto] = await generator.generateDto({ entity: project, relationships: config.relationshipMap.Project ?? [], allEntities: config.entities, apiType: "graphql", auth: JWT_AUTH });
    const create = classBody(dto.content, "CreateProjectInput");
    expect(create).toMatch(/@Field\(\(\) => String, { nullable: false }\)\n {2}title!: string;/);
    // The server sets the tenant from the caller, and the database fills the default.
    expect(create).toMatch(/organizationId\?: number;/);
    expect(create).toMatch(/status\?: enums\.ProjectStatusEnum;/);
    expect(create).not.toMatch(/\bid[!?]:|created_at|updated_at/);
    expect(classBody(dto.content, "UpdateProjectInput")).not.toMatch(/!:/);
  });
  test("a uuid id with primaryKeyDefault null is a required field of the create input", async () => {
    const dtos = await graphqlDtos({
      version: 2,
      rootFolder: "src",
      entities: [{ name: "Project", primaryKeyType: "uuid", primaryKeyDefault: null, fields: [{ name: "title", type: "text" }] }],
      relationships: [],
    });
    expect(classBody(dtos.get("Project")!, "CreateProjectInput")).toMatch(/@Field\(\(\) => ID, { nullable: false }\)\n {2}id!: string;/);
    // A uuid the database fills in stays out of the input.
    const generated = await graphqlDtos({
      version: 2,
      rootFolder: "src",
      entities: [{ name: "Project", primaryKeyType: "uuid", fields: [{ name: "title", type: "text" }] }],
      relationships: [],
    });
    expect(classBody(generated.get("Project")!, "CreateProjectInput")).not.toMatch(/\bid[!?]:/);
  });

  test("an entity with no writable column gets no empty input type, and its create and update mutations are off", async () => {
    const apsorc = {
      version: 2,
      rootFolder: "src",
      entities: [
        { name: "Widget", fields: [] },
        { name: "Project", fields: [{ name: "title", type: "text" }] },
      ],
      relationships: [],
    };
    const dtos = await graphqlDtos(apsorc);
    const widget = dtos.get("Widget")!;
    expect(widget).toContain("export class WidgetDTO");
    expect(widget).not.toMatch(/class (Create|Update)WidgetInput/);
    // GraphQL rejects an input type with no fields, so none is emitted.
    for (const body of widget.matchAll(/@InputType\([^)]*\)\nexport class \w+ {\n([\S\s]*?)\n}/g)) expect(body[1].trim()).not.toBe("");

    const config = graphqlConfig(apsorc);
    const generator = new TypeScriptGenerator(config);
    const moduleOf = async (name: string) => {
      const entity = config.entities.find((e) => e.name === name)!;
      const [file] = await generator.generateModule({ entity, relationships: config.relationshipMap[name] || [], allEntities: config.entities, apiType: "graphql" });
      return file.content;
    };
    const widgetModule = await moduleOf("Widget");
    expect(widgetModule).not.toMatch(/CreateWidgetInput|UpdateWidgetInput/);
    expect(widgetModule).toContain("create: { disabled: true }");
    expect(widgetModule).toContain("update: { disabled: true }");
    expect(widgetModule).toContain("delete: { many: { disabled: true } }");
    const projectModule = await moduleOf("Project");
    expect(projectModule).toContain("CreateDTOClass: CreateProjectInput");
    expect(projectModule).toContain("create: { many: { disabled: true } }");
  });
});
