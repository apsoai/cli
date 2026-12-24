#!/usr/bin/env node
// Lifecycle helpers copied from auth-smoke.mjs. This runner never runs its auth suite.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  fixture,
  makeCases,
  orderCategory,
  seed,
  executeCases,
  classify,
} from "./postgrest-cases.mjs";

const language = process.argv[2];
if (!["typescript", "python", "go"].includes(language)) {
  console.error(
    "usage: node scripts/postgrest-smoke.mjs <typescript|python|go>"
  );
  process.exit(2);
}
const PG = (process.env.AUTH_SMOKE_DATABASE_URL || "").replace(/\/+$/, "");
if (!PG) {
  console.error("Set AUTH_SMOKE_DATABASE_URL");
  process.exit(2);
}
const TARBALLS = {
  "@apso/crud": "APSO_CRUD_TARBALL",
  "@apso/crud-core": "APSO_CRUD_CORE_TARBALL",
  "@apso/crud-request": "APSO_CRUD_REQUEST_TARBALL",
  "@apso/crud-typeorm": "APSO_CRUD_TYPEORM_TARBALL",
  "@apso/postgrest-request": "APSO_POSTGREST_REQUEST_TARBALL",
  "@apso/mcp": "APSO_MCP_TARBALL",
  "@apso/logging": "APSO_LOGGING_TARBALL",
};
const CLI = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "bin",
  "run"
);
const NEW_TEST_PROJECT = fileURLToPath(new URL("./new-test-project.mjs", import.meta.url));
const PYTHON = process.env.PYTHON || "python3";

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.status !== 0)
    throw new Error(
      `${cmd} ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`
    );
  return r.stdout;
}

