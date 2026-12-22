import { expect, describe, test, afterEach, jest } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Generate from "../../../src/commands/generate";
import { validateSchemaObject } from "../../../src/commands/mcp/serve";
import { parseApsorcV2, ApsorcType } from "../../../src/lib/apsorc-parser";
import { localSchemaCheck } from "../../../src/commands/schema/validate";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { GoGenerator, goCascadeInsertErrors } from "../../../src/lib/generators/go";
import { stripLockHeaderLine } from "../../../src/lib/utils/autogen-lock";
import { parseRelationships } from "../../../src/lib/utils/relationships";
import { planCrud, planNestedInserts } from "../../../src/lib/verify/crud-plan";
import { generateAll, generateAllFrom } from "../../helpers/generate-all";

// apsoai/cli#309: the opt-in "cascadeInsert" relationship key.

const ROOT = path.resolve(__dirname, "../../..");
const baseline: Record<string, string> = JSON.parse(
  fs.readFileSync(path.join(ROOT, "test/fixtures/cascade-insert-baseline.json")).toString()
);

const author = { name: "Author", created_at: true, updated_at: true, fields: [{ name: "name", type: "text" }] };
const book = { name: "Book", created_at: true, updated_at: true, fields: [{ name: "title", type: "text" }] };

const apsorc = (relationships: object[], extra: { author?: object; book?: object; rc?: object } = {}) => ({
  version: 2,
  rootFolder: "src",
  apiType: "Rest",
  entities: [
    { ...author, ...extra.author },
    { ...book, ...extra.book },
  ],
  relationships,
  ...extra.rc,
});

/** Every autogen file `apso generate` writes for these relationships, by path. */
const generated = async (relationships: object[], extra?: { author?: object; book?: object; rc?: object }) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "apso-309-")), ".apsorc");
  fs.writeFileSync(file, JSON.stringify(apsorc(relationships, extra)));
  return generateAll("typescript", file);
};

const flat = (s: string) => s.replace(/\s+/g, " ");

/** The errors TypeScriptGenerator.validateConfig gives for an .apsorc. */
const tsErrors = (rc: ReturnType<typeof apsorc>) => {
  const { entities, relationshipMap } = parseApsorcV2(rc as unknown as ApsorcType);
  const config = {
    language: "typescript" as const,
    rootFolder: "src",
    apiType: String((rc as { apiType?: string }).apiType ?? "Rest").toLowerCase(),
    entities,
    relationshipMap,
    http: (rc as { http?: boolean }).http,
    auth: (rc as { auth?: never }).auth,
  };
  return new TypeScriptGenerator(config).validateConfig(config).errors;
};

const M2O = { from: "Book", to: "Author", type: "ManyToOne", cascadeInsert: true, index: true };
const O2M = { from: "Author", to: "Book", type: "OneToMany", cascadeInsert: true, index: true };

const cwd = process.cwd();
const exitCode = process.exitCode;
afterEach(() => {
  process.chdir(cwd);
  process.exitCode = exitCode;
  jest.restoreAllMocks();
});

/** Runs `apso generate` in a new folder; resolves the error, or null. */
const runGenerate = async (rc: object, language: string) => {
  jest.spyOn(console, "log").mockReturnValue();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-309-"));
  process.chdir(dir);
  fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify({ ...rc, language }));
  const error = await Generate.run(["--skip-format", "--language", language]).then(
    () => null,
    (error_: unknown) => error_ as Error
  );
  return { error, dir };
};

