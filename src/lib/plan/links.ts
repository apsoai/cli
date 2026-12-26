/**
 * The links of a schema as the database has them, and what each one becomes.
 * A link is a foreign key column, or the join table of a ManyToMany. Both
 * schemas are compared by those columns and tables, not by how .apsorc
 * declares them, so no link can be dropped without a question.
 */
import { ApsorcRelationship, Entity } from "../types";
import { joinTableOf, relationColumn } from "../ddl";
import { camelCase } from "../utils/casing";
import {
  getRelationshipForTemplate,
  getRelationshipName,
  parseRelationship,
  parseRelationships,
} from "../utils/relationships/parse";
import pluralize from "pluralize";
import type { PlanSchema, Question } from ".";

export interface DbLink {
  /** The entity that has the column, or that owns the join table. */
  entity: string;
  target: string;
  type: "ManyToOne" | "OneToOne" | "ManyToMany";
  name: string;
  /** [column], or [join table, the entity's column, the target's column]. */
  at: string[];
  /** The positions in "relationships" of the declarations that make it. */
  declared: number[];
  /** True when the foreign key column is NOT NULL with no default. */
  required: boolean;
}

const quiet = () => null;

/** Every foreign key column and join table that "relationships" makes. */
export function linksOf(schema: PlanSchema): DbLink[] {
  // The parser's notices about names are for apso generate; a plan reads the
  // same links many times.
  const { info, warn } = console;
  console.info = quiet;
  console.warn = quiet;
  try {
    return readLinks(schema);
  } finally {
    Object.assign(console, { info, warn });
  }
}

function readLinks(schema: PlanSchema): DbLink[] {
  const entities = schema.entities as unknown as Entity[];
  const all = (schema.relationships ?? []) as unknown as ApsorcRelationship[];
  // The merged map, as the DDL writer reads it: of two links with one name on
  // an entity, only one is in the database.
  const input = { entities, relationshipMap: parseRelationships(all) };
  const parsed = all.map((r) => parseRelationship(r, all));
  return entities.flatMap((own) =>
    getRelationshipForTemplate(own.name, input.relationshipMap[own.name] ?? [], entities).flatMap((r): DbLink[] => {
      const target = entities.find((e) => e.name === r.name);
      if (!target || r.type === "OneToMany" || (r.type !== "ManyToOne" && !r.joinTable)) return [];
      const join = r.type === "ManyToMany" && joinTableOf(own, r, target, input);
      return [
        {
          entity: own.name,
          target: r.name,
          type: r.type as DbLink["type"],
          name: join ? r.pluralizedRelationshipName : r.relationshipName,
          at: join ? [join.name, join.ownCol, join.otherCol] : [relationColumn(r)],
          declared: [...parsed.keys()].filter((i) =>
            parsed[i][own.name]?.some(
              (x) => x.type === r.type && x.name === r.name && getRelationshipName(x) === r.relationshipName
            )
          ),
          required: r.type === "ManyToOne" && !r.nullable && !r.joinColumnDefault,
        },
      ];
    })
  );
}

const isTable = (x: DbLink) => x.type === "ManyToMany";
/** The two entities of a link. A join table has no direction in its rows. */
const pair = (x: DbLink) =>
  isTable(x) ? `table:${[x.entity, x.target].sort().join(":")}` : `${x.entity}:${x.target}`;
/** One name in the database: a column of one table, or a join table. */
const sameName = (a: DbLink, b: DbLink) =>
  isTable(a) === isTable(b) && a.at[0] === b.at[0] && (isTable(a) || a.entity === b.entity);
/** The same column or join table, with rows of the same entities in it. */
export const samePlace = (a: DbLink, b: DbLink) =>
  sameName(a, b) && pair(a) === pair(b) && [...a.at].sort().join(":") === [...b.at].sort().join(":");
/** The same kind of link in the same direction, so only its name can differ. */
const sameKind = (a: DbLink, b: DbLink) => a.type === b.type && a.entity === b.entity;
const hasField = (schema: PlanSchema, x: DbLink) =>
  !isTable(x) && Boolean(schema.entities.find((e) => e.name === x.entity)?.fields?.some((f) => f.name === x.at[0]));

/**
 * What each link of the deployed schema becomes, with its entities under their
 * new names. A link moves to its new column or join table when its name did
 * not change, or when it is the only one of its kind between the two entities
 * before and after. Every other link that goes away is a question. If a new
 * link takes the name of one that goes, the old one is in `cleared`: its ids
 * are of other rows, so they must not stay under the new link.
 *
 * @param {PlanSchema} before - The deployed schema, with renamed entities under the new name.
 * @param {PlanSchema} after - The new schema.
 * @param {Question[]} [previous] - Questions that may have an answer.
 * @returns {object} The links that move, the links to clear, and the questions.
 */
