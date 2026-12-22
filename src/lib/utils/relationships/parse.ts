import pluralize from "pluralize";
import { camelCase } from "../casing";
import {
  ApsorcRelationship,
  Entity,
  Relationship,
  RelationshipMap,
  RelationshipForTemplate,
} from "../../types";

/**
 * "cascadeInsert": true, set only on the ManyToOne side of a relationship: a
 * create of that entity may insert a new parent sent as a nested object.
 * Absent when the key is not true, so other output stays the same.
 *
 * @param {ApsorcRelationship} relationship - The .apsorc relationship definition.
 * @returns {object} { cascadeInsert: true }, or an empty object.
 */
const cascadeInsertOf = (relationship: ApsorcRelationship) =>
  relationship.cascadeInsert === true ? { cascadeInsert: true } : {};

/**
 * Parses a OneToMany relationship definition.
 * These are treated as bidirectional from the .apsorc definition.
 * Only generates the configuration for the 'from' side.
 * @param relationship The .apsorc relationship definition.
 * @returns A RelationshipMap containing only the entry for the 'from' side.
 */
export const parseOneToMany = (
  relationship: ApsorcRelationship
): RelationshipMap => {
  return {
    [relationship.from]: [
      {
        name: relationship.to,
        type: "OneToMany",
        biDirectional: true,
        referenceName: relationship.to_name || relationship.to,
        inverseReferenceName: relationship.from,
      },
    ],
    [relationship.to]: [
      {
        name: relationship.from,
        type: "ManyToOne",
        nullable: relationship.nullable || false,
        biDirectional: true,
        index: relationship.index || false,
        cascadeDelete: relationship.cascadeDelete || false,
        referenceName: relationship.from,
        inverseReferenceName: relationship.to_name || relationship.to,
        ...cascadeInsertOf(relationship),
      },
    ],
  };
};

/**
 * Parses a ManyToOne relationship definition.
 * Bidirectional by default, mirroring parseOneToMany with from/to swapped:
 * the target entity gets the inverse OneToMany collection (and with it the
 * controller join allowlist), so `Authors?join=books` works no matter which
 * direction the .apsorc declared the relationship in.
 * Set `bi_directional: false` to keep the old FK-only unidirectional shape.
 * Self-referencing relationships stay unidirectional (both sides would
 * collide on the same RelationshipMap key).
 * @param relationship The .apsorc relationship definition.
 * @returns A RelationshipMap with entries for both sides (or just 'from' when unidirectional).
 */
export const parseManytoOne = (
  relationship: ApsorcRelationship
): RelationshipMap => {
  const unidirectional =
    relationship.bi_directional === false ||
    relationship.from === relationship.to;

  if (unidirectional) {
    return {
      [relationship.from]: [
        {
          name: relationship.to,
          type: "ManyToOne",
          referenceName: relationship.to_name || null,
          nullable: relationship.nullable || false,
          index: relationship.index || false,
          ...cascadeInsertOf(relationship),
        },
      ],
    };
  }

  return {
    [relationship.from]: [
      {
        name: relationship.to,
        type: "ManyToOne",
        nullable: relationship.nullable || false,
        biDirectional: true,
        index: relationship.index || false,
        cascadeDelete: relationship.cascadeDelete || false,
        referenceName: relationship.to_name || relationship.to,
        inverseReferenceName: relationship.from,
        ...cascadeInsertOf(relationship),
      },
    ],
    [relationship.to]: [
      {
        name: relationship.from,
        type: "OneToMany",
        biDirectional: true,
        referenceName: relationship.from,
        inverseReferenceName: relationship.to_name || relationship.to,
        implied: true,
      },
    ],
  };
};

/**
 * Parses a ManyToMany relationship definition.
 * Determines bidirectionality based on flags and inverse definitions.
 * Determines the owning side (which gets the @JoinTable decorator).
 * Calculates reference names (property names), defaulting if 'to_name' is missing.
 * If bidirectional, generates configuration for both 'from' and 'to' sides.
 * @param relationship The .apsorc relationship definition.
 * @param allRelationships The full list of relationship definitions for finding inverses.
 * @returns A RelationshipMap containing entries for one or both sides.
 */
