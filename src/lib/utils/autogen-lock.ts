import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

/** Where the lock lives, relative to the project root. */
export const LOCK_PATH = ".apso/autogen.lock";

/** Most diff lines shown for one file. */
export const MAX_DIFF_LINES = 20;

/**
 * The lock of the files that \`apso generate\` wrote (apsoai/cli#306). Paths are
 * relative to the project root and use "/".
 */
export interface AutogenLock {
  cliVersion: string;
  /** Each generated file and the sha256 of its content. */
  files: Record<string, string>;
  /** Other files under autogen/ when the first lock was written, such as .gitkeep. */
  seeds: string[];
}

export type DriftState = "changed" | "added" | "deleted" | "obsolete";

export interface Drift {
  path: string;
  state: DriftState;
  /** Line diff against the new content; absent when \`reason\` says why. */
  diff?: string[];
  reason?: string;
}

const HASH_RE = /^[\da-f]{64}$/;

/** Path from the project root with "/" separators. */
export const toProjectPath = (
  projectDir: string,
  absolutePath: string
): string => path.relative(projectDir, absolutePath).split(path.sep).join("/");

/**
 * sha256 of the content with each CRLF read as LF, so a Windows checkout
 * with core.autocrlf gives the same hash.
 */
export const hashContent = (content: string | Buffer): string => {
  const buffer =
    typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const bytes: number[] = [];
  let normalized: Buffer = buffer;
  if (buffer.includes("\r\n")) {
    for (let i = 0; i < buffer.length; i += 1) {
      if (!(buffer[i] === 0x0d && buffer[i + 1] === 0x0a))
        bytes.push(buffer[i]);
    }
    normalized = Buffer.from(bytes);
  }
  return crypto.createHash("sha256").update(normalized).digest("hex");
};

/** The text of the buffer, or null when it is not valid UTF-8. */
export const decodeUtf8 = (buffer: Buffer): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return null;
  }
};

const isAutogenPath = (file: unknown, autogenDir: string): file is string =>
  typeof file === "string" &&
  file.startsWith(autogenDir + "/") &&
  file.length > autogenDir.length + 1 &&
  !file.includes("\\") &&
  path.posix.normalize(file) === file &&
  !file.split("/").includes("..");

/**
 * Read lock text. Returns null when the text is not a valid lock for
 * \`autogenDir\` (the generated directory relative to the project root).
 */
export const parseLock = (
  text: string,
  autogenDir: string
): AutogenLock | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { cliVersion, files, seeds } = raw as Record<string, unknown>;
  if (typeof cliVersion !== "string") return null;
  if (!files || typeof files !== "object" || Array.isArray(files)) return null;
  const seedList = seeds === undefined ? [] : seeds;
  if (!Array.isArray(seedList)) return null;
  const outFiles: Record<string, string> = {};
  for (const [file, hash] of Object.entries(files as Record<string, unknown>)) {
    if (!isAutogenPath(file, autogenDir)) return null;
    if (typeof hash !== "string" || !HASH_RE.test(hash)) return null;
    outFiles[file] = hash;
  }
  for (const seed of seedList)
    if (!isAutogenPath(seed, autogenDir)) return null;
  return {
    cliVersion,
    files: sortKeys(outFiles),
    seeds: [...(seedList as string[])].sort(),
  };
};

const sortKeys = (record: Record<string, string>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const key of Object.keys(record).sort()) out[key] = record[key];
  return out;
};

/** The lock as stable JSON: sorted keys and seeds, two-space indent, final newline. */
export const serializeLock = (lock: AutogenLock): string =>
  JSON.stringify(
    {
      cliVersion: lock.cliVersion,
      files: sortKeys(lock.files),
      seeds: [...new Set(lock.seeds)].sort(),
    },
    null,
    2
  ) + "\n";

export type LockRead =
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "ok"; lock: AutogenLock };

