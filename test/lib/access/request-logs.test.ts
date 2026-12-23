import { afterEach, expect, jest, test } from "@jest/globals";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import {
  accessRequestLogChecks,
  hasGeneratedRequestLogging,
} from "../../../src/lib/access/request-logs";

const base = "http://127.0.0.1:43210";
const route = "/api/memos";
const fixtureKey = { "x-api-key": "fixture-key" };

afterEach(() => {
  jest.restoreAllMocks();
});

function readWithLog(copies: number, echoId: boolean) {
  let stdout = "Service ready.\n";
  jest.spyOn(globalThis, "fetch").mockImplementation((input, options) => {
    expect(input).toBe(`${base}${route}?limit=1`);
    const headers = new Headers(options?.headers);
    expect(headers.get("x-api-key")).toBe(fixtureKey["x-api-key"]);
    const id = headers.get("x-request-id")!;
    stdout += (JSON.stringify({
      type: "request", requestId: id, method: "GET", path: route, status: 200,
    }) + "\n").repeat(copies);
    return Promise.resolve(new Response("[]", {
      headers: { "x-request-id": echoId ? id : "different-id" },
    }));
  });
  return accessRequestLogChecks(base, [{ route, tools: {} }], fixtureKey, () => stdout);
}

test("checks the authorized read and skips the tool check when no tool is exposed", async () => {
  const checks = await readWithLog(1, true);

  expect(checks).toEqual([{ name: "request log for authorized REST read", ok: true }]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("fails when the response returns another request ID", async () => {
  const [check] = await readWithLog(1, false);

  expect(check).toMatchObject({ ok: false, output: "The response did not return the request ID." });
});

test("fails when the successful read emits two records", async () => {
  const [check] = await readWithLog(2, true);

  expect(check).toMatchObject({ ok: false, output: "Expected one JSON request record, found 2." });
});

test("only enables the log check on Go and Python projects with generated logging", () => {
  const project = mkdtempSync(path.join(tmpdir(), "apso-request-logs-"));
  try {
    expect(hasGeneratedRequestLogging(project, "app", "python")).toBe(false);
    expect(hasGeneratedRequestLogging(project, ".", "go")).toBe(false);
    mkdirSync(path.join(project, "app", "autogen"), { recursive: true });
    mkdirSync(path.join(project, "autogen", "middleware"), { recursive: true });
    writeFileSync(path.join(project, "app", "autogen", "request_logging.py"), "");
    writeFileSync(path.join(project, "autogen", "middleware", "request_log.go"), "");
    expect(hasGeneratedRequestLogging(project, "app", "python")).toBe(true);
    expect(hasGeneratedRequestLogging(project, ".", "go")).toBe(true);
    expect(hasGeneratedRequestLogging(project, "app", "typescript")).toBe(false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