describe("cascadeInsert on a TypeScript service", () => {
  test("[309.1] the smoke test plans a POST of Book with a nested Author and no authorId", () => {
    const { entities, relationshipMap } = parseApsorcV2(apsorc([M2O]) as unknown as ApsorcType);
    const plan = planCrud(entities, relationshipMap);
    expect(planNestedInserts(entities, relationshipMap, plan)).toEqual([
      expect.objectContaining({
        child: "Book",
        parent: "Author",
        property: "author",
        foreignKey: "authorId",
        payload: { title: expect.any(String), author: { name: expect.any(String) } },
        parents: [],
        parentParents: [],
      }),
    ]);
  });

  test("[309.1] the smoke test plans no nested POST without cascadeInsert", () => {
    const { entities, relationshipMap } = parseApsorcV2(
      apsorc([{ ...M2O, cascadeInsert: false }]) as unknown as ApsorcType
    );
    expect(planNestedInserts(entities, relationshipMap, planCrud(entities, relationshipMap))).toEqual([]);
  });

  test("[309.1] the nested POST gives unique fields values the planned rows do not have", () => {
    const { entities, relationshipMap } = parseApsorcV2(
      apsorc([M2O], {
        author: { fields: [{ name: "name", type: "text", unique: true }] },
        book: { fields: [{ name: "title", type: "text", unique: true }] },
      }) as unknown as ApsorcType
    );
    const plan = planCrud(entities, relationshipMap);
    const [nested] = planNestedInserts(entities, relationshipMap, plan);
    const planned = (name: string) => plan.order.find((p) => p.name === name)!.payload;
    expect(nested.payload.title).not.toEqual(planned("Book").title);
    expect((nested.payload.author as { name: string }).name).not.toEqual(planned("Author").name);
  });

  test("[309.2] carries cascadeInsert from a OneToMany declared on the parent side to the ManyToOne entity", async () => {
    const files = await generated([O2M]);
    const bookEntity = flat(files.get("Book/Book.entity.ts")!);
    expect(bookEntity).toContain('@ManyToOne(() => Author, author => author.books, { cascade: ["insert"] })');
    expect(files.get("Author/Author.entity.ts")).not.toContain("cascade");
    const dto = files.get("Book/dtos/Book.dto.ts")!;
    const create = dto.slice(dto.indexOf("export class BookCreate"), dto.indexOf("export class BookUpdate"));
    expect(flat(create)).toContain("author?: AuthorCreate;");
  });

  test("[309.2] keeps cascadeInsert when the relationship is declared from both sides, in either order", async () => {
    const plainM2O = { from: "Book", to: "Author", type: "ManyToOne", index: true };
    const plainO2M = { from: "Author", to: "Book", type: "OneToMany", index: true };
    for (const relationships of [
      [plainM2O, O2M],
      [O2M, plainM2O],
      [M2O, plainO2M],
      [plainO2M, M2O],
    ]) {
      // eslint-disable-next-line no-await-in-loop -- each order is checked in turn
      const files = await generated(relationships);
      expect(files.get("Book/Book.entity.ts")!.match(/cascade: \["insert"]/g)).toHaveLength(1);
      expect(files.get("Book/dtos/Book.dto.ts")).toContain("author?: AuthorCreate;");
      expect(files.get("Author/Author.entity.ts")).not.toContain("cascade");
    }
  });

  test.each([
    ["does not set cascadeInsert", {}],
    ["sets cascadeInsert false", { cascadeInsert: false }],
  ])("[309.3] generates the same entity and DTO as before when the relationship %s", async (_label, setting) => {
    const plain = { from: "Book", to: "Author", type: "ManyToOne", index: true };
    const files = await generated([{ ...plain, ...setting }]);
    expect(stripLockHeaderLine(files.get("Book/Book.entity.ts") ?? "")).toBe(baseline["Book.entity.ts"]);
    expect(stripLockHeaderLine(files.get("Book/dtos/Book.dto.ts") ?? "")).toBe(baseline["Book.dto.ts"]);
  });

  test("[309.4] [309.7] the create DTO validates the nested Author and needs authorId only when no author is sent", async () => {
    const files = await generated([M2O]);
    const dto = files.get("Book/dtos/Book.dto.ts")!;
    const create = flat(dto.slice(dto.indexOf("export class BookCreate"), dto.indexOf("export class BookUpdate")));
    expect(dto).toContain("import { AuthorCreate } from '../../Author/dtos/Author.dto';");
    expect(create).toContain(
      "@ApiPropertyOptional() @ValidateIf((o) => o.author == null) @IsNotEmpty() @IsNumber() authorId?: number;"
    );
    expect(create).toContain(
      "@ApiPropertyOptional({ type: () => AuthorCreate }) @ValidateIf((o) => o.author !== undefined) @IsObject() @ValidateNested() @Type(() => AuthorCreate) @NotWithForeignKey('authorId') author?: AuthorCreate;"
    );
  });

  test("[309.7] a null author is validated, so it cannot save over a sent authorId", async () => {
    const files = await generated([{ ...M2O, nullable: true }]);
    const dto = files.get("Book/dtos/Book.dto.ts")!;
    const create = flat(dto.slice(dto.indexOf("export class BookCreate"), dto.indexOf("export class BookUpdate")));
    // @IsOptional would skip every check of author: null, @IsObject included.
    expect(create).toContain("@ValidateIf((o) => o.author !== undefined) @IsObject()");
    expect(create).not.toMatch(/@IsOptional\(\) @IsObject\(\) @ValidateNested\(\)/);
  });

  test("[309.1] a tenant field the scope guard sets is not type-checked by the create route's ValidationPipe", async () => {
    const auth = { provider: "jwt", jwt: { issuer: "https://issuer.test" } } as never;
    const scopedBook = { scopeBy: "organizationId", fields: [{ name: "title", type: "text" }, { name: "organizationId", type: "integer" }] };
    /** The BookCreate class generated with sign-in configured. */
    const bookCreate = async (relationship: object) => {
      const { entities, relationshipMap } = parseApsorcV2(apsorc([relationship], { book: scopedBook }) as unknown as ApsorcType);
      const config = { language: "typescript" as const, rootFolder: ".", apiType: "rest", entities, relationshipMap, auth };
      const [dto] = await new TypeScriptGenerator(config).generateDto({
        entity: entities.find((e) => e.name === "Book")!,
        relationships: relationshipMap.Book,
        allEntities: entities,
        apiType: "rest",
        auth,
      });
      return flat(dto.content.slice(dto.content.indexOf("export class BookCreate"), dto.content.indexOf("export class BookUpdate")));
    };
    // The guard writes the caller's tenant claim, a string, before the pipe runs.
    expect(await bookCreate(M2O)).toMatch(
      /@ApiHideProperty\(\) @IsOptional\(\) (\/\/[^@]*)?@ValidateIf\(\(\) => false\) @IsNumber\(\) organizationId\?: number;/
    );
    // Without cascadeInsert there is no ValidationPipe, and the DTO is as before.
    expect(await bookCreate({ ...M2O, cascadeInsert: false })).not.toContain("ValidateIf");
  });

  test("[309.4] the create route checks the body against BookCreate even without a global ValidationPipe", async () => {
    const files = await generated([M2O]);
    const controller = flat(files.get("Book/Book.controller.ts")!);
    expect(controller).toContain(
      "@Body(new ValidationPipe({ whitelist: true, transform: true })) dto: BookCreate,"
    );
    expect(flat(files.get("Author/Author.controller.ts")!)).not.toContain("ValidationPipe");
  });

  test("[309.13] PATCH, PUT and bulk create drop the nested author before the save", async () => {
    const files = await generated([M2O]);
    const controller = flat(files.get("Book/Book.controller.ts")!);
    expect(controller).toContain('const NESTED_PARENTS = ["author"];');
    expect(controller).toContain("this.base.updateOneBase(req, withoutNested(dto) as unknown as Book)");
    expect(controller).toContain("this.base.replaceOneBase(req, withoutNested(dto) as unknown as Book)");
    expect(controller).toContain("bulk: dto.bulk.map((row) => withoutNested(row))");
  });

  test("[309.3] the controller has no nested parent code without cascadeInsert", async () => {
    const plain = { from: "Book", to: "Author", type: "ManyToOne", index: true };
    const files = await generated([plain]);
    const controller = files.get("Book/Book.controller.ts")!;
    expect(controller).not.toContain("ValidationPipe");
    expect(controller).not.toContain("withoutNested");
  });

  test("[309.13] the update DTO and the row schema have no nested Author", async () => {
    const files = await generated([M2O]);
    const dto = files.get("Book/dtos/Book.dto.ts")!;
    expect(dto.slice(dto.indexOf("export class BookUpdate"))).not.toContain("AuthorCreate");
  });

  test("[309.14] a nullable relationship keeps authorId optional", async () => {
    const files = await generated([{ ...M2O, nullable: true }]);
    const dto = files.get("Book/dtos/Book.dto.ts")!;
    const create = flat(dto.slice(dto.indexOf("export class BookCreate"), dto.indexOf("export class BookUpdate")));
    expect(create).toContain("@ApiPropertyOptional() @IsOptional() @IsNumber() authorId?: number;");
    expect(create).not.toContain("o.author == null");
    expect(create).toContain("author?: AuthorCreate;");
  });

  test("two relationships to one parent import its create DTO once", async () => {
    const files = await generated([M2O, { ...M2O, to_name: "editor", nullable: true }]);
    const dto = files.get("Book/dtos/Book.dto.ts")!;
    expect(dto.match(/import { AuthorCreate }/g)).toHaveLength(1);
    expect(dto).toContain("author?: AuthorCreate;");
    expect(dto).toContain("editor?: AuthorCreate;");
  });

  test("[309.8] combines cascadeInsert with an ON DELETE rule in one ManyToOne options object", async () => {
    const files = await generated([{ ...M2O, cascadeDelete: true }]);
    expect(flat(files.get("Book/Book.entity.ts")!)).toContain(
      '@ManyToOne(() => Author, author => author.books, { onDelete: "CASCADE", cascade: ["insert"] })'
    );
    expect(files.get("Book/Book.entity.ts")).not.toContain('"update"');
  });
});

