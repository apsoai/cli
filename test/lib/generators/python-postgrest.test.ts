import { expect, describe, test, beforeAll, afterAll } from "@jest/globals";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { Entity } from "../../../src/lib/types";

// apsoai/cli#301: a generated Python service answers PostgREST filters and
// Content-Range counts the way a TypeScript service does. Each test is named
// with its scenario ID in features/301.feature. The HTTP scenarios run as #300
// conformance cases against a running service; here each test checks the
// generated code, and when python3 can import sqlalchemy and starlette it also
// runs the rendered query.py on the scenario's query and checks the SQL.

const generator = new PythonGenerator({
  rootFolder: "/tmp/python-test-output",
  entities: [],
  relationshipMap: {},
  apiType: "rest",
  language: "python",
});
const gadget: Entity = { name: "Gadget", fields: [{ name: "name", type: "text" }] };
const entityOptions = { entity: gadget, relationships: [], relationshipMap: {}, allEntities: [gadget], apiType: "rest" };

let query = "";
let router = "";
let service = "";
let pkg = "";
let python: string | undefined;

// A Gadget model like #300's fixture, a tenant column for the scope, and a
// command line that runs one check against the rendered query.py.
const DRIVER = String.raw`
import asyncio, json, sys
from datetime import date, datetime
from decimal import Decimal
from sqlalchemy import Boolean, Column, Date, DateTime, Float, Integer, JSON, Numeric, Text
from sqlalchemy.dialects import postgresql
from sqlalchemy.orm import declarative_base
from starlette.datastructures import QueryParams
from app.utils.query import (QueryBuilder, QueryParseError, parse_query_params,
    postgrest_list_headers, prefers_exact_count)

Base = declarative_base()

class Gadget(Base):
    __tablename__ = "gadget"
    id = Column(Integer, primary_key=True)
    orgId = Column(Integer)
    name = Column(Text)
    sku = Column(Text, nullable=True)
    qty = Column(Integer)
    precise = Column(Numeric(38, 18))
    measurement = Column(Float)
    page = Column(Integer)
    active = Column(Boolean)
    released = Column(Date, nullable=True)
    meta = Column(JSON, nullable=True)
    createdAt = Column(DateTime(timezone=True))
    updatedAt = Column(DateTime())

def plain(v):
    if isinstance(v, (date, datetime)):
        return {"type": type(v).__name__, "iso": v.isoformat()}
    if isinstance(v, Decimal):
        return {"type": "Decimal", "value": str(v)}
    if isinstance(v, (list, tuple)):
        return [plain(x) for x in v]
    return v

def sql(stmt):
    c = stmt.compile(dialect=postgresql.dialect())
    return {"sql": " ".join(str(c).split()), "params": {k: plain(v) for k, v in c.params.items()}}

class FakeResult:
    def scalar(self):
        return 7

class FakeDb:
    def __init__(self):
        self.statements = []
    async def execute(self, stmt):
        self.statements.append(stmt)
        return FakeResult()

def main():
    cmd = json.loads(sys.argv[1])
    try:
        if cmd["kind"] == "where":
            opts = parse_query_params(QueryParams(cmd["qs"]), "postgrest")
            qb = QueryBuilder(Gadget, None, scope=[Gadget.orgId == 42])
            out = sql(qb._base_query(opts))
            out["filters"] = [{"field": f.field, "operator": f.operator, "value": f.value} for f in opts.filters]
        elif cmd["kind"] == "count":
            opts = parse_query_params(QueryParams(cmd["qs"]), "postgrest")
            db = FakeDb()
            qb = QueryBuilder(Gadget, db, scope=[Gadget.orgId == 42])
            total = asyncio.run(qb.count_many_list(opts))
            out = sql(db.statements[0])
            out["total"] = total
            out["rows"] = sql(qb._base_query(opts))
        elif cmd["kind"] == "parse":
            opts = parse_query_params(QueryParams(cmd["qs"]), cmd.get("header"))
            out = {"filters": [[item.field, item.operator, item.value] for item in opts.filters],
                   "groups": len(opts.groups)}
        elif cmd["kind"] == "headers":
            counted = prefers_exact_count(cmd["prefer"])
            status, headers = postgrest_list_headers(cmd["offset"], cmd["rows"], cmd["total"] if counted else None, counted)
            out = {"counted": counted, "status": status, "headers": headers}
        print(json.dumps(out))
    except QueryParseError as exc:
        print(json.dumps({"error": str(exc)}))

main()
`;

