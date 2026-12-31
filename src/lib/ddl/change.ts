/**
 * Render an answered migration plan as the SQL that moves a database from
 * the deployed .apsorc to the new one.
 *
 * Renames come first: the answered renames are applied to the deployed
 * schema and its model rebuilt. Both models are built the same way, so their
 * objects pair up by position and every name that differs becomes a RENAME
 * (tables, columns, sequences, constraints, indexes, enum types). The renamed
 * model is then diffed against the new one by identity, and the plan's
 * answers supply the data steps. Statements run in a fixed order so data is
 * moved before anything it lives in is dropped.
 */
import { parseApsorcV2 } from "../apsorc-parser";
import { ApsorcType } from "../apsorc-parser";
import { Entity } from "../types";
import { camelCase } from "../utils/casing";
import pluralize from "pluralize";
import { entityRenames, openQuestions, Plan, planMigration, Question } from "../plan";
import { linkRenames, linksOf, nameMovedLinks } from "../plan/links";
import {
  Model,
  ModelColumn,
  ModelConstraint,
  addConstraintSql,
  createIndexSql,
  createTableStatements,
  createTypeSql,
  literal,
  q,
  schemaModel,
  tableName,
} from ".";

const answered = (plan: Plan, kind: Question["kind"]) =>
  plan.questions.filter((x) => x.kind === kind && x.answer);
/**
 * "field:Contact.phone" -> ["Contact", "phone"]; "enum:Contact.status:archived"
 * -> [..., "archived"]. The value is everything after the ":" that follows the
 * field name, so "pending.approval" and "a:b" stay whole.
 */
const subject = (id: string) => {
  const body = id.slice(id.indexOf(":") + 1);
  const dot = body.indexOf(".");
  const entity = dot < 0 ? body : body.slice(0, dot);
  const rest = dot < 0 ? "" : body.slice(dot + 1);
  const colon = rest.indexOf(":");
  const field = colon < 0 ? rest : rest.slice(0, colon);
  const value = colon < 0 ? undefined : rest.slice(colon + 1);
  return { entity, field, value };
};

/** Indexes, uniques and extra foreign keys name columns by hand, so they follow a rename. */
function renameColumns(e: Entity, names: Map<string, string>): void {
  const now = (column: string) => names.get(column) ?? column;
  for (const x of [...(e.indexes ?? []), ...(e.uniques ?? [])])
    x.fields = x.fields.map((f) => now(f));
  for (const k of e.foreignKeys ?? []) k.column = now(k.column);
}

/** The length of a varchar(n) or char(n) type; undefined for no limit. */
const lengthOf = (type: string) => {
  const m = /^(?:character varying|varchar|char|character)\((\d+)\)$/i.exec(type.trim());
  return m ? Number(m[1]) : undefined;
};

