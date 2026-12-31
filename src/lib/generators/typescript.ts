import { encryptionErrors, blindColumns, encryptionManifest } from "../field-encryption";
import * as path from "path";
import * as Eta from "eta";
import { BaseGenerator } from "./base";
import {
  TargetLanguage,
  GeneratedFile,
  ValidationResult,
  GeneratorConfig,
  EntityGenerationOptions,
  ControllerGenerationOptions,
  ServiceGenerationOptions,
  DtoGenerationOptions,
  MigrationGenerationOptions,
  Entity,
  AuthConfig,
  Field,
  RelationshipMap,
} from "../types";
import {
  TimestampColumn,
  timestampNullableOf,
  timestampTypeOf,
} from "../types/entity";

// Properties the request DTOs leave out (the database or the server fills them).
const DTO_EXCLUDED = new Set(["id", "createdAt", "updatedAt"]);

/**
 * The request DTO fields that carry field shorthand rules (apsoai/cli#296):
 * not left out of the DTOs, not generated, not an enum. When an entity has
 * one, its controller checks the create, update and replace bodies with a
 * ValidationPipe, since a service scaffolded before the template's global
 * pipe (template commit 502a436) has none.
 *
 * @param {Entity} entity - An .apsorc entity.
 * @returns {Field[]} The fields with request rules.
 */
const requestRuleFields = (entity: Entity): Field[] =>
  getFieldForTemplate(entity.fields ?? [], entity.name).filter(
    (f) =>
      !DTO_EXCLUDED.has(f.name) &&
      !f.generated &&
      f.type !== "enum" &&
      shorthandValidators(f).length > 0
  ) as Field[];

// The options of @CreateDateColumn / @UpdateDateColumn: empty for the default
// (timestamp, NOT NULL), so entities generated before these settings are unchanged.
const timestampArgs = (entity: Entity, column: TimestampColumn): string => {
  const args = [
    ...(timestampTypeOf(entity, column) === "timestamptz"
      ? ["type: 'timestamptz'"]
      : []),
    ...(timestampNullableOf(entity, column) ? ["nullable: true"] : []),
  ];
  return args.length > 0 ? `{ ${args.join(", ")} }` : "";
};
import { keyRuleOptions, onDeleteOf } from "../types/relationship";
import {
  extraForeignKeys,
  keyColumn,
  schemaModel,
  sqlIndexStatements,
} from "../ddl";
import { fieldShorthandChecks, shorthandValidators } from "../field-shorthands";
// Utilities available for future use: createFile from "../utils/file-system"
import {
  getFieldForTemplate,
  typeExistsInEntity,
  fieldToEnumType,
  isUuidGenerator,
  typeormDefault,
} from "../utils/field";
import {
  cascadeInsertErrors,
  getRelationshipForTemplate,
  getRelationshipsForImport,
} from "../utils/relationships";
import { getNestedRelationships } from "../utils/relationships/parse";
import { snakeCase, camelCase, pascalCase } from "../utils/casing";
import pluralize from "pluralize";
import {
  authEntityNames,
  authEntityRoutes,
  getPermissionConfig,
  getScopedEntities,
  ScopedEntityConfig,
  hasPermissions,
  hasScopedEntities,
  relationScopes,
  idScopeErrors,
  removedScopeOptionErrors,
  scopeFieldErrors,
  scopeColumnOf,
  toRouteName,
  mcpOperations,
  mcpScopeConfig,
  accessSummary,
  entityRoleRules,
  roleRuleText,
  appendOnlyErrors,
  isAppendOnly,
} from "../guards";
import { getEventEmittingEntities } from "../events";
import {
  STORAGE_PERMISSIONS,
  storageToolErrors,
  storageToolWarnings,
  typescriptStorageBucket,
} from "../hosted-storage";
import {
  graphqlColumnType,
  graphqlEnumMembers,
  graphqlNames,
  graphqlOperations,
  graphqlSchemaErrors,
} from "./typescript-graphql";
import { keyFieldsOf, oneRowParams } from "../verify/crud-plan";
import {
  authProviders,
  resolveJwtProviders,
} from "../types/auth";

/**
 * Scopes with the key the generated scopeValue reads for a scope on an id:
 * "id:user" or "id:tenant" (scopeOptions.idIs). Without sign-in there is
 * neither, and the key stays "id", which the app sets on the request.
 */
const withIdKeys = (scoped: ScopedEntityConfig[], hasAuth: boolean): ScopedEntityConfig[] =>
  scoped.map((entity) => ({
    ...entity,
    scopes: entity.scopes.map((s) => (s.idIs ? { ...s, contextKey: hasAuth ? `id:${s.idIs}` : "id" } : s)),
  }));

/**
 * TypeScript/NestJS generator that wraps the existing generation functions.
 * This generator produces TypeORM entities, NestJS controllers, services, and DTOs.
 */
/**
 * The auth entities, for the cascadeInsert check. authEntityNames throws on an
 * auth entity with "mcp"; the guard generation reports that error.
 *
 * @param {Entity[]} entities - The .apsorc entities.
 * @param {AuthConfig} auth - The .apsorc auth block.
 * @returns {string[]} The auth entity names, or none when the call throws.
 */
const authEntitiesOf = (entities: Entity[], auth?: AuthConfig): string[] => {
  try {
    return authEntityNames(entities, auth);
  } catch {
    return [];
  }
};

