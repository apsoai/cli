import { encryptionErrors } from "./field-encryption";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import rc from "rc";
import { stripComments } from "jsonc-parser";
import { parseStorage, StorageConfig } from "./storage";
import { Entity } from "./types/entity";
import { Index } from "./types/indices";
import {
  ApsorcRelationship,
  Relationship,
  RelationshipMap,
} from "./types/relationship";
import { AuthConfig, authProviders } from "./types/auth";
import { QueryConfig, StorageConfig, TargetLanguage } from "./types/generator";
import { parseStorage } from "./hosted-storage";
import {
  getRelationshipIdField,
  parseRelationships,
  parseV1Relationships,
} from "./utils/relationships";
import { performance } from "perf_hooks";
// @apso/schema-tools (published on npm from apsoai/apso-packages) plus the
// CLI's field shorthand rules.
import { lintApsorcSchema } from "./field-shorthands";

export enum ApiType {
  Graphql = "graphql",
  Rest = "rest",
}

export type ApsorcType = {
  storage?: StorageConfig;
  version: number;
  rootFolder: string;
  entities: Entity[];
  apiType: ApiType;
  relationships: ApsorcRelationship[];
  auth?: AuthConfig;
  language?: TargetLanguage;
  /**
   * Top-level default for the opt-in DomainEvent ("emitEvents") feature.
   * When true, every entity emits domain events unless it opts out with
   * its own `emitEvents: false`.
   */
  emitEvents?: boolean;
  /**
   * Top-level default for HTTP controller generation. When false, no entity
   * gets a generated controller unless it opts back in with `http: true`.
   */
  http?: boolean;
  /**
   * Opt-out for the Apso commit co-author hook. When false, the CLI will not
   * install the `prepare-commit-msg` hook that appends the Apso co-author
   * trailer. Defaults to enabled.
   */
  coAuthor?: boolean;
  /** TypeScript list route settings; see QueryConfig. */
  query?: QueryConfig;
  /**
   * TypeScript only. False leaves the generated GuardsModule out of the
   * autogen module list, for an app that registers its own global guards.
   * Not allowed with `auth`, whose checks run in those guards.
   */
  guards?: boolean;
  /** Storage buckets; a Python service with `auth` gets file tools for them. */
  storage?: StorageConfig;
};

type ParsedApsorcData = {
  entities: Entity[];
  relationshipMap: RelationshipMap;
};
export type ParsedApsorc = {
  storage?: StorageConfig;
  rootFolder: string;
  apiType: string;
  entities: Entity[];
  relationshipMap: RelationshipMap;
  auth?: AuthConfig;
  language?: TargetLanguage;
  /** Top-level default for the DomainEvent ("emitEvents") feature. */
  emitEvents?: boolean;
  /** Top-level default for HTTP controller generation. */
  http?: boolean;
  /** Opt-out for the Apso commit co-author hook (defaults to enabled). */
  coAuthor?: boolean;
  query?: QueryConfig;
  guards?: boolean;
  storage?: StorageConfig;
};

export const parseApsorcV1 = (apsorc: ApsorcType): ParsedApsorcData => {
  parseStorage(apsorc.storage);
  const { entities } = apsorc;
  const errors = encryptionErrors(entities);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  const relationshipMap = parseV1Relationships(entities);
  for (const entity of entities) {
    delete entity.associations;
  }
  return { entities, relationshipMap };
};

/**
 * A schema problem that would make `apso generate` emit code that does not
 * compile. `code` is the @apso/schema-tools rule id (FIELD_RELATIONSHIP_COLLISION,
 * DUPLICATE_FIELD_NAME, ...), the same codes the apso-client-v2 validator used.
 */
export class ApsorcNamingError extends Error {
  /** A problem in the user's .apsorc, not a CLI bug: PostHog only, never Sentry. */
  readonly userError = true;

  constructor(
    message: string,
    public code: string,
    public entity: string,
    public field?: string
  ) {
    super(message);
    this.name = "ApsorcNamingError";
  }
}

/**
 * Throws an ApsorcNamingError for the first @apso/schema-tools error, e.g. a
 * text field `notes` on Contact plus Note ManyToOne Contact, whose inverse
 * side is `notes: Note[]` on Contact (TS2300 Duplicate identifier). The client
 * schema builder runs the same rules, so a schema that passes there passes here.
 */
