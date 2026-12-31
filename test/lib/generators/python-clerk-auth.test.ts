import { describe, expect, test } from "@jest/globals";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { AuthConfig, Entity, GeneratorConfig } from "../../../src/lib/types";

const ISSUER = "https://issuer.example.com/";
const MCP_RESOURCE_URL = "https://api.example.test/mcp";
const CLERK_SECRET = "mock-clerk-secret";
const EXPECTED_PATH = "/v1/organizations/org_1/memberships?user_id=user_1";
const EXPECTED_RULE = { permission: "project:delete", roles: ["admin"] };
const PYTHON_BIN = process.env.PYTHON || "python3";

const baseEntities = (mcp = false): Entity[] => [
  {
    name: "Project",
    scopeBy: "organizationId",
    mcp,
    permissions: { delete: ["admin"] },
    fields: [{ name: "title", type: "text" }],
  },
];

const generateClerkGuards = async (options: {
  audience?: string;
  mcp?: boolean;
}): Promise<{ authPy: string; permissionsPy: string }> => {
  const entities = baseEntities(Boolean(options.mcp));
  const config: GeneratorConfig = {
    rootFolder: "/tmp/python-clerk-auth-test",
    entities,
    relationshipMap: {},
    apiType: "rest",
    language: "python",
  };
  const auth: AuthConfig = {
    provider: "clerk",
    jwt: options.audience
      ? { issuer: ISSUER, audience: options.audience }
      : { issuer: ISSUER },
  };
  const generator = new PythonGenerator(config);
  const files = await generator.generateGuards(entities, auth);
  const authPy = files.find((file) => file.path === "auth.py")?.content;
  const permissionsPy = files.find(
    (file) => file.path === "permissions.py"
  )?.content;
  if (!authPy || !permissionsPy) {
    throw new Error(
      "PythonGenerator.generateGuards did not emit auth.py and permissions.py"
    );
  }
  return { authPy, permissionsPy };
};

const buildCleanEnv = (
  extra: Record<string, string | undefined>
): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("AUTH_JWT_") ||
      key.startsWith("APSO_") ||
      key === "MCP_RESOURCE_URL" ||
      key === "AWS_LAMBDA_FUNCTION_NAME" ||
      key === "CLERK_SECRET_KEY"
    ) {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
};

