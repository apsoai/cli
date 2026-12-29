import { describe, expect, test } from "@jest/globals";
import { ApsorcType } from "../../../src/lib/apsorc-parser";
import { AuthConfig } from "../../../src/lib/types";
import { generateAllFrom } from "../../helpers/generate-all";

// cli#454: a signed-in caller may leave the scopeBy field out of a create in
// every language, because the service sets it. A caller with no tenant scope
// (an API key, a bypass role) must send it.
const auth = { provider: "auth0", jwt: { issuer: "https://issuer.example/", audience: "api" } } as unknown as AuthConfig;
const apsorc = {
  version: 2,
  rootFolder: "src",
  entities: [
    { name: "Organization", fields: [{ name: "name", type: "text" }] },
    // A plain column, a length-limited one and a foreign key as the tenant.
    { name: "Project", scopeBy: "tenantId", mcp: true, fields: [{ name: "title", type: "text" }, { name: "tenantId", type: "text" }] },
    { name: "Label", scopeBy: "tenantId", fields: [{ name: "tenantId", type: "varchar", length: 40 }] },
    { name: "Invoice", scopeBy: "organizationId", fields: [{ name: "total", type: "integer" }] },
    { name: "Memo", fields: [{ name: "tenantId", type: "text" }] },
  ],
  relationships: [{ from: "Invoice", to: "Organization", type: "ManyToOne" }],
} as unknown as ApsorcType;

const between = (text: string, start: string, end: string) => text.split(start)[1].split(end)[0];

describe("a create may leave out the scopeBy field", () => {
  test("go", async () => {
    const files = await generateAllFrom("go", apsorc, { auth });
    const dto = (name: string) => between(files.get(`dto/${name}.go`)!, "Create struct {", "\n}");
    expect(dto("project")).toContain('TenantId *string `json:"tenantId,omitempty"`');
    expect(dto("project")).toMatch(/Title \*string .*validate:"required"/);
    expect(dto("label")).toContain('validate:"omitempty,max=40"');
    expect(dto("invoice")).not.toMatch(/OrganizationID .*required/);
    // Not a scope field here, so still required.
    expect(dto("memo")).toMatch(/TenantId .*validate:"required"/);

    // After the caller's tenant is set, a create with none is a 400, not a database error.
    const service = files.get("services/project.go")!;
    const guard = 'if isUnset(item, "TenantId") {\n\t\treturn nil, &utils.QueryError{Msg: "tenantId is required"}';
    expect(service).toContain(guard);
    expect(service.indexOf(guard)).toBeGreaterThan(service.indexOf('setFromString(&item, "TenantId"'));
    expect(files.get("services/invoice.go")).toContain('isUnset(item, "OrganizationID")');
    expect(files.get("services/memo.go")).not.toContain("isUnset");
    const create = between(files.get("handlers/project.go")!, ") Create(c *gin.Context)", "\n}");
    expect(create).toContain("utils.AsQueryError(err)");
  });

  test("python", async () => {
    const files = await generateAllFrom("python", apsorc, { auth });
    const schema = (name: string) => between(files.get(`schemas/${name}.py`)!, "Create(BaseModel):", "\nclass ");
    expect(schema("project")).toContain("tenantId: Optional[str] = None");
    expect(schema("project")).toMatch(/title: str\b/);
    expect(schema("label")).toContain("tenantId: Optional[str] = None");
    expect(schema("invoice")).toContain("organizationId: Optional[int] = None");
    expect(schema("memo")).toMatch(/tenantId: str\b/);
    expect(files.get("services/project.py")).toContain("self._require_tenant([payload], create=True)");
  });

  test("typescript", async () => {
    const files = await generateAllFrom("typescript", apsorc, { auth });
    const guard = [...files].find(([path]) => path.endsWith("scope.guard.ts"))![1];
    expect(guard).toContain("this.injectScopeValues(request, scopeConfig)");
    const dto = [...files].find(([path, text]) => /project/i.test(path) && text.includes("class ProjectCreate"))![1];
    const field = between(dto, "class ProjectCreate", "\n}").split("tenantId")[0].split(";").pop()!;
    expect(field).toContain("@IsOptional()");
  });
});
