import { expect, describe, test, jest } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  typeormMigration,
  writePlannedMigration,
} from "../../../src/lib/ddl/migration-file";

import * as manager from "../../../src/lib/config/manager";
import { planMigration } from "../../../src/lib/plan";
import { readApsorcFile } from "../../../src/lib/apsorc-parser";

const fixture = (c: string, f: string) =>
  path.join(__dirname, "../../fixtures/plan", c, f);
const before = () =>
  JSON.parse(
    fs.readFileSync(fixture("rename-field", "before.apsorc")).toString()
  );
const project = (c: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-planned-"));
  fs.copyFileSync(fixture(c, "after.apsorc"), path.join(dir, ".apsorc"));
  return dir;
};

describe("writePlannedMigration", () => {
  test("writes nothing while a plan question is open", () => {
    const dir = project("rename-field");
    const result = writePlannedMigration(
      dir,
      before(),
      "SchemaUpdate",
      path.join(dir, ".apso/migration-plan.json")
    );
    expect(result.ok).toBe(false);
    expect(result.open?.map((q) => q.id)).toEqual(["field:Contact.phone"]);
    expect(fs.existsSync(path.join(dir, "src", "migrations"))).toBe(false);
  });

  test("writes the migration and its plan once answered", () => {
    const dir = project("rename-field");
    const planPath = path.join(dir, ".apso/migration-plan.json");
    writePlannedMigration(dir, before(), "SchemaUpdate", planPath);
    const plan = JSON.parse(fs.readFileSync(planPath).toString());
    plan.questions[0].answer = "rename:mobilePhone";
    fs.writeFileSync(planPath, JSON.stringify(plan));
    const result = writePlannedMigration(
      dir,
      before(),
      "SchemaUpdate",
      planPath,
      1_700_000_000_000
    );
    expect(result.file).toBe(
      "src/migrations/1700000000000-SchemaUpdate-migration.ts"
    );
    const source = fs.readFileSync(path.join(dir, result.file!)).toString();
    expect(source).toContain(
      "export class SchemaUpdateMigration1700000000000 implements MigrationInterface"
    );
    expect(source).toContain(
      'ALTER TABLE "contact" RENAME COLUMN "phone" TO "mobilePhone"'
    );
    expect(source).toContain(
      'ALTER TABLE "contact" RENAME COLUMN "mobilePhone" TO "phone"'
    );
    expect(fs.existsSync(path.join(dir, result.planFile!))).toBe(true);
    expect(result.findings).toEqual([]);
  });
});

describe("typeormMigration", () => {
  test("escapes backticks and template placeholders in SQL", () => {
    // eslint-disable-next-line no-template-curly-in-string
    const source = typeormMigration("X1", ["SELECT '`${x}`'"], { down: [] });
    expect(source).toContain(
      // eslint-disable-next-line no-template-curly-in-string
      "await queryRunner.query(`SELECT '\\`\\${x}\\`'`);"
    );
  });

  test("down() throws, naming what can't be reversed", () => {
    const source = typeormMigration("X1", ["SELECT 1"], {
      irreversible: ["backfill:Contact.fullName: needs a value"],
    });
    expect(source).toContain(
      "can't be reversed automatically: backfill:Contact.fullName: needs a value"
    );
  });
});

function nullableProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-nullable-"));
  const base = { version: 2, rootFolder: "src", entities: [
    { name: "Invoice", fields: [{ name: "title", type: "text" }] },
    { name: "Account", fields: [{ name: "title", type: "text" }, { name: "code", type: "text", nullable: false }] },
  ], relationships: [] };
  const after = JSON.parse(JSON.stringify(base));
  after.storage = { buckets: [{ name: "invoices", public: false, versioning: true }] };
  after.entities[0].fields.push({ name: "code", type: "text" });
  after.entities[0].fields[0].default = '{"name":"code","nullable":false}';
  after.relationships = [{ from: "Invoice", to: "Account", type: "ManyToOne", to_name: "owner", nullable: false }];
  const text = "// schema comment\r\n" + JSON.stringify(after, null, 2).replace(
    '"version": 2,', '"version": 2, // "nullable": false and "code"\n'
  ).replace(/\n/g, "\r\n");
  const file = path.join(dir, ".apsorc");
  fs.writeFileSync(file, text);
  const planPath = path.join(dir, ".apso/migration-plan.json");
  fs.mkdirSync(path.dirname(planPath));
  const plan = planMigration(base as never, after);
  for (const q of plan.questions) q.answer = "nullable";
  fs.writeFileSync(planPath, JSON.stringify(plan));
  return { dir, base, file, text, planPath };
}

