import { createHash } from "node:crypto";
import { describe, expect, test } from "@jest/globals";
import * as Eta from "eta";
import { GoGenerator } from "../../../src/lib/generators/go";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { AuthConfig, Entity, GeneratedFile } from "../../../src/lib/types";

// A tenant table keyed by the organization ID of the sign-in, which is text
// (apsoai/cli#414), and an entity linked to it.
const auth = { provider: "clerk", jwt: { issuer: "https://clerk.example.com" } } as AuthConfig;
const { entities, relationshipMap } = parseApsorcV2({
  version: 2,
  rootFolder: "src",
  entities: [
    { name: "Clinic", primaryKeyType: "text", scopeBy: "id", scopeOptions: { tenantTable: true }, fields: [{ name: "name", type: "text" }] },
    { name: "Region", primaryKeyType: "text", fields: [{ name: "name", type: "text" }] },
    { name: "Patient", scopeBy: "clinicId", fields: [{ name: "name", type: "text" }] },
  ],
  relationships: [{ from: "Clinic", to: "Patient", type: "OneToMany" }],
} as any);

const classes = { typescript: TypeScriptGenerator, python: PythonGenerator, go: GoGenerator };
const generate = async (language: keyof typeof classes, name: string) => {
  const generator = new classes[language]({ rootFolder: "src", language, apiType: "Rest", relationshipMap } as any);
  const entity = entities.find((e: Entity) => e.name === name)!;
  const options = { entity, relationships: relationshipMap[name] ?? [], allEntities: entities, apiType: "rest", auth } as any;
  const files: GeneratedFile[] = [
    ...(await generator.generateEntity(options)),
    ...(await generator.generateDto(options)),
    ...(await generator.generateController(options)),
    ...(await generator.generateService(options)),
  ];
  const at = (part: string) => files.find((f) => f.path.includes(part))!.content;
  return { at };
};

