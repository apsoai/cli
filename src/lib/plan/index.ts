/**
 * The migration plan: compare the deployed .apsorc with the new one and list
 * every change whose intent the schema alone can't settle (a removed field
 * might be renamed, split, moved or dropped). Each becomes a question; the
 * user's own agent answers it, and the answers are kept in the plan file so
 * the same plan always renders the same migration.
 *
 * Question ids come from the change itself, so re-planning after another
 * .apsorc edit keeps every answer whose question still exists.
 */
import { createHash } from "crypto";
import { camelCase } from "../utils/casing";
import { normalizeFieldType } from "../utils/field";

interface PlanField {
  name: string;
  type: string;
  values?: string[];
  nullable?: boolean;
  /** A literal, or { sql } for an expression; the plan only asks whether one is set. */
  default?: unknown;
  elementType?: string;
  /** The expression of a stored generated column. */
  generated?: string;
}

interface PlanEntity {
  name: string;
  /** The deployed name of a renamed entity. */
  renamedFrom?: string;
  fields?: PlanField[];
}

interface PlanRelationship {
  from: string;
  to: string;
  type: string;
  to_name?: string;
  joinColumnName?: string;
}

export interface PlanSchema {
  entities: PlanEntity[];
  relationships?: PlanRelationship[];
}

export type QuestionKind =
  | "removedField"
  | "removedEntity"
  | "enumValue"
  | "backfill"
  | "cast"
  | "relation";

export interface Question {
  id: string;
  kind: QuestionKind;
  /** What changed, in words, for the agent and the person reading the plan. */
  subject: string;
  /** Allowed answers. "sql" and "split:..." also need `sql`. */
  options: string[];
  /** Set only when exactly one reading fits; still needs an answer. */
  suggested?: string;
  answer?: string;
  /** A SQL expression, or one per target field for a split. */
  sql?: string | Record<string, string>;
  /** The deployed name of the entity in the id, when the plan renames it. */
  deployedEntity?: string;
}

export interface Plan {
  version: 1;
  from: string;
  to: string;
  questions: Question[];
}

export const hashSchema = (s: PlanSchema): string =>
  "sha256:" +
  createHash("sha256")
    .update(
      JSON.stringify({
        entities: s.entities,
        relationships: s.relationships ?? [],
      })
    )
    .digest("hex");

const STRING_TYPES = new Set(["text", "varchar", "char", "string"]);
const sameType = (a: PlanField, b: PlanField) => {
  const ta = normalizeFieldType(a.type);
  const tb = normalizeFieldType(b.type);
  if (ta === "array" && tb === "array")
    return (a.elementType || "text") === (b.elementType || "text");
  return ta === tb || (STRING_TYPES.has(ta) && STRING_TYPES.has(tb));
};

const fieldsOf = (e?: PlanEntity) => e?.fields ?? [];
const byName = <T extends { name: string }>(list: T[], name: string) =>
  list.find((x) => x.name === name);
const fieldSignature = (e: PlanEntity) =>
  fieldsOf(e)
    .map((f) => `${f.name}:${normalizeFieldType(f.type)}`)
    .sort()
    .join(",");
const relates = (rels: PlanRelationship[], a: string, b: string) =>
  rels.some(
    (r) => (r.from === a && r.to === b) || (r.from === b && r.to === a)
  );

/** Every answer this question will accept is valid; anything else stays open. */
export function isAnswered(q: Question): boolean {
  if (!q.answer || !q.options.includes(q.answer)) return false;
  if (q.answer === "sql")
    return typeof q.sql === "string" && q.sql.trim() !== "";
  if (q.answer.startsWith("split:")) {
    const targets = q.answer.slice("split:".length).split(",");
    const sql = q.sql;
    return (
      typeof sql === "object" &&
      sql !== null &&
      targets.every((t) => typeof sql[t] === "string" && sql[t].trim() !== "")
    );
  }
  return true;
}

export const openQuestions = (plan: Plan): Question[] =>
  plan.questions.filter((q) => !isAnswered(q));

/** Added fields an answer already accounts for (a rename, split or move target). */
function claimedTargets(questions: Question[]): Set<string> {
  const claimed = new Set<string>();
  for (const q of questions) {
    if (!q.answer) continue;
    const entity = q.id.slice(q.id.indexOf(":") + 1).split(".")[0];
    if (q.answer.startsWith("rename:"))
      claimed.add(`${entity}.${q.answer.slice(7)}`);
    if (q.answer.startsWith("split:"))
      for (const t of q.answer.slice(6).split(","))
        claimed.add(`${entity}.${t}`);
    if (q.answer.startsWith("move:")) claimed.add(q.answer.slice(5));
  }
  return claimed;
}