// Keep snake_case fixtures in Python to satisfy the TypeScript camelcase rule.
const pythonHarness = String.raw`
import asyncio
import base64
import http.client
import importlib
import importlib.abc
import json
import sys
import time
import types
from types import SimpleNamespace

PACKAGE_FAMILIES = ("fastapi", "jwt", "pydantic", "sqlalchemy", "starlette", "cryptography")


def b64url(data):
    return base64.urlsafe_b64encode(json.dumps(data).encode("utf-8")).rstrip(b"=").decode("ascii")


def b64url_decode(segment):
    padded = segment + "=" * (-len(segment) % 4)
    return json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))


def make_unsigned_token(header, payload):
    return f"{b64url(header)}.{b64url(payload)}.sig"


def purge_package_families():
    for key in list(sys.modules.keys()):
        root = key.split(".")[0]
        if root in PACKAGE_FAMILIES:
            del sys.modules[key]


def probe_real_packages():
    try:
        fastapi_mod = importlib.import_module("fastapi")
        for sym in ("Depends", "HTTPException", "Request", "Response", "status"):
            if not hasattr(fastapi_mod, sym):
                return False, None

        jwt_mod = importlib.import_module("jwt")
        for sym in ("PyJWKClient", "PyJWTError", "decode", "encode", "get_unverified_header"):
            if not hasattr(jwt_mod, sym):
                return False, None

        pydantic_mod = importlib.import_module("pydantic")
        for sym in ("TypeAdapter", "ValidationError"):
            if not hasattr(pydantic_mod, sym):
                return False, None

        sa_mod = importlib.import_module("sqlalchemy")
        for sym in ("String", "cast", "delete", "func", "inspect", "select", "update"):
            if not hasattr(sa_mod, sym):
                return False, None

        sa_orm_mod = importlib.import_module("sqlalchemy.orm")
        if not hasattr(sa_orm_mod, "aliased"):
            return False, None

        starlette_conc = importlib.import_module("starlette.concurrency")
        if not hasattr(starlette_conc, "run_in_threadpool"):
            return False, None

        rsa_mod = importlib.import_module("cryptography.hazmat.primitives.asymmetric.rsa")
        if not hasattr(rsa_mod, "generate_private_key"):
            return False, None

        return True, rsa_mod
    except Exception:
        return False, None


def make_header_decoder(error_cls):
    def get_unverified_header(token):
        try:
            parts = token.split(".")
            if len(parts) != 3:
                raise error_cls("Invalid token format")
            return b64url_decode(parts[0])
        except error_cls:
            raise
        except Exception as exc:
            raise error_cls(str(exc)) from exc

    return get_unverified_header


def make_jwt_decoder(error_cls):
    def decode(token, key=None, algorithms=None, issuer=None, audience=None, options=None):
        opts = options or {}
        try:
            parts = token.split(".")
            if len(parts) != 3:
                raise error_cls("Invalid token format")
            header = b64url_decode(parts[0])
            payload = b64url_decode(parts[1])
        except error_cls:
            raise
        except Exception as exc:
            raise error_cls(str(exc)) from exc

        if opts.get("verify_signature", True) is False:
            return payload

        if algorithms is not None and header.get("alg") not in algorithms:
            raise error_cls("Invalid algorithm")

        for required in opts.get("require", []):
            if required not in payload:
                raise error_cls(f"Missing required claim: {required}")

        if "exp" in payload:
            exp = payload["exp"]
            if not isinstance(exp, (int, float)) or exp <= time.time():
                raise error_cls("Token expired")

        if issuer is not None and payload.get("iss") != issuer:
            raise error_cls("Invalid issuer")

        if opts.get("verify_aud", True):
            if audience is None:
                if "aud" in payload:
                    raise error_cls("Invalid audience")
            else:
                aud_claim = payload.get("aud")
                token_auds = (
                    aud_claim
                    if isinstance(aud_claim, list)
                    else ([aud_claim] if aud_claim is not None else [])
                )
                expected = (
                    list(audience)
                    if isinstance(audience, (list, tuple, set))
                    else [audience]
                )
                if not any(item in expected for item in token_auds):
                    raise error_cls("Invalid audience")

        return payload

    return decode


def install_shims():
    purge_package_families()

    fastapi_mod = types.ModuleType("fastapi")

    class HTTPException(Exception):
        def __init__(self, status_code, detail=None, headers=None):
            super().__init__(str(detail))
            self.status_code = status_code
            self.detail = detail
            self.headers = headers

    fastapi_mod.HTTPException = HTTPException
    fastapi_mod.Depends = lambda dep=None: dep
    fastapi_mod.Request = object
    fastapi_mod.Response = object
    fastapi_mod.status = SimpleNamespace(
        HTTP_401_UNAUTHORIZED=401,
        HTTP_403_FORBIDDEN=403,
        HTTP_405_METHOD_NOT_ALLOWED=405,
        HTTP_503_SERVICE_UNAVAILABLE=503,
    )
    sys.modules["fastapi"] = fastapi_mod

    pydantic_mod = types.ModuleType("pydantic")
    pydantic_mod.TypeAdapter = lambda *_args, **_kwargs: None
    pydantic_mod.ValidationError = type("ValidationError", (Exception,), {})
    sys.modules["pydantic"] = pydantic_mod

    sa_mod = types.ModuleType("sqlalchemy")
    sa_mod.__path__ = []
    for name in ("String", "cast", "delete", "func", "inspect", "select", "update"):
        setattr(sa_mod, name, None)
    sa_orm_mod = types.ModuleType("sqlalchemy.orm")
    sa_orm_mod.aliased = None
    sys.modules["sqlalchemy"] = sa_mod
    sys.modules["sqlalchemy.orm"] = sa_orm_mod

    starlette_mod = types.ModuleType("starlette")
    starlette_mod.__path__ = []
    concurrency_mod = types.ModuleType("starlette.concurrency")

    async def run_in_threadpool(fn, *args, **kwargs):
        return fn(*args, **kwargs)

    concurrency_mod.run_in_threadpool = run_in_threadpool
    sys.modules["starlette"] = starlette_mod
    sys.modules["starlette.concurrency"] = concurrency_mod

    jwt_mod = types.ModuleType("jwt")

    class PyJWTError(Exception):
        pass

    class PyJWKClientConnectionError(PyJWTError):
        pass

    class PyJWKClient:
        def __init__(self, uri, cache_keys=False):
            self.uri = uri
            self.cache_keys = cache_keys

        def get_signing_key_from_jwt(self, _token):
            raise PyJWTError("Unpatched PyJWKClient in shim mode")

    jwt_mod.PyJWTError = PyJWTError
    jwt_mod.PyJWKClientConnectionError = PyJWKClientConnectionError
    jwt_mod.PyJWKClient = PyJWKClient
    jwt_mod.get_unverified_header = make_header_decoder(PyJWTError)
    jwt_mod.decode = make_jwt_decoder(PyJWTError)
    sys.modules["jwt"] = jwt_mod

    crypto_mod = types.ModuleType("cryptography")
    crypto_mod.__path__ = []
    hazmat_mod = types.ModuleType("cryptography.hazmat")
    hazmat_mod.__path__ = []
    primitives_mod = types.ModuleType("cryptography.hazmat.primitives")
    primitives_mod.__path__ = []
    asymmetric_mod = types.ModuleType("cryptography.hazmat.primitives.asymmetric")
    asymmetric_mod.__path__ = []
    rsa_mod = types.ModuleType("cryptography.hazmat.primitives.asymmetric.rsa")
    sys.modules["cryptography"] = crypto_mod
    sys.modules["cryptography.hazmat"] = hazmat_mod
    sys.modules["cryptography.hazmat.primitives"] = primitives_mod
    sys.modules["cryptography.hazmat.primitives.asymmetric"] = asymmetric_mod
    sys.modules["cryptography.hazmat.primitives.asymmetric.rsa"] = rsa_mod


def build_claims(spec, issuer):
    payload = {
        "iss": issuer,
        "exp": int(time.time()) + 300,
        "sub": spec["sub"],
        "aud": spec["aud"],
    }
    if "orgId" in spec and spec["orgId"] is not None:
        payload["org_id"] = spec["orgId"]
    if "grantedOrgs" in spec and spec["grantedOrgs"] is not None:
        payload["granted_orgs"] = spec["grantedOrgs"]
    if "orgClaim" in spec and spec["orgClaim"] is not None:
        payload["o"] = spec["orgClaim"]
    return payload


def build_mock_body(mock_response):
    rows = []
    for row in mock_response.get("rows", []):
        rows.append({
            "organization": {"id": row["orgId"]},
            "public_user_data": {"user_id": row["userId"]},
            "role": row["role"],
        })
    return json.dumps({"data": rows}).encode("utf-8")


def main():
    cfg = json.load(sys.stdin)

    if cfg.get("forceShim"):
        class BlockPackages(importlib.abc.MetaPathFinder):
            def find_spec(self, fullname, path=None, target=None):
                if fullname.split(".")[0] in PACKAGE_FAMILIES:
                    raise ModuleNotFoundError(fullname)
                return None

        purge_package_families()
        sys.meta_path.insert(0, BlockPackages())

    has_real, rsa_mod = probe_real_packages()
    if has_real:
        mode = "real"
        private_key = rsa_mod.generate_private_key(public_exponent=65537, key_size=2048)
        public_key = private_key.public_key()
        jwt_mod = importlib.import_module("jwt")
        fastapi_mod = importlib.import_module("fastapi")
    else:
        mode = "shim"
        install_shims()
        private_key = None
        public_key = "shim-public-key"
        jwt_mod = importlib.import_module("jwt")
        fastapi_mod = importlib.import_module("fastapi")

    sys.path.insert(0, cfg["tmpdir"])
    auth_mod = importlib.import_module("app.autogen.auth")
    permissions_mod = importlib.import_module("app.autogen.permissions")
    rule = permissions_mod.ENTITY_PERMISSIONS["projects"]["delete"]

    for provider in auth_mod._PROVIDERS:
        provider["jwks"].get_signing_key_from_jwt = lambda _token: SimpleNamespace(key=public_key)

    recorded_calls = []

    class MockResponse:
        def __init__(self, status_code, body_bytes):
            self.status = status_code
            self._body = body_bytes

        def read(self):
            return self._body

    def run_single_case(case):
        recorded_calls.clear()
        mock_response = case.get("mockResponse")

        class MockHTTPSConnection:
            def __init__(self, host, timeout=None):
                assert host == "api.clerk.com", f"Unexpected host: {host}"
                self.entry = {
                    "host": host,
                    "timeout": timeout,
                    "method": None,
                    "path": None,
                    "headers": None,
                    "requestCalled": False,
                    "getResponseCalled": False,
                    "closeCount": 0,
                }
                recorded_calls.append(self.entry)

            def request(self, method, path, headers=None):
                self.entry["requestCalled"] = True
                self.entry["method"] = method
                self.entry["path"] = path
                self.entry["headers"] = dict(headers or {})
                if mock_response and mock_response["kind"] == "os_error":
                    raise OSError(mock_response["message"])

            def getresponse(self):
                self.entry["getResponseCalled"] = True
                if not mock_response or mock_response["kind"] != "json":
                    raise RuntimeError("Missing JSON mock response")
                return MockResponse(mock_response["status"], build_mock_body(mock_response))

            def close(self):
                self.entry["closeCount"] += 1

        header_typ = case["token"]["headerTyp"]
        payload = build_claims(case["token"], cfg["issuer"])
        if mode == "real":
            token = jwt_mod.encode(
                payload,
                private_key,
                algorithm="RS256",
                headers={"typ": header_typ, "kid": "test-kid"},
            )
        else:
            token = make_unsigned_token({"alg": "RS256", "typ": header_typ}, payload)

        orig_https = http.client.HTTPSConnection
        http.client.HTTPSConnection = MockHTTPSConnection
        try:
            request = SimpleNamespace(headers={"authorization": f"Bearer {token}"})
            try:
                ctx = asyncio.run(auth_mod._require_user(request))
            except fastapi_mod.HTTPException as exc:
                return {
                    "error": {
                        "statusCode": exc.status_code,
                        "detail": exc.detail,
                    },
                    "ctx": None,
                    "allowed": None,
                    "calls": list(recorded_calls),
                }

            allowed = asyncio.run(permissions_mod._checker(ctx, None)(rule))
            return {
                "error": None,
                "ctx": {
                    "userId": ctx.user_id,
                    "workspaceId": ctx.workspace_id,
                    "organizationId": ctx.organization_id,
                    "roles": ctx.roles,
                    "membershipRole": ctx.membership_role,
                },
                "allowed": allowed,
                "calls": list(recorded_calls),
            }
        finally:
            http.client.HTTPSConnection = orig_https

    results = [run_single_case(case) for case in cfg["cases"]]
    print("__APSO_CLERK_RESULT__" + json.dumps({"mode": mode, "rule": rule, "results": results}), flush=True)


main()
`;

