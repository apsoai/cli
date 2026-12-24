import { expect, describe, test, beforeEach, afterEach, jest } from "@jest/globals";
import { API_KEY, GraphqlService, graphqlService } from "../../helpers/graphql-guards";
import { SCOPED } from "../../helpers/rest-cases";

// apsoai/cli#316: the generated guards on GraphQL resolver calls. The same
// scenarios run on a started service on Postgres in scripts/auth-smoke.mjs
// (node scripts/auth-smoke.mjs typescript graphql).

const MODEL = { Organization: {}, Project: { organization: "Organization" }, Task: { project: "Project" }, Invoice: {} };
const CLAIMS = { workspaceId: "tenant", roles: "roles" };

let svc: GraphqlService;
const key = { "x-api-key": API_KEY };
const user = (org?: number, roles: string[] = ["member"], extra: Record<string, unknown> = {}) => ({
  authorization: `Bearer ${svc.token({ tenant: org === undefined ? undefined : String(org), roles, ...extra })}`,
});
const create = (number: string) => ({ input: { invoice: { number } } });
/** A console stub that prints nothing. */
function noop(): void {
  // Keep the test output quiet.
}
const ids = (result: { data?: any }) => (result.data?.edges ?? []).map((e: any) => e.node.id);

beforeEach(async () => {
  jest.spyOn(console, "log").mockImplementation(noop);
  jest.spyOn(console, "warn").mockImplementation(noop);
  svc = await graphqlService(SCOPED, MODEL, CLAIMS);
  svc.rows.insert("Organization", { name: "Acme" });
  svc.rows.insert("Organization", { name: "Beta" });
});
afterEach(async () => {
  await svc?.close();
  jest.restoreAllMocks();
});

