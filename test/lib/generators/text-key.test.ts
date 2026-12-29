import { describe, expect, test } from "@jest/globals";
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
    { name: "Clinic", primaryKeyType: "text", scopeBy: "id", scopeOptions: { idIs: "tenant" }, fields: [{ name: "name", type: "text" }] },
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
    // An empty id is refused with 422: no URL can reach a row with an empty key.
    const region = await generate("python", "Region");
    expect(region.at("schemas/")).toMatch(/class RegionCreate\(BaseModel\):[^\n]*\n[^\n]*\n {4}id: Annotated\[str, Field\(min_length=1\)]\n/);
    const patient = await generate("python", "Patient");
    // The link is the patient's scopeBy field, so a create may leave it out (cli#454).
    expect(patient.at("schemas/")).toContain("    clinicId: Optional[str] = None\n");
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
