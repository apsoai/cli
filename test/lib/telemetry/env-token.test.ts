import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// apsoai/cli#261 [261.18]: APSO_TOKEN credentials carry no user id, so
// telemetry keeps the install id and never aliases it to a shared value.
const capture = jest.fn();
const alias = jest.fn();
jest.mock("posthog-node", () => ({
  PostHog: jest
    .fn()
    .mockImplementation(() => ({
      capture,
      alias,
      identify: jest.fn(),
      shutdown: jest.fn(),
    })),
}));
jest.mock("@sentry/node", () => ({
  init: jest.fn(),
  setUser: jest.fn(),
  setTag: jest.fn(),
  captureException: jest.fn(),
  close: jest.fn(),
}));

const savedEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  jest.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-telemetry-token-"));
  process.env.HOME = dir;
  process.env.APSO_CONFIG_DIR = path.join(dir, "config");
  fs.mkdirSync(process.env.APSO_CONFIG_DIR);
  fs.writeFileSync(
    path.join(process.env.APSO_CONFIG_DIR, "config.json"),
    JSON.stringify({ installId: "inst-1", telemetryNoticeShown: true })
  );
  delete process.env.APSO_TELEMETRY;
  delete process.env.APSO_TELEMETRY_DISABLED;
  delete process.env.DO_NOT_TRACK;
  process.env.APSO_TOKEN = "tok-261";
});

afterEach(() => {
  for (const key of Object.keys(process.env))
    if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("telemetry identity with APSO_TOKEN", () => {
  test("[261.18] keeps the install telemetry identity when APSO_TOKEN authenticates", () => {
    let telemetry:
      | typeof import("../../../src/lib/telemetry/telemetry")
      | undefined;
    jest.isolateModules(() => {
      // eslint-disable-next-line node/no-missing-require
      telemetry = require("../../../src/lib/telemetry/telemetry");
    });
    telemetry!.initTelemetry();
    telemetry!.track("cli_command_started", { command: "init" });

    expect(fs.existsSync(path.join(dir, "config", "credentials.json"))).toBe(
      false
    );
    expect(capture).toHaveBeenCalled();
    expect(
      (capture.mock.calls[0][0] as { distinctId: string }).distinctId
    ).toBe("inst-1");
    expect(alias).not.toHaveBeenCalled();
    const config = JSON.parse(
      fs.readFileSync(path.join(dir, "config", "config.json")).toString()
    );
    expect(config.telemetryAliasedUserId).not.toBe("token");
    expect(JSON.stringify(config)).not.toContain("tok-261");
  });
});
