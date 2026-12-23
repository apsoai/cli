import { expect, test } from "@jest/globals";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Generate from "../../../src/commands/generate";
import { ensurePythonLogging, PythonGenerator } from "../../../src/lib/generators/python";
import { ensureAppMcpWiring } from "../../../src/lib/utils/crud-deps";
import { Entity } from "../../../src/lib/types";

const python = process.env.PYTHON || "python3";
const runtime = spawnSync(python, ["-c", [
  "import fastapi, httpx, sqlalchemy, jwt",
  "from importlib.metadata import version",
  "major, minor = map(int, version('mcp').split('.')[:2])",
  "assert major == 2 and minor >= 3",
].join("\n")]);
const pythonTest = runtime.status === 0 ? test : test.skip;

test.each(["rest", "graphql"])("Python %s logging wiring survives regeneration without MCP", async (apiType) => {
  const cwd = process.cwd();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apso-entry-"));
  try {
    fs.mkdirSync(path.join(root, "app"));
    const main = path.join(root, "app/main.py");
    fs.writeFileSync(main, [
      "from fastapi import FastAPI",
      "",
      "app = FastAPI()",
      "",
      "from app.autogen import autogen_router  # noqa: E402",
      "",
      "app.include_router(autogen_router)",
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(root, ".apsorc"), JSON.stringify({
      version: 2, rootFolder: "app", language: "python", apiType,
      entities: [{ name: "Item", fields: [{ name: "title", type: "text" }] }],
      relationships: [],
    }));
    fs.writeFileSync(path.join(root, "pyproject.toml"), '[project]\nname = "fixture"\ndependencies = [\n    "fastapi",\n]\n');
    process.chdir(root);
    await Generate.run(["--skip-format"]);
    await Generate.run(["--skip-format"]);
    expect(fs.existsSync(path.join(root, "app/autogen/request_logging.py"))).toBe(true);
    const source = fs.readFileSync(main, "utf8");
    expect(source).toContain([
      "from app.autogen import autogen_router  # noqa: E402",
      "from app.autogen.request_logging import install_request_logging  # noqa: E402",
      "",
      "install_request_logging(app)",
      "app.include_router(autogen_router)",
    ].join("\n"));
    expect(source.match(/^install_request_logging\(app\)$/gm)).toHaveLength(1);
  } finally {
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true });
  }
});

pythonTest("generated app logs one safe JSON line per HTTP response including MCP dispatch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apso-log-"));
  try {
    const entities: Entity[] = [{ name: "Item", fields: [{ name: "title", type: "text" }], mcp: true }];
    const generator = new PythonGenerator({ rootFolder: root, language: "python", apiType: "rest", entities, relationshipMap: {} });
    const dir = path.join(root, "app/autogen");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(root, "app/__init__.py"), "");
    fs.writeFileSync(path.join(dir, "__init__.py"), "");
    for (const file of await generator.generateGuards(entities))
      fs.writeFileSync(path.join(dir, file.path), file.content);
    fs.writeFileSync(path.join(root, "pyproject.toml"), '[project]\ndependencies = [\n    "mcp>=2.3,<3",\n]\n');
    fs.writeFileSync(path.join(root, "app/main.py"), `
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from app.autogen.auth import AuthContext, require_auth
from app.autogen.mcp import mcp_tool

app = FastAPI()
autogen_router = APIRouter(prefix="/api", dependencies=[Depends(require_auth)])
seen = []

@autogen_router.get("/items/{id}", openapi_extra=mcp_tool("get_item", "Read an item"))
async def item(id: int, request: Request):
    seen.append(request.state.request_id)
    return {"id": id}

@app.get("/health")
async def health():
    return {"status": "ok"}

@app.get("/stream")
async def stream():
    return StreamingResponse(iter([b"first", b"second"]))

@app.post("/preview")
async def preview(request: Request, body: dict):
    request.state.auth = AuthContext(user_id="u1", workspace_id="t1", email="private@example.org",
                                     claims={"client_id": "web", "extra": "private"})
    raise HTTPException(403, "private")

@app.get("/error")
async def error():
    raise RuntimeError("private")

app.include_router(autogen_router)
`);
    ensureAppMcpWiring(root, "python");
    ensurePythonLogging(root);
    const result = spawnSync(python, ["-c", String.raw`
import asyncio, contextlib, hashlib, httpx, io, json, logging, os, re, uuid
os.environ["APSO_API_KEY"] = "private-key"
from app.main import app, seen
from app.autogen.request_logging import install_request_logging

install_request_logging(app)

async def run():
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with app.router.lifespan_context(app), httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
        async def check(method, path, status, **kwargs):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                response = await client.request(method, path, **kwargs)
            assert response.status_code == status, (response, response.text)
            raw = out.getvalue()
            assert "private" not in raw and len(raw.splitlines()) == 1, raw
            line = json.loads(raw)
            assert line["requestId"] == response.headers["x-request-id"]
            assert line["method"] == method and line["path"] == path.split("?")[0]
            assert line["type"] == "request" and line["status"] == status
            assert line["level"] == ("error" if status >= 500 else "info")
            assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", line["time"])
            assert isinstance(line["durationMs"], int) and line["durationMs"] >= 0
            if path != "/mcp/internal":
                assert "mcpTool" not in line
            return line

        health = await check("GET", "/health", 200)
        assert health["route"] == "/health" and health["caller"] == {"type": "anonymous"}
        stream = await check("GET", "/stream", 200)
        assert stream["route"] == "/stream" and "aborted" not in stream
        assert logging.getLogger("uvicorn.access").disabled
        headers = {"x-api-key": "private-key", "cookie": "session=private", "x-request-id": "demo.1:_-",
                   "x-mcp-tool": "private"}
        rest = await check("GET", "/api/items/7?q=private", 200, headers=headers)
        assert rest["requestId"] == "demo.1:_-" and rest["route"] == "/api/items/{id}"
        assert rest["caller"] == {"type": "service", "keyId": hashlib.sha256(b"private-key").hexdigest()[:8]}
        anon = await check("GET", "/api/items/7", 401)
        assert anon["caller"] == {"type": "anonymous"} and anon["denied"]
        user = await check("POST", "/preview", 403, json={"title": "private", "mcpTool": "private"},
                           headers={"authorization": "Bearer private"})
        assert user["caller"] == {"type": "user", "userId": "u1", "tenantId": "t1"} and user["clientId"] == "web"
        error = await check("GET", "/error", 500, headers={"x-request-id": "invalid id"})
        assert uuid.UUID(error["requestId"]).version == 4
        assert "route" not in await check("GET", "/missing", 404)
        tool = await check("POST", "/mcp/internal", 200,
                           headers={"x-api-key": "private-key", "accept": "application/json, text/event-stream"},
                           json={"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                                 "params": {"name": "get_item", "arguments": {"id": 7}}})
        assert tool["mcpTool"] == "get_item" and tool["route"] == "/mcp/internal", tool
        assert tool["caller"] == rest["caller"]
        assert seen == [rest["requestId"], tool["requestId"]], seen

asyncio.run(run())
`], { cwd: root, timeout: 15_000, encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr + result.stdout);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