interface TokenSpec {
  headerTyp: "at+jwt" | "JWT";
  sub: string;
  aud: string;
  orgId?: string;
  grantedOrgs?: Array<{ id: string }>;
  orgClaim?: { id: string; rol: string };
}

interface MockRow {
  orgId: string;
  userId: string;
  role: string;
}

type MockResponse =
  | { kind: "json"; status: number; rows?: MockRow[] }
  | { kind: "os_error"; message: string };

interface CaseSpec {
  token: TokenSpec;
  mockResponse?: MockResponse;
}

interface RecordedCall {
  host: string;
  timeout: number | null;
  method: string | null;
  path: string | null;
  headers: Record<string, string> | null;
  requestCalled: boolean;
  getResponseCalled: boolean;
  closeCount: number;
}

interface CaseResult {
  error: { statusCode: number; detail: unknown } | null;
  ctx: {
    userId: string | null;
    workspaceId: string | null;
    organizationId: string | null;
    roles: string[];
    membershipRole: string | null;
  } | null;
  allowed: boolean | null;
  calls: RecordedCall[];
}

interface HarnessOutput {
  mode: "real" | "shim";
  rule: { permission: string; roles: string[] };
  results: CaseResult[];
}

const runPythonConfig = async (options: {
  audience?: string;
  mcp?: boolean;
  env: Record<string, string | undefined>;
  cases: CaseSpec[];
  forceShim?: boolean;
}): Promise<HarnessOutput> => {
  const { authPy, permissionsPy } = await generateClerkGuards({
    audience: options.audience,
    mcp: options.mcp,
  });
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-py-clerk-444-"));
  try {
    const autogenDir = path.join(tmpdir, "app", "autogen");
    fs.mkdirSync(autogenDir, { recursive: true });
    fs.writeFileSync(path.join(tmpdir, "app", "__init__.py"), "");
    fs.writeFileSync(path.join(tmpdir, "app", "database.py"), "");
    fs.writeFileSync(path.join(autogenDir, "__init__.py"), "");
    fs.writeFileSync(path.join(autogenDir, "auth.py"), authPy);
    fs.writeFileSync(path.join(autogenDir, "permissions.py"), permissionsPy);

    const payload = {
      tmpdir,
      issuer: ISSUER,
      forceShim: Boolean(options.forceShim),
      cases: options.cases,
    };

    const proc = spawnSync(PYTHON_BIN, ["-c", pythonHarness], {
      input: JSON.stringify(payload),
      env: buildCleanEnv(options.env),
      encoding: "utf8",
    });
    if (proc.error) {
      throw proc.error;
    }
    if (proc.status !== 0) {
      throw new Error(
        `Python exited with status ${proc.status}\nstdout:\n${proc.stdout}\nstderr:\n${proc.stderr}`
      );
    }

    const marker = "__APSO_CLERK_RESULT__";
    const line = proc.stdout
      .split(/\r?\n/)
      .find((entry) => entry.startsWith(marker));
    if (!line) {
      throw new Error(
        `Python did not emit ${marker}\nstdout:\n${proc.stdout}\nstderr:\n${proc.stderr}`
      );
    }
    const parsed = JSON.parse(line.slice(marker.length)) as HarnessOutput;
    expect(parsed.rule).toEqual(EXPECTED_RULE);
    return parsed;
  } finally {
    fs.rmSync(tmpdir, { recursive: true, force: true });
  }
};