export const readLock = (projectDir: string, autogenDir: string): LockRead => {
  const file = path.join(projectDir, LOCK_PATH);
  if (!fs.existsSync(file)) return { status: "missing" };
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { status: "invalid" };
  }
  const lock = parseLock(text, autogenDir);
  return lock ? { status: "ok", lock } : { status: "invalid" };
};

/** Write the lock to a temporary file in .apso/, then rename it into place. */
export const writeLock = (projectDir: string, lock: AutogenLock): void => {
  const file = path.join(projectDir, LOCK_PATH);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = path.join(
    path.dirname(file),
    ".autogen.lock." +
      process.pid +
      "." +
      crypto.randomBytes(4).toString("hex") +
      ".tmp"
  );
  try {
    fs.writeFileSync(temporary, serializeLock(lock));
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
};

/** Remove the header line that names the lock, which older CLI releases did not write. */
export const stripLockHeaderLine = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !line.includes(LOCK_PATH))
    .join("\n");

const toLines = (text: string): string[] =>
  text.replace(/\r\n/g, "\n").split("\n");

/**
 * A short line diff from \`generated\` (the content apso generate writes, as
 * "-" lines) to \`onDisk\` (as "+" lines). Shows at most \`max\` changed lines.
 */
export const lineDiff = (
  generated: string,
  onDisk: string,
  max = MAX_DIFF_LINES
): string[] => {
  const a = toLines(generated);
  const b = toLines(onDisk);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start])
    start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const ops: string[] = [];
  if (midA.length * midB.length > 1_000_000) {
    for (const line of midA) ops.push("- " + line);
    for (const line of midB) ops.push("+ " + line);
  } else {
    // Longest common subsequence over the changed middle.
    const rows = midA.length + 1;
    const cols = midB.length + 1;
    const table = new Uint32Array(rows * cols);
    for (let i = midA.length - 1; i >= 0; i -= 1) {
      for (let j = midB.length - 1; j >= 0; j -= 1) {
        table[i * cols + j] =
          midA[i] === midB[j]
            ? table[(i + 1) * cols + j + 1] + 1
            : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
        i += 1;
        j += 1;
      } else if (
        j < midB.length &&
        (i === midA.length ||
          table[i * cols + j + 1] >= table[(i + 1) * cols + j])
      ) {
        ops.push("+ " + midB[j]);
        j += 1;
      } else {
        ops.push("- " + midA[i]);
        i += 1;
      }
    }
  }
  const out = ["@@ line " + (start + 1), ...ops.slice(0, max)];
  if (ops.length > max)
    out.push("... " + (ops.length - max) + " more changed lines");
  return out;
};

const readDisk = (projectDir: string, file: string): Buffer | null => {
  try {
    return fs.readFileSync(path.join(projectDir, file));
  } catch {
    return null;
  }
};

const changedDrift = (
  file: string,
  generated: string | undefined,
  disk: Buffer,
  strip = false
): Drift => {
  if (generated === undefined)
    return {
      path: file,
      state: "obsolete",
      reason: "apso generate no longer writes this file and would delete it",
    };
  const text = decodeUtf8(disk);
  if (text === null)
    return {
      path: file,
      state: "changed",
      reason: "the file is not UTF-8 text",
    };
  return strip
    ? {
        path: file,
        state: "changed",
        diff: lineDiff(
          stripLockHeaderLine(generated),
          stripLockHeaderLine(text)
        ),
      }
    : { path: file, state: "changed", diff: lineDiff(generated, text) };
};

export interface LockCheck {
  drift: Drift[];
  /** Files in the lock that this run does not generate and that are on disk. */
  obsolete: string[];
}

/**
 * Compare the disk with the lock. \`generated\` maps each path this run
 * writes to its final content; \`onDisk\` lists the files under autogen/.
 */
