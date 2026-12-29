#!/usr/bin/env node
/**
 * Render the JSON output of `apso test access --url ... --json` as a Markdown
 * per-rule table in $GITHUB_STEP_SUMMARY and a short non-secret stdout summary.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SECRET_ENV_VARS = [
  "STAGING_ACCESS_SERVICE_URL",
  "APSO_ACCESS_API_KEY",
  "APSO_ACCESS_OTHER_SERVICE_API_KEY",
  "APSO_ACCESS_USER_TOKEN",
  "APSO_ACCESS_OTHER_SERVICE_TOKEN",
  "APSO_ACCESS_DIRECT_URL",
];

function collectSecrets(env = process.env) {
  return SECRET_ENV_VARS.map((name) => env[name] ?? "").filter((v) => v.length >= 4);
}

function redact(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function escapeCell(text) {
  return String(text ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function isPassingResult(result) {
  const lines = Array.isArray(result?.lines) ? result.lines : [];
  const failures = Array.isArray(result?.failures) ? result.failures : [];
  const failedSteps = Array.isArray(result?.steps)
    ? result.steps.filter((s) => !s.ok)
    : [];
  return Boolean(
    result &&
      result.ok === true &&
      lines.length > 0 &&
      failures.length === 0 &&
      failedSteps.length === 0
  );
}

export function formatSummaryMarkdown(result, secrets = []) {
  const statusLabel = isPassingResult(result) ? "PASSED" : "FAILED";
  const out = [`## Staging Access Rules Gate: ${statusLabel}`, ""];

  const failedSteps = Array.isArray(result?.steps)
    ? result.steps.filter((s) => !s.ok)
    : [];
  if (failedSteps.length > 0) {
    out.push("### Failed steps", "");
    for (const step of failedSteps) {
      const detail = step.output ? `: ${redact(step.output, secrets)}` : "";
      out.push(`- **${escapeCell(step.name)}**${detail}`);
    }
    out.push("");
  }

  const lines = Array.isArray(result?.lines) ? result.lines : [];
  if (lines.length > 0) {
    out.push("| Rule | Result | Cases | Detail |", "| --- | --- | ---: | --- |");
    for (const line of lines) {
      const detail = line.cases > 0 ? "" : redact(line.detail ?? "", secrets);
      out.push(
        `| ${escapeCell(line.id)} | ${escapeCell(line.result)} | ${Number(line.cases ?? 0)} | ${escapeCell(detail)} |`
      );
    }
    out.push("");
  }

  const failures = Array.isArray(result?.failures) ? result.failures : [];
  if (failures.length > 0) {
    out.push("### Failed cases", "");
    for (const failure of failures) {
      const label = redact(failure.label ?? "Unnamed failure", secrets);
      const detail = failure.detail ? ` — ${redact(failure.detail, secrets)}` : "";
      out.push(`- ${label}${detail}`);
    }
    out.push("");
  }

  return `${out.join("\n")}\n`;
}

function main() {
  const filePath = process.argv[2];
  const secrets = collectSecrets(process.env);
  let markdown = "";
  let stdoutLine = "";
  let valid = false;

  try {
    const raw = filePath ? fs.readFileSync(filePath, "utf8") : "";
    const parsed = JSON.parse(raw);
    markdown = formatSummaryMarkdown(parsed, secrets);
    const total = Array.isArray(parsed.lines) ? parsed.lines.length : 0;
    const failed = Array.isArray(parsed.failures) ? parsed.failures.length : 0;
    valid = isPassingResult(parsed);
    stdoutLine = valid
      ? `Staging access rules gate PASSED (${total} rules reported, 0 failed cases).`
      : `Staging access rules gate FAILED (${total} rules reported, ${failed} failed cases).`;
  } catch (error) {
    const msg = redact(error instanceof Error ? error.message : String(error), secrets);
    markdown = `## Staging Access Rules Gate: FAILED\n\nCould not parse CLI JSON output: ${msg}\n`;
    stdoutLine = `Staging access rules gate FAILED (invalid CLI JSON output: ${msg}).`;
  }

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    fs.appendFileSync(summaryPath, markdown, "utf8");
  }
  process.stdout.write(`${stdoutLine}\n`);
  if (!valid) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
