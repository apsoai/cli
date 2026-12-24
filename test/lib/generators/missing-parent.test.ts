import { describe, expect, test } from "@jest/globals";
import { parentLinks } from "../../../src/lib/generators/key";
import { GoGenerator } from "../../../src/lib/generators/go";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { Entity } from "../../../src/lib/types";
import { parseRelationships } from "../../../src/lib/utils/relationships/parse";
import { schemaDdl } from "../../../src/lib/ddl";

// A write that links to a missing row answers 422 and names the entity. The
// database gives only the constraint name, so each service has a map of them.
// scripts/auth-smoke.mjs checks the answers on a running service.
const allEntities = [
  { name: "Clinic", table: "clinics", primaryKeyType: "text", fields: [{ name: "name", type: "text" }] },
  { name: "Patient", fields: [{ name: "name", type: "text" }] },
] as unknown as Entity[];
const relationshipMap = parseRelationships([
  { from: "Patient", to: "Clinic", type: "ManyToOne", to_name: "home" },
  { from: "Patient", to: "Clinic", type: "ManyToOne", to_name: "other", foreignKeyName: "patient_other_fk", nullable: true },
  { from: "Patient", to: "Patient", type: "ManyToOne", to_name: "parent", nullable: true },
] as Parameters<typeof parseRelationships>[0]);
const options = (i: number) => ({
  entity: allEntities[i],
  relationships: relationshipMap[allEntities[i].name] ?? [],
  allEntities,
  relationshipMap,
  apiType: "Rest" as const,
});

describe("the entity of each foreign key", () => {
  const links = parentLinks(allEntities[1], relationshipMap.Patient, allEntities, relationshipMap);

  test("has the constraint names that the migrations create, and the entity names", () => {
    expect(links.map(([, entity]) => entity)).toEqual(["Clinic", "Clinic", "Patient"]);
    expect(links[1][0]).toBe("patient_other_fk");
    const ddl = schemaDdl({ entities: allEntities, relationshipMap } as Parameters<typeof schemaDdl>[0]).join("\n");
    for (const [name] of links) expect(ddl).toContain(`ADD CONSTRAINT "${name}" FOREIGN KEY`);
  });

  test.each([
    ["Python", PythonGenerator, "PARENT_NOT_FOUND"],
    ["Go", GoGenerator, "utils.WriteError(err, parentsPatient)"],
  ])("%s: a service with a link has them, and one without has none", async (_name, Generator, used) => {
    const generator = new Generator({ rootFolder: "src", entities: allEntities, relationshipMap, apiType: "Rest" } as never);
    const [patient] = await generator.generateService(options(1) as never);
    const [clinic] = await generator.generateService(options(0) as never);
    for (const [name, entity] of links) expect(patient.content).toContain(`"${name}": "${entity}"`);
    expect(patient.content).toContain(used);
    expect(clinic.content).not.toContain(used);
  });
});