describe("where cascadeInsert is refused", () => {
  test.each([
    ["Book ManyToOne Author", "Go GraphQL", M2O, "go", "GraphQL"],
    ["Author OneToMany Book", "Go GraphQL", O2M, "go", "GraphQL"],
  ])("[309.5] %s in a %s service fails generation before any file is written", async (...args) => {
    const [relationship, language, name] = args.slice(2) as [object, string, string];
    const { error, dir } = await runGenerate(apsorc([relationship], { rc: { apiType: "graphql" } }), language);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain("cascadeInsert");
    expect(error!.message).toContain(name);
    expect(fs.readdirSync(dir)).toEqual([".apsorc"]);
  });

  test("[309.5] the Go generator reports cascadeInsert on a GraphQL service", () => {
    const { entities, relationshipMap } = parseApsorcV2(apsorc([M2O]) as unknown as ApsorcType);
    const config = { language: "go" as const, rootFolder: ".", apiType: "graphql", entities, relationshipMap };
    expect(new GoGenerator(config).validateConfig(config).errors).toEqual([
      expect.stringMatching(/cascadeInsert.*graphql/),
    ]);
  });

  test.each(["ManyToMany", "OneToOne"])("[309.9] rejects cascadeInsert true on a %s relationship", async (type) => {
    const { error } = await runGenerate(apsorc([{ from: "Book", to: "Author", type, cascadeInsert: true }]), "typescript");
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain("cascadeInsert");
    expect(error!.message).toContain("only a ManyToOne or OneToMany takes");
  });

  test.each(["ManyToMany", "OneToOne"])("[309.9] accepts cascadeInsert false on a %s relationship", (type) => {
    expect(() =>
      parseRelationships([{ from: "Book", to: "Author", type, cascadeInsert: false } as never])
    ).not.toThrow();
  });

  const conditions: [string, ReturnType<typeof apsorc>, string][] = [
    ["Author sets scopeBy", apsorc([M2O], { author: { scopeBy: "organizationId", fields: [{ name: "name", type: "text" }, { name: "organizationId", type: "integer" }] } }), "scopeBy"],
    ["Author sets permissions", apsorc([M2O], { author: { permissions: { create: ["admin"] } } }), "permissions"],
    ["Author sets http false", apsorc([M2O], { author: { http: false } }), "http"],
    ["the top-level http is false", apsorc([M2O], { rc: { http: false } }), "http"],
    [
      "Author is a Better Auth entity",
      apsorc([M2O], { rc: { auth: { provider: "better-auth", url: "https://app.example.com/api/auth", userEntity: "Author" } } }),
      "auth entity",
    ],
    [
      "Author has a foreign key to a tenant-scoped Project",
      apsorc([M2O, { from: "Author", to: "Project", type: "ManyToOne", nullable: true }], {
        rc: {
          entities: [
            author,
            book,
            { name: "Project", fields: [{ name: "title", type: "text" }, { name: "workspaceId", type: "integer" }], scopeBy: "workspaceId" },
          ],
        },
      }),
      "foreign key to Project",
    ],
    ["the .apsorc sets apiType graphql", apsorc([M2O], { rc: { apiType: "Graphql" } }), "graphql"],
    ["the relationship is Author ManyToOne Author", apsorc([{ from: "Author", to: "Author", type: "ManyToOne", to_name: "mentor", nullable: true, cascadeInsert: true }]), "itself"],
    ["Author ManyToOne Book also sets cascadeInsert", apsorc([M2O, { from: "Author", to: "Book", type: "ManyToOne", to_name: "favorite", nullable: true, cascadeInsert: true }]), "cycle"],
  ];

  test.each(conditions)("[309.12] refuses cascadeInsert when %s", (_label, rc, reason) => {
    const errors = tsErrors(rc).filter((e) => e.includes("cascadeInsert"));
    expect(errors).toEqual([expect.stringContaining(reason)]);
  });

  test.each(conditions)("[309.12] MCP validate_schema reports the same error when %s", (_label, rc, reason) => {
    expect(validateSchemaObject(rc as never).filter((e) => e.includes("cascadeInsert"))).toEqual([
      expect.stringContaining(reason),
    ]);
  });

  test("[309.12] apso generate exits with the error", async () => {
    const { error } = await runGenerate(conditions[2][1], "typescript");
    expect(error!.message).toContain("cascadeInsert");
    expect(error!.message).toContain("http");
  });

  test("[309.12] apso schema validate reads the top-level http false", async () => {
    // The path apso schema validate and MCP validate_schema (file mode) take.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-309-"));
    fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(apsorc([M2O], { rc: { http: false } })));
    process.chdir(dir);
    const { errors } = await localSchemaCheck();
    expect(errors.filter((e) => e.includes("cascadeInsert"))).toEqual([expect.stringContaining("http")]);
  });

  test("[309.5] MCP validate_schema reports the Go GraphQL error", () => {
    expect(validateSchemaObject({ ...apsorc([M2O]), language: "go", apiType: "graphql" } as never)).toEqual([
      expect.stringMatching(/cascadeInsert.*graphql/),
    ]);
  });

  test("[309.9] MCP validate_schema reports cascadeInsert on a OneToOne", () => {
    expect(
      validateSchemaObject(apsorc([{ from: "Book", to: "Author", type: "OneToOne", cascadeInsert: true }]) as never)
    ).toEqual([expect.stringContaining("only a ManyToOne or OneToMany takes")]);
  });

  test("a plain cascadeInsert schema passes", () => {
    expect(tsErrors(apsorc([M2O]))).toEqual([]);
    expect(validateSchemaObject(apsorc([M2O]) as never)).toEqual([]);
  });
});

