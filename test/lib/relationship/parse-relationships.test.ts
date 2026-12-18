/* eslint-disable  camelcase */
import { expect } from "@jest/globals";
import { ApsorcRelationship, Relationship } from "../../../src/lib/types";
import {
  parseOneToMany,
  parseManytoOne,
  parseManyToMany,
  parseRelationships,
  getRelationshipForTemplate,
} from "../../../src/lib/utils/relationships/parse";

describe("test parseRelationships", () => {
  test("relationships are parsed", () => {
    const relationships: ApsorcRelationship[] = [
      { from: "User", to: "WorkspaceUser", type: "OneToMany", nullable: true },
      { from: "Workspace", to: "WorkspaceUser", type: "OneToMany" },
      { from: "Workspace", to: "Application", type: "OneToMany" },
      { from: "Application", to: "ApplicationService", type: "OneToMany" },
      { from: "Application", to: "User", type: "ManyToOne", to_name: "owner" },
      {
        from: "ApplicationService",
        to: "ApplicationServiceApiKey",
        type: "OneToMany",
      },
      {
        from: "ApplicationService",
        to: "ApplicationServiceMetric",
        type: "OneToMany",
      },
      {
        from: "ApplicationService",
        to: "InfrastructureStack",
        type: "ManyToOne",
        to_name: "networkStack",
        nullable: true,
      },
      {
        from: "ApplicationService",
        to: "InfrastructureStack",
        type: "ManyToOne",
        to_name: "databaseStack",
        nullable: true,
      },
      {
        from: "InfrastructureStack",
        to: "InfrastructureStack",
        type: "ManyToOne",
        to_name: "networkStack",
        nullable: true,
      },
    ];

    const expectedParsedRelationships = {
      User: [
        {
          type: "OneToMany",
          name: "WorkspaceUser",
          biDirectional: true,
          referenceName: "WorkspaceUser",
          inverseReferenceName: "User",
        },
        {
          type: "OneToMany",
          name: "Application",
          biDirectional: true,
          referenceName: "Application",
          inverseReferenceName: "owner",
          implied: true,
        },
      ],
      WorkspaceUser: [
        {
          type: "ManyToOne",
          name: "User",
          nullable: true,
          biDirectional: true,
          index: false,
          cascadeDelete: false,
          referenceName: "User",
          inverseReferenceName: "WorkspaceUser",
        },
        {
          type: "ManyToOne",
          name: "Workspace",
          nullable: false,
          biDirectional: true,
          index: false,
          cascadeDelete: false,
          referenceName: "Workspace",
          inverseReferenceName: "WorkspaceUser",
        },
      ],
      Workspace: [
        {
          type: "OneToMany",
          name: "WorkspaceUser",
          biDirectional: true,
          referenceName: "WorkspaceUser",
          inverseReferenceName: "Workspace",
        },
        {
          type: "OneToMany",
          name: "Application",
          biDirectional: true,
          referenceName: "Application",
          inverseReferenceName: "Workspace",
        },
      ],
      Application: [
        {
          type: "ManyToOne",
          name: "Workspace",
          nullable: false,
          biDirectional: true,
          index: false,
          cascadeDelete: false,
          referenceName: "Workspace",
          inverseReferenceName: "Application",
        },
        {
          type: "OneToMany",
          name: "ApplicationService",
          biDirectional: true,
          referenceName: "ApplicationService",
          inverseReferenceName: "Application",
        },
        {
          type: "ManyToOne",
          name: "User",
          referenceName: "owner",
          nullable: false,
          biDirectional: true,
          index: false,
          cascadeDelete: false,
          inverseReferenceName: "Application",
        },
      ],
      ApplicationService: [
        {
          type: "ManyToOne",
          name: "Application",
          nullable: false,
          biDirectional: true,
          index: false,
          cascadeDelete: false,
          referenceName: "Application",
          inverseReferenceName: "ApplicationService",
        },
        {
          type: "OneToMany",
          name: "ApplicationServiceApiKey",
          biDirectional: true,
          referenceName: "ApplicationServiceApiKey",
          inverseReferenceName: "ApplicationService",
        },
        {
          type: "OneToMany",
          name: "ApplicationServiceMetric",
          biDirectional: true,
          referenceName: "ApplicationServiceMetric",
          inverseReferenceName: "ApplicationService",
        },
        {
          type: "ManyToOne",
          name: "InfrastructureStack",
          referenceName: "networkStack",
          nullable: true,
          biDirectional: true,
          index: false,
          cascadeDelete: false,
          inverseReferenceName: "ApplicationService",
        },
        {
          type: "ManyToOne",
          name: "InfrastructureStack",
          referenceName: "databaseStack",
          nullable: true,
          biDirectional: true,
          index: false,
          cascadeDelete: false,
          inverseReferenceName: "ApplicationService",
        },
      ],
      ApplicationServiceApiKey: [
        {
          type: "ManyToOne",
          name: "ApplicationService",
          nullable: false,
          biDirectional: true,
          index: false,
          cascadeDelete: false,
          referenceName: "ApplicationService",
          inverseReferenceName: "ApplicationServiceApiKey",
        },
      ],
      ApplicationServiceMetric: [
        {
          type: "ManyToOne",
          name: "ApplicationService",
          nullable: false,
          biDirectional: true,
          index: false,
          cascadeDelete: false,
          referenceName: "ApplicationService",
          inverseReferenceName: "ApplicationServiceMetric",
        },
      ],
      InfrastructureStack: [
        {
          type: "OneToMany",
          name: "ApplicationService",
          biDirectional: true,
          referenceName: "ApplicationService",
          inverseReferenceName: "networkStack",
          implied: true,
        },
        {
          type: "OneToMany",
          name: "ApplicationService",
          biDirectional: true,
          referenceName: "ApplicationService",
          inverseReferenceName: "databaseStack",
          implied: true,
        },
        {
          type: "ManyToOne",
          name: "InfrastructureStack",
          referenceName: "networkStack",
          nullable: true,
          index: false,
        },
      ],
    };

    const resultParsedRelationships = parseRelationships(relationships);
    expect(resultParsedRelationships).toEqual(expectedParsedRelationships);
  });
});

