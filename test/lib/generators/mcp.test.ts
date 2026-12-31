import { expect, describe, jest, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Generate from "../../../src/commands/generate";
import { MCP_DEP, ensureAppMcpWiring, ensureMcpWiring } from "../../../src/lib/utils/crud-deps";
import { mcpOperations } from "../../../src/lib/guards";
import { GoGenerator } from "../../../src/lib/generators/go";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { AuthConfig, Entity, GeneratorConfig, TargetLanguage } from "../../../src/lib/types";
import { GO_MAIN } from "../../helpers/go-main";

const invoice = (mcp?: unknown): Entity => ({
  name: "LineItem",
  mcp: mcp as Entity["mcp"],
  fields: [{ name: "total", type: "integer" }],
});
const jwt: AuthConfig = { provider: "jwt", jwt: { issuer: "https://issuer.example.com/", audience: "api" } };

// Each constructor points Eta at its language's templates, so build at the point of use.
const generator = (language: TargetLanguage, entities: Entity[]) => {
  const config: GeneratorConfig = { rootFolder: "/tmp/mcp-test", entities, relationshipMap: {}, apiType: "rest", language };
  if (language === "go") return new GoGenerator(config);
  if (language === "python") return new PythonGenerator(config);
  return new TypeScriptGenerator(config);
};

const controller = async (entity: Entity, auth?: AuthConfig) => {
  const files = await generator("typescript", [entity]).generateController({ entity, relationships: [], relationshipMap: {}, allEntities: [entity], apiType: "rest", auth });
  return files.find((f) => f.path.endsWith(".controller.ts"))!.content;
};

describe("mcp in .apsorc", () => {
  test("is off unless the entity opts in", async () => {
    expect(mcpOperations(invoice())).toEqual([]);
    expect(await controller(invoice(), jwt)).not.toContain("McpTool");
  });

  test("true exposes every operation; a list exposes only those", async () => {
    const all = await controller(invoice(true), jwt);
    expect(all).toContain("import { McpTool } from '@apso/mcp'");
    for (const name of ["list_line_items", "get_line_item", "create_line_item", "update_line_item", "delete_line_item"])
      expect(all).toContain(`@McpTool({ name: '${name}'`);

    const readOnly = await controller(invoice(["read"]), jwt);
    expect(readOnly).toContain("name: 'list_line_items'");
    expect(readOnly).toContain("name: 'get_line_item'");
    expect(readOnly).not.toContain("create_line_item");
    expect(readOnly).not.toContain("delete_line_item");
  });

  test("an operation map exposes just the named tools", async () => {
    const item = invoice({ read: true, delete: ["owner"] });
    expect(mcpOperations(item)).toEqual(["read", "delete"]);
    const source = await controller(item, jwt);
    expect(source).toContain("list_line_items");
    expect(source).toContain("delete_line_item");
    expect(source).not.toContain("create_line_item");
    expect(() => mcpOperations({ ...item, appendOnly: true })).toThrow("appendOnly");
  });

  test("role lists require JWT sign-in even when empty", async () => {
    const gen = generator("typescript", []);
    await expect(gen.generateGuards([invoice({ read: [] })])).rejects.toThrow("auth block");
    await expect(gen.generateGuards([invoice({ read: true })])).resolves.toBeDefined();
  });

  test.each([{ write: true }, { read: false }, { delete: "owner" }, { create: [" "] }, { update: [1] }])(
    "rejects malformed operation map %j", (map) => {
      expect(() => mcpOperations(invoice(map))).toThrow("LineItem.mcp");
    }
  );

  test("the controller accepts PostgREST only, and the list tool's text comes from the library", async () => {
    const all = await controller(invoice(true), jwt);
    expect(all).toContain("dialects: ['postgrest'],");
    // No description of its own: @apso/mcp writes it from the route's
    // documented PostgREST parameters.
    expect(all).toContain("@McpTool({ name: 'list_line_items' })");
    expect(all).not.toContain("Supports filter, sort, join");
    // The entity is the model, so each column is a documented filter and a tool argument.
    expect(all).toMatch(/import { (\w+) } from '\.\/\1\.entity';/);
    expect(all).not.toContain("alwaysPaginate");
  });

  test("rejects an unknown operation, and does not need auth", async () => {
    expect(() => mcpOperations(invoice(["write"]))).toThrow("LineItem.mcp must be true or a list of");
    expect(() => mcpOperations(invoice("yes"))).toThrow("LineItem.mcp must be true or a list of");
    expect(await controller(invoice(true))).toContain("@McpTool({ name: 'list_line_items' })");
  });

});

describe.each(["python", "go"] as const)("mcp in a %s service", (language) => {
  const names = ["list_line_items", "get_line_item", "create_line_item", "update_line_item", "delete_line_item"];
  // Python marks the routes; Go lists the tools next to the MCP endpoint.
  const tools = async (entity: Entity, auth?: AuthConfig) => {
    const g = generator(language, [entity]);
    const files =
      language === "python"
        ? await g.generateController({ entity, relationships: [], relationshipMap: {}, allEntities: [entity], apiType: "rest", auth })
        : await g.generateGuards([entity], auth, {});
    return files.find((f) => f.path === (language === "python" ? "routers/lineitem.py" : "routes/mcp.go"))?.content ?? "";
  };

  test("the tool names match TypeScript, and only opted-in operations are tools", async () => {
    const all = await tools(invoice(true), jwt);
    for (const name of names) expect(all).toContain(`"${name}"`);
    const readOnly = await tools(invoice(["read"]), jwt);
    expect(readOnly).toContain('"list_line_items"');
    expect(readOnly).toContain('"get_line_item"');
    expect(readOnly).not.toContain("create_line_item");
    expect(readOnly).not.toContain("delete_line_item");
    const off = await tools(invoice(), jwt);
    for (const name of names) expect(off).not.toContain(name);
  });

  test("the endpoint is generated only when an entity opts in", async () => {
    const file = language === "python" ? "mcp.py" : "routes/mcp.go";
    const on = await generator(language, [invoice(true)]).generateGuards([invoice(true)], jwt, {});
    const endpoint = on.find((f) => f.path === file)!.content;
    expect(endpoint).toContain("oauth-protected-resource");
    // Go names the issuer in the file; Python imports it from auth.py.
    expect(endpoint).toContain(language === "python" ? '[p["issuer"] for p in _PROVIDERS]' : "https://issuer.example.com/");
    const off = await generator(language, [invoice()]).generateGuards([invoice()], jwt, {});
    expect(off.some((f) => f.path === file)).toBe(false);
    // mcp no longer needs an auth block in any language (apsoai/cli#232).
    await expect(generator(language, [invoice(true)]).generateGuards([invoice(true)], undefined, {})).resolves.toBeDefined();
  });

  test("a token issued for the MCP endpoint's URL is an accepted audience", async () => {
    const files = await generator(language, [invoice(true)]).generateGuards([invoice(true)], jwt, {});
    expect(files.find((f) => /auth\.(py|go)$/.test(f.path))!.content).toContain("MCP_RESOURCE_URL");
  });

  // apsoai/cli#232: /mcp for signed-in users, /mcp/internal for service callers.
  const addresses = async (auth?: AuthConfig) => {
    const files = await generator(language, [invoice(true)]).generateGuards([invoice(true)], auth, {});
    return {
      endpoint: files.find((f) => f.path === (language === "python" ? "mcp.py" : "routes/mcp.go"))!.content,
      auth: files.find((f) => /auth\.(py|go)$/.test(f.path))!.content,
    };
  };
  // The lines that mount each address, and what the external one needs.
  const internal = language === "python" ? "Route(MCP_PATH + INTERNAL, endpoint=Endpoint(INTERNAL))" : 'serve(mcpInternal, internalIssuer != "", "Authorization")';
  const external = language === "python" ? 'Route(MCP_PATH, endpoint=Endpoint(""))' : 'serve("", true, "x-api-key", "x-apso-service-token")';
  const issuers = language === "python" ? "_PROVIDERS" : "mcpIssuers";

  test("with sign-in both addresses are served, each without the other's credential", async () => {
    const { endpoint } = await addresses(jwt);
    expect(endpoint).toContain(internal);
    expect(endpoint).toContain(external);
    // Python drops the headers an address does not read in one place; Go names them where it mounts the address.
    if (language === "python")
      expect(endpoint).toContain('self.ignored = {b"authorization"} if suffix else {b"x-api-key", b"x-apso-service-token"}');
  });

  test("with no auth block only the internal address is served", async () => {
    const { endpoint } = await addresses();
    expect(endpoint).toContain(internal);
    expect(endpoint).not.toContain(external);
    expect(endpoint).not.toContain(issuers);
  });

  test("the internal address names Apso sign-in only when the platform sets its issuer", async () => {
    const { endpoint } = await addresses();
    expect(endpoint).toContain("APSO_INTERNAL_AUTH_ISSUER");
    expect(endpoint).toContain(language === "python" ? "if INTERNAL_ISSUER:" : 'if internalIssuer != "" {');
  });

  test("a gateway token for an Apso user (sub user:<id>) is a service caller, like one for a key", async () => {
    const { auth } = await addresses();
    expect(auth).toContain('"user:"');
    expect(auth).toContain('"apikey:"');
  });
});

// A project with one entry point file and a pyproject.toml.
const app = (file: string, text: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-mcp-wiring-"));
  fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
  fs.writeFileSync(path.join(dir, "pyproject.toml"), 'dependencies = [\n    "fastapi>=0.109.0",\n]\n');
  return dir;
};

describe("ensureAppMcpWiring", () => {

  test("python: adds the SDK and mounts after the generated router, once", () => {
    const dir = app("app/main.py", "app = FastAPI()\napp.include_router(autogen_router)\n");
    expect(ensureAppMcpWiring(dir, "python")).toEqual(["pyproject.toml", path.join("app", "main.py")]);
    const main = fs.readFileSync(path.join(dir, "app/main.py"), "utf8");
    expect(main.indexOf("mount_mcp(app)")).toBeGreaterThan(main.indexOf("app.include_router(autogen_router)"));
    expect(fs.readFileSync(path.join(dir, "pyproject.toml"), "utf8")).toContain('"mcp>=2.3,<3"');
    expect(ensureAppMcpWiring(dir, "python")).toEqual([]);
  });

  test("go: mounts after the generated routes, once", () => {
    const dir = app("cmd/main.go", "\tapi := r.Group(\"/api\")\n\troutes.RegisterAllRoutes(api, db)\n");
    expect(ensureAppMcpWiring(dir, "go")).toEqual([path.join("cmd", "main.go")]);
    expect(fs.readFileSync(path.join(dir, "cmd/main.go"), "utf8")).toContain("routes.MountMCP(r, api)");
    expect(ensureAppMcpWiring(dir, "go")).toEqual([]);
  });

  test("an entry point it does not recognise is left alone, with the lines to add", () => {
    const py = app("app/main.py", "app = make_app()\n");
    expect(() => ensureAppMcpWiring(py, "python")).toThrow("mount_mcp(app)");
    expect(fs.readFileSync(path.join(py, "app/main.py"), "utf8")).toBe("app = make_app()\n");
    const go = app("cmd/main.go", "package main\n");
    expect(() => ensureAppMcpWiring(go, "go")).toThrow("routes.MountMCP");
  });
});

// apsoai/cli#495: the MCP SDK version in go.mod, and the Host header setting.
describe("a Go service with the MCP SDK", () => {
  const SDK = "github.com/modelcontextprotocol/go-sdk";
  const EMPTY = "module app\n\ngo 1.25.0\n";
  const auth = { provider: "jwt", jwt: { issuer: "https://issuer.example.com/", audience: "api" } };
  const note = { name: "Note", fields: [{ name: "title", type: "text" }] };
  const withMcp = { entities: [{ ...note, mcp: true }] };

  // Run the generate command in a Go project with this go.mod.
  const generate = async (goMod: string, extra: object) => {
    const dir = app("cmd/main.go", GO_MAIN);
    fs.writeFileSync(path.join(dir, "go.mod"), goMod);
    fs.writeFileSync(
      path.join(dir, ".apsorc"),
      JSON.stringify({ version: 2, rootFolder: ".", language: "go", apiType: "Rest", auth, relationships: [], ...extra })
    );
    const output: string[] = [];
    const log = jest.spyOn(console, "log").mockImplementation((text?: unknown) => {
      output.push(String(text));
    });
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await Generate.run(["--language", "go"]);
      const read = (file: string) => fs.readFileSync(path.join(dir, file)).toString();
      const updated = /\(updated ([^)]*)\)/.exec(output.join("\n"))?.[1].split(", ") ?? [];
      return { goMod: read("go.mod"), updated, read };
    } finally {
      process.chdir(cwd);
      log.mockRestore();
    }
  };

  test.each([
    ["an entity with mcp set to true", withMcp],
    ["a storage bucket and no entity that has mcp", { entities: [note], storage: { buckets: [{ name: "invoices" }] } }],
  ])("[495.6] pins the SDK version in go.mod for %s", async (_name, extra) => {
    const { goMod, updated } = await generate(EMPTY, extra);
    expect(goMod).toBe(`${EMPTY}\nrequire ${SDK} v1.9.1\n`);
    expect(updated).toContain("go.mod");
  });

  test.each([
    ["v1.4.1", "v1.9.1"],
    ["v1.4.1 // indirect", "v1.9.1 // indirect"],
    ["v1.9.1-pre.1", "v1.9.1"],
    ["v1.9.1", "v1.9.1"],
    ["v1.10.0", "v1.10.0"],
    ["v1.10.0-rc.1", "v1.10.0-rc.1"],
  ])("[495.8] applies the minimum version to a go.mod that requires %s", async (declared, result) => {
    for (const goMod of [
      (version: string) => `${EMPTY}\nrequire ${SDK} ${version}\n`,
      (version: string) => `${EMPTY}\nrequire (\n\tgithub.com/gin-gonic/gin v1.9.1\n\t${SDK} ${version}\n)\n`,
    ]) {
      // eslint-disable-next-line no-await-in-loop -- each run changes the working directory
      const generated = await generate(goMod(declared), withMcp);
      expect(generated.goMod).toBe(goMod(result));
      expect(generated.updated.includes("go.mod")).toBe(declared !== result);
    }
  });

  test.each([
    ["no storage block", {}],
    ["an empty buckets array", { storage: { buckets: [] } }],
  ])("[495.9] leaves go.mod unchanged with no mcp and %s", async (_name, extra) => {
    const { goMod, updated } = await generate(EMPTY, { entities: [note], ...extra });
    expect(goMod).toBe(EMPTY);
    expect(updated).toEqual([]);
  });

  test("[495.10] records the reason for the hosted Host header setting", async () => {
    const { read } = await generate(EMPTY, withMcp);
    const lines = read("autogen/routes/mcp.go").split("\n").map((line) => line.trim());
    const at = lines.findIndex((line) => line.startsWith("DisableLocalhostProtection:"));
    expect(lines[at]).toContain('os.Getenv("AWS_LAMBDA_FUNCTION_NAME") != ""');
    let start = at;
    while (lines[start - 1].startsWith("//")) start -= 1;
    const comment = lines.slice(start, at).join(" ");
    for (const text of ["DNS rebinding", "loopback", "token"]) expect(comment).toContain(text);
  });

  test.each([
    ["a replace block", `\nreplace (\n\t${SDK} v1.4.1 => ../go-sdk\n)\n`],
    ["an exclude block", `\nexclude (\n\t${SDK} v1.4.1\n)\n`],
    ["a replace line", `\nreplace ${SDK} v1.4.1 => ../go-sdk\n`],
    ["an exclude line", `\nexclude ${SDK} v1.4.1\n`],
    ["a comment", `\n// require ${SDK} v1.4.1\n`],
    ["a comment in a require block", `\nrequire (\n\t// ${SDK} v1.4.1\n)\n`],
    ["a longer module path", `\nrequire ${SDK}/extra v1.4.1\n`],
  ])("does not read %s as the requirement", (_name, rest) => {
    const dir = app("cmd/main.go", "routes.MountMCP(r, api)\n");
    fs.writeFileSync(path.join(dir, "go.mod"), EMPTY + rest);
    expect(ensureAppMcpWiring(dir, "go")).toEqual(["go.mod"]);
    expect(fs.readFileSync(path.join(dir, "go.mod")).toString()).toBe(`${EMPTY}${rest}\nrequire ${SDK} v1.9.1\n`);
    expect(ensureAppMcpWiring(dir, "go")).toEqual([]);
  });

  test("a go.mod with no newline at its end gets the requirement on its own line", () => {
    const dir = app("cmd/main.go", "routes.MountMCP(r, api)\n");
    fs.writeFileSync(path.join(dir, "go.mod"), EMPTY.trimEnd());
    expect(ensureAppMcpWiring(dir, "go")).toEqual(["go.mod"]);
    expect(fs.readFileSync(path.join(dir, "go.mod")).toString()).toBe(`${EMPTY}\nrequire ${SDK} v1.9.1\n`);
  });
});