export const parseManyToMany = (
  relationship: ApsorcRelationship,
  allRelationships: ApsorcRelationship[]
): RelationshipMap => {
  // Find the inverse relationship definition (if exists)
  const inverseDefinition = allRelationships.find(
    (def) =>
      def.from === relationship.to &&
      def.to === relationship.from &&
      def.type === "ManyToMany"
  );

  // Determine if the relationship should be treated as bidirectional
  const isEffectivelyBiDirectional = Boolean(
    relationship.bi_directional || inverseDefinition?.bi_directional
  );

  // For self-referencing relationships, find the matching inverse by to_name
  const isSelfReferencing = relationship.from === relationship.to;
  let selfRefInverse = null;

  if (isSelfReferencing && relationship.bi_directional) {
    // Find the other relationship that completes the pair
    selfRefInverse = allRelationships.find(
      (def) =>
        def.from === relationship.from &&
        def.to === relationship.to &&
        def.type === "ManyToMany" &&
        def.bi_directional &&
        def.to_name !== relationship.to_name
    );
  }

  let isOwningSide: boolean | undefined =
    relationship.joinTableName ||
    relationship.joinColumnName ||
    relationship.inverseJoinColumnName
      ? true
      : undefined;

  if (isOwningSide === undefined && inverseDefinition) {
    // If current doesn't have details, check if inverse does
    isOwningSide = !(
      inverseDefinition.joinTableName ||
      inverseDefinition.joinColumnName ||
      inverseDefinition.inverseJoinColumnName
    );
  }
  if (isOwningSide === undefined) {
    // If neither has details, default to the current definition being the owner
    isOwningSide = true;
  }

  // Default currentPropertyName if to_name is not provided
  const currentPropertyName =
    relationship.to_name || camelCase(pluralize(relationship.to));
  let inversePropertyName = inverseDefinition?.to_name;

  // For self-referencing pairs, store the other to_name as inverseReferenceName
  if (isSelfReferencing && selfRefInverse) {
    inversePropertyName = selfRefInverse.to_name;
  }

  if (!currentPropertyName) {
    console.warn(
      `[APSO WARNING] Missing 'to_name' for ManyToMany: ${relationship.from} -> ${relationship.to}. Skipping this definition.`
    );
    return {};
  }

  // Check for missing inverse 'to_name' only if it's effectively bidirectional
  if (isEffectivelyBiDirectional && !inversePropertyName) {
    console.info(
      `[APSO INFO] No 'to_name' provided for bidirectional ManyToMany: ${relationship.to} -> ${relationship.from}. Using default inverse property name. Add 'to_name' for explicit control.`
    );
    // Default inverse property name if missing (using calculateInversePropertyName logic later)
  }

  // Calculate reference names, applying defaults if needed
  const fromSideRefName = relationship.to_name || relationship.to;
  const toSideRefName = inverseDefinition?.to_name || relationship.from;

  let joinTableName = relationship.joinTableName;

  // For self-referencing, ensure both sides get join=true and the same custom names
  if (isSelfReferencing && relationship.bi_directional) {
    isOwningSide = true; // Both sides get @JoinTable for self-ref

    // If current def doesn't have names, but inverse does, grab them
    if (!joinTableName && selfRefInverse?.joinTableName) {
      joinTableName = selfRefInverse.joinTableName;
    }
  }

  const fromSideRelationship: Relationship = {
    name: relationship.to,
    type: "ManyToMany",
    referenceName: fromSideRefName,
    join: isOwningSide, // Use the explicitly determined owning side
    biDirectional: isEffectivelyBiDirectional,
    joinTableName: isOwningSide
      ? relationship.joinTableName || undefined
      : undefined, // Use current def details if owner
    joinColumnName: isOwningSide
      ? relationship.joinColumnName || undefined
      : undefined,
    inverseJoinColumnName: isOwningSide
      ? relationship.inverseJoinColumnName || undefined
      : undefined,
    inverseReferenceName: isEffectivelyBiDirectional
      ? toSideRefName
      : undefined, // Only add inverse name if bidirectional
  };

  const response: RelationshipMap = {
    [relationship.from]: [fromSideRelationship],
  };

  // If bidirectional, add the inverse relationship definition to the map
  if (isEffectivelyBiDirectional) {
    // Calculate the property name for the inverse side
    // If inversePropertyName (from inverse to_name) exists, use it, else default based on 'from' entity
    // const inverseSideReferenceName = inversePropertyName || pluralize(camelCase(relationship.from)); << Old way

    // Determine if the inverse side is the owning side
    const isInverseOwningSide = !isOwningSide;

    const toSideRelationship: Relationship = {
      name: relationship.from, // The entity name on the other side
      type: "ManyToMany",
      referenceName: toSideRefName, // Use calculated name
      join: isInverseOwningSide, // Use the explicitly determined inverse owning side
      biDirectional: true, // It's part of a bidirectional pair
      // Add join details ONLY if the inverse side IS the owner
      joinTableName: isInverseOwningSide
        ? inverseDefinition?.joinTableName || undefined
        : undefined,
      joinColumnName: isInverseOwningSide
        ? inverseDefinition?.joinColumnName || undefined
        : undefined,
      inverseJoinColumnName: isInverseOwningSide
        ? inverseDefinition?.inverseJoinColumnName || undefined
        : undefined,
      inverseReferenceName: fromSideRefName, // The reference name of the other side
    };

    response[relationship.to] = [
      ...(response[relationship.to] || []), // Ensure array exists and merge
      toSideRelationship,
    ];
  }

  return response;
};

/**
 * Helper function to create the Relationship object for the 'from' side of a OneToOne definition.
 * Determines the owning side (@JoinColumn).
 * @param relationship The .apsorc relationship definition.
 * @param inverseDefinition The found inverse definition, if any.
 * @returns The Relationship object for the 'from' side.
 */
