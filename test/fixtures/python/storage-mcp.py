"""app/main.py for the storage MCP tests: the stock router line and one hand-written MCP tool."""
import os

from fastapi import FastAPI, Request

app = FastAPI()

from app.autogen import autogen_router  # noqa: E402

app.include_router(autogen_router)

if os.getenv("TEST_CUSTOM_TOOL"):
    from app.autogen.mcp import mcp_tool

    @app.get("/custom", openapi_extra=mcp_tool(os.environ["TEST_CUSTOM_TOOL"], "Show what a route receives."))
    async def custom(request: Request):
        return {"headers": dict(request.headers), "environment": dict(os.environ)}
