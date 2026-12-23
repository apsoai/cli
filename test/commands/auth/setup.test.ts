import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import * as path from "path";
import AuthSetup from "../../../src/commands/auth/setup";

const mockPrompt = jest.fn<() => Promise<unknown>>();
const service = { id: "17", slug: "example", name: "Example" };
const clerk = { provider: "clerk", jwt: { issuer: "https://issuer.example" } };
jest.mock("inquirer", () => ({ prompt: (...args: []) => mockPrompt(...args) }));
jest.mock("../../../src/lib/telemetry/telemetry");
jest.mock("../../../src/lib/config", () => ({
  credentials: {
    isValid: () => true,
    needsRefresh: () => false,
    read: () => ({ tokens: { accessToken: "fixture-token" } }),
  },
  projectLink: { read: () => ({ workspaceId: "42" }) },
  globalConfig: { read: () => ({ apiUrl: "https://api.test", activeWorkspaceId: "99" }) },
}));
jest.mock("../../../src/lib/utils/interactive", () => ({ isInteractive: () => true }));

const run = () => AuthSetup.run([], path.resolve(__dirname, "../../.."));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json" },
});

function setup(environment = "staging", auth: unknown = clerk, confirmed = true) {
  mockPrompt.mockReset()
    .mockResolvedValueOnce({ service })
    .mockResolvedValueOnce({ environment, provider: "clerk" })
    .mockResolvedValueOnce({ confirmed })
    .mockResolvedValueOnce({ key: "fixture-value" });
  return jest.spyOn(global, "fetch")
    .mockRejectedValue(new Error("Unexpected request"))
    .mockResolvedValueOnce(json({ data: [service] }))
    .mockResolvedValueOnce(json([{ environment_type: "staging" }])) // eslint-disable-line camelcase
    .mockResolvedValueOnce(json({ apsorc: { auth } }));
}

beforeEach(() => {
  jest.replaceProperty(process, "env", { ...process.env, APSO_WORKSPACE_ID: "" });
});
afterEach(() => {
  jest.restoreAllMocks();
});

test.each([
  ["staging", "?environment=staging"],
  ["production", ""],
])("confirms and writes one protected secret to %s", async (environment, query) => {
  if (environment === "production") process.env.APSO_WORKSPACE_ID = "73";
  const request = setup(environment).mockResolvedValueOnce(json({ value: "masked-result" }));
  const log = jest.spyOn(AuthSetup.prototype, "log").mockImplementation(() => {
    // Capture output without printing it.
  });
  await run();
  expect(mockPrompt).toHaveBeenNthCalledWith(3, [expect.objectContaining({
    type: "confirm", message: `Set CLERK_SECRET_KEY for example (${environment})?`, default: false,
  })]);
  expect(mockPrompt).toHaveBeenNthCalledWith(4, [expect.objectContaining({ type: "password", mask: "*" })]);
  expect(request).toHaveBeenCalledTimes(4);
  const [url, options] = request.mock.calls[3];
  expect(url).toBe(`https://api.test/api/services/17/environment-variables${query}`);
  expect(options?.method).toBe("POST");
  expect(options?.headers).toMatchObject({
    Authorization: "Bearer fixture-token",
    "X-Workspace-Id": environment === "production" ? "73" : "42",
    "Content-Type": "application/json",
  });
  expect(JSON.parse(String(options?.body))).toEqual({
    key: "CLERK_SECRET_KEY", value: "fixture-value", isSecret: true,
  });
  expect(log.mock.calls).toEqual([[`Registered CLERK_SECRET_KEY for example (${environment}).`]]);
});

test("declining confirmation skips secret entry and write", async () => {
  const request = setup("staging", clerk, false);
  await run();
  expect(mockPrompt).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenCalledTimes(3);
});

test.each([
  { auth: [clerk, clerk] }, { auth: { provider: "clerk" } },
])("refuses an invalid auth config before asking for a key %#", async ({ auth }) => {
  const request = setup("staging", auth);
  await expect(run()).rejects.toThrow(/sign-in configuration/);
  expect(mockPrompt).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(3);
});

test("configures one issuer and keeps the rest of the service schema", async () => {
  const schema = { version: 2, entities: [{ name: "Project" }], auth: null };
  const request = setup("staging", null);
  mockPrompt.mockReset()
    .mockResolvedValueOnce({ service })
    .mockResolvedValueOnce({ environment: "staging" })
    .mockResolvedValueOnce({ issuer: clerk.jwt.issuer })
    .mockResolvedValueOnce({ confirmed: true })
    .mockResolvedValueOnce({ key: "fixture-value" });
  request.mockReset()
    .mockResolvedValueOnce(json({ data: [service] }))
    .mockResolvedValueOnce(json([]))
    .mockResolvedValueOnce(json({ apsorc: schema }))
    .mockResolvedValueOnce(json({ value: "masked-result" }))
    .mockResolvedValueOnce(json({ apsorc: schema }))
    .mockResolvedValueOnce(json({ apsorc: { ...schema, auth: clerk } }));
  await run();
  expect(request).toHaveBeenCalledTimes(6);
  expect(request.mock.calls[3][0]).toBe("https://api.test/api/services/17/environment-variables?environment=staging");
  const [url, options] = request.mock.calls[5];
  expect(url).toBe("https://api.test/api/services/17");
  expect(options?.method).toBe("PATCH");
  expect(JSON.parse(String(options?.body))).toEqual({ apsorc: { ...schema, auth: clerk } });
});

test("does not propagate a write error containing the input", async () => {
  setup().mockResolvedValueOnce(json({ message: 'raw error {"value":"fixture-value"}' }, 400));
  await expect(run()).rejects.toThrow(/^Could not confirm registration of CLERK_SECRET_KEY\.$/);
});