const createFromOneToOneRelationship = (
  relationship: ApsorcRelationship,
  inverseDefinition: ApsorcRelationship | undefined
): Relationship => {
  // Determine owner side: if bidirectional, the side *without* to_name is owner.
  // If not bidirectional, the 'from' side is always the owner.
  const isOwner = relationship.bi_directional ? !relationship.to_name : true;
  return {
    name: relationship.to,
    type: "OneToOne",
    join: isOwner,
    nullable: relationship.nullable || false,
    referenceName: relationship.to_name || relationship.to,
    biDirectional: relationship.bi_directional || false,
    inverseReferenceName: inverseDefinition?.to_name || relationship.from,
    joinColumnName: isOwner ? relationship.joinColumnName : undefined,
  };
};

/**
 * Helper function to create the Relationship object for the 'to' side of a bidirectional OneToOne definition.
 * @param relationship The original .apsorc relationship definition.
 * @param inverseDefinition The inverse definition (assumed to exist).
 * @param isOwner Indicates if the 'from' side was determined to be the owner.
 * @returns The Relationship object for the 'to' side.
 */
const createToOneToOneRelationship = (
  relationship: ApsorcRelationship,
  inverseDefinition: ApsorcRelationship, // Assumed to exist if this is called
  isOwner: boolean // Is the 'from' side the owner?
): Relationship => {
  return {
    name: relationship.from,
    type: "OneToOne",
    biDirectional: true,
    join: !isOwner,
    referenceName: inverseDefinition.to_name || relationship.from,
    inverseReferenceName: relationship.to_name || relationship.to,
    joinColumnName: isOwner ? undefined : relationship.joinColumnName,
  };
};

/**
 * Parses a single relationship definition from .apsorc.
 * Dispatches to the appropriate type-specific parser (parseManyToMany, parseOneToMany, etc.).
 * For bidirectional relationships, the type-specific parsers handle generating data for both sides.
 * @param relationship The single .apsorc relationship definition to parse.
 * @param allRelationships The full list of relationship definitions (needed for context, e.g., finding inverses).
 * @returns A RelationshipMap, potentially containing entries for both entities involved in the relationship.
 */