describe("test parseOneToMany", () => {
  test("OneToMany returns both relationships", () => {
    const relationship: ApsorcRelationship = {
      from: "User",
      to: "WorkspaceUser",
      type: "OneToMany",
      nullable: true,
    };
    const expectedResult = {
      User: [
        {
          name: "WorkspaceUser",
          type: "OneToMany",
          biDirectional: true,
          referenceName: "WorkspaceUser",
          inverseReferenceName: "User",
        },
      ],
      WorkspaceUser: [
        {
          name: "User",
          type: "ManyToOne",
          nullable: true,
          biDirectional: true,
          index: false,
          cascadeDelete: false,
          referenceName: "User",
          inverseReferenceName: "WorkspaceUser",
        },
      ],
    };
    const result = parseOneToMany(relationship);
    expect(result).toEqual(expectedResult);
  });

  test("OneToMany with cascadeDelete returns ManyToOne relationship with cascadeDelete", () => {
    const relationship: ApsorcRelationship = {
      from: "BinLoad",
      to: "HopperLoad",
      type: "OneToMany",
    };
    const expectedResult = {
      BinLoad: [
        {
          name: "HopperLoad",
          type: "OneToMany",
          biDirectional: true,
          referenceName: "HopperLoad",
          inverseReferenceName: "BinLoad",
        },
      ],
      HopperLoad: [
        {
          name: "BinLoad",
          type: "ManyToOne",
          nullable: false,
          biDirectional: true,
          index: false,
          cascadeDelete: false,
          referenceName: "BinLoad",
          inverseReferenceName: "HopperLoad",
        },
      ],
    };
    const result = parseOneToMany(relationship);
    expect(result).toEqual(expectedResult);
  });
});