const go = (relationships: object[]) =>
  generateAllFrom("go", apsorc(relationships) as unknown as ApsorcType);

describe("cascadeInsert on a Go service", () => {
  test.each([[M2O], [O2M]])("[311.1] Go generates a typed nested parent for either declaration", async (relationship) => {
    const files = await go([relationship]);
    const dto = files.get("dto/book.go")!;
    expect(dto).toMatch(/Author \*AuthorCreate/);
    expect(dto).toContain('validate:"required_without=Author,excluded_with=Author"');
    expect(dto.slice(dto.indexOf("type BookUpdate"))).not.toContain("*AuthorCreate");
    expect(files.get("services/book.go")).toContain('setNestedParentKey(ctx, s.db, &item, "Author", parent)');
  });

  test("[311.2] disabled cascadeInsert leaves Go files unchanged", async () => {
    const plain = { from: "Book", to: "Author", type: "ManyToOne", index: true };
    const without = await go([plain]);
    expect(await go([{ ...plain, cascadeInsert: false }])).toEqual(without);
    expect(without.get("dto/book.go")).not.toContain("*AuthorCreate");
    expect(without.has("services/cascade.go")).toBe(false);
  });

  test("[311.3] nested parents use the normal binding rules", async () => {
    const files = await go([M2O]);
    expect(files.get("dto/author.go")).toContain('json:"name,omitempty" validate:"required"');
    expect(files.get("handlers/book.go")).toContain("c.ShouldBindJSON(&input)");
    expect(files.get("handlers/book.go")).toContain("h.validate.Struct(input)");
  });

  test("[311.4] parent and child are insert-only in one transaction", async () => {
    const files = await go([M2O]);
    const service = files.get("services/book.go")!;
    expect(service).toContain("Transaction(func(tx *gorm.DB) error");
    expect(service).toContain("NewBookService(tx).insert(ctx, input)");
    expect(service).toContain("NewAuthorService(s.db).insert(ctx, input.Author)");
    for (const file of [service, files.get("services/author.go")!])
      expect(file).toContain("Omit(clause.Associations).Create(&item)");
  });

  test.each(["authorId", "author.workspaceId"])("[311.5] Go refuses a cascade edge that carries scopeBy %s", async (scopeBy) => {
    const rc = apsorc([M2O], {
      book: { scopeBy },
      author: { fields: [...author.fields, { name: "workspaceId", type: "integer" }] },
      rc: { auth: { provider: "jwt", jwt: { issuer: "https://issuer.example.test" } } }
    });
    const { error } = await runGenerate(rc, "go");
    expect(error?.message).toContain('"authorId" carries scopeBy');
    expect(validateSchemaObject({ ...rc, language: "go" } as never)).toEqual([
      expect.stringContaining('"authorId" carries scopeBy'),
    ]);
  });

  test("Go checks auth for cascade validation only when a relationship uses it", () => {
    const { entities, relationshipMap } = parseApsorcV2(apsorc([M2O]) as unknown as ApsorcType);
    const auth = { provider: "removed-provider" } as never;
    expect(goCascadeInsertErrors(entities, {}, "rest", true, auth)).toEqual([]);
    expect(goCascadeInsertErrors(entities, relationshipMap, "rest", true, auth)).toEqual([
      expect.stringMatching(/provider/i),
    ]);
  });

  test("[311.6] the Go MCP create schema offers a nested parent or its foreign key", async () => {
    const schema = apsorc([M2O], { book: { mcp: true } }) as unknown as ApsorcType;
    const files = await generateAllFrom("go", schema);
    const mcp = files.get("routes/mcp.go")!;
    const create = mcp.slice(mcp.indexOf('Name:        "create_book"'));
    const raw = /InputSchema: json\.RawMessage\((.*)\),/.exec(create)![1];
    const body = JSON.parse(JSON.parse(raw)).properties.body;
    expect(body.properties.author).toEqual({ type: "object", properties: { name: { type: "string" } }, required: ["name"] });
    expect(body.allOf).toEqual([{ oneOf: [{ required: ["authorId"] }, { required: ["author"] }] }]);
  });
});

