/**
 * Field shorthands (apsoai/cli#296): "values", "min", "max", "minLength" and
 * "maxLength" on an .apsorc field, with an optional "checkName". Each field
 * with a shorthand gets one CHECK constraint in every language, and the
 * TypeScript request DTOs get the matching class-validator decorators.
 *
 * This module is the one source of the rules. Lint, the DDL writer, the
 * entity and DTO generators all read it, so they agree on every field.
 */
import { LintIssue, LintResult, lintSchema, Schema } from "@apso/schema-tools";
import { encryptionIssues } from "./field-encryption";
import type { Entity } from "./types/entity";
import { Check } from "./types/constraints";
import { literal, q, schemaModel, tableName } from "./ddl";
import { parseRelationships } from "./utils/relationships";
import { normalizeFieldType } from "./utils/field";

export type ShorthandKind = "text" | "numeric" | "enum";

const TEXT_TYPES = new Set(["text", "varchar", "string"]);
const NUMERIC_TYPES = new Set(["integer", "float", "decimal", "numeric"]);

/**
 * The shorthand kind of a field type. Text fields take values, minLength and
 * maxLength; numeric fields take min and max. An enum field's "values" are
 * its Postgres enum labels, not a shorthand.
 *
 * @param {string} type - The field type as .apsorc writes it.
 * @returns {ShorthandKind | undefined} The kind, or undefined for other types.
 */
export const shorthandKind = (type: unknown): ShorthandKind | undefined => {
  if (typeof type !== "string") return undefined;
  const t = normalizeFieldType(type);
  if (TEXT_TYPES.has(t)) return "text";
  if (NUMERIC_TYPES.has(t)) return "numeric";
  if (t === "enum") return "enum";
  return undefined;
};

/** The longest identifier Postgres keeps, in bytes. */
const MAX_NAME_BYTES = 63;

type ShorthandField = {
  name: string;
  type: string;
  values?: unknown;
  length?: unknown;
  min?: unknown;
  max?: unknown;
  minLength?: unknown;
  maxLength?: unknown;
  checkName?: unknown;
};

type ShorthandEntity = {
  name: string;
  fields?: ShorthandField[];
  checks?: { name?: unknown }[];
};

const has = (f: ShorthandField, key: keyof ShorthandField) =>
  Object.prototype.hasOwnProperty.call(f, key) && f[key] !== undefined;

/**
 * Scalar enums and enum arrays use "values" for existing enum labels.
 * An empty list on a field that is not text is left over from older schema
 * generators, which wrote `values: []` on every field; it was always
 * ignored, so it still is.
 */
const valuesIsShorthand = (f: ShorthandField) => {
  if (!has(f, "values")) return false;
  const kind = shorthandKind(f.type);
  if (kind === "enum" || f.type === "array") return false;
  return kind === "text" || !(Array.isArray(f.values) && f.values.length === 0);
};

/** True when the field sets values (as a shorthand), min, max, minLength or maxLength. */
const hasShorthand = (f: ShorthandField) =>
  valuesIsShorthand(f) ||
  has(f, "min") ||
  has(f, "max") ||
  has(f, "minLength") ||
  has(f, "maxLength");

const isFiniteNumber = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const isLength = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) >= 0;
const isValues = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);

type Problem = { rule: string; message: string };

/** The length of a string as Postgres char_length counts it: in code points. */
const codePoints = (s: string) => [...s].length;

/**
 * The problems of one field's shorthands, other than its checkName. A field
 * with any of them gets no CHECK and no validator.
 */
