import { describe, expect, jest, test } from "@jest/globals";
import fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  apsorcIdentityWarning,
  writeApsorcIdentity,
} from "../../src/lib/utils/apsorc-identity";

// apsoai/cli#261: init and link write the registered service's identity into .apsorc.
const ids = { serviceName: "my-api", serviceId: "42", workspaceId: "7" };

function tmp(contents?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apsorc-identity-"));
  if (contents !== undefined)
    fs.writeFileSync(path.join(dir, ".apsorc"), contents);
  return dir;
}

describe("writeApsorcIdentity", () => {
  test("[261.8] replaces existing identity keys in .apsorc and does not duplicate them", () => {
    const entities = [
      { name: "Widget", fields: [{ name: "title", type: "text" }] },
    ];
    const dir = tmp(
      JSON.stringify(
        { version: 2, serviceName: "old", serviceId: "1", entities },
        null,
        4
      ) + "\n"
    );

    expect(writeApsorcIdentity(dir, ids)).toBe(true);

    const text = fs.readFileSync(path.join(dir, ".apsorc"), "utf8");
    const parsed = JSON.parse(text);
    expect(parsed.serviceName).toBe("my-api");
    expect(parsed.serviceId).toBe("42");
    expect(parsed.workspaceId).toBe("7");
    expect(text.split('"serviceName"')).toHaveLength(2);
    expect(Object.keys(parsed)).toEqual([
      "version",
      "serviceName",
      "serviceId",
      "workspaceId",
      "entities",
    ]);
    // Every top-level key line keeps the 4-space indent.
    const topLevelKeys = text
      .split("\n")
      .filter((line) =>
        ["version", "serviceName", "serviceId", "workspaceId", "entities"].some(
          (key) => line.trimStart().startsWith(`"${key}":`)
        )
      );
    expect(topLevelKeys).toHaveLength(5);
    for (const line of topLevelKeys) expect(line).toMatch(/^ {4}\S/);
    expect(parsed.entities).toEqual(entities);
  });

  test("[261.9] leaves a missing or non-JSON .apsorc unchanged", () => {
    const missing = tmp();
    const notJson = tmp("not json");

    expect(writeApsorcIdentity(missing, ids)).toBe(false);
    expect(writeApsorcIdentity(notJson, ids)).toBe(false);

    expect(fs.existsSync(path.join(missing, ".apsorc"))).toBe(false);
    expect(fs.readFileSync(path.join(notJson, ".apsorc"), "utf8")).toBe(
      "not json"
    );
  });
});

describe("identity persistence after registration", () => {
  test("[385.1] saves identity while preserving schema fields", () => {
    const entities = [{ name: "Widget", fields: [] }];
    const dir = tmp(
      JSON.stringify(
        { version: 2, serviceName: "old", serviceId: "1", entities },
        null,
        4
      ) + "\n"
    );
    try {
      expect(writeApsorcIdentity(dir, ids)).toBe(true);
      const text = fs.readFileSync(path.join(dir, ".apsorc"), "utf8");
      expect(text).toContain('\n    "serviceName": "my-api"');
      expect(JSON.parse(text)).toEqual({
        version: 2,
        ...ids,
        entities,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[385.2] returns false when writing identity is denied before modification", () => {
    const raw = JSON.stringify({ version: 2, entities: [] });
    const dir = tmp(raw);
    const write = jest.spyOn(fs, "writeFileSync").mockImplementation(() => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    });
    try {
      expect(writeApsorcIdentity(dir, ids)).toBe(false);
      expect(fs.readFileSync(path.join(dir, ".apsorc"), "utf8")).toBe(raw);
    } finally {
      write.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test("[385.5] preserves missing and invalid schemas and supplies recovery identity", () => {
    for (const contents of [undefined, "not json", "[]", "null"]) {
      const dir = tmp(contents);
      const file = path.join(dir, ".apsorc");
      try {
        expect(writeApsorcIdentity(dir, ids)).toBe(false);
        if (contents === undefined) expect(fs.existsSync(file)).toBe(false);
        else expect(fs.readFileSync(file, "utf8")).toBe(contents);
        const warning = apsorcIdentityWarning(ids);
        for (const value of [".apsorc", "my-api", "42", "7"])
          expect(warning).toContain(value);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
