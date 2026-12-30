import { expect, describe, test } from "@jest/globals";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { baselineFile, resolveBaseline } from "../../../src/lib/plan/baseline";

const schema = (n: number) =>
  ({
    version: 2,
    rootFolder: "src",
    entities: [{ name: `E${n}`, fields: [] }],
    relationships: [],
  } as any);
const project = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-resolve-"));
  fs.mkdirSync(path.join(dir, "src", "migrations"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(schema(9)));
  return dir;
};
const savePlan = (dir: string, ts: number, before: number, after: number) =>
  fs.writeFileSync(
    path.join(
      dir,
      "src",
      "migrations",
      `${ts}-SchemaUpdate-migration.plan.json`
    ),
    JSON.stringify({
      version: 1,
      questions: [],
      before: schema(before),
      after: schema(after),
    })
  );
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    stdio: "ignore",
  });

describe("resolveBaseline", () => {
  test("the newest migration's after schema", () => {
    const dir = project();
    savePlan(dir, 1000, 1, 2);
    savePlan(dir, 2000, 2, 3);
    const b = resolveBaseline(dir, schema(9));
    expect(b.schema.entities[0].name).toBe("E3");
    expect(b.source).toBe(
      "src/migrations/2000-SchemaUpdate-migration.plan.json"
    );
  });

  test("a plan in progress beats the newest migration", () => {
    const dir = project();
    savePlan(dir, 1000, 1, 2);
    const planPath = path.join(dir, ".apso", "migration-plan.json");
    fs.mkdirSync(path.dirname(planPath));
    fs.writeFileSync(
      planPath,
      JSON.stringify({ questions: [], before: schema(5) })
    );
    expect(
      resolveBaseline(dir, schema(9), undefined, planPath).schema.entities[0]
        .name
    ).toBe("E5");
  });

  test("--baseline beats everything", () => {
    const dir = project();
    savePlan(dir, 1000, 1, 2);
    const file = path.join(dir, "deployed.apsorc");
    fs.writeFileSync(file, JSON.stringify(schema(7)));
    expect(resolveBaseline(dir, schema(9), file).schema.entities[0].name).toBe(
      "E7"
    );
  });

  test("without planned migrations, the .apsorc from the last commit that changed them", () => {
    const dir = project();
    git(dir, "init", "-q");
    fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(schema(1)));
    fs.writeFileSync(path.join(dir, "src", "migrations", "1-Init.ts"), "");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "init");
    fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(schema(2)));
    git(dir, "commit", "-qam", "schema change, no migration yet");
    const b = resolveBaseline(dir, schema(2));
    expect(b.schema.entities[0].name).toBe("E1");
    expect(b.source).toMatch(/the last commit that changed src\/migrations/);
  });

  test("says what to do when nothing tells it", () => {
    expect(() => resolveBaseline(project(), schema(9))).toThrow(/--baseline/);
  });
});

const storage = { buckets: [{ name: "invoices", public: false, versioning: true }] };