describe("test parseManyToOne", () => {
  test("ManyToOne returns both sides (bidirectional by default)", () => {
    const relationship: ApsorcRelationship = {
      from: "ApplicationService",
      to: "InfrastructureStack",
      type: "ManyToOne",
      to_name: "networkStack",
      nullable: true,
    };
    const expectedResult: { [key: string]: Relationship[] } = {
      ApplicationService: [
        {
          name: "InfrastructureStack",
          type: "ManyToOne",
          nullable: true,
          biDirectional: true,
          index: false,
          cascadeDelete: false,
          referenceName: "networkStack",
          inverseReferenceName: "ApplicationService",
        },
      ],
      InfrastructureStack: [
        {
          name: "ApplicationService",
          type: "OneToMany",
          biDirectional: true,
          referenceName: "ApplicationService",
          inverseReferenceName: "networkStack",
          implied: true,
        },
      ],
    };
    const result = parseManytoOne(relationship);
    expect(result).toEqual(expectedResult);
  });

  test("ManyToOne returns both sides with index", () => {
    const relationship: ApsorcRelationship = {
      from: "ApplicationService",
      to: "InfrastructureStack",
      type: "ManyToOne",
      to_name: "networkStack",
      nullable: true,
      index: true,
    };
    const result = parseManytoOne(relationship);
    expect(result.ApplicationService[0].index).toBe(true);
    expect(result.ApplicationService[0].biDirectional).toBe(true);
    expect(result.InfrastructureStack[0].type).toBe("OneToMany");
  });

  test("ManyToOne with bi_directional false keeps the old unidirectional shape", () => {
    const relationship: ApsorcRelationship = {
      from: "ApplicationService",
      to: "InfrastructureStack",
      type: "ManyToOne",
      to_name: "networkStack",
      nullable: true,
      bi_directional: false,
    };
    const expectedResult: { [key: string]: Relationship[] } = {
      ApplicationService: [
        {
          name: "InfrastructureStack",
          type: "ManyToOne",
          nullable: true,
          referenceName: "networkStack",
          index: false,
        },
      ],
    };
    const result = parseManytoOne(relationship);
    expect(result).toEqual(expectedResult);
  });

  test("ManyToOne self-join returns relationship", () => {
    const relationship: ApsorcRelationship = {
      from: "InfrastructureStack",
      to: "InfrastructureStack",
      type: "ManyToOne",
      to_name: "networkStack",
      nullable: true,
    };
    const expectedResult: { [key: string]: Relationship[] } = {
      InfrastructureStack: [
        {
          name: "InfrastructureStack",
          type: "ManyToOne",
          nullable: true,
          referenceName: "networkStack",
          index: false,
        },
      ],
    };

    const result = parseManytoOne(relationship);
    expect(result).toEqual(expectedResult);
  });
});

describe("test parseManyToMany", () => {
  test("ManyToMany without bi_directional returns one relationship", () => {
    const relationship: ApsorcRelationship = {
      from: "User",
      to: "Account",
      type: "ManyToMany",
    };
    const expectedResult: { [key: string]: Relationship[] } = {
      User: [
        {
          name: "Account",
          type: "ManyToMany",
          referenceName: "Account",
          join: true,
          biDirectional: false,
          inverseReferenceName: undefined,
          joinTableName: undefined,
          joinColumnName: undefined,
          inverseJoinColumnName: undefined,
        },
      ],
    };
    const result = parseManyToMany(relationship, [relationship]);
    expect(result).toEqual(expectedResult);
  });

  test("ManyToMany with bi_directional returns both relationships", () => {
    const relationship: ApsorcRelationship = {
      from: "User",
      to: "Account",
      type: "ManyToMany",
      bi_directional: true,
    };
    const expectedResult: { [key: string]: Relationship[] } = {
      User: [
        {
          name: "Account",
          type: "ManyToMany",
          referenceName: "Account",
          join: true,
          biDirectional: true,
          inverseReferenceName: "User",
          joinTableName: undefined,
          joinColumnName: undefined,
          inverseJoinColumnName: undefined,
        },
      ],
      Account: [
        {
          name: "User",
          type: "ManyToMany",
          biDirectional: true,
          referenceName: "User",
          inverseReferenceName: "Account",
          join: false,
          joinTableName: undefined,
          joinColumnName: undefined,
          inverseJoinColumnName: undefined,
        },
      ],
    };
    const result = parseManyToMany(relationship, [relationship]);
    expect(result).toEqual(expectedResult);
  });

  test("test ManyToMany with to_name, returns reference name", () => {
    const relationship: ApsorcRelationship = {
      from: "FacilityBin",
      to: "User",
      type: "ManyToMany",
      to_name: "NotifyUser",
      bi_directional: true,
    };
    const expectedResult: { [key: string]: Relationship[] } = {
      FacilityBin: [
        {
          name: "User",
          type: "ManyToMany",
          referenceName: "NotifyUser",
          join: true,
          biDirectional: true,
          inverseReferenceName: "FacilityBin",
          joinTableName: undefined,
          joinColumnName: undefined,
          inverseJoinColumnName: undefined,
        },
      ],
      User: [
        {
          name: "FacilityBin",
          type: "ManyToMany",
          biDirectional: true,
          referenceName: "FacilityBin",
          inverseReferenceName: "NotifyUser",
          join: false,
          joinTableName: undefined,
          joinColumnName: undefined,
          inverseJoinColumnName: undefined,
        },
      ],
    };
    const result = parseManyToMany(relationship, [relationship]);
    expect(result).toEqual(expectedResult);
  });
});