/** The deployed .apsorc with every answered rename applied. */
function applyRenames(
  before: ApsorcType,
  after: ApsorcType,
  plan: Plan
): ApsorcType {
  const copy: ApsorcType = JSON.parse(JSON.stringify(before));
  // Entities first: a field question names its entity as it is now.
  for (const [from, to] of entityRenames(plan.questions)) {
    const e = copy.entities.find((y) => y.name === from);
    if (!e) continue;
    e.name = to;
    for (const r of copy.relationships ?? []) {
      // A link without "to_name" takes its column name from the entity.
      const other = r.from === from ? r.to : r.to === from ? r.from : undefined;
      const holder = copy.entities.find((y) => y.name === (other === from ? to : other));
      if (holder && !r.to_name) {
        const own = new Set(holder.fields?.map((f) => f.name));
        const [was, now] = [camelCase(from), camelCase(to)];
        renameColumns(
          holder,
          new Map([[was, now], [`${was}Id`, `${now}Id`]].filter(([x]) => !own.has(x)) as [string, string][])
        );
      }
      if (r.from === from) r.from = to;
      if (r.to === from) r.to = to;
    }
    for (const k of copy.entities.flatMap((y) => y.foreignKeys ?? []))
      if (k.to === from) k.to = to;
  }
  // The entity is the same one, so a new "table" is a new name for its table.
  for (const e of copy.entities) {
    const target = after.entities.find((y) => y.name === e.name);
    if (target?.table) e.table = target.table;
    else if (target) delete e.table;
  }
  // A removed entity steps aside if its table name goes to another entity.
  const inUse = new Set(after.entities.map((e) => tableName(e)));
  for (const [i, e] of copy.entities.entries())
    if (!after.entities.some((y) => y.name === e.name) && inUse.has(tableName(e))) e.table = `apso_old_table_${i}`;
  // Then the links that move: each one gets its new column or join table name.
  const { links, cleared } = linkRenames(copy, after, plan.questions);
  // A cleared link steps aside, so its column or table is dropped and made again.
  for (const [i, x] of cleared.entries())
    links.set(x, { ...x, at: [`apso_old_${i}`, ...x.at.slice(1)] });
  const columns = new Map<Entity, Map<string, string>>();
  for (const [was, now] of links) {
    const holder = copy.entities.find((y) => y.name === was.entity);
    if (!holder || was.type === "ManyToMany") continue;
    const own = new Set(holder.fields?.map((f) => f.name));
    const names = [was.name, `${was.name}Id`, was.at[0]].filter((x) => !own.has(x));
    const all = columns.get(holder) ?? new Map<string, string>();
    for (const x of names) all.set(x, now.at[0]);
    columns.set(holder, all);
  }
  // Together, because two links can change names with each other.
  for (const [holder, names] of columns) renameColumns(holder, names);
  // Postgres drops an index or a check with a column that its SQL names, so the
  // SQL must differ from the new one for it to be made again.
  for (const x of cleared) {
    const holder = copy.entities.find((y) => y.name === x.entity);
    if (!holder || x.type === "ManyToMany") continue;
    const column = new RegExp(`(?<![\\w$])${x.at[0].replace(/\$/g, "\\$")}(?![\\w$])`, "gi");
    const aside = (sql: string) => sql.replace(column, links.get(x)!.at[0]);
    for (const i of [...(holder.indexes ?? []), ...(holder.sqlIndexes ?? [])]) if (i.where) i.where = aside(i.where);
    for (const i of holder.sqlIndexes ?? []) i.columns = aside(i.columns);
    for (const c of holder.checks ?? []) c.expression = aside(c.expression);
  }
  nameMovedLinks(copy, links);
  for (const x of answered(plan, "removedField")) {
    if (!x.answer!.startsWith("rename:")) continue;
    const { entity, field } = subject(x.id);
    const e = copy.entities.find((y) => y.name === entity);
    const f = e?.fields?.find((g) => g.name === field);
    if (!e || !f) continue;
    f.name = x.answer!.slice("rename:".length);
    renameColumns(e, new Map([[field, f.name]]));
  }
  return copy;
}

/** Renames in an order that works when a name is still in use by another one. */
function inOrder(
  pairs: [from: string, to: string, table?: string][],
  sql: (from: string, to: string, table?: string) => string
): string[] {
  const moves = pairs.filter(([from, to]) => from !== to);
  const taken = new Set(moves.map(([from]) => from));
  const wait = moves.filter(([, to]) => taken.has(to));
  return [
    ...wait.map(([from, , table], i) => sql(from, `apso_tmp_${i}`, table)),
    ...moves.filter((x) => !wait.includes(x)).map((x) => sql(...x)),
    ...wait.map(([, to, table], i) => sql(`apso_tmp_${i}`, to, table)),
  ];
}

const tableSql = (from: string, to: string) => `ALTER TABLE ${q(from)} RENAME TO ${q(to)}`;
const sequenceSql = (from: string, to: string) => `ALTER SEQUENCE ${q(from)} RENAME TO ${q(to)}`;

