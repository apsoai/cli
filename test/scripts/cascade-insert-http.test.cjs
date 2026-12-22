const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");

const root = path.resolve(__dirname, "../..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-cascade-http-"));
const project = path.join(tmpDir, "cascade-insert-test");
const env = { ...process.env, APSO_INTERNAL: "1", NODE_ENV: "development" };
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
  const runtimeEnv = { ...env, NODE_ENV: "production" };
  execFileSync(path.join(root, "bin/run"), ["generate", "--language", "typescript", "--adopt"], {
    cwd: project,
    env: runtimeEnv,
    timeout: 60_000,
  });
  // Generation can raise the minimum CRUD package versions.
  execFileSync("npm", ["install"], { cwd: project, env, timeout: 180_000 });
  const result = spawnSync(
    path.join(root, "node_modules/.bin/ts-node"),
    [path.join(__dirname, "cascade-insert-http.ts"), project],
    { cwd: root, env: runtimeEnv, encoding: "utf8", timeout: 360_000 }
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  proof = result.stdout;
});

after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test("[309.6] leaves existing parents unchanged for serial and UUID keys", () => {
  assert.match(proof, /^PASS \[309\.6\] serial:/m);
  assert.match(proof, /^PASS \[309\.6\] uuid:/m);
});

test("[309.11] rolls back a nested parent after a child insert fails", () => {
  assert.match(proof, /^PASS \[309\.11\] /m);
});

test("[340.1] accepts a numeric string with its original precision", () => {
  assert.match(proof, /^PASS \[340\.1\] /m);
});

test("[340.2] accepts a text key for a nested parent", () => {
  assert.match(proof, /^PASS \[340\.2\] /m);
});

test("[340.3] accepts jsonb objects and numeric aliases", () => {
  assert.match(proof, /^PASS \[340\.3\] /m);
});

test("[340.4] requires a key or parent for a primary relationship", () => {
  assert.match(proof, /^PASS \[340\.4\] /m);
});

test("[340.5] refuses a bulk request without rows", () => {
  assert.match(proof, /^PASS \[340\.5\] /m);
});

test("[340.6] refuses a null bulk row", () => {
  assert.match(proof, /^PASS \[340\.6\] /m);
});

test("[387.1] checks every row before a bulk write", () => {
  assert.match(proof, /^PASS \[387\.1\] /m);
});
