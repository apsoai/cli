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

function setup({
  environment = "staging",
  schema = { auth: clerk },
  confirmed = true,
  issuer,
}: { environment?: string; schema?: unknown; confirmed?: boolean; issuer?: string } = {}) {
  mockPrompt.mockReset()
    .mockResolvedValueOnce({ service })
    .mockResolvedValueOnce({ environment, provider: "clerk" });
  if (issuer !== undefined) mockPrompt.mockResolvedValueOnce({ issuer });
  mockPrompt.mockResolvedValueOnce({ confirmed })
    .mockResolvedValueOnce({ key: "fixture-value" });
  return jest.spyOn(global, "fetch")
    .mockRejectedValue(new Error("Unexpected request"))
    .mockResolvedValueOnce(json({ data: [service] }))
    .mockResolvedValueOnce(json([{ environment_type: "staging" }])) // eslint-disable-line camelcase
    .mockResolvedValueOnce(json({ apsorc: schema }));
}

let originalExitCode: typeof process.exitCode;
beforeEach(() => {
  originalExitCode = process.exitCode;
  jest.replaceProperty(process, "env", { ...process.env, APSO_WORKSPACE_ID: "" });
});
afterEach(() => {
  process.exitCode = originalExitCode;
  jest.restoreAllMocks();
});

test.each(["staging", "production"])("rotates the Clerk key in %s with one request", async (environment) => {
  if (environment === "production") process.env.APSO_WORKSPACE_ID = "73";
  const request = setup({ environment }).mockResolvedValueOnce(json({ provider: "clerk", providerChanged: false }));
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
  expect(url).toBe(`https://api.test/api/services/17/environment-variables/clerk-provider?environment=${environment}`);
  expect(options?.method).toBe("PATCH");
  expect(options?.headers).toMatchObject({
    Authorization: "Bearer fixture-token",
    "X-Workspace-Id": environment === "production" ? "73" : "42",
    "Content-Type": "application/json",
  });
  expect(JSON.parse(String(options?.body))).toEqual({
    issuer: clerk.jwt.issuer, expectedAuth: clerk, secret: "fixture-value",
  });
  expect(log.mock.calls).toEqual([[
    `Saved CLERK_SECRET_KEY for example (${environment}). ` +
    `Select Apply Changes for ${environment} in the service dashboard.`,
  ]]);
});

test("declining confirmation skips secret entry and write", async () => {
  const request = setup({ confirmed: false });
  await run();
  expect(mockPrompt).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenCalledTimes(3);
});

test.each([
  { auth: [clerk, clerk] }, { auth: { provider: "clerk" } },
])("refuses an invalid auth config before asking for a key %#", async ({ auth }) => {
  const request = setup({ schema: { auth } });
  await expect(run()).rejects.toThrow(/sign-in configuration/);
  expect(mockPrompt).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(3);
});

test.each([
  { label: "no auth block", action: "Configure Clerk" },
  { label: "an existing provider", auth: [{ ...clerk, provider: "auth0" }], action: "Replace auth0 with Clerk" },
])("configures Clerk and saves its protected key in one request with $label", async ({ auth, action }) => {
  const schema = { version: 2, entities: [{ name: "Project" }], auth };
  const request = setup({ schema, issuer: clerk.jwt.issuer })
    .mockResolvedValueOnce(json({ provider: "clerk", providerChanged: true }));
  const log = jest.spyOn(AuthSetup.prototype, "log").mockImplementation(() => {
    // Capture output without printing it.
  });
  await run();
  expect(mockPrompt).toHaveBeenNthCalledWith(4, [expect.objectContaining({
    message: `${action} for example in all environments and store CLERK_SECRET_KEY in staging?`,
  })]);
  expect(request).toHaveBeenCalledTimes(4);
  const [url, options] = request.mock.calls[3];
  expect(url).toBe("https://api.test/api/services/17/environment-variables/clerk-provider?environment=staging");
  expect(options?.method).toBe("PATCH");
  expect(JSON.parse(String(options?.body))).toEqual({
    issuer: clerk.jwt.issuer, expectedAuth: auth ?? null, secret: "fixture-value",
  });
  expect(log).toHaveBeenCalledWith(
    "Saved CLERK_SECRET_KEY for example (staging). Configured Clerk for example. " +
    "Run 'apso schema pull' in the linked project. Regenerate the service. Deploy the regenerated code."
  );
});

test.each([
  { status: 409, message: "The service sign-in settings changed. Reload the current settings and retry." },
  { status: 503, message: "Could not confirm the Clerk save. Reload the current settings before you retry." },
  { status: 200, message: "Could not confirm the Clerk save. Reload the current settings before you retry." },
])("does not claim a save or expose response details for a $status response without confirmation", async ({
  status, message,
}) => {
  const request = setup().mockResolvedValueOnce(json({ provider: "clerk", message: "fixture-value" }, status));
  const log = jest.spyOn(AuthSetup.prototype, "log").mockImplementation(() => {
    // Capture output without printing it.
  });
  await expect(run()).rejects.toHaveProperty("message", message);
  expect(log).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(4);
});