function run(cmd: object): any {
  const out = execFileSync(python!, ["driver.py", JSON.stringify(cmd)], { cwd: pkg, encoding: "utf8" });
  return JSON.parse(out);
}
const where = (qs: string) => run({ kind: "where", qs });
// The WHERE clause of a compiled statement, without its ORDER BY.
const whereOf = (s: string) => s.slice(s.indexOf(" WHERE ")).replace(/ ORDER BY .*$/, "");
// The behavior half of a test runs only where python3 has the template's libraries.
const behavior = (name: string, fn: () => void) =>
  test(name, () => {
    if (!python) return;
    fn();
  });

beforeAll(async () => {
  const files = await generator.generateQueryUtils([], "rest");
  query = files.find((f) => f.path === "utils/query.py")!.content;
  const [routerFile] = await generator.generateController(entityOptions as any);
  const [serviceFile] = await generator.generateService(entityOptions as any);
  router = routerFile.content;
  service = serviceFile.content;

  const probe = spawnSync("python3", ["-c", "import sqlalchemy, starlette"], { encoding: "utf8" });
  if (probe.status !== 0) return;
  python = "python3";
  pkg = fs.mkdtempSync(path.join(os.tmpdir(), "apso-py-postgrest-"));
  fs.mkdirSync(path.join(pkg, "app", "utils"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "app", "__init__.py"), "");
  fs.writeFileSync(path.join(pkg, "app", "utils", "__init__.py"), "");
  fs.writeFileSync(path.join(pkg, "app", "utils", "query.py"), query);
  fs.writeFileSync(
    path.join(pkg, "app", "auth.py"),
    "def check_relation(*args):\n    return None\n\n\ndef relation_conditions(*args):\n    return []\n"
  );
  fs.writeFileSync(path.join(pkg, "driver.py"), DRIVER);
});

afterAll(() => {
  if (pkg) fs.rmSync(pkg, { recursive: true, force: true });
});

describe("Content-Range and Prefer: count=exact", () => {
  test("[301.1] the router counts when Prefer asks for count=exact and answers 206 for a partial page", () => {
    expect(router).toContain('request.headers.getlist("prefer")');
    expect(router).toContain("await service.count_many_list(options)");
    expect(router).toContain("postgrest_list_headers(");
    expect(service).toContain("async def count_many_list(self, options: QueryOptions) -> int:");
    expect(service).toContain('return await self._qb("find").count_many_list(options)');
    if (!python) return;
    const r = run({ kind: "headers", prefer: ["return=minimal, Count=Exact"], offset: 0, rows: 2, total: 7 });
    expect(r.counted).toBe(true);
    expect(r.status).toBe(206);
    expect(r.headers["Content-Range"]).toBe("0-1/7");
    expect(r.headers["Preference-Applied"]).toBe("count=exact");
  });

  test("[301.2] Content-Range has an unknown total when no count is asked for", () => {
    expect(query).toContain('"Range-Unit": "items"');
    expect(query).toContain('"Access-Control-Expose-Headers": "Content-Range, Preference-Applied"');
    if (!python) return;
    const r = run({ kind: "headers", prefer: [], offset: 2, rows: 2, total: 7 });
    expect(r.counted).toBe(false);
    expect(r.status).toBe(200);
    expect(r.headers["Content-Range"]).toBe("2-3/*");
    expect(r.headers["Range-Unit"]).toBe("items");
    expect(r.headers["Access-Control-Expose-Headers"]).toContain("Content-Range");
    expect(r.headers).not.toHaveProperty("Preference-Applied");
  });

  behavior("[301.3] an empty page past the end reports */<total> with 200", () => {
    const r = run({ kind: "headers", prefer: ["count=exact"], offset: 50, rows: 0, total: 7 });
    expect(r.status).toBe(200);
    expect(r.headers["Content-Range"]).toBe("*/7");
  });

  test("[301.14] the count uses the tenant scope, the filters and the groups of the rows", () => {
    expect(query).toContain("async def count_many_list(self, options: QueryOptions) -> int:");
    if (!python) return;
    const r = run({ kind: "count", qs: "active=is.true&or=" + encodeURIComponent("(qty.lt.5,qty.gt.20)") });
    expect(r.total).toBe(7);
    expect(r.sql).toMatch(/^SELECT count\(\*\) AS count_1 FROM gadget WHERE/);
    expect(whereOf(r.sql)).toBe(whereOf(r.rows.sql));
    expect(r.sql).toContain("gadget.\"orgId\" = ");
    expect(r.sql).toContain("gadget.active = ");
    expect(r.sql).toMatch(/gadget\.qty < .* OR gadget\.qty > /);
  });

  test("[301.15] a counted empty result is */0", () => {
    expect(query).toContain("def postgrest_list_headers(");
    if (!python) return;
    const r = run({ kind: "headers", prefer: ["count=exact"], offset: 0, rows: 0, total: 0 });
    expect(r.status).toBe(200);
    expect(r.headers["Content-Range"]).toBe("*/0");
  });
});