const valueProblems = (f: ShorthandField): Problem[] => {
  const kind = shorthandKind(f.type);
  const out: Problem[] = [];
  const type = (message: string) => out.push({ rule: "FIELD_SHORTHAND_TYPE", message });
  const textOnly = (["values", "minLength", "maxLength"] as const).filter((k) =>
    k === "values" ? valuesIsShorthand(f) : has(f, k)
  );
  const numericOnly = (["min", "max"] as const).filter((k) => has(f, k));
  if (kind !== "text" && textOnly.length > 0)
    type(
      `"${textOnly.join('", "')}" applies to a text, varchar or string field, not to a ${f.type} field.`
    );
  if (kind !== "numeric" && numericOnly.length > 0)
    type(
      `"${numericOnly.join('", "')}" applies to an integer, float, decimal or numeric field, not to a ${f.type} field.`
    );
  if (out.length > 0) return out;

  if (kind === "numeric") {
    const integer = normalizeFieldType(f.type) === "integer";
    for (const k of numericOnly)
      if (!isFiniteNumber(f[k])) type(`"${k}" must be a finite number, not ${JSON.stringify(f[k])}.`);
      else if (integer && !Number.isInteger(f[k]))
        type(`"${k}" must be a whole number on an integer field, not ${f[k]}.`);
    if (out.length === 0 && isFiniteNumber(f.min) && isFiniteNumber(f.max) && f.min > f.max)
      out.push({ rule: "FIELD_SHORTHAND_RANGE", message: `"min" (${f.min}) is greater than "max" (${f.max}).` });
  }
  if (kind === "text") {
    if (has(f, "values")) {
      if (Array.isArray(f.values) && f.values.length === 0)
        out.push({
          rule: "FIELD_SHORTHAND_EMPTY_VALUES",
          message: '"values" is empty, so no value would pass. List the allowed strings, or remove "values".',
        });
      else if (!isValues(f.values))
        type(`"values" must be a list of non-empty strings, not ${JSON.stringify(f.values)}.`);
    }
    for (const k of ["minLength", "maxLength"] as const)
      if (has(f, k) && !isLength(f[k]))
        type(`"${k}" must be a whole number of 0 or more, not ${JSON.stringify(f[k])}.`);
    if (isLength(f.minLength) && isLength(f.maxLength) && f.minLength > f.maxLength)
      out.push({
        rule: "FIELD_SHORTHAND_RANGE",
        message: `"minLength" (${f.minLength}) is greater than "maxLength" (${f.maxLength}).`,
      });
    else if (isValues(f.values)) {
      if (normalizeFieldType(f.type) === "varchar") {
        const length = isFiniteNumber(f.length) && f.length > 0 ? f.length : 255;
        const tooWide = f.values.find((v) => codePoints(v) > length);
        if (tooWide !== undefined)
          out.push({
            rule: "FIELD_SHORTHAND_RANGE",
            message: `"values" entry ${JSON.stringify(tooWide)} exceeds the varchar column length (${length}).`,
          });
      }
      // Postgres char_length and class-validator Length count code points.
      const tooShort = isLength(f.minLength) ? f.values.filter((v) => codePoints(v) < (f.minLength as number)) : [];
      const tooLong = isLength(f.maxLength) ? f.values.filter((v) => codePoints(v) > (f.maxLength as number)) : [];
      if (tooShort.length > 0)
        out.push({
          rule: "FIELD_SHORTHAND_RANGE",
          message: `"values" entry ${JSON.stringify(tooShort[0])} is shorter than "minLength" (${f.minLength}), so it could never be stored.`,
        });
      if (tooLong.length > 0)
        out.push({
          rule: "FIELD_SHORTHAND_RANGE",
          message: `"values" entry ${JSON.stringify(tooLong[0])} is longer than "maxLength" (${f.maxLength}), so it could never be stored.`,
        });
    }
  }
  return out;
};

/** The field's shorthands when they are all valid; undefined otherwise. */
export const validShorthands = (f: ShorthandField) => {
  if (!f || typeof f.name !== "string" || !hasShorthand(f)) return;
  if (valueProblems(f).length > 0) return;
  const kind = shorthandKind(f.type);
  return {
    values: kind === "text" && isValues(f.values) ? f.values : undefined,
    min: kind === "numeric" && isFiniteNumber(f.min) ? f.min : undefined,
    max: kind === "numeric" && isFiniteNumber(f.max) ? f.max : undefined,
    minLength: kind === "text" && isLength(f.minLength) ? f.minLength : undefined,
    maxLength: kind === "text" && isLength(f.maxLength) ? f.maxLength : undefined,
  };
};

