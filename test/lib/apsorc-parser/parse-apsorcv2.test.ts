/* eslint-disable  camelcase */
import { expect } from "@jest/globals";
import {
  ApsorcNamingError,
  ApsorcType,
  parseApsorcV2,
} from "../../../src/lib/apsorc-parser";
import apsorc from "../../apsorc-json/apsorc.v2.json";

describe("test parseApsorcV2", () => {
  test("version 2 apsorc returns", () => {
    const result = parseApsorcV2(apsorc as ApsorcType);
    const expectedResult = {
      entities: [
        {
          name: "User",
          created_at: true,
          updated_at: true,
          fields: [
            {
              name: "cognito_id",
              type: "text",
              unique: true,
            },
            {
              name: "email",
              type: "text",
              length: 255,
              is_email: true,
            },
            {
              name: "fullName",
              type: "text",
              nullable: true,
            },
          ],
        },
        {
          name: "Workspace",
          created_at: true,
          updated_at: true,
          fields: [
            {
              name: "name",
              type: "text",
            },
          ],
        },
        {
          name: "WorkspaceUser",
          created_at: true,
          updated_at: true,
          fields: [
            {
              name: "email",
              type: "text",
              length: 255,
              is_email: true,
            },
            {
              name: "invite_code",
              type: "text",
              length: 64,
            },
            {
              name: "role",
              type: "enum",
              values: ["User", "Admin"],
              default: "Admin",
            },
            {
              name: "status",
              type: "enum",
              values: ["Active", "Invited", "Inactive", "Deleted"],
            },
            {
              name: "activeAt",
              type: "date",
              nullable: true,
            },
          ],
        },
        {
          name: "Application",
          created_at: true,
          updated_at: true,
          fields: [
            {
              name: "name",
              type: "text",
            },
            {
              name: "status",
              type: "enum",
              values: ["Active", "Deleted"],
            },
          ],
        },
        {
          name: "ApplicationService",
          created_at: true,
          updated_at: true,
          fields: [
            {
              name: "name",
              type: "text",
            },
            {
              name: "status",
              type: "enum",
              values: ["Active", "Draft", "Archived"],
            },
            {
              name: "build_status",
              type: "enum",
              values: [
                "New",
                "ReadyToBuild",
                "Building",
                "BuildDone",
                "Scaffolding",
                "Ready",
              ],
              default: "New",
            },
            {
              name: "subdomain",
              type: "text",
              unique: true,
              nullable: true,
            },
            {
              name: "deployment_location",
              type: "text",
              default: "us-west-2",
            },
            {
              name: "service_type",
              type: "enum",
              values: ["Shared", "Standalone"],
            },
            {
              name: "stack_id",
              type: "text",
              nullable: true,
            },
            {
              name: "environment_name",
              type: "text",
              nullable: true,
            },
            {
              name: "infrastructure_details",
              type: "json",
              nullable: true,
            },
            {
              name: "apsorc",
              type: "json-plain",
              nullable: true,
            },
          ],
        },
        {
          name: "ApplicationServiceApiKey",
          created_at: true,
          updated_at: true,
          fields: [
            {
              name: "name",
              type: "text",
            },
            {
              name: "access_rights",
              type: "enum",
              values: ["FullAccess", "ReadOnly"],
            },
            {
              name: "expires_at",
              type: "date",
            },
            {
              name: "status",
              type: "enum",
              values: ["Active", "Inactive"],
            },
            {
              name: "key",
              type: "text",
            },
          ],
        },
        {
          name: "ApplicationServiceMetric",
          created_at: true,
          fields: [
            {
              name: "metric_type",
              type: "enum",
              values: ["Bandwidth", "Request", "Error"],
            },
            {
              name: "date",
              type: "date",
            },
            {
              name: "value",
              type: "integer",
            },
          ],
          indexes: [
            {
              fields: ["applicationServiceId", "metric_type", "date"],
              unique: true,
            },
          ],
        },
        {
          name: "InfrastructureStack",
          created_at: true,
          updated_at: true,
          fields: [
            {
              name: "stackId",
              type: "text",
            },
            {
              name: "stack_type",
              type: "enum",
              values: ["network", "database"],
            },
            {
              name: "status",
              type: "enum",
              values: [
                "new",
                "creating",
                "created",
                "active",
                "inactive",
                "destroyed",
              ],
            },
            {
              name: "details",
              type: "json",
              nullable: true,
            },
          ],
        },
        {
          name: "SchemaTemplate",
          created_at: true,
          updated_at: true,
          fields: [
            { name: "name", type: "text", nullable: false },
            { name: "description", type: "text", nullable: true },
            { name: "logoURL", type: "text", nullable: true },
            { name: "apsorc", type: "json-plain", nullable: false },
          ],
        },
      ],
      relationshipMap: {
        Application: [
          {
            biDirectional: true,
            cascadeDelete: false,
            index: true,
            inverseReferenceName: "Application",
            name: "Workspace",
            nullable: false,
            referenceName: "Workspace",
            type: "ManyToOne",
          },
          {
            biDirectional: true,
            inverseReferenceName: "Application",
            name: "ApplicationService",
            referenceName: "ApplicationService",
            type: "OneToMany",
          },
          {
            biDirectional: true,
            cascadeDelete: false,
            index: false,
            inverseReferenceName: "Application",
            name: "User",
            nullable: false,
            referenceName: "owner",
            type: "ManyToOne",
          },
        ],
        ApplicationService: [
          {
            biDirectional: true,
            cascadeDelete: false,
            index: false,
            inverseReferenceName: "ApplicationService",
            name: "Application",
            nullable: false,
            referenceName: "Application",
            type: "ManyToOne",
          },
          {
            biDirectional: true,
            inverseReferenceName: "ApplicationService",
            name: "ApplicationServiceApiKey",
            referenceName: "ApplicationServiceApiKey",
            type: "OneToMany",
          },
          {
            biDirectional: true,
            inverseReferenceName: "ApplicationService",
            name: "ApplicationServiceMetric",
            referenceName: "ApplicationServiceMetric",
            type: "OneToMany",
          },
          {
            biDirectional: true,
            cascadeDelete: false,
            index: false,
            inverseReferenceName: "ApplicationService",
            name: "InfrastructureStack",
            nullable: true,
            referenceName: "networkStack",
            type: "ManyToOne",
          },
          {
            biDirectional: true,
            cascadeDelete: false,
            index: false,
            inverseReferenceName: "ApplicationService",
            name: "InfrastructureStack",
            nullable: true,
            referenceName: "databaseStack",
            type: "ManyToOne",
          },
        ],
        ApplicationServiceApiKey: [
          {
            biDirectional: true,
            cascadeDelete: false,
            index: false,
            inverseReferenceName: "ApplicationServiceApiKey",
            name: "ApplicationService",
            nullable: false,
            referenceName: "ApplicationService",
            type: "ManyToOne",
          },
        ],
        ApplicationServiceMetric: [
          {
            biDirectional: true,
            cascadeDelete: false,
            index: false,
            inverseReferenceName: "ApplicationServiceMetric",
            name: "ApplicationService",
            nullable: false,
            referenceName: "ApplicationService",
            type: "ManyToOne",
          },
        ],
        InfrastructureStack: [
          {
            biDirectional: true,
            implied: true,
            inverseReferenceName: "networkStack",
            name: "ApplicationService",
            referenceName: "ApplicationService",
            type: "OneToMany",
          },
          {
            biDirectional: true,
            implied: true,
            inverseReferenceName: "databaseStack",
            name: "ApplicationService",
            referenceName: "ApplicationService",
            type: "OneToMany",
          },
          {
            index: false,
            name: "InfrastructureStack",
            nullable: true,
            referenceName: "networkStack",
            type: "ManyToOne",
          },
        ],
        User: [
          {
            biDirectional: true,
            inverseReferenceName: "User",
            name: "WorkspaceUser",
            referenceName: "WorkspaceUser",
            type: "OneToMany",
          },
          {
            biDirectional: true,
            implied: true,
            inverseReferenceName: "owner",
            name: "Application",
            referenceName: "Application",
            type: "OneToMany",
          },
        ],
        Workspace: [
          {
            biDirectional: true,
            inverseReferenceName: "Workspace",
            name: "WorkspaceUser",
            referenceName: "WorkspaceUser",
            type: "OneToMany",
          },
          {
            biDirectional: true,
            inverseReferenceName: "Workspace",
            name: "Application",
            referenceName: "Application",
            type: "OneToMany",
          },
        ],
        WorkspaceUser: [
          {
            biDirectional: true,
            cascadeDelete: false,
            index: false,
            inverseReferenceName: "WorkspaceUser",
            name: "User",
            nullable: true,
            referenceName: "User",
            type: "ManyToOne",
          },
          {
            biDirectional: true,
            cascadeDelete: false,
            index: false,
            inverseReferenceName: "WorkspaceUser",
            name: "Workspace",
            nullable: false,
            referenceName: "Workspace",
            type: "ManyToOne",
          },
        ],
      },
    };
    expect(result).toEqual(expectedResult);
  });
});