function renames(was: Model, now: Model): string[] {
  const same = (k: keyof Model) => was[k].length === now[k].length;
  if (
    !same("tables") ||
    !same("constraints") ||
    !same("indexes") ||
    !same("enums")
  )
    throw new Error(
      "Renaming changed the schema's shape; this rename can't be rendered."
    );
  const out: string[] = [];
  const moves = was.tables.map((t, i) => {
    const n = now.tables[i];
    return {
      table: [t.name, n.name] as [string, string],
      sequences: t.columns.flatMap((c, j): [string, string][] =>
        c.serial && t.name !== n.name ? [[`${t.name}_${c.name}_seq`, `${n.name}_${n.columns[j].name}_seq`]] : []
      ),
    };
  });
  // Tables that take each other's names all move first; else each one moves with its columns.
  const old = new Set(was.tables.map((t) => t.name));
  const together = moves.some(({ table: [from, to] }) => from !== to && old.has(to));
  if (together)
    out.push(
      ...inOrder(moves.map((x) => x.table), tableSql),
      ...inOrder(moves.flatMap((x) => x.sequences), sequenceSql)
    );
  was.tables.forEach((t, i) => {
    const n = now.tables[i];
    if (!together) out.push(...inOrder([moves[i].table], tableSql), ...inOrder(moves[i].sequences, sequenceSql));
    out.push(
      ...inOrder(
        t.columns.map((c, j) => [c.name, n.columns[j].name]),
        (from, to) => `ALTER TABLE ${q(n.name)} RENAME COLUMN ${q(from)} TO ${q(to)}`
      )
    );
  });
  // All tables together: the index of a primary or unique key has its name in the schema.
  out.push(
    ...inOrder(
      was.constraints.map((c, i) => [c.name, now.constraints[i].name, now.constraints[i].table]),
      (from, to, table) => `ALTER TABLE ${q(table!)} RENAME CONSTRAINT ${q(from)} TO ${q(to)}`
    )
  );
  out.push(
    ...inOrder(
      was.indexes.map((x, i) => [x.name, now.indexes[i].name]),
      (from, to) => `ALTER INDEX "public".${q(from)} RENAME TO ${q(to)}`
    )
  );
  out.push(
    ...inOrder(
      was.enums.map((e, i) => [e.name, now.enums[i].name]),
      (from, to) => `ALTER TYPE "public".${q(from)} RENAME TO ${q(to)}`
    )
  );
  return out;
}

const nullableSql = (c: ModelColumn) =>
  `${q(c.name)} ${c.type}${
    c.default === undefined ? "" : ` DEFAULT ${c.default}`
  }`;

type Named = { name: string; body?: string; unique?: boolean };
/** Missing from the other model, or present under another name or definition. */
const changed = (x: Named, y?: Named) =>
  !y || x.name !== y.name || x.body !== y.body || x.unique !== y.unique;
/** The enum type name in a column type like "public"."contact_status_enum". */
const typeOf = (t: string) => (t.match(/^"public"\."(.+)"$/) ?? [])[1];
const isArray = (t: string) => t.endsWith("[]");

export interface ChangeDdl {
  up: string[];
}

/**
 * Apply any backfill questions answered "nullable" to a copy of the target
 * schema with nullable true on the target field or relationship.
 */
export function applyNullableBackfills(
  after: ApsorcType,
  plan: Plan
): { schema: ApsorcType; changed: boolean } {
  const nullableAnswers = answered(plan, "backfill").filter(
    (x) => x.answer === "nullable"
  );
  if (nullableAnswers.length === 0) return { schema: after, changed: false };
  const copy: ApsorcType = JSON.parse(JSON.stringify(after));
  const links = linksOf(copy);
  let changed = false;
  for (const x of nullableAnswers) {
    const { entity, field } = subject(x.id);
    const target = copy.entities.find((item) => item.name === entity)?.fields?.find((item) => item.name === field);
    if (target && !target.nullable) {
      target.nullable = true;
      changed = true;
    }
    for (const link of links) {
      if (link.entity !== entity || link.type === "ManyToMany" || link.at[0] !== field) continue;
      for (const i of link.declared) {
        if (copy.relationships?.[i] && !copy.relationships[i].nullable) {
          copy.relationships[i].nullable = true;
          changed = true;
        }
      }
    }
  }
  return { schema: copy, changed };
}