export const checkAgainstLock = (
  projectDir: string,
  lock: AutogenLock,
  generated: Map<string, string>,
  onDisk: string[]
): LockCheck => {
  const drift: Drift[] = [];
  const obsolete: string[] = [];
  const present = new Set(onDisk);
  for (const [file, hash] of Object.entries(lock.files)) {
    const disk = present.has(file) ? readDisk(projectDir, file) : null;
    if (!generated.has(file) && disk) obsolete.push(file);
    if (!disk) {
      // A file that this run no longer writes and that is gone loses nothing.
      if (generated.has(file))
        drift.push({
          path: file,
          state: "deleted",
          reason: "the file is missing",
        });
      continue;
    }
    if (hashContent(disk) !== hash)
      drift.push(changedDrift(file, generated.get(file), disk));
  }
  const seeds = new Set(lock.seeds);
  for (const file of onDisk) {
    if (file in lock.files || seeds.has(file)) continue;
    // A file at a path that this run writes is overwritten, not deleted, so
    // --force keeps the generated file. Report it only when its content differs.
    const content = generated.get(file);
    if (content !== undefined) {
      const disk = readDisk(projectDir, file);
      if (disk && hashContent(disk) !== hashContent(content))
        drift.push(changedDrift(file, content, disk));
      continue;
    }
    drift.push({
      path: file,
      state: "added",
      reason: "the file is not in " + LOCK_PATH,
    });
  }
  drift.sort((x, y) => x.path.localeCompare(y.path));
  return { drift, obsolete: obsolete.sort() };
};

/**
 * With no lock, compare each generated file with the file on disk, ignoring
 * the header line that names the lock. \`stale\` lists the files the
 * header search would delete; each one counts as a difference.
 */
export const checkWithoutLock = (
  projectDir: string,
  generated: Map<string, string>,
  stale: string[]
): Drift[] => {
  const drift: Drift[] = [];
  for (const [file, content] of generated) {
    const disk = readDisk(projectDir, file);
    if (!disk) continue;
    const text = decodeUtf8(disk);
    if (
      text !== null &&
      stripLockHeaderLine(text.replace(/\r\n/g, "\n")) ===
        stripLockHeaderLine(content.replace(/\r\n/g, "\n"))
    )
      continue;
    drift.push(changedDrift(file, content, disk, true));
  }
  for (const file of stale) {
    drift.push({
      path: file,
      state: "obsolete",
      reason: "apso generate no longer writes this file and would delete it",
    });
  }
  drift.sort((x, y) => x.path.localeCompare(y.path));
  return drift;
};

export interface ReportOptions {
  hasLock: boolean;
  /** Where hand-written behavior goes, such as "src/extensions/". */
  extensionsDir: string;
  /** True when --adopt was passed on a project that has a lock. */
  adoptIgnored?: boolean;
}

/** The text printed to stderr when the drift check stops the command. */
export const formatDriftReport = (
  drift: Drift[],
  options: ReportOptions
): string => {
  const lines: string[] = [];
  lines.push(
    options.hasLock
      ? "[apso] apso generate stopped. These generated files were changed by hand since " +
          LOCK_PATH +
          " was written:"
      : "[apso] apso generate stopped. There is no " +
          LOCK_PATH +
          ", and these files differ from what apso generate writes:"
  );
  for (const item of drift) {
    lines.push("  " + item.state.padEnd(8) + " " + item.path);
    if (item.diff) {
      lines.push("      --- generated", "      +++ on disk");
      for (const line of item.diff) lines.push("      " + line);
    } else if (item.reason) {
      lines.push("      (no diff: " + item.reason + ")");
    }
  }
  lines.push(
    "",
    "[apso] Put schema changes in .apsorc and behavior in " +
      options.extensionsDir +
      ". Then run apso generate again."
  );
  if (options.hasLock) {
    if (options.adoptIgnored)
      lines.push(
        "[apso] --adopt applies only to a project with no " + LOCK_PATH + "."
      );
    lines.push(
      "[apso] To discard these changes and write the generated code, run apso generate --force."
    );
  } else {
    lines.push(
      "[apso] If you do not need these differences, run apso generate --adopt to write the generated code and create the lock (--force does the same)."
    );
  }
  return lines.join("\n");
};
