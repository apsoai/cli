import { afterEach, beforeEach, describe, expect, test } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import { writeApsorcFile } from "../../src/commands/import";
import Generate from "../../src/commands/generate";
import Validate from "../../src/commands/schema/validate";
import { parseApsorc } from "../../src/lib/apsorc-parser";
import { schemaModel } from "../../src/lib/ddl";
import {
  applyMigration,
  runMigrationSandbox,
} from "../../src/lib/migrate/sandbox";

const root = process.cwd();
const manifest = "src/autogen/encryption/field-encryption.manifest.ts";
const read = (name: string) => fs.readFileSync(name, "utf8");
const tenant = { name: "companyId", type: "text" };
const secret = {
  name: "memberCode",
  type: "text",
  encrypted: true,
  blindIndex: true,
};
const record = {
  name: "Member",
  scopeBy: ["userId", "companyId"],
  fields: [
    tenant,
    { name: "userId", type: "text" },
    secret,
    { name: "notes", type: "text", encrypted: true },
  ],
};
function write(entity: object = record, language = "typescript") {
  fs.writeFileSync(
    ".apsorc",
    JSON.stringify({
      version: 2,
      rootFolder: "src",
      auth: {
        provider: "jwt",
        claims: { organizationId: "org_id" },
        jwt: { issuer: "https://issuer.example.com/" },
      },
      apiType: "Rest",
      language,
      entities: [entity],
      relationships: [],
    })
  );
}
const generate = () => Generate.run(["--skip-format"]);

describe("field encryption", () => {
  let dir: string;
  const exitCode = process.exitCode;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(root, ".encryption-test-"));
    process.chdir(dir);
  });
  afterEach(() => {
    process.exitCode = exitCode;
    process.chdir(root);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("validate and generate a tenant manifest and a storage-only index", async () => {
    write();
    await Validate.run(["--local"]);
    await generate();
    const json = read(manifest)
      .split("FIELD_ENCRYPTION_MANIFEST = ")[1]
      .split(" as const")[0];
    expect(JSON.parse(json)).toEqual({
      Member: {
        tenantColumn: "companyId",
        fields: [{ field: "memberCode", blindIndex: true }, { field: "notes" }],
      },
    });
    const entity = read("src/autogen/Member/Member.entity.ts");
    expect(entity).toMatch(
      /type: "text", nullable: true, select: false[^]*memberCode_bidx/
    );
    expect(entity).not.toContain("notes_bidx");
    expect(read("src/autogen/Member/dtos/Member.dto.ts")).not.toContain(
      "_bidx"
    );
    const controller = read("src/autogen/Member/Member.controller.ts");
    expect(controller).toContain(
      "companyId: scopeFilter(req, 'companyId', 'text')"
    );
    expect(controller).toContain("scopePersist(req, 'companyId', 'companyId')");
    expect(controller).toContain('exclude: ["memberCode_bidx"]');
    expect(controller).toContain('const GENERATED = ["memberCode_bidx"]');
    const columns = schemaModel(parseApsorc()).tables[0].columns;
    expect(columns).toContainEqual(
      expect.objectContaining({
        name: "memberCode_bidx",
        type: "text",
        notNull: false,
      })
    );
    write({
      ...record,
      fields: record.fields.map(({ name, type }) => ({ name, type })),
    });
    await generate();
    expect(fs.existsSync(manifest)).toBe(false);
    expect(read("src/autogen/Member/Member.entity.ts")).not.toContain("_bidx");
  });

  test("reimport cannot silently replace encrypted fields with ordinary columns", () => {
    write();
    const before = read(".apsorc");
    const imported = {
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      entities: [],
      relationships: [],
    };
    expect(() => writeApsorcFile(imported, ".apsorc")).toThrow(
      /encryption settings.*--out/
    );
    expect(read(".apsorc")).toBe(before);
  });

  test("disabled flags produce the same output as omitted flags", async () => {
    write({
      ...record,
      fields: [tenant, { name: "code", type: "text" }],
      scopeBy: tenant.name,
    });
    await generate();
    const lock = read(".apso/autogen.lock");
    write({
      ...record,
      fields: [
        tenant,
        { name: "code", type: "text", encrypted: false, blindIndex: false },
      ],
      scopeBy: tenant.name,
    });
    await generate();
    expect(read(".apso/autogen.lock")).toEqual(lock);
    expect(fs.existsSync(manifest)).toBe(false);
  });

  test("the migration sandbox sees a blindIndex-only change once", async () => {
    write({
      ...record,
      fields: [tenant, { ...secret, blindIndex: false }],
      scopeBy: tenant.name,
    });
    applyMigration(parseApsorc(), dir);
    write({ ...record, fields: [tenant, secret], scopeBy: tenant.name });
    const parsed = parseApsorc();
    const migration = await runMigrationSandbox(parsed, dir);
    expect(migration.upSql.join(" ")).toContain("memberCode_bidx");
    expect(migration.success).toBe(true);
    applyMigration(parsed, dir);
    const repeat = await runMigrationSandbox(parsed, dir);
    expect(repeat.needed).toBe(false);
  });

  test("uses the TypeORM tenant property when the database names its foreign key differently", async () => {
    write({ ...record, fields: record.fields.slice(1) });
    const config = JSON.parse(read(".apsorc"));
    config.entities.push({ name: "Company", primaryKeyType: "uuid" });
    config.relationships.push({
      from: "Member",
      to: "Company",
      type: "ManyToOne",
      joinColumnName: "company_id",
    });
    fs.writeFileSync(".apsorc", JSON.stringify(config));
    await generate();
    expect(read(manifest)).toContain('"tenantColumn": "companyId"');
    config.relationships[0].joinColumnName = "memberCode_bidx";
    fs.writeFileSync(".apsorc", JSON.stringify(config));
    await expect(generate()).rejects.toThrow(/memberCode_bidx/);
  });

  test.each(["python", "go"])("refuse %s before writing", async (language) => {
    write(record, language);
    await expect(generate()).rejects.toThrow(
      /encrypted fields are not supported yet/
    );
    expect(fs.existsSync("src/autogen")).toBe(false);
  });

  test.each([
    [{ ...secret, encrypted: false }, /blindIndex requires encrypted/],
    [{ ...secret, encrypted: "true" }, /encrypted must be a boolean/],
    [{ ...secret, blindIndex: 1 }, /blindIndex must be a boolean/],
    [{ ...secret, type: "integer" }, /only supported on text/],
    [{ ...secret, default: "plain" }, /without a default/],
    [{ name: "memberCode_bidx", type: "text" }, /memberCode_bidx conflicts/],
  ] as [object, RegExp][])(
    "reject invalid settings %j",
    async (field, message) => {
      write({
        ...record,
        fields: [
          tenant,
          ...("name" in field && field.name === "memberCode_bidx"
            ? [secret]
            : []),
          field,
        ],
      });
      await expect(generate()).rejects.toThrow(message);
    }
  );

  test.each([
    "userId",
    "email",
    "parent.companyId",
    "missing",
    "notes",
    undefined,
  ])("reject unusable tenant scope %s", async (scopeBy) => {
    write({ ...record, scopeBy });
    await expect(generate()).rejects.toThrow(/tenant/);
  });
});