const project = (bootstrap: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-mcp-wiring-"));
  fs.mkdirSync(path.join(dir, "src/config"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: {} }));
  fs.writeFileSync(path.join(dir, "src/config/nest-app.config.ts"), bootstrap);
  return dir;
};

describe("ensureMcpWiring", () => {
  const template = "const document = SwaggerModule.createDocument(app, options);\n  SwaggerModule.setup('_docs', app, document);\n";

  test("adds the package and the mount call once", () => {
    const dir = project(template);
    expect(ensureMcpWiring(dir, "src")).toEqual(["package.json", path.join("src", "config", "nest-app.config.ts")]);
    const bootstrap = fs.readFileSync(path.join(dir, "src/config/nest-app.config.ts"), "utf8");
    expect(bootstrap).toContain("import { mountMcp } from '@apso/mcp';");
    expect(bootstrap).toContain("mountMcp(app, document);");
    expect(JSON.parse(String(fs.readFileSync(path.join(dir, "package.json")))).dependencies["@apso/mcp"]).toBe("0.5.0");
    expect(ensureMcpWiring(dir, "src")).toEqual([]);
  });

  test("a bootstrap it does not recognise is left alone, with the lines to add", () => {
    const dir = project("export async function configureNestApp() {}\n");
    expect(() => ensureMcpWiring(dir, "src")).toThrow("call mountMcp(app, document)");
    expect(fs.readFileSync(path.join(dir, "src/config/nest-app.config.ts"), "utf8")).not.toContain("mountMcp");
  });
});