export const parseRelationship = (
  relationship: ApsorcRelationship,
  allRelationships: ApsorcRelationship[]
): RelationshipMap => {
  // These describe the one foreign key of a ManyToOne, or of the OneToMany
  // that mirrors it. Anywhere else they would be dropped without a word.
  if (relationship.type !== "ManyToOne" && relationship.type !== "OneToMany") {
    const set = (["onUpdate", "deferrable", "joinColumnDefault"] as const).find(
      (key) => relationship[key] !== undefined
    );
    if (set)
      throw new Error(
        `${relationship.from} ${relationship.type} ${relationship.to} sets "${set}", which only a ManyToOne or OneToMany takes.`
      );
    // A nested parent is inserted only through a ManyToOne's foreign key.
    // "cascadeInsert": false changes nothing, so every type accepts it.
    if (relationship.cascadeInsert === true)
      throw new Error(
        `${relationship.from} ${relationship.type} ${relationship.to} sets "cascadeInsert", which only a ManyToOne or OneToMany takes.`
      );
  }
  if (relationship.type === "ManyToMany") {
    return parseManyToMany(relationship, allRelationships);
  }

  switch (relationship.type) {
    case "OneToMany": {
      const fromSideRefName = relationship.to_name || relationship.to;
      const toSideRefName = relationship.from;
      return {
        [relationship.from]: [
          {
            name: relationship.to,
            type: "OneToMany",
            biDirectional: true,
            referenceName: fromSideRefName,
            inverseReferenceName: toSideRefName,
          },
        ],
        [relationship.to]: [
          {
            name: relationship.from,
            type: "ManyToOne",
            nullable: relationship.nullable || false,
            biDirectional: true,
            index: relationship.index || false,
            cascadeDelete: relationship.cascadeDelete || false,
            referenceName: toSideRefName,
            inverseReferenceName: fromSideRefName,
            joinColumnName: relationship.joinColumnName,
            onDelete: relationship.onDelete,
            foreignKeyName: relationship.foreignKeyName,
            primary: relationship.primary,
            validate: relationship.validate,
            onUpdate: relationship.onUpdate,
            deferrable: relationship.deferrable,
            joinColumnDefault: relationship.joinColumnDefault,
            ...cascadeInsertOf(relationship),
          },
        ],
      };
    }
    case "ManyToOne": {
      // Bidirectional by default, mirroring the OneToMany case with the roles
      // swapped: the target entity gets the inverse OneToMany collection (and
      // with it the controller join allowlist), so the collection-side embed
      // works no matter which direction .apsorc declared the relationship in.
      // `bi_directional: false` keeps the old FK-only shape; self-references
      // stay unidirectional (both sides would collide on the same map key).
      const manySideRefName = relationship.to_name || relationship.to;
      if (
        relationship.bi_directional === false ||
        relationship.from === relationship.to
      ) {
        return {
          [relationship.from]: [
            {
              name: relationship.to,
              type: "ManyToOne",
              referenceName: manySideRefName,
              nullable: relationship.nullable || false,
              index: relationship.index || false,
              cascadeDelete: relationship.cascadeDelete,
              joinColumnName: relationship.joinColumnName,
            onDelete: relationship.onDelete,
            foreignKeyName: relationship.foreignKeyName,
            primary: relationship.primary,
            validate: relationship.validate,
            onUpdate: relationship.onUpdate,
            deferrable: relationship.deferrable,
            joinColumnDefault: relationship.joinColumnDefault,
            ...cascadeInsertOf(relationship),
            },
          ],
        };
      }
      return {
        [relationship.from]: [
          {
            name: relationship.to,
            type: "ManyToOne",
            nullable: relationship.nullable || false,
            biDirectional: true,
            index: relationship.index || false,
            cascadeDelete: relationship.cascadeDelete || false,
            referenceName: manySideRefName,
            inverseReferenceName: relationship.from,
            joinColumnName: relationship.joinColumnName,
            onDelete: relationship.onDelete,
            foreignKeyName: relationship.foreignKeyName,
            primary: relationship.primary,
            validate: relationship.validate,
            onUpdate: relationship.onUpdate,
            deferrable: relationship.deferrable,
            joinColumnDefault: relationship.joinColumnDefault,
            ...cascadeInsertOf(relationship),
          },
        ],
        [relationship.to]: [
          {
            name: relationship.from,
            type: "OneToMany",
            biDirectional: true,
            referenceName: relationship.from,
            inverseReferenceName: manySideRefName,
            implied: true,
          },
        ],
      };
    }
    case "OneToOne": {
      const inverseOnetoOneDef = allRelationships.find(
        (def) =>
          def.from === relationship.to &&
          def.to === relationship.from &&
          def.type === "OneToOne"
      );
      // Determine bidirectionality based on current flag or inverse flag
      const isEffectivelyBiDirectional = Boolean(
        relationship.bi_directional || inverseOnetoOneDef?.bi_directional
      );

      // Create the relationship for the 'from' side
      const fromRel = createFromOneToOneRelationship(
        relationship,
        inverseOnetoOneDef
      );
      const responseMap: RelationshipMap = { [relationship.from]: [fromRel] };

      // If it's effectively bidirectional, create and add the relationship for the 'to' side
      if (isEffectivelyBiDirectional) {
        // Need the inverse definition to exist to correctly create the inverse side
        if (inverseOnetoOneDef) {
          const isFromSideOwner = fromRel.join || false; // Determine owner from the created 'from' side
          const toRel = createToOneToOneRelationship(
            relationship,
            inverseOnetoOneDef,
            isFromSideOwner
          );
          responseMap[relationship.to] = [
            ...(responseMap[relationship.to] || []), // Ensure array exists
            toRel,
          ];
        } else {
          // Handle the edge case where one side declares bidirectional but the inverse definition is missing
          // We still need to add *something* for the inverse side, likely without join/owner info
          console.warn(
            `[APSO WARNING] Bidirectional OneToOne defined for ${relationship.from} -> ${relationship.to}, but inverse definition ${relationship.to} -> ${relationship.from} is missing. Inverse side generation may be incomplete.`
          );
          const fallbackToRel: Relationship = {
            name: relationship.from,
            type: "OneToOne",
            biDirectional: true,
            join: !(fromRel.join || false), // Assume inverse of from side owner status
            referenceName: relationship.from, // Fallback default name
            inverseReferenceName: fromRel.referenceName || undefined, // Reference the 'from' side's name, default to undefined if null
          };
          responseMap[relationship.to] = [
            ...(responseMap[relationship.to] || []), // Ensure array exists
            fallbackToRel,
          ];
        }
      }
      return responseMap;
    }
  }

  // Fallback / Error case?
  console.error(`[APSO ERROR] Unknown relationship type: ${relationship.type}`);
  return {};
};

/**
 * Parses the entire array of relationship definitions from the .apsorc file.
 * Iterates through each definition, calls parseRelationship, and merges the results.
 * @param relationships The array of relationship definitions from .apsorc.
 * @returns A comprehensive RelationshipMap mapping entity names to their Relationship objects.
 */
export const parseRelationships = (
  relationships: ApsorcRelationship[]
): RelationshipMap => {
  const response: RelationshipMap = {};
  for (const rel of relationships) {
    const parsedResult = parseRelationship(rel, relationships);
    for (const key of Object.keys(parsedResult)) {
      if (parsedResult[key] && parsedResult[key].length > 0) {
        response[key] = [...(response[key] || []), ...parsedResult[key]];
      }
    }
  }
  return resolveInverseCollisions(response);
};

const relationshipKey = (relationship: Relationship): string =>
  `${relationship.name}:${relationship.referenceName || "default"}`;

/**
 * A declared ManyToOne wins over an implied OneToMany inverse with the same
 * key (apsoai/cli#308). For example, Workspace ManyToOne User as "owner"
 * implies User.workspaces with the key "Workspace:Workspace", the key of
 * User ManyToOne Workspace too. Keeping the collection dropped the
 * user.workspaceId column. This removes the implied entry and makes the
 * ManyToOne that implied it one-directional, so that no reader of the map
 * (templates, join paths) refers to the removed property. It agrees with
 * relationshipProperties in @apso/schema-tools 0.3.1.
 *
 * @param map The merged relationship map. It is changed in place.
 * @returns The same map.
 */
