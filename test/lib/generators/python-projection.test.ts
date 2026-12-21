import { beforeAll, afterAll, expect, test } from "@jest/globals";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PythonGenerator } from "../../../src/lib/generators/python";

let pkg: string;
const python = process.env.PYTHON || "python3";
const driver = String.raw`
import asyncio, json, os, sys
from types import SimpleNamespace
from fastapi import FastAPI
from httpx import AsyncClient, ASGITransport
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
from app.models.gadget import Base, Gadget
from app.routers.gadget import router
from app.database import get_db

async def main():
    engine = create_async_engine(os.environ.get("PYTHON_PROJECTION_DATABASE_URL", "sqlite+aiosqlite://"))
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
        await conn.run_sync(Base.metadata.create_all)
    session = async_sessionmaker(engine, expire_on_commit=False)
    async with session() as db:
        db.add(Gadget(id=1, name="Alpha", qty=3, orgId=10))
        await db.commit()
    async def get_session():
        async with session() as db:
            yield db
    app = FastAPI()
    app.include_router(router, prefix="/api")
    app.dependency_overrides[get_db] = get_session
    @app.middleware("http")
    async def caller(request, call_next):
        # Trusted authentication fixture, independent of client input.
        request.state.auth = SimpleNamespace(workspace_id=sys.argv[2], service_id=None, roles=[])
        return await call_next(request)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        results = []
        for url in json.loads(sys.argv[1]):
            for headers in ({}, {"X-Crud-Dialect": "postgrest"}):
                response = await client.get(url, headers=headers)
                results.append({"status":response.status_code,"body":response.json()})
    print(json.dumps(results))
    await engine.dispose()
asyncio.run(main())
`;

beforeAll(async () => {
  execFileSync(python, ["-c", "import sqlalchemy, aiosqlite, fastapi, httpx"]);
  pkg = fs.mkdtempSync(path.join(os.tmpdir(), "apso-projection-"));
  const generator = new PythonGenerator({ rootFolder: pkg, entities: [], relationshipMap: {}, apiType: "rest", language: "python" });
  const entity = { name: "Gadget", fields: [{ name: "name", type: "text" }, { name: "qty", type: "integer" }, { name: "orgId", type: "integer" }], scopeBy: "orgId" };
  const options = { entity, relationships: [], relationshipMap: {}, allEntities: [entity], apiType: "rest", auth: { provider: "jwt" } } as any;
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
  fs.writeFileSync(path.join(pkg, "app/auth.py"), "def check_relation(*args):\n    return None\ndef relation_conditions(*args):\n    return []\n");
  fs.writeFileSync(path.join(pkg, "app/models/gadget.py"), `from sqlalchemy import Column, Integer, Text\nfrom sqlalchemy.orm import declarative_base\nBase = declarative_base()\nclass Gadget(Base):\n    __tablename__ = 'gadget'\n    id = Column(Integer, primary_key=True)\n    name = Column(Text)\n    qty = Column(Integer)\n    orgId = Column(Integer)\n`);
  fs.writeFileSync(path.join(pkg, "app/schemas/gadget.py"), `from pydantic import BaseModel, ConfigDict\nclass Gadget(BaseModel):\n    model_config = ConfigDict(from_attributes=True)\n    id: int\n    name: str\n    qty: int\n    orgId: int\nGadgetCreate = GadgetReplace = GadgetUpdate = GadgetList = Gadget\n`);
  fs.writeFileSync(path.join(pkg, "driver.py"), driver);
});
afterAll(() => {
  if (pkg) fs.rmSync(pkg, { recursive: true, force: true });
});
function requests(urls: string[], tenant = "10"): any[] {
  return JSON.parse(execFileSync(python, ["driver.py", JSON.stringify(urls), tenant], { cwd: pkg, encoding: "utf8" }));
}
function selected(urls: string[], body: object): void {
  for (const r of requests(urls)) expect(r).toEqual({ status: 200, body });
}
test("[400.1] list returns exactly selected columns in both header modes", () => {
  selected(["/api/gadgets?select=name,qty&order=id.asc"], [{ name: "Alpha", qty: 3 }]);
});
test("[400.2] ID returns exactly selected columns in both header modes", () => {
  selected(["/api/gadgets/1?select=name,qty"], { name: "Alpha", qty: 3 });
});
test("[400.3] aliases rename list and ID fields", () => {
  selected(["/api/gadgets?select=label:name,qty&order=id.asc"], [{ label: "Alpha", qty: 3 }]);
  selected(["/api/gadgets/1?select=label:name,qty"], { label: "Alpha", qty: 3 });
});
test.each([["qty::text", "cast"], ["meta->color", "JSON"], ["meta->>color", "JSON"], ["qty.sum()", "aggregate"], ["count()", "aggregate"], ["total:qty.sum()", "aggregate"]])("[400.4] reject %s with a named %s error", (select, feature) => {
  for (const r of requests(["/api/gadgets?select=" + encodeURIComponent(select), "/api/gadgets/1?select=" + encodeURIComponent(select)])) {
    expect(r.status).toBe(400);
    expect(r.body.detail).toContain(feature);
  }
});
test("[400.5] unknown scalar columns return named errors", () => {
  for (const r of requests(["/api/gadgets?select=missing_column", "/api/gadgets/1?select=missing_column"])) {
    expect(r.status).toBe(400);
    expect(r.body.detail).toContain("missing_column");
  }
});
test("[400.6] missing projected records stay 404", () => {
  for (const r of requests(["/api/gadgets/999999?select=label:name"])) expect(r.status).toBe(404);
});
test("[400.7] fixed scalar conformance cases pass and have no Python known gaps", () => {
  const gaps = JSON.parse(fs.readFileSync(path.join(__dirname, "../../../scripts/postgrest-gaps.json")).toString());
  expect(gaps.python.filter((g: any) => ["select-columns", "select-no-primary-key", "select-alias"].includes(g.id))).toEqual([]);
  selected(["/api/gadgets?select=id,name"], [{ id: 1, name: "Alpha" }]);
  selected(["/api/gadgets?select=name"], [{ name: "Alpha" }]);
  selected(["/api/gadgets?select=id,label:name"], [{ id: 1, label: "Alpha" }]);
});
test("[400.8] projected ID retains tenant scope", () => {
  for (const r of requests(["/api/gadgets/1?select=label:name"], "20")) {
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toContain("Alpha");
  }
});
