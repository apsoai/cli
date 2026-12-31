import { Flags } from "@oclif/core";
import * as fs from "fs";
import * as path from "path";
import { fixSchema, formatLintReport, LintIssue, LintResult } from "@apso/schema-tools";
import { lintApsorcSchema, SHORTHAND_KEYS } from "../../lib/field-shorthands";
import BaseCommand from "../../lib/base-command";
import { createBackup } from "../../lib/config";
import { parseStorage } from "../../lib/storage";
import { ApsorcType, readApsorcFile } from "../../lib/apsorc-parser";

type AnyField = Record<string, unknown> & { name?: unknown };
const fieldsOf = (schema: unknown, entity: unknown): AnyField[] => {
  const e = ((schema as { entities?: { name?: unknown; fields?: unknown }[] }).entities ?? []).find(
    (x) => x?.name === entity
  );
  return Array.isArray(e?.fields) ? (e!.fields as AnyField[]) : [];
};

/** The fields whose shorthand settings a fix removed, or that it removed whole. */
const droppedShorthands = (before: unknown, after: unknown) =>
  ((before as { entities?: { name?: unknown }[] }).entities ?? []).flatMap((entity) =>
    fieldsOf(before, entity?.name).flatMap((old, at, all) => {
      const fields = fieldsOf(after, entity.name);
      // A renamed field keeps its place in the list.
      const now = fields.find((f) => f.name === old.name) ?? (fields.length === all.length ? fields[at] : undefined);
      const keys = SHORTHAND_KEYS.filter((k) => old[k] !== undefined && now?.[k] === undefined);
      return keys.length > 0 ? [{ entity: String(entity.name), field: String(old.name), keys }] : [];
    })
  );

/** Lints (and with `fix`, repairs and saves) an .apsorc file. */
export function lintApsorc(
  configPath: string,
  apsorc: ApsorcType,
  fix: boolean
): { result: LintResult; fixed: LintIssue[]; backupPath?: string } {
  parseStorage(apsorc.storage);
  if (!fix) return { result: lintApsorcSchema(apsorc as never), fixed: [] };
  const { schema, applied } = fixSchema(apsorc);
  parseStorage(schema.storage);
  // A fix must not drop a field shorthand (apsoai/cli#296): the rule would
  // go with it. Keep the file and report the field instead.
  const dropped = droppedShorthands(apsorc, schema);
  if (dropped.length > 0) {
    const result = lintApsorcSchema(apsorc as never);
    const issues = [...result.issues];
    for (const d of dropped)
      if (!issues.some((i) => i.rule === "FIELD_SHORTHAND_TYPE" && i.entity === d.entity && i.field === d.field))
        issues.push({
          rule: "FIELD_SHORTHAND_TYPE",
          severity: "error",
          entity: d.entity,
          field: d.field,
          message: `${d.entity}.${d.field}: --fix would remove its ${d.keys.join(", ")} setting, so the file was not changed. Fix the field by hand.`,
          fixable: false,
        });
    const errorCount = issues.filter((i) => i.severity === "error").length;
    return { result: { issues, errorCount, warningCount: issues.length - errorCount }, fixed: [] };
  }
  let backupPath: string | undefined;
  if (applied.length > 0) {
    backupPath = createBackup(configPath, path.dirname(configPath));
    fs.writeFileSync(configPath, `${JSON.stringify(schema, null, 2)}\n`, "utf-8");
  }
  return { result: lintApsorcSchema(schema), fixed: applied, backupPath };
}

export default class SchemaLint extends BaseCommand {
  static description =
    "Check the local .apsorc for names and settings that would break the generated code";

  static examples = [
    "$ apso schema lint",
    "$ apso schema lint --fix",
    "$ apso schema lint --json",
  ];

  static flags = {
    fix: Flags.boolean({
      description: "Apply the safe automatic fixes and save .apsorc (a backup is kept)",
      default: false,
    }),
    json: Flags.boolean({
      description: "Print the result as JSON",
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(SchemaLint);

    let file;
    try {
      file = readApsorcFile();
    } catch (error: unknown) {
      this.error(`Failed to read .apsorc: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (file.apsorc.version !== 2) {
      this.error("apso schema lint supports version 2 .apsorc files only.");
    }

    const { result, fixed, backupPath } = lintApsorc(file.configPath, file.apsorc, flags.fix);

    if (flags.json) {
      this.log(JSON.stringify({ ...result, fixed }, null, 2));
    } else {
      if (fixed.length > 0) {
        this.log(`Fixed ${fixed.length} issue(s) in ${file.configPath} (backup: ${backupPath}):`);
        for (const issue of fixed) this.log(`  - ${issue.rule}: ${issue.message}`);
        this.log("");
      }
      this.log(formatLintReport(result));
      if (!flags.fix && result.issues.some((issue) => issue.fixable)) {
        this.log('\nRun "apso schema lint --fix" to apply the auto-fixable changes.');
      }
    }

    if (result.errorCount > 0) this.exit(1);
  }
}
