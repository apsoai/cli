import { expect, describe, test, afterEach, jest } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import SchemaValidate, { accessRuleErrors, localSchemaCheck } from "../../../src/commands/schema/validate";
import { TargetLanguage } from "../../../src/lib/types";
import { createGenerator } from "../../../src/lib/generators";
import { parseApsorcV2, ApsorcType, ApsorcNamingError } from "../../../src/lib/apsorc-parser";
import { ticketApsorc, ticketProject } from "../../helpers/ticket-apsorc";

const JWT = { provider: "jwt", jwt: { issuer: "https://issuer.test" } } as const;

/** accessRuleErrors for an .apsorc with one Invoice entity. */
const check = (
  rc: { auth?: unknown; invoice?: object; entities?: object[]; relationships?: object[] },
  language: TargetLanguage = "typescript"
) => {
  const entities = [
    {
      name: "Invoice",
      created_at: true,
      updated_at: true,
      fields: [{ name: "total", type: "integer" }],
      ...rc.invoice,
    },
    ...(rc.entities ?? []),
  ];
  const parsed = parseApsorcV2({ version: 2, entities, relationships: rc.relationships ?? [] } as unknown as ApsorcType);
  return accessRuleErrors({ ...parsed, rootFolder: "src", apiType: "Rest", auth: rc.auth as never, language });
};