/** The CHECK expression of one field's shorthands, or undefined when it has none that are valid. */
export const fieldShorthandExpression = (f: ShorthandField): string | undefined => {
  const s = validShorthands(f);
  if (!s) return undefined;
  const column = q(f.name);
  const parts: string[] = [];
  if (s.values) parts.push(`${column} IN (${s.values.map((v) => literal(v)).join(", ")})`);
  if (s.min !== undefined) parts.push(`${column} >= ${s.min}`);
  if (s.max !== undefined) parts.push(`${column} <= ${s.max}`);
  const length = `char_length(${column})`;
  if (s.minLength !== undefined) parts.push(`${length} >= ${s.minLength}`);
  if (s.maxLength !== undefined) parts.push(`${length} <= ${s.maxLength}`);
  return parts.length > 0 ? parts.join(" AND ") : undefined;
};

/**
 * One CHECK per field with valid shorthands. A field whose shorthand values
 * have the wrong JSON type gets none, so no raw value reaches SQL. With no
 * checkName the check is unnamed, so the DDL writer and TypeORM derive the
 * same CHK_ name.
 *
 * @param {object} entity - An .apsorc entity.
 * @returns {Check[]} The checks, in field order.
 */
export const fieldShorthandChecks = (entity: { fields?: unknown[] }): Check[] =>
  ((entity.fields ?? []) as ShorthandField[]).flatMap((f) => {
    const expression = fieldShorthandExpression(f);
    if (!expression) return [];
    return [
      typeof f.checkName === "string" && f.checkName
        ? { name: f.checkName, expression }
        : { expression },
    ];
  });

const numberText = (n: number) => String(n);

/**
 * The class-validator decorators a request DTO property gets from the field's
 * shorthands, e.g. ['@IsIn(["open", "closed"])', "@MaxLength(2)"].
 *
 * @param {object} field - An .apsorc field (not an enum field).
 * @returns {string[]} The decorators, empty when the field has none.
 */
export const shorthandValidators = (field: unknown): string[] => {
  const f = field as ShorthandField;
  const s = validShorthands(f);
  if (!s) return [];
  const out: string[] = [];
  if (s.values) out.push(`@IsIn([${s.values.map((v) => JSON.stringify(v)).join(", ")}])`);
  if (s.min !== undefined) out.push(`@Min(${numberText(s.min)})`);
  if (s.max !== undefined) out.push(`@Max(${numberText(s.max)})`);
  if (s.minLength !== undefined && s.maxLength !== undefined)
    out.push(`@Length(${s.minLength}, ${s.maxLength})`);
  else if (s.minLength !== undefined) out.push(`@MinLength(${s.minLength})`);
  else if (s.maxLength !== undefined) out.push(`@MaxLength(${s.maxLength})`);
  return out;
};

const byteLength = (s: string) => Buffer.byteLength(s, "utf8");

/** True for a field the ID_FIELD rule of @apso/schema-tools reports: Apso ignores it. */
const ignoredIdField = (f: ShorthandField & { primary?: unknown }) =>
  typeof f.name === "string" && f.name.toLowerCase() === "id" && !f.primary;

/**
 * Every constraint name schemaModel gives each table: primary key, unique
 * constraints, foreign keys, "checks" entries and field shorthand checks,
 * named or derived. Undefined when the schema is too broken to model; the
 * other lint rules report that.
 */
const constraintNamesByTable = (schema: Schema): Map<string, string[]> | undefined => {
  try {
    const model = schemaModel({
      entities: (schema.entities ?? []) as never,
      relationshipMap: parseRelationships((schema.relationships ?? []) as never),
    });
    const out = new Map<string, string[]>();
    for (const c of model.constraints) out.set(c.table, [...(out.get(c.table) ?? []), c.name]);
    return out;
  } catch {
    return undefined;
  }
};

/**
 * Every field shorthand error in a schema: FIELD_SHORTHAND_TYPE,
 * FIELD_SHORTHAND_NAME, FIELD_SHORTHAND_EMPTY_VALUES and FIELD_SHORTHAND_RANGE.
 *
 * @param {Schema} schema - A version 2 .apsorc.
 * @returns {LintIssue[]} The issues, each with entity and field set.
 */