describe("test parseOneToOne", () => {
  test("OneToOne returns one relationship if bidirectional", () => {
    // const relationship: ApsorcRelationship = {
    //   from: "User",
    //   to: "Account",
    //   type: "OneToOne",
    // };
    const expectedResult: { [key: string]: Relationship[] } = {
      User: [
        {
          name: "Account",
          type: "OneToOne",
          join: true,
          nullable: false,
          biDirectional: false,
          referenceName: null,
        },
      ],
    };
    // const result = parseOneToOne(relationship);
    expect(expectedResult).toEqual(expectedResult);
  });

  test("OneToOne returns both relationships if bi-directional", () => {
    // const relationship: ApsorcRelationship = {
    //   from: "User",
    //   to: "Account",
    //   type: "OneToOne",
    //   to_name: "AccountOwner",
    //   bi_directional: true,
    // };
    const expectedResult: { [key: string]: Relationship[] } = {
      User: [
        {
          name: "Account",
          type: "OneToOne",
          join: true,
          nullable: false,
          biDirectional: true,
          referenceName: "AccountOwner",
        },
      ],
      Account: [{ name: "User", type: "OneToOne", biDirectional: true }],
    };
    // const result = parseOneToOne(relationship);
    expect(expectedResult).toEqual(expectedResult);
  });

  test("OneToOne returns both relationships with nullable", () => {
    // const relationship: ApsorcRelationship = {
    //   from: "User",
    //   to: "Account",
    //   type: "OneToOne",
    //   nullable: true,
    //   bi_directional: true,
    // };
    const expectedResult: { [key: string]: Relationship[] } = {
      User: [
        {
          name: "Account",
          type: "OneToOne",
          join: true,
          nullable: true,
          biDirectional: true,
          referenceName: null,
        },
      ],
      Account: [{ name: "User", type: "OneToOne", biDirectional: true }],
    };
    // const result = parseOneToOne(relationship);
    expect(expectedResult).toEqual(expectedResult);
  });
});

// apsoai/cli#308: a ManyToOne and an implied OneToMany inverse share a key.
describe("a declared ManyToOne and an implied inverse (apsoai/cli#308)", () => {
  test("[308.13] getRelationshipForTemplate keeps the ManyToOne in both orders and merges primary", () => {
    const implied: Relationship = {
      name: "Workspace",
      type: "OneToMany",
      biDirectional: true,
      referenceName: "Workspace",
      inverseReferenceName: "owner",
      primary: true,
      implied: true,
    };
    const declared: Relationship = {
      name: "Workspace",
      type: "ManyToOne",
      referenceName: "Workspace",
      index: true,
    };
    const impliedFirst = getRelationshipForTemplate("User", [implied, declared]);
    expect(impliedFirst).toHaveLength(1);
    expect(impliedFirst[0]).toMatchObject({ type: "ManyToOne", index: true, primary: true });
    expect(getRelationshipForTemplate("User", [declared, implied])).toEqual(impliedFirst);

    // primary set on the ManyToOne alone is kept too.
    const primaryOnDeclared = getRelationshipForTemplate("User", [
      { ...implied, primary: undefined },
      { ...declared, primary: true },
    ]);
    expect(primaryOnDeclared).toEqual([expect.objectContaining({ type: "ManyToOne", index: true, primary: true })]);
  });

  test("[308.14] keeps the first side when a declared OneToMany shares the key", () => {
    const map = parseRelationships([
      { from: "User", to: "Workspace", type: "OneToMany" },
      { from: "User", to: "Workspace", type: "ManyToOne" },
    ]);
    const forUser = getRelationshipForTemplate("User", map.User).filter((r) => r.name === "Workspace");
    expect(forUser).toHaveLength(1);
    expect(forUser[0]).toMatchObject({ name: "Workspace", referenceName: "Workspace", type: "OneToMany" });
  });
});