describe("apso schema validate: the rules apso generate enforces", () => {
  test("a schema with no auth, permissions or mcp passes in every language", async () => {
    for (const language of ["typescript", "python", "go"] as TargetLanguage[])
      // eslint-disable-next-line no-await-in-loop -- each language is checked in turn
      expect(await check({}, language)).toEqual([]);
  });

  describe("auth", () => {
    test("a JWT provider with an issuer passes", async () => {
      expect(await check({ auth: JWT })).toEqual([]);
    });
    test("[286] OAuth scopes require a JWT sign-in provider", async () => {
      expect(await check({ auth: { scopes: true } })).toEqual([
        expect.stringContaining("auth.scopes needs a JWT sign-in provider"),
      ]);
      expect(await check({ auth: { ...JWT, scopes: "true" } })).toEqual([
        expect.stringContaining("auth.scopes must be true or false"),
      ]);
      expect(await check({ auth: { ...JWT, scopes: true } })).toEqual([]);
      expect(await check({ auth: { ...JWT, scopes: true } }, "go")).toEqual([
        expect.stringContaining("auth.scopes is supported for TypeScript services only"),
      ]);
    });
    test("a JWT provider with no issuer fails", async () => {
      expect(await check({ auth: { provider: "auth0", jwt: {} } })).toEqual([
        expect.stringContaining("auth.jwt.issuer is required"),
      ]);
    });
    test("a symmetric algorithm fails", async () => {
      const auth = { provider: "jwt", jwt: { issuer: "https://issuer.test", algorithms: ["HS256"] } };
      expect(await check({ auth })).toEqual([expect.stringContaining("HS256 not supported")]);
    });
    test("better-auth without its url fails in every language", async () => {
      for (const language of ["typescript", "python", "go"] as TargetLanguage[])
        // eslint-disable-next-line no-await-in-loop -- each language is checked in turn
        expect(await check({ auth: { provider: "better-auth" } }, language)).toEqual([
          expect.stringContaining("auth.url is required"),
        ]);
    });
    test("Python cascade validation returns the invalid auth error", async () => {
      const entities = [{ name: "Workspace", fields: [{ name: "name", type: "text" }] }];
      const relationships = [{ from: "Invoice", to: "Workspace", type: "ManyToOne", cascadeInsert: true }];
      expect(await check({ auth: { provider: "better-auth" }, entities, relationships }, "python")).toEqual([
        expect.stringContaining("auth.url is required"),
      ]);
    });
    test("the removed providers fail with what replaced them", async () => {
      for (const language of ["typescript", "python", "go"] as TargetLanguage[]) {
        // eslint-disable-next-line no-await-in-loop -- each language is checked in turn
        expect(await check({ auth: { provider: "custom-db-session" } }, language)).toEqual([
          expect.stringContaining('"custom-db-session" was removed'),
        ]);
        // eslint-disable-next-line no-await-in-loop -- each language is checked in turn
        expect(await check({ auth: { provider: "api-key" } }, language)).toEqual([
          expect.stringContaining('"api-key" was removed'),
        ]);
      }
    });
    test("a tenant scope with no tenant claim is a warning, not an error", async () => {
      const entities = [{ name: "Organization", fields: [{ name: "name", type: "text" }] }];
      for (const language of ["typescript", "python", "go"] as TargetLanguage[])
        // eslint-disable-next-line no-await-in-loop -- each language is checked in turn
        expect(await check({ auth: JWT, invoice: { scopeBy: "organizationId", fields: [{ name: "organizationId", type: "integer" }] }, entities }, language)).toEqual([]);
    });
    test("mcp on an auth entity fails in every language", async () => {
      const auth = { provider: "better-auth", url: "https://app.example.com/api/auth" };
      const user = { name: "User", mcp: ["read"], fields: [{ name: "email", type: "text" }] };
      for (const language of ["typescript", "python", "go"] as TargetLanguage[])
        // eslint-disable-next-line no-await-in-loop -- each language is checked in turn
        expect(await check({ auth, entities: [user] }, language)).toEqual([
          expect.stringContaining("User is an auth entity"),
        ]);
    });
  });

  describe("permissions", () => {
    test("role lists with sign-in pass", async () => {
      expect(await check({ auth: JWT, invoice: { permissions: { read: ["owner"] } } })).toEqual([]);
    });
    test("an unknown operation fails", async () => {
      expect(await check({ auth: JWT, invoice: { permissions: { list: ["owner"] } } })).toEqual([
        expect.stringContaining('unknown operation "list"'),
      ]);
    });
    test("permissions with no auth block fail", async () => {
      expect(await check({ invoice: { permissions: { read: ["owner"] } } })).toEqual([
        expect.stringContaining("permissions in .apsorc need an auth block"),
      ]);
    });
    test("a grants entity anyone can write to fails", async () => {
      const grants = {
        name: "RolePermission",
        fields: [{ name: "role", type: "text" }, { name: "permission", type: "text" }],
      };
      expect(
        await check({ auth: JWT, invoice: { permissions: { read: ["owner"] } }, entities: [grants] })
      ).toEqual([expect.stringContaining("RolePermission.permissions must list roles")]);
    });
    test("permissions pass in Python and Go", async () => {
      for (const language of ["python", "go"] as TargetLanguage[])
        // eslint-disable-next-line no-await-in-loop -- each language is checked in turn
        expect(await check({ auth: JWT, invoice: { permissions: { read: ["owner"] } } }, language)).toEqual([]);
    });
  });

  describe("mcp", () => {
    test("R27 requires JWT sign-in only for operation maps with role lists", async () => {
      const invoice = { mcp: { read: true, delete: ["owner"] } };
      expect(await check({ invoice })).toEqual([expect.stringContaining("Invoice.mcp.delete: agent role lists need an auth block")]);
      expect(await check({ invoice, auth: JWT })).toEqual([]);
      expect(await check({ invoice: { mcp: { read: true } } })).toEqual([]);
      expect(await check({ invoice: { mcp: { read: false } }, auth: JWT })).toEqual([
        expect.stringContaining("Invoice.mcp.read must be true or a list of role names"),
      ]);
    });
    test("opted-in operations with sign-in pass", async () => {
      expect(await check({ auth: JWT, invoice: { mcp: ["read"] } })).toEqual([]);
      expect(await check({ auth: JWT, invoice: { mcp: true } })).toEqual([]);
    });
    test("an unknown operation fails", async () => {
      expect(await check({ auth: JWT, invoice: { mcp: ["list"] } })).toEqual([
        expect.stringContaining("Invoice.mcp must be true or a list of"),
      ]);
    });
    test("mcp with no auth block passes: the tools are served to service callers only", async () => {
      expect(await check({ invoice: { mcp: true } })).toEqual([]);
    });
    test("mcp passes in Python and Go, with or without sign-in", async () => {
      for (const language of ["python", "go"] as TargetLanguage[]) {
        // eslint-disable-next-line no-await-in-loop -- each language is checked in turn
        expect(await check({ auth: JWT, invoice: { mcp: true } }, language)).toEqual([]);
        // eslint-disable-next-line no-await-in-loop -- each language is checked in turn
        expect(await check({ invoice: { mcp: true } }, language)).toEqual([]);
      }
    });
  });

  describe("configuration", () => {
    test("[316.2] a GraphQL API type on a TypeScript schema reports no GraphQL error, as generate accepts it", async () => {
      const parsed = parseApsorcV2({
        version: 2,
        entities: [{ name: "Project", fields: [{ name: "title", type: "text" }] }],
        relationships: [],
      } as unknown as ApsorcType);
      const errors = await accessRuleErrors({ ...parsed, rootFolder: "src", apiType: "Graphql", language: "typescript" });
      expect(errors).toEqual([]);
    });

    test.each(["and", "or"])("TypeScript GraphQL reserves the direct scope field %s", async (field) => {
      const parsed = parseApsorcV2({
        version: 2,
        entities: [{ name: "Project", fields: [{ name: field, type: "text" }], scopeBy: field }],
        relationships: [],
      } as unknown as ApsorcType);
      const config = { ...parsed, rootFolder: "src", language: "typescript" as const, auth: JWT };
      await expect(accessRuleErrors({ ...config, apiType: "Graphql" })).resolves.toEqual([
        expect.stringContaining(`Project.scopeBy: GraphQL reserves filter name "${field}"`),
      ]);
      await expect(accessRuleErrors({ ...config, apiType: "Rest" })).resolves.toEqual([]);
    });

    test("TypeScript GraphQL uses the generated foreign key property for a nested scope", async () => {
      const parsed = parseApsorcV2({
        version: 2,
        entities: [
          { name: "Workspace", fields: [{ name: "tenantId", type: "text" }] },
          { name: "Project", fields: [{ name: "title", type: "text" }], scopeBy: "workspace.tenantId" },
        ],
        relationships: [{ from: "Project", to: "Workspace", type: "ManyToOne", joinColumnName: "and" }],
      } as unknown as ApsorcType);
      const config = { ...parsed, rootFolder: "src", apiType: "Graphql", language: "typescript" as const, auth: JWT };
      await expect(accessRuleErrors(config)).resolves.toEqual([]);
    });

    test("[318.24] apso schema validate and apso generate agree when top-level http is false", async () => {
      const parsed = parseApsorcV2({
        version: 2,
        entities: [
          { name: "Specie", fields: [{ name: "name", type: "text" }] },
          { name: "Species", fields: [{ name: "name", type: "text" }] },
        ],
        relationships: [],
      } as unknown as ApsorcType);
      // parseApsorc gives the top-level flag with the entities.
      const errors = await accessRuleErrors({ ...parsed, http: false, rootFolder: "src", apiType: "Graphql", language: "go" });
      // What apso generate checks: the same .apsorc with its top-level http flag.
      const config = {
        language: "go" as TargetLanguage,
        rootFolder: "src",
        apiType: "graphql",
        entities: parsed.entities,
        relationshipMap: parsed.relationshipMap,
        http: false,
      };
      expect(errors).toEqual(createGenerator(config).validateConfig(config).errors);
      expect(errors.filter((e) => e.includes("GraphQL name"))).toEqual([]);
      // With http on, the two entities collide, and validate says so too.
      const exposed = await accessRuleErrors({ ...parsed, rootFolder: "src", apiType: "Graphql", language: "go" });
      expect(exposed).toEqual([expect.stringContaining("GraphQL name")]);
    });
  });
});