/** Added fields some still-open question may yet claim. */
function pendingTargets(questions: Question[]): Set<string> {
  const pending = new Set<string>();
  for (const q of questions) {
    if (q.answer || q.kind !== "removedField") continue;
    const entity = q.id.slice(q.id.indexOf(":") + 1).split(".")[0];
    for (const o of q.options) {
      if (o.startsWith("rename:")) pending.add(`${entity}.${o.slice(7)}`);
      if (o.startsWith("split:"))
        for (const t of o.slice(6).split(",")) pending.add(`${entity}.${t}`);
      if (o.startsWith("move:")) pending.add(o.slice(5));
    }
  }
  return pending;
}

const alike = (list: PlanEntity[], e: PlanEntity) =>
  list.filter((x) => fieldSignature(x) === fieldSignature(e));

/**
 * One question for each removed entity: which added entity it became, or drop.
 * Every added entity is an option, because a rename can come with field
 * changes. Only `renamedFrom`, or a match in fields that fits no other pair,
 * is suggested. Two entities can't become the same one: the first answer wins.
 */
function entityQuestions(
  before: PlanSchema,
  after: PlanSchema,
  previous?: Plan
): Question[] {
  const removed = before.entities.filter((e) => !byName(after.entities, e.name));
  const added = after.entities.filter((e) => !byName(before.entities, e.name));
  // Old name -> new name, for the entities that say what they were. The mark
  // keeps the first name of a chain, so a deployed entity with the same mark
  // is the same entity too (Channel, deployed as Room, now Hall). If two
  // removed entities fit the mark, it does not say which one: no guess.
  const marked = new Map<string, string>();
  for (const e of added) {
    if (!e.renamedFrom) continue;
    const fits = removed.filter(
      (o) => o.name === e.renamedFrom || o.renamedFrom === e.renamedFrom
    );
    if (fits.length === 1 && !marked.has(fits[0].name))
      marked.set(fits[0].name, e.name);
  }
  const markedNew = new Set(marked.values());
  const unmarked = {
    removed: removed.filter((e) => !marked.has(e.name)),
    added: added.filter((e) => !markedNew.has(e.name)),
  };

  const questions = removed.map((old): Question => {
    const mark = marked.get(old.name);
    const exact = mark ? [] : alike(unmarked.added, old);
    const suggested =
      mark ??
      (exact.length === 1 && alike(unmarked.removed, old).length === 1
        ? exact[0].name
        : undefined);
    const names = new Set([
      ...(mark ? [mark] : []),
      ...[...exact, ...unmarked.added].map((e) => e.name),
    ]);
    return {
      id: `entity:${old.name}`,
      kind: "removedEntity",
      subject: `Entity ${old.name} is gone`,
      options: [...[...names].map((n) => `rename:${n}`), "drop"],
      ...(suggested ? { suggested: `rename:${suggested}` } : {}),
    };
  });

  const taken = new Set<string>();
  for (const q of questions) {
    const answer = previous?.questions.find((p) => p.id === q.id)?.answer;
    if (!answer || !q.options.includes(answer) || taken.has(answer)) continue;
    q.answer = answer;
    if (answer !== "drop") taken.add(answer);
  }
  return questions.map((q) => {
    if (q.answer) return q;
    const { suggested, ...rest } = q;
    return {
      ...rest,
      options: q.options.filter((o) => !taken.has(o)),
      ...(suggested && !taken.has(suggested) ? { suggested } : {}),
    };
  });
}

/** Old name -> new name, for every entity the plan answers as renamed. */
export const entityRenames = (questions: Question[]): Map<string, string> =>
  new Map(
    questions
      .filter((q) => q.kind === "removedEntity" && q.answer?.startsWith("rename:"))
      .map((q) => [q.id.slice("entity:".length), q.answer!.slice("rename:".length)])
  );

/** The property a link gives its entity; "to_name" replaces the other entity's name. */
export const linkName = (r: PlanRelationship) => camelCase(r.to_name || r.to);

const named = (list: PlanRelationship[], x: PlanRelationship) =>
  list.find((y) => linkName(y) === linkName(x));

/**
 * The links of renamed entities, matched to the new schema. A link keeps its
 * rows under a new name when it is the only one of its type between the two
 * entities, or when its name did not change. For the others there is one
 * question each: which new link it became, or drop.
 */
