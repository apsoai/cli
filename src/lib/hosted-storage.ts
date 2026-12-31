import { getScopedEntities, mcpOperations, mcpToolNames } from "./guards";
import { StorageConfig } from "./storage";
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

/** The permission a signed-in user of a TypeScript service needs for each storage grant. */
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
 * @returns {boolean} True when an entity has mcp or, in Go and TypeScript, when the storage tools are on.
 */
export function servesMcp(
  language: string,
  config: HostedConfig & { entities: Entity[] }
): boolean {
  return (
    config.entities.some((entity) => entity.mcp) ||
    (language === "go" && hostedStorageBuckets(config.auth, config.storage).length > 0) ||
    (language === "typescript" && typescriptStorageBucket(config.auth, config.storage) !== undefined)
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
 * The storage warnings of a TypeScript service with a sign-in provider.
 * @param {ResolvedJwtAuth[]} providers - The sign-in providers.
 * @param {number} buckets - The number of declared buckets.
 * @returns {string[]} The warnings.
 */
function typescriptWarnings(providers: ResolvedJwtAuth[], buckets: number): string[] {
  if (buckets > 1)
    return [
      `The hosted storage tools of a TypeScript service need exactly one bucket in storage.buckets, and .apsorc declares ${buckets}, so none were generated.`,
    ];
  return providers.flatMap(({ provider, issuer, claims }) => [
    ...(claims.workspaceId || claims.organizationId
      ? []
      : [
          `auth provider "${provider}" (${issuer}) maps no tenant claim. The storage tools refuse tokens without a tenant. Set auth.claims.organizationId to the claim that holds the tenant.`,
        ]),
    ...(claims.permissions
      ? []
      : [
          `auth provider "${provider}" (${issuer}) maps no permissions claim. The storage tools need auth.claims.permissions: set it to the claim that holds the list of permission names, for example "storage:upload".`,
        ]),
  ]);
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
  if (language === "typescript") return typescriptWarnings(providers, storage.buckets.length);
  const scoped = getScopedEntities(entities).map((entity) => entity.name);
  if (scoped.length === 0) return [];
  return providers
    .filter((p) => !p.claims.workspaceId && !p.claims.organizationId)
    .map(
      (p) =>
        `auth provider "${p.provider}" (${p.issuer}) has no tenant claim, but ${scoped.join(", ")} ${scoped.length === 1 ? "has" : "have"} scopeBy. Each storage tool call with a token from this provider gets "No tenant in the auth context". Set auth.claims.organizationId to the claim that holds the tenant.`
    );
}
