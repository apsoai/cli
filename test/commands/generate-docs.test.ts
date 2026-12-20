import { expect, describe, it } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import Generate from "../../src/commands/generate";

// apsoai/cli#130: docs must say src/autogen is formatted by the bundled Biome config.
const root = path.join(__dirname, "../..");
const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
const start = readme.indexOf("### `apso generate`");
const section = readme.slice(start, readme.indexOf("\n### ", start + 1));
const biome = JSON.parse(fs.readFileSync(path.join(root, "src/lib/biome/biome.json")).toString());
const expected = "Skip Biome formatting after generation (TypeScript only)";

describe("apso generate formatting docs", () => {
  it("[130.1] README names Biome and its configured settings as the formatter of src/autogen", () => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(section).toMatch(/formats `src\/autogen` with its bundled Biome config/);
    expect(section).toContain(`${biome.javascript.formatter.quoteStyle} quotes`);
    expect(section).toContain(`line width ${biome.formatter.lineWidth}`);
  });

  it("[130.2] README tells Prettier users to ignore src/autogen", () => {
    expect(section).toMatch(/```[^\n]*\.prettierignore[^\n]*\n(?:[^\n]*\n)*?src\/autogen\n(?:[^\n]*\n)*?```/);
  });

  it("[130.3] The --skip-format docs no longer call the formatting step Prettier", () => {
    const row = section.split("\n").find((l) => l.startsWith("| `--skip-format`")) ?? "";
    const rowText = row.split("|")[2]?.trim();
    const flagText = Generate.flags["skip-format"].description;
    for (const t of [rowText, flagText]) {
      expect(t).not.toMatch(/prettier/i);
      expect(t).toBe(expected);
    }
  });
});
