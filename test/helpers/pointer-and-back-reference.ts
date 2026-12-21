import { ApsorcType } from "../../src/lib/apsorc-parser";
import { ApsorcRelationship } from "../../src/lib/types";

// apsoai/cli#308: Workspace points at its owner User, and User belongs to a
// Workspace. The pointer implies a User.workspaces collection with the same
// key as the User -> Workspace foreign key.

/** Workspace ManyToOne User as "owner", nullable. */
export const pointer: ApsorcRelationship = {
  from: "Workspace",
  to: "User",
  type: "ManyToOne",
  to_name: "owner",
  nullable: true,
};

/** User ManyToOne Workspace: the back reference that needs user.workspaceId. */
export const backReference: ApsorcRelationship = {
  from: "User",
  to: "Workspace",
  type: "ManyToOne",
};

export const pointerFirst = [pointer, backReference];
export const backReferenceFirst = [backReference, pointer];

/**
 * A version 2 .apsorc with Workspace and User, plus extra User settings.
 * @param {ApsorcRelationship[]} relationships - The relationships, in order.
 * @param {object} user - Settings added to the User entity.
 * @returns {ApsorcType} The .apsorc.
 */
export const workspaceApsorc = (
  relationships: ApsorcRelationship[],
  user: Record<string, unknown> = {}
): ApsorcType =>
  ({
    version: 2,
    rootFolder: "src",
    apiType: "Rest",
    entities: [
      { name: "Workspace", fields: [{ name: "name", type: "text" }] },
      { name: "User", fields: [{ name: "email", type: "text" }], ...user },
    ],
    relationships,
  } as unknown as ApsorcType);

/**
 * The CREATE TABLE statement for a table.
 * @param {string[]} statements - The schemaDdl statements.
 * @param {string} table - The table name.
 * @returns {string} The statement, or "" when there is none.
 */
export const createTable = (statements: string[], table: string): string =>
  statements.find((s) => s.startsWith(`CREATE TABLE "${table}" `)) ?? "";
