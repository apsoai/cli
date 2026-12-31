import { describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import ts from "typescript";
import { buildModel, innerEmbedRefused, widenAttempts } from "../../../src/lib/access/cases";
import { LANGUAGES, RULES, createReport, ruleIdsOf } from "../../../src/lib/access/report";
import { setClaim } from "../../../src/lib/access/tokens";
import { parseApsorcV2 } from "../../../src/lib/apsorc-parser";

describe("the storage policy rules (rules.json)", () => {
  const ids = ["R36", "R37", "R38"];

  it("[509.11] lists the storage policy rules with a status for each language", () => {
    for (const id of ids) {
      expect(RULES.find((rule) => rule.id === id)).toMatchObject({
        group: "Storage",
        status: { typescript: "enforced", python: "enforced", go: "enforced" },
        issue: "apsoai/cli#508",
      });
    }
  });

  it("[510.20] lists the storage policy rules as enforced for Go, each with a Go removal", () => {
    const source = fs.readFileSync(path.join(__dirname, "../../../scripts/access-mutations.mjs"), "utf8");
    const entries = source.split("\n  {\n").filter((entry) => entry.includes('legs: ["storage-policies"]') && entry.includes("    go: ["));
    for (const id of ids) {
      expect(RULES.find((rule) => rule.id === id)?.status.go).toBe("enforced");
      expect(entries.filter((entry) => entry.includes(`rules: ["${id}"]`))).toHaveLength(1);
    }
  });

  it("[512.22] marks the storage policy rules as enforced for TypeScript", () => {
    expect(RULES.filter((rule) => ids.includes(rule.id)).map((rule) => rule.status)).toEqual(
      ids.map(() => ({ typescript: "enforced", python: "enforced", go: "enforced" }))
    );
  });
});

const root = path.join(__dirname, "..", "..", "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const code = (source: string) =>
  source
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .join("\n");
// Where cases are written.
const SUITE = ["scripts/auth-smoke.mjs", "src/lib/access/cases.ts", "src/lib/access/storage.ts"];
const tagged = SUITE.flatMap((file) =>
  [...read(file).matchAll(/["'`]\[(R\d+(?:,\s*R\d+)*)]/g)].flatMap((m) => m[1].split(/,\s*/))
);

describe("the access rule list (rules.json)", () => {
  const known = new Set(RULES.map((r) => r.id));

  it("has unique ids, a status per language, and an issue for every pending rule", () => {
    expect(known.size).toBe(RULES.length);
    for (const rule of RULES) {
      for (const language of LANGUAGES)
        expect(["enforced", "refused", "pending", "na"]).toContain(rule.status[language]);
      if (LANGUAGES.some((l) => rule.status[l] === "pending")) expect(rule.issue).toBeTruthy();
    }
  });

  it("every case in the suite names a rule on the list", () => {
    expect(tagged.filter((id) => !known.has(id))).toEqual([]);
  });

  it("every case label written in the suite starts with its rule", () => {
    const untagged = SUITE.flatMap((file) =>
      [...read(file).matchAll(/\bt\.(?:expect|assert)\(\s*(["'`])(?!\[R\d|\[\${rule}]|\${label})([^"'`]*)/g)].map(
        (m) => `${file}: ${m[2]}`
      )
    );
    expect(untagged).toEqual([]);
  });

  it("every rule marked enforced or refused has a case", () => {
    const missing = RULES.filter(
      (rule) =>
        LANGUAGES.some((l) => rule.status[l] === "enforced" || rule.status[l] === "refused") &&
        !tagged.includes(rule.id)
    ).map((rule) => rule.id);
    expect(missing).toEqual([]);
  });

  it("every rule TypeScript enforces has a removal in the break-each-rule job, or a reason it has none", () => {
    const source = read("scripts/access-mutations.mjs");
    const removed = [...source.matchAll(/rules: \[([^\]]+)]/g)].flatMap((m) => m[1].match(/R\d+/g) ?? []);
    const reasons = [...source.matchAll(/^ {2}(R\d+): "/gm)].map((m) => m[1]);
    for (const id of [...removed, ...reasons]) expect(known.has(id)).toBe(true);
    const bare = RULES.filter(
      (rule) => rule.status.typescript === "enforced" && !removed.includes(rule.id) && !reasons.includes(rule.id)
    ).map((rule) => rule.id);
    expect(bare).toEqual([]);
  });
});

const res = (status: number, json: unknown) => ({ status, json, text: JSON.stringify(json) } as Parameters<typeof innerEmbedRefused>[0]);
describe("the refusal of an unknown inner embed (R7)", () => {
  const message = "Inner embed 'x' requires a filter on that embed.";

  it("is only the exact text together with a 400", () => {
    expect(innerEmbedRefused(res(400, { message }), "x")).toBe(true);
    for (const other of [res(200, { message }), res(500, { message }), res(200, [{ id: 1 }]), res(400, [{ id: 1 }]), res(400, { message: `${message} More` }), res(400, { message: message.replace("'x'", "'y'") })])
      expect(innerEmbedRefused(other, "x")).toBe(false);
  });
});

describe("PostgREST query forms", () => {
  const forbidden = [
    "filter=",
    "join=",
    "s=",
    "sort=",
    "fields=",
    "page=",
    "per_page=",
    "cache=",
    "||$",
    "%7C%7C",
  ];

  it("[327.4] keeps nestjsx requests inside the refusal checks", () => {
    for (const file of SUITE) {
      const source = read(file);
      expect(code(source)).not.toMatch(
        /postgrestOnly|nestjsx: true|nx\(|NESTJSX/
      );
      const tree = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true
      );
      const refusalChecks =
        file === "src/lib/access/cases.ts"
          ? new Set(["nestjsxRefused"])
          : new Set(["pythonPostgrestOnlyCase", "goPostgrestOnly"]);
      const outside = tree.statements
        .filter((node) => !ts.isFunctionDeclaration(node) || !refusalChecks.has(node.name?.text ?? ""))
        .map((node) => node.getFullText(tree))
        .join("");
      for (const form of forbidden) expect(code(outside)).not.toContain(form);
    }
    expect(read("src/lib/access/cases.ts")).toContain(
      "await nestjsxRefused(ctx);"
    );
  });

  it("[327.4] sends MCP nestjsx arguments only in the deliberate legacy-argument check", () => {
    const source = read("scripts/auth-smoke.mjs");
    const tree = ts.createSourceFile(
      "auth-smoke.mjs",
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS
    );
    const legacyCalls: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "callTool"
      ) {
        for (const input of node.arguments) {
          if (!ts.isObjectLiteralExpression(input)) continue;
          const args = input.properties.find(
            (p) =>
              ts.isPropertyAssignment(p) && p.name.getText(tree) === "arguments"
          );
          if (
            !args ||
            !ts.isPropertyAssignment(args) ||
            !ts.isObjectLiteralExpression(args.initializer)
          )
            continue;
          if (
            args.initializer.properties.some(
              (p) => p.name && ["filter", "join"].includes(p.name.getText(tree))
            )
          ) {
            const declaration = node.parent.parent;
            legacyCalls.push(
              ts.isVariableDeclaration(declaration)
                ? declaration.name.getText(tree)
                : "unexpected call"
            );
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    expect(legacyCalls).toEqual(["legacy"]);
    expect(source).toContain(
      't.assert("[R7,R23] mcp list given nestjsx arguments returns the caller\'s rows only", same(idsOf(legacy), own), text(legacy));'
    );
  });

  it("[327.6] documents PostgREST only and the refusal in all languages", () => {
    for (const file of ["README.md", "docs/access-rules.md"]) {
      const source = read(file);
      expect(source).not.toMatch(
        /[&?](?:filter|join|s|sort)=|field\|\|\$op\|\|value|nx\(|nestjsx: true/
      );
      expect(source).toContain("PostgREST-only routes return 400 for nestjsx parameters");
      expect(source).toContain("`X-Crud-Dialect: nestjsx` header");
      expect(source).toContain("`query.dialects`");
    }
    expect(read("README.md")).toContain("TypeScript, Python and Go services accept only");
  });
});

describe("a run's record", () => {
  it("reads the rules a label names", () => {
    expect(ruleIdsOf("[R6] own rows only")).toEqual(["R6"]);
    expect(ruleIdsOf("[R11, R12] grants")).toEqual(["R11", "R12"]);
    expect(ruleIdsOf("no rule")).toEqual([]);
  });

  it("reports per rule, and flags untagged cases, unknown rules and rules with no case", () => {
    const report = createReport("python", () => null);
    const t = report.checker("leg");
    t.assert("[R6] passes", true);
    t.expect("[R7] fails", { status: 200, text: "leak" }, 403);
    t.assert("names no rule", true);
    t.assert("[R99] unknown", true);
    const row = (id: string) => report.rows().find((r) => r.id === id)!;
    expect(row("R6").result).toBe("pass");
    expect(row("R7").result).toBe("FAIL");
    expect(row("R8").result).toBe("no case");
    expect(row("R4").result).toBe("-");
    expect(report.uncovered()).toContain("R8");
    expect(report.uncovered()).not.toContain("R6");
    expect(report.problems()).toEqual([
      'case names no rule: "names no rule"',
      'case names unknown rule R99: "[R99] unknown"',
    ]);
    expect(t.failures).toHaveLength(1);
    expect(report.table()).toMatch(/R7 +enforced +FAIL/);
  });
});

describe("test tokens", () => {
  it("sets a claim by exact name for namespaced URLs and by path otherwise", () => {
    const payload: Record<string, any> = {};
    setClaim(payload, "https://apso.test/org_id", "1");
    setClaim(payload, "app_metadata.org_id", "2");
    setClaim(payload, "custom:org_id", "3");
    expect(payload).toEqual({
      "https://apso.test/org_id": "1",
      // eslint-disable-next-line camelcase
      app_metadata: { org_id: "2" },
      "custom:org_id": "3",
    });
  });
});

describe("the schema as the cases see it", () => {
  const { entities, relationshipMap } = parseApsorcV2({
    version: 2,
    rootFolder: "src",
    entities: [
      { name: "Organization", fields: [{ name: "name", type: "text" }] },
      { name: "Project", scopeBy: "organizationId", scopeOptions: { bypassRoles: ["support"] }, mcp: ["read"], fields: [{ name: "title", type: "text" }] },
      { name: "Task", scopeBy: "project.organizationId", fields: [{ name: "title", type: "text" }] },
    ],
    relationships: [
      { from: "Organization", to: "Project", type: "OneToMany" },
      { from: "Project", to: "Task", type: "OneToMany" },
    ],
  } as any);

  it("R33 keeps agent read roles separate from ordinary read permissions", () => {
    const model = buildModel([{
      name: "Invoice",
      fields: [{ name: "total", type: "integer" }],
      permissions: { read: ["owner", "admin"] },
      mcp: { read: ["owner"], create: true },
    }], {}, "typescript", {});
    expect(model.entities[0]).toMatchObject({
      permissions: { read: ["owner", "admin"] },
      agentReaders: ["owner"],
      tools: { list: "list_invoices", get: "get_invoice", create: "create_invoice" },
    });
  });

  it("finds the tenant, each entity's scope column, its joins and its tools", () => {
    const model = buildModel(entities, relationshipMap, "typescript", {});
    expect(model.tenantRoot).toBe("Organization");
    const by = (name: string) => model.entities.find((e) => e.name === name)!;
    expect(by("Project").scope).toEqual({ field: "organizationId", bypassRoles: ["support"] });
    expect(by("Task").scope).toMatchObject({ field: "projectId", parent: "Project" });
    expect(by("Organization").relations).toEqual([{ property: "projects", entity: "Project" }]);
    expect(by("Project").tools).toEqual({ list: "list_projects", get: "get_project" });
    expect(by("Project").route).toBe("/Projects");
  });

  it.each(LANGUAGES)(
    "[327.2] keeps PostgREST widening attempts for %s",
    (language) => {
      const model = buildModel(entities, relationshipMap, language, {});
      const project = model.entities.find((e) => e.name === "Project")!;
      project.relations = project.relations.slice(0, 1);
      const attempts = widenAttempts(model, project, "1", "2", "3");
      const queries = attempts.map((attempt) =>
        decodeURIComponent(attempt.query)
      );
      expect(queries).toContain("organizationId=eq.2");
      expect(queries.some((query) => query.startsWith("or=("))).toBe(true);
      expect(queries.some((query) => query.startsWith("and=("))).toBe(true);
      expect(queries.some((query) => query.startsWith("order="))).toBe(true);
      const relation = project.relations[0].property;
      expect(queries).toContain(`select=*,${relation}(*)`);
      expect(queries).toContain(
        `select=*,${relation}!inner(*)&${relation}.id=not.is.null`
      );
      expect(
        attempts.some((attempt) => attempt.headers?.prefer === "count=exact")
      ).toBe(true);
      expect(queries).toContain("filter.organizationId=$eq:2");
      for (const { query } of attempts)
        expect(query).not.toMatch(
          /^(?:filter|join|s|sort|fields|page|per_page|cache)=/
        );
    }
  );

  it("has no tenant scope without sign-in, and a path scope in every language", () => {
    expect(buildModel(entities, relationshipMap, "typescript").entities.every((e) => !e.scope)).toBe(true);
    for (const language of ["go", "python"] as const) {
      const model = buildModel(entities, relationshipMap, language, {});
      expect(model.entities.find((e) => e.name === "Task")!.scope).toMatchObject({ field: "projectId", parent: "Project" });
      expect(model.entities.find((e) => e.name === "Project")!.route).toBe("/api/projects");
    }
  });
});