const psql = (db, sql) =>
  sh("psql", [
    `${PG}/${db}`,
    "-q",
    "-v",
    "ON_ERROR_STOP=1",
    "-Atc",
    sql,
  ]).trim();

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, url, { headers = {}, body } = {}) {
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return {
    status: response.status,
    body: json,
    headers: Object.fromEntries(response.headers),
  };
}
function generate(project, schema) {
  const rcPath = path.join(project, ".apsorc");
  const rc = JSON.parse(fs.readFileSync(rcPath, "utf8"));
  // A leg's schema may set apiType (the Python GraphQL leg); every other leg is REST.
  Object.assign(rc, {
    version: 2,
    apiType: "rest",
    ...schema,
    auth: undefined,
  });
  fs.writeFileSync(rcPath, JSON.stringify(rc, null, 2));
  sh(CLI, ["schema", "validate"], { cwd: project });
  sh(CLI, ["generate", "--language", language, "--adopt"], { cwd: project });
  if (language === "typescript") {
    // APSO_*_TARBALL test unreleased builds of the libraries (npm pack output).
    // Each is also an override, so a copy another package depends on is the same build.
    const tarballs = Object.entries(TARBALLS).filter(
      ([, env]) => process.env[env]
    );
    const pkgPath = path.join(project, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (
      tarballs.some(
        ([name, env]) =>
          pkg.dependencies[name] !== `file:${path.resolve(process.env[env])}`
      )
    ) {
      pkg.overrides = { ...pkg.overrides };
      for (const [name, env] of tarballs) {
        const spec = `file:${path.resolve(process.env[env])}`;
        pkg.dependencies[name] = spec;
        pkg.overrides[name] = spec;
      }
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
      // The template's lockfile pins the published builds of these packages.
      const lockPath = path.join(project, "package-lock.json");
      if (fs.existsSync(lockPath)) {
        const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        for (const key of Object.keys(lock.packages ?? {}))
          if (key.includes("node_modules/@apso/")) delete lock.packages[key];
        fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
      }
      fs.rmSync(path.join(project, "node_modules", "@apso"), {
        recursive: true,
        force: true,
      });
    }
    sh("npm", ["install", "--no-audit", "--no-fund"], { cwd: project });
    sh("npm", ["run", "build"], { cwd: project });
  } else if (language === "go") {
    sh("go", ["mod", "tidy"], { cwd: project });
    const swag = path.join(sh("go", ["env", "GOPATH"]).trim(), "bin", "swag");
    if (!fs.existsSync(swag))
      sh("go", ["install", "github.com/swaggo/swag/cmd/swag@latest"]);
    sh(swag, ["init", "-g", "cmd/main.go", "-o", "docs"], { cwd: project });
    sh("go", ["build", "-o", "bin/server", "./cmd"], { cwd: project });
  } else {
    const py = path.join(project, ".venv", "bin", "python");
    if (!fs.existsSync(py))
      sh(PYTHON, ["-m", "venv", ".venv"], { cwd: project });
    sh(py, ["-m", "pip", "install", "--quiet", "-e", "."], { cwd: project });
  }
}

async function start(project, db, extra = {}, entry = "dist/main") {
  const port = await freePort();
  const u = new URL(`${PG}/${db}`);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !k.startsWith("APSO_") && k !== "AWS_LAMBDA_FUNCTION_NAME"
    )
  );
  let cmd;
  let args;
  if (language === "typescript") {
    Object.assign(env, {
      DATABASE_TYPE: "postgres",
      DATABASE_HOST: u.hostname,
      DATABASE_PORT: u.port || "5432",
      DATABASE_USERNAME: decodeURIComponent(u.username),
      DATABASE_PASSWORD: decodeURIComponent(u.password),
      DATABASE_NAME: db,
      DATABASE_SCHEMA: "public",
      DATABASE_SYNC: "true",
      DATABASE_LOGGING: "false",
      APP_PORT: String(port),
      // The public URL of the MCP endpoint; tokens issued for it are accepted.
      MCP_RESOURCE_URL: `http://127.0.0.1:${port}/mcp`,
    });
    [cmd, args] = [process.execPath, [entry]];
  } else if (language === "go") {
    Object.assign(env, {
      DATABASE_URL: `${PG}/${db}?sslmode=disable`,
      DATABASE_SYNC: "true",
      PORT: String(port),
      GIN_MODE: "release",
      MCP_RESOURCE_URL: `http://127.0.0.1:${port}/mcp`,
    });
    [cmd, args] = [path.join(project, "bin", "server"), []];
  } else {
    Object.assign(env, {
      DATABASE_URL: `${PG.replace(
        /^postgres(ql)?:/,
        "postgresql+asyncpg:"
      )}/${db}`,
      DATABASE_SYNC: "true",
      PORT: String(port),
      MCP_RESOURCE_URL: `http://127.0.0.1:${port}/mcp`,
    });
    [cmd, args] = [
      path.join(project, ".venv", "bin", "python"),
      [
        "-m",
        "uvicorn",
        "app.main:app",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ],
    ];
  }
  const child = spawn(cmd, args, { cwd: project, env: { ...env, ...extra } });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i += 1) {
    if (
      (await call("GET", `${base}/health`).catch(() => ({ status: 0 })))
        .status === 200
    )
      return { base, child, log: () => log };
    if (child.exitCode !== null) break;
    await sleep(500);
  }
  child.kill();
  throw new Error(`service did not start:\n${log.slice(-3000)}`);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-read-"));
const db = "read_" + crypto.randomBytes(8).toString("hex");
let server,
  created = false;
const route = (name) =>
  language === "typescript" ? "/" + name : "/api/" + name.toLowerCase();