describe("cascadeInsert documentation", () => {
  test("[309.10] documents cascadeInsert as opt-in in the schema and the MCP key table", () => {
    const schema = JSON.parse(fs.readFileSync(path.join(ROOT, "apsorc.schema.json")).toString());
    const findKey = (node: unknown): Record<string, unknown> | undefined => {
      if (!node || typeof node !== "object") return undefined;
      const props = (node as { properties?: Record<string, unknown> }).properties;
      if (props?.cascadeInsert && props.cascadeDelete) return props.cascadeInsert as Record<string, unknown>;
      for (const child of Object.values(node)) {
        const found = findKey(child);
        if (found) return found;
      }
      return undefined;
    };
    const key = findKey(schema)!;
    expect(key.type).toBe("boolean");
    expect(key.default).toBe(false);
    expect(key.description).toContain("guards do not run for the nested parent");
    const serve = fs.readFileSync(path.join(ROOT, "src/commands/mcp/serve.ts"), "utf8");
    const row = serve.split("\n").find((line) => line.startsWith("| cascadeInsert |"));
    expect(row).toContain("TypeScript, Python and Go REST");
  });
});

const python = (relationships: object[]) =>
  generateAllFrom("python", apsorc(relationships) as unknown as ApsorcType);

describe("cascadeInsert on a Python service", () => {
  test.each([[M2O], [O2M]])("[310.1] Python generates a nested create for either declaration", async (relationship) => {
    const { error, dir } = await runGenerate(apsorc([relationship]), "python");
    expect(error).toBeNull();
    const output = path.join(dir, "src", "autogen");
    const model = fs.readFileSync(path.join(output, "models/book.py"), "utf8");
    const service = fs.readFileSync(path.join(output, "services/book.py"), "utf8");
    expect(model).toContain('cascade="save-update"');
    expect(service).toContain("AuthorService(self.db, self.auth)._new_row(data.author)");
    expect(service).toContain("items = [await self._new_row(item) for item in data]");
    expect(service).toContain("self.db.add(item)\n        await self._commit()");
  });

  test("[310.2] disabled cascadeInsert leaves Python files unchanged", async () => {
    const plain = { from: "Book", to: "Author", type: "ManyToOne", index: true };
    const without = await python([plain]);
    expect(await python([{ ...plain, cascadeInsert: false }])).toEqual(without);
    expect(without.get("models/book.py")).not.toContain('cascade="save-update"');
    expect(without.get("services/book.py")).not.toContain("_new_row");
  });

  test("[310.3] only create accepts the parent's normal request schema", async () => {
    const files = await python([M2O]);
    const schema = files.get("schemas/book.py")!;
    expect(schema).toContain("author: Optional[AuthorCreate] = None");
    expect(schema).toContain('{"authorId", "author"} <= self.model_fields_set');
    expect(schema).toContain("if self.authorId is None and self.author is None:");
    expect(schema).toContain("class BookReplace(BookCreateFields):");
    expect(files.get("schemas/author.py")).toContain("name: str");
  });

  test("[310.4] a nested parent is a pending insert in the same transaction", async () => {
    const files = await python([M2O]);
    const parent = files.get("services/author.py")!;
    const buildRow = parent.slice(parent.indexOf("async def _new_row"), parent.indexOf("async def create_one"));
    expect(buildRow).toContain("item = Author(**payload)");
    expect(buildRow).not.toMatch(/\.commit|\.merge|\.get_one/);
    const book = files.get("services/book.py")!;
    expect(book).toContain("await self.db.rollback()");
    expect(book).not.toContain(".merge(");
  });

  test.each(["authorId", "author.workspaceId"])("[310.5] Python refuses a cascade edge that carries scopeBy %s", async (scopeBy) => {
    const rc = apsorc([M2O], {
      book: { scopeBy },
      author: { fields: [...author.fields, { name: "workspaceId", type: "integer" }] },
      rc: { auth: { provider: "jwt", jwt: { issuer: "https://issuer.example.test" } } }
    });
    const { error } = await runGenerate(rc, "python");
    expect(error?.message).toContain('"authorId" carries scopeBy');
    expect(validateSchemaObject({ ...rc, language: "python" } as never)).toEqual([
      expect.stringContaining('"authorId" carries scopeBy'),
    ]);
  });

  test("[310.6] MCP schema validation permits the Python REST variant and rejects GraphQL", () => {
    const rc = { ...apsorc([M2O]), language: "python" };
    expect(validateSchemaObject(rc)).toEqual([]);
    expect(validateSchemaObject({ ...rc, apiType: "graphql" })).toEqual([
      expect.stringContaining("The GraphQL templates do not take a nested Author"),
    ]);
  });
});


