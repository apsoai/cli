import { describe, expect, test } from "@jest/globals";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const REPO_ROOT = path.resolve(__dirname, "../../..");
// eslint-disable-next-line node/no-extraneous-require -- jest is installed transitively via ts-jest
const JEST_BIN = require.resolve("jest/bin/jest");
const PROJECTION_TEST = "test/lib/generators/python-projection.test.ts";
const PROBE_CODE = "import sqlalchemy, aiosqlite, fastapi, httpx";
const GAP_LIST_TITLES = [
  "[400.7] fixed scalar conformance cases leave the Python known-gap list",
  "[401] fixed embed cases leave the Python known-gap list",
  "[402] fixed relation cases leave the Python known-gap list",
];

interface JestAssertionResult {
  title: string;
  status: string;
}

interface JestSuiteResult {
  assertionResults: JestAssertionResult[];
}

interface JestJsonReport {
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
  testResults: JestSuiteResult[];
}

interface ProjectionRunResult {
  status: number | null;
  report: JestJsonReport;
  driverCalls: string[];
}

function nodeOptionsWithVmModules(): string {
  const existing = process.env.NODE_OPTIONS ?? "";
  return existing.includes("--experimental-vm-modules")
    ? existing
    : [existing, "--experimental-vm-modules"].filter(Boolean).join(" ");
}

function assertionStatus(report: JestJsonReport, title: string): string | undefined {
  return report.testResults
    .flatMap((suite) => suite.assertionResults)
    .find((entry) => entry.title === title)?.status;
}

function runProjectionSuite(options: {
  probeExitCode: number;
  driverOutput?: string;
  extraArgs?: string[];
}): ProjectionRunResult {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-python-projection-skip-"));
  const stubPath = path.join(tmpDir, "python-stub");
  const logPath = path.join(tmpDir, "driver-calls.log");
  const reportPath = path.join(tmpDir, "report.json");
  const driverOutput = options.driverOutput ?? "[]";

  const stubScript = [
    "#!/usr/bin/env node",
    'const fs = require("fs");',
    "const args = process.argv.slice(2);",
    `if (args[0] === "-c" && args[1] === ${JSON.stringify(PROBE_CODE)}) {`,
    `  process.exit(${options.probeExitCode});`,
    "}",
    'if (args[0] === "driver.py") {',
    `  fs.appendFileSync(${JSON.stringify(logPath)}, "driver.py\\n");`,
    `  process.stdout.write(${JSON.stringify(driverOutput)});`,
    "  process.exit(0);",
    "}",
    'process.stderr.write("Unexpected python stub args: " + JSON.stringify(args) + "\\n");',
    "process.exit(2);",
    "",
  ].join("\n");

  try {
    fs.writeFileSync(stubPath, stubScript, { mode: 0o755 });
    const result = spawnSync(
      process.execPath,
      [
        JEST_BIN,
        PROJECTION_TEST,
        "--json",
        `--outputFile=${reportPath}`,
        "--coverage=false",
        ...(options.extraArgs ?? []),
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PYTHON: stubPath,
          NODE_OPTIONS: nodeOptionsWithVmModules(),
        },
      }
    );

    if (!fs.existsSync(reportPath)) {
      throw new Error(
        `Child Jest did not produce ${reportPath} (status=${result.status}): ${result.stderr}\n${result.stdout}`
      );
    }

    const report = JSON.parse(fs.readFileSync(reportPath).toString()) as JestJsonReport;
    const driverCalls = fs.existsSync(logPath)
      ? fs
          .readFileSync(logPath, "utf8")
          .split("\n")
          .filter(Boolean)
      : [];

    return { status: result.status, report, driverCalls };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("python-projection optional dependency gating (#439)", () => {
  test("[439.3] skips Python projection runtime tests when Python libraries are absent", () => {
    const { status, report, driverCalls } = runProjectionSuite({ probeExitCode: 1 });

    expect(status).toBe(0);
    expect(report.numFailedTests).toBe(0);
    expect(report.numPendingTests).toBe(24);
    expect(driverCalls).toEqual([]);
  }, 30_000);

  test("[439.4] runs Python projection runtime tests when Python libraries are available", () => {
    const { status, report, driverCalls } = runProjectionSuite({
      probeExitCode: 0,
      driverOutput: JSON.stringify([
        { status: 200, body: [{ name: "Alpha", qty: 3 }] },
        { status: 200, body: [{ name: "Alpha", qty: 3 }] },
      ]),
      extraArgs: ["-t", "\\[400\\.1\\]"],
    });

    expect(status).toBe(0);
    expect(report.numPassedTests).toBe(1);
    expect(report.numFailedTests).toBe(0);
    expect(
      assertionStatus(report, "[400.1] list returns exactly selected columns in both header modes")
    ).toBe("passed");
    expect(driverCalls.length).toBeGreaterThan(0);
  }, 30_000);

  test("[439.5] keeps Python gap-list checks active when Python libraries are absent", () => {
    const { report } = runProjectionSuite({ probeExitCode: 1 });

    expect(report.numPassedTests).toBe(3);
    for (const title of GAP_LIST_TITLES) {
      expect(assertionStatus(report, title)).toBe("passed");
    }
  }, 30_000);

  test("[439.6] executes all 24 Python projection runtime tests when Python libraries are available", () => {
    const { report, driverCalls } = runProjectionSuite({
      probeExitCode: 0,
      driverOutput: JSON.stringify([{ status: 500, body: {} }]),
    });

    expect(report.numTotalTests).toBe(27);
    expect(report.numPendingTests).toBe(0);
    expect(driverCalls.length).toBeGreaterThanOrEqual(24);
    for (const title of GAP_LIST_TITLES) {
      expect(assertionStatus(report, title)).toBe("passed");
    }
  }, 30_000);
});
