import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Generate from "../../src/commands/generate";
import SchemaLint from "../../src/commands/schema/lint";
import SchemaValidate from "../../src/commands/schema/validate";

// apsoai/cli#291: appendOnly through the commands a developer runs.
const FIXTURE = path.join(__dirname, "..", "fixtures", "append-only.apsorc");
type Apsorc = { language: string; auth?: unknown; entities: Record<string, any>[]; relationships: unknown[] };

const cwd = process.cwd();
let dir: string;
let exitCode: typeof process.exitCode;
beforeEach(() => {
  exitCode = process.exitCode;
  process.exitCode = undefined;
});
afterEach(() => {
  process.chdir(cwd);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
  process.exitCode = exitCode;
});

/** A project folder with the fixture .apsorc, changed by `change`. */
const project = (change?: (apsorc: Apsorc) => void): string => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-append-only-"));
  const apsorc: Apsorc = JSON.parse(fs.readFileSync(FIXTURE).toString());
  change?.(apsorc);
  fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(apsorc));
  process.chdir(dir);
  return dir;
};
const auditEvent = (apsorc: Apsorc) => apsorc.entities.find((e) => e.name === "AuditEvent")!;

/** The error a command rejects with, or null when it succeeds. */
const failure = (run: Promise<unknown>) =>
  run.then(
    () => null,
    (error: any) => error
  );

describe("apso generate on an appendOnly entity", () => {
  test.each([["update"], ["delete"]])("[291.8] permissions.%s fails with exit 1 and writes nothing", async (op) => {
    jest.spyOn(console, "log").mockReturnValue();
    project((apsorc) => {
      apsorc.auth = { provider: "better-auth", url: "https://auth.example.com" };
      auditEvent(apsorc).permissions = { [op]: ["admin"] };
    });
    const error = await failure(Generate.run(["--skip-format"]));
    expect(error?.message).toContain(
      `AuditEvent.permissions.${op}: AuditEvent is appendOnly, so it has no ${op} route. Remove permissions.${op}.`
    );
    expect(error?.oclif?.exit).toBe(1);
    expect(fs.existsSync(path.join(dir, "src", "autogen"))).toBe(false);
  });

  test("[291.9] an mcp list with update fails", async () => {
    jest.spyOn(console, "log").mockReturnValue();
    project((apsorc) => {
      auditEvent(apsorc).mcp = ["read", "update"];
    });
    const error = await failure(Generate.run(["--skip-format"]));
    expect(error?.message).toContain(
      "AuditEvent.mcp: AuditEvent is appendOnly, so it has no update or delete tool. Remove update and delete from mcp."
    );
  });

  test.each([["true"], [1]])("[291.5] appendOnly %p fails", async (value) => {
    jest.spyOn(console, "log").mockReturnValue();
    project((apsorc) => {
      auditEvent(apsorc).appendOnly = value;
    });
    const error = await failure(Generate.run(["--skip-format"]));
    expect(error?.message).toContain("AuditEvent.appendOnly must be true or false");
  });

  test.each([
    ["CASCADE", { cascadeDelete: true }],
    ["SET NULL", { onDelete: "SET NULL", nullable: true }],
  ])("[291.14] a foreign key with ON DELETE %s fails", async (sql, rule) => {
    jest.spyOn(console, "log").mockReturnValue();
    project((apsorc) => {
      Object.assign(apsorc.relationships[1] as object, rule);
    });
    const error = await failure(Generate.run(["--skip-format"]));
    expect(error?.message).toContain(
      `AuditEvent.appendOnly: the foreign key to Workspace uses ON DELETE ${sql}, which changes or removes AuditEvent rows. Use RESTRICT or NO ACTION.`
    );
  });

  test("[291.19] a foreignKeys entry with ON DELETE CASCADE fails and writes nothing", async () => {
    jest.spyOn(console, "log").mockReturnValue();
    project((apsorc) => {
      auditEvent(apsorc).foreignKeys = [
        { name: "audit_event_org_fk", column: "workspaceId", to: "Organization", onDelete: "CASCADE" },
      ];
    });
    const error = await failure(Generate.run(["--skip-format"]));
    expect(error?.message).toContain(
      "AuditEvent.appendOnly: the foreign key to Organization uses ON DELETE CASCADE, which changes or removes AuditEvent rows. Use RESTRICT or NO ACTION."
    );
    expect(fs.existsSync(path.join(dir, "src", "autogen"))).toBe(false);
  });

  test.each([["go"], ["python"]])("[292.6] %s rejects an appendOnly foreign key that can delete rows", async (language) => {
    jest.spyOn(console, "log").mockReturnValue();
    project((apsorc) => {
      apsorc.language = language;
      Object.assign(apsorc.relationships[1] as object, { cascadeDelete: true });
    });
    const error = await failure(Generate.run(["--skip-format", "--language", language]));
    expect(error?.message).toContain("AuditEvent.appendOnly: the foreign key to Workspace uses ON DELETE CASCADE");
    expect(error?.oclif?.exit).toBe(1);
    expect(fs.existsSync(path.join(dir, "src", "autogen"))).toBe(false);
  });
});

describe("apso schema commands on an appendOnly entity", () => {
  test("[291.1] apso schema validate --local passes", async () => {
    const out: string[] = [];
    jest.spyOn(SchemaValidate.prototype, "log").mockImplementation((line?: string) => {
      out.push(String(line));
    });
    jest.spyOn(SchemaValidate.prototype, "warn").mockImplementation((w) => w);
    project();
    // Resolving is exit code 0; a failed validate rejects.
    expect(await failure(SchemaValidate.run(["--local"]))).toBeNull();
    expect(out).toContain("Validation passed.");
  });

  test("[291.6] apso schema lint --json reports no MISSING_TIMESTAMPS for AuditEvent", async () => {
    const out: string[] = [];
    jest.spyOn(SchemaLint.prototype, "log").mockImplementation((line?: string) => {
      out.push(String(line));
    });
    project();
    expect(await failure(SchemaLint.run(["--json"]))).toBeNull();
    const result = JSON.parse(out.join("\n"));
    expect(
      result.issues.filter((i: { rule: string; entity?: string }) => i.rule === "MISSING_TIMESTAMPS" && i.entity === "AuditEvent")
    ).toEqual([]);
  });
});