const cascadeGraph = (edges: [string, string][]) =>
  apsorc(edges.map(([from, to]) => ({
    from, to, type: "ManyToOne", cascadeInsert: true, nullable: true,
  })), {
    rc: {
      entities: [...new Set(edges.flat())].map((name) => ({
        name, fields: [{ name: "label", type: "text" }],
      })),
    },
  });

describe("cascadeInsert graph validation", () => {
  test("[341.1] generate rejects a three-entity cycle", async () => {
    const { error } = await runGenerate(
      cascadeGraph([["Author", "Book"], ["Book", "Chapter"], ["Chapter", "Author"]]),
      "typescript"
    );
    expect(error?.message).toMatch(/Author -> Book -> Chapter -> Author.*Remove "cascadeInsert"/s);
  });

  test("[341.2] reports a four-entity cycle once", () => {
    const errors = tsErrors(
      cascadeGraph([["Book", "Chapter"], ["Chapter", "Draft"], ["Draft", "Author"], ["Author", "Book"]])
    );
    expect(errors).toEqual([
      expect.stringContaining("Author -> Book -> Chapter -> Draft -> Author"),
    ]);
  });

  test("[341.3] rejects a scoped child with a cascadeInsert primary relationship", async () => {
    const rc = apsorc([
      { ...M2O, primary: true, cascadeInsert: false },
      O2M,
    ], { book: { scopeBy: "tenantId", fields: [{ name: "tenantId", type: "text" }] } });
    const { error } = await runGenerate(rc, "typescript");
    expect(error?.message).toMatch(/Book.*Author.*primary.*scopeBy.*Remove "cascadeInsert"/s);
  });

  test("[341.4] accepts three cascadeInsert relationships without a cycle", async () => {
    const { error } = await runGenerate(
      cascadeGraph([["Author", "Book"], ["Book", "Chapter"], ["Chapter", "Draft"]]),
      "typescript"
    );
    expect(error).toBeNull();
  });
});
