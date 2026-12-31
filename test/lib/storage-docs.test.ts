import { describe, expect, it } from "@jest/globals";
import Ajv from "ajv";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { localSchemaCheck } from "../../src/commands/schema/validate";
import { parseStorage } from "../../src/lib/storage";

const ROOT = path.join(__dirname, "..", "..");
const ACCESS_RULES = "docs/access-rules.md";
const UPGRADE_GUIDE = "docs/hosted-storage-upgrade.md";
const README = "README.md";
const LANGUAGES = ["typescript", "python", "go"] as const;

// Minimal valid .apsorc with one entity so validateConfig accepts all three languages.
const BASE_APSORC = {
  version: 2,
  rootFolder: "src",
  language: "typescript",
  entities: [
    {
      name: "Invoice",
      created_at: true,
      updated_at: true,
      fields: [{ name: "title", type: "text" }],
    },
  ],
  relationships: [],
};

const read = (file: string): string =>
  fs.readFileSync(path.join(ROOT, file), "utf8");

const apsorcJsonSchema = JSON.parse(read("apsorc.schema.json"));
const validateApsorc = new Ajv({ strict: false }).compile(apsorcJsonSchema);

function escapeRegex(value: string): string {
  return value.replace(/[$()*+.?[\\\]^{|}]/g, "\\$&");
}

function section(text: string, level: 2 | 3, heading: string): string {
  const prefix = "#".repeat(level);
  const startPattern = new RegExp(`^${prefix} ${escapeRegex(heading)}$`, "m");
  const startMatch = startPattern.exec(text);
  if (!startMatch) {
    throw new Error(`No level-${level} section: ${heading}`);
  }
  const bodyStart = startMatch.index + startMatch[0].length;
  const rest = text.slice(bodyStart);
  const nextPattern = new RegExp(`^#{1,${level}} `, "m");
  const nextMatch = nextPattern.exec(rest);
  return nextMatch ? rest.slice(0, nextMatch.index) : rest;
}

function jsonBlocks(markdown: string): Record<string, unknown>[] {
  return [...markdown.matchAll(/```json\n([\S\s]*?)```/g)].map(
    (match) => JSON.parse(match[1]) as Record<string, unknown>
  );
}

function conditionsOf(doc: Record<string, unknown>): Record<string, unknown>[] {
  const storage = doc.storage as
    | { buckets?: Array<{ policies?: Array<{ condition: Record<string, unknown> }> }> }
    | undefined;
  return (storage?.buckets ?? []).flatMap((bucket) =>
    (bucket.policies ?? []).map((policy) => policy.condition)
  );
}

function expectInOrder(text: string, parts: string[]): void {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    if (at < 0) {
      throw new Error(`"${part}" is absent or out of order`);
    }
    from = at + part.length;
  }
}