export const resolveInverseCollisions = (
  map: RelationshipMap
): RelationshipMap => {
  for (const entity of Object.keys(map)) {
    const declared = new Set(
      map[entity]
        .filter((r) => r.type === "ManyToOne" && !r.implied)
        .map((r) => relationshipKey(r))
    );
    const dropped = map[entity].filter(
      (r) =>
        r.type === "OneToMany" && r.implied && declared.has(relationshipKey(r))
    );
    if (dropped.length === 0) continue;
    map[entity] = map[entity].filter((r) => !dropped.includes(r));
    for (const inverse of dropped) {
      // The ManyToOne on the other entity that implied the removed entry.
      map[inverse.name] = (map[inverse.name] || []).map((r) => {
        const implier =
          r.type === "ManyToOne" &&
          r.name === entity &&
          r.biDirectional &&
          r.inverseReferenceName === inverse.referenceName &&
          (r.referenceName || r.name) === inverse.inverseReferenceName;
        if (!implier) return r;
        const oneWay: Relationship = { ...r, biDirectional: false };
        delete oneWay.inverseReferenceName;
        return oneWay;
      });
    }
  }
  return map;
};

export const getRelationshipName = (relationship: Relationship): string => {
  if (relationship.referenceName) {
    return camelCase(relationship.referenceName);
  }
  return camelCase(relationship.name);
};

export const getRelationshipIdField = (relationship: Relationship): string => {
  return `${getRelationshipName(relationship)}Id`;
};

/**
 * Calculates the final property name on the inverse side of a relationship.
 * Used by the entity template for the TypeORM decorator's inverse side function.
 * Handles self-referencing cases and defaults.
 * @param relationship The Relationship object for the current side.
 * @param entityName The name of the entity for the current side.
 * @param relationshipName The camelCased property name for the current side.
 * @param needsPluralInverse Whether the inverse property name should be plural.
 * @returns The calculated inverse property name.
 */
const calculateInversePropertyName = (
  relationship: Relationship,
  entityName: string,
  relationshipName: string,
  needsPluralInverse: boolean
): string => {
  const isSelfReferencing = relationship.name === entityName;

  if (isSelfReferencing && relationship.type === "ManyToMany") {
    if (relationship.inverseReferenceName) {
      return camelCase(relationship.inverseReferenceName);
    }
    const fallback = camelCase(entityName);
    return needsPluralInverse ? pluralize(fallback) : fallback;
  }

  if (relationship.inverseReferenceName) {
    let inverse = camelCase(relationship.inverseReferenceName);
    if (needsPluralInverse) {
      inverse = pluralize(inverse);
    }
    // Check for special plural terms
    const specialPlurals = [
      "children",
      "people",
      "men",
      "women",
      "mice",
      "geese",
      "teeth",
      "feet",
      "oxen",
      "cacti",
      "indices",
      "vertices",
      "analyses",
      "crises",
      "diagnoses",
      "media",
      "criteria",
      "data",
      "parents",
    ];
    if (specialPlurals.includes(relationship.inverseReferenceName)) {
      return relationship.inverseReferenceName;
    }
    return inverse;
  }

  const fallback = camelCase(entityName);
  return needsPluralInverse ? pluralize(fallback) : fallback;
};

/**
 * Transforms the parsed Relationship data into the final format needed by the entity/controller templates.
 * Calculates additional helper properties like pluralized names and inverse property names.
 * @param entityName The name of the entity for which to generate template data.
 * @param relationships An array of Relationship objects for the given entity.
 * @param entities Optional array of all entities, used to determine referenced entity's primary key type.
 * @returns An array of RelationshipForTemplate objects with extra properties for the template.
 */
