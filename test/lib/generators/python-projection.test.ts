import { beforeAll, afterAll, expect, test } from "@jest/globals";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PythonGenerator } from "../../../src/lib/generators/python";
import type { Entity } from "../../../src/lib/types";
import gaps from "../../../scripts/postgrest-gaps.json";

let pkg: string;
const python = process.env.PYTHON || "python3";
const hasPythonLibs =
  spawnSync(python, ["-c", "import sqlalchemy, aiosqlite, fastapi, httpx"]).status === 0;
const runtimeTest = hasPythonLibs ? test : test.skip;
const driver = String.raw`
import asyncio, json, os, sys
from types import SimpleNamespace
from fastapi import Depends, FastAPI
from app.permissions import require_permission
from httpx import AsyncClient, ASGITransport
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
from app.models.gadget import Base, Gadget, Category, Note, Step, Tag
from app.routers.gadget import router
from app.database import get_db

async def main():
    engine = create_async_engine(os.environ.get("PYTHON_PROJECTION_DATABASE_URL", "sqlite+aiosqlite://"))
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
        await conn.run_sync(Base.metadata.create_all)
    session = async_sessionmaker(engine, expire_on_commit=False)
    async with session() as db:
        db.add(Gadget(id=1, name="Alpha", qty=3, orgId=10,
            category=Category(name="Tools"), tags=[Tag(name="Blue")],
            notes=[Note(name="first", steps=[Step(name="Open", orgId=10), Step(name="Other", orgId=20)])]))
        db.add_all([
            Gadget(id=2, name="Beta", orgId=30, category=Category(name="Zinc"), notes=[Note(name="other")]),
            Gadget(id=3, name="Gamma", orgId=30, category=Category(name="Ant"), notes=[Note(name="first"), Note(name="second")]),
            Gadget(id=4, name="Delta", orgId=30),
        ])
        await db.commit()
    async def get_session():
        async with session() as db:
            yield db
    app = FastAPI()
    app.include_router(router, prefix="/api", dependencies=[Depends(require_permission)])
    app.dependency_overrides[get_db] = get_session
    @app.middleware("http")
    async def caller(request, call_next):
        # Trusted authentication fixture, independent of client input.
        request.state.auth = SimpleNamespace(workspace_id=sys.argv[2], service_id=None, roles=json.loads(sys.argv[3]), permissions=[])
        return await call_next(request)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        results = []
        for url in json.loads(sys.argv[1]):
            for headers in ({}, {"X-Crud-Dialect": "postgrest"}):
                if sys.argv[4] == "true":
                    headers["Prefer"] = "count=exact"
                response = await client.get(url, headers=headers)
                results.append({"status":response.status_code,"body":response.json()})
                if "Prefer" in headers:
                    results[-1]["range"] = response.headers.get("content-range")
    print(json.dumps(results))
    await engine.dispose()
asyncio.run(main())
`;