const guards = async (entity: Entity, auth?: AuthConfig) => {
  const files = await generator("typescript", [entity]).generateGuards([entity], auth, {});
  const file = (name: string) => files.find((f) => f.path === `guards/${name}`)?.content ?? "";
  return { guard: file("auth.guard.ts"), key: file("key.guard.ts"), module: file("guards.module.ts") };
};

// The body of one method of the generated key guard.
const method = (key: string, name: string) => key.slice(key.indexOf(`async ${name}(`)).split("\n  }\n")[0];

// apsoai/cli#232: /mcp for signed-in users, /mcp/internal for service callers.
describe("the two MCP addresses of a TypeScript service", () => {
  test("with sign-in, /mcp checks the user's token only and never the key", async () => {
    const { guard, key, module } = await guards(invoice(true), jwt);
    expect(key).toContain("provide: 'APSO_MCP_AUTH'");
    expect(key).toContain("inject: [ApiKeyGuard]");
    expect(key).toContain("verify: (request: any) => guard.authenticate(request)");
    const external = method(key, "authenticate");
    expect(external).toContain("this.authGuard.authenticate(request)");
    expect(external).not.toContain("serviceCaller");
    // A key sent next to a token is not passed on to the route a tool calls.
    expect(key).toContain("ignoredHeaders: ['x-api-key', 'x-apso-service-token']");
    expect(guard).toContain("process.env.MCP_RESOURCE_URL");
    expect(module).toContain("McpAuthProvider,");
  });

  test("/mcp/internal takes service callers only, with or without sign-in", async () => {
    for (const auth of [jwt, undefined]) {
      // eslint-disable-next-line no-await-in-loop -- each service is generated in turn
      const { key, module } = await guards(invoice(true), auth);
      expect(key).toContain("provide: 'APSO_MCP_INTERNAL_AUTH'");
      expect(key).toContain("verify: (request: any) => guard.authenticateInternal(request)");
      const internal = method(key, "authenticateInternal");
      expect(internal).toContain("await this.serviceCaller(request)");
      expect(internal).not.toContain("authGuard");
      expect(internal).toContain("this.refuse(request, NO_SOURCE, 'no key source');");
      // Apso sign-in is named only when the platform sets its issuer.
      expect(key).toContain("process.env.APSO_INTERNAL_AUTH_ISSUER ? [process.env.APSO_INTERNAL_AUTH_ISSUER] : []");
      expect(key).toContain("process.env.MCP_RESOURCE_URL.replace(/\\/$/, '')}/internal");
      expect(module).toContain("McpInternalAuthProvider,");
    }
  });

  test("with no auth block there is no external address", async () => {
    const { guard, key, module } = await guards(invoice(true));
    expect(guard).toBe("");
    expect(key).not.toContain("APSO_MCP_AUTH'");
    expect(key).not.toContain("async authenticate(");
    expect(module).not.toContain(" McpAuthProvider");
  });

  test("no MCP tools means neither address", async () => {
    const plain = await guards(invoice(), jwt);
    expect(plain.key).not.toContain("APSO_MCP");
    expect(plain.guard).toContain("async authenticate(request: any)");
    expect(plain.module).not.toContain("AuthProvider");
  });

  test("the library version includes OAuth scopes in sign-in challenges", () => {
    expect(MCP_DEP["@apso/mcp"]).toBe("0.5.0");
  });
});