const rolelessAccessToken = (aud = "api"): TokenSpec => ({
  headerTyp: "at+jwt",
  sub: "user_1",
  aud,
  orgId: "org_1",
});

const expectSingleClerkGet = (calls: RecordedCall[]) => {
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({
    host: "api.clerk.com",
    timeout: 3,
    method: "GET",
    path: EXPECTED_PATH,
    headers: { Authorization: `Bearer ${CLERK_SECRET}` },
    requestCalled: true,
    getResponseCalled: expect.any(Boolean),
    closeCount: 1,
  });
};

describe("Python Clerk OAuth membership role lookup", () => {
  test("[444.1] allows admin delete for a roleless Clerk OAuth token with org:admin membership", async () => {
    const output = await runPythonConfig({
      audience: "api",
      env: { CLERK_SECRET_KEY: CLERK_SECRET },
      cases: [
        {
          token: rolelessAccessToken(),
          mockResponse: {
            kind: "json",
            status: 200,
            rows: [{ orgId: "org_1", userId: "user_1", role: "org:admin" }],
          },
        },
      ],
    });

    const [result] = output.results;
    expect(result.error).toBeNull();
    expectSingleClerkGet(result.calls);
    expect(result.calls[0].getResponseCalled).toBe(true);
    expect(result.ctx).toMatchObject({
      organizationId: "org_1",
      workspaceId: "org_1",
      roles: [],
      membershipRole: "admin",
    });
    expect(result.allowed).toBe(true);
  });

  test("[444.2] refuses admin delete for a roleless Clerk OAuth token with org:member membership", async () => {
    const output = await runPythonConfig({
      audience: "api",
      env: { CLERK_SECRET_KEY: CLERK_SECRET },
      cases: [
        {
          token: rolelessAccessToken(),
          mockResponse: {
            kind: "json",
            status: 200,
            rows: [{ orgId: "org_1", userId: "user_1", role: "org:member" }],
          },
        },
      ],
    });

    const [result] = output.results;
    expect(result.error).toBeNull();
    expectSingleClerkGet(result.calls);
    expect(result.calls[0].getResponseCalled).toBe(true);
    expect(result.ctx).toMatchObject({
      organizationId: "org_1",
      roles: [],
      membershipRole: "member",
    });
    expect(result.allowed).toBe(false);
  });

  test("[444.3] refuses admin delete when CLERK_SECRET_KEY is unset", async () => {
    const output = await runPythonConfig({
      audience: "api",
      env: { CLERK_SECRET_KEY: undefined },
      cases: [
        {
          token: rolelessAccessToken(),
          mockResponse: {
            kind: "json",
            status: 200,
            rows: [{ orgId: "org_1", userId: "user_1", role: "org:admin" }],
          },
        },
      ],
    });

    const [result] = output.results;
    expect(result.error).toBeNull();
    expect(result.calls).toEqual([]);
    expect(result.ctx).toMatchObject({
      organizationId: "org_1",
      roles: [],
      membershipRole: null,
    });
    expect(result.allowed).toBe(false);
  });

  test("[444.4] refuses admin delete when the Clerk membership request fails", async () => {
    const output = await runPythonConfig({
      audience: "api",
      env: { CLERK_SECRET_KEY: CLERK_SECRET },
      cases: [
        {
          token: rolelessAccessToken(),
          mockResponse: { kind: "json", status: 500, rows: [] },
        },
        {
          token: rolelessAccessToken(),
          mockResponse: { kind: "os_error", message: "network down" },
        },
      ],
    });

    const [status500Result, osErrorResult] = output.results;

    expect(status500Result.error).toBeNull();
    expectSingleClerkGet(status500Result.calls);
    expect(status500Result.calls[0].getResponseCalled).toBe(true);
    expect(status500Result.ctx).toMatchObject({
      roles: [],
      membershipRole: null,
    });
    expect(status500Result.allowed).toBe(false);

    expect(osErrorResult.error).toBeNull();
    expectSingleClerkGet(osErrorResult.calls);
    expect(osErrorResult.calls[0].getResponseCalled).toBe(false);
    expect(osErrorResult.ctx).toMatchObject({
      roles: [],
      membershipRole: null,
    });
    expect(osErrorResult.allowed).toBe(false);
  });

  test("[444.5] refuses membership lookup when the OAuth token audience does not match", async () => {
    const configuredAudOutput = await runPythonConfig({
      audience: "api",
      env: { CLERK_SECRET_KEY: CLERK_SECRET },
      cases: [
        {
          token: rolelessAccessToken("other"),
          mockResponse: {
            kind: "json",
            status: 200,
            rows: [{ orgId: "org_1", userId: "user_1", role: "org:admin" }],
          },
        },
      ],
    });

    const [configuredAudResult] = configuredAudOutput.results;
    expect(configuredAudResult.error).toEqual({
      statusCode: 401,
      detail: "Invalid token",
    });
    expect(configuredAudResult.ctx).toBeNull();
    expect(configuredAudResult.calls).toEqual([]);

    const mcpOutput = await runPythonConfig({
      mcp: true,
      env: {
        CLERK_SECRET_KEY: CLERK_SECRET,
        MCP_RESOURCE_URL,
      },
      cases: [
        {
          token: rolelessAccessToken("other"),
          mockResponse: {
            kind: "json",
            status: 200,
            rows: [{ orgId: "org_1", userId: "user_1", role: "org:admin" }],
          },
        },
      ],
    });

    const [mcpResult] = mcpOutput.results;
    expect(mcpResult.error).toBeNull();
    expect(mcpResult.calls).toEqual([]);
    expect(mcpResult.ctx).toMatchObject({
      organizationId: null,
      workspaceId: null,
      membershipRole: null,
    });
    expect(mcpResult.allowed).toBe(false);
  });

  test("[444.6] refuses membership lookup when granted_orgs excludes org_id", async () => {
    const output = await runPythonConfig({
      audience: "api",
      env: { CLERK_SECRET_KEY: CLERK_SECRET },
      cases: [
        {
          token: {
            ...rolelessAccessToken(),
            grantedOrgs: [{ id: "org_2" }],
          },
          mockResponse: {
            kind: "json",
            status: 200,
            rows: [{ orgId: "org_1", userId: "user_1", role: "org:admin" }],
          },
        },
      ],
    });

    const [result] = output.results;
    expect(result.error).toBeNull();
    expect(result.calls).toEqual([]);
    expect(result.ctx).toMatchObject({
      organizationId: null,
      workspaceId: null,
      membershipRole: null,
    });
    expect(result.allowed).toBe(false);
  });

  test("[444.7] rejects Clerk membership responses with mismatched org_id, mismatched user_id, or multiple rows", async () => {
    const output = await runPythonConfig({
      audience: "api",
      env: { CLERK_SECRET_KEY: CLERK_SECRET },
      cases: [
        {
          token: rolelessAccessToken(),
          mockResponse: {
            kind: "json",
            status: 200,
            rows: [{ orgId: "org_2", userId: "user_1", role: "org:admin" }],
          },
        },
        {
          token: rolelessAccessToken(),
          mockResponse: {
            kind: "json",
            status: 200,
            rows: [{ orgId: "org_1", userId: "user_2", role: "org:admin" }],
          },
        },
        {
          token: rolelessAccessToken(),
          mockResponse: {
            kind: "json",
            status: 200,
            rows: [
              { orgId: "org_1", userId: "user_1", role: "org:admin" },
              { orgId: "org_1", userId: "user_1", role: "org:admin" },
            ],
          },
        },
      ],
    });

    for (const result of output.results) {
      expect(result.error).toBeNull();
      expectSingleClerkGet(result.calls);
      expect(result.calls[0].getResponseCalled).toBe(true);
      expect(result.ctx).toMatchObject({
        roles: [],
        membershipRole: null,
      });
      expect(result.allowed).toBe(false);
    }
  });

  test("[444.8] skips membership lookup when the token has o.rol set to member", async () => {
    const output = await runPythonConfig({
      audience: "api",
      env: { CLERK_SECRET_KEY: CLERK_SECRET },
      cases: [
        {
          token: {
            headerTyp: "JWT",
            sub: "user_1",
            aud: "api",
            orgClaim: { id: "org_1", rol: "member" },
          },
          mockResponse: {
            kind: "json",
            status: 200,
            rows: [{ orgId: "org_1", userId: "user_1", role: "org:admin" }],
          },
        },
      ],
    });

    const [result] = output.results;
    expect(result.error).toBeNull();
    expect(result.calls).toEqual([]);
    expect(result.ctx).toMatchObject({
      organizationId: "org_1",
      roles: ["member"],
      membershipRole: null,
    });
    expect(result.allowed).toBe(false);
  });

  test("executes membership and audience checks consistently in shim mode", async () => {
    const output = await runPythonConfig({
      audience: "api",
      forceShim: true,
      env: { CLERK_SECRET_KEY: CLERK_SECRET },
      cases: [
        {
          token: rolelessAccessToken(),
          mockResponse: {
            kind: "json",
            status: 200,
            rows: [{ orgId: "org_1", userId: "user_1", role: "org:admin" }],
          },
        },
        {
          token: rolelessAccessToken("other"),
          mockResponse: {
            kind: "json",
            status: 200,
            rows: [{ orgId: "org_1", userId: "user_1", role: "org:admin" }],
          },
        },
      ],
    });

    expect(output.mode).toBe("shim");
    const [allowResult, badAudResult] = output.results;
    expect(allowResult.error).toBeNull();
    expectSingleClerkGet(allowResult.calls);
    expect(allowResult.ctx).toMatchObject({
      organizationId: "org_1",
      workspaceId: "org_1",
      roles: [],
      membershipRole: "admin",
    });
    expect(allowResult.allowed).toBe(true);
    expect(badAudResult.error).toEqual({
      statusCode: 401,
      detail: "Invalid token",
    });
    expect(badAudResult.calls).toEqual([]);
  });
});
