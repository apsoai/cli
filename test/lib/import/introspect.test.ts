/* eslint-disable camelcase -- fixtures mirror raw Postgres catalog row shapes */
import {
  expect,
  describe,
  test,
  jest,
  beforeEach,
  afterEach,
} from "@jest/globals";
import { Client } from "pg";
import {
  buildSchema,
  checkExpression,
  PgIntrospector,
  redactConnectionString,
} from "../../../src/lib/import/introspect";

jest.mock("pg", () => ({ Client: jest.fn() }));

const realPg = jest.requireActual<any>("pg");
const MockClient = Client as unknown as jest.Mock;
let configs: any[] = [];

/** Every pg client the code builds fails to connect with this message. */
function serverAnswers(message: string): void {
  MockClient.mockImplementation((config: any) => {
    configs.push(config);
    return {
      connect: () => Promise.reject(new Error(message)),
      end: () => Promise.resolve(),
    };
  });
}

/** The ssl setting pg computes from the config the code built, with no socket. */
const sslOf = (config: any) =>
  new realPg.Client(config).connectionParameters.ssl;

/** Run introspection and return the error message and the client's ssl setting. */
async function introspectWith(connection: string) {
  const error = await new PgIntrospector(connection).introspect("public").then(
    () => "",
    (error_: Error) => error_.message
  );
  return { error, ssl: sslOf(configs[0]) };
}