beforeAll(async () => {
  if (!hasPythonLibs) return;
  pkg = fs.mkdtempSync(path.join(os.tmpdir(), "apso-projection-"));
  const generator = new PythonGenerator({ rootFolder: pkg, entities: [], relationshipMap: {}, apiType: "rest", language: "python" });
  const entity: Entity = { name: "Gadget", fields: [{ name: "name", type: "text" }, { name: "qty", type: "integer" }, { name: "orgId", type: "integer" }], scopeBy: "orgId" };
  const options = { entity, relationships: [], relationshipMap: {}, allEntities: [entity], apiType: "rest", auth: { provider: "jwt", jwt: { issuer: "https://issuer.example.com/", audience: "api" } } } as any;
  const files = [...await generator.generateQueryUtils([], "rest"), ...await generator.generateController(options), ...await generator.generateService(options)];
  for (const file of files) {
    const target = path.join(pkg, "app", file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content);
  }
  for (const dir of ["", "models", "schemas", "routers", "services", "utils"]) {
    fs.mkdirSync(path.join(pkg, "app", dir), { recursive: true });
    fs.writeFileSync(path.join(pkg, "app", dir, "__init__.py"), "");
  }
  fs.writeFileSync(path.join(pkg, "app/database.py"), "async def get_db():\n    yield None\n");
  const guards = await generator.generateGuards([
    entity, { name: "Note" }, { name: "Category", permissions: { read: ["reader"] } },
    { name: "Step", permissions: { read: ["reader"] } },
  ], options.auth, {
    Gadget: [{ name: "Category", type: "ManyToOne" }, { name: "Note", type: "OneToMany" }],
    Note: [{ name: "Step", type: "OneToMany" }],
  });
  fs.writeFileSync(path.join(pkg, "app/permissions.py"), guards.find(f => f.path === "permissions.py")!.content);
  fs.writeFileSync(path.join(pkg, "app/auth.py"), `from fastapi import Request
AuthContext = object
def require_auth(request: Request):
    return request.state.auth
def check_relation(*args):
    pass
def relation_conditions(auth, root, name, target):
    return [target.orgId == int(auth.workspace_id)] if (root, name) == ("Note", "steps") else []
`);
  fs.writeFileSync(path.join(pkg, "app/models/gadget.py"), `from sqlalchemy import Column, ForeignKey, Integer, Table, Text
from sqlalchemy.orm import declarative_base, relationship
Base = declarative_base()
links = Table("links", Base.metadata, Column("gadget", ForeignKey("gadget.id")), Column("tag", ForeignKey("tag.id")))
class Gadget(Base):
    __tablename__ = "gadget"
    id = Column(Integer, primary_key=True)
    name = Column(Text)
    qty = Column(Integer)
    orgId = Column(Integer)
    categoryId = Column(ForeignKey("category.id"))
    category = relationship("Category")
    notes = relationship("Note")
    tags = relationship("Tag", secondary=links)
class Category(Base):
    __tablename__ = "category"
    id = Column(Integer, primary_key=True)
    name = Column(Text)
class Tag(Base):
    __tablename__ = "tag"
    id = Column(Integer, primary_key=True)
    name = Column(Text)
class Note(Base):
    __tablename__ = "note"
    id = Column(Integer, primary_key=True)
    name = Column(Text)
    gadgetId = Column(ForeignKey("gadget.id"))
    steps = relationship("Step")
class Step(Base):
    __tablename__ = "step"
    id = Column(Integer, primary_key=True)
    name = Column(Text)
    orgId = Column(Integer)
    noteId = Column(ForeignKey("note.id"))
`);
  fs.writeFileSync(path.join(pkg, "app/schemas/gadget.py"), `from pydantic import BaseModel, ConfigDict\nclass Gadget(BaseModel):\n    model_config = ConfigDict(from_attributes=True)\n    id: int\n    name: str\n    qty: int\n    orgId: int\nGadgetCreate = GadgetReplace = GadgetUpdate = GadgetList = Gadget\n`);
  fs.writeFileSync(path.join(pkg, "driver.py"), driver);
});
afterAll(() => {
  if (pkg) fs.rmSync(pkg, { recursive: true, force: true });
});
function requests(urls: string[], tenant = "10", roles = ["reader"], exact = false): any[] {
  return JSON.parse(execFileSync(python, ["driver.py", JSON.stringify(urls), tenant, JSON.stringify(roles), String(exact)], { cwd: pkg, encoding: "utf8" }));
}
function selected(urls: string[], body: object): void {
  for (const r of requests(urls)) expect(r).toEqual({ status: 200, body });
}
runtimeTest("[400.1] list returns exactly selected columns in both header modes", () => {
  selected(["/api/gadgets?select=name,qty&order=id.asc"], [{ name: "Alpha", qty: 3 }]);
});
runtimeTest("[400.2] ID returns exactly selected columns in both header modes", () => {
  selected(["/api/gadgets/1?select=name,qty"], { name: "Alpha", qty: 3 });
});
runtimeTest("[400.3] aliases rename list and ID fields", () => {
  selected(["/api/gadgets?select=label:name,qty&order=id.asc"], [{ label: "Alpha", qty: 3 }]);
  selected(["/api/gadgets/1?select=label:name,qty"], { label: "Alpha", qty: 3 });
});
runtimeTest.each([["qty::text", "cast"], ["meta->color", "JSON"], ["meta->>color", "JSON"], ["qty.sum()", "aggregate"], ["count()", "aggregate"], ["total:qty.sum()", "aggregate"]])("[400.4] reject %s with a named %s error", (select, feature) => {
  for (const r of requests(["/api/gadgets?select=" + encodeURIComponent(select), "/api/gadgets/1?select=" + encodeURIComponent(select)])) {
    expect(r.status).toBe(400);
    expect(r.body.detail).toContain(feature);
  }
});
runtimeTest("[400.5] unknown scalar columns return named errors", () => {
  for (const r of requests(["/api/gadgets?select=missing_column", "/api/gadgets/1?select=missing_column"])) {
    expect(r.status).toBe(400);
    expect(r.body.detail).toContain("missing_column");
  }
});
runtimeTest("[400.6] missing projected records stay 404", () => {
  for (const r of requests(["/api/gadgets/999999?select=label:name"])) expect(r.status).toBe(404);
});
test("[400.7] fixed scalar conformance cases leave the Python known-gap list", () => {
  const fixed = new Set(["select-columns", "select-no-primary-key", "select-alias"]);
  expect(gaps.python.filter(({ id }: { id: string }) => fixed.has(id))).toEqual([]);
});
runtimeTest("[400.7] fixed scalar conformance cases pass", () => {
  selected(["/api/gadgets?select=id,name"], [{ id: 1, name: "Alpha" }]);
  selected(["/api/gadgets?select=name"], [{ name: "Alpha" }]);
  selected(["/api/gadgets?select=id,label:name"], [{ id: 1, label: "Alpha" }]);
});
runtimeTest("[400.8] projected ID retains tenant scope", () => {
  for (const r of requests(["/api/gadgets/1?select=label:name"], "20")) {
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toContain("Alpha");
  }
});

const reads = (query: string) => ["/api/gadgets?", "/api/gadgets/1?"].map(path => path + query);