// The rules live in @apso/schema-tools (shared with apso-client-v2); its
// fixtures cover each rule. Here: parseApsorcV2 refuses on any lint error.
describe("codegen naming errors (@apso/schema-tools)", () => {
  const notes = {
    version: 2,
    entities: [
      { name: "Contact", fields: [{ name: "notes", type: "text" }] },
      { name: "Note", fields: [{ name: "body", type: "text" }] },
    ],
    relationships: [{ from: "Note", to: "Contact", type: "ManyToOne" }],
  } as unknown as ApsorcType;

  test("a field named like the inverse relationship property throws ApsorcNamingError", () => {
    expect(() => parseApsorcV2(notes)).toThrow(ApsorcNamingError);
    expect(() => parseApsorcV2(notes)).toThrow(
      'Field "notes" on entity "Contact" has the same name as the property "notes" that relationship Note ManyToOne Contact generates on "Contact". Rename the field, e.g. to "notes_text". Run "apso schema lint" to see every issue, or "apso schema lint --fix" to apply the safe fixes.'
    );
    try {
      parseApsorcV2(notes);
    } catch (error) {
      expect(error).toMatchObject({ code: "FIELD_RELATIONSHIP_COLLISION", entity: "Contact", field: "notes" });
    }
  });

  test("warnings do not block generation", () => {
    const renamed = JSON.parse(JSON.stringify(notes));
    renamed.entities[0].fields[0].name = "notes_text";
    expect(() => parseApsorcV2(renamed)).not.toThrow();
  });

  const twoEntities = (second: string, table?: string) =>
    ({
      version: 2,
      entities: [
        { name: "Member", fields: [{ name: "title", type: "text" }] },
        { name: second, ...(table ? { table } : {}), fields: [{ name: "title", type: "text" }] },
      ],
      relationships: [],
    } as unknown as ApsorcType);

  const namingError = (apsorc: ApsorcType): ApsorcNamingError => {
    try {
      parseApsorcV2(apsorc);
    } catch (error) {
      return error as ApsorcNamingError;
    }
    throw new Error("parseApsorcV2 did not throw");
  };

  test("[295.2] parseApsorcV2 throws ENTITY_TABLE_COLLISION on Member and member", () => {
    const error = namingError(twoEntities("member"));
    expect(error).toBeInstanceOf(ApsorcNamingError);
    expect(error).toMatchObject({ code: "ENTITY_TABLE_COLLISION", entity: "member" });
    expect(error.message).toContain('"Member"');
    expect(error.message).toContain('"member"');
    expect(error.message).toMatch(/table "member"/);
  });

  test("[295.5] Member and TeamMember with table member are reported as a table clash", () => {
    const error = namingError(twoEntities("TeamMember", "member"));
    expect(error).toBeInstanceOf(ApsorcNamingError);
    expect(error).toMatchObject({ code: "ENTITY_TABLE_COLLISION", entity: "TeamMember" });
    expect(error.message).toContain('"Member"');
    expect(error.message).toContain('"TeamMember"');
    expect(error.message).toMatch(/table "member"/);
  });

  test("[295.6] Member and member still clash when member sets table member_alt", () => {
    const error = namingError(twoEntities("member", "member_alt"));
    expect(error).toBeInstanceOf(ApsorcNamingError);
    expect(error).toMatchObject({ code: "ENTITY_TABLE_COLLISION", entity: "member" });
  });
});