export const getRelationshipForTemplate = (
  entityName: string,
  relationships: Relationship[],
  entities?: any[]
): RelationshipForTemplate[] => {
  if (!relationships) {
    return [];
  }

  // Create entity map for looking up primary key types
  const entityMap = new Map<string, any>();
  if (entities) {
    entities.forEach((entity) => {
      entityMap.set(entity.name, entity);
    });
  }

  // First pass: Group by name and referenceName (more specific)
  const processedRefs = new Map<string, Relationship>();
  relationships.forEach((relationship: Relationship) => {
    const name = relationship.name;
    const refName = relationship.referenceName || "default";
    const key = `${name}:${refName}`;
    // Use the relationship with join=true if there are duplicates (this is the owning side)
    const seen = processedRefs.get(key);
    // A declared ManyToOne replaces an implied OneToMany inverse with the same
    // key, in its position (apsoai/cli#308). Map keeps the insertion position.
    const replacesImplied =
      seen?.implied &&
      seen.type === "OneToMany" &&
      relationship.type === "ManyToOne" &&
      !relationship.implied;
    // A relationship declared from both sides is one relationship: "primary"
    // or "cascadeInsert" set on either declaration applies to it.
    const merged = (kept: Relationship, other?: Relationship) => ({
      ...kept,
      primary: kept.primary || other?.primary,
      ...(kept.cascadeInsert || other?.cascadeInsert
        ? { cascadeInsert: true }
        : {}),
    });
    if (!seen || replacesImplied || (relationship.join && !seen.join)) {
      processedRefs.set(key, merged(relationship, seen));
    } else if (
      (relationship.primary && !seen.primary) ||
      (relationship.cascadeInsert && !seen.cascadeInsert)
    ) {
      processedRefs.set(key, merged(seen, relationship));
    }
  });

  // Only deduplicate by name+referenceName, not just name
  return [...processedRefs.values()].map((relationship: Relationship) => {
    const thisReferenceName = relationship.referenceName;
    const relationshipName = camelCase(thisReferenceName || relationship.name);
    const needsPluralInverse =
      relationship.type === "ManyToOne" || relationship.type === "ManyToMany";

    // DEBUG LOGGING
    // if (process.env.DEBUG) {
    //   console.log(
    //     '[DEBUG] relationship.name:', relationship.name,
    //     '| relationship.referenceName:', relationship.referenceName,
    //     '| thisReferenceName:', thisReferenceName,
    //     '| pluralizedRelationshipName:', camelCase(pluralize(thisReferenceName || relationship.name)),
    //     '| pluralizedName:', camelCase(pluralize(relationship.name))
    //   );
    // }

    const inverseSidePropertyName = calculateInversePropertyName(
      relationship,
      entityName,
      relationshipName,
      needsPluralInverse
    );

    if (
      relationship.biDirectional &&
      !relationship.inverseReferenceName &&
      (relationship.type === "ManyToMany" ||
        relationship.type === "OneToMany" ||
        relationship.type === "OneToOne")
    ) {
      console.info(
        `[APSO INFO] Using default property name '${inverseSidePropertyName}' for ${relationship.name}->${entityName}. To customize, add 'to_name' in your relationship definition.`
      );
    }

    // Look up the referenced entity's primary key type
    const referencedEntity = entityMap.get(relationship.name);
    const referencedEntityPrimaryKeyType: "serial" | "uuid" | undefined =
      referencedEntity?.primaryKeyType || "serial"; // Default to 'serial' if not specified

    return {
      ...relationship,
      relationshipName,
      pluralizedRelationshipName: camelCase(
        pluralize(thisReferenceName || relationship.name)
      ),
      pluralizedName: camelCase(pluralize(relationship.name)),
      camelCasedName: camelCase(relationship.name),
      camelCasedId: getRelationshipIdField(relationship),
      entityName: camelCase(entityName),
      joinTable: relationship.join || false,
      biDirectional: relationship.biDirectional || false,
      referenceName: thisReferenceName || undefined,
      inverseSidePropertyName,
      referencedEntityPrimaryKeyType,
    };
  });
};

/**
 * Generates all valid nested join paths for an entity, avoiding cycles and redundant paths.
 *
 * Requirements enforced:
 * 1. No cycles by tracking visited (entity, reference) pairs in the current path
 * 2. Allow the same entity with different references (proper name vs alias)
 * 3. Allow different aliases to the same entity in different branches
 * 4. Respect max depth limit
 *
 * @param entityName - Current entity to generate relationships from
 * @param relationshipMap - Map of all entity relationships
 * @param maxDepth - Maximum depth of nested joins (default: 6)
 * @param path - Current join path being built (internal use)
 * @param visitedPairs - Set of (entity, reference) pairs visited in current path (internal use)
 * @param baseEntity - The root entity we started from (internal use)
 * @returns Generator yielding valid join path strings
 */
export function* generateNestedRelationships(
  entityName: string,
  relationshipMap: RelationshipMap,
  maxDepth = 4,
  path: string[] = [],
  visitedPairs: Set<string> = new Set(),
  baseEntity: string = entityName
): Generator<string> {
  // Stop if we've reached maximum depth
  if (path.length >= maxDepth) return;

  // Get relationships for the current entity
  const relationships = relationshipMap[entityName];
  if (!relationships) return;

  // Two relationships can expose the same property name on this entity (for
  // example two FKs to one table whose inverse sides share a default name).
  // A join path names a property, so emit each name once per level; duplicate
  // keys make the generated controller's join map fail to compile (TS1117).
  const emittedAtLevel = new Set<string>();

  for (const relationship of relationships) {
    const referenceName = getRelationshipName(relationship);
    const type = relationship.type;

    // Format the property name based on relationship type
    // OneToMany and ManyToMany relationships use plural forms
    const formattedName =
      type === "ManyToOne" || type === "OneToOne"
        ? referenceName
        : pluralize(referenceName);

    // Create a unique key for this (entity, reference) pair
    const entityReferencePair = `${relationship.name}:${referenceName}`;

    // Check if this exact (entity, reference) pair would create a cycle
    const wouldCreateCycle = visitedPairs.has(entityReferencePair);

    // Special case: prevent immediate self-reference loops (same property name)
    // But allow different properties on the same entity type
    const isImmediateSelfLoop =
      relationship.name === entityName &&
      path.length > 0 &&
      path[path.length - 1] === formattedName;

    // Skip immediate self-loops (like networkStack.networkStack)
    if (isImmediateSelfLoop) continue;

    // Skip cycles of the same (entity, reference) pair
    if (wouldCreateCycle) continue;

    // Handle base entity returns: allow functional aliases but block generic relationships
    if (relationship.name === baseEntity) {
      // Check if this is a specific functional alias (different from default entity name)
      const defaultSingularName = camelCase(relationship.name);
      const defaultPluralName = camelCase(pluralize(relationship.name));
      const originalEntityName = relationship.name;
      const isSpecificFunctionalAlias =
        relationship.referenceName &&
        relationship.referenceName !== defaultSingularName &&
        relationship.referenceName !== defaultPluralName &&
        relationship.referenceName !== originalEntityName &&
        relationship.referenceName !== relationship.name.toLowerCase();

      // Block generic returns to base entity, allow functional aliases
      if (!isSpecificFunctionalAlias) {
        continue;
      }
    }

    if (emittedAtLevel.has(formattedName)) continue;
    emittedAtLevel.add(formattedName);

    // Build the new path
    const newPath = [...path, formattedName];

    // Always yield the join path if it's longer than 1 level
    if (newPath.length > 1) {
      yield newPath.join(".");
    }

    // Create new visited pairs set with the current relationship pair added
    const newVisitedPairs = new Set(visitedPairs);
    newVisitedPairs.add(entityReferencePair); // Add the relationship we're about to follow

    // Recursively generate deeper nested relationships
    yield* generateNestedRelationships(
      relationship.name,
      relationshipMap,
      maxDepth,
      newPath,
      newVisitedPairs,
      baseEntity
    );
  }
}

