import { expect, describe, test, beforeAll } from "@jest/globals";
import { BIGINT_PATTERN, PythonGenerator } from "../../../src/lib/generators/python";
import * as path from "path";
import { GeneratorConfig, Entity, Relationship } from "../../../src/lib/types";
import { generateAll, generateAllFrom } from "../../helpers/generate-all";
import * as fs from "fs";
import * as os from "os";
import { spawnSync } from "child_process";
import { parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { schemaModel, tableName } from "../../../src/lib/ddl";
import { pointerFirst, workspaceApsorc } from "../../helpers/pointer-and-back-reference";

// Helper to create generator config
function createConfig(entities: Entity[], relationshipMap: { [key: string]: Relationship[] } = {}): GeneratorConfig {
  return {
    rootFolder: "/tmp/python-test-output",
    entities,
    relationshipMap,
    apiType: "rest",
    language: "python",
  };
}

// Helper to find content in generated files
function findFileContent(files: { path: string; content: string }[], filename: string): string | undefined {
  const file = files.find(f => f.path.includes(filename));
  return file?.content;
}

// Model and schema files for one "Email" entity with these fields.
async function renderEmail(fields: Entity["fields"]) {
  const generator = new PythonGenerator(createConfig([]));
  const entity: Entity = { name: "Email", fields };
  const options = { entity, relationships: [], allEntities: [entity], apiType: "rest" };
  return {
    model: findFileContent(await generator.generateEntity(options), "email.py")!,
    schema: findFileContent(await generator.generateDto(options), "email.py")!,
  };
}

describe("PythonGenerator", () => {
  let generator: PythonGenerator;

  beforeAll(() => {
    const config = createConfig([]);
    generator = new PythonGenerator(config);
  });

  describe("datetime type support", () => {
    test("generates DateTime column for datetime field", async () => {
      const entity: Entity = {
        name: "Event",
        fields: [
          { name: "title", type: "text", nullable: false },
          { name: "startTime", type: "datetime" as any, nullable: false },
          { name: "endTime", type: "datetime" as any, nullable: true },
        ],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const modelContent = findFileContent(files, "event.py");
      expect(modelContent).toBeDefined();
      expect(modelContent).toContain("DateTime");
      expect(modelContent).toContain("startTime: Mapped[datetime]");
      expect(modelContent).toContain("endTime: Mapped[Optional[datetime]]");
    });

    test("generates datetime type in Pydantic schema", async () => {
      const entity: Entity = {
        name: "Event",
        fields: [
          { name: "startTime", type: "datetime" as any, nullable: false },
        ],
      };

      const files = await generator.generateDto({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const schemaContent = findFileContent(files, "schemas");
      expect(schemaContent).toBeDefined();
      expect(schemaContent).toContain("datetime");
    });
  });

  test("refuses a second foreign key on a column instead of dropping it", () => {
    const config = createConfig([
      { name: "Patient", fields: [] },
      { name: "Vital", fields: [{ name: "patient_id", type: "integer" }], foreignKeys: [{ name: "vital_patient_fk2", column: "patient_id", to: "Patient" }] },
    ]);
    expect(generator.validateConfig(config).errors).toEqual([
      expect.stringContaining('Vital sets "foreignKeys". The Python generator'),
    ]);
  });

  test("refuses a generated column instead of declaring a plain one", () => {
    const config = createConfig([{ name: "Line", fields: [{ name: "total", type: "integer", generated: "quantity * 2" }] }]);
    expect(generator.validateConfig(config).errors).toEqual([
      expect.stringContaining('Line.total sets "generated". The Python generator'),
    ]);
  });

  // apsoai/cli#241
  test("refuses joinColumnName on a foreign key instead of building another column", () => {
    const config = createConfig(
      [{ name: "Patient" }, { name: "Enrollment" }],
      { Enrollment: [{ name: "Patient", type: "ManyToOne", joinColumnName: "patient_id" }] }
    );
    expect(generator.validateConfig(config).errors).toEqual([
      expect.stringContaining('Enrollment ManyToOne Patient sets "joinColumnName": "patient_id". The Python generator'),
    ]);
  });

  // apsoai/cli#243
  test("timestampType timestamptz gives created_at and updated_at a time zone", async () => {
    const entity: Entity = { name: "Zoned", created_at: true, updated_at: true, timestampType: "timestamptz" };
    const files = await generator.generateEntity({ entity, relationships: [], allEntities: [entity], apiType: "rest" });
    const content = files.find((f) => f.path.includes("models"))!.content;
    expect(content).toContain("created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False");
    expect(content).toContain("updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False");
  });

  describe("table name override (cli#107)", () => {
    test("honors an explicit per-entity table override", async () => {
      const entity: Entity = {
        name: "Order",
        table: "order_record",
        fields: [{ name: "total", type: "integer", nullable: false }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const modelContent = findFileContent(files, "order.py");
      expect(modelContent).toBeDefined();
      expect(modelContent).toContain('__tablename__ = "order_record"');
      // must NOT fall back to the reserved-word snake_case name
      expect(modelContent).not.toContain('__tablename__ = "order"');
    });

    test("falls back to snake_case of the name when no override is set", async () => {
      const entity: Entity = {
        name: "Order",
        fields: [{ name: "total", type: "integer", nullable: false }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const modelContent = findFileContent(files, "order.py");
      expect(modelContent).toContain('__tablename__ = "order"');
    });
  });

  describe("default value handling", () => {
    test("string defaults render without HTML encoding", async () => {
      const entity: Entity = {
        name: "Task",
        fields: [
          { name: "status", type: "text", nullable: true, default: "pending" },
        ],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const modelContent = findFileContent(files, "task.py");
      expect(modelContent).toBeDefined();
      // Should be "pending" not &quot;pending&quot;
      // A server default, as the DDL writer declares it.
      expect(modelContent).toContain(`server_default=text("'pending'")`);
      expect(modelContent).not.toContain("&quot;");
    });

    test("integer defaults render correctly", async () => {
      const entity: Entity = {
        name: "Counter",
        fields: [
          { name: "count", type: "integer", nullable: true, default: "0" },
        ],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const modelContent = findFileContent(files, "counter.py");
      expect(modelContent).toBeDefined();
      expect(modelContent).toContain(`server_default=text("'0'")`);
    });

    test("boolean defaults render as True/False", async () => {
      const entity: Entity = {
        name: "Setting",
        fields: [
          { name: "isActive", type: "boolean", nullable: true, default: "true" },
          { name: "isArchived", type: "boolean", nullable: true, default: "false" },
        ],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const modelContent = findFileContent(files, "setting.py");
      expect(modelContent).toBeDefined();
      expect(modelContent).toContain('server_default=text("true")');
      expect(modelContent).toContain('server_default=text("false")');
    });

    test("optional fields without defaults do not generate default=null", async () => {
      const entity: Entity = {
        name: "Item",
        fields: [
          { name: "description", type: "text", nullable: true },
          { name: "quantity", type: "integer", nullable: true },
        ],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const modelContent = findFileContent(files, "item.py");
      expect(modelContent).toBeDefined();
      // Should NOT contain default=null (JavaScript null)
      expect(modelContent).not.toContain("default=null");
      // Fields without defaults should just have nullable=True
      expect(modelContent).toContain("nullable=True");
    });
  });

  describe("primary key handling", () => {
    test("generates primary key with autoincrement for serial type", async () => {
      const entity: Entity = {
        name: "User",
        primaryKeyType: "serial",
        fields: [
          { name: "email", type: "text", nullable: false },
        ],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const modelContent = findFileContent(files, "user.py");
      expect(modelContent).toBeDefined();
      expect(modelContent).toContain("primary_key=True");
      expect(modelContent).toContain("autoincrement=True");
    });

    test("generates UUID primary key correctly", async () => {
      const entity: Entity = {
        name: "Document",
        primaryKeyType: "uuid",
        fields: [
          { name: "title", type: "text", nullable: false },
        ],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const modelContent = findFileContent(files, "document.py");
      expect(modelContent).toBeDefined();
      expect(modelContent).toContain("PGUUID(as_uuid=True)");
      expect(modelContent).toContain("primary_key=True");
    });
  });

  describe("relationship generation", () => {
    test("generates OneToMany relationship", async () => {
      const parentEntity: Entity = {
        name: "Author",
        fields: [{ name: "name", type: "text", nullable: false }],
      };

      const childEntity: Entity = {
        name: "Book",
        fields: [{ name: "title", type: "text", nullable: false }],
      };

      const relationships: Relationship[] = [
        {
          type: "OneToMany",
          name: "Book",
          referenceName: "books",
          biDirectional: true,
          inverseReferenceName: "author",
        },
      ];

      const files = await generator.generateEntity({
        entity: parentEntity,
        relationships,
        allEntities: [parentEntity, childEntity],
        apiType: "rest",
      });

      const modelContent = findFileContent(files, "author.py");
      expect(modelContent).toBeDefined();
      expect(modelContent).toContain("relationship(");
      expect(modelContent).toContain("back_populates");
    });

    test("generates ManyToOne relationship with FK column", async () => {
      const parentEntity: Entity = {
        name: "Author",
        fields: [{ name: "name", type: "text", nullable: false }],
      };

      const childEntity: Entity = {
        name: "Book",
        fields: [{ name: "title", type: "text", nullable: false }],
      };

      const relationships: Relationship[] = [
        {
          type: "ManyToOne",
          name: "Author",
          referenceName: "author",
          biDirectional: true,
          inverseReferenceName: "books",
        },
      ];

      const files = await generator.generateEntity({
        entity: childEntity,
        relationships,
        allEntities: [parentEntity, childEntity],
        apiType: "rest",
      });

      const modelContent = findFileContent(files, "book.py");
      expect(modelContent).toBeDefined();
      expect(modelContent).toContain("ForeignKey(");
      expect(modelContent).toContain("relationship(");
    });

    test("ManyToOne FK names the parent's real table (override, multi-word)", async () => {
      const order: Entity = { name: "Order", table: "order_record", fields: [] };
      const profile: Entity = { name: "UserProfile", fields: [] };
      const item: Entity = { name: "LineItem", fields: [] };
      const relationships: Relationship[] = [
        { type: "ManyToOne", name: "Order", referenceName: "Order" },
        { type: "ManyToOne", name: "UserProfile", referenceName: "UserProfile" },
      ];

      const files = await generator.generateEntity({
        entity: item,
        relationships,
        allEntities: [order, profile, item],
        apiType: "rest",
      });

      const modelContent = findFileContent(files, "lineitem.py");
      expect(modelContent).toContain('ForeignKey("order_record.id", name="FK_');
      expect(modelContent).toContain('ForeignKey("user_profile.id", name="FK_');
    });
  });

  describe("array fields match the DDL writer", () => {
    test("text[] by default and the elementType's type otherwise", async () => {
      const { model, schema } = await renderEmail([
        { name: "to", type: "array" },
        { name: "ids", type: "array", elementType: "integer", nullable: true },
        { name: "flags", type: "array", elementType: "boolean" },
      ]);
      expect(model).toContain("ARRAY(Text)");
      expect(model).not.toContain("ARRAY(String)");
      expect(model).toContain("ids: Mapped[Optional[List[int]]]");
      expect(model).toContain("ARRAY(Integer)");
      expect(model).toContain("ARRAY(Boolean)");
      expect(schema).toContain("List[int]");
      expect(schema).toContain("List[bool]");
    });

    test("the old arrayType key still works", async () => {
      const { model } = await renderEmail([
        { name: "ids", type: "array", arrayType: "integer" } as any,
      ]);
      expect(model).toContain("ARRAY(Integer)");
    });

    test("an elementType with no SQLAlchemy mapping is refused", async () => {
      await expect(
        renderEmail([{ name: "x", type: "array", elementType: "text); DROP" }])
      ).rejects.toThrow(/invalid elementType/);
    });
  });

  describe("OneToOne", () => {
    const workspace: Entity = { name: "Workspace", fields: [{ name: "name", type: "text" }] };
    const setting: Entity = {
      name: "Setting",
      fields: [{ name: "tz", type: "text" }],
      uniques: [{ fields: ["workspaceId", "tz"] }],
    };

    test("the owning side gets a UNIQUE workspaceId FK, like the DDL", async () => {
      const files = await generator.generateEntity({
        entity: setting,
        relationships: [
          { type: "OneToOne", name: "Workspace", join: true, referenceName: "Workspace", biDirectional: true, inverseReferenceName: "Setting" },
        ],
        allEntities: [workspace, setting],
        apiType: "rest",
      });
      const model = findFileContent(files, "setting.py")!;
      expect(model).toContain("workspaceId: Mapped[Optional[int]] = mapped_column(");
      expect(model).toMatch(
        /ForeignKey\("workspace.id", name="FK_\w+", ondelete="CASCADE", onupdate="NO ACTION"\)/
      );
      // UNIQUE as the DDL names it: REL_ for the one-to-one key.
      expect(model).toMatch(/UniqueConstraint\("workspaceId", name="REL_\w+"\)/);
      expect(model).toMatch(/UniqueConstraint\("workspaceId", "tz", name="UQ_\w+"\)/);
      expect(model).toContain('back_populates="setting"');
      // delete-orphan is not allowed on the many-to-one direction.
      expect(model).not.toContain("delete-orphan");
    });

    test("the inverse side is a scalar relationship with no column", async () => {
      const files = await generator.generateEntity({
        entity: workspace,
        relationships: [
          { type: "OneToOne", name: "Setting", join: false, referenceName: "Setting", biDirectional: true, inverseReferenceName: "Workspace" },
        ],
        allEntities: [workspace, setting],
        apiType: "rest",
      });
      const model = findFileContent(files, "workspace.py")!;
      expect(model).toContain("uselist=False");
      expect(model).toContain('back_populates="workspace"');
      expect(model).not.toContain("settingId");
    });
  });

  describe("validation", () => {
    test("datetime is in supported types", () => {
      const config = createConfig([
        {
          name: "TestEntity",
          fields: [{ name: "createdAt", type: "datetime" as any }],
        },
      ]);

      const result = generator.validateConfig(config);
      // datetime should not produce a warning about unsupported type
      expect(result.warnings.some(w => w.includes("datetime") && w.includes("not be fully supported"))).toBe(false);
    });

    test("unsupported type is refused", () => {
      const config = createConfig([
        {
          name: "TestEntity",
          fields: [{ name: "data", type: "bytea" as any }],
        },
      ]);

      const result = generator.validateConfig(config);
      expect(result.errors.some(e => e.includes('does not support field type "bytea"'))).toBe(true);
    });
  });

  describe("PostgREST/Supabase dialect (parity with TS #36/#56-#60)", () => {
    test("query utils emit both dialect parsers and detection", async () => {
      const files = await generator.generateQueryUtils([], "rest");
      const query = findFileContent(files, "query.py");
      expect(query).toBeDefined();

      // Both parser paths + the unified entrypoint exist.
      expect(query).toContain("def parse_nestjsx_params");
      expect(query).toContain("def parse_postgrest_params");
      expect(query).toContain("def detect_dialect");
      expect(query).toContain("def parse_query_params");
      // Unified entrypoint takes the X-Crud-Dialect header.
      expect(query).toContain("def parse_query_params(params: Any, dialect_header");
    });

    test("dialect detection mirrors dialect.ts key sets", async () => {
      const files = await generator.generateQueryUtils([], "rest");
      const query = findFileContent(files, "query.py")!;

      // nestjsx-only, postgrest-only, neutral key sets.
      expect(query).toContain('_NESTJSX_KEYS = frozenset(["fields", "filter", "or", "join", "sort", "s", "per_page"])');
      expect(query).toContain('_POSTGREST_KEYS = frozenset(["select", "order"])');
      expect(query).toContain('_NEUTRAL_KEYS = frozenset(["limit", "offset", "page", "cache"])');
      // Header wins; invalid header is a parse error (=> 400 in the router).
      expect(query).toContain("Invalid X-Crud-Dialect header");
      // Both families present => refuse to guess.
      expect(query).toContain("Ambiguous query:");
    });

    test("postgrest operator mapping matches the TS core", async () => {
      const files = await generator.generateQueryUtils([], "rest");
      const query = findFileContent(files, "query.py")!;

      // Core operator map (eq/neq/gt/gte/lt/lte/like/ilike/in).
      expect(query).toContain('"eq": "$eq"');
      expect(query).toContain('"neq": "$ne"');
      expect(query).toContain('"gte": "$gte"');
      expect(query).toContain('"like": "$like"');
      expect(query).toContain('"ilike": "$ilike"');
      expect(query).toContain('"in": "$in"');
      // not.<op> negation map.
      expect(query).toContain("_PG_NOT_MAP");
      // is.null / is.true handling.
      expect(query).toContain('if op == "is"');
      // * -> % wildcard for like/ilike.
      expect(query).toContain('rest.replace("*", "%")');
    });

    test("or=()/and=() groups and order/nulls are parsed", async () => {
      const files = await generator.generateQueryUtils([], "rest");
      const query = findFileContent(files, "query.py")!;

      expect(query).toContain("def _parse_pg_logical");
      expect(query).toContain("def _parse_pg_order");
      expect(query).toContain('"NULLS FIRST"');
      expect(query).toContain('"NULLS LAST"');
      // select alias rename (#57).
      expect(query).toContain("field_aliases");
    });

    test("deferred operators (cs/cd/ov/fts) are rejected, not silently accepted", async () => {
      const files = await generator.generateQueryUtils([], "rest");
      const query = findFileContent(files, "query.py")!;

      expect(query).toContain("_PG_DEFERRED_OPS");
      expect(query).toContain('"cs"');
      expect(query).toContain('"fts"');
      expect(query).toContain("is not supported yet");
    });

    test("bare-array pagination (#58) and unknown-column 400 (#60)", async () => {
      const files = await generator.generateQueryUtils([], "rest");
      const query = findFileContent(files, "query.py")!;

      // PostgREST path returns a bare list; nestjsx keeps the envelope.
      expect(query).toContain("async def get_many_list");
      expect(query).toContain("async def get_many");
      // Unknown column => QueryParseError (mapped to 400 in the router).
      expect(query).toContain("Unknown column '");
      expect(query).toContain("class QueryParseError");
    });

    test("router detects dialect and shapes the response", async () => {
      const widget: Entity = { name: "Widget", fields: [{ name: "title", type: "text" }] };
      const files = await generator.generateController({
        entity: widget,
        relationships: [],
        relationshipMap: {},
        allEntities: [widget],
        apiType: "rest",
      });
      const router = findFileContent(files, "widget.py");
      expect(router).toBeDefined();

      // Reads the header, passes it to the parser.
      expect(router).toContain('alias="X-Crud-Dialect"');
      expect(router).toContain("parse_query_params(request.query_params, x_crud_dialect)");
      // postgrest branch returns a bare JSON array; nestjsx keeps the envelope.
      expect(router).toContain('if options.dialect == "postgrest"');
      expect(router).toContain("get_many_list");
      expect(router).toContain("JSONResponse");
      expect(router).toContain("WidgetList(");
      // Parse errors => 400.
      expect(router).toContain("HTTP_400_BAD_REQUEST");
      expect(router).toContain("QueryParseError");
    });

    test("service exposes both envelope and bare-list retrieval", async () => {
      const widget: Entity = { name: "Widget", fields: [{ name: "title", type: "text" }] };
      const files = await generator.generateService({
        entity: widget,
        relationships: [],
        relationshipMap: {},
        allEntities: [widget],
        apiType: "rest",
      });
      const service = findFileContent(files, "widget.py");
      expect(service).toBeDefined();
      expect(service).toContain("async def get_many(");
      expect(service).toContain("async def get_many_list(");
    });

    test("nestjsx parser surface is preserved (byte-compatible entry points)", async () => {
      const files = await generator.generateQueryUtils([], "rest");
      const query = findFileContent(files, "query.py")!;

      // The original nestjsx helpers and pipe-delimited filter format remain.
      expect(query).toContain('parts = raw.split("||")');
      expect(query).toContain("def _parse_filter_param");
      expect(query).toContain("def _parse_sort_param");
      expect(query).toContain("def _parse_join_param");
    });
  });

  describe("emitEvents / domain events manifest (cli#81)", () => {
    test("entity with emitEvents:true emits a single event-emitting manifest", async () => {
      const entity: Entity = {
        name: "Product",
        emitEvents: true,
        fields: [{ name: "title", type: "text" }],
      };

      const files = await generator.generateDomainEvents([entity], "rest", {});

      // Exactly one file: the schema-derived manifest.
      expect(files).toHaveLength(1);
      expect(files[0].path).toBe("events/event_emitting_entities.py");

      const content = files[0].content;
      // Imports the opted-in model class using the Python convention.
      expect(content).toContain("from ..models.product import Product");
      // Exports the manifest of classes and names.
      expect(content).toContain("EVENT_EMITTING_ENTITIES = [");
      expect(content).toContain("Product,");
      expect(content).toContain("EVENT_EMITTING_ENTITY_NAMES = [");
      expect(content).toContain('"Product",');

      // No engine code is generated (engine lives in the library).
      expect(content).not.toContain("class DomainEvent");
      expect(content).not.toContain("before_flush");
      expect(content).not.toContain("SessionEvents");
    });

    test("manifest lists exactly the opted-in entities (global default with opt-out)", async () => {
      const optedOut: Entity = {
        name: "AuditLog",
        emitEvents: false,
        fields: [{ name: "msg", type: "text" }],
      };
      const noFlag: Entity = {
        name: "Order",
        fields: [{ name: "total", type: "integer" }],
      };

      const files = await generator.generateDomainEvents(
        [optedOut, noFlag],
        "rest",
        { emitEvents: true }
      );

      expect(files).toHaveLength(1);
      const content = files[0].content;
      // entity without the flag IS included (inherits global true)
      expect(content).toContain("from ..models.order import Order");
      expect(content).toContain("Order,");
      expect(content).toContain('"Order",');
      // entity that opted out is NOT included
      expect(content).not.toContain("AuditLog");
    });

    test("no entity opted in returns []", async () => {
      const entity: Entity = {
        name: "Product",
        fields: [{ name: "title", type: "text" }],
      };

      const files = await generator.generateDomainEvents([entity], "rest", {});
      expect(files).toEqual([]);
    });
  });

  describe("the database matches apso migrate's", () => {
    let files: Map<string, string>;
    beforeAll(async () => {
      files = await generateAll(
        "python",
        path.join(__dirname, "../../fixtures/ddl/pygo-parity.apsorc")
      );
    });

    test("columns have the DDL's types, NULLs and server defaults", () => {
      const account = files.get("models/account.py")!;
      // created_at is timestamp without time zone; a timestamptz field keeps its zone.
      expect(account).toContain(
          'created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, server_default=text("now()"))'
      );
      expect(account).toContain(
        "seenAt: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)"
      );
      expect(account).toContain(
        'handle: Mapped[str] = mapped_column(Text, nullable=False)'
      );
      expect(account).toContain(
        'planType: Mapped[Optional[enums.AccountPlanTypeEnum]] = mapped_column(SAEnum(enums.AccountPlanTypeEnum, name="account_planType_enum"'
      );
      expect(account).toContain('mapped_column(JSONB, nullable=True)');
      expect(account).toContain('raw: Mapped[Optional[dict]] = mapped_column(JSON, nullable=True)');
      expect(account).toContain('mapped_column(CHAR(3), nullable=True)');
      expect(account).toContain('mapped_column(Numeric(), nullable=True)');
      expect(account).toMatch(/UniqueConstraint\("code", "born", name="unique_account_code_born"\)/);
      expect(account).toMatch(/Index\("IDX_\w+", "code", "tier"\)/);
      expect(files.get("models/document.py")).toContain(
        'id: Mapped[UUID] = mapped_column(PGUUID(as_uuid=True), primary_key=True, server_default=text("uuid_generate_v4()"))'
      );
    });

    test("join tables and foreign keys are the DDL's", () => {
      const post = files.get("models/post.py")!;
      expect(post).toContain('post_tags_tag = Table(\n    "post_tags_tag",');
      expect(post).toMatch(
        /Column\("postId", Integer, ForeignKey\("post.id", name="FK_\w+", ondelete="CASCADE", onupdate="CASCADE"\), primary_key=True\)/
      );
      expect(post).toMatch(
        /authorId: Mapped\[int] = mapped_column\(Integer, ForeignKey\("account.id", name="FK_\w+", ondelete="CASCADE", onupdate="NO ACTION"\), nullable=False\)/
      );
      expect(post).toContain('secondary="post_tags_tag"');
      // Deleting a parent leaves its children to the foreign key's ON DELETE.
      expect(files.get("models/account.py")).toContain('passive_deletes="all"');
    });

    test("create_all first makes the extensions and checks for older names", () => {
      const init = files.get("models/__init__.py")!;
      expect(init).toContain("from .account import Account  # noqa: F401");
      expect(init).toContain('@event.listens_for(Base.metadata, "before_create")');
      expect(init).toContain('"CREATE EXTENSION IF NOT EXISTS \\"uuid-ossp\\""');
      expect(init).toContain(
        'ALTER TABLE \\"post_tag\\" RENAME TO \\"post_tags_tag\\"'
      );
      expect(init).toContain(
        'ALTER TYPE \\"public\\".\\"account_plantype_enum\\" RENAME TO \\"account_planType_enum\\"'
      );
    });

    test("the create schema requires NOT NULL fields with no default", () => {
      const schema = files.get("schemas/account.py")!;
      const create = schema.slice(schema.indexOf("class AccountCreate"), schema.indexOf("class AccountUpdate"));
      expect(create).toContain("handle: str");
      expect(create).toContain("greeting: Optional[str] = None");
      expect(create).toContain("profileId: Optional[int] = None");
      expect(files.get("schemas/comment.py")).toContain("documentId: UUID");
    });
  });
});

// Four settings `apso import` writes, in a schema with every shape of key:
// test/fixtures/ddl/pygo-keys.apsorc.
describe("bigserial ids, caller-supplied uuid ids, enum type names and composite keys", () => {
  const fixture = path.join(__dirname, "../../fixtures/ddl/pygo-keys.apsorc");
  const input = parseApsorcV2(JSON.parse(fs.readFileSync(fixture).toString()));
  let files: Map<string, string>;
  const part = (file: string, from: string, to: string) => {
    const text = files.get(file)!;
    return text.slice(text.indexOf(from), text.indexOf(to));
  };

  beforeAll(async () => {
    files = await generateAll("python", fixture);
  });

  test("none of the four is refused", () => {
    const config = { ...createConfig(input.entities, input.relationshipMap) };
    expect(new PythonGenerator(config).validateConfig(config).errors).toEqual([]);
  });

  test("a bigserial id is BIGINT in the database and a string in the API", () => {
    expect(files.get("models/types.py")).toContain("class BigIntString(TypeDecorator):");
    expect(files.get("models/ledger.py")).toContain(
      "id: Mapped[str] = mapped_column(BigIntString, primary_key=True, autoincrement=True)"
    );
    // A foreign key onto it is bigint too, and sent the same way.
    expect(files.get("models/entry.py")).toMatch(
      /ledgerId: Mapped\[str] = mapped_column\(BigIntString, ForeignKey\("ledger.id", name="FK_\w+", ondelete="NO ACTION", onupdate="NO ACTION"\), nullable=False\)/
    );
    expect(part("schemas/ledger.py", "class Ledger(BaseModel)", "class LedgerList")).toContain("    id: str\n");
    // The API document declares the key as a string of digits in a request as
    // in a response; a JSON number is read as its digits.
    const entry = files.get("schemas/entry.py")!;
    expect(entry).toContain(
      `BigIntKey = Annotated[str, Field(pattern=${JSON.stringify(BIGINT_PATTERN)}), BeforeValidator(_digits)]`
    );
    expect(entry).toContain("return str(value) if isinstance(value, int) and not isinstance(value, bool) else value");
    expect(part("schemas/entry.py", "class EntryCreate", "class EntryUpdate")).toContain("    ledgerId: BigIntKey\n");
    expect(part("schemas/entry.py", "class EntryUpdate", "class Entry(BaseModel)")).toContain(
      "    ledgerId: Optional[BigIntKey] = None\n"
    );
    // A key onto a serial id stays a number, and its schema file has no BigIntKey.
    expect(part("schemas/membership.py", "class MembershipCreate", "class MembershipUpdate")).toContain("    workspaceId: int\n");
    expect(files.get("schemas/membership.py")).not.toContain("BigIntKey");
    expect(part("schemas/entry.py", "class Entry(BaseModel)", "class EntryList")).toContain(
      "    ledgerId: Optional[str] = None\n"
    );
    expect(files.get("routers/ledger.py")).toContain(`id: Annotated[str, Path(pattern=${JSON.stringify(BIGINT_PATTERN)})],`);
    // The default id is unchanged.
    expect(files.get("models/entry.py")).toContain(
      "id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)"
    );
    expect(files.get("routers/entry.py")).toContain("    id: Annotated[int, Path(ge=1, le=2147483647)],\n");
  });

  test("a uuid id with no default is sent by the caller on create", () => {
    expect(files.get("models/profile.py")).toContain(
      "    id: Mapped[UUID] = mapped_column(PGUUID(as_uuid=True), primary_key=True)\n"
    );
    expect(part("schemas/profile.py", "class ProfileCreate", "class ProfileUpdate")).toContain("    id: UUID\n");
    expect(part("schemas/profile.py", "class ProfileUpdate", "class Profile(BaseModel)")).not.toContain("id:");
    // A replace body carries the id; the path decides which row it is.
    expect(files.get("services/profile.py")).toContain('for field in ["id"]:\n            replace_data.pop(field, None)');
    // An id the database fills is not in the create schema.
    expect(part("schemas/workspace.py", "class WorkspaceCreate", "class WorkspaceUpdate")).not.toContain("id:");
  });

  test("a duplicate key answers 409, a text key cannot hold a slash, and path segments are range-checked", () => {
    const service = files.get("services/ratelimit.py")!;
    expect(service).toContain("async def _commit(self) -> None:");
    expect(service).toContain("status_code=status.HTTP_409_CONFLICT");
    expect(service.match(/await self\._commit\(\)/g)).toHaveLength(4);
    const create = part("schemas/ratelimit.py", "class RateLimitCreate", "class RateLimitReplace");
    expect(create).toContain('for name in ["bucket"]:');
    // An integer segment is bounded by its column's type.
    expect(files.get("routers/membership.py")).toContain('Path(alias="workspaceId", ge=-2147483648, le=2147483647)');
    expect(files.get("routers/entry.py")).toContain("id: Annotated[int, Path(ge=1, le=2147483647)]");
  });

  test("the bigint pattern accepts exactly 0 to 2^63-1", () => {
    const pattern = new RegExp(BIGINT_PATTERN);
    for (const ok of ["0", "7", "999999999999999999", "9223372036854775799", "9223372036854775807"]) expect(pattern.test(ok)).toBe(true);
    for (const bad of ["9223372036854775808", "9300000000000000000", "10000000000000000000", "-1", "1.5", ""]) expect(pattern.test(bad)).toBe(false);
    expect(files.get("routers/ledger.py")).toContain(`Path(pattern=${JSON.stringify(BIGINT_PATTERN)})`);
  });

  test("enumName names the enum type, and two fields share one", () => {
    expect(files.get("models/ledger.py")).toContain('SAEnum(enums.LedgerStateEnum, name="review_state"');
    expect(files.get("models/entry.py")).toContain('SAEnum(enums.EntryStatusEnum, name="review_state"');
    // No older Python service named this type differently, so there is nothing to rename.
    expect(files.get("models/__init__.py")).not.toContain("review_state");
  });

  test("a composite key gets one path segment per key column, in key order", () => {
    const router = files.get("routers/ratelimit.py")!;
    expect(router.match(/"\/{bucket}\/{window_start}"/g)).toHaveLength(4);
    expect(router).not.toContain("{id}");
    for (const method of ["get", "patch", "put", "delete"])
      expect(router).toContain(`@router.${method}(\n    "/{bucket}/{window_start}",`);
    // Each segment is parsed to its column's type.
    expect(router).toContain('    key_0: str = Path(alias="bucket"),\n    key_1: datetime = Path(alias="window_start"),\n');
    expect(router).toContain('service.get_one({"bucket": key_0, "window_start": key_1}, joins=joins)');
    expect(router).toContain('service.update_one({"bucket": key_0, "window_start": key_1}, data)');
    expect(router).toContain('service.replace_one({"bucket": key_0, "window_start": key_1}, data)');
    expect(router).toContain('service.delete_one({"bucket": key_0, "window_start": key_1})');
    // List and create stay as they are.
    expect(router).toContain('@router.get(\n    "",');
    expect(router).toContain('@router.post(\n    "",');
    expect(files.get("schemas/ratelimit.py")).not.toMatch(/^ {4}id: /m);
    // The key columns are sent on create and never changed by an update.
    expect(part("schemas/ratelimit.py", "class RateLimitCreate", "class RateLimitReplace")).toContain("    bucket: str\n");
    // A replace body need not repeat the key the path already names.
    const replace = part("schemas/ratelimit.py", "class RateLimitReplace", "class RateLimitUpdate");
    expect(replace).toContain("class RateLimitReplace(RateLimitCreate):");
    expect(replace).toContain("    bucket: Optional[Any] = None\n    window_start: Optional[Any] = None\n");
    expect(router).toContain("    data: RateLimitReplace,");
    expect(files.get("services/ratelimit.py")).toContain(
      'for field in ["bucket","window_start"]:\n            update_data.pop(field, None)'
    );
  });

  test("a primary relationship's id column follows the primary fields", () => {
    expect(files.get("routers/membership.py")).toContain('"/{role}/{workspaceId}"');
    expect(files.get("routers/membership.py")).toContain(
      '    key_0: str = Path(alias="role"),\n    key_1: int = Path(alias="workspaceId", ge=-2147483648, le=2147483647),\n'
    );
    expect(files.get("models/membership.py")).toMatch(
      /workspaceId: Mapped\[int] = mapped_column\(Integer, ForeignKey\("workspace.id", [^)]+\), primary_key=True\)/
    );
    // Two primary relationships and no primary field: no id, the two columns in order.
    expect(files.get("routers/favorite.py")).toContain('"/{workspaceId}/{ledgerId}"');
    expect(files.get("schemas/favorite.py")).not.toMatch(/^ {4}id: /m);
    // One primary field is the whole key.
    expect(files.get("routers/code.py")).toContain('"/{code}"');
    expect(files.get("models/code.py")).toContain('return f"<Code(code={self.code})>"');
  });

  test("every model's primary key is the DDL's, columns in order", () => {
    const model = schemaModel(input);
    for (const entity of input.entities) {
      const pk = model.constraints.find((c) => c.kind === "pk" && c.table === tableName(entity))!;
      expect(files.get(`models/${entity.name.toLowerCase()}.py`)).toContain(
        `PrimaryKeyConstraint(${pk.columns.map((c) => JSON.stringify(c)).join(", ")}, name="${pk.name}")`
      );
    }
  });

  test("one row is matched on its whole key and the caller's tenant scope in one query", async () => {
    const query = files.get("utils/query.py")!;
    expect(query).toContain('key = id if isinstance(id, dict) else {"id": id}');
    expect(query).toContain(
      [
        '        query = (select(*cols).select_from(self.model) if cols else select(self.model)).where(',
        "            *(getattr(self.model, name) == value for name, value in key.items()),",
        "            *self.scope,",
        "        )",
      ].join("\n")
    );
    // A list with no sort orders by the key, whatever its columns are.
    expect(query).toContain("query = query.order_by(*self._key_columns())");
    expect(query).not.toContain("self.model.id");
    // The scoped entity reads, updates and deletes through that one lookup.
    const setting = input.entities.find((e) => e.name === "Setting")!;
    const generator = new PythonGenerator(createConfig(input.entities, input.relationshipMap));
    const [service] = await generator.generateService({
      entity: setting,
      relationships: input.relationshipMap.Setting,
      allEntities: input.entities,
      apiType: "rest",
      relationshipMap: input.relationshipMap,
      auth: { provider: "jwt", jwt: { issuer: "https://issuer.apso.test" }, claims: { workspaceId: "org_id" } } as any,
    });
    expect(service.content).toContain("return QueryBuilder(Setting, self.db, auth=self.auth, scope=scope)");
    expect(service.content).toContain("return await self._qb(op).get_one(id, joins=joins)");
    for (const op of ["update", "delete"])
      expect(service.content).toContain(`item = await self.get_one(id, op="${op}")`);
  });

  test("an MCP tool of a composite-key entity takes one argument per key column", async () => {
    const entity = { ...input.entities.find((e) => e.name === "RateLimit")!, mcp: true } as Entity;
    const generator = new PythonGenerator(createConfig(input.entities, input.relationshipMap));
    const [router] = await generator.generateController({
      entity,
      relationships: [],
      allEntities: input.entities,
      apiType: "rest",
      relationshipMap: input.relationshipMap,
    });
    // The tool's arguments come from the route's path parameters (mcp.py reads the OpenAPI document).
    expect(router.content).toMatch(
      /"\/{bucket}\/{window_start}",\n(.*\n)*? {4}openapi_extra=mcp_tool\("get_rate_limit", "Get one RateLimit by its key \(bucket, window_start\)\."\),/
    );
    expect(router.content).toContain('mcp_tool("update_rate_limit", "Update fields of one RateLimit by its key (bucket, window_start).")');
    expect(router.content).toContain('mcp_tool("delete_rate_limit", "Delete one RateLimit by its key (bucket, window_start). This cannot be undone.")');
  });
});

// apsoai/cli#308
test("[308.9] the Python generator writes the back reference's foreign key when the pointer is declared first", async () => {
  const files = await generateAllFrom("python", workspaceApsorc(pointerFirst));
  expect(files.get("models/user.py")).toContain("workspaceId: Mapped[int]");
});

// apsoai/cli#308: user.workspaceId and workspace.ownerId both join the two
// tables, so SQLAlchemy needs the collection's foreign key named.
test("[308.15] the Python models name the foreign key of each collection", async () => {
  const files = await generateAllFrom("python", workspaceApsorc(pointerFirst));
  expect(files.get("models/workspace.py")).toContain(
    [
      '    users: Mapped[List["User"]] = relationship(',
      '        "User",',
      '        foreign_keys="[User.workspaceId]",',
    ].join("\n")
  );
  // The mapper check runs only where python3 can import sqlalchemy.
  if (spawnSync("python3", ["-c", "import sqlalchemy"]).status !== 0) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-py-308-"));
  try {
    const models = path.join(dir, "app", "models");
    fs.mkdirSync(models, { recursive: true });
    fs.writeFileSync(path.join(dir, "app", "__init__.py"), "");
    fs.writeFileSync(
      path.join(dir, "app", "database.py"),
      "from sqlalchemy.orm import DeclarativeBase\n\n\nclass Base(DeclarativeBase):\n    pass\n"
    );
    for (const [p, content] of files)
      if (p.startsWith("models/")) fs.writeFileSync(path.join(dir, "app", p), content);
    const res = spawnSync(
      "python3",
      ["-c", "import app.models\nfrom sqlalchemy.orm import configure_mappers\nconfigure_mappers()"],
      { cwd: dir, encoding: "utf8" }
    );
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// apsoai/cli#296
const model = async (fields: Entity["fields"]) => {
  const rendered = await renderEmail(fields);
  return rendered.model;
};

describe("field shorthands", () => {
  test("[296.4] the model has a CheckConstraint under the checkName", async () => {
    expect(await model([{ name: "status", type: "varchar" as any, values: ["open", "closed"], checkName: "ticket_status_ck" } as any])).toContain(
      `CheckConstraint("\\"status\\" IN ('open', 'closed')", name="ticket_status_ck")`
    );
  });
  test("[296.7] the CheckConstraint keeps the doubled quote", async () => {
    expect(await model([{ name: "resolution", type: "varchar" as any, values: ["won't fix", "done"] } as any])).toContain(
      `CheckConstraint("\\"resolution\\" IN ('won''t fix', 'done')"`
    );
  });
});

test("Pydantic validates field shorthands on writes and generated routes return 400", async () => {
  const entity: Entity = { name: "Email", fields: [
    { name: "state", type: "text", nullable: true, values: ["open", "in progress"] },
    { name: "score", type: "integer", min: 0, max: 5 },
    { name: "title", type: "text", minLength: 2, maxLength: 8 },
    { name: "price", type: "decimal", nullable: true, min: -1.2, max: 3.5 },
  ] };
  const { schema } = await renderEmail(entity.fields);
  for (const mode of ["Create", "Update"]) {
    const body = schema.split(`class Email${mode}(`)[1].split("class ")[0];
    expect(body).toContain('state: Optional[Literal["open", "in progress"]] = None');
    expect(body).toContain("Annotated[int, Field(ge=0, le=5)]");
    expect(body).toContain("Annotated[str, Field(min_length=2, max_length=8)]");
    expect(body).toContain("Optional[Annotated[Decimal, Field(ge=-1.2, le=3.5)]] = None");
  }
  expect(schema).toContain("score: Optional[Annotated[int, Field(ge=0, le=5)]] = None");
  expect(schema.split("class Email(BaseModel)")[1]).not.toContain("Literal[");
  const generator = new PythonGenerator(createConfig([entity]));
  const [{ content }] = await generator.generateController({
    entity, relationships: [], relationshipMap: {}, allEntities: [entity], apiType: "rest",
  });
  expect(content).toContain("route_class=_RequestRoute");
  expect(content).toMatch(/except RequestValidationError as exc:.*response\.status_code = status\.HTTP_400_BAD_REQUEST/s);
  expect(content).toContain('shorthand_fields = ["state","score","title","price"]');
  const plain = { ...entity, fields: [{ name: "title", type: "text" as const }] };
  const [plainRouter] = await generator.generateController({
    entity: plain, relationships: [], relationshipMap: {}, allEntities: [plain], apiType: "rest",
  });
  expect(plainRouter.content).not.toContain("_RequestRoute");
});

// apsoai/cli#314: scoped() and ScopedQuery in auth.py for custom routes and
// extension queries. Their runtime behaviour is proven over HTTP by the Python
// leg of scripts/auth-smoke.mjs; these check what the generator renders.
// The auth.py `apso generate` writes for a schema.
async function renderAuth(schema: any) {
  const { entities, relationshipMap } = parseApsorcV2({ version: 2, rootFolder: "src", ...schema });
  const generator = new PythonGenerator(createConfig(entities, relationshipMap));
  const files = await generator.generateGuards(entities, schema.auth, relationshipMap);
  return files.find((f) => f.path === "auth.py")!.content;
}

// A json.loads("...") table in a rendered Python file.
function pythonTable(content: string, name: string) {
  const line = content.split("\n").find((l) => l.startsWith(`${name}: dict = json.loads(`))!;
  return JSON.parse(JSON.parse(line.slice(line.indexOf("(") + 1, line.lastIndexOf(")"))));
}

describe("tenant scope for custom routes and extension queries", () => {
  const jwtAuth = { provider: "jwt", jwt: { issuer: "https://issuer.example.com/" }, claims: { workspaceId: "org_id" } } as any;
  const scopedSchema = {
    auth: jwtAuth,
    entities: [
      { name: "Organization", fields: [{ name: "name", type: "text" }] },
      { name: "Project", scopeBy: "organizationId", fields: [{ name: "title", type: "text" }] },
      { name: "Task", scopeBy: "project.organizationId", fields: [{ name: "title", type: "text" }] },
      { name: "Tag", primaryKeyType: "uuid", scopeBy: "organizationId", fields: [{ name: "label", type: "text" }] },
    ],
    relationships: [
      { from: "Organization", to: "Project", type: "OneToMany" },
      { from: "Organization", to: "Tag", type: "OneToMany" },
      { from: "Project", to: "Task", type: "OneToMany" },
    ],
  };
  const unscopedSchema = {
    auth: jwtAuth,
    entities: [{ name: "Organization", fields: [{ name: "name", type: "text" }] }],
    relationships: [],
  };
  test("[314.1] auth.py defines the scoped() dependency and the ScopedQuery helper", async () => {
    const auth = await renderAuth(scopedSchema);
    expect(auth).toContain("def scoped(entity: str, id_param: str = \"id\")");
    expect(auth).toContain("class ScopedQuery:");
    expect(auth).toContain("class UnscopedQuery:");
  });

  test("[314.4] SCOPED_KEYS names each entity's key column and its Python type", async () => {
    const keys = pythonTable(await renderAuth(scopedSchema), "SCOPED_KEYS");
    expect(keys.Project).toEqual([{ name: "id", type: "int", range: ["-2147483648", "2147483647"] }]);
    expect(keys.Tag).toEqual([{ name: "id", type: "UUID" }]);
  });

  test("[314.13] SCOPED_REFERENCES lists the foreign keys onto tenant-scoped entities a write must check", async () => {
    const refs = pythonTable(await renderAuth(scopedSchema), "SCOPED_REFERENCES");
    expect(refs.Task).toEqual([{ field: "projectId", target: "Project" }]);
    // Organization is not scoped, so Project's key onto it is not a reference to check.
    expect(refs.Project).toEqual([]);
  });

  test("[314.10] a schema with no scopeBy still renders both, and naming an entity refuses it at start-up", async () => {
    const auth = await renderAuth(unscopedSchema);
    expect(auth).toContain("def scoped(");
    expect(auth).toContain("class ScopedQuery:");
    expect(auth).toContain("has no scopeBy");
  });

  // Schemas for the runtime checks below: a bigserial key, and a key of its own name.
  const keyedSchema = {
    auth: jwtAuth,
    entities: [
      { name: "Organization", fields: [{ name: "name", type: "text" }] },
      { name: "Project", scopeBy: "organizationId", fields: [{ name: "title", type: "text" }] },
      { name: "Ledger", appendOnly: true, primaryKeyType: "bigserial", scopeBy: "organizationId", fields: [{ name: "label", type: "text" }] },
      { name: "ReportDay", scopeBy: "organizationId", fields: [{ name: "day", type: "date", primary: true }] },
      { name: "Region", scopeBy: "organizationId", fields: [{ name: "code", type: "text", primary: true }] },
      { name: "Site", scopeBy: "region.organizationId", fields: [{ name: "code", type: "text", primary: true }] },
      { name: "Desk", scopeBy: "site.region.organizationId", fields: [{ name: "label", type: "text" }] },
      { name: "Tag", primaryKeyType: "uuid", scopeBy: "organizationId", fields: [{ name: "label", type: "text" }] },
    ],
    relationships: [
      { from: "Organization", to: "Project", type: "OneToMany" },
      { from: "Organization", to: "Ledger", type: "OneToMany" },
      { from: "Organization", to: "ReportDay", type: "OneToMany" },
      { from: "Organization", to: "Region", type: "OneToMany" },
      { from: "Organization", to: "Site", type: "OneToMany" },
      { from: "Region", to: "Site", type: "OneToMany" },
      { from: "Site", to: "Desk", type: "OneToMany" },
      { from: "Organization", to: "Tag", type: "OneToMany" },
    ],
  };

  // Hand-written models and a stub get_db run auth.py on its own. A fake
  // session records dependency queries; SQLite exercises the write races
  // and nested scopes against real rows.
  const HARNESS = `
import asyncio, json, sys, uuid
from sqlalchemy import BigInteger, Column, Date, Integer, Text, Uuid, create_engine, select, update
from sqlalchemy.orm import Session, declarative_base
from starlette.requests import Request
from fastapi import HTTPException
from app.autogen import models
Base = declarative_base()
class Project(Base):
    __tablename__ = "project"
    id = Column(Integer, primary_key=True)
    organizationId = Column(Integer)
    title = Column(Text)
class Ledger(Base):
    __tablename__ = "ledger"
    id = Column(BigInteger, primary_key=True)
    organizationId = Column(Integer)
class ReportDay(Base):
    __tablename__ = "report_day"
    day = Column(Date, primary_key=True)
    organizationId = Column(Integer)
class Region(Base):
    __tablename__ = "region"
    code = Column(Text, primary_key=True)
    organizationId = Column(Integer)
class Site(Base):
    __tablename__ = "site"
    code = Column(Text, primary_key=True)
    organizationId = Column(Integer)
    regionId = Column(Text)
class Desk(Base):
    __tablename__ = "desk"
    id = Column(Integer, primary_key=True)
    siteId = Column(Text)
class Tag(Base):
    __tablename__ = "tag"
    id = Column(Uuid, primary_key=True)
    organizationId = Column(Integer)
for m in (Project, Ledger, Region, Site, Desk, Tag, ReportDay):
    setattr(models, m.__name__, m)
from app.autogen import auth as a

class Result:
    def __init__(self, n): self.n = n
    def scalar(self): return self.n
    def scalars(self): return self
    def first(self): return object() if self.n else None
class FakeDb:
    def __init__(self, n): self.n, self.sql = n, []
    async def execute(self, statement):
        self.sql.append(str(statement.compile(compile_kwargs={"literal_binds": True})))
        return Result(self.n)

# A real database and a session adapter exercise the generated SQL without
# requiring a running Postgres server for these regression tests.
class Db:
    def __init__(self, session): self.session = session
    async def execute(self, statement): return self.session.execute(statement)
    def add(self, item): self.session.add(item)
    async def flush(self): self.session.flush()
    async def refresh(self, item): self.session.refresh(item)
    async def delete(self, item): self.session.delete(item)

async def refused(awaitable):
    try:
        await awaitable
    except HTTPException as error:
        return error.status_code
    return 200

async def database_checks(member):
    engine = create_engine("sqlite:///regressions.db")
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        session.add_all([
            Project(id=1, organizationId=1, title="Mine"),
            Project(id=2, organizationId=1, title="Keep"),
            Ledger(id=12, organizationId=1),
            Region(code="north", organizationId=1), Region(code="south", organizationId=2),
            Site(code="a", regionId="north"), Site(code="b", regionId="south"),
            Desk(id=1, siteId="a"), Desk(id=2, siteId="b"),
        ])
        session.commit()

    # Commit a tenant transfer after the ownership SELECT but before the write.
    class MovedQuery(a.ScopedQuery):
        async def get(self, id):
            item = await super().get(id)
            if item is not None:
                with Session(engine) as other:
                    other.execute(update(Project).where(Project.id == id).values(organizationId=2))
                    other.commit()
            return item

    out = {}
    with Session(engine, expire_on_commit=False) as session:
        q = MovedQuery(Db(session), member, "Project")
        out["movedUpdateMissing"] = await q.update(1, {"title": "Taken"}) is None
        session.commit()
        out["movedDeleteMissing"] = not await q.delete(2)
        session.commit()
    with Session(engine, expire_on_commit=False) as session:
        out["storedProjects"] = [[p.id, p.organizationId, p.title] for p in session.scalars(select(Project).order_by(Project.id))]
        db = Db(session)
        project = a.ScopedQuery(db, a.AuthContext(service_id="job"), "Project")
        ledger = a.ScopedQuery(db, member, "Ledger")
        out["invalidWrite"] = await refused(project.add({"title": "Report", "unknown": True}))
        out["keyWrite"] = await refused(project.update(1, {"id": 20}))
        out["appendOnlyUpdate"] = await refused(ledger.update(12, {"organizationId": 2}))
        out["appendOnlyDelete"] = await refused(ledger.delete(12))
        sites = a.ScopedQuery(db, member, "Site")
        desks = a.ScopedQuery(db, member, "Desk")
        out["nestedSites"] = [p.code for p in await sites.all()]
        out["nestedDesks"] = [p.id for p in await desks.all()]
        out["createdSite"] = (await sites.add({"code": "new", "regionId": "north"})).regionId
        for entity, id, changes in [("Site", "a", {"regionId": "south"}), ("Desk", 1, {"siteId": "b"})]:
            try:
                await a.ScopedQuery(db, member, entity).update(id, changes)
                out[entity + "CrossParent"] = 200
            except HTTPException as e:
                out[entity + "CrossParent"] = e.status_code
        out["updatedSite"] = (await sites.update("a", {"regionId": "north"})).regionId
        out["deletedDesk"] = await desks.delete(1)
        # Service callers can still transfer tenants, and RETURNING updates a
        # row already loaded in the session rather than returning stale data.
        service = a.ScopedQuery(db, a.AuthContext(service_id="job"), "Project")
        before = await service.get(1)
        changed = await service.update(1, {"title": "Service", "organizationId": 3})
        out["serviceUpdate"] = [changed is before, changed.title, changed.organizationId]
        out["serviceDelete"] = await service.delete(2)
        session.commit()
    engine.dispose()
    return out

async def call(entity, path_params, auth):
    request = Request({"type": "http", "path_params": path_params, "headers": []})
    db = FakeDb(1)
    try:
        await a.scoped(entity)(request, auth, db)
        return {"status": 200, "sql": db.sql}
    except HTTPException as e:
        return {"status": e.status_code, "detail": e.detail, "sql": db.sql}

async def main():
    member = a.AuthContext(user_id="u1", workspace_id="1")
    nobody = a.AuthContext(user_id="u2")
    out = {
        "noTenantCollection": await call("Project", {}, nobody),
        "memberCollection": await call("Project", {}, member),
        "bigintWord": await call("Ledger", {"id": "abc"}, member),
        "bigintTooBig": await call("Ledger", {"id": "9223372036854775808"}, member),
        "bigintOk": await call("Ledger", {"id": "9223372036854775807"}, member),
        "intSpaced": await call("Project", {"id": " 5"}, member),
        "dateKey": await call("ReportDay", {"id": "2026-12-22"}, member),
        "badDateKey": await call("ReportDay", {"id": "2026-02-30"}, member),
        "serviceKey": await call("Project", {"id": "15"}, a.AuthContext(service_id="job")),
        # A route path with {id:int} or {id:uuid}: Starlette converts the value first.
        "intConverted": await call("Project", {"id": 5}, member),
        "intConvertedTooBig": await call("Project", {"id": 2147483648}, member),
        "uuidConverted": await call("Tag", {"id": uuid.UUID("12345678-1234-5678-1234-567812345678")}, member),
        "uuidText": await call("Tag", {"id": "12345678-1234-5678-1234-567812345678"}, member),
    }
    db = FakeDb(1)
    await a.check_references(member, db, {"Region": ["north"]})
    out["referenceSql"] = db.sql
    out.update(await database_checks(member))
    print(json.dumps(out))

asyncio.run(main())
`;

  // Runs HARNESS against the auth.py rendered for keyedSchema; null when this
  // machine's Python has no FastAPI or SQLAlchemy (the smoke run covers it).
  async function runAuth() {
    const probe = spawnSync("python3", ["-c", "import fastapi, sqlalchemy, jwt"]);
    if (probe.status !== 0) return null;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-py314-run-"));
    fs.mkdirSync(path.join(dir, "app", "autogen"), { recursive: true });
    fs.writeFileSync(path.join(dir, "app", "__init__.py"), "");
    fs.writeFileSync(path.join(dir, "app", "database.py"), "async def get_db():\n    yield None\n");
    fs.writeFileSync(path.join(dir, "app", "autogen", "__init__.py"), "");
    fs.writeFileSync(path.join(dir, "app", "autogen", "models.py"), "");
    fs.writeFileSync(path.join(dir, "app", "autogen", "auth.py"), await renderAuth(keyedSchema));
    const harness = path.join(dir, "harness.py");
    fs.writeFileSync(harness, HARNESS);
    const out = spawnSync("python3", ["-W", "ignore::DeprecationWarning", harness], { cwd: dir, encoding: "utf8" });
    expect(out.stderr).toBe("");
    expect(out.status).toBe(0);
    // auth.py prints its start-up notice first; the result is the last line.
    return JSON.parse(out.stdout.trim().split("\n").pop()!);
  }

  test("[314.3] scoped() answers 403 to a caller with no tenant on a route whose path names no row", async () => {
    const out = await runAuth();
    if (!out) return;
    expect(out.noTenantCollection).toMatchObject({ status: 403, detail: "No tenant in the auth context" });
    expect(out.memberCollection.status).toBe(200);
  });

  test("[314.1] scoped() answers 422 for a bigint key that is not a whole number in range, and finds one that is", async () => {
    const keys = pythonTable(await renderAuth(keyedSchema), "SCOPED_KEYS");
    expect(keys.Ledger).toEqual([{ name: "id", type: "int", range: ["-9223372036854775808", "9223372036854775807"] }]);
    const out = await runAuth();
    if (!out) return;
    expect(out.bigintWord.status).toBe(422);
    expect(out.bigintTooBig.status).toBe(422);
    expect(out.intSpaced.status).toBe(422);
    // No query reaches the database with a key it would refuse.
    expect(out.bigintWord.sql).toEqual([]);
    expect(out.bigintOk.status).toBe(200);
    expect(out.bigintOk.sql[0]).toContain("ledger.id = 9223372036854775807");
  });

  test("[314.1] scoped() accepts a key a typed path converter such as {id:int} or {id:uuid} already converted", async () => {
    const out = await runAuth();
    if (!out) return;
    expect(out.intConverted.status).toBe(200);
    expect(out.intConverted.sql[0]).toContain("project.id = 5");
    expect(out.intConvertedTooBig.status).toBe(422);
    expect(out.uuidConverted.status).toBe(200);
    expect(out.uuidText.status).toBe(200);
    expect(out.uuidConverted.sql[0]).toBe(out.uuidText.sql[0]);
  });

  test("[314.13] a write's reference onto an entity keyed by another column is checked against that column", async () => {
    const auth = await renderAuth(keyedSchema);
    expect(pythonTable(auth, "SCOPED_REFERENCES").Site).toEqual([{ field: "regionId", target: "Region" }]);
    const out = await runAuth();
    if (!out) return;
    expect(out.referenceSql[0]).toContain("region.code IN ('north')");
  });

  test("[314.12] an update cannot write a row transferred to another tenant after the ownership read", async () => {
    const out = await runAuth();
    if (!out) return;
    expect(out.movedUpdateMissing).toBe(true);
    expect(out.storedProjects[0]).toEqual([1, 2, "Mine"]);
    expect(out.serviceUpdate).toEqual([true, "Service", 3]);
  });

  test("[314.14] a delete cannot remove a row transferred to another tenant after the ownership read", async () => {
    const out = await runAuth();
    if (!out) return;
    expect(out.movedDeleteMissing).toBe(true);
    expect(out.storedProjects[1]).toEqual([2, 2, "Keep"]);
    expect(out.serviceDelete).toBe(true);
  });

  test("[314.9] nested reads resolve named parent keys at every hop", async () => {
    const out = await runAuth();
    if (!out) return;
    expect(out.nestedSites).toEqual(["a"]);
    expect(out.nestedDesks).toEqual([1]);
  });

  test("[314.13] nested writes check named parent keys for creates and updates", async () => {
    const out = await runAuth();
    if (!out) return;
    expect(out.createdSite).toBe("north");
    expect(out.updatedSite).toBe("north");
    expect(out.SiteCrossParent).toBe(403);
    expect(out.DeskCrossParent).toBe(403);
    expect(out.deletedDesk).toBe(true);
  });

  test("[314.1] scoped() parses date keys and leaves service callers unrestricted", async () => {
    const out = await runAuth();
    if (!out) return;
    expect(out.dateKey.status).toBe(200);
    expect(out.dateKey.sql[0]).toContain("report_day.day = '2026-12-22'");
    expect(out.badDateKey).toMatchObject({ status: 422, sql: [] });
    expect(out.serviceKey).toEqual({ status: 200, sql: [] });
  });

  test("[314.13] ScopedQuery validates columns and respects append-only entities", async () => {
    const out = await runAuth();
    if (!out) return;
    expect(out.invalidWrite).toBe(422);
    expect(out.keyWrite).toBe(422);
    expect(out.appendOnlyUpdate).toBe(405);
    expect(out.appendOnlyDelete).toBe(405);
  });

  test("[314.6] the rendered auth.py compiles for a scoped and an unscoped schema", async () => {
    const python = spawnSync("python3", ["--version"]);
    if (python.status !== 0) return; // No interpreter here; the smoke run imports it.
    const rendered = await Promise.all([scopedSchema, unscopedSchema].map((schema) => renderAuth(schema)));
    for (const content of rendered) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-py314-"));
      const file = path.join(dir, "auth.py");
      fs.writeFileSync(file, content);
      const out = spawnSync("python3", ["-m", "py_compile", file], { encoding: "utf8" });
      expect(out.stderr).toBe("");
      expect(out.status).toBe(0);
    }
  });
});
