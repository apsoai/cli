import { Entity, Relationship, RelationshipMap } from "../types";
import { Model, ModelColumn, schemaModel, tableName } from "../ddl";

/** The DDL writer's model of the schema, with this entity's own relationships. */
const modelFor = (
  entity: Entity,
  relationships: Relationship[],
  allEntities: Entity[],
  relationshipMap: RelationshipMap
): Model =>
  schemaModel({
    entities: allEntities.some((e) => e.name === entity.name)
      ? allEntities
      : [...allEntities, entity],
    relationshipMap: { ...relationshipMap, [entity.name]: relationships },
  });

/**
 * The entity each foreign key of this entity's table points to, by constraint
 * name. The database names the constraint when a write links to a row that
 * does not exist, so the answer can name the entity.
 *
 * @param {Entity} entity - The entity.
 * @param {Relationship[]} relationships - The entity's own relationships.
 * @param {Entity[]} allEntities - Every entity in the schema.
 * @param {RelationshipMap} relationshipMap - Every entity's relationships.
 * @returns {Array<[string, string]>} [constraint name, entity name] pairs.
 */
export function parentLinks(
  entity: Entity,
  relationships: Relationship[],
  allEntities: Entity[] = [],
  relationshipMap: RelationshipMap = {}
): [string, string][] {
  const table = tableName(entity);
  return modelFor(entity, relationships, allEntities, relationshipMap)
    .constraints.filter((c) => c.kind === "fk" && c.table === table)
    .map((c) => [c.name, allEntities.find((e) => tableName(e) === c.references)?.name ?? entity.name]);
}

/**
 * An entity's primary key as the DDL writer builds it: its columns in key
 * order (the primary fields as declared, then the id column of each primary
 * relationship), each with its SQL type. The Python and Go generators build
 * one path segment per column from this, so a route addresses a row by the
 * same key the table has.
 *
 * @param {Entity} entity - The entity.
 * @param {Relationship[]} relationships - The entity's own relationships.
 * @param {Entity[]} allEntities - Every entity in the schema.
 * @param {RelationshipMap} relationshipMap - Every entity's relationships.
 * @returns {ModelColumn[]} The key columns, in key order.
 */
export function keyColumns(
  entity: Entity,
  relationships: Relationship[],
  allEntities: Entity[] = [],
  relationshipMap: RelationshipMap = {}
): ModelColumn[] {
  const model = modelFor(entity, relationships, allEntities, relationshipMap);
  const table = tableName(entity);
  const columns = model.tables.find((t) => t.name === table)!.columns;
  return model.constraints
    .find((c) => c.kind === "pk" && c.table === table)!
    .columns.map((name) => columns.find((c) => c.name === name)!);
}

/**
 * True when a row is not addressed by one "id" segment: the key is several
 * columns, or one column with its own name.
 *
 * @param {ModelColumn[]} key - The key columns.
 * @returns {boolean} Whether the entity has its own key.
 */
export const hasOwnKey = (key: ModelColumn[]): boolean =>
  key.length !== 1 || key[0].name !== "id";

/**
 * True when the generated "id" has no database default, so a create must bring
 * it: a text id, or a uuid id with "primaryKeyDefault": null.
 *
 * @param {Entity} entity - The entity.
 * @returns {boolean} Whether a create carries the id.
 */
export const suppliesOwnId = (entity: Entity): boolean =>
  entity.primaryKeyType === "text" ||
  (entity.primaryKeyType === "uuid" && entity.primaryKeyDefault === null);