export function changeDdl(
  before: ApsorcType,
  after: ApsorcType,
  plan: Plan
): ChangeDdl {
  const { schema: effectiveAfter } = applyNullableBackfills(after, plan);
  const renamed = applyRenames(before, effectiveAfter, plan);
  const was = schemaModel(parseApsorcV2(before));
  const R = schemaModel(parseApsorcV2(renamed));
  const A = schemaModel(parseApsorcV2(effectiveAfter));
  const table = (entity: string, schema: ApsorcType = effectiveAfter) => {
    const e = schema.entities.find((x) => x.name === entity);
    if (!e) throw new Error(`No entity ${entity}`);
    return tableName(e);
  };

  const up: string[] = renames(was, R);
  // A new uuid-keyed table needs uuid-ossp; schemaDdl creates it, so do the same here.
  up.unshift(...A.extensions.filter((x) => !R.extensions.includes(x)));
  const later: string[] = [];

  const rTables = new Map(R.tables.map((t) => [t.name, t]));
  const aTables = new Map(A.tables.map((t) => [t.name, t]));
  // On PostgreSQL 15 we must rebuild computed columns to change expressions.
  // Drop dependent keys first (including incoming FKs), then recreate them
  // and their indexes through the normal constraint ordering below.
  const rebuilt = new Map<string, Set<string>>();
  for (const t of A.tables) {
    const old = rTables.get(t.name);
    if (old && JSON.stringify(old.partitionBy) !== JSON.stringify(t.partitionBy)) {
      throw new Error(`${t.name}: change an existing partition layout with an explicit SQL migration.`);
    }
    if (!old) continue;
    const columns = new Set<string>();
    for (const c of t.columns) {
      if (!c.generated) continue;
      const o = old.columns.find((x) => x.name === c.name);
      if (o && (o.generated !== c.generated || o.type !== c.type))
        columns.add(c.name);
    }
    if (columns.size > 0) rebuilt.set(t.name, columns);
  }
  const dependsOnRebuild = (table: string, columns: string[], sql = "") => {
    const names = rebuilt.get(table);
    if (!names) return false;
    if (columns.some((name) => names.has(name))) return true;
    // Checks, expression indexes and partial index predicates carry raw SQL.
    const tokens = sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|[A-Z_a-z][\w$]*/g);
    return (tokens ?? []).some((token) => {
      if (token.startsWith("'")) return false;
      const name = token.startsWith('"')
        ? token.slice(1, -1).replace(/""/g, '"')
        : token.toLowerCase();
      return names.has(name);
    });
  };
  const rCons = new Map(R.constraints.map((c) => [c.key, c]));
  const aCons = new Map(A.constraints.map((c) => [c.key, c]));
  const rIdx = new Map(R.indexes.map((i) => [i.key, i]));
  const aIdx = new Map(A.indexes.map((i) => [i.key, i]));
  if (rebuilt.size > 0) {
    const rebuiltKeys = new Set(R.constraints
      .filter((c) => c.kind === "pk" && dependsOnRebuild(c.table, c.columns))
      .map((c) => c.table));
    for (const c of R.constraints) {
      if (dependsOnRebuild(c.table, c.columns, c.expression) ||
          (c.references && rebuiltKeys.has(c.references))) {
        aCons.delete(c.key);
        rCons.delete(c.key);
      }
    }
    for (const i of R.indexes) {
      if (dependsOnRebuild(i.table, i.columns, [i.columnsSql, i.where].join(" "))) {
        aIdx.delete(i.key);
        rIdx.delete(i.key);
      }
    }
  }
  // Drop keys and indexes that go away or change. Foreign keys first.
  for (const c of [...R.constraints].sort(
    (a, b) => (a.kind === "fk" ? -1 : 0) - (b.kind === "fk" ? -1 : 0)
  ))
    if (
      changed(c, aCons.get(c.key)) &&
      (c.kind === "fk" || aTables.has(c.table))
    )
      up.push(`ALTER TABLE ${q(c.table)} DROP CONSTRAINT ${q(c.name)}`);
  for (const i of R.indexes)
    if (changed(i, aIdx.get(i.key)) && aTables.has(i.table))
      up.push(`DROP INDEX "public".${q(i.name)}`);

  // Enum types: create new ones; swap changed ones through <name>_old.
  const rEnums = new Map(R.enums.map((e) => [e.name, e]));
  const swapped = new Set<string>();
  for (const e of A.enums) {
    const old = rEnums.get(e.name);
    if (!old) up.push(createTypeSql(e));
    else if (old.values.join(",") !== e.values.join(",")) {
      up.push(
        `ALTER TYPE "public".${q(e.name)} RENAME TO ${q(`${e.name}_old`)}`,
        createTypeSql(e)
      );
      swapped.add(e.name);
      later.push(`DROP TYPE "public".${q(`${e.name}_old`)}`);
    }
  }

  // New tables, with their own primary and unique keys inline.
  const createdInline = new Set<string>();
  for (const t of A.tables)
    if (!rTables.has(t.name)) {
      up.push(...createTableStatements(t, A.constraints));
      for (const c of A.constraints)
        if (c.table === t.name && c.kind !== "fk" && !c.late)
          createdInline.add(c.key);
    }

  // Columns on tables that stay.
  const setNotNull: string[] = [];
  const enumMap = new Map<string, Map<string, string>>();
  for (const x of answered(plan, "enumValue")) {
    const { entity, field, value } = subject(x.id);
    const key = `${table(entity)}.${field}`;
    if (!enumMap.has(key)) enumMap.set(key, new Map());
    enumMap.get(key)!.set(value!, x.answer!);
  }
  const casts = new Map(
    answered(plan, "cast").map((x) => {
      const { entity, field } = subject(x.id);
      return [`${table(entity)}.${field}`, x] as const;
    })
  );
  for (const t of A.tables) {
    const old = rTables.get(t.name);
    if (!old) continue;
    for (const c of t.columns) {
      const o = old.columns.find((x) => x.name === c.name);
      const at = `ALTER TABLE ${q(t.name)} ALTER COLUMN ${q(c.name)}`;
      if (!o) {
        const needsData =
          c.notNull && c.default === undefined && !c.serial && !c.generated;
        up.push(
          `ALTER TABLE ${q(t.name)} ADD ${needsData ? nullableSql(c) : c.sql}`
        );
        if (needsData) setNotNull.push(`${at} SET NOT NULL`);
        continue;
      }
      if (rebuilt.get(t.name)?.has(c.name)) {
        up.push(
          `ALTER TABLE ${q(t.name)} DROP COLUMN ${q(c.name)}`,
          `ALTER TABLE ${q(t.name)} ADD ${c.sql}`
        );
        continue;
      }
      // Now a plain column: it keeps the values Postgres computed.
      if (o.generated && !c.generated) up.push(`${at} DROP EXPRESSION`);
      const enumName = typeOf(c.type);
      const retype = o.type !== c.type || (enumName && swapped.has(enumName));
      // A text column with "values" has a CHECK, not an enum type: rows move
      // to the answered value after the old CHECK is dropped (above) and
      // before the new CHECK is added (at the end). A shorter column would
      // cut the old value, so the move runs before the TYPE change; with a
      // longer column the new value may need the room, so it runs after.
      const valueMap = enumName ? undefined : enumMap.get(`${t.name}.${c.name}`);
      const moveValues = valueMap?.size
        ? `UPDATE ${q(t.name)} SET ${q(c.name)} = CASE ${q(c.name)} ${[...valueMap]
            .map(([v, to]) => `WHEN ${literal(v)} THEN ${literal(to)}`)
            .join(" ")} END WHERE ${q(c.name)} IN (${[...valueMap.keys()]
            .map((v) => literal(v))
            .join(", ")})`
        : undefined;
      const oldLength = lengthOf(o.type);
      const newLength = lengthOf(c.type);
      const shorter =
        retype && newLength !== undefined && (oldLength === undefined || newLength < oldLength);
      if (moveValues && shorter) up.push(moveValues);
      if (retype) {
        let using = `${q(c.name)}::${c.type}`;
        const map = enumMap.get(`${t.name}.${c.name}`);
        const cast = casts.get(`${t.name}.${c.name}`);
        if (enumName && map?.size)
          using = `(CASE ${q(c.name)}::text ${[...map]
            .map(([v, to]) => `WHEN ${literal(v)} THEN ${literal(to)}`)
            .join(" ")} ELSE ${q(c.name)}::text END)::${c.type}`;
        else if (enumName) using = `${q(c.name)}::text::${c.type}`;
        else if (cast?.answer === "sql") using = `(${cast.sql})`;
        else if (isArray(o.type) !== isArray(c.type))
          // A plain cast between a value and an array fails or garbles the data.
          throw new Error(
            `${t.name}.${c.name} changes between ${o.type} and ${c.type}; a plain cast can't convert it. Answer "sql" with an expression that builds the new value.`
          );
        if (o.default !== undefined) up.push(`${at} DROP DEFAULT`);
        up.push(`${at} TYPE ${c.type} USING ${using}`);
        // serial <-> bigserial: the sequence has its own type, and an integer
        // sequence stops at 2147483647 under a bigint column.
        if (o.serial && c.serial)
          up.push(
            `ALTER SEQUENCE ${q(`${t.name}_${c.name}_seq`)} AS ${c.type}`
          );
        if (c.default !== undefined)
          setNotNull.push(`${at} SET DEFAULT ${c.default}`);
      } else if (o.default !== c.default) {
        setNotNull.push(
          c.default === undefined
            ? `${at} DROP DEFAULT`
            : `${at} SET DEFAULT ${c.default}`
        );
      }
      if (moveValues && !shorter) up.push(moveValues);
      if (!o.notNull && c.notNull) setNotNull.push(`${at} SET NOT NULL`);
      if (o.notNull && !c.notNull) up.push(`${at} DROP NOT NULL`);
    }
  }

  // Data: split, move, copied links, backfills.
  for (const x of answered(plan, "removedField")) {
    const { entity, field } = subject(x.id);
    const t = table(entity);
    if (x.answer!.startsWith("split:") && typeof x.sql === "object") {
      const sets = x
        .answer!.slice("split:".length)
        .split(",")
        .map((f) => `${q(f)} = (${(x.sql as Record<string, string>)[f]})`);
      up.push(`UPDATE ${q(t)} SET ${sets.join(", ")}`);
    }
    if (x.answer!.startsWith("move:")) {
      const [toEntity, toField] = x.answer!.slice("move:".length).split(".");
      const target = table(toEntity);
      const fk = A.constraints.find(
        (c) => c.kind === "fk" && c.table === target && c.references === t
      );
      if (!fk)
        throw new Error(
          `${toEntity} has no foreign key to ${entity}, so ${field} can't move there.`
        );
      up.push(
        `INSERT INTO ${q(target)} (${q(toField)}, ${q(
          fk.columns[0]
        )}) SELECT ${q(field)}, "id" FROM ${q(t)} WHERE ${q(field)} IS NOT NULL`
      );
    }
  }
  for (const x of answered(plan, "relation")) {
    if (x.answer !== "copy-links") continue;
    const { entity, field: target } = subject(x.id);
    const from = table(entity);
    const to = table(target);
    const fk = R.constraints.find(
      (c) => c.kind === "fk" && c.table === from && c.references === to
    );
    const joinFks = A.constraints.filter(
      (c) => c.kind === "fk" && !rTables.has(c.table)
    );
    const join = joinFks.find(
      (c) =>
        c.references === from &&
        joinFks.some((d) => d.table === c.table && d.references === to)
    );
    const other =
      join &&
      joinFks.find((d) => d !== join && d.table === join.table && d.references === to);
    if (!fk || !join || !other)
      throw new Error(`Can't find where ${entity}'s links to ${target} go.`);
    up.push(
      `INSERT INTO ${q(join.table)} (${q(join.columns[0])}, ${q(
        other.columns[0]
      )}) SELECT "id", ${q(fk.columns[0])} FROM ${q(from)} WHERE ${q(
        fk.columns[0]
      )} IS NOT NULL`
    );
  }
  for (const x of answered(plan, "backfill")) {
    if (x.answer === "nullable") continue;
    const { entity, field } = subject(x.id);
    const value = x.answer === "sql" ? `(${x.sql})` : literal(x.answer!);
    up.push(
      `UPDATE ${q(table(entity))} SET ${q(field)} = ${value} WHERE ${q(
        field
      )} IS NULL`
    );
  }
  up.push(...setNotNull);

  // Drop what is gone: columns, tables, enum types.
  for (const t of R.tables) {
    const now = aTables.get(t.name);
    if (!now) continue;
    for (const c of t.columns)
      if (!now.columns.some((x) => x.name === c.name))
        up.push(`ALTER TABLE ${q(t.name)} DROP COLUMN ${q(c.name)}`);
  }
  for (const t of R.tables)
    if (!aTables.has(t.name)) up.push(`DROP TABLE ${q(t.name)}`);
  up.push(...later);
  for (const e of R.enums)
    if (!A.enums.some((x) => x.name === e.name))
      up.push(`DROP TYPE "public".${q(e.name)}`);

  // New keys and indexes, foreign keys last.
  const add = (c: ModelConstraint) =>
    changed(c, rCons.get(c.key)) && !createdInline.has(c.key);
  for (const c of A.constraints)
    if (c.kind !== "fk" && add(c)) up.push(addConstraintSql(c));
  for (const i of A.indexes)
    if (changed(i, rIdx.get(i.key))) up.push(createIndexSql(i));
  for (const c of A.constraints)
    if (c.kind === "fk" && add(c)) up.push(addConstraintSql(c));

  return { up };
}