try {
  psql("postgres", 'CREATE DATABASE "' + db + '"');
  created = true;
  sh(
    process.execPath,
    [NEW_TEST_PROJECT, "--name", "readapp", "--language", language],
    { cwd: dir }
  );
  const project = path.join(dir, "readapp");
  generate(project, fixture);
  // The key is inherited only in process memory, never persisted.
  const key = crypto.randomBytes(32).toString("hex");
  server = await start(project, db, { APSO_API_KEY: key });
  const headers = { "x-api-key": key, "X-Crud-Dialect": "postgrest" };
  const create = async (name, body) => {
    const result = await call("POST", server.base + route(name), {
      headers,
      body,
    });
    if (![200, 201].includes(result.status) || !result.body?.id)
      throw new Error("seed " + name + ": " + JSON.stringify(result));
    return result.body;
  };
  const category = await create("Categories", { name: "Tools" });
  const earlierCategory = await create("Categories", { name: orderCategory.name });
  const red = await create("Tags", { name: "red" }),
    blue = await create("Tags", { name: "blue" });
  const gadgets = [];
  for (const [index, row] of seed.entries())
    gadgets.push(
      await create("Gadgets", {
        ...row,
        ...(language === "go" ? { released: row.released + "T00:00:00Z" } : {}),
        categoryId: index === orderCategory.gadgetIndex ? earlierCategory.id : category.id,
      })
    );
  const first = await create("Notes", {
    name: "first",
    gadgetId: gadgets[0].id,
  });
  await create("Notes", { name: "second", gadgetId: gadgets[0].id });
  await create("Steps", { name: "detail", noteId: first.id });
  // Use SQL for the junction because REST writes expose language-specific shapes.
  // Discover its generated name and columns from Postgres, never assume a join-table naming convention.
  const junctions = JSON.parse(
    psql(
      db,
      `SELECT coalesce(json_agg(x),'[]') FROM (SELECT table_name, array_agg(column_name ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema='public' AND table_name ILIKE '%gadget%tag%' GROUP BY table_name) x`
    )
  );
  if (junctions.length !== 1)
    throw new Error(
      "seed: expected one gadget/tag junction: " + JSON.stringify(junctions)
    );
  const j = junctions[0],
    gcol = j.cols.find((c) => /gadget/i.test(c)),
    tcol = j.cols.find((c) => /tag/i.test(c));
  if (!gcol || !tcol) throw new Error("seed: junction columns missing");
  const quote = (s) => '"' + s.replaceAll('"', '""') + '"';
  psql(
    db,
    `INSERT INTO ${quote(j.table_name)} (${quote(gcol)},${quote(
      tcol
    )}) VALUES (${Number(gadgets[0].id)},${Number(red.id)}),(${Number(
      gadgets[0].id
    )},${Number(blue.id)})`
  );
  const registry = makeCases(
    gadgets.map((g) => g.id),
    category.id,
    earlierCategory.id
  );
  const results = await executeCases(registry, (c) =>
    call(
      "GET",
      server.base +
        route("Gadgets") +
        (c.path || "") +
        "?" +
        new URLSearchParams(c.query),
      { headers: { ...headers, ...c.headers } }
    )
  );
  const gaps = JSON.parse(
    fs.readFileSync(new URL("./postgrest-gaps.json", import.meta.url), "utf8")
  )[language];
  const report = classify(registry, gaps, results);
  for (const c of registry)
    console.log(
      language +
        " " +
        c.id +
        " " +
        (report.knownGaps.some((g) => g.id === c.id)
          ? "known gap"
          : report.unexpectedFailures.some((g) => g.id === c.id)
          ? "unexpected failure"
          : report.unexpectedPasses.some((g) => g.id === c.id)
          ? "unexpected pass"
          : "pass")
    );
  for (const r of [
    ...report.knownGaps,
    ...report.unexpectedFailures,
    ...report.unexpectedPasses,
  ])
    console.log(JSON.stringify({ language, ...r }));
  console.log(JSON.stringify({ language, ...report }));
  process.exitCode = report.exitCode;
} catch (error) {
  console.error("infrastructure/startup/seed failure: " + String(error));
  process.exitCode = 1;
} finally {
  if (server) {
    server.child.kill();
    await Promise.race([
      new Promise((r) => server.child.once("exit", r)),
      sleep(3000),
    ]);
    if (server.child.exitCode === null) server.child.kill("SIGKILL");
  }
  if (created) psql("postgres", 'DROP DATABASE "' + db + '" WITH (FORCE)');
  fs.rmSync(dir, { recursive: true, force: true });
}
