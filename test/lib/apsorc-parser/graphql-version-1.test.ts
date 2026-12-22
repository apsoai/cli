import { expect, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parseApsorc } from "../../../src/lib/apsorc-parser";

test("[316.11] apiType Graphql with apsorc version 1 fails validation", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apsorc-v1-graphql-"));
  const cwd = process.cwd();
  fs.writeFileSync(
    path.join(dir, ".apsorc"),
    JSON.stringify({ version: 1, rootFolder: "src", apiType: "Graphql", entities: [{ name: "Project", fields: [{ name: "title", type: "text" }] }] })
  );
  try {
    process.chdir(dir);
    expect(() => parseApsorc()).toThrow("Graphql is not supported for apsorc version 1");
  } finally {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