export const assertCodegenSafeNames = (
  apsorc: Pick<ApsorcType, "entities" | "relationships">
): void => {
  const { issues } = lintApsorcSchema(apsorc as never);
  const error = issues.find((issue) => issue.severity === "error");
  if (!error) return;
  const more = issues.filter((issue) => issue.severity === "error").length - 1;
  throw new ApsorcNamingError(
    `${error.message}${
      more > 0 ? ` (${more} more error${more === 1 ? "" : "s"})` : ""
    } Run "apso schema lint" to see every issue, or "apso schema lint --fix" to apply the safe fixes.`,
    error.rule,
    error.entity || "",
    error.field
  );
};

const columns = (fields: string[]) => fields.join(",");
// An index with its own name or a WHERE condition is a different index from
// a plain one on the same columns, so only plain ones are merged.
const plain = (index: Index) => !index.name && !index.where;

/**
 * Drop indexes the database cannot create alongside another. TypeORM names an
 * index from its table and columns only, so a plain and a unique index on the
 * same columns get one name and the second CREATE fails, rolling back the
 * schema (prod svc 52: Warehouse.manager_email). The unique index also serves
 * lookups, so it is kept; exact duplicates are dropped too.
 *
 * @param {Entity} entity - An entity from .apsorc.
 * @returns {Entity} The entity, with a filtered copy of its indexes when needed.
 */
export const dedupeIndexes = (entity: Entity): Entity => {
  if (!entity.indexes?.length) return entity;
  const uniqueColumns = new Set(
    entity.indexes
      .filter((index) => index.unique && plain(index))
      .map((index) => columns(index.fields))
  );
  const seen = new Set<string>();
  const indexes = entity.indexes.filter((index) => {
    const key = `${columns(index.fields)}|${index.unique ? "unique" : ""}|${
      index.where ?? ""
    }|${index.name ?? ""}`;
    if (
      seen.has(key) ||
      (plain(index) && !index.unique && uniqueColumns.has(columns(index.fields)))
    )
      return false;
    seen.add(key);
    return true;
  });
  return indexes.length === entity.indexes.length
    ? entity
    : { ...entity, indexes };
};

/**
 * Drop a "uniques" entry on exactly the foreign key column of a OneToOne the
 * entity owns. The relationship already makes that column UNIQUE (TypeORM's
 * REL_ constraint), so a second constraint would only duplicate it. Composite
 * entries that include the column are kept. `apso schema lint` warns about it.
 *
 * @param {Entity} entity - An entity from .apsorc.
 * @param {Relationship[]} relationships - The entity's parsed relationships.
 * @returns {Entity} The entity, with a filtered copy of its uniques when needed.
 */
export const dedupeOneToOneUniques = (
  entity: Entity,
  relationships: Relationship[] = []
): Entity => {
  if (!entity.uniques?.length) return entity;
  const owned = new Set(
    relationships
      .filter((r) => r.type === "OneToOne" && r.join)
      .map((r) => getRelationshipIdField(r))
  );
  const uniques = entity.uniques.filter(
    (u) => !(u.fields.length === 1 && owned.has(u.fields[0]))
  );
  return uniques.length === entity.uniques.length
    ? entity
    : { ...entity, uniques };
};

export const parseApsorcV2 = (apsorc: ApsorcType): ParsedApsorcData => {
  parseStorage(apsorc.storage);
  // A raw .apsorc may omit "relationships" (fresh scaffolds do); parseRc
  // defaults it, but migrate and verify read the file directly.
  const { entities, relationships: apsoRelationships = [] } = apsorc;
  assertCodegenSafeNames(apsorc);
  const relationshipMap = parseRelationships(apsoRelationships);
  return {
    entities: entities.map((entity) =>
      dedupeOneToOneUniques(dedupeIndexes(entity), relationshipMap[entity.name])
    ),
    relationshipMap,
  };
};

