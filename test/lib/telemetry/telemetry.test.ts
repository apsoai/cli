import { expect, describe, test, beforeEach, afterEach, jest } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as Sentry from "@sentry/node";

jest.mock("@sentry/node");
jest.mock("posthog-node");

import { __testing, initTelemetry } from "../../../src/lib/telemetry/telemetry";

const { isDisabled, getOrCreateInstallId } = __testing;

describe("telemetry opt-out resolution (cli#96)", () => {
  const saved = {
    DO_NOT_TRACK: process.env.DO_NOT_TRACK,
    APSO_TELEMETRY: process.env.APSO_TELEMETRY,
    APSO_TELEMETRY_DISABLED: process.env.APSO_TELEMETRY_DISABLED,
  };

  beforeEach(() => {
    delete process.env.DO_NOT_TRACK;
    delete process.env.APSO_TELEMETRY;
    delete process.env.APSO_TELEMETRY_DISABLED;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("enabled by default (config flag false, no env)", () => {
    expect(isDisabled(false)).toBe(false);
  });

  test("config flag disables", () => {
    expect(isDisabled(true)).toBe(true);
  });

  test("APSO_TELEMETRY=0 disables (issue's canonical env var)", () => {
    process.env.APSO_TELEMETRY = "0";
    expect(isDisabled(false)).toBe(true);
  });

  test("APSO_TELEMETRY=false disables", () => {
    process.env.APSO_TELEMETRY = "false";
    expect(isDisabled(false)).toBe(true);
  });

  test("DO_NOT_TRACK=1 disables", () => {
    process.env.DO_NOT_TRACK = "1";
    expect(isDisabled(false)).toBe(true);
  });

  test("APSO_TELEMETRY_DISABLED=1 disables (legacy alias)", () => {
    process.env.APSO_TELEMETRY_DISABLED = "1";
    expect(isDisabled(false)).toBe(true);
  });
});

describe("anonymous install id (cli#96)", () => {
  test("returns the persisted id unchanged when present (stable across runs)", () => {
    const existing = "11111111-2222-3333-4444-555555555555";
    expect(getOrCreateInstallId(existing)).toBe(existing);
  });
});

describe("crash report breadcrumbs (cli#467)", () => {
  const saved = { ...process.env };
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-telemetry-"));
    for (const key of ["DO_NOT_TRACK", "APSO_TELEMETRY", "APSO_TELEMETRY_DISABLED"]) delete process.env[key];
    process.env.APSO_CONFIG_DIR = dir;
    // initTelemetry adds process handlers that must not stay in the test run.
    jest.spyOn(process, "on").mockReturnValue(process);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...saved };
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("[467.9] the crash report breadcrumbs contain no storage URL", () => {
    initTelemetry();
    const { beforeBreadcrumb } = jest.mocked(Sentry.init).mock.calls[0][0]!;
    const storage = { category: "http", data: { url: "https://api.apso.dev/storage/links/secret-token" } };
    const other = { category: "http", data: { url: "https://app.apso.cloud/api/services" } };
    const plain = { category: "console", message: "text" };

    expect(beforeBreadcrumb!(storage)).toBeNull();
    expect(beforeBreadcrumb!(other)).toBe(other);
    expect(beforeBreadcrumb!(plain)).toBe(plain);
  });
});
