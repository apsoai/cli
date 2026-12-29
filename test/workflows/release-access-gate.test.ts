/* eslint-disable no-template-curly-in-string */
import { describe, expect, test } from "@jest/globals";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const repoRoot = path.join(__dirname, "../..");
const workflowPath = path.join(repoRoot, ".github/workflows/onPushToMain.yml");
const formatterPath = path.join(repoRoot, "scripts/format-access-summary.mjs");

function extractGateRunBlock(workflow: string): string {
  const start = workflow.indexOf("- name: Run access rules suite against staging");
  if (start === -1) throw new Error("staging access gate step not found");
  const next = workflow.indexOf("\n    - name: Bump version and tag", start);
  const section = workflow.slice(start, next === -1 ? undefined : next);
  const runIdx = section.indexOf("run: |");
  if (runIdx === -1) throw new Error("run block not found");
  return section
    .slice(runIdx + "run: |".length)
    .replace(/^\n/, "")
    .split("\n")
    .map((line) => line.replace(/^ {8}/, ""))
    .join("\n");
}

function runGateScript(
  script: string,
  env: Record<string, string>,
  cwd: string
) {
  return spawnSync("bash", ["-c", script], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      ...env,
    },
    encoding: "utf8",
  });
}

describe("onPushToMain.yml staging access rules gate (apsoai/cli#381)", () => {
  const workflow = fs.readFileSync(workflowPath, "utf8");
  const gateScript = extractGateRunBlock(workflow);

  test("triggers on push to main and runs the staging gate after Build and before bump, tag, release, and publish", () => {
    expect(workflow).toMatch(/on:\s*\n\s*push:\s*\n\s*branches:\s*\[main]/);

    const idxBuild = workflow.indexOf("- name: Build");
    const idxGate = workflow.indexOf("- name: Run access rules suite against staging");
    const idxBump = workflow.indexOf("- name: Bump version and tag");
    const idxTag = workflow.indexOf("- name: Explicitly Create and Push Tag");
    const idxRelease = workflow.indexOf("- name: Create GitHub Release");
    const idxPublish = workflow.indexOf("- name: Publish to npm");

    expect(idxBuild).toBeGreaterThan(-1);
    expect(idxGate).toBeGreaterThan(idxBuild);
    expect(idxBump).toBeGreaterThan(idxGate);
    expect(idxTag).toBeGreaterThan(idxBump);
    expect(idxRelease).toBeGreaterThan(idxTag);
    expect(idxPublish).toBeGreaterThan(idxRelease);
  });

  test("maps required and optional GitHub Actions secrets and invokes the checked-out CLI binary", () => {
    expect(workflow).toContain("STAGING_ACCESS_SERVICE_URL: ${{ secrets.STAGING_ACCESS_SERVICE_URL }}");
    expect(workflow).toContain("APSO_ACCESS_API_KEY: ${{ secrets.STAGING_ACCESS_API_KEY }}");
    expect(workflow).toContain("APSO_ACCESS_OTHER_SERVICE_API_KEY: ${{ secrets.STAGING_ACCESS_OTHER_SERVICE_API_KEY }}");
    expect(workflow).toContain("APSO_ACCESS_USER_TOKEN: ${{ secrets.STAGING_ACCESS_USER_TOKEN }}");
    expect(workflow).toContain("APSO_ACCESS_OTHER_SERVICE_TOKEN: ${{ secrets.STAGING_ACCESS_OTHER_SERVICE_TOKEN }}");
    expect(workflow).toContain("APSO_ACCESS_DIRECT_URL: ${{ secrets.STAGING_ACCESS_DIRECT_URL }}");
    expect(workflow).toContain("APSO_ACCESS_ROUTE: ${{ secrets.STAGING_ACCESS_ROUTE }}");
    expect(workflow).toContain('node ./bin/run test access --url "$STAGING_ACCESS_SERVICE_URL" --json');
    expect(workflow).not.toContain("continue-on-error: true");
  });

  test("fails fast with missing secret names and never prints provided secret values", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-gate-missing-"));
    try {
      const summaryFile = path.join(tmpDir, "summary.md");
      const providedKey = "sk_secret_should_never_appear_12345";

      const allMissing = runGateScript(
        gateScript,
        { GITHUB_STEP_SUMMARY: summaryFile },
        tmpDir
      );
      expect(allMissing.status).toBe(1);
      expect(allMissing.stdout).toContain("STAGING_ACCESS_SERVICE_URL");
      expect(allMissing.stdout).toContain("STAGING_ACCESS_API_KEY");
      expect(allMissing.stdout).toContain("STAGING_ACCESS_OTHER_SERVICE_API_KEY");
      expect(fs.readFileSync(summaryFile, "utf8")).toContain("STAGING_ACCESS_SERVICE_URL");

      fs.writeFileSync(summaryFile, "");
      const missingOther = runGateScript(
        gateScript,
        {
          GITHUB_STEP_SUMMARY: summaryFile,
          STAGING_ACCESS_SERVICE_URL: "https://staging.example.com",
          APSO_ACCESS_API_KEY: providedKey,
        },
        tmpDir
      );
      expect(missingOther.status).toBe(1);
      expect(missingOther.stdout).toContain("STAGING_ACCESS_OTHER_SERVICE_API_KEY");
      expect(missingOther.stdout).not.toContain(providedKey);
      expect(missingOther.stderr).not.toContain(providedKey);
      expect(fs.readFileSync(summaryFile, "utf8")).not.toContain(providedKey);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("passes on exit 0, fails on exit 1, writes per-rule summary, and leaks zero secrets", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-gate-run-"));
    try {
      fs.mkdirSync(path.join(tmpDir, "bin"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "scripts"), { recursive: true });
      fs.copyFileSync(formatterPath, path.join(tmpDir, "scripts", "format-access-summary.mjs"));

      const apiKey = "sk_live_staging_key_never_log_11111";
      const otherKey = "sk_live_other_key_never_log_22222";
      const userToken = "eyJ_user_token_never_log_33333";
      const stagingUrl = "https://staging-canary.example.com";

      const writeStub = (resultObj: unknown, exitCode: number) => {
        const stub = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] !== "test" || args[1] !== "access" || args[2] !== "--url" || args[4] !== "--json") {
  process.stderr.write("unexpected args: " + JSON.stringify(args));
  process.exit(2);
}
process.stdout.write(JSON.stringify(${JSON.stringify(resultObj)}) + "\\n");
process.exit(${exitCode});
`;
        fs.writeFileSync(path.join(tmpDir, "bin", "run"), stub);
      };

      // Pass run
      const passSummary = path.join(tmpDir, "pass-summary.md");
      writeStub(
        {
          ok: true,
          steps: [{ name: "target", ok: true }],
          lines: [
            { id: "R15", rule: "Valid key", result: "pass", cases: 2, detail: "" },
            { id: "R16", rule: "Other service key", result: "pass", cases: 2, detail: "" },
            { id: "R17", rule: "Forged header", result: "pass", cases: 4, detail: "" },
            { id: "R18", rule: "No key", result: "pass", cases: 2, detail: "" },
            { id: "R19", rule: "Browser preflight", result: "pass", cases: 1, detail: "" },
            { id: "R20", rule: "Key table isolation", result: "pass", cases: 3, detail: "" },
          ],
          failures: [],
          notes: [],
        },
        0
      );

      const passRun = runGateScript(
        gateScript,
        {
          GITHUB_STEP_SUMMARY: passSummary,
          STAGING_ACCESS_SERVICE_URL: stagingUrl,
          APSO_ACCESS_API_KEY: apiKey,
          APSO_ACCESS_OTHER_SERVICE_API_KEY: otherKey,
          APSO_ACCESS_USER_TOKEN: userToken,
        },
        tmpDir
      );
      expect(passRun.status).toBe(0);
      const passMd = fs.readFileSync(passSummary, "utf8");
      expect(passMd).toContain("Staging Access Rules Gate: PASSED");
      for (const id of ["R15", "R16", "R17", "R18", "R19", "R20"]) {
        expect(passMd).toContain(`| ${id} | pass |`);
      }
      for (const secret of [apiKey, otherKey, userToken]) {
        expect(passRun.stdout).not.toContain(secret);
        expect(passRun.stderr).not.toContain(secret);
        expect(passMd).not.toContain(secret);
      }

      // Fail run (with defense-in-depth redaction test if detail ever carried a secret)
      const failSummary = path.join(tmpDir, "fail-summary.md");
      writeStub(
        {
          ok: false,
          steps: [{ name: "target", ok: true }],
          lines: [
            { id: "R15", rule: "Valid key", result: "pass", cases: 1, detail: "" },
            { id: "R19", rule: "Browser preflight", result: "FAIL", cases: 1, detail: "" },
          ],
          failures: [
            {
              rules: ["R19"],
              leg: "typescript",
              label: "[R19] browser CORS preflight requesting x-api-key is refused",
              pass: false,
              detail: `leaked ${apiKey} and ${otherKey}`,
            },
          ],
          notes: [],
        },
        1
      );

      const failRun = runGateScript(
        gateScript,
        {
          GITHUB_STEP_SUMMARY: failSummary,
          STAGING_ACCESS_SERVICE_URL: stagingUrl,
          APSO_ACCESS_API_KEY: apiKey,
          APSO_ACCESS_OTHER_SERVICE_API_KEY: otherKey,
          APSO_ACCESS_USER_TOKEN: userToken,
        },
        tmpDir
      );
      expect(failRun.status).toBe(1);
      const failMd = fs.readFileSync(failSummary, "utf8");
      expect(failMd).toContain("Staging Access Rules Gate: FAILED");
      expect(failMd).toContain("| R19 | FAIL |");
      expect(failMd).toContain("[REDACTED]");
      for (const secret of [apiKey, otherKey, userToken, stagingUrl]) {
        expect(failRun.stdout).not.toContain(secret);
        expect(failRun.stderr).not.toContain(secret);
        expect(failMd).not.toContain(secret);
      }

      // Invalid JSON fails the gate even if the CLI process exited 0
      const badJsonSummary = path.join(tmpDir, "bad-json-summary.md");
      fs.writeFileSync(
        path.join(tmpDir, "bin", "run"),
        "#!/usr/bin/env node\nprocess.stdout.write('not json');\nprocess.exit(0);\n"
      );
      const badJsonRun = runGateScript(
        gateScript,
        {
          GITHUB_STEP_SUMMARY: badJsonSummary,
          STAGING_ACCESS_SERVICE_URL: stagingUrl,
          APSO_ACCESS_API_KEY: apiKey,
          APSO_ACCESS_OTHER_SERVICE_API_KEY: otherKey,
        },
        tmpDir
      );
      expect(badJsonRun.status).toBe(1);
      expect(fs.readFileSync(badJsonSummary, "utf8")).toContain("Staging Access Rules Gate: FAILED");

      // Empty lines with ok: true still fails and prints FAILED in summary and stdout
      const emptyLinesSummary = path.join(tmpDir, "empty-lines-summary.md");
      writeStub({ ok: true, steps: [], lines: [], failures: [], notes: [] }, 0);
      const emptyLinesRun = runGateScript(
        gateScript,
        {
          GITHUB_STEP_SUMMARY: emptyLinesSummary,
          STAGING_ACCESS_SERVICE_URL: stagingUrl,
          APSO_ACCESS_API_KEY: apiKey,
          APSO_ACCESS_OTHER_SERVICE_API_KEY: otherKey,
        },
        tmpDir
      );
      expect(emptyLinesRun.status).toBe(1);
      expect(emptyLinesRun.stdout).toContain("Staging access rules gate FAILED");
      expect(fs.readFileSync(emptyLinesSummary, "utf8")).toContain("Staging Access Rules Gate: FAILED");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