// apsoai/cli#328: the Background of features/328.feature.
const booking = (expression: string, name = "booking_dates") => ({
  version: 2,
  rootFolder: "src",
  apiType: "Rest",
  entities: [
    { name: "Room", created_at: true, updated_at: true, fields: [{ name: "name", type: "text" }] },
    {
      name: "Booking",
      created_at: true,
      updated_at: true,
      fields: [
        { name: "start_date", type: "date" },
        { name: "end_date", type: "date" },
      ],
      checks: [{ name, expression }],
    },
  ],
  relationships: [{ from: "Booking", to: "Room", type: "ManyToOne" }],
});

const parseBooking = (expression: string, name?: string) =>
  parseApsorcV2(booking(expression, name) as unknown as ApsorcType);

describe("check expressions (@apso/schema-tools CHECK_UNKNOWN_COLUMN)", () => {

  test("[328.1] parseApsorcV2 accepts a check expression whose columns all exist", () => {
    expect(() => parseBooking("end_date IS NULL OR end_date >= start_date")).not.toThrow();
  });

  test("[328.4] parseApsorcV2 throws on a check expression with a missing column", () => {
    let error: unknown;
    try {
      parseBooking("finish_date >= start_date");
    } catch (error_) {
      error = error_;
    }
    expect(error).toBeInstanceOf(ApsorcNamingError);
    expect(error).toMatchObject({ code: "CHECK_UNKNOWN_COLUMN", entity: "Booking", field: "finish_date" });
    expect((error as Error).message).toContain("apso schema lint");
  });

  test("[328.6] parseApsorcV2 accepts a quoted relationship key column in a check expression", () => {
    expect(() => parseBooking('"roomId" IS NOT NULL AND end_date >= start_date', "booking_room")).not.toThrow();
  });
});