describe("filters", () => {
  behavior("binds decimal filters exactly and keeps floating-point filters as floats", () => {
    const precise = "9007199254740993.123456789012345678";
    const upper = "9007199254740993.123456789012345679";
    const range = where(`precise=gte.${precise}&precise=lt.${upper}&measurement=eq.1.25`);
    expect(range.params.precise_1).toEqual({ type: "Decimal", value: precise });
    expect(range.params.precise_2).toEqual({ type: "Decimal", value: upper });
    expect(range.params.measurement_1).toBe(1.25);

    const list = where(`precise=in.(${precise},${upper})`);
    expect(list.params.precise_1).toEqual([
      { type: "Decimal", value: precise },
      { type: "Decimal", value: upper },
    ]);
  });

  test("[301.4] in.() keeps a quoted value that holds a comma as one value", () => {
    expect(query).toContain("def _parse_in_list(rest: str) -> List[str]:");
    if (!python) return;
    const r = where("name=in." + encodeURIComponent('("Delta, comma",Zeta)') + "&order=name.asc");
    expect(r.filters).toEqual([{ field: "name", operator: "$in", value: ["Delta, comma", "Zeta"] }]);
    expect(r.sql).toContain("gadget.name IN (__[POSTCOMPILE_name_1])");
    expect(r.params.name_1).toEqual(["Delta, comma", "Zeta"]);
    // A list on an integer column still compares typed values.
    expect(where("qty=in." + encodeURIComponent("(1,5)")).params.qty_1).toEqual([1, 5]);
    expect(where("released=in." + encodeURIComponent("(2024-01-01,2024-02-01)")).params.released_1).toEqual([
      { type: "date", iso: "2024-01-01" },
      { type: "date", iso: "2024-02-01" },
    ]);
  });

  test("[301.5] gte on a date column compares a date", () => {
    expect(query).toContain("date.fromisoformat(");
    if (!python) return;
    const r = where("released=gte.2024-01-01");
    expect(r.sql).toContain("gadget.released >= %(released_1)s");
    expect(r.params.released_1).toEqual({ type: "date", iso: "2024-01-01" });
  });

  test("[301.16] a timestamptz column takes an ISO time that ends in Z", () => {
    expect(query).toContain("datetime.fromisoformat(");
    if (!python) return;
    const r = where("createdAt=lt.2999-01-01T00:00:00Z");
    expect(r.error).toBeUndefined();
    expect(r.params.createdAt_1).toEqual({ type: "datetime", iso: "2999-01-01T00:00:00+00:00" });
    // A column without a time zone gets naive UTC; asyncpg refuses an aware value there.
    expect(where("updatedAt=lt.2024-01-01T05:00:00%2B05:00").params.updatedAt_1).toEqual({
      type: "datetime",
      iso: "2024-01-01T00:00:00",
    });
    // A timestamptz value with no offset is taken as UTC.
    expect(where("createdAt=gt.2024-01-01T00:00:00").params.createdAt_1).toEqual({
      type: "datetime",
      iso: "2024-01-01T00:00:00+00:00",
    });
  });

  behavior("[301.17] not.is.null on a date column does not parse a date", () => {
    const r = where("released=not.is.null");
    expect(r.error).toBeUndefined();
    expect(r.sql).toContain("gadget.released IS NOT NULL");
  });

  test("[301.6] a date comparison whose value is not a date is a 400 that names the column", () => {
    expect(query).toContain("Invalid date '{value}' for '{name}'");
    if (!python) return;
    expect(where("released=gte.yesterday").error).toBe("Invalid date 'yesterday' for 'released'");
    expect(where("released=eq.2024-01-01T10:00:00").error).toContain("released");
  });

  test("[301.7] is.not_null keeps only rows with a value", () => {
    expect(query).toContain('if lit == "not_null":');
    if (!python) return;
    expect(where("sku=is.not_null").sql).toContain("gadget.sku IS NOT NULL");
    expect(where("sku=not.is.not_null").sql).toContain("gadget.sku IS NULL");
  });

  test.each([
    ["gt", "<="],
    ["gte", "<"],
    ["lt", ">="],
    ["lte", ">"],
  ])("[301.8] not.%s compares with %s", (op, sql) => {
    expect(query).toContain('"' + op + '": "$' + ({ gt: "lte", gte: "lt", lt: "gte", lte: "gt" } as any)[op] + '"');
    if (!python) return;
    const r = where("qty=not." + op + ".10");
    expect(r.sql).toContain("gadget.qty " + sql + " %(qty_1)s");
    expect(r.params.qty_1).toBe(10);
  });

  behavior("[301.9] a negated condition inside an and group", () => {
    const r = where("and=" + encodeURIComponent("(qty.not.gte.5,active.is.true)"));
    expect(r.sql).toMatch(/gadget\.qty < %\(qty_1\)s(?:::INTEGER)? AND gadget\.active = /);
    expect(r.params.qty_1).toBe(5);
  });

  test("[301.10] a quoted value with a comma inside an or group", () => {
    expect(query).toContain("in_group: bool = False");
    if (!python) return;
    const r = where("or=" + encodeURIComponent('(name.eq."Delta, comma",qty.eq.1)'));
    expect(r.error).toBeUndefined();
    expect(r.sql).toMatch(/gadget\.name = %\(name_1\)s(?:::VARCHAR)? OR gadget\.qty = %\(qty_1\)s/);
    expect(r.params.name_1).toBe("Delta, comma");
    expect(r.params.qty_1).toBe(1);
  });
});

