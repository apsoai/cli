import { beforeAll, afterAll, test, expect } from "@jest/globals";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { Client } from "pg";
import { generateAllFrom } from "../../helpers/generate-all";

const root = path.resolve(__dirname, "../../..");
let dir: string;
let container: string;
let database: string;
let adminDatabase: string;
const databaseName = `apso_303_${process.pid}_${Date.now()}`;
const sql = async (
  connectionString: string,
  statement: string
): Promise<void> => {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 5000,
  });
  try {
    await client.connect();
    await client.query(statement);
  } finally {
    await client.end();
  }
};
const run = (command: string, args: string[], cwd = dir) =>
  execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GOFLAGS: "-mod=mod",
      GOPATH:
        process.env.GOPATH || path.join(os.tmpdir(), "apso-postgrest-gopath"),
      GOCACHE:
        process.env.GOCACHE || path.join(os.tmpdir(), "apso-postgrest-gocache"),
    },
    timeout: 180_000,
  });
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-go-postgrest-"));
  const fixture = JSON.parse(
    run(
      "node",
      [
        "--input-type=module",
        "-e",
        "import {fixture} from './scripts/postgrest-cases.mjs'; console.log(JSON.stringify(fixture))",
      ],
      root
    )
  );
  for (const [file, content] of await generateAllFrom("go", fixture)) {
    const target = path.join(dir, "autogen", file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  fs.copyFileSync(
    path.join(root, "test/fixtures/go-postgrest_test.go"),
    path.join(dir, "autogen/handlers/postgrest_test.go")
  );
  fs.writeFileSync(
    path.join(dir, "go.mod"),
    "module app\n\ngo 1.23\n\nrequire (\n github.com/gin-gonic/gin v1.9.1\n github.com/go-playground/validator/v10 v10.14.0\n gorm.io/gorm v1.25.2\n gorm.io/driver/postgres v1.5.2\n)\n"
  );
  if (process.env.AUTH_SMOKE_DATABASE_URL) {
    const url = new URL(process.env.AUTH_SMOKE_DATABASE_URL);
    if (url.pathname === "/" || url.pathname === "") url.pathname = "/postgres";
    adminDatabase = url.toString();
  } else {
    container = run("docker", [
      "run",
      "--rm",
      "-d",
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      "-P",
      "postgres:16-alpine",
    ]).trim();
    const port = run("docker", ["port", container, "5432/tcp"])
      .trim()
      .split("\n")[0]
      .split(":")
      .pop();
    adminDatabase = `postgres://postgres@127.0.0.1:${port}/postgres?sslmode=disable`;
    // The entrypoint starts a temporary Unix-socket server before the final TCP
    // server. Check the mapped connection used below, after initialization ends.
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await sql(adminDatabase, "SELECT 1");
        break;
      } catch (error) {
        if (Date.now() >= deadline) throw error;
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
          setTimeout(resolve, 250);
        });
      }
    }
  }
  await sql(adminDatabase, `CREATE DATABASE "${databaseName}"`);
  const url = new URL(adminDatabase);
  url.pathname = `/${databaseName}`;
  database = url.toString();
  const seed = JSON.parse(
    run(
      "node",
      [
        "--input-type=module",
        "-e",
        "import {seed} from './scripts/postgrest-cases.mjs'; console.log(JSON.stringify(seed))",
      ],
      root
    )
  );
  const seedSql = `CREATE TABLE gadget (id serial PRIMARY KEY, name text, qty integer, active boolean, price numeric, sku text, released date, "categoryId" integer); INSERT INTO gadget(name,qty,active,sku) VALUES ${seed
    .map(
      (row: any) =>
        `('${row.name}',${row.qty},${row.active},${
          row.sku ? `'${row.sku}'` : "NULL"
        })`
    )
    .join(",")};`;
  await sql(database, seedSql);
  run("go", [
    "test",
    "-c",
    "-o",
    path.join(dir, "scenarios"),
    "./autogen/handlers",
  ]);
}, 240_000);
afterAll(async () => {
  try {
    if (adminDatabase && database)
      await sql(
        adminDatabase,
        `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`
      );
  } finally {
    if (container) run("docker", ["stop", container]);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
const scenario = (id: number): void => {
  try {
    execFileSync(
      path.join(dir, "scenarios"),
      [`-test.run=^Test303_${id}$`, "-test.v"],
      { env: { ...process.env, TEST_DATABASE_URL: database }, encoding: "utf8" }
    );
  } catch (error: any) {
    throw new Error(String(error.stdout) + String(error.stderr));
  }
};
test("[303.1] exercises the generated HTTP handler", () => {
  scenario(1);
}, 30_000);
test("[303.2] exercises the generated HTTP handler", () => {
  scenario(2);
}, 30_000);
test("[303.3] exercises the generated HTTP handler", () => {
  scenario(3);
}, 30_000);
test("[303.4] exercises the generated HTTP handler", () => {
  scenario(4);
}, 30_000);
test("[303.5] exercises the generated HTTP handler", () => {
  scenario(5);
}, 30_000);
test("[303.6] exercises the generated HTTP handler", () => {
  scenario(6);
}, 30_000);
test("[303.7] exercises the generated HTTP handler", () => {
  scenario(7);
}, 30_000);
test("[303.8] exercises the generated HTTP handler", () => {
  scenario(8);
}, 30_000);
test("[303.9] exercises the generated HTTP handler", () => {
  scenario(9);
}, 30_000);
test("[303.10] exercises the generated HTTP handler", () => {
  scenario(10);
}, 30_000);
test("[303.11] exercises the generated HTTP handler", () => {
  scenario(11);
}, 30_000);
test("[303.12] exercises the generated HTTP handler", () => {
  scenario(12);
}, 30_000);
test("[303.13] exercises the generated HTTP handler", () => {
  scenario(13);
}, 30_000);
test("[303.14] exercises the generated HTTP handler", () => {
  scenario(14);
}, 30_000);
test("[303.15] exercises the generated HTTP handler", () => {
  scenario(15);
}, 30_000);
test("[303.16] rejects passing cases kept on the known-gap list", () => {
  const result = JSON.parse(
    run(
      "node",
      [
        "--input-type=module",
        "-e",
        "import {classify} from './scripts/postgrest-cases.mjs'; const cases=[{id:'filter-in-quoted',expected:{status:200}}], results=[{id:'filter-in-quoted',status:200}]; console.log(JSON.stringify([classify(cases,[{id:'filter-in-quoted',reason:'old'}],results),classify(cases,[],results)]))",
      ],
      root
    )
  );
  expect(result[0].unexpectedPasses[0].id).toBe("filter-in-quoted");
  expect(result[0].exitCode).toBe(1);
  expect(result[1].exitCode).toBe(0);
});
test("[303.17] exercises the generated HTTP handler", () => {
  scenario(17);
}, 30_000);
test("[303.18] exercises the generated HTTP handler", () => {
  scenario(18);
}, 30_000);
test("[303.19] exercises the generated HTTP handler", () => {
  scenario(19);
}, 30_000);
test("[303.20] exercises the generated HTTP handler", () => {
  scenario(20);
}, 30_000);
