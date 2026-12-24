import { describe, expect, test } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";

// apsoai/cli#261 [261.14]: apso init has no offline flag any more, so nothing
// in the repo may pass it. The flag is spelled in two parts here so this file
// does not match its own search.
const root = path.resolve(__dirname, "../..");
const FLAG = ["--skip", "platform"].join("-");

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === "dist") return [];
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(file) : [file];
  });

describe("the removed apso init offline flag", () => {
  test("[261.14] removes every use of the offline init flag from the CLI repo", () => {
    const files = [
      path.join(root, "README.md"),
      ...["src", "scripts", "test", "features"].flatMap((dir) =>
        walk(path.join(root, dir))
      ),
    ];
    const matches = files
      .filter((file) => fs.readFileSync(file, "utf8").includes(FLAG))
      .map((file) => path.relative(root, file))
      .sort();
    expect(matches).toEqual([
      "features/261.feature",
      "test/commands/init.test.ts",
    ]);
    // The [261.5] test is the only test that passes the flag.
    const initTest = fs.readFileSync(
      path.join(root, "test/commands/init.test.ts"),
      "utf8"
    );
    const lines = initTest.split("\n").filter((line) => line.includes(FLAG));
    expect(lines.some((line) => line.includes("[261.5]"))).toBe(true);

    // The smoke scripts make their project offline, without apso init.
    for (const file of [
      "scripts/scaffold-smoke.sh",
      "scripts/auth-smoke.mjs",
      "scripts/postgrest-smoke.mjs",
      "test/commands/dev.go-e2e.test.ts",
    ]) {
      const text = fs.readFileSync(path.join(root, file), "utf8");
      expect(text).toContain("new-test-project.mjs");
      // No line runs the CLI's init command.
      expect(text).not.toMatch(/(bin\/run"?|\bCLI,\s*\[|\bcliBin,)\s*"?init\b/);
    }
    // The helper calls no platform API.
    const helper = fs.readFileSync(
      path.join(root, "scripts/new-test-project.mjs"),
      "utf8"
    );
    expect(helper).toContain("cloneTemplate");
    expect(helper).not.toMatch(/servicesApi|workspacesApi|lib\/api/);
  });
});