const parseRc = (): ApsorcType => {
  const configPath = findConfigPath();
  const project = configPath ? readApsorcFile(configPath).apsorc : undefined;
  let apsoConfig;
  try {
    apsoConfig = rc("apso", {}, undefined, (text: string) => require("rc/lib/utils").parse(withoutPreamble(text)));
  } catch {
    throw new Error("Cannot parse .apsorc configuration.");
  }
  const storage = project?.storage;
  const rootFolder = apsoConfig.rootFolder || "src";
  const apiType = apsoConfig.apiType || "Rest";
  const version = apsoConfig.version || 1;
  const entities = apsoConfig.entities || [];
  const relationships = apsoConfig.relationships || [];
  const auth = apsoConfig.auth as AuthConfig | undefined;
  authProviders(auth);
  const language = apsoConfig.language as TargetLanguage | undefined;
  const emitEvents = apsoConfig.emitEvents as boolean | undefined;
  const http = apsoConfig.http as boolean | undefined;
  const coAuthor = apsoConfig.coAuthor as boolean | undefined;
  const query = parseQuery(apsoConfig.query);
  const storage = parseStorage(apsoConfig.storage);
  const guards = apsoConfig.guards as boolean | undefined;
  if (guards !== undefined && typeof guards !== "boolean")
    throw new Error(`.apsorc "guards" must be true or false`);
  if (guards === false && auth)
    throw new Error(
      `.apsorc "guards": false leaves out the guards that enforce "auth"; remove one of them`
    );

  return {
    rootFolder,
    apiType,
    version,
    ...(storage === undefined ? {} : { storage }),
    entities,
    relationships,
    auth,
    language,
    emitEvents,
    http,
    coAuthor,
    query,
    guards,
    storage,
  };
};

const DIALECTS = new Set(["postgrest", "nestjsx"]);

/** Checks the .apsorc `query` block; undefined when it is left out. */
export function parseQuery(raw: unknown): QueryConfig | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error(`.apsorc "query" must be an object`);
  const { dialects, limit, alwaysPaginate, ...rest } = raw as Record<string, unknown>;
  const unknown = Object.keys(rest);
  if (unknown.length > 0)
    throw new Error(
      `.apsorc "query" has unknown setting(s) ${unknown.join(", ")}; use dialects, limit or alwaysPaginate`
    );
  if (
    dialects !== undefined &&
    (!Array.isArray(dialects) ||
      dialects.length === 0 ||
      dialects.some((d) => !DIALECTS.has(d as string)))
  )
    throw new Error(`.apsorc "query.dialects" must list one or both of "postgrest" and "nestjsx"`);
  if (limit !== undefined && (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 100))
    throw new Error(`.apsorc "query.limit" must be a whole number from 1 to 100`);
  if (alwaysPaginate !== undefined && typeof alwaysPaginate !== "boolean")
    throw new Error(`.apsorc "query.alwaysPaginate" must be true or false`);
  return {
    dialects: dialects as QueryConfig["dialects"],
    limit: limit as number | undefined,
    alwaysPaginate: alwaysPaginate as boolean | undefined,
  };
}

