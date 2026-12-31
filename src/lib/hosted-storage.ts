import { getScopedEntities, mcpOperations, mcpToolNames } from "./guards";
import { StorageConfig, StoragePolicy } from "./storage";
import { AuthConfig, Entity, ResolvedJwtAuth, resolveJwtProviders } from "./types";
import { snakeCase } from "./utils/casing";
import pluralize from "pluralize";

/** The hosted file tools a service serves at /mcp for the storage buckets in .apsorc. */
export const STORAGE_TOOL_NAMES = [
  "upload_file",
  "list_files",
  "download_file",
  "delete_file",
  "create_file_link",
];

/** The OAuth scope names of the storage grants. A TypeScript service checks them only when auth.scopes is true. */
export const STORAGE_PERMISSIONS = ["upload", "write", "list", "download", "remove"].map(
  (grant) => `storage:${grant}`
);

type HostedConfig = { entities?: Entity[]; auth?: AuthConfig; storage?: StorageConfig; apiType?: string };

/**
 * Read the sign-in providers of a service.
 * @param {AuthConfig} auth - The .apsorc auth block.
 * @returns {ResolvedJwtAuth[] | undefined} The providers, or undefined when the block is not valid.
 */
function signInProviders(auth?: AuthConfig): ResolvedJwtAuth[] | undefined {
  let providers: ResolvedJwtAuth[] | undefined;
  try {
    providers = resolveJwtProviders(auth);
  } catch {
    // generateGuards reports an auth block that is not valid.
  }
  return providers;
}

/**
 * The buckets the hosted storage tools can use, in the .apsorc order. Empty
 * when the service has no such tools: they need a bucket, and a sign-in
 * provider to give each call a user.
 * @param {AuthConfig} auth - The .apsorc auth block.
 * @param {StorageConfig} storage - The .apsorc storage block.
 * @returns {string[]} The bucket names.
 */
export function hostedStorageBuckets(auth?: AuthConfig, storage?: StorageConfig): string[] {
  const buckets = storage?.buckets ?? [];
  if (buckets.length === 0 || !signInProviders(auth)?.length) return [];
  return buckets.map((bucket) => bucket.name);
}

/**
 * The bucket of the hosted storage tools in a TypeScript service. @apso/mcp
 * takes one bucket, so more than one declared bucket gives no storage tools.
 * @param {AuthConfig} auth - The .apsorc auth block.
 * @param {StorageConfig} storage - The .apsorc storage block.
 * @returns {string | undefined} The bucket name, or undefined for no storage tools.
 */
export function typescriptStorageBucket(auth?: AuthConfig, storage?: StorageConfig): string | undefined {
  const buckets = hostedStorageBuckets(auth, storage);
  return buckets.length === 1 ? buckets[0] : undefined;
}

/**
 * Tell if a service needs its MCP endpoint, wiring and library.
 * @param {string} language - The language of the service.
 * @param {object} config - The entities, auth and storage of .apsorc.
 * @returns {boolean} True when an entity has mcp or the storage tools are on.
 */
export function servesMcp(
  language: string,
  config: HostedConfig & { entities: Entity[] }
): boolean {
  return (
    config.entities.some((entity) => entity.mcp) ||
    (language === "typescript"
      ? typescriptStorageBucket(config.auth, config.storage) !== undefined
      : hostedStorageBuckets(config.auth, config.storage).length > 0)
  );
}

/**
 * Find the entities whose MCP tools take the name of a storage tool.
 * @param {string} language - The language of the service.
 * @param {object} config - The entities, auth, storage and apiType of .apsorc.
 * @returns {string[]} One message per entity.
 */
