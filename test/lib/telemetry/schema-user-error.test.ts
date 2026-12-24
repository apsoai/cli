import { afterEach, describe, expect, jest, test } from "@jest/globals";
import { ApiType } from "../../../src/lib/apsorc-parser";
import BaseCommand, { isUserError } from "../../../src/lib/base-command";
import { authEntityNames, getPermissionConfig } from "../../../src/lib/guards";
import { assertSignInProvider, resolveJwtAuth } from "../../../src/lib/types/auth";
import { Entity, TargetLanguage } from "../../../src/lib/types";
import { createGenerator } from "../../../src/lib/generators";
import * as telemetry from "../../../src/lib/telemetry/telemetry";
import { generateAllFrom } from "../../helpers/generate-all";

const project: Entity = { name: "Project", fields: [{ name: "title", type: "text" }] };
const permissionsMessage = "permissions in .apsorc need an auth block: roles come from the signed-in caller";

function schemaError(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error("Expected schema refusal");
}

async function permissionsError(language: TargetLanguage): Promise<Error> {
  const entities: Entity[] = [{ ...project, permissions: { read: ["admin"] } }];
  const generator = createGenerator({ language, rootFolder: ".", entities, relationshipMap: {}, apiType: "rest" });
  try {
    await generator.generateGuards(entities);
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error("Expected permissions refusal");
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe("schema user errors", () => {
  test("[349.1] preserves valid TypeScript generation", async () => {
    const files = await generateAllFrom("typescript", { version: 2, rootFolder: ".", apiType: ApiType.Rest, entities: [project], relationships: [] });
    expect([...files.values()].some((content) => content.includes("class Project"))).toBe(true);
  });

  test("[349.2] refuses MCP exposure of an auth entity", () => {
    const error = schemaError(() => authEntityNames([{ name: "AccountUser", mcp: true }], {
      provider: "better-auth", url: "https://app.example.com/api/auth",
    }));
    expect(error.message).toMatch(/^AccountUser.mcp: AccountUser is an auth entity/);
    expect(isUserError(error)).toBe(true);
  });

  test("[349.3] classifies the removed API key provider", () => {
    const error = schemaError(() => assertSignInProvider({ provider: "api-key" }));
    expect(error.message).toMatch(/^auth.provider "api-key" was removed\./);
    expect(isUserError(error)).toBe(true);
  });

  test("[349.4] refuses an unscoped permission grant", () => {
    const error = schemaError(() => getPermissionConfig([
      { ...project, scopeBy: "organizationId" },
      {
        name: "RolePermission",
        fields: [{ name: "role", type: "text" }, { name: "permission", type: "text" }],
        permissions: { create: ["owner"], update: ["owner"], delete: ["owner"] },
      },
    ]));
    expect(error.message).toMatch(/^RolePermission needs a direct scopeBy field/);
    expect(isUserError(error)).toBe(true);
  });

  test("[349.5] classifies a missing Better Auth URL", () => {
    const error = schemaError(() => resolveJwtAuth({ provider: "better-auth", url: "" }));
    expect(error.message).toMatch(/^auth.url is required for the "better-auth" provider/);
    expect(isUserError(error)).toBe(true);
  });

  test("[349.6] classifies a missing JWT issuer", () => {
    const error = schemaError(() => resolveJwtAuth({ provider: "jwt", jwt: { issuer: "" } }));
    expect(error.message).toBe('auth.jwt.issuer is required for the "jwt" provider');
    expect(isUserError(error)).toBe(true);
  });

  test("[349.7] classifies permissions without auth in TypeScript generation", async () => {
    const error = await permissionsError("typescript");
    expect(error.message).toBe(permissionsMessage);
    expect(isUserError(error)).toBe(true);
  });

  test("[349.8] classifies permissions without auth in Python generation", async () => {
    const error = await permissionsError("python");
    expect(error.message).toBe(permissionsMessage);
    expect(isUserError(error)).toBe(true);
  });

  test("[349.9] classifies permissions without auth in Go generation", async () => {
    const error = await permissionsError("go");
    expect(error.message).toBe(permissionsMessage);
    expect(isUserError(error)).toBe(true);
  });

  test("[349.10] retains command telemetry and output for a schema error", async () => {
    const error = await permissionsError("typescript");
    const spies = await commandFailure(error);
    expect(spies.sentry).not.toHaveBeenCalled();
    expect(spies.posthog).toHaveBeenCalledWith(error, { command: "generate" });
    expect(spies.track).toHaveBeenCalledWith("cli_command_failed", expect.objectContaining({ user_error: true }));
    expect(spies.shutdown).toHaveBeenCalledTimes(1);
    expect(error.message).toBe(permissionsMessage);
  });

  test("[349.11] reports an unexpected internal error", async () => {
    const error = new TypeError("unexpected internal failure");
    expect(isUserError(error)).toBe(false);
    const spies = await commandFailure(error);
    expect(spies.sentry).toHaveBeenCalledWith(error, { command: "generate" });
    expect(spies.track).toHaveBeenCalledWith("cli_command_failed", expect.objectContaining({ user_error: false }));
  });
});

async function commandFailure(error: Error) {
  const spies = {
    sentry: jest.spyOn(telemetry, "captureException").mockImplementation(jest.fn<() => void>()),
    posthog: jest.spyOn(telemetry, "capturePostHogException").mockImplementation(jest.fn<() => void>()),
    track: jest.spyOn(telemetry, "track").mockImplementation(jest.fn<() => void>()),
    shutdown: jest.spyOn(telemetry, "shutdownTelemetry").mockResolvedValue(),
  };
  const command = Object.create(BaseCommand.prototype);
  Object.defineProperty(command, "id", { value: "generate" });
  command.jsonEnabled = () => false;
  const exitCode = process.exitCode;
  try {
    await expect(command.catch(error)).rejects.toBe(error);
  } finally {
    process.exitCode = exitCode;
  }
  return spies;
}