describe("primaryKeyType text (apsoai/cli#414)", () => {
  test("[414.1] Python: the id and a link to it are strings, and the path takes any text", async () => {
    const clinic = await generate("python", "Clinic");
    expect(clinic.at("routers/")).toContain("    id: str,");
    expect(clinic.at("schemas/")).toMatch(/class Clinic\(BaseModel\):[\S\s]*\n {4}id: str\n/);
    // The service sets a scopeBy id, so a create may leave it out.
    expect(clinic.at("schemas/")).toMatch(/class ClinicCreate\(BaseModel\):[^\n]*\n[^\n]*\n {4}id: Optional\[str] = None\n/);
    expect(clinic.at("services/")).toContain('if not payload.get("id"):');
    const region = await generate("python", "Region");
    expect(region.at("schemas/")).toMatch(/class RegionCreate\(BaseModel\):[^\n]*\n[^\n]*\n {4}id: str\n/);
    const patient = await generate("python", "Patient");
    expect(patient.at("schemas/")).toContain("    clinicId: str\n");
    expect(patient.at("schemas/")).not.toMatch(/clinicId: (Optional\[)?int/);
  });

  test("[414.2] Go: the id and a link to it are strings, and the path is not parsed as a number", async () => {
    const clinic = await generate("go", "Clinic");
    expect(clinic.at("models/")).toContain('ID string `gorm:"column:id;type:text;primaryKey" json:"id"`');
    expect(clinic.at("handlers/")).not.toContain("strconv");
    expect(clinic.at("dto/")).toContain('ID string `json:"id" validate:"omitempty,excludesall=/"`');
    expect(clinic.at("services/")).toContain('setFromString(&item, "ID", v)');
    // A key from the path is always bound as a value, never read as SQL.
    expect(clinic.at("services/")).not.toContain("(&item, id)");
    expect(clinic.at("services/")).not.toContain("{}, id)");
    const region = await generate("go", "Region");
    expect(region.at("dto/")).toContain('ID string `json:"id" validate:"required,excludesall=/"`');
    const patient = await generate("go", "Patient");
    expect(patient.at("models/")).toContain('ClinicID string `gorm:"column:clinicId;type:text;not null"');
    expect(patient.at("dto/")).not.toMatch(/ClinicID \*?uint/);
  });

  test("[414.3] TypeScript: the create DTO takes a text id that is not a uuid", async () => {
    const clinic = await generate("typescript", "Clinic");
    const dto = clinic.at("dtos/");
    expect(dto).toMatch(/@IsOptional\(\)\s+@IsString\(\)\s+id\?: string;/);
  });
});

const link = (from: string, to: string) => ({ from, to, type: "OneToMany" });
const errorsOf = (language: keyof typeof classes, entityList: any[], relationships: any[], signIn: any = auth) => {
  const parsed = parseApsorcV2({ version: 2, rootFolder: "src", entities: entityList, relationships } as any);
  const config = { rootFolder: "src", language, apiType: "rest", entities: parsed.entities, relationshipMap: parsed.relationshipMap, auth: signIn } as any;
  return new classes[language](config).validateConfig(config).errors;
};

// scopeBy "id" is the caller's own row on a user table and the tenant's row on
// a tenant table (apsoai/cli#414).
describe("what scopeBy id means", () => {
  const field = [{ name: "name", type: "text" }];
  const table = (name: string, more: any = {}) => ({ name, primaryKeyType: "uuid", scopeBy: "id", fields: field, ...more });
  const note = { name: "Note", scopeBy: "userId", fields: field };
  const ticket = { name: "Ticket", scopeBy: "organizationId", fields: field };

  test("[414.5] TypeScript: a User scoped by its id generates what CLI 1.7.0 generated", async () => {
    const parsed = parseApsorcV2({
      version: 2,
      rootFolder: "src",
      entities: [table("User"), { name: "Note", scopeBy: "userId", fields: [{ name: "body", type: "text" }] }],
      relationships: [link("User", "Note")],
    } as any);
    // The Python and Go generators of the tests above turn trimming off for the
    // whole process; one CLI run makes one generator, with Eta's default.
    Eta.configure({ autoTrim: [false, "nl"] });
    const generator = new TypeScriptGenerator({ rootFolder: "src", language: "typescript", apiType: "rest", entities: parsed.entities, relationshipMap: parsed.relationshipMap, auth } as any);
    const files: GeneratedFile[] = [
      ...(await generator.generateGuards(parsed.entities, auth, parsed.relationshipMap)),
      ...(await generator.generateIndexModule(parsed.entities, "rest", { auth } as any)),
    ];
    for (const entity of parsed.entities) {
      const options = { entity, relationships: parsed.relationshipMap[entity.name] ?? [], relationshipMap: parsed.relationshipMap, allEntities: parsed.entities, apiType: "rest", auth } as any;
      for (const part of ["Entity", "Dto", "Service", "Controller", "Module"])
        // eslint-disable-next-line no-await-in-loop
        files.push(...(await (generator as any)[`generate${part}`](options)));
    }
    const text = files.map((f) => `${f.path}\n${f.content}`).sort().join("\n");
    expect(files).toHaveLength(21);
    // The hash of the same call on the published @apso/cli 1.7.0. A later change
    // to these templates changes it: check that the User scope is still "id".
    expect(createHash("sha256").update(text).digest("hex")).toBe("5888019952a486da86884a79b3e7bf6386451e2c9abd9b4a81da5937c7f8daeb");
  });

  test("[414.6] TypeScript: generate stops when a tenant link points to an entity scoped by its id with no setting", () => {
    const both = (scopeOptions?: any) => [table("User"), note, table("Organization", { scopeOptions }), ticket];
    const links = [link("User", "Note"), link("Organization", "Ticket")];
    const errors = errorsOf("typescript", both(), links);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Organization.scopeBy "id" is not clear: Ticket.scopeBy "organizationId" links to Organization');
    expect(errors[0]).toContain("Organization.scopeOptions.tenantTable");
    for (const tenantTable of [true, false]) expect(errorsOf("typescript", both({ tenantTable }), links)).toEqual([]);
    // A link with another name to a User is as unclear, so it is not guessed either.
    expect(errorsOf("typescript", [table("User"), { ...note, scopeBy: "ownerId" }], [{ ...link("User", "Note"), to_name: "owner" }, { from: "Note", to: "User", type: "ManyToOne", to_name: "owner" }])).toEqual([
      expect.stringContaining('User.scopeBy "id" is not clear: Note.scopeBy "ownerId" links to User'),
    ]);
    // A path that ends on the tenant link.
    const task = { name: "Task", scopeBy: "project.organizationId", fields: field };
    expect(errorsOf("typescript", [table("Organization"), { name: "Project", fields: field }, task], [link("Organization", "Project"), link("Project", "Task")])).toHaveLength(1);
    // Without sign-in nothing falls back to a user or a tenant.
    expect(errorsOf("typescript", both(), links, null)).toEqual([]);
    // Python and Go always compare the id with the tenant.
    for (const language of ["python", "go"] as const) expect(errorsOf(language, both(), links)).toEqual([]);
  });

  test("[414.7] tenantTable needs scopeBy id, in every language", () => {
    for (const language of ["typescript", "python", "go"] as const)
      expect(errorsOf(language, [{ ...ticket, scopeOptions: { tenantTable: true } }, table("Organization", { scopeBy: undefined })], [link("Organization", "Ticket")])).toEqual([
        'Ticket.scopeOptions.tenantTable needs "scopeBy": "id" on Ticket.',
      ]);
  });
});