runtimeTest("[401.1] project singular and collection relations without implicit keys", () => {
  selected(["/api/gadgets?select=name,category(name),notes(name),tags(name)"], [
    { name: "Alpha", category: { name: "Tools" }, notes: [{ name: "first" }], tags: [{ name: "Blue" }] },
  ]);
});
runtimeTest("[401.2] nested list and ID projections apply child scope and aliases", () => {
  const [list, one] = reads("select=name,notes(name,steps(label:name))");
  const row = { name: "Alpha", notes: [{ name: "first", steps: [{ label: "Open" }] }] };
  selected([list], [row]);
  selected([one], row);
  selected(["/api/gadgets/1?select=category(name)"], { category: { name: "Tools" } });
});
runtimeTest("[401.3] unknown relations fail even without matching records", () => {
  for (const r of requests(reads("select=notes(missing(*))"), "20")) {
    expect(r.status).toBe(400);
    expect(r.body.detail).toBe("'missing' cannot be embedded here. Embeddable relations: steps");
  }
});
runtimeTest("[401.4] name unsupported embed features on both routes", () => {
  const cases = [
    ["select=items:notes(name)", "alias"], ["select=...category(name)", "spread"],
    ["notes=is.null", "null"], ["notes=not.is.null", "null"], ["select=notes()", "empty"],
    ...["order", "limit", "offset"].map(key => ["select=notes(name)&notes." + key + "=1", key]),
  ];
  const results = requests(cases.flatMap(([query]) => reads(query)));
  results.forEach((r, i) => {
    expect(r.status).toBe(400);
    expect(r.body.detail.toLowerCase()).toContain(cases[Math.floor(i / 4)][1]);
  });
});
runtimeTest("[401.5] generated read rules apply at every level", () => {
  for (const r of requests([...reads("select=category(name)"), ...reads("select=notes(steps (name))")], "10", [])) {
    expect(r.status).toBe(403);
    expect(r.body.detail).toMatch(/(category|step):read/);
  }
});
test("[401] fixed embed cases leave the Python known-gap list", () => {
  const fixed = new Set(["embed-to-one", "embed-to-many", "embed-nested", "embed-many-to-many", "embed-by-id", "unsupported-embed-null"]);
  expect(gaps.python.filter(({ id }: { id: string }) => fixed.has(id))).toEqual([]);
});

runtimeTest("[402] inner filters parents before pagination and trims matching children", () => {
  const query = "select=name,notes!inner(name)&notes.name=eq.first";
  for (const r of requests(["/api/gadgets?" + query + "&order=id&limit=1"], "30", ["reader"], true)) {
    expect(r).toEqual({ status: 200, range: "0-0/1", body: [{ name: "Gamma", notes: [{ name: "first" }] }] });
  }
  for (const r of requests(["/api/gadgets/2?" + query], "30")) expect(r.status).toBe(404);
});
runtimeTest("[402] default embeds retain all parents and filter only children", () => {
  for (const r of requests(["/api/gadgets?select=name,notes(name)&notes.name=eq.first&order=id"], "30")) {
    expect(r).toEqual({ status: 200, body: [
      { name: "Beta", notes: [] }, { name: "Gamma", notes: [{ name: "first" }] }, { name: "Delta", notes: [] },
    ] });
  }
});
runtimeTest("[402] order by a to-one column keeps parents without a relation", () => {
  for (const r of requests(["/api/gadgets?select=name,category(name)&order=category(name).asc.nullslast,name.asc"], "30")) {
    expect(r).toEqual({ status: 200, body: [
      { name: "Gamma", category: { name: "Ant" } }, { name: "Beta", category: { name: "Zinc" } },
      { name: "Delta", category: null },
    ] });
  }
});
runtimeTest("[402] reject unfiltered inner, invalid columns and collection ordering", () => {
  for (const r of requests(reads("select=name,notes!inner(name)&name=eq.Alpha"))) {
    expect(r.status).toBe(400);
    expect(r.body.detail).toMatch(/!inner.*filter/i);
  }
  for (const r of requests(["/api/gadgets?select=notes(name)&order=notes(name)", "/api/gadgets?select=notes(name)&notes.bad=eq.x"])) {
    expect(r.status).toBe(400);
  }
});
runtimeTest("[402] relation reads require permission for inner filters and ordering", () => {
  for (const r of requests([...reads("select=category!inner(name)&category.name=eq.Tools"), "/api/gadgets?select=name&order=category(name)"], "10", [])) {
    expect(r.status).toBe(403);
    expect(r.body.detail).toContain("category:read");
  }
});
test("[402] fixed relation cases leave the Python known-gap list", () => {
  const fixed = new Set(["embed-filter", "embed-inner", "order-related"]);
  expect(gaps.python.filter(({ id }: { id: string }) => fixed.has(id))).toEqual([]);
});

runtimeTest("[402] nested inner matching observes the child tenant scope", () => {
  selected(["/api/gadgets?select=name,notes(steps!inner(name))&notes.steps.name=eq.Other"], [
    { name: "Alpha", notes: [] },
  ]);
});