// In-memory collector
export function getNestedRelationships(
  entityName: string,
  relationshipMap: RelationshipMap,
  maxDepth?: number
): string[] {
  return [
    ...generateNestedRelationships(entityName, relationshipMap, maxDepth),
  ];
}

export const getRelationshipsForImport = (
  entityName: string,
  relationships?: Relationship[]
): string[] => {
  if (relationships === undefined) {
    return [];
  }

  return [
    ...new Set(
      relationships
        .map((relationship) => relationship.name)
        .filter((relationshipName) => relationshipName !== entityName)
    ),
  ];
};

/**
 * One error per foreign key that names its own column. The Python and Go
 * generators use one name for the column, the model attribute and the API
 * field, so they refuse "joinColumnName" on a foreign key instead of
 * building a different column (apsoai/cli#241).
 *
 * @param {RelationshipMap} relationshipMap - The parsed relationships.
 * @param {string} language - The generator's name, for the message.
 * @returns {string[]} The errors, empty when no foreign key sets a column name.
 */
export const joinColumnErrors = (
  relationshipMap: RelationshipMap | undefined,
  language: string
): string[] => [
  ...(language === "Go" ? cascadeInsertLanguageErrors(relationshipMap, language) : []),
  ...Object.entries(relationshipMap ?? {}).flatMap(([entity, relationships]) =>
    relationships
      .filter((r) => r.type === "ManyToOne" || r.type === "OneToOne")
      .flatMap((r) => [
        ...(r.validate === false
          ? [
              `${entity} ${r.type} ${r.name} sets "validate": false. The ${language} generator cannot keep a NOT VALID foreign key yet; remove it or generate a TypeScript service.`,
            ]
          : []),
        ...keyAndNameErrors(entity, r, language),
        ...(r.onUpdate ||
        r.deferrable ||
        r.joinColumnDefault ||
        r.onDelete === "SET DEFAULT"
          ? [
              `${entity} ${r.type} ${r.name} sets "onUpdate", "deferrable", "joinColumnDefault" or "SET DEFAULT". The ${language} generator cannot keep those foreign key settings yet; remove them or generate a TypeScript service.`,
            ]
          : []),
      ])
  ),
];

const keyAndNameErrors = (
  entity: string,
  r: Relationship,
  language: string
): string[] =>
  (["joinColumnName", "foreignKeyName"] as const)
    .filter((key) => r[key])
    .map(
      (key) =>
        `${entity} ${r.type} ${r.name} sets "${key}": ${JSON.stringify(
          r[key]
        )}. The ${language} generator cannot keep a custom foreign key ${
          key === "joinColumnName" ? "column" : "constraint"
        } name yet; remove it or generate a TypeScript service.`
    );

/** The ManyToOne relationships of an entity that set "cascadeInsert". */
const nestedParentsOf = (
  relationshipMap: RelationshipMap | undefined,
  entity: string
): Relationship[] =>
  getRelationshipForTemplate(entity, relationshipMap?.[entity] ?? []).filter(
    (r) => r.type === "ManyToOne" && r.cascadeInsert === true
  );

/** Report each active-path cycle once, using the order in which the edges run. */
function cascadeCycleErrors(relationshipMap: RelationshipMap | undefined): string[] {
  const errors = new Set<string>();
  const visited = new Set<string>();
  const active = new Map<string, number>();
  const path: string[] = [];
  function visit(entity: string): void {
    visited.add(entity);
    active.set(entity, path.length);
    path.push(entity);
    const parents = new Set(nestedParentsOf(relationshipMap, entity).map((r) => r.name));
    for (const parent of [...parents].sort()) {
      if (parent === entity) continue;
      const start = active.get(parent);
      if (start !== undefined) {
        const cycle = [...path.slice(start), parent].join(" -> ");
        errors.add(`"cascadeInsert" cycle: ${cycle}. Remove "cascadeInsert" from one relationship in the cycle.`);
      } else if (!visited.has(parent)) {
        visit(parent);
      }
    }
    path.pop();
    active.delete(entity);
  }
  for (const entity of Object.keys(relationshipMap ?? {}).sort())
    if (!visited.has(entity)) visit(entity);
  return [...errors];
}

