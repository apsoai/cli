#!/usr/bin/env node
// Create a project from a language template without the Apso platform, for
// the smoke tests and the end-to-end tests (apsoai/cli#261).
//
// `apso init` registers every new service, so it needs a login or APSO_TOKEN.
// CI has neither, and these tests check code generation, not registration.
// This script is not a CLI command, so users cannot skip registration with it.
//
// It does what the offline `apso init` did: clone the template, run git init
// and, for TypeScript, install the modules. It makes no platform call.
//
// Usage (after npm run build):
//   node scripts/new-test-project.mjs --name <name> --language <typescript|python|go>
// The project is created in the current directory.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

const name = arg("name");
const language = arg("language");
let template;
try {
  template = require(path.join(root, "dist/lib/utils/template.js"));
} catch {
  console.error(
    "dist/lib/utils/template.js is missing. Run npm run build first."
  );
  process.exit(1);
}
const { PROJECT_NAME_PATTERN, cloneTemplate, initGitRepo } = template;

if (!name || !PROJECT_NAME_PATTERN.test(name)) {
  console.error(
    "Pass --name <name>: a letter, then letters, numbers, hyphens and underscores."
  );
  process.exit(1);
}
if (!["typescript", "python", "go"].includes(language)) {
  console.error("Pass --language typescript, python or go.");
  process.exit(1);
}

const projectPath = path.join(process.cwd(), name);
cloneTemplate(projectPath, language, (msg) => console.log(msg));
initGitRepo(projectPath);

if (language === "typescript") {
  console.log("Installing modules...");
  const npm = spawnSync(
    "npm",
    ["install", "--force", "--prefix", projectPath],
    {
      stdio: "inherit",
      shell: process.platform === "win32",
    }
  );
  if (npm.status !== 0) {
    console.error("npm install failed.");
    process.exit(npm.status ?? 1);
  }
}

console.log(`Project created at ${projectPath}`);