export function linkRenames(
  before: PlanSchema,
  after: PlanSchema,
  moved: Set<string>,
  previous?: Question[]
): { links: Map<number, PlanRelationship>; questions: Question[] } {
  const links = new Map<number, PlanRelationship>();
  const questions: Question[] = [];
  const all = before.relationships ?? [];
  const alikeTo = (r: PlanRelationship, list: PlanRelationship[]) =>
    list.filter((x) => x.type === r.type && x.from === r.from && x.to === r.to);
  for (const r of all) {
    if (!moved.has(r.from) && !moved.has(r.to)) continue;
    const was = alikeTo(r, all);
    if (was[0] !== r) continue; // Each group once.
    const now = alikeTo(r, after.relationships ?? []);
    if (now.length === 0) continue; // A removed or changed kind has its own question.
    if (was.length === 1 && now.length === 1) {
      links.set(all.indexOf(r), now[0]);
      continue;
    }
    const gone = was.filter((x) => !named(now, x));
    for (const x of was.filter((y) => named(now, y)))
      links.set(all.indexOf(x), named(now, x)!);
    const free = now.filter((x) => !named(was, x));
    // The ManyToOne on the other side asks. A new to_name here moves no column.
    if (r.type === "OneToMany" && all.some((x) => x.type === "ManyToOne" && x.from === r.to && x.to === r.from))
      continue;
    const taken = new Set<string>();
    for (const x of gone) {
      const id = `relation:${r.from}.${r.to}:${linkName(x)}`;
      const answer = previous?.find((p) => p.id === id)?.answer;
      const open = free.filter((y) => !taken.has(linkName(y)));
      const options = [...open.map((y) => `rename:${linkName(y)}`), "drop-links"];
      const valid = answer !== undefined && options.includes(answer);
      const next = open.find((y) => answer === `rename:${linkName(y)}`);
      if (next) {
        taken.add(linkName(next));
        links.set(all.indexOf(x), next);
      }
      questions.push({
        id,
        kind: "relation",
        subject: `Link ${linkName(x)} (${r.from} ${r.type} ${r.to}) is gone`,
        options,
        ...(gone.length === 1 && free.length === 1 ? { suggested: options[0] } : {}),
        ...(valid ? { answer } : {}),
      });
    }
  }
  return { links, questions };
}

/**
 * Compare two schemas. Once a rename is answered, its two entities are
 * compared as one under the new name, so their field questions use that name.
 */