export function linkRenames(
  before: PlanSchema,
  after: PlanSchema,
  previous?: Question[]
): { links: Map<DbLink, DbLink>; cleared: DbLink[]; questions: Question[] } {
  const links = new Map<DbLink, DbLink>();
  const questions: Question[] = [];
  const stays = new Set(after.entities.map((e) => e.name));
  // A link of a removed entity goes with it, and that entity has its own question.
  const all = linksOf(before);
  const deployed = all.filter((x) => stays.has(x.entity) && stays.has(x.target));
  const next = linksOf(after);
  const cleared = all.filter((x) => !deployed.includes(x) && next.some((y) => sameName(x, y)));

  // Process join-table groups first so renamed join tables are already in
  // `links` when foreign-key groups decide whether a new join table exists for
  // copy-links.
  const groups = [...new Set(deployed.map((x) => pair(x)))].sort(
    (a, b) => Number(b.startsWith("table:")) - Number(a.startsWith("table:"))
  );
  for (const group of groups) {
    const was = deployed.filter((x) => pair(x) === group);
    const now = next.filter((x) => pair(x) === group);
    const lost = was.filter((x) => !next.some((y) => samePlace(x, y)) && !hasField(after, x));
    const added = now.filter((y) => !deployed.some((x) => samePlace(x, y)) && !hasField(before, y));
    const only = was.length === 1 && now.length === 1;
    for (const x of lost) {
      const y = added.find((z) => sameKind(x, z) && (only || x.name === z.name));
      if (y) links.set(x, y);
    }
    const gone = lost.filter((x) => !links.has(x));
    let free = added.filter((y) => ![...links.values()].includes(y));

    const suggest = gone.length === 1 && free.length === 1;
    for (const x of gone) {
      // The only foreign key between the two entities, and none takes its place.
      const alone = !isTable(x) && was.length === 1 && now.length === 0;
      const toMany =
        alone &&
        next.some(
          (y) =>
            isTable(y) &&
            [y.entity, y.target].sort().join(":") === [x.entity, x.target].sort().join(":") &&
            !deployed.some((z) => samePlace(y, z)) &&
            ![...links.values()].some((z) => samePlace(y, z))
        );
      const id = `relation:${x.entity}.${x.target}${alone ? "" : `:${x.name}`}`;
      const options = [...free.map((y) => `rename:${y.name}`), ...(toMany ? ["copy-links"] : []), "drop-links"];
      const answer = previous?.find((p) => p.id === id)?.answer;
      const chosen = free.find((y) => answer === `rename:${y.name}`);
      if (chosen) {
        links.set(x, chosen);
        free = free.filter((y) => y !== chosen);
      } else if (next.some((y) => sameName(x, y))) cleared.push(x);
      const label = `${x.entity} ${x.type} ${x.target}`;
      questions.push({
        id,
        kind: "relation",
        subject: toMany ? `${label} becomes ManyToMany` : alone ? `${label} is removed` : `Link ${x.name} (${label}) is gone`,
        options,
        ...(suggest ? { suggested: options[0] } : {}),
        ...(answer !== undefined && options.includes(answer) ? { answer } : {}),
      });
    }
  }
  return { links, cleared, questions };
}

/**
 * Give the declarations of moved links the column and table names they move
 * to. Every join table between two entities gets its names when one of them
 * moves, because names on one declaration decide which side owns the others.
 *
 * @param {PlanSchema} schema - The deployed schema. It is changed in place.
 * @param {Map<DbLink, DbLink>} links - The links that move, from linkRenames.
 */
export function nameMovedLinks(schema: PlanSchema, links: Map<DbLink, DbLink>): void {
  const all = (schema.relationships ?? []) as unknown as ApsorcRelationship[];
  const moved = new Set([...links.keys()].filter((x) => isTable(x)).map((x) => pair(x)));
  for (const x of linksOf(schema)) {
    const y = [...links].find(([z]) => samePlace(x, z))?.[1];
    if (!isTable(x)) {
      if (y) for (const i of x.declared) all[i].joinColumnName = y.at[0];
      continue;
    }
    if (!moved.has(pair(x))) continue;
    const [table, own, other] = (y ?? x).at;
    const turned = y && y.entity !== x.entity;
    for (const i of x.declared) {
      const r = all[i];
      // The declaration on the side that owns the table, not its inverse.
      if (r.from !== x.entity || camelCase(pluralize(r.to_name || r.to)) !== x.name) continue;
      r.joinTableName = table;
      r.joinColumnName = turned ? other : own;
      r.inverseJoinColumnName = turned ? own : other;
    }
  }
}
