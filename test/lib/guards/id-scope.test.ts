import { describe, expect, test } from "@jest/globals";
import { parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { GoGenerator } from "../../../src/lib/generators/go";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { AuthConfig, GeneratedFile } from "../../../src/lib/types";
import { accessRuleErrors } from "../../../src/commands/schema/validate";

const auth = { provider: "clerk", jwt: { issuer: "https://clerk.example.com" } } as AuthConfig;
const classes = { typescript: TypeScriptGenerator, python: PythonGenerator, go: GoGenerator };
const languages = ["typescript", "python", "go"] as const;
const name = [{ name: "name", type: "text" }];

const idIsUser = { idIs: "user" };
const idIsTenant = { idIs: "tenant" };
// User and Office are scoped by their own id, UserNote and OfficeNote through them.
const schema = (user: any = idIsUser, office: any = idIsTenant) =>
  parseApsorcV2({
    version: 2,
    rootFolder: "src",
    apiType: "Rest",
    auth,
    entities: [
      { name: "User", scopeBy: "id", scopeOptions: user, fields: name },
      { name: "UserNote", scopeBy: "user.id", scopeOptions: user, fields: name },
      { name: "Office", scopeBy: "id", scopeOptions: office, fields: name },
      { name: "OfficeNote", scopeBy: "office.id", scopeOptions: office, fields: name },
    ],
    relationships: [
      { from: "User", to: "UserNote", type: "OneToMany" },
      { from: "Office", to: "OfficeNote", type: "OneToMany" },
    ],
  } as any);

const build = async (language: (typeof languages)[number]) => {
  const parsed = schema();
  const generator = new classes[language]({ language, rootFolder: "src", apiType: "rest", entities: parsed.entities, relationshipMap: parsed.relationshipMap, auth } as any);
  const files: GeneratedFile[] = await generator.generateGuards(parsed.entities, auth, parsed.relationshipMap);
  for (const entity of parsed.entities) {
    const options = { entity, relationships: parsed.relationshipMap[entity.name] ?? [], relationshipMap: parsed.relationshipMap, allEntities: parsed.entities, apiType: "rest", auth } as any;
    // eslint-disable-next-line no-await-in-loop
    files.push(...(await generator.generateController(options)), ...(await generator.generateService(options)));
  }
  return (end: string) => files.find((f) => f.path.endsWith(end))!.content;
};

const noDecoration = () => null;
// The generated ScopeGuard with its framework imports stubbed.
const compile = (source: string) => {
  const ts = require("typescript");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true } }).outputText;
  const exported: any = {};
  class Refused extends Error {}
  const stubs = new Proxy({}, { get: (_t, key) => (String(key).endsWith("Exception") ? Refused : key === "SetMetadata" || /^(Injectable|InjectRepository)$/.test(String(key)) ? () => noDecoration : class {}) });
  // eslint-disable-next-line no-new-func
  new Function("exports", "require", js)(exported, () => stubs);
  return exported;
};