describe("TypeScript GraphQL guards (apsoai/cli#316)", () => {
  test("[316.3] a signed-in caller reads an entity through a GraphQL query", async () => {
    const made = await svc.call(user(1), "createOneProject", { input: { project: { title: "Roadmap" } } });
    expect(made.error).toBeUndefined();
    const read = await svc.call(user(1), "projects", {});
    expect(read.error).toBeUndefined();
    expect(read.data.edges.map((e: any) => e.node)).toEqual([expect.objectContaining({ id: made.data.id, title: "Roadmap", organizationId: "1" })]);
  });

  test("[316.4] a GraphQL query with no credentials is refused", async () => {
    svc.rows.insert("Project", { title: "Roadmap", organizationId: 1 });
    const credentials: Record<string, string>[] = [{}, { "x-api-key": "wrong-key" }, user(1, ["member"], { iat: 1000, exp: 2000 })];
    for (const headers of credentials) {
      // eslint-disable-next-line no-await-in-loop -- one credential at a time
      const result = await svc.call(headers, "projects", {});
      expect(result.error?.code).toBe("UNAUTHENTICATED");
      expect(result.data).toBeUndefined();
    }
  });

  test("[316.5] a caller cannot read or change another tenant's rows through a scopeBy entity", async () => {
    const roadmap = svc.rows.insert("Project", { title: "Roadmap", organizationId: 1 }).id;
    const one = await svc.call(user(2), "project", { id: roadmap });
    expect(one.error?.code).toBe("FORBIDDEN");
    expect(one.data).toBeUndefined();
    expect(ids(await svc.call(user(2), "projects", {}))).not.toContain(roadmap);
    expect(ids(await svc.call(user(2), "projects", { filter: { organizationId: { eq: 1 } } }))).toEqual([]);
    expect(ids(await svc.call(user(2), "projects", { filter: { or: [{ organizationId: { eq: 1 } }, { id: { gt: 0 } }] } }))).toEqual([]);
    const update = await svc.call(user(2), "updateOneProject", { input: { id: roadmap, update: { title: "Taken" } } });
    expect(update.error?.code).toBe("FORBIDDEN");
    const removed = await svc.call(user(2), "deleteOneProject", { input: { id: roadmap } });
    expect(removed.error?.code).toBe("FORBIDDEN");
    const own = await svc.call(user(1), "project", { id: roadmap });
    expect(own.data.title).toBe("Roadmap");
  });

  test("[316.6] a mutation keeps the caller's tenant whatever the input says", async () => {
    const spoof = await svc.call(user(1), "createOneProject", { input: { project: { title: "Spoof", organizationId: 2 } } });
    expect(spoof.error).toBeUndefined();
    expect(String(spoof.data.organizationId)).toBe("1");
    const moved = await svc.call(user(1), "updateOneProject", { input: { id: spoof.data.id, update: { organizationId: 2 } } });
    expect(moved.error).toBeUndefined();
    expect(String(moved.data.organizationId)).toBe("1");
  });

  test("[316.7] a caller without the required role cannot run a GraphQL mutation", async () => {
    const refused = await svc.call(user(1, ["member"]), "createOneInvoice", create("INV-1"));
    expect(refused.error?.code).toBe("FORBIDDEN");
    expect(refused.error?.message.startsWith("Missing permission")).toBe(true);
    expect(svc.rows.tables.Invoice).toEqual([]);
    const admitted = await svc.call(user(1, ["admin"]), "createOneInvoice", create("INV-1"));
    expect(admitted.data.id).toBeDefined();
    const byKey = await svc.call(key, "createOneInvoice", create("INV-2"));
    expect(byKey.error).toBeUndefined();
  });

  test("[316.8] a write cannot name a parent row in another tenant through a nested scopeBy", async () => {
    const theirs = svc.rows.insert("Project", { title: "Theirs", organizationId: 2 }).id;
    const own = svc.rows.insert("Project", { title: "Roadmap", organizationId: 1 }).id;
    const sneak = await svc.call(user(1), "createOneTask", { input: { task: { title: "T", projectId: theirs } } });
    expect(sneak.error?.code).toBe("FORBIDDEN");
    expect(svc.rows.tables.Task).toEqual([]);
    const mine = await svc.call(user(1), "createOneTask", { input: { task: { title: "Mine", projectId: own } } });
    expect(mine.error).toBeUndefined();
    const move = await svc.call(user(1), "updateOneTask", { input: { id: mine.data.id, update: { projectId: theirs } } });
    expect(move.error?.code).toBe("FORBIDDEN");
    expect(svc.rows.byId("Task", mine.data.id)?.projectId).toBe(own);
    expect(ids(await svc.call(user(2), "tasks", {}))).not.toContain(mine.data.id);
    // A tenant with no project sees no task, and a caller's filter cannot reach one.
    svc.rows.insert("Organization", { name: "Gamma" });
    expect(ids(await svc.call(user(3), "tasks", { filter: { title: { eq: "Mine" } } }))).toEqual([]);
  });

  test.each([
    ["read", "invoices", () => ({})],
    ["update", "updateOneInvoice", (id: number) => ({ input: { id, update: { number: "X" } } })],
    ["delete", "deleteOneInvoice", (id: number) => ({ input: { id } })],
  ])("[316.13] each GraphQL operation is held to its entity's permission rule: %s", async (_op, field, args) => {
    const invoice = svc.rows.insert("Invoice", { number: "INV-1" }).id;
    const denied = await svc.call(user(1, ["member"]), field, args(invoice));
    expect(denied.error?.code).toBe("FORBIDDEN");
    const allowed = await svc.call(key, field, args(invoice));
    expect(allowed.error).toBeUndefined();
  });

  test("[316.14] root fields in one request keep their own scope and filter", async () => {
    svc.rows.insert("Project", { title: "Roadmap", organizationId: 1 });
    svc.rows.insert("Project", { title: "Backlog", organizationId: 1 });
    svc.rows.insert("Project", { title: "Backlog", organizationId: 2 });
    const result = await svc.request(user(1, ["admin"]), [
      ["a", "projects", {}],
      ["b", "projects", { filter: { title: { eq: "Backlog" } } }],
      ["c", "invoices", {}],
    ]);
    expect(Object.values(result).map((r) => r.error)).toEqual([undefined, undefined, undefined]);
    expect(result.a.data.edges).toHaveLength(2);
    expect(result.b.data.edges).toHaveLength(1);
  });

  test("a user with no tenant is refused a tenant-scoped list", async () => {
    const list = await svc.call(user(), "projects", {});
    expect(list.error?.code).toBe("FORBIDDEN");
  });

  test("GraphQL lists use the same assigned tenant set as REST", async () => {
    const own = svc.rows.insert("Project", { title: "Roadmap", organizationId: 1 });
    svc.rows.insert("Project", { title: "Backlog", organizationId: 2 });
    const assigned = await svc.request(user(), [["list", "projects", {}]], { organizationId: [1] });
    expect(assigned.list.error).toBeUndefined();
    expect(ids(assigned.list)).toEqual([own.id]);

    const empty = await svc.request(user(), [["list", "projects", {}]], { organizationId: [] });
    expect(empty.list.error).toBeUndefined();
    expect(ids(empty.list)).toEqual([]);
  });
});
