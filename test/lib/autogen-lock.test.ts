import { expect, describe, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  checkAgainstLock,
  hashContent,
  lineDiff,
  parseLock,
  serializeLock,
  stripLockHeaderLine,
} from "../../src/lib/utils/autogen-lock";

// apsoai/cli#306: the lock file helpers.
const HASH = "a".repeat(64);

describe("autogen lock helpers", () => {
  test("hashContent gives the same hash for LF and CRLF line ends", () => {
    expect(hashContent("a\r\nb\r\n")).toBe(hashContent("a\nb\n"));
    expect(hashContent(Buffer.from("a\r\nb"))).toBe(hashContent("a\nb"));
    expect(hashContent("a\nb")).toMatch(/^[\da-f]{64}$/);
  });

  test("parseLock accepts a lock written by serializeLock", () => {
    const text = serializeLock({
      cliVersion: "1.2.3",
      files: { "src/autogen/b.ts": HASH, "src/autogen/a.ts": HASH },
      seeds: ["src/autogen/.gitkeep"],
    });
    // Sorted keys keep the file stable in git.
    expect(text.indexOf("src/autogen/a.ts")).toBeLessThan(
      text.indexOf("src/autogen/b.ts")
    );
    expect(text.endsWith("\n")).toBe(true);
    expect(parseLock(text, "src/autogen")).toEqual({
      cliVersion: "1.2.3",
      files: { "src/autogen/a.ts": HASH, "src/autogen/b.ts": HASH },
      seeds: ["src/autogen/.gitkeep"],
    });
  });

  test.each([
    ["not JSON", "<<<<<<< HEAD"],
    [
      "a short hash",
      JSON.stringify({
        cliVersion: "1",
        files: { "src/autogen/a.ts": "abc" },
        seeds: [],
      }),
    ],
    [
      "a path outside autogen",
      JSON.stringify({
        cliVersion: "1",
        files: { "src/main.ts": HASH },
        seeds: [],
      }),
    ],
    [
      "a parent path",
      JSON.stringify({
        cliVersion: "1",
        files: { "src/autogen/../main.ts": HASH },
        seeds: [],
      }),
    ],
    [
      "an absolute path",
      JSON.stringify({
        cliVersion: "1",
        files: { "/src/autogen/a.ts": HASH },
        seeds: [],
      }),
    ],
    [
      "a seed outside autogen",
      JSON.stringify({ cliVersion: "1", files: {}, seeds: ["package.json"] }),
    ],
    ["no files map", JSON.stringify({ cliVersion: "1", seeds: [] })],
  ])("parseLock rejects %s", (_name, text) => {
    expect(parseLock(text, "src/autogen")).toBeNull();
  });

  test("parseLock reads paths under autogen/ for a Go project at the root", () => {
    const text = serializeLock({
      cliVersion: "1",
      files: { "autogen/models/widget.go": HASH },
      seeds: [],
    });
    expect(parseLock(text, "autogen")).not.toBeNull();
  });

  test("lineDiff shows an appended line and caps the output at 20 lines", () => {
    expect(lineDiff("a\nb\n", "a\nb\n// hand edit\n")).toContain(
      "+ // hand edit"
    );
    const many = Array.from({ length: 50 }, (_v, i) => "line " + i).join("\n");
    const diff = lineDiff("unchanged", "unchanged\n" + many);
    expect(diff).toHaveLength(20);
    expect(diff[0]).toBe("@@ line 2");
    expect(diff[diff.length - 1]).toBe("... 32 more changed lines");
  });

  test("stripLockHeaderLine removes only the header line that names the lock", () => {
    const text =
      "/**\n * Generated with Apso\n" +
      " * Change .apsorc and run \"apso generate\"; .apso/autogen.lock holds this file's hash.\n" +
      ' */\nconst lockPath = ".apso/autogen.lock";\n';
    expect(stripLockHeaderLine(text)).toBe(
      '/**\n * Generated with Apso\n */\nconst lockPath = ".apso/autogen.lock";\n'
    );
  });

  test("[306.3] reports every untracked file as added, including new generated paths", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-lock-"));
    try {
      const partPath = "src/autogen/Part/Part.entity.ts";
      const samePath = "src/autogen/Part/Part.service.ts";
      fs.mkdirSync(path.join(dir, "src/autogen/Part"), { recursive: true });
      fs.writeFileSync(path.join(dir, partPath), "// written by hand\n");
      fs.writeFileSync(path.join(dir, samePath), "service\n");
      const lock = { cliVersion: "1.0.0", files: {}, seeds: [] };
      const generated = new Map([
        [partPath, "entity\n"],
        [samePath, "service\n"],
      ]);
      const { drift } = checkAgainstLock(dir, lock, generated, [partPath, samePath]);
      expect(drift).toEqual([
        { path: partPath, state: "added", reason: "the file is not in .apso/autogen.lock" },
        { path: samePath, state: "added", reason: "the file is not in .apso/autogen.lock" },
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[306.3] reports a deleted locked file even when its entity is obsolete", () => {
    const file = "src/autogen/Widget/Widget.entity.ts";
    const lock = { cliVersion: "1.0.0", files: { [file]: HASH }, seeds: [] };
    expect(checkAgainstLock("unused", lock, new Map(), [])).toEqual({
      drift: [{ path: file, state: "deleted", reason: "the file is missing" }],
      obsolete: [],
    });
  });
});