export function storageToolErrors(
  language: string,
  { entities = [], auth, storage, apiType }: HostedConfig
): string[] {
  const typescript = language === "typescript";
  // A TypeScript GraphQL service has no entity tools.
  if (typescript && apiType?.toLowerCase() === "graphql") return [];
  if (typescript ? typescriptStorageBucket(auth, storage) === undefined : hostedStorageBuckets(auth, storage).length === 0)
    return [];
  return entities.flatMap((entity) => {
    let names;
    try {
      // mcpToolNames refuses agent role lists, which TypeScript supports.
      names = typescript
        ? { mcp: mcpOperations(entity), mcpName: snakeCase(entity.name), mcpPluralName: snakeCase(pluralize(entity.name)) }
        : mcpToolNames(entity, auth);
    } catch {
      // generateGuards reports an mcp setting that is not valid.
      return [];
    }
    const { mcp, mcpName, mcpPluralName } = names;
    const taken = mcp
      .flatMap((op) => (op === "read" ? [`list_${mcpPluralName}`, `get_${mcpName}`] : [`${op}_${mcpName}`]))
      .filter((name) => STORAGE_TOOL_NAMES.includes(name));
    if (taken.length === 0) return [];
    const reserved = taken.length === 1 ? "is the name of a storage tool" : "are names of storage tools";
    return [
      `${entity.name}.mcp: ${taken.join(" and ")} ${reserved}. Change the mcp setting of ${entity.name} to leave out ${taken.length === 1 ? "that tool" : "those tools"}.`,
    ];
  });
}

/**
 * Find the claims of the folder policies that decide on list_files.
 * @param {StoragePolicy[]} policies - The policies of the bucket.
 * @returns {string[]} The different claims, or none when a signed-in policy permits the complete list.
 */
function listFolderClaims(policies: StoragePolicy[]): string[] {
  const conditions = policies.filter(({ operations }) => operations.includes("list")).map(({ condition }) => condition);
  if (conditions.some(({ type }) => type === "signed-in")) return [];
  return [...new Set(conditions.flatMap((condition) => (condition.type === "folder" ? [condition.claim] : [])))];
}

/**
 * The storage warnings of a TypeScript service with a sign-in provider.
 * @param {object[]} buckets - The declared buckets.
 * @returns {string[]} The warnings.
 */
function typescriptWarnings(buckets: StorageConfig["buckets"]): string[] {
  if (buckets.length > 1)
    return [
      `The hosted storage tools of a TypeScript service need exactly one bucket in storage.buckets, and .apsorc declares ${buckets.length}, so none were generated.`,
    ];
  const [{ name, policies = [] }] = buckets;
  const claims = listFolderClaims(policies);
  if (claims.length < 2) return [];
  return [
    `Bucket "${name}" has folder policies on the claims ${claims.join(", ")} that permit list. list_files uses the first folder policy with a valid claim, so it does not show the files of the other folders.`,
  ];
}

/**
 * Tell why storage in .apsorc gives no storage tools, or gives tools that refuse some users.
 * @param {string} language - The language of the service.
 * @param {object} config - The entities, auth and storage of .apsorc.
 * @returns {string[]} The warnings.
 */
export function storageToolWarnings(
  language: string,
  { entities = [], auth, storage }: HostedConfig
): string[] {
  if (!storage?.buckets.length) return [];
  const providers = signInProviders(auth);
  if (!providers) return [];
  if (providers.length === 0)
    return ["The storage tools need an auth block with a sign-in provider in .apsorc, so none were generated."];
  if (language === "typescript") return typescriptWarnings(storage.buckets);
  const scoped = getScopedEntities(entities).map((entity) => entity.name);
  if (scoped.length === 0) return [];
  return providers
    .filter((p) => !p.claims.workspaceId && !p.claims.organizationId)
    .map(
      (p) =>
        `auth provider "${p.provider}" (${p.issuer}) has no tenant claim, but ${scoped.join(", ")} ${scoped.length === 1 ? "has" : "have"} scopeBy. Each storage tool call with a token from this provider gets "No tenant in the auth context". Set auth.claims.organizationId to the claim that holds the tenant.`
    );
}