describe("unsupported operators", () => {
  test("[301.11] match is refused with a 400 that names it", () => {
    expect(query).toContain('"match"');
    if (!python) return;
    expect(where("name=" + encodeURIComponent("match.^[AB]")).error).toContain("'match'");
  });

  test.each([
    ["name=imatch.^a", "imatch"],
    ["sku=isdistinct.A-1", "isdistinct"],
    ["name=fts(english).gears", "fts"],
    ['meta=cs.{"color":"red"}', "cs"],
    ['meta=cd.{"color":"red"}', "cd"],
    ["qty=ov.{1,2}", "ov"],
    ["qty=sl.(1,2)", "sl"],
    ["name=like(any).{Alpha*,Beta*}", "like(any)"],
    ["not.and=(qty.gte.5,qty.lte.20)", "not.and"],
    ["not.or=(qty.gte.5,qty.lte.20)", "not.or"],
  ])("[301.12] %s is refused with a 400 that names %s", (q, name) => {
    expect(query).toContain("Negated groups (not.and, not.or) are not supported");
    if (!python) return;
    const eq = q.indexOf("=");
    const r = where(q.slice(0, eq) + "=" + encodeURIComponent(q.slice(eq + 1)));
    expect(r.error).toBeDefined();
    expect(r.error).toContain(name);
  });
});

// [301.13] reads #300's conformance module: its case list, judge and known-gap
// lists. Until #300 is merged that module does not exist and the test shows as
// skipped, so the gap stays visible in the jest summary.
const CONFORMANCE = path.join(__dirname, "../../../src/lib/conformance/postgrest");
const hasConformance = ["index.ts", "index.js"].some((f) => fs.existsSync(path.join(CONFORMANCE, f)));
// The #300 cases this change fixes for Python.
const PYTHON_FIXED = ["filter-in-quoted", "filter-not-gt", "content-range-no-count", "content-range-count-exact"];