export type DownDdl = { down: string[] } | { irreversible: string[] };

/**
 * The reverse migration: the plan from the new schema back to the deployed
 * one, answered from the forward answers. Renames invert, added fields drop,
 * removed enum values map back, a split rejoins, and data that moved (to a
 * new table, or into many-to-many links) is copied back. Anything left
 * unanswered is reported instead of guessed.
 */
export function downDdl(
  before: ApsorcType,
  after: ApsorcType,
  plan: Plan
): DownDdl {
  const { schema: effectiveAfter } = applyNullableBackfills(after, plan);
  const fwd = new Map(
    plan.questions.filter((x) => x.answer).map((x) => [x.id, x])
  );
  // Forward questions name an entity as in `after`, reverse ones as in `before`.
  const renamedTo = entityRenames(plan.questions);
  const entityRenamedFrom = new Map([...renamedTo].map(([old, now]) => [now, old]));
  const forwardEntity = (name: string) => renamedTo.get(name) ?? name;
  const backEntity = (name: string) => entityRenamedFrom.get(name) ?? name;
  /** A link with no name of its own is called after its entity, so it follows a rename. */
  const linkAs = (name: string | undefined, renamed: Map<string, string>) => {
    for (const [from, to] of renamed) {
      if (name === camelCase(from)) return camelCase(to);
      if (name === camelCase(pluralize(from))) return camelCase(pluralize(to));
    }
    return name;
  };
  /** The entity's table once the down migration has renamed it back. */
  const backTable = (entity: string) =>
    tableName(
      (before.entities.find((e) => e.name === backEntity(entity)) ??
        effectiveAfter.entities.find((e) => e.name === entity))!
    );
  const B = schemaModel(parseApsorcV2(before));

  const answer = (x: Question): Partial<Question> | undefined => {
    const { entity, field, value } = subject(x.id);
    if (x.kind === "removedEntity") {
      const old = entityRenamedFrom.get(entity);
      return { answer: old ? `rename:${old}` : "drop" };
    }
    if (x.kind === "removedField") {
      const renamedFrom = [...fwd.values()].find(
        (f) =>
          f.kind === "removedField" &&
          f.answer === `rename:${field}` &&
          subject(f.id).entity === forwardEntity(entity)
      );
      return {
        answer: renamedFrom
          ? `rename:${subject(renamedFrom.id).field}`
          : "drop",
      };
    }
    if (x.kind === "enumValue") {
      const from = [...fwd.values()].find(
        (f) =>
          f.kind === "enumValue" &&
          f.answer === value &&
          subject(f.id).field === field
      );
      return from && { answer: subject(from.id).value };
    }
    if (x.kind === "cast") return { answer: "cast" };
    if (x.kind === "relation") {
      const from = [...fwd.values()].find(
        (f) =>
          f.kind === "relation" &&
          [value, linkAs(value, renamedTo)].some((n) => f.answer === `rename:${n}`) &&
          // A join table can come back with its two entities in the other order.
          [subject(f.id).entity, subject(f.id).field].sort().join(":") ===
            [forwardEntity(entity), forwardEntity(field)].sort().join(":")
      );
      const was = from && subject(from.id).value;
      const names = [was, linkAs(was, entityRenamedFrom)].map((n) => `rename:${n}`);
      return { answer: (from && names.find((n) => x.options.includes(n))) || "drop-links" };
    }
    if (x.kind === "backfill") {
      const split = fwd.get(`field:${forwardEntity(entity)}.${field}`);
      if (split?.answer?.startsWith("split:")) {
        const parts = split.answer
          .slice("split:".length)
          .split(",")
          .map((p) => q(p));
        return { answer: "sql", sql: `concat_ws(' ', ${parts.join(", ")})` };
      }
    }
    return undefined;
  };

  let rev = planMigration(effectiveAfter, before);
  for (let round = 0; round < 3; round++) {
    for (const x of rev.questions) if (!x.answer) Object.assign(x, answer(x));
    rev = planMigration(effectiveAfter, before, rev);
  }

  // A reverse enum question no forward answer maps to is a value the forward
  // migration added. Down casts through text, so it needs no answer, but a
  // guard refuses to run while a row still holds one. An enum array keeps
  // the question: its values are not a Postgres enum type the cast restores.
  const added = new Map<string, { table: string; column: string; values: string[] }>();
  const isAdded = (x: Question) => {
    if (x.kind !== "enumValue" || x.answer) return false;
    const { entity, field, value } = subject(x.id);
    const e = effectiveAfter.entities.find((y) => y.name === forwardEntity(entity));
    const f = e?.fields?.find((y) => y.name === field);
    if (!e || f?.type !== "enum" || value === undefined) return false;
    const key = `${entity}.${field}`;
    if (!added.has(key))
      added.set(key, { table: tableName(e), column: field, values: [] });
    added.get(key)!.values.push(value);
    return true;
  };
  rev = { ...rev, questions: rev.questions.filter((x) => !isAdded(x)) };

  // Data the forward migration moved out of a column comes back from where it
  // went. That runs after the renames, so names come from the renamed schema.
  const A = schemaModel(parseApsorcV2(applyRenames(effectiveAfter, before, rev)));
  const extra: Question[] = [];
  for (const x of answered(plan, "removedField")) {
    if (!x.answer!.startsWith("move:")) continue;
    const { entity, field } = subject(x.id);
    const [toEntity, toField] = x.answer!.slice("move:".length).split(".");
    const from = backTable(entity);
    const to = backTable(toEntity);
    const fk = A.constraints.find(
      (c) => c.kind === "fk" && c.table === to && c.references === from
    )!;
    extra.push({
      id: `backfill:${backEntity(entity)}.${field}`,
      kind: "backfill",
      subject: `restore ${field} from ${toEntity}`,
      options: ["sql"],
      answer: "sql",
      sql: `SELECT ${q(toField)} FROM ${q(to)} x WHERE x.${q(
        fk.columns[0]
      )} = ${q(from)}."id" ORDER BY x."id" LIMIT 1`,
    });
  }
  for (const x of answered(plan, "relation")) {
    if (x.answer !== "copy-links") continue;
    const { entity, field: target } = subject(x.id);
    const from = backTable(entity);
    const to = backTable(target);
    const fk = B.constraints.find(
      (c) => c.kind === "fk" && c.table === from && c.references === to
    )!;
    const joinFks = A.constraints.filter(
      (c) => c.kind === "fk" && !B.tables.some((t) => t.name === c.table)
    );
    const own = joinFks.find(
      (c) =>
        c.references === from &&
        joinFks.some((d) => d.table === c.table && d.references === to)
    )!;
    const other = joinFks.find(
      (d) => d !== own && d.table === own.table && d.references === to
    )!;
    extra.push({
      id: `backfill:${backEntity(entity)}.${fk.columns[0]}`,
      kind: "backfill",
      subject: `restore ${fk.columns[0]} from ${own.table}`,
      options: ["sql"],
      answer: "sql",
      sql: `SELECT j.${q(other.columns[0])} FROM ${q(own.table)} j WHERE j.${q(
        own.columns[0]
      )} = ${q(from)}."id" LIMIT 1`,
    });
  }

  // If `extra` already supplies a backfill SQL for an open reverse backfill
  // question (e.g. restoring a required FK from a ManyToMany join table),
  // answer it in place so it is neither reported irreversible nor run twice.
  const extraById = new Map(extra.map((x) => [x.id, x]));
  const mergedQuestions = rev.questions.map((x) => {
    const restored = extraById.get(x.id);
    if (!restored) return x;
    extraById.delete(x.id);
    return { ...x, answer: restored.answer, sql: restored.sql };
  });
  rev = { ...rev, questions: mergedQuestions };

  const open = openQuestions(rev);
  if (open.length > 0)
    return { irreversible: open.map((x) => `${x.id}: ${x.subject}`) };
  return {
    down: [
      ...[...added.values()].map((x) => addedValueGuard(x.table, x.column, x.values)),
      ...changeDdl(effectiveAfter, before, {
        ...rev,
        questions: [...rev.questions, ...extraById.values()],
      }).up,
    ],
  };
}

