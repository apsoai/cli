import { AuthConfig, Entity, StorageConfig } from "./types";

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

const STORAGE_SHAPE = `.apsorc "storage" must be an object such as {"buckets": [{"name": "invoices", "public": false, "versioning": true}]}`;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isBucket = (value: unknown): boolean =>
  isObject(value) &&
  typeof value.name === "string" &&
  value.name !== "" &&
  Object.entries(value).every(
    ([key, setting]) =>
      key === "name" || (["public", "versioning"].includes(key) && typeof setting === "boolean")
  );

/**
 * Checks the shape of the .apsorc `storage` block; undefined when it is left
 * out. Temporary: apsoai/cli#461 owns the full validation and replaces this.
 */
export function parseStorage(raw: unknown): StorageConfig | undefined {
  if (raw === undefined) return undefined;
  if (
    !isObject(raw) ||
    Object.keys(raw).some((key) => key !== "buckets") ||
    !Array.isArray(raw.buckets) ||
    !raw.buckets.every((bucket) => isBucket(bucket))
  )
    throw Object.assign(new Error(STORAGE_SHAPE), { userError: true });
  return raw as unknown as StorageConfig;
}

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