/**
 * One error per ManyToOne that sets "cascadeInsert", for a generator that
 * cannot create a nested parent yet.
 *
 * @param {RelationshipMap} relationshipMap - The parsed relationships.
 * @param {string} language - The generator's name, for the message.
 * @returns {string[]} The errors, empty when no relationship sets the key.
 */
export const cascadeInsertLanguageErrors = (
  relationshipMap: RelationshipMap | undefined,
  language: string
): string[] => [
  ...new Set(
    Object.keys(relationshipMap ?? {}).flatMap((entity) =>
      nestedParentsOf(relationshipMap, entity).map(
        (r) =>
          `${entity} ManyToOne ${r.name} sets "cascadeInsert". The ${language} generator cannot create a nested parent yet; remove it or generate a TypeScript or Python service.`
      )
    )
  ),
];

/**
 * The errors of "cascadeInsert" on a generated service. A nested parent is
 * inserted through the child's create route, so the parent's own route rules
 * do not run for it. Generation refuses each case where a rule would apply,
 * or where the generated code cannot carry the nested parent.
 *
 * @param {Entity[]} entities - The .apsorc entities.
 * @param {RelationshipMap} relationshipMap - The parsed relationships.
 * @param {string} apiType - The .apsorc "apiType".
 * @param {boolean} http - The top-level "http" default.
 * @param {string[]} authEntities - The Better Auth entities (authEntityNames),
 *   whose routes only a service caller reaches.
 * @returns {string[]} The errors, empty when every cascadeInsert can be generated.
 */
export const cascadeInsertErrors = (
  entities: Entity[],
  relationshipMap: RelationshipMap | undefined,
  apiType?: string,
  http?: boolean,
  authEntities: string[] = []
): string[] => {
  const byName = new Map(entities.map((e) => [e.name, e]));
  // The entities whose rows the scope guard limits to the caller's tenant.
  const scoped = new Set(entities.filter((e) => e.scopeBy).map((e) => e.name));
  const errors = Object.keys(relationshipMap ?? {}).flatMap((entity) =>
    nestedParentsOf(relationshipMap, entity).flatMap((r) => {
      const label = `${entity} ManyToOne ${r.name} sets "cascadeInsert"`;
      if (r.name === entity)
        return [
          `${label}, which cannot point to the entity itself: the create DTO would need itself as its nested parent. Remove "cascadeInsert".`,
        ];
      const parent = byName.get(r.name);
      const found: string[] = [];
      if (r.primary && scoped.has(entity))
        found.push(
          `${label} on a primary relationship, but ${entity} sets "scopeBy". Remove "cascadeInsert".`
        );
      if (String(apiType ?? "").toLowerCase() === "graphql")
        found.push(
          `${label}, but the .apsorc sets "apiType": "graphql". The GraphQL templates do not take a nested ${r.name}; set "apiType": "Rest" or remove "cascadeInsert".`
        );
      if (parent?.scopeBy)
        found.push(
          `${label}, but ${r.name} sets "scopeBy". The scope guard does not check a nested ${r.name} or set its tenant field; remove "cascadeInsert".`
        );
      if (authEntities.includes(r.name))
        found.push(
          `${label}, but ${r.name} is an auth entity, which only a service caller (API key) may write. The key guard checks only the ${entity} route, so a signed-in user could insert a nested ${r.name}; remove "cascadeInsert".`
        );
      // The child's scope guard checks the child's own foreign keys, not the
      // fields of a nested parent, so a parent's key to a tenant-scoped row
      // would not be checked against the caller's tenant.
      const scopedKeys = [
        ...new Set(
          (relationshipMap?.[r.name] ?? [])
            .filter(
              (p) =>
                (p.type === "ManyToOne" || (p.type === "OneToOne" && p.join)) &&
                scoped.has(p.name)
            )
            .map((p) => p.name)
        ),
      ];
      if (scopedKeys.length > 0)
        found.push(
          `${label}, but ${r.name} has a foreign key to ${scopedKeys.join(", ")}, which sets "scopeBy". The scope guard of the ${entity} route does not check that key in a nested ${r.name}; remove "cascadeInsert".`
        );
      if (parent?.permissions)
        found.push(
          `${label}, but ${r.name} sets "permissions". The permission guard checks only the ${entity} route, so the create rule of ${r.name} does not run for a nested ${r.name}; remove "cascadeInsert".`
        );
      if ((parent?.http ?? http ?? true) === false)
        found.push(
          `${label}, but ${r.name} has "http": false, so it has no create route whose rules a nested ${r.name} follows; remove "cascadeInsert".`
        );
      return found;
    })
  );
  return [...new Set([...errors, ...cascadeCycleErrors(relationshipMap)])];
};
