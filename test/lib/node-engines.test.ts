import { describe, expect, test } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";

const root = path.join(__dirname, "..", "..");
const read = (name: string) => fs.readFileSync(path.join(root, name), "utf8");

// Parse a strict MAJOR[.MINOR[.PATCH]] version string without semver.
const parseVersion = (version: string): [number, number, number] => {
  const match = version.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
  if (!match) {
    throw new Error(`Unsupported version format: ${version}`);
  }
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2] ?? "0", 10),
    Number.parseInt(match[3] ?? "0", 10),
  ];
};

// Check whether version satisfies a strict >=MAJOR[.MINOR[.PATCH]] range.
const satisfiesGteRange = (version: string, range: string): boolean => {
  if (!range.startsWith(">=")) {
    throw new Error(`Unsupported engines.node range: ${range}`);
  }
  const actual = parseVersion(version);
  const minimum = parseVersion(range.slice(2).trim());
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== minimum[i]) {
      return actual[i] > minimum[i];
    }
  }
  return true;
};

const readNodeMatrix = (workflow: string): string[] => {
  const match = workflow.match(/^\s*node:\s*\[([^\]]+)]/m);
  if (!match) {
    throw new Error("Node matrix not found in .github/workflows/unitTests.yml");
  }
  return match[1]
    .split(",")
    .map((entry) => entry.trim().replace(/^["']|["']$/g, ""));
};

const extractSection = (markdown: string, heading: string): string => {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
  if (start === -1) {
    throw new Error(`Section "## ${heading}" not found in README.md`);
  }
  const endOffset = lines
    .slice(start + 1)
    .findIndex((line) => /^##\s+/.test(line));
  const end = endOffset === -1 ? lines.length : start + 1 + endOffset;
  return lines.slice(start, end).join("\n");
};

describe("Node.js version metadata (#348)", () => {
  test("[348.1] declares Node >=22 in package.json and npm-shrinkwrap.json", () => {
    const pkg = JSON.parse(read("package.json"));
    const shrinkwrap = JSON.parse(read("npm-shrinkwrap.json"));

    expect(pkg.engines.node).toBe(">=22");
    expect(shrinkwrap.packages[""].engines.node).toBe(">=22");
  });

  test("[348.2] sets .nvmrc to a Node major version in the CI test matrix", () => {
    const nvmrc = read(".nvmrc").trim();
    const matrix = readNodeMatrix(read(".github/workflows/unitTests.yml"));

    expect(matrix).toContain(nvmrc);
    expect(["22", "24"]).toContain(nvmrc);
  });

  test("[348.3] rejects Node 18 and Node 20 with the engines.node range", () => {
    const pkg = JSON.parse(read("package.json"));
    const range: string = pkg.engines.node;

    expect(satisfiesGteRange("18.0.0", range)).toBe(false);
    expect(satisfiesGteRange("18.20.4", range)).toBe(false);
    expect(satisfiesGteRange("20.0.0", range)).toBe(false);
    expect(satisfiesGteRange("20.19.0", range)).toBe(false);
  });

  test("[348.4] accepts Node 22.0.0 and Node 24 and rejects Node 21.9.9", () => {
    const pkg = JSON.parse(read("package.json"));
    const range: string = pkg.engines.node;

    expect(satisfiesGteRange("21.9.9", range)).toBe(false);
    expect(satisfiesGteRange("22.0.0", range)).toBe(true);
    expect(satisfiesGteRange("24.0.0", range)).toBe(true);
    expect(satisfiesGteRange("24.22.1", range)).toBe(true);
  });

  test("[348.5] states Node.js 22 or higher in the README.md install section", () => {
    const installSection = extractSection(read("README.md"), "Install");

    expect(installSection).toContain("Requires Node.js 22 or higher.");
    expect(installSection).not.toContain("Node.js 18");
  });
});
