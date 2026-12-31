import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { runStorageCases } from "../../../src/lib/access/cases";
import { createReport } from "../../../src/lib/access/report";
import { StorageStub, startStorageStub } from "../../../src/lib/access/storage-stub";
import { Issuer, startIssuer } from "../../../src/lib/access/tokens";
import { StoragePolicy } from "../../../src/lib/storage";
import { resolveJwtAuth } from "../../../src/lib/types/auth";

// Which storage cases a schema gets (apsoai/cli#511). The service here refuses
// each call, so only the choice of the cases matters.

let stub: StorageStub;
let issuer: Issuer;
const auth = resolveJwtAuth({ provider: "jwt", jwt: { issuer: "https://issuer.example.com" } });

beforeAll(async () => {
  stub = await startStorageStub(() => ({}), { tenants: ["default"] });
  issuer = await startIssuer(auth);
});
afterAll(() => {
  stub.close();
  issuer.close();
});

async function casesFor(claim: string) {
  const policies: StoragePolicy[] = [{ operations: ["upload"], condition: { type: "folder", claim } }];
  const report = createReport("python", () => null);
  const notes: string[] = [];
  await runStorageCases({
    t: report.checker("python"),
    buckets: [{ name: "invoices", policies }],
    stub,
    user: issuer.user,
    mcp: async () => ({ listTools: async () => [], callTool: async () => ({ error: "refused" }) }),
    userIdClaim: auth.claims.userId,
    note: (line) => notes.push(line),
  });
  return { labels: report.results.filter((c) => c.rules.includes("R38")).map((c) => c.label), notes, report };
}

const payloadOf = (headers: Record<string, string>) =>
  JSON.parse(Buffer.from(headers.authorization.split(".")[1], "base64url").toString());

test("a folder policy on a claim of the token itself gets a note and no case", async () => {
  const { labels, notes } = await casesFor("aud");
  expect(labels).toEqual([]);
  expect(notes).toEqual([expect.stringContaining("no case for a folder policy on aud")]);
});

test("a folder policy on the user ID claim gets no case with an absent claim", async () => {
  const own = await casesFor("sub");
  expect(own.labels.filter((label) => label.endsWith("is absent"))).toEqual([]);
  expect(own.labels.filter((label) => label.endsWith("is two dots"))).toHaveLength(1);
  const other = await casesFor("org_id");
  expect(other.labels.filter((label) => label.endsWith("is absent"))).toHaveLength(1);
});

test("a service that refuses each call with an incorrect text fails the cases", async () => {
  const { report } = await casesFor("org_id");
  expect(report.results.filter((c) => c.pass)).toEqual([]);
});

test("a caller can add, replace and remove claims", () => {
  const claims = { "app.org": "org_1", [auth.claims.email!]: undefined };
  const payload = payloadOf(issuer.user({ claims }));
  expect(payload.app).toEqual({ org: "org_1" });
  expect(payload).not.toHaveProperty("email");
  expect(payloadOf(issuer.user())).toHaveProperty("email");
});