/**
 * A statement that refuses a down while a row of table.column holds a value
 * the forward migration added to its enum type. It locks the table first, so
 * no other transaction writes one between the check and the cast (every
 * runner runs a down in one transaction).
 *
 * @param {string} table - The table in the new schema, where down starts.
 * @param {string} column - The enum column.
 * @param {string[]} values - The values the forward migration added.
 * @returns {string} A DO statement.
 */
export function addedValueGuard(
  table: string,
  column: string,
  values: string[]
): string {
  const list = values.map((v) => literal(v)).join(", ");
  // RAISE reads % as a placeholder; %% prints one.
  const message = literal(
    `Can't reverse this migration: rows of table ${q(table)} hold the value(s) ${values
      .map((v) => `'${v}'`)
      .join(", ")} in column ${q(column)}, which this migration added to its enum type. Update those rows to a value the old type has, then run down again.`.replace(
      /%/g,
      "%%"
    )
  );
  const body = ` BEGIN LOCK TABLE ${q(table)} IN SHARE MODE; IF EXISTS (SELECT 1 FROM ${q(table)} WHERE ${q(column)}::text IN (${list})) THEN RAISE EXCEPTION ${message}; END IF; END `;
  // An enum label may hold "$$", so the body is quoted with a tag it lacks.
  let tag = "$apso_guard$";
  for (let n = 1; body.includes(tag); n++) tag = `$apso_guard${n}$`;
  return `DO ${tag}${body}${tag}`;
}