export const parseApsorc = (): ParsedApsorc => {
  const debug = process.env.DEBUG;
  const start = performance.now();
  const apsoConfig = parseRc();
  if (
    apsoConfig.version === 1 &&
    apsoConfig?.apiType.toLowerCase() !== ApiType.Rest.toLowerCase()
  ) {
    throw new Error(
      `Graphql is not supported for apsorc version 1. In order to use Graphql make sure your apsorc file is version 2 compatible.`
    );
  } else {
    switch (apsoConfig.version) {
      case 1: {
        const v1Start = performance.now();
        const result = {
          ...(apsoConfig.storage === undefined ? {} : { storage: apsoConfig.storage }),
          rootFolder: apsoConfig.rootFolder,
          apiType: apsoConfig.apiType,
          auth: apsoConfig.auth,
          language: apsoConfig.language,
          emitEvents: apsoConfig.emitEvents,
          http: apsoConfig.http,
          coAuthor: apsoConfig.coAuthor,
          query: apsoConfig.query,
          guards: apsoConfig.guards,
          storage: apsoConfig.storage,
          ...parseApsorcV1(apsoConfig),
        };
        if (debug) {
          console.log(
            `[timing] parseApsorcV1: ${(performance.now() - v1Start).toFixed(
              2
            )}ms`
          );
        }
        if (debug) {
          console.log(
            `[timing] parseApsorc total: ${(performance.now() - start).toFixed(
              2
            )}ms`
          );
        }
        return result;
      }
      case 2: {
        const result = {
          ...(apsoConfig.storage === undefined ? {} : { storage: apsoConfig.storage }),
          rootFolder: apsoConfig.rootFolder,
          apiType: apsoConfig.apiType,
          auth: apsoConfig.auth,
          language: apsoConfig.language,
          emitEvents: apsoConfig.emitEvents,
          http: apsoConfig.http,
          coAuthor: apsoConfig.coAuthor,
          query: apsoConfig.query,
          guards: apsoConfig.guards,
          storage: apsoConfig.storage,
          ...(() => {
            const relStart = performance.now();
            const parsed = parseApsorcV2(apsoConfig);
            if (debug) {
              console.log(
                `[timing] parseApsorcV2: ${(
                  performance.now() - relStart
                ).toFixed(2)}ms`
              );
            }
            return parsed;
          })(),
        };
        if (debug) {
          console.log(
            `[timing] parseApsorc total: ${(performance.now() - start).toFixed(
              2
            )}ms`
          );
        }
        return result;
      }
    }
    throw new Error(`Invalid apsorc config version: ${apsoConfig.version}`);
  }
};

/**
 * Read the exact .apsorc file before a command replaces it.
 * @param filePath - The target path, or the nearest project file when absent.
 * @returns The file path and its validated configuration.
 */
export const readApsorcFile = (filePath?: string): {
  configPath: string;
  apsorc: ApsorcType;
} => {
  const configPath = filePath ?? findConfigPath();
  if (!configPath) {
    throw new Error("No .apsorc found in this directory or any parent.");
  }
  let content: string;
  try {
    content = fs.readFileSync(configPath, "utf8");
  } catch {
    throw new Error("Cannot read or parse .apsorc file.");
  }
  return { configPath, apsorc: parseApsorcText(content) };
};

const withoutPreamble = (text: string) => text.replace(/^(?:\s|\/\/[^\n\r]*|\/\*[\S\s]*?\*\/)*/, "");

export function parseApsorcText(content: string): ApsorcType {
  let apsorc: ApsorcType;
  try {
    const text = withoutPreamble(content).trim();
    if (!text) throw new Error("Cannot parse .apsorc configuration.");
    if (text.startsWith("{") || /^\[\s*(?:[\d"\]{]|true|false|null)/.test(text)) {
      apsorc = JSON.parse(stripComments(content));
    } else {
      if (text.split(/\r?\n/).some((line) => {
        const value = line.trim();
        if (/^[#;]/.test(value)) return false;
        const section = /^\[[^"[\]{}]+]\s*(?:[#;].*)?$/.test(value);
        return /^[^=]*["{}]/.test(value) || (value.startsWith("[") && !section);
      })) throw new Error("Cannot parse .apsorc configuration.");
      const parse: (text: string) => ApsorcType = require("rc/lib/utils").parse;
      apsorc = parse(text);
    }
  } catch {
    throw new Error("Cannot read or parse .apsorc file.");
  }
  if (!apsorc || typeof apsorc !== "object" || Array.isArray(apsorc))
    throw new Error(".apsorc must be an object.");
  if (!["version", "rootFolder", "apiType", "entities", "relationships", "auth", "language", "emitEvents", "http", "coAuthor", "query", "guards", "storage"].some((key) => Object.prototype.hasOwnProperty.call(apsorc, key)))
    throw new Error("Cannot parse a recognizable .apsorc configuration.");
  parseStorage(apsorc.storage);
  return apsorc;
}

export const findConfigPath = (): string | null => {
  const home = (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) || os.homedir();
  const homeDir = fs.existsSync(home) ? fs.realpathSync(home) : path.resolve(home);
  let currentDir = fs.realpathSync(process.cwd());
  do {
    const configPath = path.join(currentDir, ".apsorc");
    if (fs.existsSync(configPath)) return configPath;
    const parent = path.dirname(currentDir);
    if (parent === currentDir || currentDir === homeDir) break;
    currentDir = parent;
  } while (currentDir !== homeDir);
  return null;
};