describe("conformance known-gap list", () => {
  (hasConformance ? test : test.skip)(
    "[301.13] the conformance run fails while a fixed case stays on the Python known-gap list",
    () => {
      const conformance = require(CONFORMANCE);
      const cases: any[] = conformance.CASES;
      const ids = new Set(cases.map((c) => c.id));
      for (const id of PYTHON_FIXED) expect(ids.has(id)).toBe(true);

      // Every case fixed here is off the Python list.
      const listed = conformance.KNOWN_GAPS.python.map((g: { id: string }) => g.id);
      expect(listed.filter((id: string) => PYTHON_FIXED.includes(id))).toEqual([]);

      // A run where every case passes fails while [301.4]'s case is still listed, and names it.
      const results = cases.map((c) => ({ id: c.id, status: c.expect.status, headers: { ...c.expect.headers }, body: c.expect.rows }));
      const stale = conformance.judge("python", cases, results, [{ id: "filter-in-quoted", status: 200 }]);
      expect(stale.passed).toBe(false);
      expect(stale.problems.join("\n")).toContain("filter-in-quoted passes for python");

      // With the fixed cases removed, the same run passes.
      expect(conformance.judge("python", cases, results, []).passed).toBe(true);
    }
  );
});

// apsoai/cli#323: follow-ups from #301. Each test is named with its scenario ID
// in features/323.feature. A 400 is where(qs).error equal to the message the
// router returns as the 400 detail; a 200 is error undefined.
// Each "+" in a query value is sent as %2B, since a raw "+" decodes to a space.
const enc = (q: string) => {
  const eq = q.indexOf("=");
  return q.slice(0, eq) + "=" + encodeURIComponent(q.slice(eq + 1));
};

describe("bad timestamps and operator modifiers (#323)", () => {
  test.each([
    ["updatedAt", "0001-01-01T00:00:00%2B01:00", "0001-01-01T00:00:00+01:00"],
    ["updatedAt", "9999-12-31T23:59:59-01:00", "9999-12-31T23:59:59-01:00"],
    ["createdAt", "0001-01-01T00:00:00%2B01:00", "0001-01-01T00:00:00+01:00"],
    ["createdAt", "9999-12-31T23:59:59-01:00", "9999-12-31T23:59:59-01:00"],
  ])("[323.1] %s=lt.%s overflows on UTC normalization and is a 400 that names the column", (column, value, decoded) => {
    expect(query).toContain("except (ValueError, OverflowError):");
    if (!python) return;
    expect(where(column + "=lt." + value).error).toBe(`Invalid date '${decoded}' for '${column}'`);
  });

  test("[323.2] a date-only value with a trailing Z on a DateTime column is a 400", () => {
    if (!python) return;
    expect(where("createdAt=lt.2024-01-01Z").error).toBe("Invalid date '2024-01-01Z' for 'createdAt'");
  });

  test("[323.9] a date-only value with an offset on a DateTime column is a 400", () => {
    if (!python) return;
    expect(where("updatedAt=lt.2024-01-01%2B05:00").error).toBe("Invalid date '2024-01-01+05:00' for 'updatedAt'");
  });

  test("[323.3] the 400 names the full operator token when its modifier holds a period", () => {
    if (!python) return;
    expect(where(enc("name=like(a.b).x")).error).toBe("PostgREST operator 'like(a.b)' is not supported for 'name'.");
  });

  test("[323.6] the 400 names the full operator token after not. when its modifier holds a period", () => {
    if (!python) return;
    expect(where(enc("name=not.like(a.b).x")).error).toBe(
      "PostgREST operator 'like(a.b)' is not supported for 'name'."
    );
  });

  test.each([
    ["name=like(a.b", "PostgREST operator 'like(a' is not supported for 'name'."],
    ["name=like(a.b)", "Invalid filter for 'name': expected op.value"],
    ["name=like(a.b)foo.bar", "Invalid filter for 'name': expected op.value"],
  ])("[323.7] a malformed operator modifier %s is a 400: %s", (q, message) => {
    expect(query).toContain("def _pg_op_end(spec: str) -> int:");
    if (!python) return;
    expect(where(enc(q)).error).toBe(message);
  });

  test("[323.4] a full timestamp with a trailing Z on a DateTime column is accepted", () => {
    if (!python) return;
    const r = where("createdAt=lt.2999-01-01T00:00:00Z");
    expect(r.error).toBeUndefined();
    expect(r.params.createdAt_1).toEqual({ type: "datetime", iso: "2999-01-01T00:00:00+00:00" });
  });

  test("[323.11] a full timestamp with a lowercase t and z on a DateTime column is accepted", () => {
    if (!python) return;
    const r = where("createdAt=lt.2024-01-01t00:00:00z");
    expect(r.error).toBeUndefined();
    expect(r.params.createdAt_1).toEqual({ type: "datetime", iso: "2024-01-01T00:00:00+00:00" });
  });

  behavior("[337.1] a basic ISO timestamp on a DateTime column is accepted on Python 3.11 and later", () => {
    const version = spawnSync("python3", ["-c", "import sys; sys.exit(sys.version_info < (3, 11))"]);
    if (version.status !== 0) return;
    const r = where("createdAt=lt.20240101T050000%2B0500");
    expect(r.error).toBeUndefined();
    expect(r.params.createdAt_1).toEqual({ type: "datetime", iso: "2024-01-01T00:00:00+00:00" });
  });

  test("[323.5] an offset timestamp inside the supported range on a column with no time zone is accepted", () => {
    if (!python) return;
    const r = where("updatedAt=lt.2024-01-01T05:00:00%2B05:00");
    expect(r.error).toBeUndefined();
    expect(r.params.updatedAt_1).toEqual({ type: "datetime", iso: "2024-01-01T00:00:00" });
  });

  test("[323.8] an offset timestamp on a timestamptz column is converted to UTC", () => {
    if (!python) return;
    const r = where("createdAt=lt.2024-01-01T05:00:00%2B05:00");
    expect(r.error).toBeUndefined();
    expect(r.params.createdAt_1).toEqual({ type: "datetime", iso: "2024-01-01T00:00:00+00:00" });
  });
});