describe("PgIntrospector SSL choice", () => {
  const savedEnv: Record<string, string | undefined> = {};
  beforeEach(() => {
    configs = [];
    serverAnswers("connect ECONNREFUSED");
    for (const key of ["PGHOST", "PGSSLMODE"]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("[168.1] introspects a local database that has no SSL", async () => {
    const { ssl } = await introspectWith(
      "postgresql://postgres:postgres@localhost:55440/postgres"
    );
    expect(ssl).toBe(false);
  });

  test.each([
    "postgresql://postgres:postgres@127.0.0.1:5432/postgres",
    "postgresql://postgres:postgres@[::1]:5432/postgres",
    "postgresql:///postgres",
    "postgresql:///postgres?host=/var/run/postgresql",
    "postgresql://postgres:postgres@127.0.0.2:5432/postgres",
  ])("[168.2] treats %s as local", async (connection) => {
    const { ssl } = await introspectWith(connection);
    expect(ssl).toBe(false);
  });

  test("[168.3] keeps SSL for a remote host with no sslmode", async () => {
    const { ssl } = await introspectWith(
      "postgresql://postgres:s3cr3t@db.ref.supabase.co:5432/postgres"
    );
    expect(ssl).toEqual({ rejectUnauthorized: false });
  });

  test("[168.4] an sslmode in the connection string wins over the local default", async () => {
    const { ssl } = await introspectWith(
      "postgresql://postgres:postgres@localhost:5432/postgres?sslmode=verify-full"
    );
    expect(typeof ssl).toBe("object");
    expect(ssl.rejectUnauthorized).not.toBe(false);
  });

  test("[168.5] sslmode=disable still turns SSL off for a remote host", async () => {
    const { ssl } = await introspectWith(
      "postgresql://postgres:s3cr3t@db.internal:5432/postgres?sslmode=disable"
    );
    expect(ssl).toBe(false);
  });

  test("[168.7] a remote server without SSL gets an error that names the fix", async () => {
    serverAnswers(
      "The server does not support SSL connections (postgresql://postgres:s3cr3t@db.internal:5432/postgres)"
    );
    const { error } = await introspectWith(
      "postgresql://postgres:s3cr3t@db.internal:5432/postgres"
    );
    expect(error).toContain(
      "Failed to introspect database: The server does not support SSL connections"
    );
    expect(error).toContain("sslmode=disable");
    expect(error).toContain(
      "postgresql://postgres:****@db.internal:5432/postgres"
    );
    expect(error).not.toContain("s3cr3t");
  });

  test("[168.8] a host query parameter decides which host is local", async () => {
    const { ssl } = await introspectWith(
      "postgresql://postgres:s3cr3t@localhost:5432/postgres?host=db.ref.supabase.co"
    );
    expect(ssl).toEqual({ rejectUnauthorized: false });
  });

  test("[168.9] ssl=true in the connection string keeps SSL on for localhost", async () => {
    const { ssl } = await introspectWith(
      "postgresql://postgres:postgres@localhost:5432/postgres?ssl=true"
    );
    expect(ssl).not.toBe(false);
  });

  test.each([
    ["an empty host parameter", "postgresql://postgres:s3cr3t@db.internal/postgres?host=", {}],
    [
      "a repeated host parameter",
      "postgresql://u:s3cr3t@localhost/db?host=localhost&host=db.remote.example",
      {},
    ],
    ["PGHOST for an empty host", "postgresql:///postgres", { PGHOST: "db.remote.example" }],
  ])("[168.12] the host pg connects to decides: %s", async (_name, connection, env) => {
    Object.assign(process.env, env);
    const { ssl } = await introspectWith(connection);
    expect(ssl).toEqual({ rejectUnauthorized: false });
  });

  test("[168.13] PGSSLMODE in the environment wins over the local default", async () => {
    process.env.PGSSLMODE = "require";
    const { ssl } = await introspectWith(
      "postgresql://postgres:postgres@localhost:5432/postgres"
    );
    expect(ssl).not.toBe(false);
  });

  test.each([
    "postgresql://postgres:s3cr3t@127.db.example.com:5432/postgres",
    "postgresql://postgres:s3cr3t@127.0.0.1.nip.io:5432/postgres",
    "postgresql://postgres:s3cr3t@localhost.example.com:5432/postgres",
  ])("[168.14] a host name that only starts with 127. keeps SSL: %s", async (connection) => {
    const { ssl } = await introspectWith(connection);
    expect(ssl).toEqual({ rejectUnauthorized: false });
  });

  test("[168.15] an empty sslmode keeps SSL on for a remote host", async () => {
    const { ssl } = await introspectWith(
      "postgresql://postgres:s3cr3t@db.remote.example:5432/postgres?sslmode="
    );
    expect(ssl).toEqual({ rejectUnauthorized: false });
  });

  test("[168.16] a connection string that the parser rejects keeps SSL on", async () => {
    const connection = "postgresql://postgres:s3cr3t@[bad/postgres";
    serverAnswers(`connect failed (${connection})`);
    const error = await new PgIntrospector(connection)
      .introspect("public")
      .then(
        () => "",
        (error_: Error) => error_.message
      );
    expect(configs[0].ssl).toEqual({ rejectUnauthorized: false });
    expect(error).toContain("Failed to introspect database");
    expect(error).not.toContain("s3cr3t");
  });

  test("[168.11] a malformed connection string does not crash the SSL choice", async () => {
    // The SSL hint is the error path that reads the connection string.
    serverAnswers(
      "The server does not support SSL connections (not a url :s3cr3t@)"
    );
    const error = await new PgIntrospector("not a url :s3cr3t@")
      .introspect("public")
      .then(
        () => "",
        (error_: Error) => error_.message
      );
    expect(error).toContain("Failed to introspect database");
    expect(error).toContain("?sslmode=disable");
    expect(error).not.toContain("s3cr3t");
    expect(configs).toHaveLength(1);
  });
});

const customerKeyRow = (table_name: string, more: object = {}) => ({
  conname: "fk_customer",
  table_name,
  column_name: "customer_id",
  referenced_table: "customers",
  referenced_column: "id",
  confdeltype: "a",
  key_index: 1,
  ...more,
});

describe("redactConnectionString", () => {
  test("masks the password in a connection string", () => {
    const redacted = redactConnectionString(
      "postgresql://postgres:s3cr3t@db.ref.supabase.co:5432/postgres"
    );
    expect(redacted).toBe(
      "postgresql://postgres:****@db.ref.supabase.co:5432/postgres"
    );
    expect(redacted).not.toContain("s3cr3t");
  });

  test("leaves strings without credentials unchanged", () => {
    expect(redactConnectionString("no creds here")).toBe("no creds here");
  });
});

describe("buildSchema", () => {
  test("assembles tables, columns, PKs, FKs, uniques, indexes, and enums", () => {
    const result = buildSchema("public", {
      tableRows: [
        { table_name: "users", table_type: "BASE TABLE" },
        { table_name: "posts", table_type: "BASE TABLE" },
        { table_name: "active_users", table_type: "VIEW" },
      ],
      columnRows: [
        {
          table_name: "users",
          column_name: "id",
          udt_name: "uuid",
          data_type: "uuid",
          is_nullable: "NO",
          column_default: "gen_random_uuid()",
          character_maximum_length: null,
          numeric_precision: null,
          numeric_scale: null,
          ordinal_position: 1,
        },
        {
          table_name: "users",
          column_name: "role",
          udt_name: "user_role",
          data_type: "USER-DEFINED",
          is_nullable: "NO",
          column_default: null,
          character_maximum_length: null,
          numeric_precision: null,
          numeric_scale: null,
          ordinal_position: 2,
        },
        {
          table_name: "posts",
          column_name: "author_id",
          udt_name: "uuid",
          data_type: "uuid",
          is_nullable: "YES",
          column_default: null,
          character_maximum_length: null,
          numeric_precision: null,
          numeric_scale: null,
          ordinal_position: 2,
        },
      ],
      pkRows: [{ table_name: "users", column_name: "id", key_index: 1 }],
      fkRows: [
        {
          conname: "posts_author_fkey",
          table_name: "posts",
          column_name: "author_id",
          referenced_table: "users",
          referenced_column: "id",
          confdeltype: "c",
          key_index: 1,
        },
      ],
      uniqueRows: [
        {
          conname: "users_email_key",
          table_name: "users",
          column_name: "email",
          key_index: 1,
        },
      ],
      indexRows: [
        {
          table_name: "posts",
          index_name: "posts_author_idx",
          column_name: "author_id",
          indisunique: false,
          ord: 1,
        },
      ],
      enumRows: [
        { enum_name: "user_role", label: "admin" },
        { enum_name: "user_role", label: "member" },
      ],
      schemaRows: [
        { schema_name: "public" },
        { schema_name: "auth" },
        { schema_name: "storage" },
      ],
    });

    // Views excluded from tables, surfaced in skipped.
    expect(result.tables.map((t) => t.name)).toEqual(["users", "posts"]);
    expect(result.skipped.views).toEqual(["active_users"]);
    expect(result.skipped.systemSchemas).toEqual(["auth", "storage"]);

    // Enum detection links column -> enum type.
    const users = result.tables.find((t) => t.name === "users")!;
    expect(users.primaryKey).toEqual(["id"]);
    const role = users.columns.find((c) => c.name === "role")!;
    expect(role.isEnum).toBe(true);
    expect(role.enumTypeName).toBe("user_role");
    expect(result.enums).toEqual([
      { name: "user_role", labels: ["admin", "member"] },
    ]);

    // FK with cascade + nullability.
    const posts = result.tables.find((t) => t.name === "posts")!;
    expect(posts.foreignKeys).toEqual([
      {
        name: "posts_author_fkey",
        columns: ["author_id"],
        referencedTable: "users",
        referencedColumns: ["id"],
        onDelete: "CASCADE",
      },
    ]);
    expect(posts.columns.find((c) => c.name === "author_id")!.nullable).toBe(
      true
    );
    expect(posts.indexes).toEqual([
      { name: "posts_author_idx", columns: ["author_id"], unique: false },
    ]);
  });

  test("two tables with a foreign key of the same name each keep theirs", () => {
    const result = buildSchema("public", {
      tableRows: ["invoices", "orders"].map((table_name) => ({
        table_name,
        table_type: "BASE TABLE",
      })),
      columnRows: [],
      pkRows: [],
      fkRows: [
        customerKeyRow("invoices", {
          referenced_schema: "billing",
          condeferrable: true,
          condeferred: true,
        }),
        customerKeyRow("orders", {
          referenced_schema: "public",
          confupdtype: "c",
          condeferrable: true,
          condeferred: false,
        }),
      ],
      uniqueRows: [],
      indexRows: [],
      enumRows: [],
      schemaRows: [],
    });
    const key = {
      name: "fk_customer",
      columns: ["customer_id"],
      referencedTable: "customers",
      referencedColumns: ["id"],
      onDelete: "NO ACTION",
    };
    expect(result.tables.map((t) => [t.name, t.foreignKeys])).toEqual([
      [
        "invoices",
        [
          {
            ...key,
            referencedSchema: "billing",
            deferrable: "INITIALLY DEFERRED",
          },
        ],
      ],
      [
        "orders",
        [{ ...key, onUpdate: "CASCADE", deferrable: "INITIALLY IMMEDIATE" }],
      ],
    ]);
  });

  test("groups composite foreign keys by constraint name in key order", () => {
    const result = buildSchema("public", {
      tableRows: [{ table_name: "memberships", table_type: "BASE TABLE" }],
      columnRows: [],
      pkRows: [],
      fkRows: [
        {
          conname: "fk_pair",
          table_name: "memberships",
          column_name: "org_id",
          referenced_table: "pairs",
          referenced_column: "a",
          confdeltype: "a",
          key_index: 1,
        },
        {
          conname: "fk_pair",
          table_name: "memberships",
          column_name: "user_id",
          referenced_table: "pairs",
          referenced_column: "b",
          confdeltype: "a",
          key_index: 2,
        },
      ],
      uniqueRows: [],
      indexRows: [],
      enumRows: [],
      schemaRows: [],
    });
    expect(result.tables[0].foreignKeys).toEqual([
      {
        name: "fk_pair",
        columns: ["org_id", "user_id"],
        referencedTable: "pairs",
        referencedColumns: ["a", "b"],
        onDelete: "NO ACTION",
      },
    ]);
  });
});

// apsoai/cli#246
describe("checkExpression", () => {
  test("strips CHECK (...) and NOT VALID", () => {
    expect(checkExpression("CHECK ((minutes >= 0))")).toBe("(minutes >= 0)");
    expect(checkExpression("CHECK ((minutes >= 0)) NOT VALID")).toBe(
      "(minutes >= 0)"
    );
  });

  test("keeps quoted column names and cast-like text inside varchar values", () => {
    expect(checkExpression(
      `CHECK ((("State")::text = ANY ((ARRAY['x::character varying'::character varying, 'y'::character varying])::text[])))`
    )).toBe(`("State" IN ('x::character varying', 'y'))`);
  });

  test("writes a varchar value list as IN, the form Postgres prints back unchanged", () => {
    expect(
      checkExpression(
        "CHECK (((status)::text = ANY ((ARRAY['pending'::character varying, 'it''s'::character varying])::text[])))"
      )
    ).toBe("(status IN ('pending', 'it''s'))");
    expect(
      checkExpression(
        "CHECK (((kind)::text <> ALL ((ARRAY['a'::character varying, 'b'::character varying])::text[])))"
      )
    ).toBe("(kind NOT IN ('a', 'b'))");
  });
});