test("[461.12] reads an isolated explicit JSONC baseline and refuses invalid files", () => {
  const dir = project();
  const file = path.join(dir, "deployed.apsorc");
  fs.writeFileSync(file, "// baseline\n" + JSON.stringify({ ...schema(1), storage }));
  const storageKey = "apso_storage__buckets";
  process.env[storageKey] = "unrelated";
  try {
    const result = resolveBaseline(dir, schema(9), file);
    expect(result.schema.storage).toEqual(storage);
    expect(result.source).toBe(file);
    for (const text of ['{"provider-secret-fixture":', JSON.stringify({ ...schema(1), storage: { buckets: [{ name: "" }] } })]) {
      fs.writeFileSync(file, text);
      expect(() => resolveBaseline(dir, schema(9), file)).toThrow();
      try {
        resolveBaseline(dir, schema(9), file);
      } catch (error) {
        expect(String(error)).not.toContain("provider-secret-fixture");
      }
    }
    fs.rmSync(file);
    expect(() => resolveBaseline(dir, schema(9), file)).toThrow();
  } finally {
    delete process.env[storageKey];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[461.13] reads committed JSONC and rejects corrupt committed schemas without fallback", () => {
  const dir = project();
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "src/migrations/1-Init.ts"), "");
  try {
    for (const text of ["// baseline\n" + JSON.stringify({ ...schema(1), storage }), '{"provider-secret-fixture":', JSON.stringify({ ...schema(1), storage: { buckets: [{ name: "" }] } }), ""]) {
      fs.writeFileSync(path.join(dir, ".apsorc"), text);
      fs.appendFileSync(path.join(dir, "src/migrations/1-Init.ts"), " ");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "baseline");
      if (text.startsWith("//")) {
        expect(resolveBaseline(dir, schema(9)).schema.storage).toEqual(storage);
        expect(resolveBaseline(dir, schema(9)).source).toContain("the last commit");
      } else {
        expect(() => resolveBaseline(dir, schema(9))).toThrow();
        try {
          resolveBaseline(dir, schema(9));
        } catch (error) {
          expect(String(error)).not.toContain("provider-secret-fixture");
          expect(String(error)).not.toContain("Can't tell");
        }
        const explicit = path.join(dir, "deployed.apsorc");
        fs.writeFileSync(explicit, JSON.stringify({ ...schema(1), storage }));
        expect(resolveBaseline(dir, schema(9), explicit).schema.storage).toEqual(storage);
        fs.rmSync(explicit);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[461.13] refuses invalid storage in saved baseline schemas before export", () => {
  const dir = project();
  const invalid = { ...schema(1), storage: { buckets: [{ name: "" }] } };
  const planPath = path.join(dir, "working.json");
  try {
    fs.writeFileSync(planPath, JSON.stringify({ before: invalid }));
    expect(() => resolveBaseline(dir, schema(9), undefined, planPath)).toThrow(/storage/);
    savePlan(dir, 1000, 1, 2);
    const saved = path.join(dir, "src/migrations/1000-SchemaUpdate-migration.plan.json");
    fs.writeFileSync(saved, JSON.stringify({ before: schema(1), after: invalid }));
    expect(() => resolveBaseline(dir, schema(9))).toThrow(/storage/);
    expect(() => baselineFile({ schema: invalid, source: "saved plan" })).toThrow(/storage/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const secret = "provider-secret-fixture";
// Node quotes the start of this value in its own JSON.parse message.
const malformedPlan = `{"x":${secret}}`;
const failure = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    expect(error).not.toHaveProperty("cause");
    return String(error);
  }
  throw new Error("The call did not fail.");
};

test("[461.16] refuses a malformed plan beside the last migration without a fallback or source text", () => {
  const dir = project();
  try {
    savePlan(dir, 1000, 1, 2);
    const name = "2000-SchemaUpdate-migration.plan.json";
    for (const text of [malformedPlan, "", "null", "[]"]) {
      fs.writeFileSync(path.join(dir, "src/migrations", name), text);
      const message = failure(() => resolveBaseline(dir, schema(9)));
      expect(message).toContain(name);
      expect(message).toContain("migration plan");
      expect(message).not.toContain("provider");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[461.16] refuses a malformed plan in progress without a fallback or source text", () => {
  const dir = project();
  try {
    savePlan(dir, 1000, 1, 2);
    const planPath = path.join(dir, ".apso/migration-plan.json");
    fs.mkdirSync(path.dirname(planPath));
    fs.writeFileSync(planPath, malformedPlan);
    const message = failure(() => resolveBaseline(dir, schema(9), undefined, planPath));
    expect(message).toContain(planPath);
    expect(message).not.toContain("provider");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[461.12] [461.13] ignores home and environment storage and refuses null storage", () => {
  const dir = project();
  const home = path.join(dir, "home");
  const { HOME } = process.env;
  const storageKey = "apso_storage__buckets";
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, ".apsorc"), JSON.stringify({ ...schema(1), storage: { buckets: [{ name: "unrelated" }] } }));
  process.env.HOME = home;
  process.env[storageKey] = "unrelated";
  const file = path.join(dir, "deployed.apsorc");
  const migration = path.join(dir, "src/migrations/1-Init.ts");
  const commit = (value: unknown) => {
    fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(value));
    fs.appendFileSync(migration, " ");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "baseline");
  };
  try {
    git(dir, "init", "-q");
    fs.writeFileSync(file, JSON.stringify(schema(1)));
    commit(schema(1));
    expect(resolveBaseline(dir, schema(9), file).schema).not.toHaveProperty("storage");
    expect(resolveBaseline(dir, schema(9)).schema).not.toHaveProperty("storage");
    fs.writeFileSync(file, JSON.stringify({ ...schema(1), storage: null }));
    commit({ ...schema(1), storage: null });
    expect(() => resolveBaseline(dir, schema(9), file)).toThrow(/storage/);
    expect(() => resolveBaseline(dir, schema(9))).toThrow(/storage/);
  } finally {
    if (HOME === undefined) delete process.env.HOME;
    else process.env.HOME = HOME;
    delete process.env[storageKey];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