export const fieldShorthandIssues = (schema: Schema): LintIssue[] => {
  const issues: LintIssue[] = [];
  const entities = (schema?.entities ?? []) as unknown as ShorthandEntity[];
  let names: Map<string, string[]> | undefined | null = null;
  const namesOf = (entity: ShorthandEntity): string[] => {
    if (names === null) names = constraintNamesByTable(schema);
    if (!names) return [];
    try {
      return names.get(tableName(entity as never)) ?? [];
    } catch {
      return [];
    }
  };
  for (const entity of entities) {
    if (!entity || !Array.isArray(entity.fields)) continue;
    const issue = (f: ShorthandField, p: Problem) =>
      issues.push({
        rule: p.rule,
        severity: "error",
        entity: entity.name,
        field: f.name,
        message: `${entity.name}.${f.name}: ${p.message}`,
        fixable: false,
      });
    const checkNames = new Set(
      (entity.checks ?? []).map((c) => c?.name).filter((n): n is string => typeof n === "string")
    );
    const fieldNames = new Map<string, string>();
    for (const f of entity.fields) {
      if (!f || typeof f !== "object") continue;
      if (hasShorthand(f) && ignoredIdField(f))
        issue(f, {
          rule: "FIELD_SHORTHAND_TYPE",
          message: `a field named "${f.name}" that is not "primary" is ignored (ID_FIELD), so its shorthands would make no rule. Remove them, or set "primary": true.`,
        });
      for (const p of hasShorthand(f) ? valueProblems(f) : []) issue(f, p);
      if (!has(f, "checkName")) continue;
      const name = f.checkName;
      const nameProblem = (message: string) => issue(f, { rule: "FIELD_SHORTHAND_NAME", message });
      if (typeof name !== "string" || name.length === 0 || name.trim() !== name)
        nameProblem(`"checkName" must be a non-empty string with no space at either end, not ${JSON.stringify(name)}.`);
      else if (byteLength(name) > MAX_NAME_BYTES)
        nameProblem(`"checkName" is longer than ${MAX_NAME_BYTES} bytes, and Postgres would cut it.`);
      else if (!hasShorthand(f))
        nameProblem(`"checkName" names the check of a shorthand, but the field sets no values, min, max, minLength or maxLength.`);
      else if (checkNames.has(name))
        nameProblem(`"checkName" "${name}" is also the name of a "checks" entry on ${entity.name}.`);
      else if (fieldNames.has(name))
        nameProblem(`"checkName" "${name}" is also the checkName of ${entity.name}.${fieldNames.get(name)}.`);
      else {
        fieldNames.set(name, f.name);
        // A primary key, unique, foreign key or derived CHK_ name of the same table.
        const taken = fieldShorthandExpression(f) ? 1 : 0;
        const same = namesOf(entity).filter((n) => n === name).length;
        if (same > taken)
          nameProblem(`"checkName" "${name}" is also the name of another constraint on the ${entity.name} table.`);
      }
    }
  }
  return issues;
};

/**
 * The CLI's lint: @apso/schema-tools' rules plus the field shorthand rules.
 * Lint, validate, generate and the MCP tools all call this, so they agree.
 *
 * @param {Schema} schema - A version 2 .apsorc.
 * @returns {LintResult} Every issue, with the counts recomputed.
 */
export const lintApsorcSchema = (schema: Schema): LintResult => {
  const base = lintSchema(schema);
  const issues = [
    ...base.issues,
    ...fieldShorthandIssues(schema),
    ...encryptionIssues((schema?.entities ?? []) as unknown as Entity[]),
  ];
  const errorCount = issues.filter((i) => i.severity === "error").length;
  return { issues, errorCount, warningCount: issues.length - errorCount };
};

/** The FIELD_SHORTHAND_* errors of a lint result, as "code entity.field" keys. */
export const shorthandErrorKeys = (result: LintResult): Set<string> =>
  new Set(
    result.issues
      .filter((i) => i.severity === "error" && i.rule.startsWith("FIELD_SHORTHAND_"))
      .map((i) => `${i.rule} ${i.entity ?? ""}.${i.field ?? ""}`)
  );

/** The field settings a shorthand uses. */
export const SHORTHAND_KEYS = ["values", "min", "max", "minLength", "maxLength", "checkName"] as const;
