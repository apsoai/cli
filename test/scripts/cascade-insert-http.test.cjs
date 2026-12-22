const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");

const root = path.resolve(__dirname, "../..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-cascade-http-"));
const project = path.join(tmpDir, "cascade-insert-test");
const env = { ...process.env, APSO_INTERNAL: "1", NODE_ENV: "production" };
let proof;

before(() => {
  // Reuse the scaffold smoke harness on its own PGlite database.
  execFileSync("npm", ["run", "build"], { cwd: root, env, timeout: 120_000 });
  execFileSync(
    process.execPath,
    [path.join(root, "scripts/new-test-project.mjs"), "--name", path.basename(project), "--language", "typescript"],
    { cwd: tmpDir, env, timeout: 180_000 }
  );
  fs.copyFileSync(path.join(root, "test/fixtures/cascade-insert.apsorc"), path.join(project, ".apsorc"));
  proof = execFileSync(
    path.join(root, "node_modules/.bin/ts-node"),
    [path.join(__dirname, "cascade-insert-http.ts"), project],
    { cwd: root, env, encoding: "utf8", timeout: 360_000 }
  );
});

after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test("[309.6] leaves existing parents unchanged for serial and UUID keys", () => {
  assert.match(proof, /^PASS \[309\.6\] serial:/m);
  assert.match(proof, /^PASS \[309\.6\] uuid:/m);
});

test("[309.11] rolls back a nested parent after a child insert fails", () => {
  assert.match(proof, /^PASS \[309\.11\] /m);
});