export class TypeScriptGenerator extends BaseGenerator {
  constructor(config: GeneratorConfig) {
    super(config);
    // Override template path for TypeScript - use root templates directory
    // since TypeScript templates are the existing ones in entities/, rest/, graphql/
    this.templateBasePath = path.join(__dirname, "../templates");
    Eta.configure({
      views: this.templateBasePath,
      cache: false,
      // Eta's default. The Python and Go generators turn trimming off in the
      // same global config, and the TypeScript templates are written for it.
      autoTrim: [false, "nl"],
    });
  }

  getLanguage(): TargetLanguage {
    return "typescript";
  }

  getFileExtension(): string {
    return ".ts";
  }

  validateConfig(config: GeneratorConfig): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Validate that entities are provided
    if (!config.entities || config.entities.length === 0) {
      errors.push("No entities defined in configuration");
    }
    errors.push(...encryptionErrors(config.entities ?? [], this.getLanguage()));
    if (errors.length === 0) {
      try {
        encryptionManifest(config.entities, config.relationshipMap ?? {});
      } catch (error) {
        errors.push((error as Error).message);
      }
    }
    errors.push(...removedScopeOptionErrors(config.entities ?? []));
    errors.push(...idScopeErrors(config.entities ?? [], Boolean(config.auth)));
    errors.push(...scopeFieldErrors(config.entities ?? [], config.relationshipMap));
    // appendOnly settings that would leave a way to change or remove rows.
    errors.push(...appendOnlyErrors(config.entities ?? [], config.relationshipMap ?? {}));

    // Validate each entity
    for (const entity of config.entities) {
      if (!entity.name) {
        errors.push("Entity missing required 'name' property");
      }

      // Validate field types
      for (const field of entity.fields ?? []) {
        if (!field.name) {
          errors.push(`Entity '${entity.name}' has a field without a name`);
        }
        if (!field.type) {
          errors.push(
            `Entity '${entity.name}' field '${field.name}' missing type`
          );
        }
      }
    }

    // "foreignKeys" entries are checked by the writer `apso migrate` uses.
    if ((config.entities ?? []).some((e) => e.foreignKeys?.length))
      try {
        schemaModel({
          entities: config.entities,
          relationshipMap: config.relationshipMap ?? {},
        });
      } catch (error) {
        errors.push((error as Error).message);
      }

    // Validate API type
    if (config.apiType && !["rest", "graphql"].includes(config.apiType)) {
      errors.push(
        `Invalid API type: '${config.apiType}'. Must be 'rest' or 'graphql'`
      );
    }

    errors.push(
      ...cascadeInsertErrors(
        config.entities ?? [],
        config.relationshipMap,
        config.apiType,
        config.http,
        authEntitiesOf(config.entities ?? [], config.auth)
      )
    );

    errors.push(...storageToolErrors("typescript", config));
    warnings.push(...storageToolWarnings("typescript", config));

    // GraphQL refuses an empty Query type, and auth entities are not in it.
    if (config.apiType === "graphql" && config.entities?.length) {
      try {
        const served = this.graphqlEntities(config.entities, config.auth);
        if (served.some((entity) => entity.appendOnly === true)) {
          errors.push("TypeScript GraphQL does not support append-only entities. Set apiType to rest to enforce append-only writes.");
        }
        if (served.length === 0)
          errors.push(
            "apiType graphql needs at least one entity that is not an auth entity"
          );
        errors.push(...graphqlSchemaErrors(served, config.relationshipMap));
      } catch (error) {
        errors.push((error as Error).message);
      }
    }

