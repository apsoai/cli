import { describe, expect, test } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";

// apsoai/cli#295: ENTITY_TABLE_COLLISION ships in @apso/schema-tools 0.3.0.
// apsoai/cli#308: 0.3.1 lets a ManyToOne replace an implied inverse, as codegen does.
// apsoai/cli#328: 0.4.3 has CHECK_UNKNOWN_COLUMN with its token fixes.
// apsoai/cli#291: 0.4.0 and later have the appendOnly rules (no MISSING_TIMESTAMPS for an appendOnly entity).
const root = path.join(__dirname, "..", "..");
const read = (name: string) => fs.readFileSync(path.join(root, name), "utf8");

const parts = (version: string) => version.split(".").map((n) => Number.parseInt(n, 10));
const atLeast = (version: string, floor: string) => {
  const [a, b] = [parts(version), parts(floor)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

// apsoai/cli#274: 0.4.6 warns about softDelete on append-only entities.
const schemaToolsFloor = "0.4.6";

describe("@apso/schema-tools pin", () => {
  test("[295.7] [291.6] [274] every lockfile installs a @apso/schema-tools release that has the rules", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.dependencies["@apso/schema-tools"]).toBe(`^${schemaToolsFloor}`);

    const shrinkwrap = JSON.parse(read("npm-shrinkwrap.json"));
    expect(shrinkwrap.packages[""].dependencies["@apso/schema-tools"]).toBe(pkg.dependencies["@apso/schema-tools"]);
    const npmVersion: string = shrinkwrap.packages["node_modules/@apso/schema-tools"].version;
    expect(atLeast(npmVersion, schemaToolsFloor)).toBe(true);

    const bunMatch = read("bun.lock").match(/"@apso\/schema-tools": \["@apso\/schema-tools@(\d+\.\d+\.\d+)"/);
    expect(bunMatch?.[1]).toBe(npmVersion);
  });

  test("[328.7] every lockfile installs a @apso/schema-tools release that has the check-expression rule", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.dependencies["@apso/schema-tools"]).toBe(`^${schemaToolsFloor}`);

    const shrinkwrap = JSON.parse(read("npm-shrinkwrap.json"));
    const npmVersion: string = shrinkwrap.packages["node_modules/@apso/schema-tools"].version;
    expect(atLeast(npmVersion, schemaToolsFloor)).toBe(true);

    const bunMatch = read("bun.lock").match(/"@apso\/schema-tools": \["@apso\/schema-tools@(\d+\.\d+\.\d+)"/);
    expect(bunMatch?.[1]).toBe(npmVersion);
  });
});
