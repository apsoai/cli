import { describe, test, expect } from "@jest/globals";
import { spawn } from "child_process";
import * as path from "path";

/**
 * Test the global error handlers that capture crashes.
 * Each test spawns a child that loads src/lib/telemetry/telemetry.ts through
 * ts-node, so the suite runs without a prior build. Each child writes a
 * __READY__ sentinel after initTelemetry() so a load failure cannot pass as
 * a crash exit.
 */
const repoRoot = path.resolve(__dirname, "../../..");
const telemetryPath = path.join(repoRoot, "src/lib/telemetry/telemetry.ts");
const READY = "__READY__";
const READY_LINE = `require("fs").writeSync(1, "${READY}\\n");`;
const spawnTimeout = 15_000; // cold ts-node startup under a parallel jest run
const testTimeout = 20_000;

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  readyAt?: number;
  closedAt: number;
}

function runChild(script: string, timeoutMs = spawnTimeout): Promise<ChildResult> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["-r", require.resolve("ts-node/register/transpile-only"), "-e", script],
      { cwd: repoRoot, timeout: timeoutMs, env: { ...process.env, APSO_TELEMETRY: "0" } },
    );
    let stdout = "";
    let stderr = "";
    let readyAt: number | undefined;
    child.stdout.on("data", (data) => {
      stdout += data.toString();
      if (readyAt === undefined && stdout.includes(READY)) readyAt = Date.now();
    });
    child.stderr.on("data", (data) => {
      stderr += data.toString();
    });
    child.on("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr, readyAt, closedAt: Date.now() });
    });
  });
}

function expectCrashExit(result: ChildResult): void {
  expect(result.stdout).toContain(READY);
  expect(result.signal).toBeNull();
  expect(result.code).not.toBe(0);
}

describe("global error handlers", () => {
  test("[278.1] uncaughtException exits non-zero and prints to stderr", async () => {
    const result = await runChild(`
      require(${JSON.stringify(telemetryPath)}).initTelemetry();
      ${READY_LINE}
      setTimeout(() => {
        throw new Error('Test uncaught exception');
      }, 100);
    `);
    expectCrashExit(result);
    expect(result.stderr).toContain("Test uncaught exception");
  }, testTimeout);

  test("[278.2] unhandledRejection exits non-zero and prints to stderr", async () => {
    const result = await runChild(`
      require(${JSON.stringify(telemetryPath)}).initTelemetry();
      ${READY_LINE}
      setTimeout(() => {
        Promise.reject(new Error('Test unhandled rejection'));
      }, 100);
    `);
    expectCrashExit(result);
    expect(result.stderr).toContain("Test unhandled rejection");
  }, testTimeout);

  test("[278.3] a child that fails to load telemetry never prints the ready sentinel", async () => {
    const missing = path.join(repoRoot, "src/lib/telemetry/missing.ts");
    const result = await runChild(`
      require(${JSON.stringify(missing)}).initTelemetry();
      ${READY_LINE}
    `);
    expect(result.code).not.toBe(0);
    expect(result.stdout).not.toContain(READY);
  }, testTimeout);

  test("[278.4] crash handler does not hang when flush stalls", async () => {
    // The 2s crash timeout must end the process: measured from __READY__,
    // not from spawn, because ts-node startup takes over a second.
    const result = await runChild(`
      const telemetry = require(${JSON.stringify(telemetryPath)});
      // Mock shutdownTelemetry to stall forever
      telemetry.shutdownTelemetry = () => new Promise(() => {});
      telemetry.initTelemetry();
      ${READY_LINE}
      setTimeout(() => {
        throw new Error('Test timeout');
      }, 100);
    `);
    expectCrashExit(result);
    expect(result.readyAt).toBeDefined();
    expect(result.closedAt - (result.readyAt as number)).toBeLessThan(3500);
  }, testTimeout);

  test("[278.5] re-entry guard prevents double handling", async () => {
    // If the error handler itself throws (e.g., during telemetry capture),
    // the re-entry guard catches it and exits immediately
    const result = await runChild(`
      const telemetry = require(${JSON.stringify(telemetryPath)});
      let callCount = 0;
      telemetry.captureException = function() {
        callCount++;
        if (callCount === 1) {
          throw new Error('Telemetry error');
        }
      };
      telemetry.initTelemetry();
      ${READY_LINE}
      setTimeout(() => {
        throw new Error('Initial error');
      }, 100);
    `);
    expectCrashExit(result);
    expect(result.stderr.length).toBeGreaterThan(0);
  }, testTimeout);
});
