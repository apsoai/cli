import { Errors, Flags } from "@oclif/core";
import type { Command } from "@oclif/core";
import { ApiClientError } from "./api/client";
import { storageApi } from "./api/storage";
import type { StorageBucket, StorageObject, StorageTarget } from "./api/storage";
import { projectLink } from "./config";
import { asEnv, linkedService } from "./environments";

// --tenant for the storage commands. The server decides whether the tenant exists.
export const tenantFlag = Flags.string({
  description: "Tenant key that owns the buckets",
  default: "default",
  parse: async (value) => {
    // URL normalization removes a dot segment, which selects a different route.
    if (!value.trim() || value === "." || value === "..") {
      throw new Errors.CLIError("--tenant must be a tenant key. It cannot be empty, '.' or '..'.");
    }
    return value;
  },
});

/** A storage target with the service slug, which the output shows. */
export type LinkedStorageTarget = StorageTarget & { service: string };

// The server's id format. encodeURIComponent keeps "..", so an incorrect or
// hostile .apso/link.json could otherwise select a different route.
const PLATFORM_ID = /^[1-9]\d*$/;

export async function storageTarget(
  cmd: Command,
  flags: { env: string; tenant: string }
): Promise<LinkedStorageTarget> {
  const service = await linkedService(cmd);
  const workspaceId = String(projectLink.read()!.workspaceId);
  if (!PLATFORM_ID.test(workspaceId) || !PLATFORM_ID.test(service.id)) {
    cmd.error("The linked workspace or service has an invalid ID. Run 'apso link' again.");
  }
  return {
    workspaceId,
    serviceId: service.id,
    service: service.slug,
    environment: asEnv(flags.env),
    tenant: flags.tenant,
  };
}

export function logTarget(cmd: Command, target: LinkedStorageTarget): void {
  cmd.log(`Service:     ${target.service}`);
  cmd.log(`Environment: ${target.environment}`);
  cmd.log(`Tenant:      ${target.tenant}`);
}

// One JSON object: the target fields first, then the result.
export function logJson(cmd: Command, target: LinkedStorageTarget, result: Record<string, unknown>): void {
  const { service, environment, tenant } = target;
  cmd.log(JSON.stringify({ service, environment, tenant, ...result }, null, 2));
}

// Runs a storage request and explains the refusals that the server message does not.
export async function storageRequest<T>(
  cmd: Command,
  target: LinkedStorageTarget,
  request: () => Promise<T>
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (!(error instanceof ApiClientError)) throw error;
    // After a refresh that worked, the client passes on only the server's message.
    // The stored login still looks valid, so 'apso login' alone would keep it.
    if (error.isAuthError() && !error.message.includes("apso login")) {
      cmd.error("The platform server refused your login. Run 'apso logout', then 'apso login'.");
    }
    if (error.statusCode === 403 && !error.code) {
      cmd.error(
        `Access to the storage of service "${target.service}" was denied. A workspace Owner or Admin with deploy access is necessary.`
      );
    }
    if (error.statusCode === 404) {
      // The server's router, not a storage handler, writes "Cannot GET /path".
      if (error.message.startsWith("Cannot ")) {
        cmd.error("Apso storage is not available on this platform server.");
      }
      cmd.error(
        `No storage found for service "${target.service}", environment "${target.environment}", tenant "${target.tenant}". ` +
          "Storage might be unavailable or disabled for this service. " +
          "Check the environment with 'apso env list', the --tenant value, and your access to the service."
      );
    }
    throw error;
  }
}

// Finds an active bucket by its exact name.
export async function findBucket(
  cmd: Command,
  target: LinkedStorageTarget,
  bucketName: string
): Promise<StorageBucket> {
  const buckets = await storageRequest(cmd, target, () => storageApi.listBuckets(target));
  const bucket = buckets.find((b) => b.name === bucketName && b.archivedAt === null);
  if (!bucket) {
    cmd.error(`Bucket "${bucketName}" does not exist. Run 'apso storage list' to see the buckets.`);
  }
  return bucket;
}

// Finds an active bucket and a file in it by their exact names.
export async function findStoredFile(
  cmd: Command,
  target: LinkedStorageTarget,
  bucketName: string,
  fileName: string
): Promise<{ bucketId: string; object: StorageObject }> {
  const bucket = await findBucket(cmd, target, bucketName);
  const object = await storageRequest(cmd, target, () => storageApi.findObject(target, bucket.id, fileName));
  if (!object) cmd.error(`File "${fileName}" does not exist in bucket "${bucketName}".`);
  return { bucketId: bucket.id, object };
}