export function planMigration(
  deployed: PlanSchema,
  after: PlanSchema,
  previous?: Plan
): Plan {
  const questions = entityQuestions(deployed, after, previous);
  const renamed = entityRenames(questions);
  const nameNow = (name: string) => renamed.get(name) ?? name;
  const before: PlanSchema = {
    entities: deployed.entities.map((e) => ({ ...e, name: nameNow(e.name) })),
    relationships: (deployed.relationships ?? []).map((r) => ({
      ...r,
      from: nameNow(r.from),
      to: nameNow(r.to),
    })),
  };
  const beforeRels = before.relationships ?? [];
  const afterRels = after.relationships ?? [];
  const added = after.entities.filter((e) => !byName(before.entities, e.name));

  for (const now of after.entities) {
    const was = byName(before.entities, now.name);
    if (!was) continue;
    const addedFields = fieldsOf(now).filter(
      (f) => !byName(fieldsOf(was), f.name)
    );

    for (const old of fieldsOf(was)) {
      const cur = byName(fieldsOf(now), old.name);
      if (!cur) {
        // Removed field: rename, split, move to a new related entity, or drop.
        const same = addedFields.filter((f) => sameType(f, old));
        const moves = added
          .filter((e) => relates(afterRels, e.name, now.name))
          .flatMap((e) =>
            fieldsOf(e)
              .filter((f) => sameType(f, old))
              .map((f) => `move:${e.name}.${f.name}`)
          );
        const options = [
          ...same.map((f) => `rename:${f.name}`),
          ...(same.length > 1
            ? [`split:${same.map((f) => f.name).join(",")}`]
            : []),
          ...moves,
          "drop",
        ];
        const readings = options.length - 1;
        questions.push({
          id: `field:${now.name}.${old.name}`,
          kind: "removedField",
          subject: `Field ${now.name}.${old.name} (${old.type}) is gone`,
          options,
          ...(readings === 1 && same.length === 1
            ? { suggested: options[0] }
            : {}),
        });
        continue;
      }
      // Postgres rebuilds a generated column from its expression: no cast.
      if (!sameType(cur, old) && !cur.generated) {
        questions.push({
          id: `cast:${now.name}.${old.name}`,
          kind: "cast",
          subject: `Field ${now.name}.${old.name} changes type from ${old.type} to ${cur.type}`,
          // No plain cast turns a value into an array or back.
          options:
            (cur.type === "array") === (old.type === "array")
              ? ["cast", "sql"]
              : ["sql"],
        });
      } else if (old.values && cur.values) {
        for (const v of old.values.filter((v) => !cur.values!.includes(v))) {
          questions.push({
            id: `enum:${now.name}.${old.name}:${v}`,
            kind: "enumValue",
            subject: `Enum value '${v}' is removed from ${now.name}.${old.name}`,
            options: [...cur.values],
          });
        }
      }
      if (
        old.nullable &&
        !cur.nullable &&
        (cur.default === undefined || cur.default === null) &&
        !cur.generated
      ) {
        questions.push({
          id: `backfill:${now.name}.${old.name}`,
          kind: "backfill",
          subject: `Field ${now.name}.${old.name} becomes required; rows where it is null need a value`,
          options: cur.values ? [...cur.values, "sql"] : ["sql"],
        });
      }
    }
  }

  // Relationships between the same two entities that change kind or vanish.
  for (const r of beforeRels.filter((r) => r.type === "ManyToOne")) {
    if (!byName(after.entities, r.from) || !byName(after.entities, r.to))
      continue;
    const kept = afterRels.some(
      (x) => x.type === "ManyToOne" && x.from === r.from && x.to === r.to
    );
    if (kept) continue;
    const toMany = afterRels.some(
      (x) =>
        x.type === "ManyToMany" &&
        ((x.from === r.from && x.to === r.to) ||
          (x.from === r.to && x.to === r.from))
    );
    questions.push({
      id: `relation:${r.from}.${r.to}`,
      kind: "relation",
      subject: toMany
        ? `${r.from} ManyToOne ${r.to} becomes ManyToMany`
        : `${r.from} ManyToOne ${r.to} is removed`,
      options: toMany ? ["copy-links", "drop-links"] : ["drop-links"],
    });
  }

  questions.push(
    ...linkRenames(before, after, new Set(renamed.values()), previous?.questions).questions
  );

  // Carry answers over from the previous plan before deciding on backfills,
  // which depend on what the removed-field answers claimed.
  const prev = new Map((previous?.questions ?? []).map((q) => [q.id, q]));
  const carry = (q: Question): Question => {
    const p = prev.get(q.id);
    if (!p?.answer || !q.options.includes(p.answer)) return q;
    return {
      ...q,
      answer: p.answer,
      ...(p.sql === undefined ? {} : { sql: p.sql }),
    };
  };
  const answeredSoFar = questions.map((q) => carry(q));

  // New required fields on existing tables need a value for existing rows,
  // unless a rename, split or move fills them, or an open question still might.
  const claimed = claimedTargets(answeredSoFar);
  const pending = pendingTargets(answeredSoFar);
  for (const now of after.entities) {
    const was = byName(before.entities, now.name);
    if (!was) continue;
    for (const f of fieldsOf(now)) {
      if (
        byName(fieldsOf(was), f.name) ||
        f.nullable ||
        (f.default !== undefined && f.default !== null) ||
        // Postgres computes a generated column for the existing rows.
        f.generated
      )
        continue;
      const key = `${now.name}.${f.name}`;
      if (claimed.has(key) || pending.has(key)) continue;
      answeredSoFar.push(
        carry({
          id: `backfill:${key}`,
          kind: "backfill",
          subject: `New required field ${key} needs a value for existing rows`,
          options: f.values ? [...f.values, "sql"] : ["sql"],
        })
      );
    }
  }

  return {
    version: 1,
    from: hashSchema(deployed),
    to: hashSchema(after),
    questions: answeredSoFar.map((q) => {
      const entity = q.id.slice(q.id.indexOf(":") + 1).split(/[.:]/)[0];
      const old = [...renamed].find(([, now]) => now === entity)?.[0];
      return old && q.kind !== "removedEntity" ? { ...q, deployedEntity: old } : q;
    }),
  };
}

/**
 * Plan with --answer values (<question id>=<option>) applied on top of the
 * plan in progress. Throws a message for the user when an answer is malformed,
 * names no question, or is not one of its options.
 */
export function planWithAnswers(
  before: PlanSchema,
  after: PlanSchema,
  previous: Plan | undefined,
  answers: string[]
): Plan {
  const given = new Map<string, string>();
  for (const a of answers) {
    const eq = a.indexOf("=");
    if (eq < 1) throw new Error(`--answer must be <question id>=<option>, got "${a}"`);
    given.set(a.slice(0, eq), a.slice(eq + 1));
  }
  const seed: Plan = previous ?? { version: 1, from: "", to: "", questions: [] };
  for (const [id, answer] of given) {
    const q = seed.questions.find((x) => x.id === id);
    if (q) q.answer = answer;
    else seed.questions.push({ id, kind: "removedField", subject: "", options: [], answer });
  }
  const plan = planMigration(before, after, seed);
  for (const [id, answer] of given) {
    const q = plan.questions.find((x) => x.id === id);
    if (!q) throw new Error(`No question "${id}" in this plan.`);
    if (!q.options.includes(answer))
      throw new Error(`"${answer}" is not an option for ${id}. Options: ${q.options.join(", ")}`);
  }
  return plan;
}