describe("localSchemaCheck: what the CLI and the MCP validate_schema tool both run", () => {
  const cwd = process.cwd();
  afterEach(() => process.chdir(cwd));
  const inProject = (apsorc: object) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-validate-"));
    fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(apsorc));
    process.chdir(dir);
  };
  const task = { name: "Task", created_at: true, updated_at: true, fields: [{ name: "title", type: "text" }] };

  test("a clean schema passes", async () => {
    inProject({ version: 2, rootFolder: "src", apiType: "Rest", entities: [task], relationships: [] });
    const check = await localSchemaCheck();
    expect(check.errors).toEqual([]);
    expect(check.stats).toEqual({ entities: 1, fields: 1, relationships: 0 });
  });

  test("a lint error fails before parsing, with the lint report", async () => {
    inProject({
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      entities: [task],
      relationships: [{ from: "Task", to: "Project", type: "ManyToOne" }],
    });
    const check = await localSchemaCheck();
    expect(check.parsed).toBeUndefined();
    expect(check.errors).toEqual([expect.stringContaining("1 lint error(s)")]);
    expect(check.lintReport).toContain("RELATIONSHIP_MISSING_ENTITY");
  });
});

describe("apso schema validate --local on entities that share a table", () => {
  const cwd = process.cwd();
  let dir: string;
  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
    // oclif sets process.exitCode when the command fails; a leaked code makes the jest run exit 1.
    process.exitCode = undefined;
  });

  test("[295.1] apso schema validate --local fails on entities Member and member", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-validate-"));
    fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify({
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      entities: [
        { name: "Member", created_at: true, updated_at: true, fields: [{ name: "title", type: "text" }] },
        { name: "member", created_at: true, updated_at: true, fields: [{ name: "title", type: "text" }] },
      ],
      relationships: [],
    }));
    process.chdir(dir);
    const logged: string[] = [];
    jest.spyOn(SchemaValidate.prototype, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    jest.spyOn(console, "log").mockReturnValue();
    jest.spyOn(console, "error").mockReturnValue();
    await expect(SchemaValidate.run(["--local"])).rejects.toThrow();
    const output = logged.join("\n");
    expect(output).toContain("ENTITY_TABLE_COLLISION");
    expect(output).toContain('"Member"');
    expect(output).toContain('"member"');
  });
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

