import { describe, expect, test } from "@jest/globals";
import { parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { accessRuleErrors } from "../../../src/commands/schema/validate";
import { GoGenerator } from "../../../src/lib/generators/go";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { TargetLanguage } from "../../../src/lib/types";

const classes = {
  typescript: TypeScriptGenerator,
  python: PythonGenerator,
  go: GoGenerator,
} as const;

const languages: TargetLanguage[] = ["typescript", "python", "go"];

const auth = {
  provider: "jwt",
  jwt: { issuer: "https://issuer.example" },
  claims: { userId: "sub", workspaceId: "org_id", roles: "roles" },
};

async function check(
  language: TargetLanguage,
  entities: any[],
  relationships: any[] = []
) {
  const raw = {
    version: 2,
    rootFolder: "src",
    apiType: "Rest",
    language,
    auth,
    entities,
    relationships,
  };
  const parsed = parseApsorcV2(raw as any);
  const config = {
    language,
    rootFolder: "src",
    apiType: "rest",
    entities: parsed.entities,
    relationshipMap: parsed.relationshipMap,
    auth,
  } as any;
  const gen = new classes[language](config);
  const generateErrors = gen.validateConfig(config).errors;
  const validateErrors = await accessRuleErrors({
    ...parsed,
    rootFolder: "src",
    apiType: "Rest",
    language,
    auth,
  } as any);
  return { generateErrors, validateErrors };
}

describe("scopeBy must name a field or foreign key on the entity (apsoai/cli#407)", () => {
  test.each(languages)(
    "%s: refuses wrong scopeBy on a named link and suggests the to_name key",
    async (language) => {
      const { generateErrors, validateErrors } = await check(
        language,
        [
          { name: "Organization", fields: [{ name: "name", type: "text" }] },
          {
            name: "Project",
            scopeBy: "organizationId",
            fields: [{ name: "title", type: "text" }],
          },
        ],
        [
          {
            from: "Project",
            to: "Organization",
            type: "ManyToOne",
            to_name: "owner",
            index: true,
          },
        ]
      );
      expect(generateErrors).toHaveLength(1);
      expect(generateErrors[0]).toContain("Project");
      expect(generateErrors[0]).toContain("organizationId");
      expect(generateErrors[0]).toContain("ownerId");
      expect(validateErrors).toEqual(expect.arrayContaining(generateErrors));

      const ok = await check(
        language,
        [
          { name: "Organization", fields: [{ name: "name", type: "text" }] },
          {
            name: "Project",
            scopeBy: "ownerId",
            fields: [{ name: "title", type: "text" }],
          },
        ],
        [
          {
            from: "Project",
            to: "Organization",
            type: "ManyToOne",
            to_name: "owner",
            index: true,
          },
        ]
      );
      expect(ok.generateErrors).toEqual([]);
      expect(ok.validateErrors).toEqual([]);
    }
  );

  test.each(languages)(
    "%s: accepts a link with no to_name and refuses a missing key",
    async (language) => {
      const ok = await check(
        language,
        [
          { name: "Organization", fields: [{ name: "name", type: "text" }] },
          {
            name: "Project",
            scopeBy: "organizationId",
            fields: [{ name: "title", type: "text" }],
          },
        ],
        [{ from: "Project", to: "Organization", type: "ManyToOne" }]
      );
      expect(ok.generateErrors).toEqual([]);
      expect(ok.validateErrors).toEqual([]);

      const bad = await check(
        language,
        [
          { name: "Organization", fields: [{ name: "name", type: "text" }] },
          {
            name: "Project",
            scopeBy: "workspaceId",
            fields: [{ name: "title", type: "text" }],
          },
        ],
        [{ from: "Project", to: "Organization", type: "ManyToOne" }]
      );
      expect(bad.generateErrors).toHaveLength(1);
      expect(bad.generateErrors[0]).toContain("workspaceId");
      expect(bad.generateErrors[0]).toContain("organizationId");
      expect(bad.validateErrors).toEqual(expect.arrayContaining(bad.generateErrors));
    }
  );

  test.each(languages)(
    "%s: validates dotted paths through parents",
    async (language) => {
      const baseEntities = [
        { name: "Organization", fields: [{ name: "name", type: "text" }] },
        { name: "Project", fields: [{ name: "title", type: "text" }] },
        {
          name: "Task",
          scopeBy: "project.organizationId",
          fields: [{ name: "title", type: "text" }],
        },
      ];
      const ok = await check(language, baseEntities, [
        { from: "Project", to: "Organization", type: "ManyToOne" },
        { from: "Task", to: "Project", type: "ManyToOne" },
      ]);
      expect(ok.generateErrors).toEqual([]);
      expect(ok.validateErrors).toEqual([]);

      const badLast = await check(language, baseEntities, [
        { from: "Project", to: "Organization", type: "ManyToOne", to_name: "owner" },
        { from: "Task", to: "Project", type: "ManyToOne" },
      ]);
      expect(badLast.generateErrors).toHaveLength(1);
      expect(badLast.generateErrors[0]).toContain("Task");
      expect(badLast.generateErrors[0]).toContain("organizationId");
      expect(badLast.generateErrors[0]).toContain("ownerId");
      expect(badLast.validateErrors).toEqual(
        expect.arrayContaining(badLast.generateErrors)
      );

      const badFirst = await check(
        language,
        [
          { name: "Organization", fields: [{ name: "name", type: "text" }] },
          { name: "Project", fields: [{ name: "title", type: "text" }] },
          {
            name: "Task",
            scopeBy: "missing.organizationId",
            fields: [{ name: "title", type: "text" }],
          },
        ],
        [
          { from: "Project", to: "Organization", type: "ManyToOne" },
          { from: "Task", to: "Project", type: "ManyToOne" },
        ]
      );
      expect(badFirst.generateErrors).toHaveLength(1);
      expect(badFirst.generateErrors[0]).toContain("missing");
      expect(badFirst.generateErrors[0]).toContain("project");
    }
  );

  test.each(languages)(
    "%s: checks every entry in a scopeBy list",
    async (language) => {
      const bad = await check(
        language,
        [
          { name: "Organization", fields: [{ name: "name", type: "text" }] },
          {
            name: "Project",
            scopeBy: ["ownerId", "missingKey"],
            fields: [{ name: "title", type: "text" }],
          },
        ],
        [
          {
            from: "Project",
            to: "Organization",
            type: "ManyToOne",
            to_name: "owner",
          },
        ]
      );
      expect(bad.generateErrors).toHaveLength(1);
      expect(bad.generateErrors[0]).toContain("missingKey");
      expect(bad.generateErrors[0]).toContain("ownerId");
      expect(bad.validateErrors).toEqual(expect.arrayContaining(bad.generateErrors));

      const ok = await check(
        language,
        [
          { name: "Organization", fields: [{ name: "name", type: "text" }] },
          {
            name: "Project",
            scopeBy: ["ownerId", "id"],
            scopeOptions: { idIs: "tenant" },
            fields: [{ name: "title", type: "text" }],
          },
        ],
        [
          {
            from: "Project",
            to: "Organization",
            type: "ManyToOne",
            to_name: "owner",
          },
        ]
      );
      expect(ok.generateErrors).toEqual([]);
      expect(ok.validateErrors).toEqual([]);
    }
  );

  test.each(languages)(
    "%s: accepts owning OneToOne key and refuses inverse side",
    async (language) => {
      const ok = await check(
        language,
        [
          { name: "Organization", fields: [{ name: "name", type: "text" }] },
          {
            name: "BillingSettings",
            scopeBy: "organizationId",
            fields: [{ name: "title", type: "text" }],
          },
        ],
        [{ from: "BillingSettings", to: "Organization", type: "OneToOne" }]
      );
      expect(ok.generateErrors).toEqual([]);
      expect(ok.validateErrors).toEqual([]);

      const badInverse = await check(
        language,
        [
          {
            name: "Organization",
            scopeBy: "billingSettingsId",
            fields: [{ name: "name", type: "text" }],
          },
          { name: "BillingSettings", fields: [{ name: "title", type: "text" }] },
        ],
        [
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
        ]
      );
      expect(badInverse.generateErrors).toHaveLength(1);
      expect(badInverse.generateErrors[0]).toContain("billingSettingsId");
    }
  );
});
