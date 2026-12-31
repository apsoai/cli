import { expect, describe, test, beforeAll, afterAll, jest } from "@jest/globals";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import { execFile, execFileSync, spawnSync } from "child_process";
import Generate from "../../../src/commands/generate";
import { GoGenerator } from "../../../src/lib/generators/go";
import { GeneratorConfig, Entity, Relationship } from "../../../src/lib/types";
import { generateAll, generateAllFrom } from "../../helpers/generate-all";
import { GO_MAIN } from "../../helpers/go-main";
import { ApiType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { schemaModel, tableName } from "../../../src/lib/ddl";
import { snakeCase } from "../../../src/lib/utils/casing";
import { pointerFirst, workspaceApsorc } from "../../helpers/pointer-and-back-reference";
import { ticketApsorc } from "../../helpers/ticket-apsorc";
import { stripLockHeaderLine } from "../../../src/lib/utils/autogen-lock";

// A regular expression from a quoted source. The acceptance check reads this file with a
// tokenizer that cannot tell a quote mark in a regex literal from the start of a string.
const pattern = (source: string) => new RegExp(source);

const parityFixture = path.join(
  __dirname,
  "../../fixtures/ddl/pygo-parity.apsorc"
);
const keysFixture = path.join(__dirname, "../../fixtures/ddl/pygo-keys.apsorc");

// Run with `go test` against the keys fixture's generated DTOs: a foreign key
// onto a bigserial id is read from a JSON number or a string, keeps every digit
// above 2^53, and is sent as a string.
const bigIntKeyTest = `package dto

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestBigIntKey(t *testing.T) {
	for _, body := range []string{
		\`{"memo":"m","ledgerId":9007199254740993}\`,
		\`{"memo":"m","ledgerId":"9007199254740993"}\`,
	} {
		var in EntryCreate
		if err := json.Unmarshal([]byte(body), &in); err != nil || in.LedgerID != 9007199254740993 {
			t.Fatalf("%s: read %d, %v", body, in.LedgerID, err)
		}
		out, err := json.Marshal(EntryResponse{LedgerID: in.LedgerID})
		if err != nil || !strings.Contains(string(out), \`"ledgerId":"9007199254740993"\`) {
			t.Fatalf("%s: sent %s, %v", body, out, err)
		}
	}
	var update EntryUpdate
	if err := json.Unmarshal([]byte(\`{"ledgerId":2}\`), &update); err != nil || update.LedgerID == nil || *update.LedgerID != 2 {
		t.Fatalf("update with a number: %v", err)
	}
	for _, body := range []string{\`{"ledgerId":2.5}\`, \`{"ledgerId":"abc"}\`, \`{"ledgerId":true}\`} {
		if err := json.Unmarshal([]byte(body), &EntryCreate{}); err == nil {
			t.Fatalf("%s was read as a bigint", body)
		}
	}
}
`;

function createConfig(
  entities: Entity[],
  relationshipMap: { [key: string]: Relationship[] } = {}
): GeneratorConfig {
  return {
    rootFolder: "/tmp/go-test-output",
    entities,
    relationshipMap,
    apiType: "rest",
    language: "go",
  };
}

function findFileContent(
  files: { path: string; content: string }[],
  filename: string
): string | undefined {
  const file = files.find((f) => f.path.includes(filename));
  return file?.content;
}

describe("GoGenerator", () => {
  let generator: GoGenerator;

  beforeAll(() => {
    const config = createConfig([]);
    generator = new GoGenerator(config);
  });

  describe("entity generation", () => {
    test("generates GORM struct with correct package and imports", async () => {
      const entity: Entity = {
        name: "User",
        fields: [{ name: "email", type: "text" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "user.go");
      expect(content).toBeDefined();
      expect(content).toContain("package models");
      // No timestamps and no time fields: importing "time" would not compile.
      expect(content).not.toContain(`"time"`);
      // gorm.io/gorm is no longer imported (unused imports are Go compile errors)
      expect(content).not.toContain(`"gorm.io/gorm"`);
      expect(content).toContain("type User struct {");
    });

    test("generates TableName method with snake_case", async () => {
      const entity: Entity = {
        name: "BlogPost",
        fields: [{ name: "title", type: "text" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "blog_post.go");
      expect(content).toBeDefined();
      expect(content).toContain('return "blog_post"');
    });

    test("honors an explicit per-entity table override (cli#107)", async () => {
      const entity: Entity = {
        name: "Order",
        table: "order_record",
        fields: [{ name: "total", type: "integer" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "order.go");
      expect(content).toBeDefined();
      expect(content).toContain('return "order_record"');
      // must NOT fall back to the reserved-word snake_case name
      expect(content).not.toContain('return "order"');
    });

    test("falls back to snake_case of the name when no override is set (cli#107)", async () => {
      const entity: Entity = {
        name: "Order",
        fields: [{ name: "total", type: "integer" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "order.go");
      expect(content).toContain('return "order"');
    });

    test("output path uses snake_case filename", async () => {
      const entity: Entity = {
        name: "UserProfile",
        fields: [{ name: "bio", type: "text" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      expect(files[0].path).toBe("models/user_profile.go");
    });
  });

  describe("primary key handling", () => {
    test("generates serial primary key with autoIncrement", async () => {
      const entity: Entity = {
        name: "Item",
        primaryKeyType: "serial",
        fields: [{ name: "name", type: "text" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "item.go");
      expect(content).toBeDefined();
      expect(content).toContain(
        'ID uint `gorm:"column:id;type:integer;primaryKey;autoIncrement"'
      );
    });

    test("generates UUID primary key with gen_random_uuid", async () => {
      const entity: Entity = {
        name: "Document",
        primaryKeyType: "uuid",
        fields: [{ name: "title", type: "text" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "document.go");
      expect(content).toBeDefined();
      expect(content).toContain("ID string");
      expect(content).toContain(
        "type:uuid;primaryKey;default:uuid_generate_v4()"
      );
    });
  });

  describe("field type mapping", () => {
    test("text field maps to *string (nullable by default)", async () => {
      const entity: Entity = {
        name: "Note",
        fields: [{ name: "body", type: "text" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "note.go")!;
      expect(content).toContain("Body *string");
      expect(content).toContain("type:text");
    });

    test("nullable field uses pointer type with default:null", async () => {
      const entity: Entity = {
        name: "Profile",
        fields: [{ name: "bio", type: "text", nullable: true }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "profile.go")!;
      expect(content).toContain('Bio *string `gorm:"column:bio;type:text"');
      expect(content).toContain("omitempty");
    });

    test("integer field maps to *int", async () => {
      const entity: Entity = {
        name: "Counter",
        fields: [{ name: "count", type: "integer" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "counter.go")!;
      expect(content).toContain("Count *int");
      // NOT NULL unless nullable: true, as the DDL writer creates it.
      expect(content).toContain('gorm:"column:count;type:integer;not null"');
    });

    test("boolean field maps to *bool", async () => {
      const entity: Entity = {
        name: "Setting",
        fields: [{ name: "isActive", type: "boolean" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "setting.go")!;
      expect(content).toContain("IsActive *bool");
      expect(content).toContain("type:boolean");
    });

    test("float field maps to *float64", async () => {
      const entity: Entity = {
        name: "Metric",
        fields: [{ name: "value", type: "float" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "metric.go")!;
      expect(content).toContain("Value *float64");
    });

    test("decimal field maps to *float64 with precision", async () => {
      const entity: Entity = {
        name: "Price",
        fields: [{ name: "amount", type: "decimal" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "price.go")!;
      expect(content).toContain("Amount *float64");
      expect(content).toContain("type:numeric(10,2)");
    });

    test("date field maps to *time.Time", async () => {
      const entity: Entity = {
        name: "Event",
        fields: [{ name: "startDate", type: "date" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "event.go")!;
      expect(content).toContain("StartDate *time.Time");
    });

    test("json field generates correct gorm tag", async () => {
      const entity: Entity = {
        name: "Config",
        fields: [{ name: "settings", type: "json" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "config.go")!;
      expect(content).toContain("Settings");
    });

    test("enum field imports enums package", async () => {
      const entity: Entity = {
        name: "Order",
        fields: [
          { name: "status", type: "enum", values: ["pending", "shipped"] },
        ],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "order.go")!;
      expect(content).toContain(`"app/autogen/models/enums"`);
    });
  });

  describe("created_at and updated_at", () => {
    test("generates timestamp fields with auto time tags", async () => {
      const entity: Entity = {
        name: "Post",
        created_at: true,
        updated_at: true,
        fields: [{ name: "title", type: "text" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "post.go")!;
      expect(content).toContain("CreatedAt time.Time");
      expect(content).toContain("autoCreateTime");
      expect(content).toContain("UpdatedAt time.Time");
      expect(content).toContain("autoUpdateTime");
    });

    test("timestampType timestamptz sets the column type, and timestamp stays the default", async () => {
      const zoned: Entity = { name: "Zoned", created_at: true, updated_at: true, timestampType: "timestamptz" };
      const plain: Entity = { name: "Plain", created_at: true, updated_at: true };
      const render = async (entity: Entity, file: string) =>
        findFileContent(
          await generator.generateEntity({ entity, relationships: [], allEntities: [entity], apiType: "rest" }),
          file
        )!;

      const z = await render(zoned, "zoned.go");
      expect(z).toContain("column:created_at;type:timestamptz;");
      expect(z).toContain("column:updated_at;type:timestamptz;");
      const p = await render(plain, "plain.go");
      expect(p).toContain("column:created_at;type:timestamp;");
      expect(p).toContain("column:updated_at;type:timestamp;");
    });

    test("omits timestamp fields when not requested", async () => {
      const entity: Entity = {
        name: "Lookup",
        fields: [{ name: "code", type: "text" }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "lookup.go")!;
      expect(content).not.toContain("CreatedAt");
      expect(content).not.toContain("UpdatedAt");
    });
  });

  describe("relationship generation", () => {
    test("generates ManyToOne with FK field and pointer reference", async () => {
      const entity: Entity = {
        name: "Book",
        fields: [{ name: "title", type: "text" }],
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
        entity,
        relationships,
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "book.go")!;
      // An exported field (author would be ignored by gorm) on the DDL's column.
      expect(content).toContain(
        'AuthorID uint `gorm:"column:authorId;type:integer;not null"'
      );
      expect(content).toContain('Author *Author `gorm:"foreignKey:AuthorID"');
    });
  });

  describe("array fields match the DDL writer", () => {
    test("pq array types with the elementType's Postgres type", async () => {
      const entity: Entity = {
        name: "Email",
        fields: [
          { name: "to", type: "array" },
          { name: "ids", type: "array", elementType: "integer" },
          { name: "old", type: "array", arrayItemType: "bigint" } as any,
        ],
      };
      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });
      const content = findFileContent(files, "email.go")!;
      expect(content).toContain('"github.com/lib/pq"');
      expect(content).toContain('To pq.StringArray `gorm:"column:to;type:text[];not null"');
      expect(content).toContain('Ids pq.Int32Array `gorm:"column:ids;type:integer[]');
      expect(content).toContain('Old pq.Int64Array `gorm:"column:old;type:bigint[]');
      // A JSON serializer would write ["a"] into a Postgres array column.
      expect(content).not.toContain("serializer:json");
    });

    test("an elementType that is not a type name is refused", async () => {
      const entity: Entity = {
        name: "Email",
        fields: [{ name: "x", type: "array", elementType: 'text" json:"y' }],
      };
      await expect(
        generator.generateEntity({ entity, relationships: [], allEntities: [entity], apiType: "rest" })
      ).rejects.toThrow(/invalid elementType/);
    });
  });

  describe("OneToOne", () => {
    const workspace: Entity = { name: "Workspace", fields: [{ name: "name", type: "text" }] };
    const setting: Entity = { name: "Setting", fields: [{ name: "tz", type: "text" }] };
    const owner: Relationship[] = [
      { type: "OneToOne", name: "Workspace", join: true, referenceName: "Workspace", biDirectional: true, inverseReferenceName: "Setting" },
    ];
    const options = { entity: setting, relationships: owner, allEntities: [workspace, setting], apiType: "rest", relationshipMap: {} };

    test("the owning side's FK column is workspaceId with UNIQUE, like the DDL", async () => {
      const model = findFileContent(await generator.generateEntity(options), "setting.go")!;
      // Nullable, as the DDL makes it; the UNIQUE comes from models.Migrate.
      expect(model).toContain('WorkspaceID *uint `gorm:"column:workspaceId;type:integer"');
      expect(model).toContain('gorm:"foreignKey:WorkspaceID;constraint:OnDelete:CASCADE"');
      const service = findFileContent(await generator.generateService(options), "setting.go")!;
      expect(service).toContain('"workspaceId": true');
      expect(service).toContain('updates["workspaceId"]');
      const dto = findFileContent(await generator.generateDto(options), "setting.go")!;
      expect(dto).toContain('WorkspaceID *uint `json:"workspaceId"');
    });

    test("the inverse side has no FK column and cascades", async () => {
      const model = findFileContent(
        await generator.generateEntity({
          entity: workspace,
          relationships: [
            { type: "OneToOne", name: "Setting", join: false, referenceName: "Setting", biDirectional: true, inverseReferenceName: "Workspace" },
          ],
          allEntities: [workspace, setting],
          apiType: "rest",
        }),
        "workspace.go"
      )!;
      expect(model).toContain(
        'Setting *Setting `gorm:"foreignKey:WorkspaceID;constraint:OnDelete:CASCADE"'
      );
      expect(model).not.toContain("SettingID");
    });
  });

  describe("handler generation", () => {
    test("generates Gin handler with CRUD operations", async () => {
      const entity: Entity = {
        name: "Product",
        fields: [{ name: "name", type: "text" }],
      };

      const files = await generator.generateController({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
        relationshipMap: {},
      });

      expect(files[0].path).toBe("handlers/product.go");
      const content = files[0].content;
      expect(content).toContain("package handlers");
      expect(content).toContain("gin.Context");
      expect(content).toContain("FindAll");
      expect(content).toContain("FindOne");
      expect(content).toContain("Create");
      expect(content).toContain("Update");
      expect(content).toContain("Delete");
    });
  });

  describe("service generation", () => {
    test("generates service with GORM operations", async () => {
      const entity: Entity = {
        name: "Order",
        fields: [{ name: "total", type: "decimal" }],
      };

      const files = await generator.generateService({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
        relationshipMap: {},
      });

      expect(files[0].path).toBe("services/order.go");
      const content = files[0].content;
      expect(content).toContain("package services");
      expect(content).toContain("gorm.DB");
    });
  });

  describe("DTO generation", () => {
    test("generates response, create, and update structs", async () => {
      const entity: Entity = {
        name: "Task",
        fields: [
          { name: "title", type: "text" },
          { name: "description", type: "text", nullable: true },
        ],
      };

      const files = await generator.generateDto({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      expect(files[0].path).toBe("dto/task.go");
      const content = files[0].content;
      expect(content).toContain("package dto");
      expect(content).toContain("TaskResponse");
      expect(content).toContain("TaskCreate");
      expect(content).toContain("TaskUpdate");
    });
  });

  describe("enum generation", () => {
    test("generates Go enum type with const block", async () => {
      const entities: Entity[] = [
        {
          name: "Order",
          fields: [
            {
              name: "status",
              type: "enum",
              values: ["pending", "shipped", "delivered"],
            },
          ],
        },
      ];

      const files = await generator.generateEnums(entities, "rest");

      expect(files[0].path).toBe("models/enums/enums.go");
      const content = files[0].content;
      expect(content).toContain("package enums");
      expect(content).toContain("Pending");
      expect(content).toContain("Shipped");
      expect(content).toContain("Delivered");
    });

    test("returns empty array when no enums exist", async () => {
      const entities: Entity[] = [
        {
          name: "User",
          fields: [{ name: "email", type: "text" }],
        },
      ];

      const files = await generator.generateEnums(entities, "rest");
      expect(files).toHaveLength(0);
    });
  });

  describe("index module generation", () => {
    test("generates route registration file", async () => {
      const entities: Entity[] = [
        { name: "User", fields: [{ name: "email", type: "text" }] },
        { name: "Post", fields: [{ name: "title", type: "text" }] },
      ];

      const files = await generator.generateIndexModule(entities, "rest");

      expect(files[0].path).toBe("routes/routes.go");
      const content = files[0].content;
      expect(content).toContain("package routes");
    });

    describe("http flag suppression (cli#95)", () => {
      test("http:false skips handler + route registration but keeps service and model", async () => {
        const entities: Entity[] = [
          { name: "User", http: false, fields: [{ name: "email", type: "text" }] },
          { name: "Post", fields: [{ name: "title", type: "text" }] },
        ];

        const files = await generator.generateIndexModule(entities, "rest");
        const routes = files.find((f) => f.path === "routes/routes.go")!.content;
        const registry = files.find((f) => f.path === "models/registry.go")!.content;

        // User is suppressed from all handler/route wiring
        expect(routes).not.toContain("UserHandler");
        expect(routes).not.toContain("NewUserHandler");
        // Post keeps its route registration (local var is camelCase)
        expect(routes).toContain("postHandler.RegisterRoutes(r)");
        expect(routes).toContain("handlers.NewPostHandler");
        // User service is still wired (model + service are always generated)
        expect(routes).toContain("UserService");
        expect(routes).toContain("NewUserService(db)");
        // User model is still registered for AutoMigrate
        expect(registry).toContain("&User{}");
        expect(registry).toContain("&Post{}");
      });

      test("all entities http:false drops the unused handlers import", async () => {
        const entities: Entity[] = [
          { name: "User", http: false, fields: [{ name: "email", type: "text" }] },
        ];

        const files = await generator.generateIndexModule(entities, "rest");
        const routes = files.find((f) => f.path === "routes/routes.go")!.content;

        expect(routes).not.toContain('"app/autogen/handlers"');
        expect(routes).toContain('"app/autogen/services"');
        // no handler construction or route registration at all
        expect(routes).not.toContain("handlers.New");
        expect(routes).not.toContain(".RegisterRoutes");
      });

      test("top-level http default is honored via opts, entity override wins", async () => {
        const entities: Entity[] = [
          { name: "User", fields: [{ name: "email", type: "text" }] },
          { name: "Post", http: true, fields: [{ name: "title", type: "text" }] },
        ];

        // default http:false suppresses User; Post overrides back to true
        const files = await generator.generateIndexModule(entities, "rest", {
          http: false,
        });
        const routes = files.find((f) => f.path === "routes/routes.go")!.content;

        expect(routes).not.toContain("UserHandler");
        expect(routes).toContain("postHandler.RegisterRoutes(r)");
      });
    });
  });

  describe("validation", () => {
    test("supported types do not produce warnings", () => {
      const config = createConfig([
        {
          name: "Test",
          fields: [
            { name: "a", type: "text" },
            { name: "b", type: "integer" },
            { name: "c", type: "boolean" },
            { name: "d", type: "date" },
            { name: "e", type: "json" },
            { name: "f", type: "float" },
          ],
        },
      ]);

      const result = generator.validateConfig(config);
      expect(result.warnings).toHaveLength(0);
      expect(result.errors).toHaveLength(0);
    });

    test("refuses a second foreign key on a column instead of dropping it", () => {
    const config = createConfig([
      { name: "Patient", fields: [] },
      { name: "Vital", fields: [{ name: "patient_id", type: "integer" }], foreignKeys: [{ name: "vital_patient_fk2", column: "patient_id", to: "Patient" }] },
    ]);
    expect(generator.validateConfig(config).errors).toEqual([
      expect.stringContaining('Vital sets "foreignKeys". The Go generator'),
    ]);
  });

  test("refuses a generated column instead of declaring a plain one", () => {
      const config = createConfig([{ name: "Line", fields: [{ name: "total", type: "integer", generated: "quantity * 2" }] }]);
      expect(generator.validateConfig(config).errors).toEqual([
        expect.stringContaining('Line.total sets "generated". The Go generator'),
      ]);
    });

    test("unsupported type is refused", () => {
      const config = createConfig([
        {
          name: "Test",
          fields: [{ name: "data", type: "bytea" as any }],
        },
      ]);

      const result = generator.validateConfig(config);
      expect(
        result.errors.some((e) => e.includes('does not support field type "bytea"'))
      ).toBe(true);
    });

    test("empty entities produces error", () => {
      const config = createConfig([]);
      const result = generator.validateConfig(config);
      expect(
        result.errors.some((e) => e.includes("No entities defined"))
      ).toBe(true);
    });
  });

  describe("emitEvents / domain events manifest (cli#82)", () => {
    test("entity with emitEvents:true emits a single event-emitting manifest", async () => {
      const entity: Entity = {
        name: "Product",
        emitEvents: true,
        fields: [{ name: "title", type: "text" }],
      };

      const files = await generator.generateDomainEvents([entity], "rest", {});

      expect(files).toHaveLength(1);
      expect(files[0].path).toBe("events/event_emitting_entities.go");

      const content = files[0].content;
      expect(content).toContain("package events");
      expect(content).toContain('import "app/autogen/models"');
      expect(content).toContain("var EventEmittingModels = []interface{}{");
      expect(content).toContain("models.Product{},");
      expect(content).toContain("var EventEmittingEntityNames = []string{");
      expect(content).toContain('"Product",');

      // No engine code is generated (engine lives in the library).
      expect(content).not.toContain("AfterCreate");
      expect(content).not.toContain("type DomainEvent");
      expect(content).not.toContain("func RegisterHooks");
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
      expect(content).toContain("models.Order{},");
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

  // ---------------------------------------------------------------------------
  // PostgREST / Supabase query dialect (parity with TS #36/#56-#60)
  // ---------------------------------------------------------------------------
  describe("PostgREST dialect query util", () => {
    let query: string;
    let types: string;

    beforeAll(async () => {
      const files = await generator.generateQueryUtils([], "rest");
      query = findFileContent(files, "query.go")!;
      types = findFileContent(files, "types.go")!;
    });

    test("parses PostgREST regardless of the presence of the header", () => {
      expect(query).toContain("func ParseQuery(");
      expect(query).toContain('case "", "postgrest":');
      expect(query).toContain("return parsePostgrestParams(params)");
      expect(query).toContain("postgrestEquivalent");
      expect(query).not.toContain("func DetectDialect(");
    });

    test("emits the full PostgREST operator map (eq..in) and not.<op>", () => {
      for (const op of [
        "eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike",
      ]) {
        expect(query).toContain(`"${op}":`);
      }
      expect(query).toContain('case "in":');
      expect(query).toContain("postgrestNotMap");
      // is.null / is.true handling
      expect(query).toContain(`case "is":`);
      expect(query).toContain("$isnull");
      expect(query).toContain("$notnull");
    });

    test("rejects deferred operators (cs/cd/ov/fts) clearly", () => {
      expect(query).toContain("deferredPostgrestOps");
      for (const op of ["cs", "cd", "ov", "fts"]) {
        expect(query).toContain(`"${op}": true`);
      }
      expect(query).toContain("not yet supported");
    });

    test("like/ilike translate * wildcard to % and apply verbatim", () => {
      expect(query).toContain(`strings.ReplaceAll(rest, "*", "%")`);
      expect(query).toContain(`case "$like":`);
      expect(query).toContain(`case "$ilike":`);
      expect(query).toContain("ILIKE");
    });

    test("parses or=()/and=() logical groups (#56)", () => {
      expect(query).toContain("parsePostgrestGroup");
      expect(query).toContain("FilterGroup");
      expect(query).toContain("buildGroupExpr");
    });

    test("select aliases stay separate from database columns (#57)", () => {
      expect(query).toContain("ParsePostgrestSelect");
      expect(query).toContain("out[field.Output] = values[field.Column]");
    });

    test("order carries nullsfirst/nullslast", () => {
      expect(query).toContain("parsePostgrestOrder");
      expect(query).toContain("NULLS FIRST");
      expect(query).toContain("NULLS LAST");
    });

    test("PostgREST offset windows the list without a legacy envelope", () => {
      expect(query).toContain("query.Offset(opts.Offset).Limit(opts.Limit)");
      expect(types).not.toContain("PaginatedResult");
      expect(types).not.toContain("Bare bool");
    });

    test("unknown column on postgrest path is a *QueryError => 400 (#60)", () => {
      expect(query).toContain("type QueryError struct");
      expect(query).toContain("func AsQueryError(");
      expect(query).toContain(`queryErr("Unknown column '%s' in query"`);
    });

    test("does not emit legacy parsers or legacy paging options", () => {
      for (const name of ["ParseQueryParams", "parseNestjsxParams", "parseFilterParam", "parseSortParam", "parseJoinParam"]) {
        expect(query).not.toContain(`func ${name}(`);
      }
      expect(types).not.toContain("OrFilters");
      expect(types).not.toContain("PageCount");
    });
  });

  describe("PostgREST dialect handler + service wiring", () => {
    const entity: Entity = {
      name: "Widget",
      fields: [
        { name: "name", type: "text" },
        { name: "count", type: "integer" },
      ],
    };

    test("handler threads header + query into ParseQuery and 400s on error", async () => {
      const files = await generator.generateController({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
        relationshipMap: {},
      });
      const content = files[0].content;
      expect(content).toContain(
        `utils.ParseQuery(c.Request.URL.Query(), c.GetHeader("X-Crud-Dialect"))`
      );
      expect(content).toContain("http.StatusBadRequest");
      expect(content).toContain("FindAllBareWithCount");
      expect(content).toContain("c.JSON(status, rows)");
      expect(content).not.toContain("PaginatedResponse");
      expect(content).toContain("utils.AsQueryError");
    });

    test("service emits FindAll returning a bare slice and propagating query errors", async () => {
      const files = await generator.generateService({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
        relationshipMap: {},
      });
      const content = files[0].content;
      expect(content).toContain(
        "func (s *WidgetService) FindAll(ctx context.Context, opts utils.QueryOptions) ([]dto.WidgetResponse, error)"
      );
      expect(content).toContain("utils.ApplyQueryE(");
      expect(content).not.toContain("PaginatedResponse");
    });
  });

  describe("the database matches apso migrate's", () => {
    let files: Map<string, string>;
    beforeAll(async () => {
      files = await generateAll("go", parityFixture);
    });

    test("columns keep their .apsorc names, types, NOT NULL and defaults", () => {
      const account = files.get("models/account.go")!;
      expect(account).toContain(
        'SeenAt *time.Time `gorm:"column:seenAt;type:timestamptz" json:"seenAt,omitempty"`'
      );
      expect(account).toContain('gorm:"column:lastLogin;type:timestamp"');
      expect(account).toContain('gorm:"column:greeting;type:text;not null;default:\'hi\'"');
      // gorm parses number and boolean defaults itself, so they go unquoted.
      expect(account).toContain('Visits *int64 `gorm:"column:visits;type:bigint;not null;default:0"');
      expect(account).toContain('gorm:"column:verified;type:boolean;not null;default:true"');
      expect(account).toContain('gorm:"column:planType;type:\\"account_planType_enum\\";default:\'premium\'"');
      expect(account).toContain('gorm:"column:code;type:character(3)"');
      expect(account).toContain('gorm:"column:score;type:double precision"');
      expect(account).toContain(
        'CreatedAt time.Time `gorm:"column:created_at;type:timestamp;not null;default:now();autoCreateTime"'
      );
    });

    test("relations use the DDL's key columns and join tables", () => {
      const post = files.get("models/post.go")!;
      expect(post).toContain('AuthorID uint `gorm:"column:authorId;type:integer;not null"');
      expect(post).toContain('Author *Account `gorm:"foreignKey:AuthorID;constraint:OnDelete:CASCADE"');
      expect(post).toContain('ProfileID *uint `gorm:"column:profileId;type:integer"');
      expect(post).toContain(
        'Tags []Tag `gorm:"many2many:post_tags_tag;joinForeignKey:postId;joinReferences:tagId"'
      );
      // The has-many side names the child's real foreign key field (to_name author).
      expect(files.get("models/account.go")).toContain('Posts []Post `gorm:"foreignKey:AuthorID"');
      expect(files.get("models/comment.go")).toContain(
        'DocumentID string `gorm:"column:documentId;type:uuid;not null"'
      );
      // An entity with no time field and no timestamps doesn't import time.
      expect(files.get("models/tag.go")).not.toContain('"time"');
      expect(files.get("dto/tag.go")).not.toContain('"time"');
    });

    test("DATABASE_SYNC runs the DDL writer's statements, not AutoMigrate", () => {
      const schema = files.get("models/schema.go")!;
      expect(schema).toContain("func Migrate(db *gorm.DB) error {");
      expect(schema).toContain('CREATE TABLE IF NOT EXISTS \\"account\\"');
      expect(schema).toContain(
        'ALTER TABLE \\"account\\" RENAME COLUMN \\"seen_at\\" TO \\"seenAt\\"'
      );
      expect(schema).toContain('"PostId": "postId",');
      expect(files.get("routes/routes.go")).toContain("models.UseNames(db)");
    });

    test("services filter, sort and update by the column names", () => {
      const service = files.get("services/account.go")!;
      expect(service).toContain('"seenAt": true,');
      expect(service).toContain('updates["seenAt"] = *input.SeenAt');
      expect(service).toContain('encoded, err := json.Marshal(input.Prefs)');
      expect(files.get("services/post.go")).toContain('"authorId": true,');
      expect(files.get("services/post.go")).toContain(
        "related := (&AccountService{}).toResponse(item.Author)"
      );
      const query = files.get("utils/query.go")!;
      expect(query).toContain("field = quoteColumn(field)");
      expect(query).toContain("scope := relationConditions(conds, embed.Filters)");
      expect(query).toContain("query = query.Preload(preloadName(path), scope)");
    });

    test("the create DTO requires NOT NULL fields with no default", () => {
      const dto = files.get("dto/account.go")!;
      expect(dto).toMatch(/Handle \*string `json:"handle,omitempty" validate:"required"`/);
      expect(dto).toMatch(/Greeting \*string `json:"greeting,omitempty"`/);
      expect(dto).toContain('ProfileID *uint `json:"profileId,omitempty"`');
    });
  });

  // Real go-toolchain compile check: generate a full sample service and build
  // it. Skipped automatically when `go` is not on PATH.
  describe("generated Go compiles (go build)", () => {
    const goAvailable = (() => {
      try {
        execFileSync("go", ["version"], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    })();

    const maybe = goAvailable ? test : test.skip;

    maybe(
      "sample service module builds cleanly with the postgrest dialect",
      async () => {
        const entity: Entity = {
          name: "Product",
          created_at: true,
          updated_at: true,
          fields: [
            { name: "name", type: "text" },
            { name: "price", type: "float" },
            { name: "active", type: "boolean" },
            { name: "tags", type: "array" },
            { name: "scores", type: "array", elementType: "integer" },
          ],
        };
        const entities = [entity];

        const files: { path: string; content: string }[] = [];
        files.push(
          ...(await generator.generateQueryUtils(entities, "rest"))
        );
        files.push(
          ...(await generator.generateEntity({
            entity,
            relationships: [],
            allEntities: entities,
            apiType: "rest",
          }))
        );
        files.push(
          ...(await generator.generateDto({
            entity,
            relationships: [],
            allEntities: entities,
            apiType: "rest",
          }))
        );
        files.push(
          ...(await generator.generateService({
            entity,
            relationships: [],
            allEntities: entities,
            apiType: "rest",
            relationshipMap: {},
          }))
        );
        files.push(
          ...(await generator.generateController({
            entity,
            relationships: [],
            allEntities: entities,
            apiType: "rest",
            relationshipMap: {},
          }))
        );
        files.push(
          ...(await generator.generateGuards(entities)),
          ...(await generator.generateIndexModule(entities, "rest"))
        );

        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-go-build-"));
        try {
          const base = path.join(dir, "autogen");
          for (const f of files) {
            const full = path.join(base, f.path);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, f.content);
          }

          // go.mod with the module path the templates import ("app/autogen/...").
          fs.writeFileSync(
            path.join(dir, "go.mod"),
            [
              "module app",
              "",
              "go 1.21",
              "",
              "require (",
              "\tgithub.com/gin-gonic/gin v1.9.1",
              "\tgithub.com/go-playground/validator/v10 v10.14.0",
              "\tgorm.io/gorm v1.25.2",
              ")",
              "",
            ].join("\n")
          );

          const env = {
            ...process.env,
            GOFLAGS: "-mod=mod",
            GOPROXY: process.env.GOPROXY || "https://proxy.golang.org,direct",
          };
          // Resolve deps then compile. If the network is unavailable this
          // throws and the test fails loudly (no silent skip).
          execFileSync("go", ["mod", "tidy"], { cwd: dir, env, stdio: "pipe" });
          execFileSync("go", ["build", "./..."], {
            cwd: dir,
            env,
            stdio: "pipe",
          });
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      },
      180_000
    );

    (goAvailable ? test.each : test.skip.each)([
      ["parity fixture (every field type and relation)", parityFixture],
      ["keys fixture (bigserial, caller-supplied uuid, shared enum type, composite keys)", keysFixture],
    ])(
      "the %s builds",
      async (_name, fixture) => {
        const files = await generateAll("go", fixture);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-go-build-"));
        try {
          for (const [file, content] of files) {
            const full = path.join(dir, "autogen", file);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, content);
          }
          fs.writeFileSync(
            path.join(dir, "go.mod"),
            [
              "module app",
              "",
              "go 1.23",
              "",
              "require (",
              "\tgithub.com/gin-gonic/gin v1.9.1",
              "\tgithub.com/go-playground/validator/v10 v10.16.0",
              "\tgithub.com/lib/pq v1.10.9",
              "\tgorm.io/gorm v1.25.5",
              ")",
              "",
            ].join("\n")
          );
          const env = {
            ...process.env,
            GOFLAGS: "-mod=mod",
            GOPROXY: process.env.GOPROXY || "https://proxy.golang.org,direct",
          };
          // The keys fixture also runs the request DTOs: a key onto a bigint id.
          const bigIntKeys = fixture === keysFixture;
          if (bigIntKeys)
            fs.writeFileSync(path.join(dir, "autogen/dto/bigint_key_test.go"), bigIntKeyTest);
          execFileSync("go", ["mod", "tidy"], { cwd: dir, env, stdio: "pipe" });
          execFileSync("go", ["build", "./..."], { cwd: dir, env, stdio: "pipe" });
          if (bigIntKeys)
            execFileSync("go", ["test", "./autogen/dto/"], { cwd: dir, env, stdio: "pipe" });
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      },
      180_000
    );
  });
});

// Four settings `apso import` writes, in a schema with every shape of key:
// test/fixtures/ddl/pygo-keys.apsorc.
describe("bigserial ids, caller-supplied uuid ids, enum type names and composite keys", () => {
  const input = parseApsorcV2(JSON.parse(fs.readFileSync(keysFixture).toString()));
  let files: Map<string, string>;

  beforeAll(async () => {
    files = await generateAll("go", keysFixture);
  });

  test("a duplicate key answers 409, and a text key column cannot hold a slash", () => {
    expect(files.get("utils/types.go")).toContain("func IsDuplicateKey(err error) bool {");
    const handler = files.get("handlers/rate_limit.go")!;
    // Create and Update, where a write can hit a key or unique value that exists.
    expect(handler.match(/if utils\.IsDuplicateKey\(err\) {\n\t\t\tc\.JSON\(http\.StatusConflict/g)).toHaveLength(2);
    // The router matches the decoded path, so "/" in a key could never be addressed.
    expect(files.get("dto/rate_limit.go")).toMatch(pattern('Bucket\\s+\\*?string\\s+`json:"bucket[^`]*validate:"[^"]*excludesall=/"`'));
    expect(files.get("dto/rate_limit.go")).not.toMatch(/Hits[^\n]*excludesall/);
  });

  test("none of the four is refused", () => {
    const config = createConfig(input.entities, input.relationshipMap);
    expect(new GoGenerator(config).validateConfig(config).errors).toEqual([]);
  });

  test("a bigserial id is BIGINT in the database and a string in the API", () => {
    // models.BigInt: BIGINT through Scan and Value, a JSON string out, a string or a number in.
    const bigInt = files.get("models/bigint.go")!;
    for (const method of [
      "func (b BigInt) MarshalJSON() ([]byte, error)",
      "func (b *BigInt) UnmarshalJSON(data []byte) error",
      "func (b *BigInt) Scan(src interface{}) error",
      "func (b BigInt) Value() (driver.Value, error)",
    ])
      expect(bigInt).toContain(method);
    expect(files.get("models/ledger.go")).toContain(
      'ID BigInt `gorm:"column:id;type:bigint;primaryKey;autoIncrement" json:"id"`'
    );
    expect(files.get("dto/ledger.go")).toMatch(/ID\s+models\.BigInt\s+`json:"id"`/);
    // A foreign key onto it is bigint too, and sent and read the same way.
    expect(files.get("models/entry.go")).toContain(
      'LedgerID BigInt `gorm:"column:ledgerId;type:bigint;not null" json:"ledgerId"`'
    );
    const dto = files.get("dto/entry.go")!;
    expect(dto).toContain('"app/autogen/models"\n');
    expect(dto).toContain('LedgerID models.BigInt `json:"ledgerId"`');
    expect(dto).toContain('LedgerID models.BigInt `json:"ledgerId" validate:"required"`');
    expect(dto).toContain('LedgerID *models.BigInt `json:"ledgerId,omitempty"`');
    // The ",string" tag would refuse a JSON number.
    expect([...files.values()].join("\n")).not.toContain(',string"');
    // A DTO with no bigint key does not import the models package.
    expect(files.get("dto/workspace.go")).not.toContain('"app/autogen/models"\n');
    // The path segment is read as 63 bits, not the default id's 32.
    expect(files.get("handlers/ledger.go")).toContain("strconv.ParseUint(id, 10, 63)");
    expect(files.get("handlers/entry.go")).toContain("strconv.ParseUint(id, 10, 32)");
    expect(files.get("models/entry.go")).toContain('ID uint `gorm:"column:id;type:integer;primaryKey;autoIncrement" json:"id"`');
  });

  test("a uuid id with no default is sent by the caller on create", () => {
    expect(files.get("models/profile.go")).toContain('ID string `gorm:"column:id;type:uuid;primaryKey" json:"id"`');
    expect(files.get("dto/profile.go")).toContain('ID string `json:"id" validate:"required,uuid"`');
    expect(files.get("services/profile.go")).toContain("\t\tID: input.ID,\n");
    // An id the database fills is not read from a create body.
    expect(files.get("services/workspace.go")).not.toContain("ID: input.ID");
  });

  test("enumName names the enum type, and two fields share one", () => {
    expect(files.get("models/ledger.go")).toContain('type:\\"review_state\\"');
    expect(files.get("models/entry.go")).toContain('type:\\"review_state\\"');
    // DATABASE_SYNC creates the shared type once.
    expect(files.get("models/schema.go")!.match(/CREATE TYPE \\"public\\"\.\\"review_state\\"/g)).toHaveLength(1);
  });

  test("a composite key gets one path segment per key column, in key order", () => {
    const handler = files.get("handlers/rate_limit.go")!;
    for (const route of ['GET("/:bucket/:window_start", h.FindOne)', 'PUT("/:bucket/:window_start", h.Update)', 'PATCH("/:bucket/:window_start", h.Update)', 'DELETE("/:bucket/:window_start", h.Delete)'])
      expect(handler).toContain(`group.${route}`);
    expect(handler).not.toContain("/:id");
    // List and create stay as they are.
    expect(handler).toContain('group.GET("", h.FindAll)');
    expect(handler).toContain('group.POST("", h.Create)');
    // Each segment is read as its column's type.
    expect(handler).toContain('key["bucket"] = c.Param("bucket")');
    expect(handler).toContain('v1, err := utils.ParseKeyTime(c.Param("window_start"))');
    expect(handler).toContain("// @Router       /rate-limits/{bucket}/{window_start} [get]");
    expect(files.get("utils/types.go")).toContain("func ParseKeyTime(s string) (time.Time, error)");

    const service = files.get("services/rate_limit.go")!;
    for (const method of ["FindOne(ctx context.Context, key map[string]interface{})", "Update(ctx context.Context, key map[string]interface{}, input *dto.RateLimitUpdate)", "Delete(ctx context.Context, key map[string]interface{})"])
      expect(service).toContain(method);
    expect(service).toContain("query.Where(key).First(&item)");
    expect(service).toContain("Model(&models.RateLimit{}).Where(key).Updates(updates)");
    expect(service).toContain("deleteQuery.Where(key).Delete(&models.RateLimit{})");
    // No "id" column to filter by or to answer with; the key columns come from the create body.
    expect(service).not.toContain('"id": true');
    expect(service).not.toContain("item.ID");
    expect(service).toContain("Bucket: input.Bucket,");
    expect(service).toContain("WindowStart: input.WindowStart,");
    // The path names the row: an update never writes a key column.
    expect(service).not.toContain('updates["bucket"]');
    expect(service).not.toContain('updates["window_start"]');
    expect(files.get("dto/rate_limit.go")).not.toMatch(/\bID\b/);
  });

  test("a primary relationship's id column follows the primary fields", () => {
    const handler = files.get("handlers/membership.go")!;
    expect(handler).toContain('group.GET("/:role/:workspaceId", h.FindOne)');
    expect(handler).toContain('v1, err := strconv.ParseInt(c.Param("workspaceId"), 10, 64)');
    expect(files.get("models/membership.go")).toContain(
      'WorkspaceID uint `gorm:"column:workspaceId;type:integer;primaryKey;not null" json:"workspaceId"`'
    );
    expect(files.get("services/membership.go")).not.toContain('updates["workspaceId"]');
    // Two primary relationships and no primary field: no id, the two columns in order.
    expect(files.get("handlers/favorite.go")).toContain('group.GET("/:workspaceId/:ledgerId", h.FindOne)');
    expect(files.get("models/favorite.go")).not.toMatch(/\bID (uint|int64|string) /);
    // One primary field is the whole key.
    expect(files.get("handlers/code.go")).toContain('group.GET("/:code", h.FindOne)');
  });

  test("every model's primary key is the DDL's: the same columns, each with the DDL's type", () => {
    const model = schemaModel(input);
    for (const entity of input.entities) {
      const table = tableName(entity);
      const pk = model.constraints.find((c) => c.kind === "pk" && c.table === table)!;
      const columns = model.tables.find((t) => t.name === table)!.columns;
      const tags = [...files.get(`models/${snakeCase(entity.name)}.go`)!.matchAll(/gorm:"([^`]*?)" json:/g)]
        .map((m) => m[1])
        .filter((tag) => tag.split(";").includes("primaryKey"));
      expect(tags.map((tag) => tag.match(/column:([^;]+)/)![1]).sort()).toEqual([...pk.columns].sort());
      for (const tag of tags) {
        const column = columns.find((c) => c.name === tag.match(/column:([^;]+)/)![1])!;
        expect(tag).toContain(`type:${column.type.toLowerCase().replace("timestamp with time zone", "timestamptz")}`);
      }
    }
  });

  test("a scoped composite-key row is matched on the tenant scope and its whole key", async () => {
    const setting = input.entities.find((e) => e.name === "Setting")!;
    const generator = new GoGenerator(createConfig(input.entities, input.relationshipMap));
    const [service] = await generator.generateService({
      entity: setting,
      relationships: input.relationshipMap.Setting,
      allEntities: input.entities,
      apiType: "rest",
      relationshipMap: input.relationshipMap,
      auth: { provider: "jwt", jwt: { issuer: "https://issuer.apso.test" }, claims: { workspaceId: "org_id" } } as any,
    });
    const body = (from: string, to: string) =>
      service.content.slice(service.content.indexOf(from), service.content.indexOf(to));
    // Each one-row method scopes the query first, then adds every key column to the same query.
    expect(body("func (s *SettingService) FindOne", "func (s *SettingService) Create")).toMatch(
      /query, _, scopeErr := s\.scoped\(ctx, query, "get"\)[\S\s]*query\.Where\(key\)\.First\(&item\)/
    );
    expect(body("func (s *SettingService) Update", "updates := make")).toMatch(
      /findQuery, scopeVals, scopeErr := s\.scoped\(ctx, findQuery, "update"\)[\S\s]*findQuery\.Where\(key\)\.First\(&item\)/
    );
    expect(body("func (s *SettingService) Delete", "func (s *SettingService) toResponse")).toMatch(
      /deleteQuery, _, scopeErr := s\.scoped\(ctx, deleteQuery, "delete"\)[\S\s]*deleteQuery\.Where\(key\)\.Delete\(&models\.Setting{}\)/
    );
  });

  test("an MCP tool of a composite-key entity takes one argument per key column", async () => {
    const entities = input.entities.map((e) =>
      ["RateLimit", "Ledger", "Entry", "Profile"].includes(e.name) ? ({ ...e, mcp: true } as Entity) : e
    );
    const generator = new GoGenerator(createConfig(entities, input.relationshipMap));
    const mcp = findFileContent(await generator.generateGuards(entities, undefined, input.relationshipMap), "routes/mcp.go")!;
    const tool = (name: string) => {
      const at = mcp.indexOf(`Name:        "${name}"`);
      const text = mcp.slice(at, mcp.indexOf("\t},", at));
      return {
        path: text.match(pattern('Path:\\s+"([^"]+)"'))![1],
        schema: JSON.parse(JSON.parse(text.match(pattern('json\\.RawMessage\\((".*")\\)'))![1])),
      };
    };
    for (const name of ["get_rate_limit", "delete_rate_limit"]) {
      expect(tool(name).path).toBe("/rate-limits/:bucket/:window_start");
      expect(tool(name).schema).toEqual({
        type: "object",
        properties: { bucket: { type: "string" }, "window_start": { type: "string", format: "date-time" } },
        required: ["bucket", "window_start"],
      });
    }
    expect(tool("update_rate_limit").schema.required).toEqual(["bucket", "window_start", "body"]);
    expect(Object.keys(tool("update_rate_limit").schema.properties)).toEqual(["bucket", "window_start", "body"]);
    // A bigint id, and a key onto one, is a string argument; a caller-supplied id is in the create body.
    expect(tool("get_ledger").schema.properties).toEqual({ id: { type: "string" } });
    expect(tool("create_entry").schema.properties.body.properties.ledgerId).toEqual({ type: "string", pattern: "^[0-9]+$" });
    expect(tool("create_profile").schema.properties.body.required).toEqual(["label", "id"]);
  });
});

// apsoai/cli#308
test("[308.9] the Go generator writes the back reference's foreign key when the pointer is declared first", async () => {
  const files = await generateAllFrom("go", workspaceApsorc(pointerFirst));
  expect(files.get("models/user.go")).toContain("gorm:\"column:workspaceId;type:integer");
});

// The schema scripts/auth-smoke.mjs generates with sign-in (its entities() and
// relationships() with an auth block).
const authSmokeSchema = {
  version: 2,
  rootFolder: "src",
  entities: [
    { name: "Organization", created_at: true, updated_at: true, mcp: ["read"], fields: [{ name: "name", type: "text" }] },
    { name: "Project", created_at: true, updated_at: true, scopeBy: "organizationId", mcp: ["read"], fields: [{ name: "title", type: "text" }] },
    { name: "Note", created_at: true, updated_at: true, scopeBy: "orgId", fields: [{ name: "body", type: "text" }, { name: "orgId", type: "integer", nullable: true }] },
    { name: "Task", created_at: true, updated_at: true, scopeBy: "project.organizationId", fields: [{ name: "title", type: "text" }] },
    { name: "Step", created_at: true, updated_at: true, scopeBy: "task.project.organizationId", fields: [{ name: "title", type: "text" }] },
    { name: "Ticket", created_at: true, updated_at: true, scopeBy: "organizationId", scopeOptions: { bypassRoles: ["support"] }, mcp: ["read"], fields: [{ name: "title", type: "text" }] },
    { name: "Invoice", created_at: true, updated_at: true, permissions: { read: ["owner"], delete: ["owner"] }, mcp: true, fields: [{ name: "total", type: "integer" }] },
    {
      name: "RolePermission",
      created_at: true,
      updated_at: true,
      scopeBy: "organizationId",
      permissions: { create: ["owner"], update: ["owner"], delete: ["owner"] },
      fields: [{ name: "role", type: "text" }, { name: "permission", type: "text" }],
    },
  ],
  relationships: [
    { from: "Organization", to: "Project", type: "OneToMany" },
    { from: "Project", to: "Task", type: "OneToMany" },
    { from: "Task", to: "Step", type: "OneToMany" },
    { from: "Organization", to: "Ticket", type: "OneToMany" },
    { from: "Project", to: "Ticket", type: "OneToMany", nullable: true },
    { from: "Organization", to: "Invoice", type: "OneToMany" },
    { from: "Organization", to: "RolePermission", type: "OneToMany" },
  ],
} as any;

// REST baseline for [318.5] from 7945ddb, updated for #303 in the entity
// handlers, entity services, utils/query.go and utils/types.go. #315 updates
// the Go scope helpers and the Project service. #326 updates the DTOs,
// handlers, services, and query helpers for PostgREST-only reads. #454 updates
// the scoped handler, service and scope helpers: the service checks the tenant.
const restBaseline: Record<string, string> = {
  "dto/organization.go": "1635dd589e04c4b8c1957c2cdc2754bcfe0a4851158769e64d84033681667090",
  "dto/project.go": "e194083e54e69e1fd19e7a39a5229eed1220706cce8d6cd5ea1e24903afee25b",
  "handlers/organization.go": "a310637b57c59577fe648c9e8584e2519fd2fc5d78a4036f62b9f4c2c35c775c",
  "handlers/project.go": "cf6e9d872f15db42b4b49e0021a60f48d03f3b068311828bb7880da90695076a",
  "handlers/scope.go": "4729bef1e01a69cc44d52d9b8820e1a2d4e44cbbe92287fa97f372c478dcba65",
  "models/bigint.go": "d9c1867b6641f1dd52586edc0fe389fc02fdfb81d220cb40715fdef471267cc2",
  "models/organization.go": "43e634644a82a5223c95387cc3c0164e2b28864b00d0f0adbd6675619cfc2484",
  "models/project.go": "9a86b9b5debea82bb192f9f766cb8ba1c7b0a989c8312f286b0c1f60923ea9fb",
  "models/registry.go": "c2562728ad1fe4d0b2aaa3eb32a0a32ba1c1c610b34dd66174615a42b0502f94",
  "models/schema.go": "ce7a0dce3ce7f0859c533650e29f925572bb75d4c66dc28131cf17ef1ed0b9e5",
  "middleware/request_log.go": "2993adf8135cbc6b7228f8d3652d03e7a15237194b1cbda56213108f06818775",
  "routes/routes.go": "f6c5b1203056e421e6cee403bf633551c31f33fcf02214dcf057171b852a6881",
  "services/organization.go": "be9d70904feccd77b6ce7542834ae88565807a5c06c53eea781671e769cdc43f",
  "services/project.go": "1875af63df40cb3294f50b3d99606e49aaabbb0d00deea5fff678b79c8117687",
  "services/scope.go": "0bcdc513acb4df896444dd37a1d589da1770baa14a2993c54ebdf1aad78dbc37",
  "utils/query.go": "550043bd4d34862e19f538276dea1d1ab1d30bd9e2e89acab4a27d636b3f58c5",
  "utils/types.go": "0626e981d57bf6ac770d88db0e9e9312adfcd9ac836a09c915c74937531174db"
};

const graphqlNoAuth = (apsorc: any) => generateAllFrom("go", apsorc, { apiType: "graphql" });

// gqlapi/schema.go from a generate run.
const schemaOf = async (files: Promise<Map<string, string>>) => {
  const generated = await files;
  return generated.get("gqlapi/schema.go")!;
};

// The Go text from a key in a map literal ("deleteProject") to the next entry.
const entry = (schema: string, map: string, name: string) => {
  const start = schema.indexOf(`${map}["${name}"] = `);
  if (start < 0) return "";
  const rest = schema.slice(start + 1);
  const next = rest.search(pattern('\\n\\t*(query|mutation)\\["'));
  return next < 0 ? rest : rest.slice(0, next);
};

// The field list of one GraphQL object type.
const objectType = (schema: string, name: string) => {
  const start = schema.indexOf(`Name: "${name}",\n`);
  return start < 0 ? "" : schema.slice(start, schema.indexOf("\n\t\t})", start));
};

test.each([
  ["Project", "Object", "Field"],
  ["NoteCreateInput", "InputObject", "InputObjectFieldConfig"],
])("objectType extracts only the fields of %s", (name, type, field) => {
  const fields = `Name: "${name}",
\t\t\tFields: graphql.${type === "Object" ? "Fields" : "InputObjectConfigFieldMap"}{
\t\t\t\t"orgId": &graphql.${field}{Type: graphql.NewNonNull(graphql.Int)},
\t\t\t},`;
  const schema = `
\t\tfirst := graphql.New${type}(graphql.${type}Config{
\t\t\t${fields}
\t\t})
\t\tnext := graphql.NewInputObject(graphql.InputObjectConfig{
\t\t\tName: "NoteUpdateInput",
\t\t\tFields: graphql.InputObjectConfigFieldMap{
\t\t\t\t"orgId": &graphql.InputObjectFieldConfig{Type: graphql.Int},
\t\t\t},
\t\t})
\t})`;
  expect(objectType(schema, name)).toBe(fields);
});

// Write a Go module and run go build or test one package.
const goBuild = (files: Map<string, string>, testPackage?: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-go-graphql-"));
  try {
    for (const [file, content] of files) {
      const full = path.join(dir, "autogen", file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    fs.writeFileSync(path.join(dir, "go.mod"), "module app\n\ngo 1.23\n");
    const env = { ...process.env, GOFLAGS: "-mod=mod", GOPROXY: process.env.GOPROXY || "https://proxy.golang.org,direct" };
    const tidy = spawnSync("go", ["mod", "tidy"], { cwd: dir, env, encoding: "utf8" });
    if (tidy.status !== 0) throw new Error(tidy.stderr || tidy.error?.message);
    const result = spawnSync("go", testPackage ? ["test", testPackage] : ["build", "./..."], { cwd: dir, env, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.error?.message ?? (result.stdout + result.stderr));
    return fs.readFileSync(path.join(dir, "go.mod"), "utf8");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

(spawnSync("go", ["version"]).status === 0 ? test : test.skip)(
  "[406] generated Go request logs cover REST and MCP once per HTTP request",
  async () => {
    const files = await generateAllFrom("go", {
      version: 2,
      apiType: ApiType.Rest,
      rootFolder: "src",
      entities: [{ name: "Sample", mcp: ["read"], fields: [{ name: "title", type: "text" }] }],
      relationships: [],
    });
    files.set("routes/request_log_test.go", fs.readFileSync(
      path.join(__dirname, "../../fixtures/go-request-log_test.go"), "utf8"
    ));
    goBuild(files, "./autogen/routes");
  },
  120_000
);

// A Go project from the generate command, with its modules resolved (apsoai/cli#495).
(spawnSync("go", ["version"]).status === 0 ? describe : describe.skip)("the MCP endpoint of a deployed Go service", () => {
  const cwd = process.cwd();
  let dir: string;
  let jwks: http.Server;
  let env: NodeJS.ProcessEnv;
  const results: Record<"hosted" | "local", string> = { hosted: "", local: "" };
  const goMod = () => fs.readFileSync(path.join(dir, "go.mod")).toString();

  const generate = async () => {
    const log = jest.spyOn(console, "log").mockReturnValue();
    process.chdir(dir);
    try {
      await Generate.run(["--language", "go"]);
    } finally {
      process.chdir(cwd);
      log.mockRestore();
    }
  };
  // Asynchronous, so the JWKS server in this process can answer.
  const go = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    new Promise<{ ok: boolean; output: string }>((resolve) => {
      execFile("go", args, { cwd: dir, env: { ...env, ...extra } }, (error, stdout, stderr) =>
        resolve({ ok: !error, output: stdout + stderr })
      );
    });

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-go-mcp-host-"));
    fs.mkdirSync(path.join(dir, "cmd"));
    fs.writeFileSync(path.join(dir, "cmd", "main.go"), GO_MAIN);
    fs.writeFileSync(path.join(dir, "go.mod"), "module app\n\ngo 1.25.0\n");
    fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify({
      version: 2,
      rootFolder: ".",
      language: "go",
      apiType: "Rest",
      auth: { provider: "jwt", jwt: { issuer: "https://issuer.example.com/", audience: "api" }, claims: { organizationId: "orgId" } },
      entities: [{ name: "LineItem", mcp: true, fields: [{ name: "total", type: "integer" }] }],
      relationships: [],
    }));

    const [trusted, other] = [0, 1].map(() => crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }));
    const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const token = (key: crypto.KeyObject) => {
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const claims = { iss: "https://issuer.example.com/", aud: "api", sub: "user_1", orgId: "org_a", exp };
      const text = `${segment({ alg: "RS256", typ: "JWT", kid: "k1" })}.${segment(claims)}`;
      return `${text}.${crypto.sign("RSA-SHA256", Buffer.from(text), key).toString("base64url")}`;
    };
    const keys = [{ ...trusted.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }];
    jwks = http.createServer((_, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ keys }));
    });
    await new Promise<void>((resolve) => {
      jwks.listen(0, "127.0.0.1", resolve);
    });

    env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !/^(APSO_|AUTH_|AWS_LAMBDA_|MCP_)/.test(name))
      ),
      GOFLAGS: "-mod=mod",
      GOPROXY: process.env.GOPROXY || "https://proxy.golang.org,direct",
      APSO_API_KEY: "fixture-service-key",
      AUTH_JWKS_URI: `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/jwks`,
      TEST_USER_TOKEN: token(trusted.privateKey),
      TEST_FORGED_TOKEN: token(other.privateKey),
    };

    await generate();
    // Outside autogen/, where a second generation refuses a file it did not write.
    fs.mkdirSync(path.join(dir, "mcphost"));
    fs.copyFileSync(
      path.join(__dirname, "../../fixtures/go-mcp-host_test.go"),
      path.join(dir, "mcphost", "host_test.go")
    );
    const tidy = await go(["mod", "tidy"]);
    if (!tidy.ok) throw new Error(tidy.output);
    const args = ["test", "-count=1", "-v", "-run", "TestMCPHost", "./mcphost"];
    const hosted = await go(args, { AWS_LAMBDA_FUNCTION_NAME: "my-service" });
    const local = await go(args);
    results.hosted = hosted.output;
    results.local = local.output;
  }, 300_000);

  afterAll(() => {
    jwks?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const expectPassed = (mode: "hosted" | "local", cases: string[]) => {
    for (const name of cases) expect(results[mode]).toContain(`--- PASS: TestMCPHost/${name} (`);
  };

  test("[495.1] answers a signed-in request with a public Host header on a hosted service", () => {
    expectPassed("hosted", ["495.1"]);
  });

  test("[495.2] answers a signed-in request with a localhost Host header in local development", () => {
    expectPassed("local", ["495.2"]);
  });

  test("[495.3] refuses a hosted request that has no valid credential", () => {
    expectPassed("hosted", ["495.3_no_credential", "495.3_other_key", "495.3_API_key"]);
  });

  test("[495.4] keeps the localhost protection when the service is not hosted", () => {
    expectPassed("local", ["495.4"]);
  });

  test("[495.5] answers an API key on the internal address of a hosted service", () => {
    expectPassed("hosted", ["495.5"]);
  });

  test("[495.11] refuses a hosted internal request that has no valid API key", () => {
    expectPassed("hosted", ["495.11_no_credential", "495.11_incorrect_key", "495.11_user_token"]);
  });

  test("[495.7] keeps the pinned version after go mod tidy and a second generation", async () => {
    const tidied = goMod();
    expect(tidied.split("github.com/modelcontextprotocol/go-sdk v1.9.1")).toHaveLength(2);
    await generate();
    expect(goMod()).toBe(tidied);
  });
});

// apiType "Graphql" (apsoai/cli#318): a GraphQL endpoint at POST /api/graphql
// whose resolvers call the generated services and the shared access check.
describe("GraphQL for Go (cli#318)", () => {
  const jwtAuth = {
    provider: "jwt",
    jwt: { issuer: "https://issuer.apso.test/auth/v1", audience: "authenticated" },
    claims: { workspaceId: "app_metadata.org_id", roles: "app_metadata.roles" },
  } as const;
  const twoEntities = {
    version: 2,
    rootFolder: "src",
    entities: [
      { name: "Organization", fields: [{ name: "name", type: "text" }] },
      {
        name: "Project",
        scopeBy: "organizationId",
        permissions: { delete: ["owner"] },
        fields: [{ name: "title", type: "text" }],
      },
    ],
    relationships: [{ from: "Project", to: "Organization", type: "ManyToOne" }],
  } as any;
  const generator = new GoGenerator(createConfig([]));
  const graphql = (apsorc: any, auth: any = jwtAuth) =>
    generateAllFrom("go", apsorc, { apiType: "graphql", auth });

  test("[318.1] generates gqlapi/schema.go with a query and mutations for every entity, mounted behind the auth guard", async () => {
    const files = await graphql(twoEntities);
    const schema = files.get("gqlapi/schema.go");
    expect(schema).toBeDefined();
    for (const name of ["organizations", "organization", "projects", "project"])
      expect(schema).toContain(`query["${name}"] = `);
    for (const name of ["createProject", "updateProject", "deleteProject", "createOrganization", "updateOrganization", "deleteOrganization"])
      expect(schema).toContain(`mutation["${name}"] = `);
    const routes = files.get("routes/routes.go")!;
    const mount = routes.indexOf(`r.POST("/graphql", gqlapi.Handler(db))`);
    expect(mount).toBeGreaterThan(routes.indexOf("r.Use(middleware.AuthMiddleware(db))"));
    expect(routes.indexOf("r.Use(middleware.AuthMiddleware(db))")).toBeGreaterThan(-1);
    // After the permission check too, when the schema has permissions.
    expect(mount).toBeGreaterThan(routes.indexOf("r.Use(middleware.PermissionMiddleware(db, r.BasePath()))"));
    expect(routes.indexOf("r.Use(middleware.PermissionMiddleware(db, r.BasePath()))")).toBeGreaterThan(-1);
    expect(routes).toContain(`"app/autogen/gqlapi"`);
  });

  test("[318.2] resolvers call the existing services and the shared access check", async () => {
    const files = await graphql(twoEntities);
    const schema = files.get("gqlapi/schema.go")!;
    const resolvers = schema.split("Resolve: func(p graphql.ResolveParams)").slice(1);
    // Five operations for each of the two entities.
    expect(resolvers).toHaveLength(10);
    for (const r of resolvers) expect(r).toMatch(/^[^]*?middleware\.Authorize\(p\.Context, db, "[a-z-]+", "(read|create|update|delete)"\)/);
    const del = entry(schema, "mutation", "deleteProject");
    expect(del).toContain(`middleware.Authorize(p.Context, db, "projects", "delete")`);
    expect(del).toContain("projectService.Delete(p.Context");
    expect(entry(schema, "query", "projects")).toContain(`middleware.Authorize(p.Context, db, "projects", "read")`);
    expect(entry(schema, "mutation", "createOrganization")).toContain(`middleware.Authorize(p.Context, db, "organizations", "create")`);
    expect(schema).not.toContain("db.Where");
    expect(schema).not.toContain("db.Table");
    // One rule decision: PermissionMiddleware and Authorize (through ruleCheck) both call deniedRule.
    const permission = files.get("middleware/permission.go")!;
    const auth = files.get("middleware/auth.go")!;
    const middlewareBody = permission.slice(permission.indexOf("func PermissionMiddleware("));
    expect(middlewareBody).toContain("deniedRule(db, a, ");
    expect(permission).toMatch(/func init\(\) {\n\truleCheck = func\([^)]*\) error {\n\t\tif r := deniedRule\(/);
    const authorize = auth.slice(auth.indexOf("func Authorize("));
    expect(authorize).toContain("ruleCheck(db, a, route, op)");
    expect(auth).toContain("var ruleCheck func(");
  });

  test("[318.3] GraphQL types carry the columns and foreign key ids and no relation fields", async () => {
    const schema = await schemaOf(graphql(twoEntities));
    const project = objectType(schema, "Project");
    const organization = objectType(schema, "Organization");
    expect(project).toContain(`"organizationId": `);
    expect(project).toContain(`"title": `);
    expect(project).not.toContain(`"organization": `);
    expect(organization).toContain(`"name": `);
    expect(organization).not.toContain(`"projects": `);
  });

  test("[318.4] validateConfig gives no limited-support warning for apiType graphql", () => {
    const result = generator.validateConfig({
      ...createConfig([{ name: "Organization", fields: [{ name: "name", type: "text" }] }]),
      apiType: "graphql",
    });
    expect(result.warnings.some((w) => w.includes("GraphQL support for Go is limited"))).toBe(false);
    expect(result.errors).toEqual([]);
  });

  test("[318.5] REST output has no GraphQL and matches the release baseline except middleware/auth.go and middleware/permission.go", async () => {
    const files = await generateAllFrom("go", twoEntities, { apiType: "rest", auth: jwtAuth as any });
    expect([...files.keys()].filter((f) => f.startsWith("gqlapi/"))).toEqual([]);
    expect(files.get("routes/routes.go")!.toLowerCase()).not.toContain("graphql");
    // A later change that edits the REST output on purpose updates this list.
    const hashes = Object.fromEntries(
      [...files]
        .filter(([f]) => !["middleware/auth.go", "middleware/permission.go"].includes(f))
        .map(([f, content]) => [f, crypto.createHash("sha256").update(stripLockHeaderLine(content)).digest("hex")])
    );
    expect(hashes).toEqual(restBaseline);
  });

  test("[318.13] an entity with http false has no GraphQL operations", async () => {
    const schema = await schemaOf(
      graphql({
        ...twoEntities,
        entities: [...twoEntities.entities, { name: "AuditLog", http: false, fields: [{ name: "action", type: "text" }] }],
      })
    );
    expect(schema).not.toContain("auditLogs");
    expect(schema).not.toContain("createAuditLog");
    expect(schema).not.toContain("NewAuditLogService");
  });

  test("[318.14] an entity whose plural is its singular gets distinct operation names", async () => {
    const schema = await schemaOf(
      graphqlNoAuth({ version: 2, rootFolder: "src", entities: [{ name: "Species", fields: [{ name: "name", type: "text" }] }], relationships: [] })
    );
    expect(schema).toContain(`query["speciesList"] = `);
    expect(entry(schema, "query", "speciesList")).toContain("speciesService.FindAll(p.Context");
    expect(schema).toContain(`query["species"] = `);
    expect(entry(schema, "query", "species")).toContain("speciesService.FindOne(p.Context");
  });

  test("validateConfig refuses two entities whose GraphQL names collide, and names both", () => {
    const result = generator.validateConfig({
      ...createConfig([
        { name: "Specie", fields: [{ name: "name", type: "text" }] },
        { name: "Species", fields: [{ name: "name", type: "text" }] },
      ]),
      apiType: "graphql",
    });
    expect(result.errors).toEqual([expect.stringMatching(/Specie.*Species|Species.*Specie/)]);
    // REST has no GraphQL names, so the same entities are fine there.
    expect(
      generator.validateConfig(
        createConfig([
          { name: "Specie", fields: [{ name: "name", type: "text" }] },
          { name: "Species", fields: [{ name: "name", type: "text" }] },
        ])
      ).errors
    ).toEqual([]);
  });

  test("validateConfig refuses a primary key column named input, which the update mutation uses", () => {
    const result = generator.validateConfig({
      ...createConfig([
        { name: "Sample", fields: [{ name: "input", type: "text", primary: true }, { name: "value", type: "text" }] },
      ]),
      apiType: "graphql",
    });
    expect(result.errors).toEqual([expect.stringContaining("Sample.input")]);
    // REST has no input argument, so the same entity is fine there.
    expect(
      generator.validateConfig(
        createConfig([{ name: "Sample", fields: [{ name: "input", type: "text", primary: true }, { name: "value", type: "text" }] }])
      ).errors
    ).toEqual([]);
  });

  test("allows a primary key named input when there is no update mutation", async () => {
    const entities: Entity[] = [{ name: "Sample", fields: [{ name: "input", type: "text", primary: true }] }];
    const result = generator.validateConfig({ ...createConfig(entities), apiType: "graphql" });
    expect(result.errors).toEqual([]);
    const schema = await schemaOf(graphqlNoAuth({ version: 2, rootFolder: "src", entities, relationships: [] }));
    const keyArgs = schema.split("sampleKeyArgs :=")[1].split("sampleKey :=")[0];
    expect(keyArgs).toContain('"input": &graphql.ArgumentConfig');
    expect(entry(schema, "query", "sample")).toContain("Args: sampleKeyArgs");
    expect(entry(schema, "mutation", "updateSample")).toBe("");
  });

  test("a non-null scopeBy column is optional in the create input", async () => {
    const files = await graphql({
      version: 2,
      rootFolder: "src",
      entities: [{ name: "Note", scopeBy: "orgId", fields: [{ name: "body", type: "text" }, { name: "orgId", type: "integer" }] }],
      relationships: [],
    });
    // REST and GraphQL share the DTO, and the service sets the tenant after it is validated.
    const createDto = files.get("dto/note.go")!.split("type NoteCreate struct")[1].split("}")[0];
    expect(createDto).toContain(`OrgId *int \`json:"orgId,omitempty"\``);
    const schema = files.get("gqlapi/schema.go")!;
    // Decision 15: the service sets the tenant, so GraphQL does not require it.
    const input = objectType(schema, "NoteCreateInput");
    expect(input).toContain(`"orgId": &graphql.InputObjectFieldConfig{Type: graphql.Int}`);
    const create = schema.split('mutation["createNote"]')[1].split('mutation["')[0];
    expect(create).toContain("validate.Struct(input)");
  });

  test("an entity with no scopeBy column keeps the full create validation", async () => {
    const files = await graphql({
      version: 2,
      rootFolder: "src",
      entities: [{ name: "Memo", fields: [{ name: "body", type: "text" }] }],
      relationships: [],
    });
    const create = files.get("gqlapi/schema.go")!.split('mutation["createMemo"]')[1].split('mutation["')[0];
    expect(create).toContain("validate.Struct(input)");
  });

  test("an entity with nothing to update gets no update mutation", async () => {
    const schema = await schemaOf(
      graphqlNoAuth({ version: 2, rootFolder: "src", entities: [{ name: "Ping", fields: [] }], relationships: [] })
    );
    expect(schema).toContain(`mutation["createPing"] = `);
    expect(schema).not.toContain("updatePing");
    expect(schema).not.toContain("PingUpdateInput");
  });

  test("[318.25] the name check reserves no update input for an entity with no update mutation", async () => {
    const apsorc = {
      version: 2,
      rootFolder: "src",
      entities: [
        { name: "Signal", fields: [] },
        { name: "SignalUpdateInput", fields: [{ name: "note", type: "text" }] },
      ],
      relationships: [],
    } as any;
    const { entities, relationshipMap } = parseApsorcV2(apsorc);
    const result = generator.validateConfig({ ...createConfig(entities), relationshipMap, apiType: "graphql" });
    expect(result.errors.filter((e) => e.includes("SignalUpdateInput"))).toEqual([]);
    const schema = await schemaOf(graphqlNoAuth(apsorc));
    const create = entry(schema, "mutation", "createSignal");
    expect(create).not.toBe("");
    expect(create).not.toContain("Args:");
    expect(schema).not.toContain("SignalCreateInput");
    expect(schema).not.toContain(`mutation["updateSignal"]`);
    expect(schema).toContain(`mutation["updateSignalUpdateInput"] = `);
  });

  test("the name check still refuses a create input name that the template writes", () => {
    const result = generator.validateConfig({
      ...createConfig([
        { name: "Signal", fields: [{ name: "level", type: "text" }] },
        { name: "SignalCreateInput", fields: [{ name: "note", type: "text" }] },
      ]),
      apiType: "graphql",
    });
    expect(result.errors).toEqual([expect.stringContaining('"SignalCreateInput"')]);
  });

  test.each(["Query", "Mutation", "JSON", "ID", "__Schema"])(
    "[318.27] validateConfig refuses the entity %s, whose name is a reserved GraphQL type name",
    (name) => {
      const result = generator.validateConfig({
        ...createConfig([{ name, fields: [{ name: "label", type: "text" }] }]),
        apiType: "graphql",
      });
      expect(result.valid).toBe(false);
      expect(result.errors).toEqual([expect.stringContaining(name)]);
      // REST has no GraphQL type names, so the same entity is fine there.
      expect(generator.validateConfig(createConfig([{ name, fields: [{ name: "label", type: "text" }] }])).errors).toEqual([]);
    }
  );

  test("[318.27] apso generate writes no file when an entity is named Query", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-go-graphql-query-"));
    const cwd = process.cwd();
    const exitCode = process.exitCode;
    try {
      fs.writeFileSync(
        path.join(dir, ".apsorc"),
        JSON.stringify({
          version: 2,
          rootFolder: "src",
          language: "go",
          apiType: "Graphql",
          entities: [{ name: "Query", fields: [{ name: "label", type: "text" }] }],
          relationships: [],
        })
      );
      process.chdir(dir);
      jest.spyOn(console, "log").mockReturnValue();
      jest.spyOn(console, "error").mockReturnValue();
      process.exitCode = undefined;
      await expect(Generate.run(["--language", "go"])).rejects.toThrow(/Query/);
      expect(process.exitCode).toBe(1);
      expect(fs.readdirSync(dir)).toEqual([".apsorc"]);
    } finally {
      // oclif sets process.exitCode when the command fails; a leaked code makes the jest run exit 1.
      process.exitCode = exitCode;
      process.chdir(cwd);
      jest.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the auth-entity-routes removal of the break-each-rule job applies to the generated auth.go and turns off the REST and GraphQL refusal", async () => {
    const files = await generateAllFrom(
      "go",
      {
        version: 2,
        rootFolder: "src",
        entities: [
          { name: "User", fields: [{ name: "email", type: "text" }] },
          { name: "Session", fields: [{ name: "token", type: "text" }, { name: "expiresAt", type: "timestamptz" }] },
          { name: "Project", fields: [{ name: "title", type: "text" }] },
        ],
        relationships: [{ from: "Session", to: "User", type: "ManyToOne" }],
      } as any,
      { apiType: "graphql", auth: { provider: "better-auth", url: "http://127.0.0.1:3000/api/auth" } as any }
    );
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "go-mutation-"));
    try {
      const authFile = path.join(dir, "autogen", "middleware", "auth.go");
      fs.mkdirSync(path.dirname(authFile), { recursive: true });
      fs.writeFileSync(authFile, files.get("middleware/auth.go")!);
      expect(files.get("middleware/auth.go")).toContain("authEntityRoutes = map[string]bool{");
      const script = path.resolve(__dirname, "../../../scripts/access-mutations.mjs");
      const run = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", `const m = await import(${JSON.stringify("file://" + script)}); m.mutate(process.argv[1], "go");`, dir],
        { encoding: "utf8", env: { ...process.env, AUTH_SMOKE_MUTATION: "auth-entity-routes" } }
      );
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      // REST (AuthMiddleware) and GraphQL (Authorize) both ask serviceOnlyRoute, so one removal turns off both.
      const auth = fs.readFileSync(authFile, "utf8");
      const body = auth.slice(auth.indexOf("func serviceOnlyRoute("));
      expect(body.slice(0, body.indexOf("\n}\n"))).not.toContain("authEntityRoutes[");
      expect(auth).toContain("serviceOnlyRoute(parts[2])");
      expect(auth.slice(auth.indexOf("func Authorize("))).toContain("serviceOnlyRoute(route)");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[318.26] a Go GraphQL service with no exposed entity has no GraphQL route, and validateConfig warns", async () => {
    const apsorc = {
      version: 2,
      rootFolder: "src",
      http: false,
      entities: [{ name: "Organization", fields: [{ name: "name", type: "text" }] }],
      relationships: [],
    } as any;
    const files = await generateAllFrom("go", apsorc, { apiType: "graphql", http: false });
    expect([...files.keys()].filter((f) => f.startsWith("gqlapi/"))).toEqual([]);
    expect(files.get("routes/routes.go")!.toLowerCase()).not.toContain("graphql");
    const result = generator.validateConfig({ ...createConfig(apsorc.entities), apiType: "graphql", http: false });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([expect.stringContaining("GraphQL has no entity to serve")]);
    // REST and an exposed entity give no such warning.
    expect(generator.validateConfig({ ...createConfig(apsorc.entities), apiType: "graphql" }).warnings).toEqual([]);
    expect(generator.validateConfig({ ...createConfig(apsorc.entities), http: false }).warnings).toEqual([]);
  });

  test("[318.9] a delete mutation returns a nullable Boolean, so a refused delete leaves data", async () => {
    const del = entry(await schemaOf(graphql(twoEntities)), "mutation", "deleteProject");
    expect(del).toContain("Type: graphql.Boolean,");
    expect(del).not.toContain("NewNonNull(graphql.Boolean)");
  });

  test("[318.18] every key argument is String! and is parsed before a service call", async () => {
    const schema = await schemaOf(graphql(twoEntities));
    expect(schema).toContain(`"id": &graphql.ArgumentConfig{Type: graphql.NewNonNull(graphql.String)}`);
    expect(schema).not.toContain("ArgumentConfig{Type: graphql.NewNonNull(graphql.ID)}");
    const one = entry(schema, "query", "project");
    expect(one.indexOf("projectKey(p.Args)")).toBeGreaterThan(-1);
    expect(one.indexOf("projectKey(p.Args)")).toBeLessThan(one.indexOf("projectService.FindOne("));
    expect(schema).toContain(`errors.New("Invalid id: " + strconv.Quote(id) + " is not a whole number")`);
  });

  test("[318.22] the handler refuses a body with data after the JSON object", async () => {
    const schema = await schemaOf(graphql(twoEntities));
    expect(schema).toContain("dec.Decode(&struct{}{}) != io.EOF");
  });

  test("[318.23] the root field count reads only the operation that runs, through its fragments", async () => {
    const schema = await schemaOf(graphql(twoEntities));
    expect(schema).toContain("rootFields(body.Query, body.OperationName)");
    const count = schema.slice(schema.indexOf("func rootFields("), schema.indexOf("func countFields("));
    expect(count).toContain("op.Name.Value == operationName");
    expect(schema).toContain("case *ast.InlineFragment:");
    expect(schema).toContain("case *ast.FragmentSpread:");
  });

  const goAvailable = (() => {
    try {
      execFileSync("go", ["version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();
  const maybe = goAvailable ? test : test.skip;

  maybe("rejects empty bigint input and preserves zero and large bigint values", async () => {
    const files = await graphqlNoAuth({
      version: 2,
      rootFolder: "src",
      entities: [{ name: "Sample", fields: [{ name: "value", type: "bigint" }] }],
      relationships: [],
    });
    files.set("gqlapi/decode_input_test.go", `package gqlapi

import "testing"

func TestBigintDecode(t *testing.T) {
  var out struct {
    Value int64
    Values []int64
  }
  numeric := []string{"value", "values"}
  for _, input := range []map[string]interface{}{
    {"value": ""},
    {"values": []interface{}{"0", ""}},
  } {
    if err := decodeInput(input, numeric, &out); err == nil {
      t.Fatal("accepted an empty bigint")
    }
  }
  input := map[string]interface{}{"value": "9223372036854775807", "values": []interface{}{"0", "-9223372036854775808"}}
  if err := decodeInput(input, numeric, &out); err != nil {
    t.Fatal(err)
  }
  if out.Value != 9223372036854775807 || len(out.Values) != 2 || out.Values[0] != 0 || out.Values[1] != -9223372036854775808 {
    t.Fatalf("wrong bigint values: %+v", out)
  }
}
`);
    goBuild(files, "./autogen/gqlapi");
  }, 300_000);

  maybe(
    "[318.6] the Go GraphQL service from the auth-smoke schema compiles with go build",
    async () => {
      const goMod = goBuild(await graphql(authSmokeSchema));
      expect(goMod).toMatch(/github\.com\/graphql-go\/graphql v/);
    },
    300_000
  );

  (goAvailable ? test.each : test.skip.each)([
    ["parity fixture (every field type and relation)", parityFixture],
    ["keys fixture (bigserial, caller-supplied uuid, composite keys)", keysFixture],
  ])(
    "the %s builds with apiType graphql",
    async (_name, fixture) => {
      const files = await graphqlNoAuth(JSON.parse(fs.readFileSync(fixture).toString()));
      expect(files.has("gqlapi/schema.go")).toBe(true);
      goBuild(files);
    },
    300_000
  );

  maybe(
    "[318.26] a Go service with apiType graphql and no exposed entity compiles with go build",
    async () => {
      const files = await generateAllFrom(
        "go",
        { version: 2, rootFolder: "src", http: false, entities: [{ name: "Organization", fields: [{ name: "name", type: "text" }] }], relationships: [] } as any,
        { apiType: "graphql", http: false }
      );
      expect(files.has("gqlapi/schema.go")).toBe(false);
      goBuild(files);
    },
    300_000
  );

  maybe(
    "[318.15] a Go GraphQL service with no auth block and no permissions compiles",
    async () => {
      const noAuth = {
        ...authSmokeSchema,
        entities: authSmokeSchema.entities
          .filter((e: any) => e.name !== "RolePermission")
          .map(({ permissions: _p, ...e }: any) => e),
        relationships: authSmokeSchema.relationships.filter((r: any) => r.to !== "RolePermission"),
      };
      const files = await graphqlNoAuth(noAuth);
      expect(files.has("middleware/permission.go")).toBe(false);
      goBuild(files);
    },
    300_000
  );
});

// apsoai/cli#296
test("[296.4] the Go schema sync creates the check constraint under its checkName", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-go-ticket-"));
  try {
    const file = path.join(dir, ".apsorc");
    fs.writeFileSync(file, JSON.stringify(ticketApsorc([{ name: "status", type: "varchar", values: ["open", "closed"], checkName: "ticket_status_ck" }])));
    const files = await generateAll("go", file);
    const all = [...files.values()].join("\n");
    expect(all).toContain(JSON.stringify(`CONSTRAINT "ticket_status_ck" CHECK ("status" IN ('open', 'closed'))`).slice(1, -1));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Gin binds field shorthands before create and update reach the service", async () => {
  const entity: Entity = { name: "Task", fields: [
    { name: "state", type: "text", nullable: true, values: ["open", "in progress"] },
    { name: "score", type: "integer", min: 0, max: 5 },
    { name: "title", type: "text", minLength: 2, maxLength: 8 },
    { name: "price", type: "decimal", nullable: true, min: -1.2, max: 3.5 },
    { name: "label", type: "text", nullable: true, values: ["O'Brien", "a,b"] },
  ] };
  const generator = new GoGenerator(createConfig([entity]));
  const options = { entity, relationships: [], relationshipMap: {}, allEntities: [entity], apiType: "rest" };
  const [{ content: dto }] = await generator.generateDto(options);
  const [{ content: handler }] = await generator.generateController(options);
  expect(dto.split("type TaskCreate")[0]).not.toContain('binding:"');
  expect(dto).toContain(`case "O'Brien", "a,b":`);
  for (const mode of ["Create", "Update"]) {
    const body = dto.split(`type Task${mode} struct {`)[1].split("}")[0];
    const prefix = mode === "Update" ? "omitempty," : "";
    expect(body).toContain(`State *string \`json:"state,omitempty" binding:"omitempty,oneof=open 'in progress'"`);
    expect(body).toContain(`binding:"${prefix}gte=0,lte=5"`);
    expect(body).toContain(`binding:"${prefix}min=2,max=8"`);
    expect(body).toContain('binding:"omitempty,gte=-1.2,lte=3.5"');
    expect(body).toContain('binding:"omitempty,apsoValues_4_Task_label"');
    const action = handler.split(`var input dto.Task${mode}`)[1].split(`h.service.${mode}`)[0];
    expect(action).toMatch(/ShouldBindJSON\(&input\); err != nil {\s*c\.JSON\(http\.StatusBadRequest,.*\s*return/);
  }
});