describe("apso schema validate --local on check expressions", () => {
  const cwd = process.cwd();
  let dir: string;
  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
    // oclif sets process.exitCode when the command fails; a leaked code makes the jest run exit 1.
    process.exitCode = undefined;
  });

  test("[328.3] apso schema validate --local fails when a check expression names a column the entity does not have", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-validate-"));
    fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(booking("finish_date >= start_date")));
    process.chdir(dir);
    const logged: string[] = [];
    jest.spyOn(SchemaValidate.prototype, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    jest.spyOn(console, "log").mockReturnValue();
    jest.spyOn(console, "error").mockReturnValue();
    await expect(SchemaValidate.run(["--local"])).rejects.toThrow();
    const output = logged.join("\n");
    expect(output).toContain("CHECK_UNKNOWN_COLUMN");
    expect(output).toContain("finish_date");
  });
});
// apsoai/cli#296
describe("apso schema validate on field shorthands", () => {
  const cwd = process.cwd();
  let dir: string;
  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  test("[296.11] min on a text field fails validate --local and parseApsorcV2", async () => {
    const apsorc = ticketApsorc([{ name: "title", type: "text", min: 1 }]);
    dir = ticketProject(apsorc);
    process.chdir(dir);
    const logged: string[] = [];
    jest.spyOn(SchemaValidate.prototype, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    jest.spyOn(console, "log").mockReturnValue();
    jest.spyOn(console, "error").mockReturnValue();
    await expect(SchemaValidate.run(["--local"])).rejects.toThrow();
    expect(logged.join("\n")).toContain("FIELD_SHORTHAND_TYPE");
    let thrown: unknown;
    try {
      parseApsorcV2(apsorc as unknown as ApsorcType);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ApsorcNamingError);
    expect(thrown).toMatchObject({ code: "FIELD_SHORTHAND_TYPE", entity: "Ticket" });
  });
});