const parse = (qs: string, header?: string) => run({ kind: "parse", qs, header });

describe("PostgREST-only input", () => {
  const legacy = [
    ["fields", "id", "select, for example select=id,name"],
    ["filter", "name||$eq||Alpha", "a column filter, for example age=gt.30 in place of filter=age||$gt||30"],
    ["or", "name||$eq||Alpha", "or=(...), for example or=(age.lt.18,age.gt.65)"],
    ["join", "organization", "an embed in select, for example select=*,posts(title) in place of join=posts||title"],
    ["sort", "id,DESC", "order, for example order=age.desc in place of sort=age,DESC"],
    ["s", "{}", "column filters with or=(...) and and=(...) groups, for example or=(age.lt.18,and(age.gte.65,active.is.true))"],
    ["per_page", "1000", "limit"],
    ["page", "1", "limit and offset, where offset = (page - 1) * limit"],
    ["cache", "0", "nothing. PostgREST has no cache parameter, remove it"],
  ];
  behavior("[325.2] name each legacy parameter and give its PostgREST equivalent", () => {
    for (const [key, value, equivalent] of legacy) {
      const qs = new URLSearchParams({ [key]: value }).toString();
      expect(parse(qs).error).toBe(
        `The '${key}' query parameter is nestjsx syntax, and this route accepts the PostgREST query syntax only. Use ${equivalent}.`
      );
    }
  });
  behavior("[325.3] refuse the nestjsx header before the query", () => {
    expect(parse("page=eq.1", " NestJSX ").error).toBe(
      "X-Crud-Dialect 'nestjsx' is not accepted here. This route accepts the postgrest query syntax only."
    );
    expect(parse("", "other").error).toContain("Invalid X-Crud-Dialect header");
  });
  behavior("[325.5] refuse legacy array syntax and repeated keys in either order", () => {
    const queries = [
      ["filter[]=name||$eq||Alpha", "filter"],
      ["filter[]=eq.Alpha", "filter"],
      ["filter=eq.Alpha&filter=name||$eq||Alpha", "filter"],
      ["or=(name.eq.Alpha)&or=name||$eq||Alpha", "or"],
      ["or=name||$eq||Alpha&or=(name.eq.Alpha)", "or"],
    ];
    for (const [qs, key] of queries) {
      expect(parse(qs).error).toContain(`The '${key}' query parameter is nestjsx syntax`);
    }
  });
  behavior("[325.10] accept a column named page and PostgREST logical groups", () => {
    const qs = "page=eq.1&or=(name.eq.Alpha,name.eq.Beta)";
    expect(parse(qs)).toEqual({ filters: [["page", "$eq", "1"]], groups: 1 });
    expect(parse(qs, " PostgREST ")).toEqual(parse(qs));
    expect(where("page=eq.1").params).toHaveProperty("page_1", 1);
  });
});