async function runLocalCheck(doc: Record<string, unknown>) {
  const originalCwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-storage-docs-"));
  try {
    fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(doc, null, 2));
    process.chdir(dir);
    return await localSchemaCheck();
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("storage policy documentation (#513)", () => {
  it("[513.1] documents one complete .apsorc example for each storage policy pattern", () => {
    const policiesSection = section(read(ACCESS_RULES), 2, "Storage policies");
    const examples = jsonBlocks(policiesSection);
    expect(examples).toHaveLength(3);

    for (const example of examples) {
      expect(example).toMatchObject({
        version: 2,
        rootFolder: "src",
        language: expect.stringMatching(/^(typescript|python|go)$/),
        entities: expect.any(Array),
        relationships: expect.any(Array),
        storage: { buckets: expect.any(Array) },
      });
    }

    const conditions = examples.map((example) => conditionsOf(example));
    expect(
      conditions.filter(
        (list) => list.length === 1 && list[0].type === "signed-in" && Object.keys(list[0]).length === 1
      )
    ).toHaveLength(1);
    expect(
      conditions.filter(
        (list) => list.length === 1 && list[0].type === "folder" && list[0].claim === "sub"
      )
    ).toHaveLength(1);
    expect(
      conditions.filter(
        (list) => list.length === 1 && list[0].type === "folder" && list[0].claim === "org_id"
      )
    ).toHaveLength(1);

    expect(policiesSection).toMatch(
      /claim name in a `folder` policy.*must match the claim.*sign-in issuer puts in the verified token/i
    );
  });

  it("[513.2] validates each storage policy example with localSchemaCheck, parseStorage and apsorc.schema.json", async () => {
    const accessExamples = jsonBlocks(section(read(ACCESS_RULES), 2, "Storage policies"));
    expect(accessExamples).toHaveLength(3);

    for (const example of accessExamples) {
      for (const language of LANGUAGES) {
        const candidate: Record<string, unknown> = { ...example, language };
        expect(parseStorage(candidate.storage)).toEqual(candidate.storage);
        expect(validateApsorc(candidate)).toBe(true);
        // eslint-disable-next-line no-await-in-loop -- validate one language at a time to identify failures clearly
        const checked = await runLocalCheck(candidate);
        expect(checked.errors).toEqual([]);
      }
    }

    const upgradeBlocks = jsonBlocks(
      section(read(UPGRADE_GUIDE), 2, "Add policies to existing buckets")
    );
    expect(upgradeBlocks).toHaveLength(1);
    for (const language of LANGUAGES) {
      const merged = { ...BASE_APSORC, language, storage: upgradeBlocks[0].storage };
      expect(parseStorage(merged.storage)).toEqual(merged.storage);
      expect(validateApsorc(merged)).toBe(true);
      // eslint-disable-next-line no-await-in-loop -- validate one language at a time to identify failures clearly
      const checked = await runLocalCheck(merged);
      expect(checked.errors).toEqual([]);
    }
  });

  it("[513.3] documents tenant default, caution, key bypass, links, absent uploader tracking and list_files behavior", () => {
    const policiesSection = section(read(ACCESS_RULES), 2, "Storage policies");

    expect(policiesSection).toContain("TypeScript, Python and Go enforce rules R36 to R38.");
    expect(policiesSection).toContain("The service always sends tenant `default`.");
    expect(policiesSection).toMatch(
      /\*\*caution:\*\*[^\n]*users of different organizations share the same buckets[^\n]*`signed-in` policy permits read, write and delete across organizations/i
    );
    expect(policiesSection).toContain(
      "Hand-written code that uses the storage API or SDK with `APSO_STORAGE_SIGNING_KEY` skips the policies."
    );
    expect(policiesSection).toContain("`create_file_link` is an operator tool.");
    expect(policiesSection).toMatch(
      /`create_file_link`[^\n]*skips the policies[^\n]*tenant `default`[^\n]*link that skips checks until it expires/i
    );
    expect(policiesSection).toContain(
      "The platform records no uploader, so there is no `owner` policy condition."
    );
    expect(policiesSection).toMatch(
      /typescript, go and python `list_files` return files from all permitted folders/i
    );
    expect(policiesSection).toMatch(
      /when multiple folders are permitted in typescript and no caller `prefix` is given, `@apso\/mcp` applies the caller `filter` locally[^\n]*`name\.includes\(filter\)`/i
    );
    expect(policiesSection).not.toContain("list_files uses the first folder policy with a valid claim");
    expect(section(read(ACCESS_RULES), 2, "Storage tools in TypeScript")).toContain("`@apso/mcp` 0.8.1");
  });

  it("[513.4] documents refusal by default, tenant default, upgrade order and existing files in the upgrade guide", () => {
    const guide = read(UPGRADE_GUIDE);
    const accessRules = read(ACCESS_RULES);
    const addPolicies = section(guide, 2, "Add policies to existing buckets");
    const claims = section(guide, 2, "Token claims");
    const verify = section(guide, 2, "Verify the storage tools");
    const existing = section(guide, 2, "Existing files");

    expect(addPolicies).toContain(
      "A bucket with no policy refuses each file tool call from an application user."
    );
    expect(addPolicies).toMatch(
      /add `policies`[^\n]*before[^\n]*`apso generate`[^\n]*deploy[^\n]*`@apso\/cli` 2\.3\.0/i
    );
    expectInOrder(addPolicies, [
      "apso schema validate --local",
      "apso generate",
      "apso schema push",
      "apso deploy --env staging",
      "apso deploy --env production",
    ]);
    expect(addPolicies).toContain("access-rules.md#storage-policies");
    expect(accessRules).toMatch(/^## Storage policies$/m);

    expect(claims).toContain("TypeScript, Python and Go need no tenant claim for storage tools.");
    expect(claims).toContain("The service always sends tenant `default`.");

    expect(verify).toMatch(
      /bucket must have a policy that permits `upload`, `list`, `download` and `remove`/i
    );

    expect(existing).toMatch(/tenant `default`[^\n]*files stored under other tenants[^\n]*not accessed by the tools/i);
    expect(existing).toMatch(
      /under a `folder` policy[^\n]*existing files without a matching first folder prefix are refused/i
    );
  });

  it("[513.5] updates README.md for tenant default, Go policy enforcement, isolation caution and auth.scopes", () => {
    const readme = read(README);
    const python = section(readme, 3, "File tools for a Python service");
    const go = section(readme, 3, "File tools for a Go service");
    const typescript = section(readme, 3, "File tools for a TypeScript service");
    const declarations = section(readme, 2, "Storage declarations");

    for (const part of [python, go, typescript]) {
      expect(part).toContain("Each call sends tenant `default`.");
      expect(part).toContain("A bucket with no policy refuses each call.");
      expect(part).toContain("Users of different organizations share the same buckets");
    }

    expect(typescript).toMatch(
      /`"scopes": true`[^\n]*both a matching bucket policy and the \[storage scopes]\([^)]+\) of the tool \(`storage:upload` and `storage:write`, `storage:list`, `storage:download`, `storage:remove`\)/i
    );
    expect(python).toMatch(/python does not support `auth\.scopes`[^\n]*bucket `policies`/i);
    expect(go).toMatch(/go does not support `auth\.scopes`[^\n]*bucket `policies`/i);

    expect(declarations).toContain(
      "Generated TypeScript, Python and Go services enforce these policies on each file tool call from a signed-in user (rules R36 to R38 in `src/lib/access/rules.json`). A bucket with no policy refuses each call."
    );
  });

  it("[513.6] removes stale storage tenant and Go policy statements from the named sections", () => {
    const readme = read(README);
    const accessRules = read(ACCESS_RULES);
    const guide = read(UPGRADE_GUIDE);

    expect(section(readme, 3, "File tools for a Python service")).not.toContain(
      "Each call uses the tenant of the user."
    );
    expect(section(readme, 3, "File tools for a Go service")).not.toContain(
      "Each signed-in user of a tenant can use all files of that tenant."
    );
    const readmeTs = section(readme, 3, "File tools for a TypeScript service");
    for (const stale of [
      "Each signed-in user of a tenant can use and permanently delete all files of that tenant.",
      "The tenant comes from the token.",
      "a user of a different tenant gets status 404",
    ]) {
      expect(readmeTs).not.toContain(stale);
    }
    expect(section(readme, 2, "Storage declarations")).not.toContain(
      "Generated Go services do not enforce these policies yet"
    );

    expect(section(accessRules, 3, "OAuth scopes for TypeScript agents")).not.toContain(
      "the user needs a tenant"
    );
    const staleAccess = [
      "The tenant comes from the verified token of the user.",
      "A user of a different tenant gets HTTP 404.",
      "The service always sends the tenant of the caller.",
      "a user of a different tenant gets status 404",
      "Each user of a tenant can use all files of that tenant",
      "The tenant of the link comes from the user token.",
      "No tenant in the auth context",
    ];
    for (const heading of [
      "Storage tools in Python",
      "Storage tools in Go",
      "Storage tools in TypeScript",
    ]) {
      const part = section(accessRules, 2, heading);
      for (const stale of staleAccess) {
        expect(part).not.toContain(stale);
      }
    }

    const staleGuide = [
      "TypeScript and Python need a tenant claim in the token.",
      "Go needs a tenant claim when an entity has `scopeBy`.",
      "Each user of a tenant can permanently delete all files of that tenant.",
      "must have the tenant `default`, until the platform supplies buckets for other tenants",
      "A user of a different tenant gets status 404.",
    ];
    for (const heading of ["Token claims", "Verify the storage tools"]) {
      const part = section(guide, 2, heading);
      for (const stale of staleGuide) {
        expect(part).not.toContain(stale);
      }
    }
  });

  it("[513.7] documents that an absent or empty policies list refuses all four tools and notes the lookup exception", () => {
    const policiesSection = section(read(ACCESS_RULES), 2, "Storage policies");

    expect(policiesSection).toMatch(
      /absent or empty `policies` list refuses `upload_file`, `list_files`, `download_file` and `delete_file` from an application user/i
    );
    expect(policiesSection).toMatch(
      /call refused because no policy permits the operation sends no request to the platform storage api/i
    );
    expect(policiesSection).toMatch(
      /for `download_file` and `delete_file` with a `folder` policy, go and python first send a get request for the object metadata to read the file name/i
    );
  });

  it("[513.8] rejects invalid owner and extra-field policy examples against apsorc.schema.json and localSchemaCheck", async () => {
    const ownerDoc = {
      ...BASE_APSORC,
      storage: {
        buckets: [
          {
            name: "invoices",
            policies: [{ operations: ["download"], condition: { type: "owner" } }],
          },
        ],
      },
    };
    const extraFieldDoc = {
      ...BASE_APSORC,
      storage: {
        buckets: [
          {
            name: "invoices",
            policies: [
              { operations: ["download"], condition: { type: "signed-in", claim: "sub" } },
            ],
          },
        ],
      },
    };

    expect(validateApsorc(ownerDoc)).toBe(false);
    await expect(runLocalCheck(ownerDoc)).rejects.toThrow(/storage\.buckets\[0]\.policies\[0]\.condition\.type/);

    expect(validateApsorc(extraFieldDoc)).toBe(false);
    await expect(runLocalCheck(extraFieldDoc)).rejects.toThrow(/storage\.buckets\[0]\.policies\[0]\.condition/);
  });
});
