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

  test("non-empty baseline still runs generate", async () => {
    const { projectDir, apsorc, failBin, dataDir } = setup([
      { name: "Widget", fields: [{ name: "name", type: "text" }] },
    ]);

    const result = await buildBaseline(projectDir, apsorc, dataDir, failBin);

    expect(result.ok).toBe(false);
    expect(result.name).toBe("baseline");
    expect(result.output).toContain("boom");
  });

  test("invalid baseline returns a failed step instead of throwing", async () => {
    const { projectDir, apsorc, failBin, dataDir } = setup([]);
    fs.writeFileSync(apsorc, "{ not json");

    const result = await buildBaseline(projectDir, apsorc, dataDir, failBin);

    expect(result.ok).toBe(false);
    expect(result.name).toBe("baseline");
    expect(result.output).toContain("boom");
  });
});
