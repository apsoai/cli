import asyncio
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock

import strawberry
from fastapi import FastAPI
from fastapi.testclient import TestClient
from strawberry.fastapi import GraphQLRouter

from app.autogen import graphql_api as generated

probe = sys.argv[1]
calls = []
async def rows(self, options):
    calls.append("projects")
    return [SimpleNamespace(id=1, title="Fixture")]

async def delete(self, key):
    calls.append("delete")
    return True

generated.ProjectService.get_many_list = rows
generated.ProjectService.delete_one = delete
app = FastAPI()
app.dependency_overrides[generated.get_context] = lambda: {
    "db": SimpleNamespace(rollback=AsyncMock()), "auth": None, "lock": asyncio.Lock(),
}
router = generated.graphql_router
if probe.startswith("depth"):
    @strawberry.type
    class Node:
        @strawberry.field
        def child(self) -> "Node":
            calls.append("child")
            return Node()

        @strawberry.field
        def value(self) -> str:
            calls.append("value")
            return "Fixture"

    schema = strawberry.Schema(query=Node, extensions=generated.schema.extensions)
    router = GraphQLRouter(schema, context_getter=generated.get_context, graphql_ide=None)
    depth = 11 if probe == "depth-excess" else 10
    query = "{ " + "child { " * depth + "value" + " }" * (depth + 1)
elif probe.startswith("aliases"):
    count = 51 if probe == "aliases-excess" else 50
    query = "{ projects { " + " ".join(f"a{i}:title" for i in range(count)) + " } }"
elif probe.startswith("roots"):
    count = 51 if probe == "roots-excess" else 50
    query = "{ " + "projects { id title } " * count + "}"
elif probe == "mutation-fragments":
    query = ("mutation { ...Root ... on Mutation { deleteProject(id:1) } } "
             "fragment Root on Mutation { " + "deleteProject(id:1) " * 50 + "}")
else:
    query = "{ projects { id title } }"
app.include_router(router, prefix="/api/graphql")
with TestClient(app) as client:
    response = client.post("/api/graphql", json={"query": query})
assert response.status_code == 200, response.text
body = response.json()
if probe.endswith("excess") or probe == "mutation-fragments":
    assert body.get("errors"), body
    assert not calls, calls
    message = " ".join(error["message"] for error in body["errors"]).lower()
    term, limit = ("depth", "10") if probe.startswith("depth") else (
        ("aliases", "50") if probe.startswith("aliases") else ("root", "50"))
    assert term in message and limit in message, body
else:
    assert not body.get("errors"), body
    assert calls, calls
    if probe == "normal":
        assert body["data"]["projects"] == [{"id": 1, "title": "Fixture"}], body
    if probe == "aliases-boundary":
        assert body["data"]["projects"] == [{f"a{i}": "Fixture" for i in range(50)}], body
if probe == "depth-excess":
    for invalid in ("{ ...Missing }", "query { ...Loop } fragment Loop on Node { ...Loop }"):
        with TestClient(app) as client:
            result = client.post("/api/graphql", json={"query": invalid})
        assert result.status_code == 200 and result.json().get("errors"), result.text
        messages = " ".join(e["message"] for e in result.json()["errors"])
        assert ("Unknown fragment" in messages if "Missing" in invalid else "Cannot spread fragment" in messages), messages
        assert not calls, calls
print("limit probe passed")
