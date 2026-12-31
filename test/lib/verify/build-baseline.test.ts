import { expect, describe, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { buildBaseline } from "../../../src/lib/verify";

const tmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const setup = (entities: unknown[]) => {
  const projectDir = tmp("apso-build-baseline-project-");
  fs.mkdirSync(path.join(projectDir, "node_modules"));
  const work = tmp("apso-build-baseline-work-");
  const apsorc = path.join(work, "baseline.apsorc");
  fs.writeFileSync(
    apsorc,
    JSON.stringify({ version: 2, rootFolder: "src", entities, relationships: [] })
  );
  const failBin = path.join(work, "fail.js");
  fs.writeFileSync(failBin, 'console.log("boom"); process.exit(1);');
  const dataDir = tmp("apso-build-baseline-data-");
  return { projectDir, apsorc, failBin, dataDir };
};

const baselineCopies = () =>
  fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("apso-baseline-"));

describe("buildBaseline", () => {
  test("empty baseline skips codegen", async () => {
    const { projectDir, apsorc, failBin, dataDir } = setup([]);
    const before = new Set(baselineCopies());

    const result = await buildBaseline(projectDir, apsorc, dataDir, failBin);

    expect(result).toEqual({ name: "baseline", ok: true });
    expect(fs.readdirSync(dataDir)).toEqual([]);
    expect(baselineCopies().filter((f) => !before.has(f))).toEqual([]);
  });

  test("non-empty baseline runs generate without the original project's lock", async () => {
    const { projectDir, apsorc, failBin, dataDir } = setup([
      { name: "Widget", fields: [{ name: "name", type: "text" }] },
    ]);
    const lock = path.join(projectDir, ".apso", "autogen.lock");
    fs.mkdirSync(path.dirname(lock));
    fs.writeFileSync(lock, "original lock");
    fs.writeFileSync(failBin, `
      const fs = require("fs");
      console.log(fs.existsSync(".apso/autogen.lock") ? "copied lock" : "generate without lock");
      process.exit(1);
    `);

    const result = await buildBaseline(projectDir, apsorc, dataDir, failBin);

    expect(result.ok).toBe(false);
    expect(result.name).toBe("baseline");
    expect(result.output).toContain("generate without lock");
    expect(fs.readFileSync(lock, "utf8")).toBe("original lock");
  });

  test("invalid baseline returns a failed step instead of throwing", async () => {
    const { projectDir, apsorc, failBin, dataDir } = setup([]);
    fs.writeFileSync(apsorc, "{ not json");

    const result = await buildBaseline(projectDir, apsorc, dataDir, failBin);

    expect(result.ok).toBe(false);
    expect(result.name).toBe("baseline");
    expect(result.output).toContain("Cannot read or parse .apsorc");
  });
});


test("[461.11] validates commented baselines before code generation and retains storage", async () => {
  const { projectDir, apsorc, failBin, dataDir } = setup([]);
  const storage = { buckets: [{ name: "invoices", public: false, versioning: true }] };
  const schema = { version: 2, entities: [], storage };
  fs.writeFileSync(apsorc, "// baseline\n" + JSON.stringify(schema));
  expect(await buildBaseline(projectDir, apsorc, dataDir, failBin)).toEqual({ name: "baseline", ok: true });
  const capture = path.join(dataDir, "received.json");
  fs.writeFileSync(failBin, `
    const fs = require("fs");
    fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
      text: fs.readFileSync(".apsorc", "utf8"),
      home: fs.realpathSync(process.env.HOME),
      cwd: process.cwd(),
      inheritedStorage: process.env["apso_storage__buckets"]
    }));
    console.log("captured");
    process.exit(1);
  `);
  fs.writeFileSync(apsorc, "/* baseline */\n" + JSON.stringify({ ...schema, entities: [{ name: "Invoice", fields: [] }] }));
  const environment = process.env;
  const storageKey = "apso_storage__buckets";
  process.env = { ...environment, [storageKey]: "unrelated" };
  try {
    const result = await buildBaseline(projectDir, apsorc, dataDir, failBin);
    expect(result.output).toContain("captured");
    const captured = JSON.parse(fs.readFileSync(capture).toString());
    expect(captured.text).toContain('"invoices"');
    expect(captured.home).toBe(captured.cwd);
    expect(captured).not.toHaveProperty("inheritedStorage");
  } finally {
    process.env = environment;
  }
  fs.rmSync(capture);
  for (const text of ['{"entities": [], "storage": {"buckets": [{"name": ""}]}}', '{"provider-secret-fixture":', ""]) {
    fs.writeFileSync(apsorc, text);
    // eslint-disable-next-line no-await-in-loop -- Each case replaces the same baseline file.
    const failed = await buildBaseline(projectDir, apsorc, dataDir, failBin);
    expect(failed.ok).toBe(false);
    expect(failed.output).not.toContain("provider-secret-fixture");
    expect(fs.existsSync(capture)).toBe(false);
  }
  fs.rmSync(apsorc);
  const absent = await buildBaseline(projectDir, apsorc, dataDir, failBin);
  expect(absent.ok).toBe(false);
});
