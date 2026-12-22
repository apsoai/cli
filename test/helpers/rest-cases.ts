import * as fs from "fs";
import * as path from "path";
import { ApsorcType } from "../../src/lib/apsorc-parser";
import { AuthConfig } from "../../src/lib/types";

/** A JWT sign-in whose token carries the tenant in org_id and the roles in roles. */
export const JWT_AUTH = {
  provider: "jwt",
  jwt: { issuer: "https://issuer.example.com/", jwksUri: "https://issuer.example.com/.well-known/jwks.json" },
  claims: { workspaceId: "org_id", roles: "roles" },
} as unknown as AuthConfig;

/**
 * The auth smoke schema (scripts/auth-smoke.mjs): a tenant, an entity scoped
 * to it, one scoped through its parent, and one held to roles.
 */
export const SCOPED: ApsorcType = {
  version: 2,
  rootFolder: "src",
  entities: [
    { name: "Organization", created_at: true, updated_at: true, fields: [{ name: "name", type: "text" }] },
    {
      name: "Project",
      created_at: true,
      updated_at: true,
      scopeBy: "organizationId",
      fields: [
        { name: "title", type: "text" },
        { name: "status", type: "enum", values: ["active", "archived"], default: "active" },
        { name: "meta", type: "json", nullable: true },
      ],
    },
    { name: "Task", created_at: true, updated_at: true, scopeBy: "project.organizationId", fields: [{ name: "title", type: "text" }] },
    {
      name: "Invoice",
      created_at: true,
      updated_at: true,
      permissions: { create: ["owner", "admin"], read: ["owner", "admin"], update: ["owner", "admin"], delete: ["owner", "admin"] },
      fields: [{ name: "number", type: "text" }],
    },
  ],
  relationships: [
    { from: "Organization", to: "Project", type: "OneToMany" },
    { from: "Project", to: "Task", type: "OneToMany" },
  ],
} as unknown as ApsorcType;

/** The REST configs whose generated files must not change with apsoai/cli#316. */
export const REST_CASES: Record<string, { apsorc: ApsorcType; auth?: AuthConfig }> = {
  inventory: {
    apsorc: JSON.parse(fs.readFileSync(path.join(__dirname, "../fixtures/inventory-multi-fk.apsorc")).toString()),
  },
  scoped: { apsorc: SCOPED, auth: JWT_AUTH },
};
