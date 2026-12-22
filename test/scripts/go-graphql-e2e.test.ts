import { expect, describe, test, beforeAll } from "@jest/globals";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// The over-HTTP scenarios of features/318.feature. Each test reads the checks
// that scripts/auth-smoke.mjs ran for its scenario ID on a generated Go
// GraphQL service on Postgres, as .github/workflows/auth-smoke.yml runs them.
// Needs go, psql and a Postgres server whose user can create databases:
// AUTH_SMOKE_DATABASE_URL, or a local server on 127.0.0.1:5432. Without them
// the suite is skipped; APSO_GRAPHQL_E2E=0 skips it on purpose.
const root = path.join(__dirname, "../..");
const pg = (process.env.AUTH_SMOKE_DATABASE_URL || "postgres://127.0.0.1:5432").replace(/\/+$/, "");

const available = (): boolean => {
  if (process.env.APSO_GRAPHQL_E2E === "0") return false;
  try {
    execFileSync("go", ["version"], { stdio: "ignore" });
    execFileSync("psql", [`${pg}/postgres`, "-Atc", "select 1"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
};

type Check = { label: string; pass: boolean; detail?: string };


(available() ? describe : describe.skip)("Go GraphQL over HTTP (auth-smoke, apsoai/cli#318)", () => {
  let checks: Check[] = [];
  let log = "";

  beforeAll(() => {
    // The smoke script runs the CLI from dist/.
    execFileSync("npx", ["tsc", "-b"], { cwd: root, stdio: "pipe" });
    execFileSync("npm", ["run", "post-build"], { cwd: root, stdio: "pipe" });
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "apso-graphql-e2e-")), "results.json");
    const run = spawnSync(
      process.execPath,
      ["scripts/auth-smoke.mjs", "go", "graphql-jwt", "graphql-better-auth", "graphql-no-auth", "graphql-no-entity"],
      {
        cwd: root,
        encoding: "utf8",
        // Under NODE_ENV=test oclif loads src/*.ts; the CLI must run dist/.
        env: { ...process.env, NODE_ENV: "production", AUTH_SMOKE_DATABASE_URL: pg, AUTH_SMOKE_RESULTS: out },
        maxBuffer: 64 * 1024 * 1024,
        timeout: 40 * 60_000,
      }
    );
    log = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    checks = fs.existsSync(out) ? (JSON.parse(fs.readFileSync(out).toString()).results as Check[]) : [];
  }, 45 * 60_000);

  // Every auth-smoke check whose label names the scenario ID passed, and at least one ran.
  const passed = (id: string) => {
    const mine = checks.filter((c) => c.label.includes(`[${id}]`));
    if (mine.length === 0) throw new Error(`no auth-smoke check names [${id}]:\n${log.slice(-3000)}`);
    expect(mine.filter((c) => !c.pass).map((c) => `${c.label} ${c.detail ?? ""}`)).toEqual([]);
  };

  // One test per scenario, each titled with its ID, so the acceptance check finds it.
  test("[318.6] the GraphQL service from the auth-smoke schema builds with go build, and go.mod requires github.com/graphql-go/graphql", () => passed("318.6"));
  test("[318.7] a signed-in caller reads an entity through a GraphQL query", () => passed("318.7"));
  test("[318.8] a GraphQL query with no credentials is refused", () => passed("318.8"));
  test("[318.9] a caller without the required role cannot run a mutation", () => passed("318.9"));
  test("[318.10] a caller cannot read another tenant's rows through a scopeBy entity", () => passed("318.10"));
  test("[318.11] a GraphQL create puts the row in the caller's tenant", () => passed("318.11"));
  test("[318.12] a signed-in user cannot read an auth entity through GraphQL", () => passed("318.12"));
  test("[318.15] a Go GraphQL service with no auth block and no permissions builds and keeps the key guard", () => passed("318.15"));
  test("[318.16] a caller cannot change or delete another tenant's row through GraphQL", () => passed("318.16"));
  test("[318.17] a user token with no tenant is refused on a scopeBy entity", () => passed("318.17"));
  test("[318.18] a malformed request or key is refused before a service call", () => passed("318.18"));
  test("[318.19] a create without a required field is refused", () => passed("318.19"));
  test("[318.20] variables and a successful delete work", () => passed("318.20"));
  test("[318.21] a request with more than 20 root fields is refused before a service call", () => passed("318.21"));
  test("[318.22] a body with data after the JSON object is refused before a service call", () => passed("318.22"));
  test("[318.23] the root field limit counts only the operation that runs, with its fragments", () => passed("318.23"));
  test("[318.26] a Go GraphQL service with no exposed entity has no GraphQL route", () => passed("318.26"));
  test("[318.28] a database grant allows a GraphQL mutation only in its own tenant", () => passed("318.28"));
});
