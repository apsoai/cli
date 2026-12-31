import { StorageConfig } from "./storage";
import { AuthConfig, Entity } from "./types";

/**
 * The hosted file tools a Python service serves at /mcp for the buckets in
 * .apsorc (apsoai/cli#470). The generated storage.py defines the same names.
 */
export const STORAGE_TOOL_NAMES = [
  "upload_file",
  "list_files",
  "download_file",
  "delete_file",
  "create_file_link",
];

/**
 * The buckets a Python service's hosted storage tools can use. Empty when the
 * service has no such tools: they need a bucket, and an auth block to give
 * each call a signed-in user.
 */
export function hostedStorageBuckets(auth?: AuthConfig, storage?: StorageConfig): string[] {
  if (!auth) return [];
  return [...new Set((storage?.buckets ?? []).map((bucket) => bucket.name))];
}

/** True when a Python or Go service needs its MCP module, wiring and library. */
export function servesMcp(
  language: string,
  config: { entities: Entity[]; auth?: AuthConfig; storage?: StorageConfig }
): boolean {
  return (
    config.entities.some((entity) => entity.mcp) ||
    (language === "python" && hostedStorageBuckets(config.auth, config.storage).length > 0)
  );
}
