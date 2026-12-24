import { expect, describe, test, beforeAll, afterEach, jest } from "@jest/globals";
import * as os from "os";
import * as path from "path";
import * as ts from "typescript";
import { parseRelationships } from "../../../src/lib/utils/relationships";
import { joinColumnErrors } from "../../../src/lib/utils/relationships/parse";
import { schemaDdl } from "../../../src/lib/ddl";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { GeneratorConfig, Entity, Relationship, Field } from "../../../src/lib/types";
import { ApsorcType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { getScopedEntities } from "../../../src/lib/guards";
import { generateAllFrom } from "../../helpers/generate-all";
import {
  createTable,
  pointerFirst,
  workspaceApsorc,
} from "../../helpers/pointer-and-back-reference";
import * as fs from "fs";
import { generateAll } from "../../helpers/generate-all";
import { ticketApsorc, ticketProject } from "../../helpers/ticket-apsorc";

// Helper to create generator config
function createConfig(entities: Entity[], relationshipMap: { [key: string]: Relationship[] } = {}): GeneratorConfig {
  return {
    rootFolder: "/tmp/typescript-test-output",
    entities,
    relationshipMap,
    apiType: "rest",
    language: "typescript",
  };
}

// Helper to find content in generated files
function findFileContent(files: { path: string; content: string }[], filename: string): string | undefined {
  const file = files.find(f => f.path.includes(filename));
  return file?.content;
}

describe("TypeScriptGenerator", () => {
  let generator: TypeScriptGenerator;

  beforeAll(() => {
    const config = createConfig([]);
    generator = new TypeScriptGenerator(config);
  });

  describe("primary key handling", () => {
    test("generates @PrimaryGeneratedColumn() for serial type", async () => {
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

      const entityContent = findFileContent(files, "User.entity");
      expect(entityContent).toBeDefined();
      expect(entityContent).toContain("@PrimaryGeneratedColumn()");
      expect(entityContent).not.toContain("@PrimaryColumn()");
    });

    test("generates @PrimaryGeneratedColumn('uuid') for uuid type", async () => {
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

      const entityContent = findFileContent(files, "Document.entity");
      expect(entityContent).toBeDefined();
      expect(entityContent).toContain("@PrimaryGeneratedColumn('uuid')");
      expect(entityContent).not.toContain("@PrimaryColumn()");
      expect(entityContent).toContain("id: string;");
    });

    test("uuid primary key does not use bare @Column({ type: 'uuid' })", async () => {
      const entity: Entity = {
        name: "Token",
        primaryKeyType: "uuid",
        fields: [],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const entityContent = findFileContent(files, "Token.entity");
      expect(entityContent).toBeDefined();
      expect(entityContent).toContain("@PrimaryGeneratedColumn('uuid')");
      // Should NOT have a separate @Column for the primary key
      expect(entityContent).not.toContain("@Column({ type: 'uuid' })");
    });
  });

  describe("nullable scalar numeric fields (issue #61)", () => {
    test("nullable integer with default keeps nullable: true", async () => {
      const entity: Entity = {
        name: "Subscription",
        primaryKeyType: "serial",
        fields: [
          { name: "recurringIntervalCount", type: "integer", nullable: true, default: "1" },
        ],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const entityContent = findFileContent(files, "Subscription.entity");
      expect(entityContent).toBeDefined();
      expect(entityContent).toContain('@Column({ "type": "int", nullable: true, default:  1 })');
    });

    test("non-nullable integer is emitted with nullable: false", async () => {
      const entity: Entity = {
        name: "Counter",
        primaryKeyType: "serial",
        fields: [
          { name: "count", type: "integer", nullable: false },
        ],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const entityContent = findFileContent(files, "Counter.entity");
      expect(entityContent).toBeDefined();
      expect(entityContent).toContain('@Column({ "type": "int", nullable: false })');
    });

    test("nullable float, decimal, and numeric keep nullable: true", async () => {
      const entity: Entity = {
        name: "Measurement",
        primaryKeyType: "serial",
        fields: [
          { name: "ratio", type: "float", nullable: true },
          { name: "price", type: "decimal", nullable: true },
          { name: "weight", type: "numeric", nullable: true },
        ],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const entityContent = findFileContent(files, "Measurement.entity");
      expect(entityContent).toBeDefined();
      expect(entityContent).toContain('@Column({ "type": "decimal", nullable: true })');
      expect(entityContent).toContain('@Column({ "type": "decimal", precision: 10, scale: 2, nullable: true })');
      expect(entityContent).toContain('@Column({ "type": "numeric", precision: 10, scale: 2, nullable: true })');
    });

    test("nullable bigint, smallint, double, real, and money keep nullable: true", async () => {
      const entity: Entity = {
        name: "Metric",
        primaryKeyType: "serial",
        // These types are dispatched to templates by raw string (entity.eta)
        // even though they are not in the FieldType union yet.
        fields: [
          { name: "total", type: "bigint", nullable: true },
          { name: "rank", type: "smallint", nullable: true },
          { name: "average", type: "double", nullable: true },
          { name: "sample", type: "real", nullable: true },
          { name: "cost", type: "money", nullable: true },
        ] as unknown as Field[],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const entityContent = findFileContent(files, "Metric.entity");
      expect(entityContent).toBeDefined();
      expect(entityContent).toContain('@Column({ "type": "bigint", nullable: true })');
      expect(entityContent).toContain('@Column({ "type": "smallint", nullable: true })');
      expect(entityContent).toContain('@Column({ "type": "float8", nullable: true })');
      expect(entityContent).toContain('@Column({ "type": "real", nullable: true })');
      expect(entityContent).toContain('@Column({ "type": "money", nullable: true })');
    });

    test("nullable boolean, enum, and other scalar types keep nullable: true", async () => {
      const entity: Entity = {
        name: "Profile",
        primaryKeyType: "serial",
        fields: [
          { name: "active", type: "boolean", nullable: true },
          { name: "tier", type: "enum", nullable: true, values: ["free", "pro"] },
          { name: "avatar", type: "bytea", nullable: true },
          { name: "sessionLength", type: "interval", nullable: true },
          { name: "checkIn", type: "time", nullable: true },
          { name: "checkOut", type: "timetz", nullable: true },
          { name: "externalId", type: "uuid", nullable: true },
        ] as unknown as Field[],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const entityContent = findFileContent(files, "Profile.entity");
      expect(entityContent).toBeDefined();
      expect(entityContent).toContain("type: 'boolean', nullable: true");
      expect(entityContent).toContain("nullable: true,\n    enum:");
      expect(entityContent).toContain('@Column({ "type": "bytea", nullable: true })');
      expect(entityContent).toContain('@Column({ "type": "interval", nullable: true })');
      expect(entityContent).toContain('@Column({ "type": "time", nullable: true })');
      expect(entityContent).toContain('@Column({ "type": "timetz", nullable: true })');
      expect(entityContent).toContain('@Column({ "type": "uuid", nullable: true })');
    });

    test("boolean defaults are false unless the default is true", async () => {
      const entity: Entity = {
        name: "Flag",
        primaryKeyType: "serial",
        fields: [
          { name: "noDefault", type: "boolean" },
          { name: "falseString", type: "boolean", default: "false" },
          { name: "falseBool", type: "boolean", default: false },
          { name: "trueString", type: "boolean", default: "true" },
          { name: "trueBool", type: "boolean", default: true },
        ] as unknown as Field[],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const content = findFileContent(files, "Flag.entity")!;
      const defaultOf = (name: string) =>
        content
          .split("@Column(")
          .find((c) => c.includes(`${name}!:`))
          ?.match(/default: (\w+)/)?.[1];
      expect(defaultOf("noDefault")).toBe("false");
      expect(defaultOf("falseString")).toBe("false");
      expect(defaultOf("falseBool")).toBe("false");
      expect(defaultOf("trueString")).toBe("true");
      expect(defaultOf("trueBool")).toBe("true");
    });

    test("timestamptz, timestamp, and datetime generate instant-in-time columns honoring nullable", async () => {
      const entity: Entity = {
        name: "Event",
        primaryKeyType: "serial",
        fields: [
          { name: "capturedAt", type: "timestamptz", nullable: true },
          { name: "occurredAt", type: "timestamp", nullable: false },
          { name: "loggedAt", type: "datetime", nullable: true },
        ] as unknown as Field[],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const entityContent = findFileContent(files, "Event.entity");
      expect(entityContent).toBeDefined();
      // timestamptz (tz-aware) keeps its own column type
      expect(entityContent).toContain(
        "@Column({ type: 'timestamptz', nullable: true })"
      );
      expect(entityContent).toContain("capturedAt: Date;");
      // timestamp (naive) honors nullable: false
      expect(entityContent).toContain(
        "@Column({ type: 'timestamp', nullable: false })"
      );
      expect(entityContent).toContain("occurredAt: Date;");
      // datetime is an alias for a naive timestamp column
      expect(entityContent).toContain(
        "@Column({ type: 'timestamp', nullable: true })"
      );
      expect(entityContent).toContain("loggedAt: Date;");
    });

    test("nullable enum with explicit null default omits the default option", async () => {
      const entity: Entity = {
        name: "Foo",
        primaryKeyType: "serial",
        fields: [
          { name: "tier", type: "enum", values: ["free", "pro"], nullable: true, default: null },
        ] as unknown as Field[],
      };

      let files: { path: string; content: string }[] | undefined;
      await expect(
        (async () => {
          files = await generator.generateEntity({
            entity,
            relationships: [],
            allEntities: [entity],
            apiType: "rest",
          });
        })()
      ).resolves.not.toThrow();

      const entityContent = findFileContent(files!, "Foo.entity");
      expect(entityContent).toBeDefined();
      expect(entityContent).toContain("nullable: true");
      expect(entityContent).toContain("enum: enums.FooTierEnum");
      expect(entityContent).not.toContain("default:");
    });
  });
});

describe("emitEvents / domain events manifest (issue #91)", () => {
  let generator: TypeScriptGenerator;

  beforeAll(() => {
    generator = new TypeScriptGenerator(createConfig([]));
  });

  test("entity with emitEvents:true emits a single event-emitting manifest", async () => {
    const entity: Entity = {
      name: "Product",
      primaryKeyType: "serial",
      emitEvents: true,
      fields: [{ name: "title", type: "text" }],
    };

    const files = await generator.generateDomainEvents([entity], "rest", {});

    // Exactly one file: the schema-derived manifest.
    expect(files).toHaveLength(1);
    expect(files[0].path).toBe("events/event-emitting.entities.ts");

    const content = files[0].content;
    // Imports the opted-in entity class from its generated entity path.
    expect(content).toContain(
      "import { Product } from '../Product/Product.entity';"
    );
    // Exports the manifest of classes and names.
    expect(content).toContain("export const EVENT_EMITTING_ENTITIES = [");
    expect(content).toContain("Product,");
    expect(content).toContain("export const EVENT_EMITTING_ENTITY_NAMES = [");
    expect(content).toContain("'Product',");

    // No engine code is generated under events/.
    expect(content).not.toContain("class DomainEvent");
    expect(content).not.toContain("DomainEventsModule");
    expect(content).not.toContain("DomainEventRelay");
    expect(content).not.toContain("destinations");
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
    expect(content).toContain(
      "import { Order } from '../Order/Order.entity';"
    );
    expect(content).toContain("Order,");
    expect(content).toContain("'Order',");
    // entity that opted out is NOT included
    expect(content).not.toContain("import { AuditLog }");
    expect(content).not.toContain("'AuditLog'");
  });

  test("no entity opted in returns [] and index barrel has no events import", async () => {
    const entity: Entity = {
      name: "Widget",
      fields: [{ name: "name", type: "text" }],
    };

    const files = await generator.generateDomainEvents([entity], "rest", {});
    expect(files).toEqual([]);

    const indexFiles = await generator.generateIndexModule([entity], "rest", {});
    const indexContent = findFileContent(indexFiles, "index");
    expect(indexContent).toBeDefined();
    expect(indexContent).not.toContain("DomainEventsModule");
    expect(indexContent).not.toContain("./events");
  });

  test("index barrel never imports a generated DomainEventsModule, even when opted in", async () => {
    const entity: Entity = {
      name: "Widget",
      emitEvents: true,
      fields: [{ name: "name", type: "text" }],
    };

    const indexFiles = await generator.generateIndexModule([entity], "rest", {});
    const indexContent = findFileContent(indexFiles, "index");
    expect(indexContent).toBeDefined();
    // The module now comes from @apso/domain-events, wired by the skill.
    expect(indexContent).not.toContain("DomainEventsModule");
    expect(indexContent).not.toContain("./events");
    // entity-module wiring is intact
    expect(indexContent).toContain("WidgetModule");
  });
});

describe("http controller suppression (issue #93)", () => {
  let generator: TypeScriptGenerator;

  beforeAll(() => {
    generator = new TypeScriptGenerator(createConfig([]));
  });

  const entity: Entity = {
    name: "Product",
    primaryKeyType: "serial",
    fields: [{ name: "name", type: "text", nullable: false }],
  };

  test("default (http on): module wires the controller", async () => {
    const files = await generator.generateModule({
      entity,
      relationships: [],
      allEntities: [entity],
      apiType: "rest",
    });
    const moduleContent = findFileContent(files, "Product.module");
    expect(moduleContent).toBeDefined();
    expect(moduleContent).toContain(
      'import {ProductController} from "./Product.controller"'
    );
    expect(moduleContent).toContain("controllers: [ProductController]");
    // data layer intact
    expect(moduleContent).toContain("TypeOrmModule.forFeature([Product])");
    expect(moduleContent).toContain("providers: [ProductService]");
  });

  test("http=false: module omits the controller but keeps entity/service wiring", async () => {
    const files = await generator.generateModule({
      entity,
      relationships: [],
      allEntities: [entity],
      apiType: "rest",
      includeController: false,
    });
    const moduleContent = findFileContent(files, "Product.module");
    expect(moduleContent).toBeDefined();
    // no controller import, no controllers array
    expect(moduleContent).not.toContain("Product.controller");
    expect(moduleContent).not.toContain("controllers:");
    expect(moduleContent).not.toContain("ProductController");
    // service + repository wiring preserved
    expect(moduleContent).toContain("TypeOrmModule.forFeature([Product])");
    expect(moduleContent).toContain("providers: [ProductService]");
    expect(moduleContent).toContain("exports: [ProductService]");
    expect(moduleContent).toContain("export class ProductModule");
  });

  describe("table name override (cli#98)", () => {
    test("honors an explicit per-entity table override", async () => {
      const entity: Entity = {
        name: "Order",
        table: "order_record",
        primaryKeyType: "uuid",
        fields: [{ name: "total", type: "integer", nullable: false }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const entityContent = findFileContent(files, "Order.entity");
      expect(entityContent).toBeDefined();
      expect(entityContent).toContain("@Entity('order_record')");
      // must NOT fall back to the reserved-word snake_case name
      expect(entityContent).not.toContain("@Entity('order')");
    });

    test("falls back to snake_case of the name when no override is set", async () => {
      const entity: Entity = {
        name: "Order",
        primaryKeyType: "uuid",
        fields: [{ name: "total", type: "integer", nullable: false }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const entityContent = findFileContent(files, "Order.entity");
      expect(entityContent).toContain("@Entity('order')");
    });

    test("compound names still snake_case correctly without an override", async () => {
      const entity: Entity = {
        name: "OrderItem",
        primaryKeyType: "uuid",
        fields: [{ name: "quantity", type: "integer", nullable: false }],
      };

      const files = await generator.generateEntity({
        entity,
        relationships: [],
        allEntities: [entity],
        apiType: "rest",
      });

      const entityContent = findFileContent(files, "OrderItem.entity");
      expect(entityContent).toContain("@Entity('order_item')");
    });
  });
});

describe("guard regeneration (cli#129)", () => {
  test("renders the same guard files when nothing changed", async () => {
    const generator = new TypeScriptGenerator(createConfig([]));
    const entities: Entity[] = [
      {
        name: "Project",
        fields: [{ name: "name", type: "text" }],
        scopeBy: "workspaceId",
      },
    ];
    const auth = { provider: "better-auth" as const, url: "https://app.example.com/api/auth" };

    const first = await generator.generateGuards(entities, auth);
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    const second = await generator.generateGuards(entities, auth);

    expect(first.map((f) => f.path)).toContain("guards/auth.guard.ts");
    expect(second).toEqual(first);
  });
  test("a OneToOne FK column in uniques/indexes names the relation property", async () => {
    const workspace: Entity = { name: "Workspace", fields: [{ name: "name", type: "text" }] };
    const setting: Entity = {
      name: "Setting",
      fields: [{ name: "tz", type: "text" }],
      uniques: [{ fields: ["workspaceId", "tz"] }],
      indexes: [{ fields: ["workspaceId"] }],
    };
    const files = await new TypeScriptGenerator(createConfig([workspace, setting])).generateEntity({
      entity: setting,
      relationships: [{ name: "Workspace", type: "OneToOne", join: true, referenceName: "Workspace" }],
      allEntities: [workspace, setting],
      apiType: "rest",
    });
    const content = findFileContent(files, "Setting.entity");
    // TypeORM has no "workspaceId" property here; "workspace" resolves to its join column.
    expect(content).toContain('@Unique(["workspace", "tz"])');
    expect(content).toContain('@Index(["workspace"])');
  });
});

const renderEntity = async (entity: Entity) => {
  const generator = new TypeScriptGenerator(createConfig([entity]));
  const files = await generator.generateEntity({ entity, relationships: [], allEntities: [entity], apiType: "rest" });
  return findFileContent(files, `${entity.name}.entity`)!;
};

// apsoai/cli#241
describe("joinColumnName on a foreign key", () => {
  const patient: Entity = { name: "Patient", primaryKeyType: "uuid" };
  const enrollment: Entity = {
    name: "Enrollment",
    fields: [{ name: "year", type: "integer" }],
    uniques: [{ fields: ["patient_id", "year"] }],
    indexes: [{ fields: ["patient", "year"] }],
  };
  const render = async (joinColumnName?: string) => {
    // Parsed without the linter: @apso/schema-tools accepts the column name
    // in "uniques" only after its own release (apsoai/cli#244).
    const relationshipMap = parseRelationships([
      { from: "Enrollment", to: "Patient", type: "ManyToOne", joinColumnName },
    ]);
    const generator = new TypeScriptGenerator(createConfig([patient, enrollment], relationshipMap));
    const files = await generator.generateEntity({
      entity: enrollment,
      relationships: relationshipMap.Enrollment,
      allEntities: [patient, enrollment],
      apiType: "rest",
    });
    return findFileContent(files, "Enrollment.entity")!.replace(/\s+/g, " ");
  };

  test("names the column and keeps the camelCase property", async () => {
    const content = await render("patient_id");
    expect(content).toContain("@JoinColumn({ name: 'patient_id' }) patient: Patient;");
    expect(content).toContain(`@Column({ name: 'patient_id', type: "uuid", }) patientId: string;`);
    // @Unique takes the property, not the database column.
    expect(content).toContain(`@Unique(["patientId", "year"])`);
  });

  test("onDelete writes the foreign key's delete rule", async () => {
    const relationshipMap = parseRelationships([
      { from: "Enrollment", to: "Patient", type: "ManyToOne", nullable: true, onDelete: "SET NULL" },
    ]);
    const generator = new TypeScriptGenerator(createConfig([patient, enrollment], relationshipMap));
    const files = await generator.generateEntity({
      entity: { name: "Enrollment" },
      relationships: relationshipMap.Enrollment,
      allEntities: [patient, enrollment],
      apiType: "rest",
    });
    expect(findFileContent(files, "Enrollment.entity")).toContain('{ onDelete: "SET NULL" }');
  });

  test("without it the generated column is unchanged", async () => {
    const content = await render();
    expect(content).toContain("@JoinColumn({ name: 'patientId' }) patient: Patient;");
    expect(content).toContain(`@Column({ type: "uuid", }) patientId: string;`);
  });
});

describe("a key declared as a field keeps its type and length", () => {
  const org: Entity = { name: "Org", fields: [{ name: "id", type: "varchar" as any, length: 100, primary: true }] };
  const member: Entity = { name: "Member", fields: [{ name: "label", type: "text" }] };
  const relationshipMap = parseRelationships([{ from: "Member", to: "Org", type: "ManyToOne" }]);
  const render = async (entity: Entity) => {
    const generator = new TypeScriptGenerator(createConfig([org, member], relationshipMap));
    const files = await generator.generateEntity({
      entity,
      relationships: relationshipMap[entity.name] || [],
      allEntities: [org, member],
      apiType: "rest",
    });
    return findFileContent(files, `${entity.name}.entity`)!.replace(/\s+/g, " ");
  };

  test("on the key itself", async () => {
    const content = await render(org);
    expect(content).toContain('@PrimaryColumn({ type: "varchar", length: 100 }) id: string;');
    expect(content).not.toContain("@PrimaryColumn()");
  });

  test("primaryKeyName and foreignKeyName keep an existing database's constraint names", async () => {
    const named = parseRelationships([{ from: "Member", to: "Org", type: "ManyToOne", foreignKeyName: "members_org_fkey" }]);
    const generator = new TypeScriptGenerator(createConfig([org, member], named));
    const entity = async (e: Entity) =>
      findFileContent(
        await generator.generateEntity({ entity: e, relationships: named[e.name] || [], allEntities: [org, member], apiType: "rest" }),
        `${e.name}.entity`
      )!.replace(/\s+/g, " ");
    expect(await entity({ ...org, primaryKeyName: "orgs_pkey" })).toContain(
      `@PrimaryColumn({ type: "varchar", length: 100, primaryKeyConstraintName: 'orgs_pkey' }) id: string;`
    );
    const m = await entity({ ...member, primaryKeyName: "members_pkey" });
    expect(m).toContain("@PrimaryGeneratedColumn({ primaryKeyConstraintName: 'members_pkey' }) id!: number;");
    expect(m).toContain("@JoinColumn({ name: 'orgId', foreignKeyConstraintName: 'members_org_fkey' })");
  });

  test("a foreign key can be the primary key: no id is generated", async () => {
    const setting: Entity = { name: "Setting", primaryKeyName: "settings_pkey", fields: [{ name: "theme", type: "text" }] };
    const keyed = parseRelationships([{ from: "Setting", to: "Org", type: "ManyToOne", joinColumnName: "org_id", primary: true }]);
    const generator = new TypeScriptGenerator(createConfig([org, setting], keyed));
    const files = await generator.generateEntity({ entity: setting, relationships: keyed.Setting, allEntities: [org, setting], apiType: "rest" });
    const content = findFileContent(files, "Setting.entity")!.replace(/\s+/g, " ");
    expect(content).toContain(
      `@PrimaryColumn({ name: 'org_id', type: "varchar", length: 100, primaryKeyConstraintName: 'settings_pkey', }) orgId: string;`
    );
    expect(content).not.toContain("@PrimaryGeneratedColumn()");
  });

  test("a key onto an entity keyed by a relationship references that column, with its type and rules", async () => {
    const setting: Entity = { name: "Setting", fields: [{ name: "theme", type: "text" }] };
    const note: Entity = { name: "Note", fields: [], foreignKeys: [{ name: "note_setting_fk2", column: "setting_id", to: "Setting", onUpdate: "SET DEFAULT" }] };
    const apsorc = [
      { from: "Setting", to: "Org", type: "ManyToOne" as const, joinColumnName: "org_id", primary: true },
      { from: "Note", to: "Setting", type: "ManyToOne" as const, joinColumnName: "setting_id", onUpdate: "CASCADE" as const, deferrable: "INITIALLY DEFERRED" as const, joinColumnDefault: "'none'::character varying" },
      { from: "Note", to: "Note", type: "ManyToOne" as const, to_name: "parent", nullable: true, cascadeDelete: true },
    ];
    const relationshipMap = parseRelationships(apsorc);
    const allEntities = [org, setting, note];
    const generator = new TypeScriptGenerator(createConfig(allEntities, relationshipMap));
    const files = await generator.generateEntity({ entity: note, relationships: relationshipMap.Note, allEntities, apiType: "rest" });
    const content = findFileContent(files, "Note.entity")!.replace(/\s+/g, " ");
    expect(content).toContain(`@ManyToOne(() => Setting, setting => setting.notes, { onUpdate: "CASCADE", deferrable: "INITIALLY DEFERRED" })`);
    expect(content).toContain(`@Column({ name: 'setting_id', type: "varchar", length: 100, default: () => "'none'", })`);
    // A self-reference keeps its delete rule.
    expect(content).toContain(`@ManyToOne(() => Note, { onDelete: "CASCADE" })`);
    expect(content).toContain(`@ForeignKey(() => Setting, ["setting_id"], ["org_id"], { name: "note_setting_fk2", onUpdate: "SET DEFAULT" as never })`);
    const ddl = schemaDdl({ entities: allEntities, relationshipMap }).join("\n");
    expect(ddl).toContain(`"setting_id" character varying(100) NOT NULL DEFAULT 'none'::character varying`);
    expect(ddl).toContain(`FOREIGN KEY ("parentId") REFERENCES "note"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    // The rules belong to one key; a relationship without one refuses them.
    expect(() => parseRelationships([{ from: "Org", to: "Setting", type: "OneToOne", onUpdate: "CASCADE" }])).toThrow(
      'Org OneToOne Setting sets "onUpdate", which only a ManyToOne or OneToMany takes.'
    );
    expect(ddl).toContain(`REFERENCES "setting"("org_id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED`);
    for (const language of ["Python", "Go"])
      expect(joinColumnErrors(relationshipMap, language)).toContain(
        `Note ManyToOne Setting sets "onUpdate", "deferrable", "joinColumnDefault" or "SET DEFAULT". The ${language} generator cannot keep those foreign key settings yet; remove them or generate a TypeScript service.`
      );
  });

  test("a timestamptz field can be part of the primary key", async () => {
    const counter: Entity = {
      name: "Counter",
      primaryKeyName: "counters_pkey",
      fields: [
        { name: "bucket", type: "text", primary: true },
        { name: "window_start", type: "timestamptz", primary: true },
      ],
    };
    const rendered = await renderEntity(counter);
    const content = rendered.replace(/\s+/g, " ");
    expect(content).toContain(`@PrimaryColumn({ type: "text", primaryKeyConstraintName: 'counters_pkey' }) bucket: string;`);
    expect(content).toContain("@PrimaryColumn({ type: 'timestamptz', primaryKeyConstraintName: 'counters_pkey' }) window_start: Date;");
  });

  test("the controller's id parameter maps to the entity's own key", async () => {
    const keyed = parseRelationships([{ from: "Setting", to: "Org", type: "ManyToOne", joinColumnName: "org_id", primary: true }]);
    const setting: Entity = { name: "Setting", fields: [{ name: "theme", type: "text" }] };
    const code: Entity = { name: "Code", fields: [{ name: "icd10_code", type: "text", primary: true }] };
    const generator = new TypeScriptGenerator(createConfig([org, member, setting, code], keyed));
    const controller = async (entity: Entity) => {
      const files = await generator.generateController({
        entity,
        relationships: keyed[entity.name] || [],
        relationshipMap: keyed,
        allEntities: [org, member, setting, code],
        apiType: "rest",
      });
      return files.find((f) => f.path.endsWith(".controller.ts"))!.content;
    };
    expect(await controller(member)).toContain("field: 'id',");
    expect(await controller(code)).toContain("field: 'icd10_code',");
    expect(await controller(setting)).toContain("field: 'orgId',");
  });

  test("on a foreign key that references it", async () => {
    expect(await render(member)).toContain('@Column({ type: "varchar", length: 100, }) orgId: string;');
  });
});

// apsoai/cli#245, #248
describe("indexes", () => {
  test("an index keeps its name and WHERE condition", async () => {
    const content = await renderEntity({
      name: "Job",
      fields: [{ name: "status", type: "text" }],
      indexes: [
        { fields: ["status"], unique: true, name: "jobs_one_live_uq", where: "status <> 'done'" },
        { fields: ["status"], name: "jobs_status_idx" },
        { fields: ["status"] },
      ],
    });
    expect(content).toContain(`@Index("jobs_one_live_uq", ["status"], { unique: true, where: "status <> 'done'" } )`);
    expect(content).toContain(`@Index("jobs_status_idx", ["status"])`);
    expect(content).toContain(`@Index(["status"])`);
  });

  test("sqlIndexes are marked for TypeORM to leave alone and created by a generated module", async () => {
    const doc: Entity = {
      name: "Doc",
      fields: [{ name: "title", type: "text" }],
      sqlIndexes: [{ name: "docs_title_lower_uq", columns: "lower(title)", unique: true, where: "title <> ''" }],
    };
    expect(await renderEntity(doc)).toContain(`@Index("docs_title_lower_uq", { synchronize: false })`);
    const generator = new TypeScriptGenerator(createConfig([doc]));
    const files = await generator.generateIndexModule([doc], "rest");
    expect(files.find((f) => f.path === "index.ts")!.content).toContain("SchemaExtrasModule");
    expect(files.find((f) => f.path === "schema-extras.module.ts")!.content).toContain(
      `CREATE UNIQUE INDEX IF NOT EXISTS \\"docs_title_lower_uq\\" ON \\"doc\\" (lower(title)) WHERE title <> ''`
    );
    // A schema without them gets no extra module.
    const plain = await generator.generateIndexModule([{ name: "Doc" }], "rest");
    expect(plain.map((f) => f.path)).toEqual(["index.ts"]);
    expect(plain[0].content).not.toContain("SchemaExtrasModule");
  });

  test("timestamp, date and uuid fields honor index and unique", async () => {
    const rendered = await renderEntity({
      name: "Event",
      fields: [
        { name: "expires_at", type: "timestamptz", nullable: true, index: true },
        { name: "seen_on", type: "date", nullable: true, unique: true },
        { name: "correlation_id", type: "uuid" as any, nullable: true, unique: true },
      ],
    });
    const content = rendered.replace(/\s+/g, " ");
    expect(content).toContain("@Index() @Column({ type: 'timestamptz', nullable: true }) expires_at: Date;");
    expect(content).toContain("@Column({ type: 'date', nullable: true, unique: true }) seen_on: string;");
    expect(content).toContain('@Column({ "type": "uuid", nullable: true, unique: true })');
  });
});

// apsoai/cli#246
test("checks become @Check decorators, named or not", async () => {
  const content = await renderEntity({
    name: "Stay",
    fields: [{ name: "start_date", type: "date" }, { name: "end_date", type: "date", nullable: true }],
    checks: [
      { name: "stays_end_after_start", expression: "end_date IS NULL OR end_date >= start_date" },
      { expression: "start_date > '2000-01-01'" },
    ],
  });
  expect(content).toContain(`@Check("stays_end_after_start", "end_date IS NULL OR end_date >= start_date")`);
  expect(content).toContain(`@Check("start_date > '2000-01-01'")`);
});

// apsoai/cli#247
describe("defaults", () => {
  test("a SQL expression, a JSON literal, and a boolean with no default", async () => {
    const rendered = await renderEntity({
      name: "Audit",
      fields: [
        { name: "retention_until", type: "timestamptz", default: { sql: "now() + interval '6 years'" } },
        { name: "tags", type: "jsonb" as any, default: [] },
        { name: "living_will", type: "boolean", nullable: true, noDefault: true },
        { name: "active", type: "boolean" },
        { name: "trace_id", type: "uuid" as any, default: { sql: "gen_random_uuid()" } },
      ],
    });
    const content = rendered.replace(/\s+/g, " ");
    expect(content).toContain(`@Column({ type: 'timestamptz', nullable: false, default: () => "now() + interval '6 years'" })`);
    expect(content).toContain(`default: () => "'[]'" })`);
    expect(content).toContain("@Column({ type: 'boolean', nullable: true })");
    expect(content).toContain("@Column({ type: 'boolean', nullable: false, default: false })");
    expect(content).toContain(`default: () => "gen_random_uuid()" })`);
  });

  test("primaryKeyDefault fills a uuid id with another function", async () => {
    const content = await renderEntity({ name: "Doc", primaryKeyType: "uuid", primaryKeyDefault: "gen_random_uuid()" });
    expect(content).toContain(`@PrimaryColumn({ type: 'uuid', default: () => "gen_random_uuid()" })`);
    expect(content).not.toContain("@PrimaryGeneratedColumn('uuid')");
    // TypeORM reads a uuid column with this default back as generated; an
    // entity that does not say so is "changed" on every schema sync.
    expect(content).toContain("@Generated('uuid')");
  });

  test("a SQL default is written the way TypeORM reads it back", async () => {
    const content = await renderEntity({
      name: "Doc",
      fields: [
        { name: "tags", type: "jsonb" as Field["type"], default: { sql: "'[]'::jsonb" } },
        { name: "keep_until", type: "timestamptz", default: { sql: "(now() + '6 years'::interval)" } },
        { name: "last_year", type: "integer", default: { sql: "(date_part('year', now()))::integer - 1" } },
        { name: "token", type: "uuid" as Field["type"], default: { sql: "gen_random_uuid()" } },
      ],
    });
    expect(content).toContain(`default: () => "'[]'" })`);
    expect(content).toContain(`default: () => "(now() + '6 years')" })`);
    // More than a cast would be removed here, so the text is kept.
    expect(content).toContain(`default: () => "(date_part('year', now()))::integer - 1" })`);
    expect(content).toMatch(/default: \(\) => "gen_random_uuid\(\)" }\)\s+@Generated\('uuid'\)/);
  });
});

describe("a second foreign key on a column", () => {
  test("the entity declares it by name and imports the entity it references", async () => {
    const patient: Entity = { name: "Patient", fields: [] };
    const clinic: Entity = { name: "Clinic", primaryKeyType: "uuid", fields: [] };
    const vital: Entity = {
      name: "Vital",
      fields: [{ name: "patient_id", type: "integer" }],
      foreignKeys: [
        { name: "vital_patient_fk2", column: "patient_id", to: "Patient" },
        { name: "vital_clinic_fk", column: "patient_id", to: "Clinic", onDelete: "CASCADE" },
        { name: "vital_self_fk", column: "patient_id", to: "Vital" },
      ],
    };
    const allEntities = [patient, clinic, vital];
    const generator = new TypeScriptGenerator(createConfig(allEntities));
    const files = await generator.generateEntity({ entity: vital, relationships: [], allEntities, apiType: "rest" });
    const content = findFileContent(files, "Vital.entity")!.replace(/\s+/g, " ");
    expect(content).toContain(`@ForeignKey(() => Patient, ["patient_id"], ["id"], { name: "vital_patient_fk2" })`);
    expect(content).toContain(`@ForeignKey(() => Clinic, ["patient_id"], ["id"], { name: "vital_clinic_fk", onDelete: "CASCADE" })`);
    expect(content).toContain(`@ForeignKey(() => Vital, ["patient_id"], ["id"], { name: "vital_self_fk" })`);
    expect(content).toContain("import {Patient} from '../Patient/Patient.entity'");
    expect(content).not.toContain("import {Vital}");
  });

  test("an entity without one does not import the decorator", async () => {
    const plain: Entity = { name: "Plain", fields: [] };
    const generator = new TypeScriptGenerator(createConfig([plain]));
    const files = await generator.generateEntity({ entity: plain, relationships: [], allEntities: [plain], apiType: "rest" });
    expect(findFileContent(files, "Plain.entity")).not.toContain("ForeignKey");
  });

  test("a bad entry is refused before any file is written", () => {
    const patient: Entity = { name: "Patient", fields: [] };
    const vital: Entity = { name: "Vital", fields: [], foreignKeys: [{ name: "fk2", column: "patientid", to: "Patient" }] };
    const config = createConfig([patient, vital]);
    expect(new TypeScriptGenerator(config).validateConfig(config).errors).toEqual([
      'Vital "foreignKeys" entry "fk2" names column "patientid", which Vital does not have.',
    ]);
  });

  test("an entry that names no entity is refused", async () => {
    const vital: Entity = { name: "Vital", fields: [], foreignKeys: [{ name: "fk2", column: "x", to: "Nobody" }] };
    const generator = new TypeScriptGenerator(createConfig([vital]));
    await expect(
      generator.generateEntity({ entity: vital, relationships: [], allEntities: [vital], apiType: "rest" })
    ).rejects.toThrow('Vital "foreignKeys" entry "fk2" needs');
  });
});

describe("generated columns", () => {
  test("a computed UUID key stays readable and never takes a client value", async () => {
    const entity: Entity = {
      name: "Line",
      primaryKeyName: "line_key",
      fields: [
        { name: "seed", type: "uuid" as Field["type"] },
        { name: "id", type: "uuid" as Field["type"], primary: true, generated: "seed" },
      ],
    };
    const generator = new TypeScriptGenerator(createConfig([entity]));
    const options = { entity, relationships: [], allEntities: [entity], apiType: "rest" };
    const content = findFileContent(await generator.generateEntity(options), "Line.entity")!;
    expect(content).toContain(`@Column({ primary: true, primaryKeyConstraintName: "line_key", generatedType: 'STORED', asExpression: "seed", insert: false, update: false,`);
    expect(content).not.toContain("@PrimaryGeneratedColumn(");
    const files = await generator.generateDto(options);
    const [create, update, read] = files.find((f) => f.path.includes("dto"))!.content.split(/export class /).slice(1);
    expect(create + update).not.toMatch(/\bid\??:/);
    expect(read).toContain("id: string;");
    const [graphql] = await generator.generateDto({ ...options, apiType: "graphql" });
    const [output, ...inputs] = graphql.content.split("@InputType(");
    expect(output).toContain("id!: string;");
    expect(inputs).toHaveLength(2);
    expect(inputs.join("")).not.toMatch(/\bid[!?]:/);
  });

  test("the entity declares the expression and the request bodies leave the field out", async () => {
    const entity: Entity = {
      name: "Line",
      fields: [
        { name: "quantity", type: "integer" },
        { name: "total", type: "integer", generated: "quantity * 2" },
        { name: "busy", type: "boolean", generated: "quantity > 10" },
        { name: "summary", type: "jsonb" as Field["type"], nullable: true, generated: "jsonb_build_object('q', quantity)" },
        { name: "recorded_at", type: "timestamp" },
        { name: "created_at", type: "timestamp", generated: "recorded_at" },
        { name: "updated_at", type: "timestamptz", generated: "recorded_at AT TIME ZONE 'UTC'" },
      ],
    };
    const generator = new TypeScriptGenerator(createConfig([entity]));
    const options = { entity, relationships: [], allEntities: [entity], apiType: "rest" };
    const entityFiles = await generator.generateEntity(options);
    const content = findFileContent(entityFiles, "Line.entity")!.replace(/\s+/g, " ");
    expect(content).toContain(`@Column({ generatedType: 'STORED', asExpression: "quantity * 2", insert: false, update: false, "type": "int", nullable: false })`);
    // A boolean gets no DEFAULT false: Postgres refuses a default on a generated column.
    expect(content).toContain(`@Column({ generatedType: 'STORED', asExpression: "quantity > 10", insert: false, update: false, type: 'boolean', nullable: false })`);
    expect(content).toContain(`@Column('jsonb', { generatedType: 'STORED', asExpression: "jsonb_build_object('q', quantity)", insert: false, update: false, nullable: true })`);
    expect(content).toContain(`@Column({ generatedType: 'STORED', asExpression: "recorded_at", insert: false, update: false, type: 'timestamp', nullable: false })`);
    expect(content).toContain(`@Column({ generatedType: 'STORED', asExpression: "recorded_at AT TIME ZONE 'UTC'", insert: false, update: false, type: 'timestamptz', nullable: false })`);
    const dtoFiles = await generator.generateDto(options);
    const [create, update, read] = dtoFiles.find((f) => f.path.includes("dto"))!.content.split(/export class /).slice(1);
    expect(create).toMatch(/quantity\??: number;/);
    expect(create).not.toContain("total");
    expect(update).not.toContain("total");
    expect(read).toMatch(/total\??: number;/);
    expect(create + update).not.toMatch(/created_at|updated_at/);
    expect(read).toContain("created_at: Date;");
    expect(read).toContain("updated_at: Date;");
    // A value sent for one is dropped, so the response never echoes it as stored.
    const controllerOf = async (e: Entity) => {
      const files = await new TypeScriptGenerator(createConfig([e])).generateController({ ...options, entity: e, allEntities: [e], relationshipMap: {} });
      return files.find((f) => f.path.endsWith(".controller.ts"))!.content;
    };
    const controller = await controllerOf(entity);
    expect(controller).toContain(`const GENERATED = ["total","busy","summary","created_at","updated_at"];`);
    expect(controller).toContain("this.base.updateOneBase(req, writable(dto) as unknown as Line)");
    expect(await controllerOf({ ...entity, fields: [entity.fields![0]] })).not.toContain("writable");
  });
});

// apsoai/cli#243
describe("created_at and updated_at column type", () => {
  test("timestampType timestamptz keeps the time zone", async () => {
    const content = await renderEntity({ name: "Zoned", created_at: true, updated_at: true, timestampType: "timestamptz" });
    expect(content).toContain("@CreateDateColumn({ type: 'timestamptz' })");
    expect(content).toContain("@UpdateDateColumn({ type: 'timestamptz' })");
  });

  test("one type per column", async () => {
    const content = await renderEntity({
      name: "Mixed",
      created_at: true,
      updated_at: true,
      timestampType: { updated_at: "timestamptz" },
    });
    expect(content).toContain("@CreateDateColumn()");
    expect(content).toContain("@UpdateDateColumn({ type: 'timestamptz' })");
  });

  test("timestampNullable drops NOT NULL, for both or per column", async () => {
    const both = await renderEntity({ name: "Loose", created_at: true, updated_at: true, timestampNullable: true });
    expect(both).toContain("@CreateDateColumn({ nullable: true })");
    expect(both).toContain("@UpdateDateColumn({ nullable: true })");
    const one = await renderEntity({
      name: "Half",
      created_at: true,
      updated_at: true,
      timestampType: "timestamptz",
      timestampNullable: { created_at: true },
    });
    expect(one).toContain("@CreateDateColumn({ type: 'timestamptz', nullable: true })");
    expect(one).toContain("@UpdateDateColumn({ type: 'timestamptz' })");
  });

  test("timestamp stays the default", async () => {
    const content = await renderEntity({ name: "Plain", created_at: true, updated_at: true });
    expect(content).toContain("@CreateDateColumn()");
    expect(content).toContain("@UpdateDateColumn()");
  });
});

describe("array element types", () => {
  test("an integer or boolean elementType gives number[] or boolean[]", async () => {
    const entity: Entity = {
      name: "Email",
      fields: [
        { name: "to", type: "array" },
        { name: "ids", type: "array", elementType: "integer" },
        { name: "flags", type: "array", elementType: "boolean" },
      ],
    };
    const generator = new TypeScriptGenerator(createConfig([entity]));
    const options = { entity, relationships: [], allEntities: [entity], apiType: "rest" };
    const files = [
      ...(await generator.generateEntity(options)),
      ...(await generator.generateDto(options)),
    ];
    const entityFile = findFileContent(files, "Email.entity")!;
    expect(entityFile).toContain("to: string[];");
    expect(entityFile).toContain("ids: number[];");
    expect(entityFile).toContain("flags: boolean[];");
    expect(files.find((f) => f.path.includes("dto"))!.content).toContain(": number[];");
  });
});

describe("OpenAPI contract in the DTOs", () => {
  test("required fields, enum values, hidden scopeBy field, decimal rows", async () => {
    const entity = {
      name: "Deal",
      scopeBy: "organizationId",
      fields: [
        { name: "organizationId", type: "text", nullable: false },
        { name: "name", type: "varchar", nullable: false },
        { name: "notes", type: "text", nullable: true },
        { name: "value", type: "numeric", nullable: false },
        { name: "stage", type: "enum", nullable: false, values: ["lead", "won"] },
      ],
    } as Entity;
    const company: Entity = { name: "Company", fields: [] };
    const generator = new TypeScriptGenerator(createConfig([entity, company]));
    const [dto] = await generator.generateDto({
      entity,
      relationships: [{ name: "Company", type: "ManyToOne" } as Relationship],
      allEntities: [entity, company],
      apiType: "rest",
      auth: { provider: "clerk", jwt: { issuer: "https://x" } } as any,
    });
    const create = dto.content.slice(dto.content.indexOf("class DealCreate"), dto.content.indexOf("class DealUpdate"));
    const row = dto.content.slice(dto.content.indexOf("class Deal {"));
    expect(create).toMatch(/@ApiHideProperty\(\)\s+@IsOptional\(\)\s+@IsString\(\)\s+organizationId\?/);
    expect(create).toMatch(/@ApiProperty\(\)\s+@IsNotEmpty\(\)\s+@IsString\(\)\s+name: string/);
    expect(create).toMatch(/@ApiProperty\(\)\s+@IsNotEmpty\(\)\s+@IsNumber\(\)\s+companyId: number/);
    expect(create).toMatch(/@ApiProperty(?:Optional\(\)\s+@Is){2}String\(\)\s+notes\?/);
    // An enum has a database default (its first value), so a create may omit it.
    expect(create).toContain("@ApiPropertyOptional({ enum: enums.DealStageEnum, enumName: 'DealStageEnum' })");
    expect(row).toContain("@ApiProperty({ enum: enums.DealStageEnum, enumName: 'DealStageEnum' })");
    expect(row).toContain("format: 'decimal'");
  });
});

describe("OpenAPI access rules", () => {
  const auth = { provider: "clerk", jwt: { issuer: "https://x" } } as any;
  const deal = {
    name: "Deal",
    scopeBy: "organizationId",
    permissions: { create: ["rep", "manager"], update: ["rep", "manager"], delete: ["manager"] },
    fields: [{ name: "organizationId", type: "text", nullable: false }],
  } as Entity;

  test("info.description names the provider, the tenant claim and the roles", async () => {
    const generator = new TypeScriptGenerator(createConfig([deal]));
    const [index] = await generator.generateIndexModule([deal], "rest", { auth });
    const description = JSON.parse(index.content.match(/apiDescription =\s*(".*");/s)![1]);
    expect(description).toContain("**Sign-in:** Clerk.");
    expect(description).toContain("`organizationId` is taken from the token's `o.id` claim");
    expect(description).toContain("The client must not send it or filter by it.");
    expect(description).toContain("**Roles** come from the token's `o.rol` claim.");
    expect(description).toContain("Deal: create and update need rep or manager; delete needs manager.");

    const [keyOnly] = await generator.generateIndexModule([{ name: "Note", fields: [] }], "rest", {});
    expect(keyOnly.content).toContain("Every request needs the service API key");
  });

  test("role-gated operations carry their rule; every operation documents 401 and 403", async () => {
    const generator = new TypeScriptGenerator(createConfig([deal]));
    const [controller] = await generator.generateController({
      entity: deal,
      relationships: [],
      relationshipMap: {},
      allEntities: [deal],
      apiType: "rest",
      auth,
    } as any);
    const rules = controller.content.slice(controller.content.indexOf("@DescribeRoles("), controller.content.indexOf("@Crud("));
    expect(rules).toContain(`"delete": "Requires role: manager (from the token's \`o.rol\` claim).`);
    expect(rules).toContain(`"createMany": "Requires role: rep or manager`);
    expect(rules).not.toContain("getMany");
    expect(controller.content).toContain("@ApiUnauthorizedResponse(");
    expect(controller.content).toContain("@ApiForbiddenResponse(");
  });
});

const flatEntity = async (entity: Entity) => {
  const content = await renderEntity(entity);
  return content.replace(/\s+/g, " ");
};

describe("key types and enum names kept from an import", () => {
  const flat = flatEntity;

  test("a bigserial id is a bigint column read as a string", async () => {
    const content = await flat({ name: "Ledger", primaryKeyType: "bigserial", primaryKeyName: "ledger_pkey", fields: [{ name: "label", type: "text" }] });
    expect(content).toContain("@PrimaryGeneratedColumn({ type: 'bigint', primaryKeyConstraintName: 'ledger_pkey' }) id!: string;");
  });

  test("a uuid id with a null default has none and is not generated", async () => {
    const content = await flat({ name: "Profile", primaryKeyType: "uuid", primaryKeyDefault: null, fields: [{ name: "label", type: "text" }] });
    expect(content).toContain("@PrimaryColumn({ type: 'uuid' }) id: string;");
    expect(content).not.toContain("@Generated");
    expect(content).not.toContain("default:");
  });

  test("enumName names the enum type", async () => {
    const content = await flat({ name: "Ledger", fields: [{ name: "state", type: "enum", values: ["open", "held"], enumName: "review_state" }] });
    expect(content).toContain('enumName: "review_state"');
    await expect(
      renderEntity({ name: "Ledger", fields: [{ name: "state", type: "enum", values: ["open"], enumName: 'my."state' }] })
    ).rejects.toThrow('Ledger.state sets "enumName"');
  });

  test("a key onto a bigserial id is bigint, and one enum type is created for two fields", () => {
    const ledger: Entity = {
      name: "Ledger",
      primaryKeyType: "bigserial",
      fields: [
        { name: "state", type: "enum", values: ["open", "held"], enumName: "review_state" },
        { name: "prior", type: "enum", values: ["open", "held"], enumName: "review_state", nullable: true, default: null as never },
      ],
    };
    const note: Entity = { name: "Note", primaryKeyType: "uuid", primaryKeyDefault: null, fields: [{ name: "body", type: "text" }] };
    const relationshipMap = parseRelationships([{ from: "Note", to: "Ledger", type: "ManyToOne" }]);
    const ddl = schemaDdl({ entities: [ledger, note], relationshipMap });
    expect(ddl.filter((s) => s.startsWith("CREATE TYPE"))).toEqual([`CREATE TYPE "public"."review_state" AS ENUM('open', 'held')`]);
    expect(ddl.join("\n")).toContain('"id" BIGSERIAL NOT NULL');
    expect(ddl.join("\n")).toContain('"id" uuid NOT NULL, "body" text NOT NULL, "ledgerId" bigint NOT NULL');
    ledger.fields![1].values = ["open"];
    expect(() => schemaDdl({ entities: [ledger, note], relationshipMap })).toThrow('uses the enum type "review_state" with values that differ');
  });
});

const specOf = async (entity: Entity) => {
  const files = await new TypeScriptGenerator(createConfig([entity])).generateController({ entity, allEntities: [entity], relationshipMap: {}, relationships: [], apiType: "rest" } as never);
  return files.find((f) => f.path.endsWith(".controller.spec.ts"))!.content;
};

const entityOf = async (entity: Entity) => {
  const generator = new TypeScriptGenerator(createConfig([entity]));
  const files = await generator.generateEntity({ entity, relationships: [], allEntities: [entity], apiType: "rest" } as never);
  return findFileContent(files, `${entity.name}.entity`)!;
};

describe("a key column of any type the entity can hold is a TypeORM primary column", () => {

  test("boolean, enum and float key fields", async () => {
    const content = await entityOf({
      name: "Flag",
      fields: [
        { name: "on", type: "boolean", primary: true },
        { name: "role", type: "enum", values: ["admin", "member"], primary: true, default: "member" },
        { name: "weight", type: "float", primary: true },
        { name: "note", type: "text" },
      ],
    } as Entity);
    // A key column the entity leaves out makes every write by key reach the
    // rows that share the other columns.
    expect(content.match(/@PrimaryColumn\(/g)).toHaveLength(3);
    expect(content).toContain("@PrimaryColumn({ type: 'boolean' })");
    expect(content).toMatch(/@PrimaryColumn\({\s*type: 'enum',\s*enum: enums\.FlagRoleEnum\s*}\)/);
    expect(content).toContain('@PrimaryColumn({ "type": "decimal" })');
  });

  test("a json or array key field is refused", async () => {
    await Promise.all(
      ["json", "jsonb"].map((type) =>
        expect(entityOf({ name: "Doc", fields: [{ name: "body", type, primary: true }] } as Entity)).rejects.toThrow(
          /cannot be part of the primary key/
        )
      )
    );
  });
});

// apsoai/cli#250
describe("a composite primary key", () => {
  const controllerOf = async (entity: Entity) => {
    const files = await new TypeScriptGenerator(createConfig([entity])).generateController({ entity, allEntities: [entity], relationshipMap: {}, relationships: [], apiType: "rest" } as never);
    return files.find((f) => f.path.endsWith(".controller.ts"))!.content;
  };
  const limit: Entity = {
    name: "RateLimit",
    mcp: true,
    fields: [
      { name: "bucket", type: "text", primary: true },
      { name: "window_start", type: "timestamptz", primary: true },
      { name: "hits", type: "integer" },
    ],
  } as Entity;

  test("addresses one row by a path segment per key column, in key order", async () => {
    const controller = await controllerOf(limit);
    expect(controller).not.toContain("exclude:");
    for (const route of ["getManyBase", "getOneBase", "createOneBase", "createManyBase", "updateOneBase", "replaceOneBase", "deleteOneBase"])
      expect(controller).toContain(`@Override('${route}')`);
    const params = controller.slice(controller.indexOf("params: {"), controller.indexOf("query: {"));
    expect(params.replace(/\s+/g, " ")).toContain(
      "bucket: { field: 'bucket', type: 'string', primary: true, }, window_start: { field: 'window_start', type: 'string', primary: true, },"
    );
    expect(params).not.toContain("id:");
    // The comment above params must not swallow the line after it.
    expect(controller).toContain("(/:bucket/:window_start), in key order.\n");
    // The MCP tools follow the routes and name the key.
    for (const tool of ["list_rate_limits", "create_rate_limit", "get_rate_limit", "update_rate_limit", "delete_rate_limit"]) expect(controller).toContain(tool);
    expect(controller).toContain("Get one RateLimit by its key (bucket, window_start).");
    // An older @apso/crud serves these routes at /:id: the build and the start stop.
    expect(controller).toMatch(/CreateManyDto, oneRowRoute } from '@apso\/crud'/);
    expect(controller).toContain("if (typeof oneRowRoute !== 'function') {");
  });

  test("the generated spec calls the get handler", async () => {
    expect(await specOf(limit)).toContain("controller.get(");
  });

  test("a key column that references an auth entity still counts", async () => {
    const user: Entity = { name: "User", fields: [{ name: "email", type: "text" }] };
    const post: Entity = { name: "Post", fields: [{ name: "title", type: "text" }] };
    const favorite: Entity = { name: "Favorite", fields: [{ name: "note", type: "text", nullable: true }] };
    const relationshipMap = parseRelationships([
      { from: "Favorite", to: "User", type: "ManyToOne", primary: true, bi_directional: false },
      { from: "Favorite", to: "Post", type: "ManyToOne", primary: true, bi_directional: false },
    ]);
    const files = await new TypeScriptGenerator(createConfig([user, post, favorite], relationshipMap)).generateController({
      entity: favorite,
      allEntities: [user, post, favorite],
      relationshipMap,
      relationships: relationshipMap.Favorite,
      apiType: "rest",
      auth: { provider: "better-auth", url: "https://app.example.com/api/auth" },
    } as never);
    const controller = files.find((f) => f.path.endsWith(".controller.ts"))!.content;
    expect(controller).toContain("(/:userId/:postId), in key order.");
    expect(controller).toContain("@Override('deleteOneBase')");
  });

  test("a single key keeps every route", async () => {
    const controller = await controllerOf({ ...limit, fields: [limit.fields![0], limit.fields![2]] });
    expect(controller).not.toContain("exclude:");
    expect(controller).toContain("@Override('deleteOneBase')");
    expect(controller).toContain("field: 'bucket'");
    expect(controller).toContain("Get one RateLimit by id.");
    expect(controller).not.toContain("oneRowRoute");
    expect(controller.replace(/\s+/g, " ")).toContain("params: { id: { field: 'bucket', type: 'string', primary: true, }, },");
  });
});


const lines = (content: string) => content.split("\n").map((l) => l.trim());
const parseErrors = (content: string) =>
  (ts.createSourceFile("c.ts", content, ts.ScriptTarget.Latest, true) as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics;

const findEmptyFunctionBodies = (
  content: string
): { line: number; kind: string }[] => {
  const sourceFile = ts.createSourceFile(
    "spec.ts",
    content,
    ts.ScriptTarget.Latest,
    true
  );
  const findings: { line: number; kind: string }[] = [];

  const visit = (node: ts.Node) => {
    if (
      (ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node)) &&
      node.body &&
      ts.isBlock(node.body) &&
      node.body.statements.length === 0
    ) {
      findings.push({
        line:
          sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
            .line + 1,
        kind: ts.SyntaxKind[node.kind],
      });
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return findings;
};

describe("nested joins built in memory (cli#158)", () => {
  const user: Entity = { name: "User", fields: [{ name: "email", type: "text" }] };
  const post: Entity = { name: "Post", fields: [{ name: "title", type: "text" }] };
  const comment: Entity = { name: "Comment", fields: [{ name: "body", type: "text" }] };
  const like: Entity = { name: "Like", fields: [{ name: "count", type: "integer" }] };
  const tag: Entity = { name: "Tag", fields: [{ name: "label", type: "text" }] };
  const allEntities = [user, post, comment, like, tag];
  const relationshipMap = parseRelationships([
    { from: "User", to: "Post", type: "OneToMany" },
    { from: "Post", to: "Comment", type: "OneToMany" },
    { from: "Post", to: "Like", type: "OneToMany" },
  ]);
  const controllerOf = async (entity: Entity) => {
    const files = await new TypeScriptGenerator(createConfig(allEntities, relationshipMap)).generateController({
      entity,
      relationships: relationshipMap[entity.name] || [],
      relationshipMap,
      allEntities,
      apiType: "rest",
    } as never);
    return files.find((f) => f.path.endsWith(".controller.ts"))!.content;
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("[158.1] A controller lists every nested join of a two-level relationship", async () => {
    const controller = await controllerOf(user);
    expect(lines(controller)).toContain('"posts.comments": { eager: false },');
    expect(lines(controller)).toContain('"posts.likes": { eager: false },');
    expect(controller).not.toContain("includeFile");
    expect(parseErrors(controller)).toEqual([]);
  });

  test("[158.3] Generation succeeds when the temp directory does not exist", async () => {
    jest.spyOn(jest.requireActual<typeof os>("os"), "tmpdir").mockReturnValue(path.join(os.tmpdir(), `apso-missing-${Date.now()}`, "nope"));
    const controller = await controllerOf(user);
    expect(lines(controller)).toContain('"posts.comments": { eager: false },');
  });

  test("[158.4] Two renders of the same entity at once both succeed", async () => {
    const both = await Promise.all([controllerOf(user), controllerOf(user)]);
    for (const controller of both) expect(lines(controller)).toContain('"posts.comments": { eager: false },');
  });

  test("[158.5] An entity with no relationships gets no nested join lines", async () => {
    const controller = await controllerOf(tag);
    expect(lines(controller).filter((l) => l.endsWith(": { eager: false },"))).toEqual([]);
    expect(controller).not.toContain("undefined");
    expect(parseErrors(controller)).toEqual([]);
  });
});

// apsoai/cli#308: Workspace ManyToOne User as "owner" is declared before
// User ManyToOne Workspace. The implied User.workspaces collection is dropped.
describe("a pointer declared before its back reference (apsoai/cli#308)", () => {
  test("[308.7] generates the tenant column that scopeBy filters on when the pointer is declared first", async () => {
    const apsorc = workspaceApsorc(pointerFirst, { scopeBy: "workspaceId" });
    const files = await generateAllFrom("typescript", apsorc);
    const user = [...files].find(([p]) => p.endsWith("User.entity.ts"))![1];
    expect(user).toMatch(/@ManyToOne\(\s*\(\) => Workspace/);
    expect(user).toMatch(/@JoinColumn\({ name: (?:"workspaceId"|'workspaceId')/);
    expect(user).toMatch(/workspaceId!?: number;/);
    const { entities, relationshipMap } = parseApsorcV2(apsorc);
    expect(getScopedEntities(entities, relationshipMap)).toEqual([
      expect.objectContaining({ name: "User", scopes: [expect.objectContaining({ field: "workspaceId" })] }),
    ]);
    expect(createTable(schemaDdl({ entities, relationshipMap }), "user")).toContain('"workspaceId" integer NOT NULL');
  });

  test("[308.11] the pointer whose inverse is dropped becomes one-directional", async () => {
    const map = parseRelationships(pointerFirst);
    expect(map.User.filter((r) => r.type === "OneToMany" && r.name === "Workspace")).toEqual([]);
    expect(map.Workspace.find((r) => r.type === "ManyToOne" && r.referenceName === "owner")).toMatchObject({
      biDirectional: false,
    });
    const ts = await generateAllFrom("typescript", workspaceApsorc(pointerFirst));
    const entity = (name: string) => [...ts].find(([p]) => p.endsWith(`${name}.entity.ts`))![1];
    expect(entity("Workspace")).not.toContain("user.workspaces");
    expect(entity("User")).not.toMatch(/\bworkspaces[!?]?:/);
    const py = await generateAllFrom("python", workspaceApsorc(pointerFirst));
    expect(py.get("models/workspace.py")).toBeDefined();
    expect(py.get("models/workspace.py")).not.toContain('back_populates="workspaces"');
  });
});

// apsoai/cli#351: controller spec template had an empty arrow function body.
describe("generated controller specs without empty function bodies (apsoai/cli#351)", () => {
  test("[351.1] generate a controller spec without an empty arrow function", async () => {
    const apsorc = {
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      language: "typescript",
      entities: [
        { name: "Workspace", fields: [{ name: "name", type: "text" }] },
      ],
      relationships: [],
    } as unknown as ApsorcType;
    const { entities, relationshipMap } = parseApsorcV2(apsorc);
    const files = await new TypeScriptGenerator(
      createConfig(entities, relationshipMap)
    ).generateController({
      entity: entities[0],
      relationships: relationshipMap.Workspace || [],
      relationshipMap,
      allEntities: entities,
      apiType: "rest",
    });
    const spec = files.find(
      (f) => f.path === "Workspace/Workspace.controller.spec.ts"
    )!.content;
    expect(spec).toContain("getOne: jest.fn(() => ({}))");
    expect(spec).not.toContain("=> {}");
    expect(spec).not.toContain("=> { }");
    expect(findEmptyFunctionBodies(spec)).toEqual([]);
    expect(parseErrors(spec)).toEqual([]);
  });

  test("[351.3] fail the CLI spec check when a generated spec file contains an empty function body", () => {
    expect(findEmptyFunctionBodies("getOne: jest.fn(() => {})")).toHaveLength(
      1
    );
    expect(findEmptyFunctionBodies("function stub() {}")).toHaveLength(1);
  });

  test("[351.4] detect an empty arrow function body that contains spaces or newlines", () => {
    const invalidCases = [
      "jest.fn(() => { })",
      "jest.fn(() => {\n  \n})",
      "jest.fn(() => { /* todo */ })",
    ];
    for (const source of invalidCases) {
      expect(findEmptyFunctionBodies(source)).toHaveLength(1);
    }

    const validCases = ["jest.fn(() => ({}))", "jest.fn(() => [])"];
    for (const source of validCases) {
      expect(findEmptyFunctionBodies(source)).toHaveLength(0);
    }
  });

  test("[351.5] pass the empty function check on all generated spec files for two entities and one relationship", async () => {
    const apsorc = {
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      language: "typescript",
      entities: [
        { name: "Workspace", fields: [{ name: "name", type: "text" }] },
        { name: "Project", fields: [{ name: "name", type: "text" }] },
      ],
      relationships: [
        { from: "Workspace", to: "Project", type: "OneToMany" },
      ],
    } as unknown as ApsorcType;
    const files = await generateAllFrom("typescript", apsorc);
    const specPaths = [...files.keys()].filter((p) => p.endsWith(".spec.ts"));
    expect(specPaths.sort()).toEqual([
      "Project/Project.controller.spec.ts",
      "Project/Project.service.spec.ts",
      "Workspace/Workspace.controller.spec.ts",
      "Workspace/Workspace.service.spec.ts",
    ]);
    for (const specPath of specPaths) {
      const content = files.get(specPath)!;
      expect(findEmptyFunctionBodies(content)).toEqual([]);
      expect(parseErrors(content)).toEqual([]);
    }
  });

  test("[351.6] report line numbers for function expressions, methods, and nested functions without object false positives", () => {
    const source = [
      "const req = { search: {}, options: {} };",
      "const helper = function () {};",
      "const mock = {",
      "  getOne() { },",
      "  run() {",
      "    return () => {",
      "    };",
      "  }",
      "};",
    ].join("\n");
    const findings = findEmptyFunctionBodies(source);
    const findingLines = findings.map((f) => f.line);
    expect(findings).toHaveLength(3);
    expect(findingLines).toEqual([2, 4, 6]);
    expect(findingLines).not.toContain(1);
    expect(findingLines).not.toContain(5);
  });
});

// apsoai/cli#296: values, min, max, minLength and maxLength on a field.
const generate = async (fields: unknown[]) => {
  const dir = ticketProject(ticketApsorc(fields));
  try {
    const files = await generateAll("typescript", path.join(dir, ".apsorc"));
    const dto = files.get("Ticket/dtos/Ticket.dto.ts")!;
    const [create, update] = dto.split("export class TicketUpdate");
    return { entity: files.get("Ticket/Ticket.entity.ts")!, dto, create, update: update.split("export class Ticket ")[0], files };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
// The decorators directly above one property.
const decoratorsOf = (cls: string, field: string) => {
  const lines = cls.split("\n");
  const at = lines.findIndex((l) => new RegExp(`^\\s*${field}\\??:`).test(l));
  const out: string[] = [];
  for (let i = at - 1; i >= 0 && lines[i].trim().startsWith("@"); i--) out.unshift(lines[i].trim());
  return out;
};
const checksFor = (entity: string, column: string) =>
  entity.split("\n").filter((l) => l.startsWith("@Check(") && l.includes(`\\"${column}\\"`));

describe("field shorthands", () => {
  test("[296.1] values with a checkName makes a named @Check and @IsIn, and keeps the varchar column", async () => {
    const { entity, create, update, files } = await generate([
      { name: "status", type: "varchar", values: ["open", "closed"], checkName: "ticket_status_ck" },
    ]);
    expect(entity).toContain(`@Check("ticket_status_ck", "\\"status\\" IN ('open', 'closed')")`);
    expect(decoratorsOf(create, "status")).toContain('@IsIn(["open", "closed"])');
    expect(decoratorsOf(update, "status")).toContain('@IsIn(["open", "closed"])');
    expect(entity).toMatch(/type: (?:"varchar"|'varchar')/);
    expect(entity).not.toContain("TicketStatusEnum");
    expect([...files.keys()].filter((p) => p.includes("enums")).map((p) => files.get(p)).join("\n")).not.toContain("TicketStatusEnum");
    expect(schemaDdl(parseApsorcV2(ticketApsorc([{ name: "status", type: "varchar", values: ["open", "closed"] }]) as never)).join("\n")).not.toContain("ticket_status_enum");
  });

  test("[296.2] min and max make a @Check and @Min and @Max", async () => {
    const { entity, create, update } = await generate([{ name: "quantity", type: "integer", min: 0, max: 100 }]);
    expect(entity).toContain(`@Check("\\"quantity\\" >= 0 AND \\"quantity\\" <= 100")`);
    for (const cls of [create, update]) expect(decoratorsOf(cls, "quantity")).toEqual(expect.arrayContaining(["@Min(0)", "@Max(100)", "@IsNumber()"]));
  });

  test.each([
    [{ minLength: 3, maxLength: 80 }, `char_length(\\"title\\") >= 3 AND char_length(\\"title\\") <= 80`, "@Length(3, 80)"],
    [{ minLength: 3 }, `char_length(\\"title\\") >= 3`, "@MinLength(3)"],
    [{ maxLength: 80 }, `char_length(\\"title\\") <= 80`, "@MaxLength(80)"],
  ])("[296.3] %j makes exactly one @Check and %s", async (settings, expression, decorator) => {
    const { entity, create, update } = await generate([{ name: "title", type: "varchar", ...settings }]);
    expect(checksFor(entity, "title")).toEqual([`@Check("${expression}")`]);
    expect(decoratorsOf(create, "title")).toContain(decorator);
    expect(decoratorsOf(update, "title")).toContain(decorator);
  });

  test("[296.5] a shorthand with no checkName makes an unnamed @Check", async () => {
    const { entity } = await generate([{ name: "quantity", type: "integer", min: 0 }]);
    expect(entity).toContain(`@Check("\\"quantity\\" >= 0")`);
  });

  test("[296.7] the entity writes the escaped values expression", async () => {
    const { entity } = await generate([{ name: "resolution", type: "varchar", values: ["won't fix", "done"] }]);
    expect(entity).toContain(`@Check("\\"resolution\\" IN ('won''t fix', 'done')")`);
  });

  test("[296.17] an enum field with values keeps @IsEnum and gets no @IsIn or @Check", async () => {
    const { entity, dto, create } = await generate([{ name: "priority", type: "enum", values: ["low", "high"] }]);
    expect(decoratorsOf(create, "priority")).toContain("@IsEnum(enums.TicketPriorityEnum)");
    expect(dto).not.toContain("@IsIn(");
    expect(dto).not.toMatch(/\bIsIn\b/);
    expect(checksFor(entity, "priority")).toEqual([]);
    expect(schemaDdl(parseApsorcV2(ticketApsorc([{ name: "priority", type: "enum", values: ["low", "high"] }]) as never)).join("\n")).toContain(
      'CREATE TYPE "public"."ticket_priority_enum"'
    );
  });

  test("[296.18] values and maxLength make one @Check, @IsIn and @MaxLength", async () => {
    const { entity, create } = await generate([{ name: "code", type: "varchar", values: ["a", "bb"], maxLength: 2 }]);
    expect(checksFor(entity, "code")).toEqual([`@Check("\\"code\\" IN ('a', 'bb') AND char_length(\\"code\\") <= 2")`]);
    expect(decoratorsOf(create, "code")).toEqual(expect.arrayContaining(['@IsIn(["a", "bb"])', "@MaxLength(2)"]));
  });

test("an entity named like a class-validator rule imports that rule under another name", async () => {
    const dir = ticketProject(ticketApsorc([{ name: "title", type: "varchar", minLength: 3, maxLength: 80 }], { name: "Length" }));
    try {
      const files = await generateAll("typescript", path.join(dir, ".apsorc"));
      const dto = files.get("Length/dtos/Length.dto.ts")!;
      expect(dto).toContain("Length as LengthRule,");
      expect(dto).toContain("@LengthRule(3, 80)");
      expect(dto).not.toContain("@Length(");
      // The type checker reports no duplicate name (TS2300, TS2440).
      const name = "/dto.ts";
      const host = ts.createCompilerHost({});
      const getSourceFile = host.getSourceFile;
      host.getSourceFile = (f, v) => (f === name ? ts.createSourceFile(f, dto, v) : getSourceFile(f, v));
      const program = ts.createProgram([name], { noResolve: true, experimentalDecorators: true, noLib: true }, host);
      const codes = program.getSemanticDiagnostics(program.getSourceFile(name)).map((d) => d.code);
      expect(codes.filter((c) => c === 2300 || c === 2440)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[296.24] all writes of an entity with a shorthand validate the body; other entities keep @Body()", async () => {
    const apsorc = ticketApsorc([{ name: "status", type: "varchar", values: ["open", "closed"] }], { name: "ApsoBodyPipe" });
    apsorc.entities.push({ name: "Note", created_at: true, updated_at: true, fields: [{ name: "body", type: "text" }] } as never);
    const dir = ticketProject(apsorc);
    try {
      const files = await generateAll("typescript", path.join(dir, ".apsorc"));
      const controller = files.get("ApsoBodyPipe/ApsoBodyPipe.controller.ts")!;
      const dto = files.get("ApsoBodyPipe/dtos/ApsoBodyPipe.dto.ts")!;
      const note = files.get("Note/Note.controller.ts")!;
      expect(controller).toContain("import { ApsoBodyPipe }");
      expect(controller).toContain("import { ValidationPipe as $apsoBodyPipe } from '@nestjs/common';");
      const pipe = "@Body(new $apsoBodyPipe({ whitelist: true, transform: true }))";
      for (const method of ["create", "update", "replace"]) {
        const body = controller.slice(controller.indexOf(`    ${method}(\n`));
        expect(body.slice(0, body.indexOf(") {"))).toContain(pipe);
      }
      expect(controller.split(pipe)).toHaveLength(4);
      expect(controller).toContain("@Body() dto: CreateManyDto<ApsoBodyPipeCreate>");
      expect(controller).toContain("pipe.transform(row, { type: 'body', metatype: ApsoBodyPipeCreate })");
      expect(note).not.toContain("$apsoBodyPipe");
      expect(note).toContain("@Body() dto: NoteCreate");
      expect(dto).not.toContain("ValidationPipe");
      for (const source of [controller, dto])
        expect(ts.transpileModule(source, { reportDiagnostics: true, compilerOptions: { experimentalDecorators: true } }).diagnostics).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the DTO imports only the validators a field uses", async () => {
    const { dto } = await generate([{ name: "quantity", type: "integer", min: 0 }]);
    const imports = dto.slice(dto.indexOf("import {"), dto.indexOf("} from 'class-validator'"));
    expect(imports).toContain("Min,");
    for (const name of ["IsIn", "Max", "Length", "MinLength", "MaxLength"]) expect(imports).not.toMatch(new RegExp(`\\b${name}\\b`));
    const plain = await generate([{ name: "title", type: "text" }]);
    expect(plain.dto).not.toMatch(/\b(IsIn|Min|Max|Length|MinLength|MaxLength),/);
  });
});
