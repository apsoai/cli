import { expect, describe, test } from "@jest/globals";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const root = path.join(__dirname, "../..");
const scriptPath = path.join(root, "scripts/scaffold-smoke.sh");
const workflowPath = path.join(root, ".github/workflows/scaffold-smoke.yml");
const script = fs.readFileSync(scriptPath, "utf8");
const lines = script.split("\n");

// Cut go_mod_tidy_with_retry out of the script: from its opening line to the
// next line that is exactly "}".
function extractRetryFunction(): string {
  const start = lines.indexOf("go_mod_tidy_with_retry() {");
  if (start === -1) throw new Error("go_mod_tidy_with_retry not found");
  const end = lines.indexOf("}", start);
  return lines.slice(start, end + 1).join("\n");
}

// Run the function under set -euo pipefail with go and sleep stubbed. The go
// stub takes its per-call exit codes from GO_EXITS (space separated).
function runRetry(goExits: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-retry-"));
  const goLog = path.join(dir, "go.log");
  const sleepLog = path.join(dir, "sleep.log");
  fs.writeFileSync(goLog, "");
  fs.writeFileSync(sleepLog, "");
  const program = [
    "set -euo pipefail",
    'read -r -a EXITS <<< "$GO_EXITS"',
    "CALL=0",
    // eslint-disable-next-line no-template-curly-in-string
    'go() { echo "$*" >> "$GO_LOG"; local code="${EXITS[$CALL]:-${EXITS[${#EXITS[@]}-1]}}"; CALL=$((CALL + 1)); return "$code"; }',
    'sleep() { echo "$*" >> "$SLEEP_LOG"; }',
    extractRetryFunction(),
    "go_mod_tidy_with_retry",
  ].join("\n");
  const res = spawnSync("bash", ["-c", program], {
    env: { ...process.env, GO_EXITS: goExits, GO_LOG: goLog, SLEEP_LOG: sleepLog },
    encoding: "utf8",
  });
  const read = (f: string) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
  const out = { code: res.status, stdout: res.stdout, goCalls: read(goLog), sleeps: read(sleepLog) };
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

describe("scaffold-smoke.sh go mod tidy retry (#132)", () => {
  test("[132.1] go mod tidy succeeds on the first attempt", () => {
    const r = runRetry("0");
    expect(r.code).toBe(0);
    expect(r.goCalls).toEqual(["mod tidy"]);
    expect(r.sleeps).toEqual([]);
    expect(r.stdout).not.toContain("retrying");
  });

  test("[132.2] go mod tidy fails once with a stream error and then succeeds", () => {
    const r = runRetry("1 0");
    expect(r.code).toBe(0);
    expect(r.goCalls).toEqual(["mod tidy", "mod tidy"]);
    expect(r.sleeps).toEqual(["10"]);
    expect(r.stdout).toContain("go mod tidy failed (attempt 1/3), retrying in 10s");
  });

  test("[132.3] go mod tidy fails on all three attempts", () => {
    const r = runRetry("1");
    expect(r.code).toBe(1);
    expect(r.goCalls).toHaveLength(3);
    expect(r.sleeps).toEqual(["10", "20"]);
    expect(r.stdout).toContain("go mod tidy failed (attempt 1/3), retrying in 10s");
    expect(r.stdout).toContain("go mod tidy failed (attempt 2/3), retrying in 20s");
    expect(r.stdout).toContain("FAIL: go mod tidy failed after 3 attempts");
  });

  test("[132.4] the script parses and the go branch resolves dependencies only through the retry", () => {
    execFileSync("bash", ["-n", scriptPath]);
    const defLine = lines.indexOf("go_mod_tidy_with_retry() {");
    const caseLine = lines.findIndex((l) => l.startsWith("case "));
    expect(defLine).toBeGreaterThan(-1);
    expect(defLine).toBeLessThan(caseLine);

    const goStart = lines.findIndex((l, i) => i > caseLine && l.trim() === "go)");
    const goEnd = lines.findIndex((l, i) => i > goStart && l.trim() === ";;");
    const goBranch = lines.slice(goStart, goEnd).map((l) => l.trim());
    expect(goBranch).toContain("go_mod_tidy_with_retry");

    const fnEnd = lines.indexOf("}", defLine);
    const tidyLines = lines
      .map((l, i) => ({ l: l.trim(), i }))
      .filter(({ l }) => !l.startsWith("#") && /(^|\W)go mod tidy/.test(l) && !l.includes("echo"));
    expect(tidyLines.length).toBeGreaterThan(0);
    for (const { i } of tidyLines) {
      expect(i).toBeGreaterThan(defLine);
      expect(i).toBeLessThan(fnEnd);
    }
  });

  test("[132.5] the Setup Go step turns off the setup-go cache", () => {
    const yml = fs.readFileSync(workflowPath, "utf8");
    const start = yml.indexOf("- name: Setup Go");
    expect(start).toBeGreaterThan(-1);
    const next = yml.indexOf("- name:", start + 1);
    const step = yml.slice(start, next === -1 ? undefined : next);
    expect(step).toContain("uses: actions/setup-go@v5");
    const withBlock = step.slice(step.indexOf("with:"));
    expect(withBlock).toMatch(/^\s+cache: false\s*$/m);
    expect(withBlock).toMatch(/^\s+go-version: "stable"\s*$/m);
  });

  test("[132.6] go mod tidy fails twice and succeeds on the third attempt", () => {
    const r = runRetry("1 1 0");
    expect(r.code).toBe(0);
    expect(r.goCalls).toHaveLength(3);
    expect(r.sleeps).toEqual(["10", "20"]);
    expect(r.stdout).toContain("go mod tidy failed (attempt 2/3), retrying in 20s");
    expect(r.stdout).not.toContain("FAIL:");
  });
});
