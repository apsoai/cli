import { describe, expect, test } from "@jest/globals";
import { parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { buildModel } from "../../../src/lib/access/cases";
import { GoGenerator } from "../../../src/lib/generators/go";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";

const auth = {
  provider: "jwt",
  claims: { userId: "sub", workspaceId: "org_id", roles: "roles" },
};

describe("TypeScript OneToOne FK property and ManyToOne+ManyToMany coexistence (apsoai/cli#408)", () => {
  test.each([undefined, "owner"] as const)(
    "owning OneToOne has the FK property (to_name=%s)",
    async (toName) => {
      const expectedKey = toName ? "ownerId" : "organizationId";
      const parsed = parseApsorcV2({
        version: 2,
        rootFolder: "src",
        apiType: "Rest",
        auth,
        entities: [
          { name: "Organization", fields: [{ name: "title", type: "text" }] },
          {
            name: "BillingSettings",
            scopeBy: expectedKey,
            fields: [{ name: "title", type: "text" }],
          },
        ],
        relationships: [
          {
            from: "BillingSettings",
            to: "Organization",
            type: "OneToOne",
            ...(toName ? { to_name: toName } : {}),
          },
        ],
      } as any);
      const gen = new TypeScriptGenerator({
        language: "typescript",
        rootFolder: "src",
        apiType: "rest",
        entities: parsed.entities,
        relationshipMap: parsed.relationshipMap,
        auth: auth as any,
      });
      const files = await gen.generateEntity({
        entity: parsed.entities[1],
        relationships: parsed.relationshipMap.BillingSettings,
        allEntities: parsed.entities,
        apiType: "rest",
      });
      const entitySrc = files[0].content;
      expect(entitySrc).toContain(`@JoinColumn({ name: '${expectedKey}' })`);
      expect(entitySrc).toContain(`${expectedKey}: number;`);

      const dtoFiles = await gen.generateDto({
        entity: parsed.entities[1],
        relationships: parsed.relationshipMap.BillingSettings,
        allEntities: parsed.entities,
        apiType: "rest",
        auth: auth as any,
      });
      const dtoSrc = dtoFiles[0].content;
      expect(dtoSrc).toContain(`${expectedKey}?: number;`);
    }
  );

  test("bi_directional OneToOne emits the FK property only on the owning side", async () => {
    const parsed = parseApsorcV2({
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      entities: [
        { name: "Organization", fields: [{ name: "title", type: "text" }] },
        { name: "BillingSettings", fields: [{ name: "title", type: "text" }] },
      ],
      relationships: [
        {
          from: "BillingSettings",
          to: "Organization",
          type: "OneToOne",
          bi_directional: true,
        },
        {
          from: "Organization",
          to: "BillingSettings",
          type: "OneToOne",
          bi_directional: true,
          to_name: "billingSettings",
        },
      ],
    } as any);
    const gen = new TypeScriptGenerator({
      language: "typescript",
      rootFolder: "src",
      apiType: "rest",
      entities: parsed.entities,
      relationshipMap: parsed.relationshipMap,
    });
    const owningFiles = await gen.generateEntity({
      entity: parsed.entities[1],
      relationships: parsed.relationshipMap.BillingSettings,
      allEntities: parsed.entities,
      apiType: "rest",
    });
    const owning = owningFiles[0].content;
    const inverseFiles = await gen.generateEntity({
      entity: parsed.entities[0],
      relationships: parsed.relationshipMap.Organization,
      allEntities: parsed.entities,
      apiType: "rest",
    });
    const inverse = inverseFiles[0].content;

    expect(owning).toContain("organizationId: number;");
    expect(inverse).not.toContain("billingSettingsId");
  });

  test.each([
    [
      "ManyToOne first",
      [
        { from: "Tag", to: "Organization", type: "ManyToOne" },
        { from: "Tag", to: "Organization", type: "ManyToMany" },
      ],
    ],
    [
      "ManyToMany first",
      [
        { from: "Tag", to: "Organization", type: "ManyToMany" },
        { from: "Tag", to: "Organization", type: "ManyToOne" },
      ],
    ],
  ])(
    "ManyToOne and ManyToMany to the same entity keep the ManyToOne FK (%s)",
    async (_label, rels) => {
      const parsed = parseApsorcV2({
        version: 2,
        rootFolder: "src",
        apiType: "Rest",
        auth,
        entities: [
          { name: "Organization", fields: [{ name: "name", type: "text" }] },
          {
            name: "Tag",
            scopeBy: "organizationId",
            fields: [{ name: "label", type: "text" }],
          },
        ],
        relationships: rels,
      } as any);
      const gen = new TypeScriptGenerator({
        language: "typescript",
        rootFolder: "src",
        apiType: "rest",
        entities: parsed.entities,
        relationshipMap: parsed.relationshipMap,
        auth: auth as any,
      });
      expect(
        gen.validateConfig({
          language: "typescript",
          rootFolder: "src",
          apiType: "rest",
          entities: parsed.entities,
          relationshipMap: parsed.relationshipMap,
          auth: auth as any,
        }).errors
      ).toEqual([]);

      const entityFiles = await gen.generateEntity({
        entity: parsed.entities[1],
        relationships: parsed.relationshipMap.Tag,
        allEntities: parsed.entities,
        apiType: "rest",
      });
      const entitySrc = entityFiles[0].content;
      expect(entitySrc).toContain("organizationId: number;");
      expect(entitySrc).toContain("organization: Organization;");
      expect(entitySrc).toContain("organizations: Organization[];");
    }
  );

  test("Python and Go OneToOne models keep their existing FK fields", async () => {
    const parsed = parseApsorcV2({
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      entities: [
        { name: "Organization", fields: [{ name: "title", type: "text" }] },
        {
          name: "BillingSettings",
          scopeBy: "organizationId",
          fields: [{ name: "title", type: "text" }],
        },
      ],
      relationships: [
        { from: "BillingSettings", to: "Organization", type: "OneToOne" },
      ],
    } as any);

    const py = new PythonGenerator({
      language: "python",
      rootFolder: "src",
      apiType: "rest",
      entities: parsed.entities,
      relationshipMap: parsed.relationshipMap,
    });
    const pyFiles = await py.generateEntity({
      entity: parsed.entities[1],
      relationships: parsed.relationshipMap.BillingSettings,
      allEntities: parsed.entities,
      apiType: "rest",
    });
    expect(pyFiles[0].content).toContain("organizationId");

    const go = new GoGenerator({
      language: "go",
      rootFolder: "src",
      apiType: "rest",
      entities: parsed.entities,
      relationshipMap: parsed.relationshipMap,
    });
    const goFiles = await go.generateEntity({
      entity: parsed.entities[1],
      relationships: parsed.relationshipMap.BillingSettings,
      allEntities: parsed.entities,
      apiType: "rest",
    });
    expect(goFiles[0].content).toContain("OrganizationID");
  });

  test("access test model covers userId-scoped OneToOne entities instead of skipping them", () => {
    const parsed = parseApsorcV2({
      version: 2,
      rootFolder: "src",
      apiType: "Rest",
      auth,
      entities: [
        { name: "User", fields: [{ name: "name", type: "text" }] },
        {
          name: "Note",
          scopeBy: "userId",
          fields: [{ name: "title", type: "text" }],
        },
      ],
      relationships: [{ from: "Note", to: "User", type: "OneToOne" }],
    } as any);

    const model = buildModel(
      parsed.entities,
      parsed.relationshipMap,
      "typescript",
      {}
    );
    const note = model.entities.find((e) => e.name === "Note");
    expect(note?.userScope).toEqual({ field: "userId", bypassRoles: [] });
    expect(model.skipped.find((s) => s.name === "Note")).toBeUndefined();
  });
});