describe("a scope on an id must be explicit", () => {
  test.each(languages)("%s: generate and schema validate stop without idIs, and show the line to add", async (language) => {
    const parsed = { ...schema(undefined, { bypassRoles: ["support"] }), language, apiType: "Rest", auth } as any;
    const { entities, relationshipMap } = parsed;
    entities[0].scopeOptions = undefined;
    entities[1].scopeOptions = undefined;
    const config = { language, rootFolder: "src", apiType: "rest", entities, relationshipMap, auth } as any;
    const { errors, valid } = new classes[language](config).validateConfig(config);
    expect(valid).toBe(false);
    expect(errors).toEqual([
      'User.scopeBy "id" must say which ID it means. Add this line to User: "scopeOptions": {"idIs":"user"} for the caller\'s user ID, or "scopeOptions": {"idIs":"tenant"} for the caller\'s tenant ID.',
      expect.stringContaining('UserNote.scopeBy "user.id" must say which ID it means.'),
      expect.stringContaining('"scopeOptions": {"bypassRoles":["support"],"idIs":"tenant"}'),
      expect.stringContaining('OfficeNote.scopeBy "office.id"'),
    ]);
    expect(await accessRuleErrors(parsed)).toEqual(expect.arrayContaining(errors));
  });

  test.each(languages)("%s: idIs is checked, and is only for a scope on an id", (language) => {
    const errorsOf = (entity: any, signIn: any = auth) => {
      const parsed = parseApsorcV2({ version: 2, rootFolder: "src", entities: [{ name: "Doc", fields: name, ...entity }], relationships: [] } as any);
      const config = { language, rootFolder: "src", apiType: "rest", entities: parsed.entities, relationshipMap: parsed.relationshipMap, auth: signIn } as any;
      return new classes[language](config).validateConfig(config).errors;
    };
    expect(errorsOf({ scopeBy: "id", scopeOptions: { idIs: "owner" } })).toHaveLength(1);
    expect(errorsOf({ scopeBy: "workspaceId", scopeOptions: { idIs: "tenant" } })).toEqual([expect.stringContaining("Doc.scopeOptions.idIs is only for a scopeBy")]);
    expect(errorsOf({ scopeBy: ["workspaceId", "id"], scopeOptions: { idIs: "tenant" } })).toEqual([]);
    // With no sign-in there is no user ID or tenant ID, so the output does not change.
    expect(errorsOf({ scopeBy: "id" }, null)).toEqual([]);
  });

  test("TypeScript: the guard, the list filter, the create and the relation check use the ID that idIs names", async () => {
    const at = await build("typescript");
    const { ENTITY_SCOPES, ScopeGuard, scopeValue } = compile(at("guards/scope.guard.ts"));
    // User 1 of tenant 2. Rows 1 and 2 exist in each table.
    const auth12 = { userId: "1", workspaceId: "2", organizationId: "2", roles: [] };
    const request = (extra: any = {}) => ({ auth: auth12, user: { id: "1", ...auth12 }, workspaceId: "2", organizationId: "2", ...extra });
    const rows: Record<string, any[]> = {
      user: [{ id: 1 }, { id: 2 }],
      office: [{ id: 1 }, { id: 2 }],
      userNote: [{ id: 1, user: { id: 1 } }, { id: 2, user: { id: 2 } }],
      officeNote: [{ id: 1, office: { id: 1 } }, { id: 2, office: { id: 2 } }],
    };
    const guard = Object.create(ScopeGuard.prototype);
    guard.asColumnValues = (_m: any, key: any) => key;
    for (const [table, list] of Object.entries(rows))
      guard[`${table}Repository`] = { metadata: { relations: [] }, findOne: async ({ where }: any) => list.find((r) => String(r.id) === String(where.id)) ?? null };
    for (const [route, own] of [["users", 1], ["usernotes", 1], ["offices", 2], ["officenotes", 2]] as const)
      for (const id of [1, 2])
        // eslint-disable-next-line no-await-in-loop
        expect([route, id, await guard.verifyResourceAccess(route, { id: String(id) }, request(), ENTITY_SCOPES[route])]).toEqual([route, id, id === own]);
    for (const [route, own] of [["users", "1"], ["offices", "2"]]) {
      const create = request({ body: { id: "9" } });
      guard.injectScopeValues(create, ENTITY_SCOPES[route]);
      expect((create as any).body.id).toBe(own);
    }
    // The database numbers these rows, so a create cannot use the caller's ID and is refused.
    expect(ENTITY_SCOPES.users.scopes[0].generated).toBe(true);
    guard.reflector = { getAllAndOverride: () => false };
    guard.checkListScopes = () => null;
    guard.checkBody = async () => null;
    guard.loadNestedScopes = async () => null;
    const post = (path: string) =>
      guard.canActivate({ getHandler: () => null, getClass: () => null, switchToHttp: () => ({ getRequest: () => request({ method: "POST", params: {}, body: { name: "x" }, route: { path } }) }) });
    await expect(post("/Users")).rejects.toThrow("only a service caller can create it");
    await expect(post("/UserNotes")).resolves.toBe(true);
    // One key everywhere: the controller's filter and create, and RelationAccess.
    for (const [entity, key] of [["User", "id:user"], ["Office", "id:tenant"]]) {
      const controller = at(`${entity}.controller.ts`);
      expect(controller).toContain(`id: scopeFilter(req, '${key}', 'integer')`);
      expect(controller).toContain(`scopePersist(req, 'id', '${key}')`);
      const table = JSON.parse(at("relations.interceptor.ts").match(/RELATION_SCOPES: Record<string, RelationScope> = ([\S\s]*?\n});/)![1]);
      expect(table[entity].scope).toEqual({ id: key });
      expect(table[`${entity}Note`].nestedKeys).toEqual([key]);
    }
    // A single request.id is not the caller's ID; a list of ids still is (apsoai/cli#293).
    expect(scopeValue(request({ id: "9" }), "id:user", "integer")).toBe("1");
    expect(scopeValue(request({ id: ["1", "3"] }), "id:tenant", "integer")).toEqual(["1", "3"]);
    expect(scopeValue(request({ id: [] }), "id:tenant", "integer")).toEqual([]);
    expect(scopeValue({ auth: { userId: "1" } }, "id:tenant", "integer")).toBeUndefined();
  });

  test("Python and Go: the service, the relation table and the nested path use the ID that idIs names", async () => {
    const [py, go] = [await build("python"), await build("go")];
    expect(py("services/user.py")).toContain('"id": a.user_id,');
    expect(py("services/office.py")).toContain('"id": a.workspace_id,');
    expect(go("services/user.go")).toContain('"id": a.UserID,');
    expect(go("services/office.go")).toContain('"id": a.WorkspaceID,');
    // The model's own field, so a create can set it.
    expect(go("services/user.go")).toContain('setFromString(&item, "ID", v)');
    // Python holds the tables as JSON inside a string.
    const pyAuth = py("auth.py").replace(/\\"/g, '"');
    for (const text of [pyAuth, go("middleware/auth.go")]) {
      expect(text).toMatch(/"id": ?"userId"/);
      expect(text).toMatch(/"id": ?"workspaceId"/);
    }
    expect(go("middleware/auth.go")).toMatch(/Tenant: "id",\s+Key: +"userId"/);
    expect(go("middleware/auth.go")).toMatch(/Tenant: "id",\s+Key: +"tenant"/);
    expect(pyAuth).toContain('"tenantField":"id","source":"userId"');
    expect(pyAuth).toContain('"tenantField":"id","source":"tenant"');
  });
});
