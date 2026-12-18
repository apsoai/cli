import { expect, describe, test } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { AuthConfig, Entity, GeneratorConfig, RelationshipMap } from "../../../src/lib/types";

// apsoai/cli#312: @Scoped('<Entity>') puts a hand-written route under the tenant scope.

const scoped: Entity[] = [
  { name: "Organization", fields: [{ name: "name", type: "text" }] },
  { name: "Project", scopeBy: "organizationId", fields: [{ name: "title", type: "text" }] },
];
const unscoped: Entity[] = [
  { name: "Organization", fields: [{ name: "name", type: "text" }] },
  { name: "Project", fields: [{ name: "title", type: "text" }] },
];
const relationshipMap: RelationshipMap = {
  Organization: [{ name: "Project", type: "OneToMany" }],
  Project: [{ name: "Organization", type: "ManyToOne" }],
};
const jwt: AuthConfig = { provider: "jwt", jwt: { issuer: "https://issuer.example.com/", audience: "api" } };

const render = async (entities: Entity[], auth?: AuthConfig) => {
  const config: GeneratorConfig = { rootFolder: "/tmp/scoped-test", entities, relationshipMap, apiType: "rest", language: "typescript" };
  const files = await new TypeScriptGenerator(config).generateGuards(entities, auth, relationshipMap);
  const file = (name: string) => files.find((f) => f.path === `guards/${name}`)?.content ?? "";
  return { index: file("index.ts"), scope: file("scope.guard.ts"), module: file("guards.module.ts") };
};

describe("@Scoped in the generated TypeScript guards", () => {
  test("[312.11] the guards index exports the decorators only when an entity is tenant-scoped", async () => {
    const withAuth = await render(scoped, jwt);
    const named = /export {([^}]*)} from '\.\/scope\.guard'/.exec(withAuth.index)?.[1] ?? "";
    for (const name of ["Scoped", "SCOPED_ENTITY", "ScopeWhere"]) expect(named).toMatch(new RegExp(`\\b${name}\\b`));
    expect(withAuth.scope).toMatch(/export const Scoped = /);
    expect(withAuth.module).toContain("@Scoped('<Entity>')");
    expect(withAuth.module).toContain("@ScopeWhere()");

    const noAuth = await render(scoped);
    expect(noAuth.scope).toMatch(/export const Scoped = /);
    expect(noAuth.scope).toMatch(/export const SCOPED_ENTITY = /);
    expect(noAuth.scope).toMatch(/export const ScopeWhere = /);
    expect(noAuth.index).toContain("export * from './scope.guard'");

    const none = await render(unscoped, jwt);
    expect(none.index).not.toContain("Scoped");
    expect(none.module).not.toContain("@Scoped");
  });

  test("[312.11] the guard reads SCOPED_ENTITY before it matches the path, and the decorator checks the entity name", async () => {
    const { scope } = await render(scoped, jwt);
    const check = scope.slice(scope.indexOf("private async check("));
    const reads = check.indexOf("SCOPED_ENTITY");
    expect(reads).toBeGreaterThan(-1);
    expect(reads).toBeLessThan(check.indexOf("path.match("));
    // The handler's decorator wins over the class's.
    expect(check).toMatch(/getAllAndOverride<[^>]*>\(\s*SCOPED_ENTITY,\s*\[context\.getHandler\(\), context\.getClass\(\)]/);
    expect(scope).toContain("is not a tenant-scoped entity");
    expect(scope).toContain("The route does not name the key of");
    // Own properties only, so @Scoped('constructor') is not an entity.
    expect(scope).toMatch(/hasOwn\(ENTITY_ROUTES, entity\)/);
    expect(scope).toContain("Object.prototype.hasOwnProperty.call(object, key)");
  });

  test("[312.11] In is imported only where a nested scope uses it", async () => {
    const nested: Entity[] = [...scoped, { name: "Task", scopeBy: "project.organizationId", fields: [{ name: "title", type: "text" }] }];
    const map: RelationshipMap = {
      ...relationshipMap,
      Project: [...relationshipMap.Project, { name: "Task", type: "OneToMany" }],
      Task: [{ name: "Project", type: "ManyToOne" }],
    };
    const config: GeneratorConfig = { rootFolder: "/tmp/scoped-test", entities: nested, relationshipMap: map, apiType: "rest", language: "typescript" };
    const files = await new TypeScriptGenerator(config).generateGuards(nested, jwt, map);
    const scope = files.find((f) => f.path === "guards/scope.guard.ts")!.content;
    expect(scope).toMatch(/import {[^}]*\bIn\b[^}]*} from 'typeorm'/);
    const flat = await render(scoped, jwt);
    expect(flat.scope).not.toMatch(/import {[^}]*\bIn\b[^}]*} from 'typeorm'/);
  });

  test("[312.12] the access rules doc shows a scoped custom route", () => {
    const doc = fs.readFileSync(path.join(__dirname, "..", "..", "..", "docs", "access-rules.md"), "utf8");
    const section = doc.slice(doc.indexOf("## Custom routes"));
    expect(doc).toContain("## Custom routes");
    const example = /```ts\n([\S\s]*?)```/.exec(section)?.[1] ?? "";
    expect(example).toContain("@Scoped('Project')");
    expect(example).toContain("@ScopeWhere()");
    expect(example).toMatch(/@Controller\('reports\//);
    expect(section).toMatch(/tenant scope only/);
    expect(section).toMatch(/@Permission/);
    expect(section).toMatch(/relation/);
  });
});