test("[461.15] changes only target nullable properties and backs up the exact JSONC once", () => {
  const { dir, base, file, text, planPath } = nullableProject();
  const backup = jest.spyOn(manager, "createBackup");
  try {
    const result = writePlannedMigration(dir, base as never, "Nullable", planPath);
    expect(result.ok).toBe(true);
    expect(result.schemaUpdated).toBe(true);
    expect(backup).toHaveBeenCalledTimes(1);
    expect(backup).toHaveBeenCalledWith(file, dir);
    expect(fs.readFileSync(backup.mock.results[0].value as string, "utf8")).toBe(text);
    const updated = fs.readFileSync(file, "utf8");
    expect(updated).toContain('// schema comment\r\n');
    expect(updated).toContain('// "nullable": false and "code"\r\n');
    const parsed = readApsorcFile(file).apsorc;
    expect(parsed.entities[0].fields![1].nullable).toBe(true);
    expect(parsed.entities[1].fields![1].nullable).toBe(false);
    expect(parsed.entities[0].fields![0].default).toBe('{"name":"code","nullable":false}');
    expect(parsed.relationships[0].nullable).toBe(true);
    expect(parsed.storage).toEqual({ buckets: [{ name: "invoices", public: false, versioning: true }] });
    expect(updated.match(/"nullable": true/g)).toHaveLength(2);
    expect(updated.replace(/\r\n/g, "")).not.toContain("\n");
  } finally {
      jest.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("[461.15] preserves the original if backup, replacement, or a later migration write fails", () => {
  for (const failure of ["backup", "rename", "migration"]) {
    const { dir, base, file, text, planPath } = nullableProject();
    const backup = jest.spyOn(manager, "createBackup");
    if (failure === "backup") backup.mockImplementation(() => {
      throw new Error("backup failed");
    });
    if (failure === "rename") jest.spyOn(require("fs"), "renameSync").mockImplementation(() => {
      throw new Error("rename failed");
    });
    if (failure === "migration") {
      const write = fs.writeFileSync;
      jest.spyOn(require("fs") as typeof fs, "writeFileSync").mockImplementation((target, ...args) => {
        if (String(target).endsWith("-migration.ts")) throw new Error("migration failed");
        return write(target, ...args);
      });
    }
    try {
      expect(() => writePlannedMigration(dir, base as never, "Nullable", planPath)).toThrow();
      if (failure === "backup") expect(fs.readFileSync(file, "utf8")).toBe(text);
      else expect(fs.readFileSync(backup.mock.results[0].value as string, "utf8")).toBe(text);
    } finally {
      jest.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("[461.15] applies a nullable answer even when the effective schema needs no migration", () => {
  const { dir, file, planPath } = nullableProject();
  try {
    const after = readApsorcFile(file).apsorc;
    const deployed = JSON.parse(JSON.stringify(after));
    deployed.entities[0].fields[1].nullable = true;
    deployed.relationships[0].nullable = true;
    const plan = planMigration(deployed, after);
    for (const q of plan.questions) q.answer = "nullable";
    fs.writeFileSync(planPath, JSON.stringify(plan));
    const result = writePlannedMigration(dir, deployed, "Nullable", planPath);
    expect(result).toMatchObject({ ok: true, needed: false, schemaUpdated: true });
    expect(readApsorcFile(file).apsorc.entities[0].fields![1].nullable).toBe(true);
    expect(readApsorcFile(file).apsorc.relationships[0].nullable).toBe(true);
    expect(fs.existsSync(path.join(dir, "src/migrations"))).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const backupsIn = (dir: string) => {
  const backups = path.join(dir, ".apso/backups");
  return fs.existsSync(backups) ? fs.readdirSync(backups) : [];
};

test("[461.15] writes nothing when the schema has invalid storage", () => {
  const { dir, base, file, text, planPath } = nullableProject();
  try {
    const invalid = text.replace('"public": false', '"public": null');
    expect(invalid).not.toBe(text);
    fs.writeFileSync(file, invalid);
    const plan = fs.readFileSync(planPath, "utf8");
    expect(() => writePlannedMigration(dir, base as never, "Nullable", planPath)).toThrow(/storage/);
    expect(fs.readFileSync(file, "utf8")).toBe(invalid);
    expect(fs.readFileSync(planPath, "utf8")).toBe(plan);
    expect(backupsIn(dir)).toEqual([]);
    expect(fs.existsSync(path.join(dir, "src/migrations"))).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[461.15] stops before a write when a nullable target is ambiguous", () => {
  const { dir, base, file, text, planPath } = nullableProject();
  try {
    const schema = readApsorcFile(file).apsorc;
    schema.relationships.push({ ...schema.relationships[0] });
    const ambiguous = JSON.stringify(schema);
    expect(ambiguous).not.toBe(text);
    fs.writeFileSync(file, ambiguous);
    const plan = fs.readFileSync(planPath, "utf8");
    expect(() => writePlannedMigration(dir, base as never, "Nullable", planPath)).toThrow(/exactly one/);
    expect(fs.readFileSync(file, "utf8")).toBe(ambiguous);
    expect(fs.readFileSync(planPath, "utf8")).toBe(plan);
    expect(backupsIn(dir)).toEqual([]);
    expect(fs.existsSync(path.join(dir, "src/migrations"))).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[461.16] refuses a malformed plan before a migration, backup, or schema write", () => {
  const { dir, base, file, text, planPath } = nullableProject();
  const secret = "provider-secret-fixture";
  const malformed = `{"x":${secret}}`;
  try {
    fs.writeFileSync(planPath, malformed);
    let message = "";
    try {
      writePlannedMigration(dir, base as never, "Nullable", planPath);
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain(planPath);
    // Node cuts the text it quotes, so also look for the start of the value.
    expect(message).not.toContain("provider");
    expect(fs.readFileSync(file, "utf8")).toBe(text);
    expect(fs.readFileSync(planPath, "utf8")).toBe(malformed);
    expect(backupsIn(dir)).toEqual([]);
    expect(fs.existsSync(path.join(dir, "src/migrations"))).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[461.17] keeps each backup when the clock does not advance", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-backup-"));
  const file = path.join(dir, ".apsorc");
  jest.spyOn(Date.prototype, "toISOString").mockReturnValue("2026-01-01T00:00:00.000Z");
  try {
    const originals = ["first\r\n", "second", "third"];
    const backups = originals.map((text) => {
      fs.writeFileSync(file, text);
      return manager.createBackup(file, dir);
    });
    expect(new Set(backups).size).toBe(3);
    expect(backups.map((backup) => fs.readFileSync(backup, "utf8"))).toEqual(originals);
  } finally {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function linkedProject() {
  const project = nullableProject();
  const target = path.join(project.dir, "schemas/service.apsorc");
  fs.mkdirSync(path.dirname(target));
  fs.renameSync(project.file, target);
  fs.chmodSync(target, 0o600);
  fs.symlinkSync("schemas/service.apsorc", project.file);
  return { ...project, target };
}

test("[461.17] updates the file behind a symlink and keeps its mode", () => {
  const { dir, base, file, target, planPath } = linkedProject();
  try {
    expect(writePlannedMigration(dir, base as never, "Nullable", planPath)).toMatchObject({ ok: true, schemaUpdated: true });
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(file)).toBe(fs.realpathSync(target));
    expect(readApsorcFile(target).apsorc.entities[0].fields![1].nullable).toBe(true);
    expect(fs.statSync(target).mode % 0o1000).toBe(0o600);
    expect(fs.readdirSync(path.dirname(target))).toEqual(["service.apsorc"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each([0o644, 0o666])("[461.17] keeps schema mode %s despite the process umask", (mode) => {
  const { dir, base, file, planPath } = nullableProject();
  const umask = process.umask(0o077);
  try {
    fs.chmodSync(file, mode);
    writePlannedMigration(dir, base as never, "Nullable", planPath);
    expect(fs.statSync(file).mode % 0o1000).toBe(mode);
  } finally {
    process.umask(umask);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["-migration.ts", "-migration.plan.json"])("[461.17] names the backup and the recovery step when the %s write fails", (suffix) => {
  const { dir, base, text, planPath } = linkedProject();
  const write = fs.writeFileSync;
  jest.spyOn(require("fs") as typeof fs, "writeFileSync").mockImplementation((target, ...args) => {
    if (String(target).endsWith(suffix)) throw new Error("migration failed");
    return write(target, ...args);
  });
  try {
    let message = "";
    try {
      writePlannedMigration(dir, base as never, "Nullable", planPath);
    } catch (error) {
      message = String(error);
    }
    const [backup] = backupsIn(dir);
    expect(message).toContain(path.join(dir, ".apso/backups", backup));
    expect(message).toMatch(/copy .* to .*\.apsorc/i);
    expect(fs.readFileSync(path.join(dir, ".apso/backups", backup), "utf8")).toBe(text);
  } finally {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function deployedNullableProject() {
  const { dir, file, planPath } = nullableProject();
  const deployed = readApsorcFile(file).apsorc;
  deployed.entities = [{ name: "Invoice", fields: [{ name: "title", type: "text", nullable: true }] }] as never;
  deployed.relationships = [];
  const text = "// schema comment\r\n" + JSON.stringify(deployed, null, 2).replace('"nullable": true', '"nullable": false');
  fs.writeFileSync(file, text);
  const plan = planMigration(deployed, readApsorcFile(file).apsorc);
  expect(plan.questions.map((q) => q.id)).toEqual(["backfill:Invoice.title"]);
  plan.questions[0].answer = "nullable";
  fs.writeFileSync(planPath, JSON.stringify(plan));
  return { dir, deployed, file, text, planPath };
}

test("[461.18] deletes the used plan file, so a required field raises the question again", () => {
  const { dir, deployed, file, text, planPath } = deployedNullableProject();
  try {
    const result = writePlannedMigration(dir, deployed, "Nullable", planPath);
    expect(result).toMatchObject({ ok: true, needed: false, schemaUpdated: true });
    expect(readApsorcFile(file).apsorc.entities[0].fields![0].nullable).toBe(true);
    expect(fs.readFileSync(path.join(dir, result.backup!), "utf8")).toBe(text);
    expect(fs.existsSync(path.join(dir, "src/migrations"))).toBe(false);
    expect(fs.existsSync(planPath)).toBe(false);

    fs.writeFileSync(file, text);
    const again = writePlannedMigration(dir, deployed, "Nullable", planPath);
    expect(again.ok).toBe(false);
    expect(again.open?.map((q) => q.id)).toEqual(["backfill:Invoice.title"]);
    expect(fs.readFileSync(file, "utf8")).toBe(text);
    expect(backupsIn(dir)).toHaveLength(1);
    // The plan with the open question stays for the author to answer.
    expect(fs.existsSync(planPath)).toBe(true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["backup", "rename"])("[461.18] keeps the target and the nullable answer when the %s fails", (failure) => {
  const { dir, deployed, file, text, planPath } = deployedNullableProject();
  const fail = () => {
    throw new Error(`${failure} failed`);
  };
  if (failure === "backup") jest.spyOn(manager, "createBackup").mockImplementation(fail);
  else jest.spyOn(require("fs") as typeof fs, "renameSync").mockImplementation(fail);
  try {
    expect(() => writePlannedMigration(dir, deployed, "Nullable", planPath)).toThrow(`${failure} failed`);
    expect(fs.readFileSync(file, "utf8")).toBe(text);
    expect(JSON.parse(fs.readFileSync(planPath).toString()).questions[0].answer).toBe("nullable");
  } finally {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[461.18] names the plan, the backup and the recovery step when the plan deletion fails", () => {
  const { dir, deployed, file, text, planPath } = deployedNullableProject();
  const remove = fs.rmSync;
  jest.spyOn(require("fs") as typeof fs, "rmSync").mockImplementation((target, options) => {
    if (target === planPath) throw Object.assign(new Error("deletion failed"), { code: "EACCES" });
    remove(target, options);
  });
  try {
    let message = "";
    try {
      writePlannedMigration(dir, deployed, "Nullable", planPath);
    } catch (error) {
      message = String(error);
    }
    const [backup] = backupsIn(dir);
    expect(message).toContain("EACCES");
    expect(message).toContain(`Delete ${planPath}`);
    expect(message).toContain(`copy ${path.join(dir, ".apso/backups", backup)} to ${file}`);
    expect(fs.readFileSync(path.join(dir, ".apso/backups", backup), "utf8")).toBe(text);
    expect(readApsorcFile(file).apsorc.entities[0].fields![0].nullable).toBe(true);
  } finally {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