    return this.createValidationResult(errors, warnings);
  }

  async generateEntity(
    options: EntityGenerationOptions
  ): Promise<GeneratedFile[]> {
    const { entity, relationships, allEntities, apiType } = options;
    const { name, fields = [], indexes, uniques } = entity;

    const columns = getFieldForTemplate(fields, name).map((column) => {
      const field = column.defaultSql === undefined
        ? column
        : { ...column, defaultSql: typeormDefault(column.defaultSql) };
      if (apiType === "graphql" && field.type === "enum" && field.default !== null) {
        const member = graphqlEnumMembers(field.values ?? []).find((value) => value.value === field.default);
        return { ...field, enumDefaultMember: member?.name };
      }
      return field;
    });
    const createdAt = entity.created_at;
    const updatedAt = entity.updated_at;
    const primaryKeyType = entity.primaryKeyType || "serial";

    const relationshipsForTemplate = getRelationshipForTemplate(
      name,
      relationships,
      allEntities
    );
    const entitiesToImport = getRelationshipsForImport(
      name,
      relationshipsForTemplate
    );
    // No generated id when a field, or a foreign key, is the primary key.
    const createPrimaryKey =
      !columns.some((column: Field) => column.primary === true) &&
      !relationshipsForTemplate.some((r) => r.primary);

    // A ManyToOne's or owning OneToOne's "joinColumnName" is a database name;
    // @Index and @Unique take the property that maps to it (patient_id -> patientId).
    const joinColumns = new Map(
      relationshipsForTemplate
        .filter(
          (r) =>
            (r.type === "ManyToOne" || (r.type === "OneToOne" && r.joinTable)) &&
            r.joinColumnName
        )
        .map((r) => [r.joinColumnName as string, r.camelCasedId])
    );
    const fieldNames = new Set(columns.map((c: Field) => c.name));
    const toProperties = <T extends { fields: string[] }>(list: T[] = []) =>
      list.map((c) => ({
        ...c,
        fields: c.fields.map((f) =>
          fieldNames.has(f) ? f : joinColumns.get(f) ?? f
        ),
      }));

    const schema = {
      entities: allEntities,
      relationshipMap: {
        ...this.config.relationshipMap,
        [name]: relationships,
      },
    };
    const foreignKeys = extraForeignKeys(entity, schema).map((k) => ({
      ...k,
      options: [
        `name: ${JSON.stringify(k.name)}`,
        keyRuleOptions(k.onDelete, k),
      ]
        .filter(Boolean)
        .join(", "),
    }));

    const data = {
      name,
      foreignKeys,
      indexes: toProperties(indexes),
      uniques: toProperties(uniques),
      // A field's shorthands (values, min, max, minLength, maxLength) are one more @Check.
      checks: [...(entity.checks ?? []), ...fieldShorthandChecks(entity)],
      sqlIndexes: entity.sqlIndexes ?? [],
      createPrimaryKey,
      primaryKeyType,
      primaryKeyName: entity.primaryKeyName,
      primaryKeyDefault: entity.primaryKeyDefault,
      primaryKeyGenerated: isUuidGenerator(entity.primaryKeyDefault),
      snakeCasedName: snakeCase(name),
      // Honor an explicit per-entity `table` override; otherwise derive from
      // the entity name. See apsoai/cli#98.
      tableName: entity.table || snakeCase(name),
      createdAt,
      updatedAt,
      createdAtArgs: timestampArgs(entity, "created_at"),
      updatedAtArgs: timestampArgs(entity, "updated_at"),
      pluralizedName: camelCase(pluralize(name)),
      // Every column of a named primary key carries the name (TypeORM requires it).
      columns: columns.map((c: Field) =>
        c.primary && entity.primaryKeyName
          ? { ...c, primaryKeyName: entity.primaryKeyName }
          : c
      ),
      associations: [...new Set(relationshipsForTemplate)].map((r) => {
        // A foreign key column copies the type of the key it references.
        const key = keyColumn(
          allEntities.find((e) => e.name === r.name),
          schema
        );
        return {
          ...r,
          // One options object: the key's rules, then "cascadeInsert", which
          // inserts a new parent sent with a create. Never "update": a nested
          // object never changes a stored parent.
          keyRules: [
            keyRuleOptions(onDeleteOf(r), r),
            r.type === "ManyToOne" && r.cascadeInsert ? 'cascade: ["insert"]' : "",
          ]
            .filter(Boolean)
            .join(", "),
          // An appendOnly target gets no cascade and no persistence through
          // this side, so a save of this entity cannot change its rows.
          targetAppendOnly:
            allEntities.find((e) => e.name === r.name)?.appendOnly === true,
          // The entity spells a default the way TypeORM reads it back.
          fkColumnOptions:
            key.options +
            (r.joinColumnDefault
              ? `, default: () => ${JSON.stringify(
                  typeormDefault(r.joinColumnDefault)
                )}`
              : ""),
          fkTsType: key.ts,
          hasOwnFkColumn: fieldNames.has(r.camelCasedId),
        };
      }),
      entitiesToImport: [
        ...new Set([...entitiesToImport, ...foreignKeys.map((k) => k.target)]),
      ].filter((other) => other !== name),
      importEnums: typeExistsInEntity(entity, "enum") !== -1,
      apiType,
    };

    // Both API types use the same TypeORM entity template.
    const content = await this.renderTemplate("./entities/entity", data);

    return [
      {
        path: `${name}/${name}.entity.ts`,
        content,
      },
    ];
  }

  async generateController(
    options: ControllerGenerationOptions
  ): Promise<GeneratedFile[]> {
    const { entity, relationships, relationshipMap, auth } = options;
    const { name: entityName } = entity;
    // A GraphQL service serves resolvers (the module), not REST controllers.
    if (options.apiType === "graphql") return [];

    // Auth entities are for service callers only, so no other entity's
    // controller joins onto them.
    const authEntities = new Set(authEntityNames(options.allEntities, auth));
    const joinable = (r: { name: string }) =>
      authEntities.has(entityName) || !authEntities.has(r.name);
    const relationshipsForTemplate = getRelationshipForTemplate(
      entityName,
      relationships?.filter((r) => joinable(r))
    );
    const joinMap: RelationshipMap = Object.fromEntries(
      Object.entries(relationshipMap ?? {}).map(([name, list]) => [
        name,
        list.filter((r) => joinable(r)),
      ])
    );

    // Nested join allowlist lines, built in memory (apsoai/cli#158).
    const nestedJoins = getNestedRelationships(entityName, joinMap)
      .map((p) => `"${p}": { eager: false },\n`)
      .join("");

    const svcName = `${entityName}Service`;
    const ctrlName = `${entityName}Controller`;
    const pluralEntityName = pluralize(entityName);
    const primaryKeyType = entity.primaryKeyType || "serial";
    const scoped = auth
      ? withIdKeys(getScopedEntities([entity], relationshipMap), true)[0]
      : undefined;
    const scopes = scoped?.scopes ?? [];
    // Which requests the tenant filter covers; a service caller (API key)
    // always skips it.
    const scopeOptions = scoped && {
      bypassRoles: scoped.bypassRoles,
    };

    const mcp = mcpOperations(entity);
    // List, get and create only: no update, replace or delete route.
    const appendOnly = isAppendOnly(entity);

    // The route parameters that address one row map to the entity's own key:
    // a primary field, or the id property of a foreign key that is the
    // primary key. Counted over every relationship: one onto an auth entity
    // is not joinable, but its column is still part of the key.
    const keyFields = keyFieldsOf(entity, { [entityName]: relationships });

    // Each role-gated handler's rule, added to its OpenAPI description.
    const handlers: Record<string, string[]> = {
      read: ["getMany", "get"],
      create: ["create", "createMany"],
      ...(appendOnly
        ? {}
        : { update: ["update", "replace", "recoverOneBase"], delete: ["delete"] }),
    };
    const roleDocs: Record<string, string> = {};
    if (auth)
      for (const [op, rule] of Object.entries(entityRoleRules(entity)))
        for (const handler of handlers[op] ?? [])
          roleDocs[handler] = roleRuleText(rule!, auth);

    const hidden = blindColumns(entity.fields);
    const data = {
      appendOnly,
      hasAuth: Boolean(auth),
      roleDocs,
      svcName,
      ctrlName,
      entityName,
      pluralEntityName,
      primaryKeyType,
      blindColumns: hidden,
      generatedFields: [
        ...(entity.fields ?? []).filter((f) => f.generated).map((f) => f.name),
        ...hidden,
      ],
      // The body pipe of the field shorthand rules, when a field has one.
      shorthandRules: requestRuleFields(entity).length > 0,
      // One row is /:id for a single key, and one segment per key column in
      // key order for a composite key: /:bucket/:window_start (apsoai/cli#250).
      keyParams: oneRowParams(keyFields),
      // How a tool description names the key: "id", or "its key (bucket, window_start)".
      keyText:
        keyFields.length > 1 ? `its key (${keyFields.join(", ")})` : "id",
      associations: [...new Set(relationshipsForTemplate)],
      // Relations a create may carry as a new parent ("cascadeInsert").
      nestedParents: getRelationshipForTemplate(entityName, relationships)
        .filter((r) => r.type === "ManyToOne" && r.cascadeInsert)
        .map((r) => r.relationshipName),
      nestedJoins,
      // scopeBy fields @CrudAuth adds to every query once a caller is
      // authenticated. Direct fields match the caller's tenant; nested paths
      // (task.workspaceId) match the foreign key (taskId) against the parent
      // ids ScopeGuard loaded for the caller into req.apsoScope.
      // Each direct field carries its column kind, which decides how a list
      // of allowed values compares with it (apsoai/cli#293).
      crudAuth: scopes
        .filter((s) => s.direct)
        .map((s) => ({
          ...s,
          kind: scopeColumnOf(entityName, s.field, options.allEntities ?? [entity], relationshipMap).kind,
        })),
      crudAuthNested: scopes.filter((s) => s.fkField),
      scopeOptions,
      // Every controller checks which relations a request may load.
      relationAccess: this.hasRelationAccess(options.allEntities, relationshipMap, auth),
      // Operations exposed as MCP tools, and the names the tools get.
      mcp,
      mcpName: snakeCase(entityName),
      mcpPluralName: snakeCase(pluralEntityName),
      dialects: options.query?.dialects ?? ["postgrest"],
      dialectList: (options.query?.dialects ?? ["postgrest"]).map((d) => `'${d}'`).join(", "),
      limit: options.query?.limit ?? 25,
      alwaysPaginate: options.query?.alwaysPaginate ?? false,
    };

    const controllerContent = await this.renderTemplate(
      "./rest/controller-rest",
      data
    );
    const specContent = await this.renderTemplate(
      "./rest/controller-rest-spec",
      data
    );

    return [
      {
        path: `${entityName}/${entityName}.controller.ts`,
        content: controllerContent,
      },
      {
        path: `${entityName}/${entityName}.controller.spec.ts`,
        content: specContent,
      },
    ];
  }

  async generateService(
    options: ServiceGenerationOptions
  ): Promise<GeneratedFile[]> {
    const { entity, relationshipMap } = options;
    const { name: entityName } = entity;
    // nestjs-query's TypeORM query service is the GraphQL module's service.
    if (options.apiType === "graphql") return [];

    const svcName = `${entityName}Service`;
    const repoName = `${entityName}Repository`;

    // Collect all related entities for the test file
    let allRelatedEntities: string[] = [entityName];
    if (relationshipMap && relationshipMap[entityName]) {
      const visited = new Set<string>();
      const collect = (entName: string) => {
        if (visited.has(entName)) return;
        visited.add(entName);
        allRelatedEntities.push(entName);
        const rels = relationshipMap[entName] || [];
        for (const rel of rels) {
          if (!visited.has(rel.name)) {
            collect(rel.name);
          }
        }
      };
      allRelatedEntities = [];
      collect(entityName);
      allRelatedEntities = [...new Set(allRelatedEntities)];
    }

    const data = {
      svcName,
      repoName,
      entityName,
      allRelatedEntities,
      postgrestOnly: options.postgrestOnly,
    };

    const serviceContent = await this.renderTemplate(
      "./rest/service-rest",
      data
    );
    const specContent = await this.renderTemplate(
      "./rest/service-rest-spec",
      data
    );

    return [
      {
        path: `${entityName}/${entityName}.service.ts`,
        content: serviceContent,
      },
      {
        path: `${entityName}/${entityName}.service.spec.ts`,
        content: specContent,
      },
    ];
  }

  async generateDto(options: DtoGenerationOptions): Promise<GeneratedFile[]> {
    const { entity, relationships, allEntities, apiType, auth } = options;
    const { name: entityName } = entity;

    const relationshipsTemplate = getRelationshipForTemplate(
      entityName,
      relationships
    );
    const columns = this.dtoColumns(entity, relationships, allEntities);

    const primaryKeyColumns = columns.filter(
      (column: any) => column.primary === true
    );
    const addDefaultPKProperty = primaryKeyColumns.length === 0;

    const createdAt = entity.created_at;
    const updatedAt = entity.updated_at;
    const primaryKeyType = entity.primaryKeyType || "serial";

    // With sign-in configured, @CrudAuth sets the scopeBy field from the
    // caller's tenant on every write, so the request schemas leave it out.
    const scopeFields = auth
      ? (getScopedEntities([entity])[0]?.scopes ?? [])
          .filter((s) => s.direct)
          .map((s) => s.field)
      : [];

    const dtoColumns = columns
      .filter((col: any) => col.generated || !DTO_EXCLUDED.has(col.name))
      .map((col: any) => ({
        ...col,
        // A create must send it: NOT NULL with no default the database fills in.
        required:
          !col.nullable &&
          !col.auto &&
          !col.primary &&
          (col.default === null || col.default === undefined) &&
          !scopeFields.includes(col.name),
        serverSet: scopeFields.includes(col.name),
      }));

    // ManyToOne relationships with "cascadeInsert": the create DTO takes a new
    // parent as a nested object in place of its foreign key.
    const nestedParents = relationshipsTemplate
      .filter((r) => r.type === "ManyToOne" && r.cascadeInsert)
      .map((r) => ({
        property: r.relationshipName,
        parent: r.name,
        parentCreate: `${r.name}Create`,
        foreignKey: camelCase(r.referenceName || r.name) + "Id",
        nullable: Boolean(r.nullable),
      }));
    const nestedByKey = new Map(
      nestedParents.map((p) => [p.foreignKey, p.property])
    );
    for (const column of dtoColumns)
      if (nestedByKey.has(column.name))
        column.nestedBy = nestedByKey.get(column.name);

    // The DTO file declares a class named like the entity, so a rule of the
    // same name (an entity called Length, Min, Max, IsIn...) is imported as <Name>Rule.
    const ruleName = (name: string) =>
      name === entityName ? `${name}Rule` : name;
    // Request validators from the field shorthands; an enum field keeps @IsEnum only.
    const validatedColumns = dtoColumns.map((col: any) => ({
      ...col,
      shorthandValidators:
        col.type === "enum"
          ? []
          : shorthandValidators(col).map((d) => {
              const name = d.slice(1, d.indexOf("("));
              return `@${ruleName(name)}${d.slice(d.indexOf("("))}`;
            }),
    }));
    // The class-validator names those decorators use, imported only when used.
    const shorthandImports = [
      ...new Set(
        dtoColumns.flatMap((col: any) =>
          col.type === "enum"
            ? []
            : shorthandValidators(col).map((d) => d.slice(1, d.indexOf("(")))
        )
      ),
    ].map((name) =>
      ruleName(name) === name ? name : `${name} as ${ruleName(name)}`
    );

    const createDtoName = `Create${pascalCase(entityName)}Dto`;
    const updateDtoName = `Update${pascalCase(entityName)}Dto`;

    const data = {
      appendOnly: isAppendOnly(entity),
      entityName,
      addDefaultPKProperty,
      primaryKeyType,
      createdAt,
      updatedAt,
      columns: validatedColumns,
      shorthandImports,
      associations: relationshipsTemplate,
      createDtoName,
      updateDtoName,
      apiType: apiType ?? "rest",
      importEnums: typeExistsInEntity(entity, "enum") !== -1,
      nestedParents,
      // One import for each parent entity, however many relationships name it.
      nestedImports: [...new Set(nestedParents.map((p) => p.parent))],
    };

    const dtoContent =
      apiType === "graphql"
        ? await this.renderTemplate(
            "./graphql/gql-dto-graphql",
            this.graphqlDtoData(entity, columns, allEntities ?? [], scopeFields)
          )
        : await this.renderTemplate("./rest/dto-rest", data);

    return [
      {
        path: `${entityName}/dtos/${entityName}.dto.ts`,
        content: dtoContent,
      },
    ];
  }

  async generateModule(
    options: EntityGenerationOptions
  ): Promise<GeneratedFile[]> {
    const { entity, apiType, includeController = true } = options;
    const { name: entityName } = entity;

    const moduleName = `${entityName}Module`;
    const svcName = `${entityName}Service`;
    const ctrlName = `${entityName}Controller`;
    const resolverName = `${entityName}Resolver`;

    const data = {
      moduleName,
      svcName,
      ctrlName,
      resolverName,
      entityName,
      includeController,
      names: graphqlNames(entityName),
      // Which inputs the GraphQL DTO defines (none for a mutation with nothing to write).
      ...(apiType === "graphql" &&
        (({ hasCreate, hasUpdate }) => ({ hasCreate, hasUpdate }))(
          this.graphqlDtoData(
            entity,
            this.dtoColumns(entity, options.relationships, options.allEntities),
            options.allEntities ?? [],
            []
          ) as { hasCreate: boolean; hasUpdate: boolean }
        )),
    };

    const templatePath =
      apiType === "graphql" ? "./graphql/module-graphql" : "./rest/module-rest";

    const content = await this.renderTemplate(templatePath, data);

    return [
      {
        path: `${entityName}/${entityName}.module.ts`,
        content,
      },
    ];
  }

  async generateMigration(
    _options: MigrationGenerationOptions
  ): Promise<GeneratedFile[]> {
    // TypeORM handles migrations differently - typically via CLI
    // This is a placeholder for future migration template generation
    return [];
  }

  async generateEnums(
    entities: Entity[],
    apiType: string
  ): Promise<GeneratedFile[]> {
    if (entities.length === 0) {
      return [];
    }

    const allEnumsFields = entities
      .flatMap((entity) =>
        (entity.fields || []).map((field: Field) => {
          if (field.type === "enum") {
            return {
              ...field,
              name: fieldToEnumType(field.name, entity.name),
              ...(apiType === "graphql" && { members: graphqlEnumMembers(field.values ?? []) }),
            };
          }
          return null;
        })
      )
      .filter(Boolean);

    if (allEnumsFields.length === 0) {
      return [];
    }

    const content = await this.renderTemplate(`./${apiType}/enums-${apiType}`, {
      allEnumsFields,
    });

    return [
      {
        path: "enums.ts",
        content,
      },
    ];
  }

  async generateIndexModule(
    entities: Entity[],
    apiType: string,
    opts?: { emitEvents?: boolean; auth?: AuthConfig; guards?: boolean }
  ): Promise<GeneratedFile[]> {
    // Listing GuardsModule is what turns the global guards on; every service
    // has at least the API key check. `.apsorc` "guards": false leaves it out.
    // "sqlIndexes" are created by a generated module, after TypeORM's sync.
    const manifest = encryptionManifest(entities, this.config.relationshipMap ?? {});
    const statements = entities.flatMap((e) => sqlIndexStatements(e));
    const schemaExtras = apiType === "rest" && statements.length > 0;
    const content = await this.renderTemplate(
      `./${apiType}/index-module-${apiType}`,
      {
        // A GraphQL service mounts no auth entity: only a service caller may
        // reach those rows, and GraphQL has no route the key guard could refuse.
        entities:
          apiType === "graphql"
            ? this.graphqlEntities(entities, opts?.auth)
            : entities,
        schemaExtras,
        guards: opts?.guards !== false,
        apiDescription: accessSummary(entities, opts?.auth),
      }
    );

    return [
      {
        path: "index.ts",
        content,
      },
      ...(Object.keys(manifest).length > 0 ? [{
        path: "encryption/field-encryption.manifest.ts",
        content: await this.renderTemplate("./encryption/field-encryption.manifest.eta", { manifest }),
      }] : []),
      ...(schemaExtras
        ? [
            {
              path: "schema-extras.module.ts",
              content: await this.renderTemplate(
                "./rest/schema-extras-module",
                { statements }
              ),
            },
          ]
        : []),
    ];
  }

  /**
   * The relation table with what RelationAccess needs for a list of allowed
   * values (apsoai/cli#293): the kind of each direct scope column, and the
   * caller values a nested scopeBy path reads, which refuse a list.
   */
  private relationScopesWithKinds(
    entities: Entity[],
    relationshipMap: RelationshipMap | undefined,
    hasAuth: boolean
  ) {
    const table = relationScopes(entities, relationshipMap, hasAuth);
    if (!table) return table;
    const scoped = new Map(withIdKeys(getScopedEntities(entities, relationshipMap), true).map((s) => [s.name, s]));
    return Object.fromEntries(
      Object.entries(table).map(([name, entry]) => {
        const config = scoped.get(name);
        const nestedKeys = (config?.scopes ?? []).filter((s) => !s.direct).map((s) => s.contextKey);
        const kinds = Object.fromEntries(
          Object.keys(entry.scope ?? {}).map((field) => [field, scopeColumnOf(name, field, entities, relationshipMap).kind])
        );
        return [
          name,
          {
            ...entry,
            ...(entry.scope
              ? { scope: Object.fromEntries(config!.scopes.filter((s) => s.direct).map((s) => [s.field, s.contextKey])), kinds }
              : {}),
            ...(nestedKeys.length > 0 ? { nestedKeys } : {}),
          },
        ];
      })
    );
  }

  async generateGuards(
    entities: Entity[],
    auth?: AuthConfig,
    relationshipMap?: RelationshipMap
  ): Promise<GeneratedFile[]> {
    const hasScopes = hasScopedEntities(entities);
    // One entry per trusted issuer; undefined when there is no sign-in.
    const jwtProviders = resolveJwtProviders(auth);
    const jwt = jwtProviders.length > 0 ? jwtProviders : undefined;
    const hasAuth = Boolean(jwt);

    // Roles come from the caller's identity; without auth there are none, and
    // a permissions block that is silently not enforced is worse than an error.
    const permissions = getPermissionConfig(entities, relationshipMap, auth);
    if (permissions && !hasAuth) {
      throw Object.assign(new Error(
        "permissions in .apsorc need an auth block: roles come from the signed-in caller"
      ), { userError: true });
    }

    const scopedEntities = withIdKeys(getScopedEntities(entities, relationshipMap), hasAuth).map(
      (scoped) => ({
        ...scoped,
        // How a list of allowed values compares with each direct column, and
        // whether the database computes it (apsoai/cli#293).
        scopes: scoped.scopes.map((s) =>
          s.direct ? { ...s, ...scopeColumnOf(scoped.name, s.field, entities, relationshipMap) } : s
        ),
        appendOnly: isAppendOnly(entities.find((e) => e.name === scoped.name)!),
        // The guard finds the row a route names by the same key the controller uses.
        keyParams: oneRowParams(
          keyFieldsOf(
            entities.find((e) => e.name === scoped.name)!,
            relationshipMap ?? {}
          )
        ),
      })
    );
    const files: GeneratedFile[] = [];
    // The storage tools need the MCP credential checks also when no entity has mcp.
    const storageBucket = typescriptStorageBucket(auth, this.config.storage);
    const storage = storageBucket !== undefined;
    const mcp = entities.some((e) => mcpOperations(e).length > 0) || storage;
    const providers = authProviders(auth);
    const scopes = mcp && providers.some((provider) => provider.scopes) ? mcpScopeConfig(entities) : undefined;
    // A GraphQL service's guards also check resolvers, by the operation map.
    const graphql = this.config.apiType === "graphql";

    const templateData = {
      graphql,
      scopedEntities,
      // Every entity by route: the scope guard checks relations in write bodies.
      routeEntities: entities.map((e) => ({ route: toRouteName(e.name), name: e.name })),
      // Nested paths are only enforced on list and create with a caller's tenant.
      hasNestedFk:
        hasAuth && scopedEntities.some((e) => e.scopes.some((s) => s.fkField)),
      hasAuth,
      authProvider: providers.map((a) => a.provider).join(", "),
      // Routes only a service caller reaches (sessions, accounts, ...).
      authRoutes: authEntityRoutes(entities, auth),
      jwt,
      clerk: jwtProviders[0]?.provider === "clerk",
      permissions,
      // MCP tools are served at /mcp/internal for service callers, and at /mcp
      // for signed-in users when there is sign-in: tokens come from the listed issuers.
      mcp,
      mcpAuth: hasAuth && mcp,
      mcpScopes: scopes?.byRoute,
      scopesSupported: scopes && [...scopes.supported, ...(storage ? STORAGE_PERMISSIONS : [])],
      storage,
      storageBucket,
      // No policies property and an empty list give the same service: it refuses each file tool call.
      storagePolicies: (storage && this.config.storage?.buckets[0].policies) || [],
      // The permission guard also keeps an agent (a token for /mcp) to the
      // routes marked as MCP tools, so it is generated with MCP sign-in too.
      permissionGuard: Boolean(permissions) || (hasAuth && mcp),
    };

    // How every guard reads the request, from a route or a resolver.
    files.push({
      path: "guards/request.ts",
      content: await this.renderTemplate("./guards/request.eta", templateData),
    });
    if (graphql)
      files.push({
        path: "guards/graphql-operations.ts",
        content: await this.renderTemplate("./guards/graphql-operations.eta", {
          // Auth entities too: the key guard refuses a signed-in user on them if one is mounted.
          operations: graphqlOperations(entities),
        }),
      });

    // The API key check is part of every service.
    files.push({
      path: "guards/key.guard.ts",
      content: await this.renderTemplate("./guards/key.guard.eta", templateData),
    });

    // The binding of the hosted storage tools to the caller and the provisioned bucket.
    if (storage) {
      files.push({
        path: "guards/storage.ts",
        content: await this.renderTemplate("./guards/storage.eta", templateData),
      });
    }

    // Generate auth.guard.ts if auth is configured
    if (hasAuth) {
      const authGuardContent = await this.renderTemplate(
        "./guards/jwt-auth.guard.eta",
        templateData
      );
      files.push({
        path: "guards/auth.guard.ts",
        content: authGuardContent,
      });
    }

    if (this.hasRelationAccess(entities, relationshipMap, auth)) {
      files.push({
        path: "guards/relations.interceptor.ts",
        content: await this.renderTemplate("./guards/relations.interceptor.eta", {
          permissions: Boolean(permissions),
          relationScopes: this.relationScopesWithKinds(entities, relationshipMap, hasAuth),
          // The tenant conditions read the caller's values from the scope guard.
          scopeGuard: hasScopes,
        }),
      });
    }

    if (templateData.permissionGuard) {
      files.push({
        path: "guards/permission.guard.ts",
        content: await this.renderTemplate(
          "./guards/permission.guard.eta",
          templateData
        ),
      });
    }

    // GraphQL uses the transaction service even when the scope map is empty.
    if (hasScopes || graphql) {
      const scopeGuardContent = await this.renderTemplate(
        "./guards/scope.guard.eta",
        templateData
      );
      files.push({
        path: "guards/scope.guard.ts",
        content: scopeGuardContent,
      });
      // Tenant-scoped reads for extensions, bound to the current request.
      files.push(
        {
          path: "guards/request-context.ts",
          content: await this.renderTemplate(
            "./guards/request-context.eta",
            templateData
          ),
        },
        {
          path: "guards/scoped-repository.ts",
          content: await this.renderTemplate(
            "./guards/scoped-repository.eta",
            templateData
          ),
        }
      );
      if (graphql) {
        files.push({
          path: "guards/graphql-scoped-service.ts",
          content: await this.renderTemplate("./guards/graphql-scoped-service.eta", {
            served: this.graphqlEntities(entities, auth).map((entity) => ({
              name: entity.name,
              route: toRouteName(entity.name),
            })),
          }),
        });
      }
    }

    // Generate guards.module.ts
    const guardsModuleContent = await this.renderTemplate(
      "./guards/guards.module.eta",
      templateData
    );
    files.push({
      path: "guards/guards.module.ts",
      content: guardsModuleContent,
    });

    // Generate index.ts
    const indexContent = await this.renderTemplate(
      "./guards/index.eta",
      templateData
    );
    files.push({
      path: "guards/index.ts",
      content: indexContent,
    });

    return files;
  }

  /**
   * Emits a schema-derived manifest of the entities that have opted in to
   * domain-event emission (`.apsorc` `emitEvents`).
   *
   * Under the Apso Distribution Model the domain-event engine no longer ships
   * as generated code; it lives in the `@apso/domain-events` library and is
   * wired by the `domain-events` skill. The CLI's only responsibility is to
   * declare WHICH entities participate, via a single generated file:
   * `events/event-emitting.entities.ts`.
   *
   * Returns an empty array when no entity is opted in, so callers can skip
   * wiring entirely.
   *
   * @param entities All entities from the configuration
   * @param _apiType API type (unused; events are REST/Graphql agnostic)
   * @param opts.emitEvents Top-level (global) default for emitEvents
   */
  async generateDomainEvents(
    entities: Entity[],
    _apiType?: string,
    opts?: { emitEvents?: boolean }
  ): Promise<GeneratedFile[]> {
    const emittingEntities = getEventEmittingEntities(
      entities,
      opts?.emitEvents
    );

    if (emittingEntities.length === 0) {
      return [];
    }

    const content = await this.renderTemplate(
      "./events/event-emitting.entities.eta",
      {
        emittingEntities: emittingEntities.map((entity) => ({
          name: entity.name,
        })),
      }
    );

    return [
      {
        path: "events/event-emitting.entities.ts",
        content,
      },
    ];
  }

  /**
   * The DTO columns of an entity: its fields, and the foreign key column of
   * each ManyToOne it does not declare as a field.
   */
  private dtoColumns(
    entity: Entity,
    relationships: DtoGenerationOptions["relationships"],
    allEntities?: Entity[]
  ): any[] {
    const columns = getFieldForTemplate(entity.fields ?? [], entity.name);
    const relationshipsTemplate = getRelationshipForTemplate(
      entity.name,
      relationships
    );
    relationshipsTemplate.forEach((rel) => {
      if (rel.type === "ManyToOne" || (rel.type === "OneToOne" && rel.joinTable)) {
        const fkName = camelCase(rel.referenceName || rel.name) + "Id";
        const referencedEntity = allEntities?.find((e) => e.name === rel.name);
        const fkDataType = keyColumn(referencedEntity, {
          entities: allEntities ?? [],
          relationshipMap: this.config.relationshipMap ?? {},
        }).ts;
        const fkType = fkDataType === "string" ? "text" : "integer";

        if (!columns.some((col) => col.name === fkName)) {
          columns.push({
            name: fkName,
            dataType: fkDataType,
            type: fkType,
            ...(rel.primary && { primary: true }),
            nullable: rel.type === "OneToOne" ? !rel.primary : rel.nullable,
          });
        }
      }
    });
    return columns;
  }

  /** The entities a GraphQL service serves: every entity but the auth entities. */
  private graphqlEntities(entities: Entity[], auth?: AuthConfig): Entity[] {
    const authNames = new Set(authEntityNames(entities, auth));
    return entities.filter((e) => !authNames.has(e.name));
  }

  /**
   * What gql-dto-graphql renders: the object type's id and columns, with the
   * foreign key of each ManyToOne as a column, and the create and update
   * inputs. No relation is a field.
   */
  private graphqlDtoData(
    entity: Entity,
    columns: any[],
    allEntities: Entity[],
    scopeFields: string[]
  ): Record<string, unknown> {
    const fields = columns
      .filter((col) => !["createdAt", "updatedAt", "created_at", "updated_at"].includes(col.name))
      .map((col) => ({
        name: col.name,
        ...graphqlColumnType(col),
        nullable: Boolean(col.nullable),
        primary: col.primary === true,
        // A create must send it: NOT NULL with no default the database fills
        // in, and not set by the server from the caller's tenant.
        required:
          !col.nullable &&
          !col.auto &&
          !col.generated &&
          (col.default === null || col.default === undefined) &&
          col.defaultSql === undefined &&
          !scopeFields.includes(col.name),
        // Computed by Postgres: never written.
        writable: !col.generated,
      }));
    const primary = fields.find((f) => f.primary);
    // The entity's own key: a primary field, else the generated id column,
    // typed as the TypeORM entity types it (serial is a number, uuid and text
    // keys are strings).
    const key = keyColumn(entity, {
      entities: allEntities,
      relationshipMap: this.config.relationshipMap ?? {},
    });
    const idTs = primary ? primary.ts : key.ts;
    const id = {
      name: primary ? primary.name : "id",
      graphql: idTs === "number" ? "Int" : "ID",
      ts: idTs === "number" ? "number" : "string",
      // A serial id, or a uuid id with a default, is the database's. A text
      // key, or a uuid with "primaryKeyDefault": null, is the caller's.
      writable: primary
        ? primary.writable
        : !["serial", "uuid"].includes(entity.primaryKeyType || "serial") ||
          (entity.primaryKeyType === "uuid" && entity.primaryKeyDefault === null),
      // The database has no value for a uuid with no default: a create sends it.
      required:
        !primary &&
        entity.primaryKeyType === "uuid" &&
        entity.primaryKeyDefault === null,
    };
    const writable = fields.filter((f) => !f.primary && f.writable);
    return {
      name: entity.name,
      id,
      // GraphQL refuses an input type with no fields, so an entity with
      // nothing to write gets no input and no mutation that takes one.
      hasCreate: id.writable || writable.length > 0,
      hasUpdate: writable.length > 0,
      createdAt: entity.created_at,
      updatedAt: entity.updated_at,
      fields: fields.filter((f) => !f.primary),
      importEnums: typeExistsInEntity(entity, "enum") !== -1,
    };
  }

  /** True when requests can load a relation that is tenant-scoped or limited by role. */
  private hasRelationAccess(
    entities: Entity[],
    relationshipMap?: RelationshipMap,
    auth?: AuthConfig
  ): boolean {
    return Boolean(
      auth &&
        (hasPermissions(entities) || relationScopes(entities, relationshipMap, true))
    );
  }
}
