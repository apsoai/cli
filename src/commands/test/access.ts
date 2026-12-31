import * as fs from "fs";
import * as path from "path";
import { Flags } from "@oclif/core";
import BaseCommand from "../../lib/base-command";
import { AccessResult, accessTest } from "../../lib/access";
import {
  readApsorcFile,
  ParsedApsorc,
  parseApsorc,
  parseApsorcV1,
  parseApsorcV2,
} from "../../lib/apsorc-parser";

function parseSchemaFile(schemaPath: string): ParsedApsorc {
  const resolved = path.resolve(process.cwd(), schemaPath);
  const raw = readApsorcFile(resolved).apsorc;
  const parsed = raw.version === 1 ? parseApsorcV1(raw) : parseApsorcV2(raw);
  return {
    rootFolder: raw.rootFolder,
    apiType: raw.apiType,
    auth: raw.auth,
    language: raw.language,
    emitEvents: raw.emitEvents,
    http: raw.http,
    coAuthor: raw.coAuthor,
    ...(raw.storage === undefined ? {} : { storage: raw.storage }),
    ...parsed,
  };
}

export default class TestAccess extends BaseCommand {
  static description =
    "Prove the access rules on a local or deployed service. In local mode, starts the service on this project's schema with a local token issuer, creates rows for two test tenants, and deletes them. In deployed mode (--url), sends requests to the public service URL and verifies platform gateway rules R15 to R20 using APSO_ACCESS_API_KEY and APSO_ACCESS_OTHER_SERVICE_API_KEY. Prints pass or fail per rule and exits 1 on any failure";

  static examples = [
    `$ apso test access`,
    `$ apso test access --json`,
    `$ APSO_ACCESS_API_KEY=... APSO_ACCESS_OTHER_SERVICE_API_KEY=... apso test access --url https://staging.example.com --json`,
  ];

  static flags = {
    "skip-build": Flags.boolean({
      description:
        "Use the existing dist/ build instead of building first (TypeScript)",
      default: false,
    }),
    url: Flags.string({
      description:
        "Public URL of a deployed service to test (reads APSO_ACCESS_API_KEY and APSO_ACCESS_OTHER_SERVICE_API_KEY from the environment)",
    }),
    schema: Flags.string({
      description:
        "Path to an .apsorc file describing the service schema (optional in deployed mode)",
    }),
    route: Flags.string({
      description:
        "Protected GET route on the deployed service when no .apsorc or OpenAPI document is present (fallback: APSO_ACCESS_ROUTE)",
    }),
    verbose: Flags.boolean({
      description: "Print every case, not only the failures",
      default: false,
    }),
    json: Flags.boolean({
      description: "Print the result as JSON",
      default: false,
    }),
  };

  private renderResult(result: AccessResult, asJson: boolean): void {
    if (asJson) {
      this.log(JSON.stringify(result));
      return;
    }
    for (const s of result.steps) {
      this.log(`${s.ok ? "ok  " : "FAIL"} ${s.name}`);
      if (s.output) this.log(s.output.replace(/^/gm, "     "));
    }
    for (const note of result.notes) this.log(note);
    if (result.lines.length > 0) this.log("");
    for (const line of result.lines) {
      const count = line.cases > 0 ? `${line.cases} cases` : line.detail;
      this.log(`${line.id.padEnd(4)} ${line.result.padEnd(8)} ${count}`);
    }
    if (result.failures.length > 0) {
      this.log("\nFailed cases:");
      for (const f of result.failures)
        this.log(`- ${f.label}${f.detail ? `\n    ${f.detail}` : ""}`);
    }
    if (result.lines.length > 0) {
      this.log(
        result.ok
          ? "\nAccess rules passed. Rule text: https://github.com/apsoai/cli/issues/208"
          : "\nAccess rules FAILED."
      );
    }
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(TestAccess);
    let result: AccessResult;

    if (flags.url) {
      let schema: Partial<ParsedApsorc> = {
        entities: [],
        relationshipMap: {},
        language: "typescript",
      };
      if (flags.schema) {
        try {
          schema = parseSchemaFile(flags.schema);
        } catch (error) {
          result = {
            ok: false,
            steps: [
              {
                name: "config",
                ok: false,
                output: `Failed to read --schema "${flags.schema}": ${(error as Error).message}`,
              },
            ],
            lines: [],
            failures: [],
            notes: [],
          };
          this.renderResult(result, flags.json);
          this.exit(1);
          return;
        }
      } else if (fs.existsSync(path.join(process.cwd(), ".apsorc"))) {
        schema = parseApsorc();
      }

      result = await accessTest(
        process.cwd(),
        schema.entities ?? [],
        schema.relationshipMap ?? {},
        {
          language: schema.language ?? "typescript",
          auth: schema.auth,
          rootFolder: schema.rootFolder,
          apiType: schema.apiType,
          storage: schema.storage,
          log:
            flags.verbose && !flags.json ? (line) => this.log(line) : undefined,
          deployed: {
            url: flags.url,
            apiKey: process.env.APSO_ACCESS_API_KEY,
            otherServiceApiKey: process.env.APSO_ACCESS_OTHER_SERVICE_API_KEY,
            userToken: process.env.APSO_ACCESS_USER_TOKEN,
            otherServiceToken: process.env.APSO_ACCESS_OTHER_SERVICE_TOKEN,
            directUrl: process.env.APSO_ACCESS_DIRECT_URL,
            probeRoute: flags.route ?? process.env.APSO_ACCESS_ROUTE,
          },
        }
      );
    } else {
      const { entities, relationshipMap, auth, language, rootFolder, apiType, storage } =
        parseApsorc();
      result = await accessTest(process.cwd(), entities, relationshipMap, {
        skipBuild: flags["skip-build"],
        language,
        auth,
        rootFolder,
        apiType,
        storage,
        log:
          flags.verbose && !flags.json ? (line) => this.log(line) : undefined,
      });
    }

    this.renderResult(result, flags.json);
    if (!result.ok) this.exit(1);
  }
}
